# Low-Level Design (LLD) — Zline

**System Name:** Zline Communication Platform  
**Document Type:** Low-Level Technical Specification  
**Version:** v4.0  
**Author:** Muhammed Sahil  
**Date:** November 2026  
**Status:** Approved / Engineering Ready  

---

## 1. Cryptographic Primitives & Code-Level Algorithms

The cryptographic implementation resides in [`lib/crypto.ts`](file:///c:/Users/HP/Projects/zline/lib/crypto.ts) and is verified via [`scripts/test-crypto-v3.ts`](file:///c:/Users/HP/Projects/zline/scripts/test-crypto-v3.ts).

### 1.1 Device Keypair Generation (`generateDeviceKeypair`)
Every device generates an isolated RSA-OAEP keypair using the native W3C Web Crypto API:

```typescript
export async function generateDeviceKeypair(): Promise<{
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  publicKeyJwk: JsonWebKey;
  fingerprint: string;
}> {
  const keyPair = await window.crypto.subtle.generateKey(
    {
      name: "RSA-OAEP",
      modulusLength: 2048,
      publicExponent: new Uint8Array([0x01, 0x00, 0x01]), // 65537
      hash: "SHA-256",
    },
    true, // Extractable (for public key export & IndexedDB private key storage)
    ["encrypt", "decrypt", "wrapKey", "unwrapKey"]
  );

  const publicKeyJwk = await window.crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const fingerprint = await computeFingerprint(publicKeyJwk);

  return {
    publicKey: keyPair.publicKey,
    privateKey: keyPair.privateKey,
    publicKeyJwk,
    fingerprint,
  };
}
```

### 1.2 Cryptographic Fingerprint Derivation (`computeFingerprint`)
To protect against public key substitution during server transit, public key JWKs are hashed into canonical SHA-256 fingerprints formatted into 8 blocks of 4 hexadecimal characters:

```typescript
export async function computeFingerprint(jwk: JsonWebKey): Promise<string> {
  const canonicalString = JSON.stringify({
    kty: jwk.kty,
    n: jwk.n,
    e: jwk.e,
  });
  
  const encoder = new TextEncoder();
  const hashBuffer = await window.crypto.subtle.digest("SHA-256", encoder.encode(canonicalString));
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hex = hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
  
  // Format into: XXXX XXXX XXXX XXXX XXXX XXXX XXXX XXXX
  return hex.slice(0, 32).match(/.{1,4}/g)?.join(" ").toUpperCase() || hex;
}
```

### 1.3 Multi-Recipient Message Encryption (`encryptMultiRecipientMessage`)
For each outgoing message, a fresh 256-bit AES-GCM session key is minted, the message payload is encrypted, and the AES key is wrapped for each target device:

```mermaid
flowchart TD
    Plaintext["Plaintext Message"]
    GenAES["crypto.subtle.generateKey: AES-GCM (256-bit)"]
    GenIV["crypto.getRandomValues: 12-byte IV"]
    
    Plaintext & GenAES & GenIV --> AESEncrypt["crypto.subtle.encrypt(AES-GCM, IV, AESKey, Plaintext)"]
    AESEncrypt --> Ciphertext["Ciphertext (Base64)"]
    
    GenAES --> ExportRaw["crypto.subtle.exportKey('raw', AESKey)"]
    
    subgraph TargetDevices ["Target Endpoints (Recipients + Sender Companion Devices)"]
        Dev1["Recipient Device 1 Public Key"]
        Dev2["Recipient Device 2 Public Key"]
        DevSender["Sender Companion Device Public Key"]
    end
    
    ExportRaw & Dev1 --> Wrap1["RSA-OAEP Wrap -> Envelope 1"]
    ExportRaw & Dev2 --> Wrap2["RSA-OAEP Wrap -> Envelope 2"]
    ExportRaw & DevSender --> WrapSender["RSA-OAEP Wrap -> Envelope Sender"]
    
    Ciphertext & GenIV & Wrap1 & Wrap2 & WrapSender --> DispatchPayload["Dispatch Payload to /api/messages"]
```

```typescript
export interface KeyEnvelope {
  deviceId: string;
  userId?: string;
  algorithm: "RSA-OAEP-256";
  encryptedKey: string; // Base64 wrapped AES key
}

export async function encryptMultiRecipientMessage(
  plaintext: string,
  recipientDevices: RecipientDeviceTarget[],
  senderDevices: RecipientDeviceTarget[],
  currentDeviceId: string
): Promise<{
  ciphertext: string;
  iv: string;
  keyEnvelopes: KeyEnvelope[];
  senderDeviceId: string;
  cryptographicVersion: "3.0";
}> {
  // 1. Generate ephemeral AES-GCM 256-bit session key
  const aesKey = await window.crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  );

  // 2. Generate 12-byte initialization vector
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encoder = new TextEncoder();

  // 3. Encrypt payload
  const encryptedContentBuffer = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    aesKey,
    encoder.encode(plaintext)
  );

  const rawAesKey = await window.crypto.subtle.exportKey("raw", aesKey);

  // 4. Combine all recipient devices and sender's other companion devices
  const allTargets = [
    ...recipientDevices,
    ...senderDevices.filter((d) => d.deviceId !== currentDeviceId),
  ];

  // 5. Wrap AES key for each destination device
  const keyEnvelopes: KeyEnvelope[] = await Promise.all(
    allTargets.map(async (target) => {
      const targetCryptoKey = await importRsaPublicKey(target.publicKeyJwk);
      const wrappedKeyBuffer = await window.crypto.subtle.encrypt(
        { name: "RSA-OAEP" },
        targetCryptoKey,
        rawAesKey
      );
      return {
        deviceId: target.deviceId,
        userId: target.userId,
        algorithm: "RSA-OAEP-256" as const,
        encryptedKey: bufferToBase64(wrappedKeyBuffer),
      };
    })
  );

  return {
    ciphertext: bufferToBase64(encryptedContentBuffer),
    iv: bufferToBase64(iv),
    keyEnvelopes,
    senderDeviceId: currentDeviceId,
    cryptographicVersion: "3.0",
  };
}
```

### 1.4 Multi-Device Decryption Algorithm (`decryptMultiRecipientMessage`)
```typescript
export async function decryptMultiRecipientMessage(
  message: {
    ciphertext: string;
    iv: string;
    keyEnvelopes?: KeyEnvelope[];
    encAesKey?: string; // v2.0 legacy fallback
    encAesKeyForSender?: string; // v2.0 legacy fallback
  },
  localDevice: LocalDeviceIdentity,
  isSender: boolean
): Promise<string> {
  let rawAesKeyBuffer: ArrayBuffer | null = null;

  // Strategy A: v3.0 Key Envelope matching local device ID
  if (message.keyEnvelopes && message.keyEnvelopes.length > 0) {
    const matchingEnvelope = message.keyEnvelopes.find(
      (env) => env.deviceId === localDevice.deviceId
    );

    if (!matchingEnvelope) {
      const err = new Error("No cryptographic envelope addressed to this device.");
      (err as any).code = "NO_ENVELOPE_FOR_DEVICE";
      throw err;
    }

    rawAesKeyBuffer = await window.crypto.subtle.decrypt(
      { name: "RSA-OAEP" },
      localDevice.privateKey,
      base64ToBuffer(matchingEnvelope.encryptedKey)
    );
  } 
  // Strategy B: Legacy v2.0 fallback
  else if (message.encAesKey || message.encAesKeyForSender) {
    const legacyEncKey = isSender ? message.encAesKeyForSender : message.encAesKey;
    if (legacyEncKey) {
      rawAesKeyBuffer = await window.crypto.subtle.decrypt(
        { name: "RSA-OAEP" },
        localDevice.privateKey,
        base64ToBuffer(legacyEncKey)
      );
    }
  }

  if (!rawAesKeyBuffer) {
    throw new Error("Unable to unwrap symmetric message key.");
  }

  // Import unwrapped AES key
  const aesKey = await window.crypto.subtle.importKey(
    "raw",
    rawAesKeyBuffer,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"]
  );

  // Decrypt ciphertext using IV
  const decryptedBuffer = await window.crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBuffer(message.iv) },
    aesKey,
    base64ToBuffer(message.ciphertext)
  );

  return new TextDecoder().decode(decryptedBuffer);
}
```

---

## 2. Database Schema Specifications & Indexing Strategy

### 2.1 Message Schema ([`lib/models/Message.ts`](file:///c:/Users/HP/Projects/zline/lib/models/Message.ts))
```typescript
const keyEnvelopeSchema = new Schema<IKeyEnvelope>(
  {
    deviceId: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    algorithm: { type: String, default: "RSA-OAEP-256" },
    encryptedKey: { type: String, required: true },
  },
  { _id: false }
);

const messageSchema = new Schema<IMessage>(
  {
    chat: { type: Schema.Types.ObjectId, ref: "Chat", required: true, index: true },
    sender: { type: Schema.Types.ObjectId, ref: "User", required: true },
    content: { type: String },
    type: {
      type: String,
      enum: ["text", "image", "file", "voice", "poll"],
      default: "text",
    },
    fileUrl: { type: String },
    fileName: { type: String },
    fileSize: { type: Number },
    voiceDuration: { type: Number },
    isEncrypted: { type: Boolean, default: true },
    iv: { type: String },
    keyEnvelopes: [keyEnvelopeSchema],
    senderDeviceId: { type: String },
    cryptographicVersion: { type: String, default: "3.0" },
    
    // TTL Index: MongoDB purges document automatically when expiresAt <= current date
    expiresAt: { type: Date, index: { expires: 0 } },
  },
  { timestamps: true }
);

// Compound Index for high-speed conversation pagination
messageSchema.index({ chat: 1, createdAt: -1 });
```

### 2.2 Device Schema ([`lib/models/Device.ts`](file:///c:/Users/HP/Projects/zline/lib/models/Device.ts))
```typescript
const deviceSchema = new Schema<IDevice>(
  {
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    deviceId: { type: String, required: true, unique: true },
    deviceName: { type: String, required: true },
    deviceType: {
      type: String,
      enum: ["browser", "mobile", "desktop", "tablet"],
      default: "browser",
    },
    publicKey: { type: Schema.Types.Mixed, required: true }, // JWK representation
    fingerprint: { type: String, required: true },
    isVerified: { type: Boolean, default: false },
    lastActiveAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

deviceSchema.index({ userId: 1, isVerified: 1 });
```

### 2.3 Device Pairing Schema ([`lib/models/DevicePairing.ts`](file:///c:/Users/HP/Projects/zline/lib/models/DevicePairing.ts))
```typescript
const devicePairingSchema = new Schema<IDevicePairing>(
  {
    pairingId: { type: String, required: true, unique: true },
    targetDeviceId: { type: String, required: true },
    challengeNonce: { type: String, required: true },
    approvedByUserId: { type: Schema.Types.ObjectId, ref: "User" },
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "expired"],
      default: "pending",
    },
    // Automatic cleanup of expired QR pairing sessions after 5 minutes
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  },
  { timestamps: true }
);
```

---

## 3. REST API Interface Contracts

### 3.1 Send Message Endpoint (`POST /api/messages`)
- **Request Headers:** `Content-Type: application/json`, Cookie: `next-auth.session-token`
- **Request Body:**
```json
{
  "chatId": "6543210abcdef1234567890a",
  "content": "Base64EncryptedCiphertextString==",
  "type": "text",
  "iv": "Random12ByteIV==",
  "keyEnvelopes": [
    {
      "deviceId": "dev_recipient_phone_123",
      "userId": "6543210abcdef1234567890b",
      "algorithm": "RSA-OAEP-256",
      "encryptedKey": "Base64WrappedKey=="
    }
  ],
  "senderDeviceId": "dev_sender_laptop_456",
  "cryptographicVersion": "3.0"
}
```
- **Response `201 Created`:**
```json
{
  "_id": "6734567890abcdef12345678",
  "chat": "6543210abcdef1234567890a",
  "sender": {
    "_id": "6543210abcdef1234567890a",
    "name": "Alice"
  },
  "content": "Base64EncryptedCiphertextString==",
  "iv": "Random12ByteIV==",
  "keyEnvelopes": [...],
  "expiresAt": "2026-11-20T10:00:00.000Z",
  "createdAt": "2026-11-13T10:00:00.000Z"
}
```

### 3.2 Rich Link Preview Endpoint (`GET /api/link-preview?url=...`)
- **Security Check:** Validates URL schema (`http:` or `https:`) and rejects RFC-1918 subnets (`127.0.0.1`, `localhost`, `10.0.0.0/8`, `192.168.0.0/16`, `169.254.169.254`).
- **Timeout:** 4,000ms AbortSignal.
- **Response `200 OK`:**
```json
{
  "url": "https://github.com/mhdsahil1/zline",
  "title": "GitHub - mhdsahil1/zline: Modern E2EE Messaging Platform",
  "description": "High-performance real-time messaging, WebRTC calling, and AI-grounded communication.",
  "image": "https://opengraph.githubassets.com/.../zline",
  "siteName": "GitHub",
  "favicon": "https://github.githubassets.com/favicons/favicon.svg"
}
```

---

## 4. Socket.IO Real-Time Event Protocol

| Event Name | Direction | Payload Schema | Functional Purpose |
| :--- | :--- | :--- | :--- |
| `join_device` | Client ➔ Server | `{ deviceId: string, userId: string }` | Binds socket instance to client's unique device room. |
| `send_message` | Client ➔ Server | Populated message document object | Relays incoming message to chat room and recipient device rooms. |
| `receive_message` | Server ➔ Client | Populated message document object | Dispatches incoming ciphertext envelope to active devices. |
| `timer_updated` | Client ➔ Server | `{ chatId?: string, receiverId?: string, timer: number }` | Real-time propagation of disappearing message duration updates. |
| `device_revoked` | Server ➔ Client | `{ deviceId: string }` | Forces revoked endpoint to clear IndexedDB keys and terminate session. |
| `initiate_call` | Client ➔ Server | `{ calleeId: string, offer: RTCSessionDescriptionInit, callType: 'audio' \| 'video' }` | Initiates WebRTC 1-on-1 media negotiation. |
| `answer_call` | Client ➔ Server | `{ callerId: string, answer: RTCSessionDescriptionInit }` | Sends WebRTC SDP answer back to caller. |
| `ice_candidate` | Bi-directional | `{ targetId: string, candidate: RTCIceCandidateInit }` | Exchanges network ICE candidates for NAT traversal. |

---

## 5. Automated Cryptographic Test Suite (18 Scenarios)

The test suite in [`scripts/test-crypto-v3.ts`](file:///c:/Users/HP/Projects/zline/scripts/test-crypto-v3.ts) executes directly with `npm run test:crypto`:

| Test ID | Security Scenario Tested | Verification Assertion |
| :--- | :--- | :--- |
| **Test 1** | Ephemeral AES key multi-device wrapping | Senders wrap AES key for all recipient devices and sender's companion devices. |
| **Test 2** | Primary recipient decryption | Phone device independently unwraps envelope and decodes exact plaintext. |
| **Test 3** | Secondary recipient decryption | Tablet device independently unwraps envelope and decodes exact plaintext. |
| **Test 3b** | Sender cross-device history sync | Sender's companion phone decrypts message authored on sender's laptop. |
| **Tests 4 & 5** | Offline device queuing & reconnection | Device offline during dispatch successfully decrypts queued envelope upon reconnecting. |
| **Test 6** | Companion device pairing identity | Generates isolated RSA keypair and standardized SHA-256 fingerprint. |
| **Test 7** | Tampered challenge nonce defense | Unauthorized pairing nonce is rejected by authorization verification. |
| **Test 8** | Private key isolation & unauthorized access | Decryption fails gracefully when private key does not match target envelope. |
| **Tests 9 & 9b** | Device revocation & key exclusion | Revoked device is completely excluded from subsequent key envelopes (`NO_ENVELOPE`). |
| **Tests 10 & 11** | AES-GCM ciphertext and IV tampering | Tampered ciphertext or modified IV triggers authentication tag failure (fails closed). |
| **Test 12** | Key envelope binding & substitution | Corrupted or substituted envelope fails key unwrap without leaking data. |
| **Test 13** | Replay of expired pairing challenge | Pairing request past 5-minute TTL is rejected. |
| **Test 14** | Cryptographic fingerprint immutability | Verifies fingerprint uniquely identifies public key to defeat MITM. |
| **Test 15** | Backward compatibility | Seamlessly decrypts legacy v2.0 messages via fallback unwrap. |
| **Test 16** | Concurrent throughput | 10 concurrent multi-device messages encrypt and decrypt with zero race conditions. |
| **Test 17** | Zero-knowledge database verification | Stored database document contains zero plaintext and zero private key material. |

---

## 6. User & Chat Privacy Implementation (v4.0)

### 6.1 Handle Validation & Normalization (`lib/username.ts`)

```typescript
export const USERNAME_REGEX = /^[a-z0-9_.]{3,30}$/;

export function normalizeUsername(input: string): string {
  if (!input) return "";
  let cleaned = input.trim().toLowerCase();
  if (cleaned.startsWith("@")) {
    cleaned = cleaned.substring(1);
  }
  return cleaned;
}

export function isValidUsername(username: string): { valid: boolean; error?: string } {
  const normalized = normalizeUsername(username);
  if (!normalized) return { valid: false, error: "Username is required" };
  if (normalized.length < 3) return { valid: false, error: "Username must be at least 3 characters" };
  if (normalized.length > 30) return { valid: false, error: "Username must be at most 30 characters" };
  if (!USERNAME_REGEX.test(normalized)) {
    return { valid: false, error: "Username can only contain lowercase letters, numbers, underscores, and dots" };
  }
  return { valid: true };
}
```

### 6.2 Chat Request Workflow & Decision API (`POST /api/chats/request`)

```typescript
// Payload Schema
interface ChatRequestActionPayload {
  chatId: string;
  action: "accept" | "decline";
}

// State Transition
// 1. Validates that current user is a participant of the 1-on-1 chat.
// 2. Asserts that current user is the recipient (chat.requestedBy !== session.user.id).
// 3. Updates chat.status to "accepted" | "declined".
// 4. Socket.IO emits "chat_request_response" to notify both peers and sync active client tabs.
```

### 6.3 Message Route Gatekeeping (`POST /api/messages`)

```typescript
// Enforce Chat Request status & permissions for 1-to-1 chats
if (!chat.isGroup) {
  const currentChatStatus = chat.status || "accepted";
  if (currentChatStatus === "declined") {
    return NextResponse.json({ message: "This chat request was declined." }, { status: 403 });
  }

  if (currentChatStatus === "pending") {
    const isRequester = chat.requestedBy?.toString() === session.user.id;
    if (!isRequester) {
      return NextResponse.json(
        { message: "You must accept this chat request before replying." },
        { status: 403 }
      );
    }
  }
}
```
