// Zline v3.0 Media E2EE Engine
// Client-side AES-256-GCM media & chunk encryption with RSA-OAEP-256 multi-device key envelopes.

import {
  arrayBufferToBase64,
  base64ToArrayBuffer,
  DecryptionError,
  getRandomValues,
  getSubtleCrypto,
  importPrivateKey,
  importPublicKey,
  type IKeyEnvelope,
  type RecipientDeviceTarget,
} from "@/lib/crypto";

export const MEDIA_CRYPTO_VERSION = "3.0-media" as const;
export const MEDIA_CHUNK_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB plaintext chunks (S3 multipart safe)
export const AES_GCM_TAG_BYTES = 16;

export interface MediaMetadataPayload {
  fileName: string;
  mimeType: string;
  originalSize: number;
  voiceDuration?: number;
}

export interface EncryptedMediaPackage {
  cryptoVersion: typeof MEDIA_CRYPTO_VERSION;
  mediaIv: string; // Base64 12-byte base IV
  metadataIv: string; // Base64 12-byte metadata IV
  encryptedMetadata: string; // Base64 AES-GCM ciphertext of MediaMetadataPayload
  keyEnvelopes: IKeyEnvelope[];
  encAesKey?: string;
  encAesKeyForSender?: string;
  uploadMode: "single" | "multipart";
  chunkSize: number;
  chunkCount: number;
  encryptedChunks: Uint8Array[];
  encryptedSize: number;
  originalSize: number;
  encryptedThumbnail?: Uint8Array;
  thumbnailIv?: string;
}

export interface DecryptedMediaResult {
  plaintext: Uint8Array;
  metadata?: MediaMetadataPayload;
}

function toArrayBuffer(bytes: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) return bytes;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Derives a unique 96-bit IV for chunk `chunkIndex` from a random 12-byte `baseIv`
 * by adding `chunkIndex` (uint32) into the trailing 4 bytes (bytes 8..11).
 */
export function deriveChunkIv(baseIv: Uint8Array, chunkIndex: number): Uint8Array {
  if (baseIv.length !== 12) {
    throw new Error("Base IV must be 12 bytes.");
  }
  const iv = new Uint8Array(12);
  iv.set(baseIv);
  let carry = chunkIndex >>> 0;
  for (let i = 11; i >= 8 && carry > 0; i--) {
    const sum = iv[i] + (carry & 0xff);
    iv[i] = sum & 0xff;
    carry = (carry >>> 8) + (sum >>> 8);
  }
  return iv;
}

/**
 * Builds deterministic AAD ("ZLM1" + big-endian uint32 chunkIndex) to prevent
 * chunk reordering, duplication, or splicing.
 */
export function buildChunkAad(chunkIndex: number): Uint8Array {
  const aad = new Uint8Array(8);
  aad[0] = 0x5a; // Z
  aad[1] = 0x4c; // L
  aad[2] = 0x4d; // M
  aad[3] = 0x31; // 1
  aad[4] = (chunkIndex >>> 24) & 0xff;
  aad[5] = (chunkIndex >>> 16) & 0xff;
  aad[6] = (chunkIndex >>> 8) & 0xff;
  aad[7] = chunkIndex & 0xff;
  return aad;
}

export async function generateMediaAesKey(): Promise<{
  aesKey: CryptoKey;
  rawKeyBytes: Uint8Array;
}> {
  const subtle = getSubtleCrypto();
  const aesKey = await subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  );
  const rawBuf = await subtle.exportKey("raw", aesKey);
  return { aesKey, rawKeyBytes: new Uint8Array(rawBuf) };
}

export async function wrapMediaKeyForDevices(
  rawKeyBytes: Uint8Array,
  targetDevices: RecipientDeviceTarget[],
  senderDevice?: RecipientDeviceTarget
): Promise<{
  keyEnvelopes: IKeyEnvelope[];
  encAesKey?: string;
  encAesKeyForSender?: string;
}> {
  const allTargets = [...targetDevices];
  if (senderDevice && !allTargets.some((d) => d.deviceId === senderDevice.deviceId)) {
    allTargets.push(senderDevice);
  }

  if (allTargets.length === 0) {
    throw new Error("No authorized target devices available for media encryption.");
  }

  const subtle = getSubtleCrypto();
  const rawBuf = toArrayBuffer(rawKeyBytes);
  const keyEnvelopes: IKeyEnvelope[] = [];
  let encAesKey: string | undefined;
  let encAesKeyForSender: string | undefined;

  for (const target of allTargets) {
    try {
      const rsaPubKey = await importPublicKey(target.publicKey);
      const wrappedBuf = await subtle.encrypt({ name: "RSA-OAEP" }, rsaPubKey, rawBuf);
      const wrappedBase64 = arrayBufferToBase64(wrappedBuf);

      keyEnvelopes.push({
        deviceId: target.deviceId,
        userId: target.userId,
        algorithm: "RSA-OAEP-256",
        encryptedKey: wrappedBase64,
      });

      if (!encAesKey && target.deviceId !== senderDevice?.deviceId) {
        encAesKey = wrappedBase64;
      }
      if (senderDevice && target.deviceId === senderDevice.deviceId) {
        encAesKeyForSender = wrappedBase64;
      }
    } catch (err) {
      console.warn(`Failed to wrap media key for device ${target.deviceId}:`, err);
    }
  }

  if (keyEnvelopes.length === 0) {
    throw new Error("Failed to wrap media encryption key for any authorized device.");
  }

  return {
    keyEnvelopes,
    encAesKey: encAesKey || keyEnvelopes[0].encryptedKey,
    encAesKeyForSender,
  };
}

export async function unwrapMediaAesKey(
  keyEnvelopes: IKeyEnvelope[] | undefined,
  currentDeviceId: string,
  myPrivateKeyJwk: string,
  legacyFallback?: {
    encAesKey?: string;
    encAesKeyForSender?: string;
    isSender?: boolean;
  }
): Promise<CryptoKey> {
  let wrappedKeyBase64: string | undefined;
  const hasV3Envelopes = Array.isArray(keyEnvelopes) && keyEnvelopes.length > 0;

  if (hasV3Envelopes) {
    const match = keyEnvelopes.find((e) => e.deviceId === currentDeviceId);
    if (match) {
      wrappedKeyBase64 = match.encryptedKey;
    }
  } else if (legacyFallback) {
    if (legacyFallback.isSender && legacyFallback.encAesKeyForSender) {
      wrappedKeyBase64 = legacyFallback.encAesKeyForSender;
    } else if (legacyFallback.encAesKey) {
      wrappedKeyBase64 = legacyFallback.encAesKey;
    }
  }

  if (!wrappedKeyBase64) {
    throw new DecryptionError(
      "NO_ENVELOPE_FOR_DEVICE",
      "No media key envelope found for this device."
    );
  }

  const subtle = getSubtleCrypto();
  let rsaPrivKey: CryptoKey;
  try {
    rsaPrivKey = await importPrivateKey(myPrivateKeyJwk);
  } catch {
    throw new DecryptionError("KEY_UNWRAP_FAILED", "Failed to import local private key.");
  }

  let rawAesKey: ArrayBuffer;
  try {
    rawAesKey = await subtle.decrypt(
      { name: "RSA-OAEP" },
      rsaPrivKey,
      base64ToArrayBuffer(wrappedKeyBase64)
    );
  } catch {
    throw new DecryptionError("KEY_UNWRAP_FAILED", "Failed to unwrap media AES key.");
  }

  try {
    return await subtle.importKey("raw", rawAesKey, { name: "AES-GCM" }, false, [
      "decrypt",
    ]);
  } catch {
    throw new DecryptionError("KEY_UNWRAP_FAILED", "Failed to import media AES key.");
  }
}

export async function encryptMediaMetadata(
  aesKey: CryptoKey,
  metadata: MediaMetadataPayload
): Promise<{ encryptedMetadata: string; metadataIv: string }> {
  const subtle = getSubtleCrypto();
  const iv = getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(metadata));
  const cipherBuf = await subtle.encrypt(
    { name: "AES-GCM", iv: iv as any },
    aesKey,
    encoded
  );
  return {
    encryptedMetadata: arrayBufferToBase64(cipherBuf),
    metadataIv: arrayBufferToBase64(iv.buffer),
  };
}

export async function decryptMediaMetadataWithKey(
  aesKey: CryptoKey,
  encryptedMetadata: string,
  metadataIv: string
): Promise<MediaMetadataPayload> {
  const subtle = getSubtleCrypto();
  try {
    const plainBuf = await subtle.decrypt(
      { name: "AES-GCM", iv: new Uint8Array(base64ToArrayBuffer(metadataIv)) as any },
      aesKey,
      base64ToArrayBuffer(encryptedMetadata)
    );
    return JSON.parse(new TextDecoder().decode(plainBuf));
  } catch {
    throw new DecryptionError(
      "INTEGRITY_CHECK_FAILED",
      "Failed to decrypt or authenticate media metadata."
    );
  }
}

export async function decryptMediaMetadataOnly(
  encryptedMetadata: string,
  metadataIv: string,
  keyEnvelopes: IKeyEnvelope[] | undefined,
  currentDeviceId: string,
  myPrivateKeyJwk: string,
  legacyFallback?: { encAesKey?: string; encAesKeyForSender?: string; isSender?: boolean }
): Promise<MediaMetadataPayload> {
  const aesKey = await unwrapMediaAesKey(
    keyEnvelopes,
    currentDeviceId,
    myPrivateKeyJwk,
    legacyFallback
  );
  return await decryptMediaMetadataWithKey(aesKey, encryptedMetadata, metadataIv);
}

export async function encryptSingleMediaBuffer(
  aesKey: CryptoKey,
  plaintext: ArrayBuffer | Uint8Array,
  ivOverride?: Uint8Array
): Promise<{ ciphertext: Uint8Array; ivBase64: string }> {
  const subtle = getSubtleCrypto();
  const iv = ivOverride || getRandomValues(new Uint8Array(12));
  const cipherBuf = await subtle.encrypt(
    { name: "AES-GCM", iv: iv as any },
    aesKey,
    toArrayBuffer(plaintext)
  );
  return {
    ciphertext: new Uint8Array(cipherBuf),
    ivBase64: arrayBufferToBase64(iv.buffer as ArrayBuffer),
  };
}

export async function decryptSingleMediaBuffer(
  aesKey: CryptoKey,
  ciphertext: ArrayBuffer | Uint8Array,
  ivBase64: string
): Promise<Uint8Array> {
  const subtle = getSubtleCrypto();
  try {
    const iv = new Uint8Array(base64ToArrayBuffer(ivBase64));
    const plainBuf = await subtle.decrypt(
      { name: "AES-GCM", iv: iv as any },
      aesKey,
      toArrayBuffer(ciphertext)
    );
    return new Uint8Array(plainBuf);
  } catch {
    throw new DecryptionError(
      "INTEGRITY_CHECK_FAILED",
      "Encrypted media failed AES-GCM authentication."
    );
  }
}

export async function encryptMediaChunk(
  aesKey: CryptoKey,
  chunkPlaintext: ArrayBuffer | Uint8Array,
  baseIv: Uint8Array,
  chunkIndex: number
): Promise<Uint8Array> {
  const subtle = getSubtleCrypto();
  const iv = deriveChunkIv(baseIv, chunkIndex);
  const aad = buildChunkAad(chunkIndex);
  const cipherBuf = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv: iv as any,
      additionalData: aad as any,
    },
    aesKey,
    toArrayBuffer(chunkPlaintext)
  );
  return new Uint8Array(cipherBuf);
}

export async function decryptMediaChunk(
  aesKey: CryptoKey,
  encryptedChunk: ArrayBuffer | Uint8Array,
  baseIv: Uint8Array,
  chunkIndex: number
): Promise<Uint8Array> {
  const subtle = getSubtleCrypto();
  try {
    const iv = deriveChunkIv(baseIv, chunkIndex);
    const aad = buildChunkAad(chunkIndex);
    const plainBuf = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv as any,
        additionalData: aad as any,
      },
      aesKey,
      toArrayBuffer(encryptedChunk)
    );
    return new Uint8Array(plainBuf);
  } catch {
    throw new DecryptionError(
      "INTEGRITY_CHECK_FAILED",
      `Encrypted media chunk ${chunkIndex} failed integrity check.`
    );
  }
}

/**
 * Encrypts a complete media payload (and optional client-generated thumbnail)
 * into single-part or chunked AES-256-GCM ciphertexts with RSA-OAEP-256 device key envelopes.
 */
export async function encryptMediaForUpload(
  fileBytes: ArrayBuffer | Uint8Array,
  metadata: MediaMetadataPayload,
  targetDevices: RecipientDeviceTarget[],
  senderDevice?: RecipientDeviceTarget,
  options?: {
    chunkSize?: number;
    thumbnailBytes?: Uint8Array | null;
  }
): Promise<EncryptedMediaPackage> {
  const inputBytes =
    fileBytes instanceof Uint8Array ? fileBytes : new Uint8Array(fileBytes);
  if (inputBytes.byteLength === 0) {
    throw new Error("Cannot encrypt empty media file.");
  }

  const chunkSize = options?.chunkSize || MEDIA_CHUNK_SIZE_BYTES;
  const { aesKey, rawKeyBytes } = await generateMediaAesKey();

  try {
    const { keyEnvelopes, encAesKey, encAesKeyForSender } =
      await wrapMediaKeyForDevices(rawKeyBytes, targetDevices, senderDevice);

    const { encryptedMetadata, metadataIv } = await encryptMediaMetadata(
      aesKey,
      metadata
    );

    const baseIv = getRandomValues(new Uint8Array(12));
    const mediaIv = arrayBufferToBase64(baseIv.buffer);

    let encryptedChunks: Uint8Array[] = [];
    let uploadMode: "single" | "multipart" = "single";

    if (inputBytes.byteLength <= chunkSize) {
      const { ciphertext } = await encryptSingleMediaBuffer(
        aesKey,
        inputBytes,
        baseIv
      );
      encryptedChunks = [ciphertext];
      uploadMode = "single";
    } else {
      uploadMode = "multipart";
      const totalChunks = Math.ceil(inputBytes.byteLength / chunkSize);
      for (let i = 0; i < totalChunks; i++) {
        const start = i * chunkSize;
        const end = Math.min(start + chunkSize, inputBytes.byteLength);
        const slice = inputBytes.subarray(start, end);
        const encChunk = await encryptMediaChunk(aesKey, slice, baseIv, i);
        encryptedChunks.push(encChunk);
      }
    }

    const encryptedSize = encryptedChunks.reduce((sum, c) => sum + c.byteLength, 0);

    let encryptedThumbnail: Uint8Array | undefined;
    let thumbnailIv: string | undefined;
    if (options?.thumbnailBytes && options.thumbnailBytes.byteLength > 0) {
      const thumbRes = await encryptSingleMediaBuffer(aesKey, options.thumbnailBytes);
      encryptedThumbnail = thumbRes.ciphertext;
      thumbnailIv = thumbRes.ivBase64;
    }

    return {
      cryptoVersion: MEDIA_CRYPTO_VERSION,
      mediaIv,
      metadataIv,
      encryptedMetadata,
      keyEnvelopes,
      encAesKey,
      encAesKeyForSender,
      uploadMode,
      chunkSize,
      chunkCount: encryptedChunks.length,
      encryptedChunks,
      encryptedSize,
      originalSize: inputBytes.byteLength,
      encryptedThumbnail,
      thumbnailIv,
    };
  } finally {
    // Wipe raw key bytes from JS memory
    rawKeyBytes.fill(0);
  }
}

/**
 * Decrypts a downloaded encrypted media object (single-part or multipart concatenated chunks)
 * and optionally its encrypted metadata.
 */
export async function decryptDownloadedMedia(
  encryptedData: ArrayBuffer | Uint8Array,
  params: {
    mediaIv: string;
    chunkCount?: number;
    chunkSize?: number;
    keyEnvelopes?: IKeyEnvelope[];
    currentDeviceId: string;
    myPrivateKeyJwk: string;
    encryptedMetadata?: string;
    metadataIv?: string;
    legacyFallback?: { encAesKey?: string; encAesKeyForSender?: string; isSender?: boolean };
  }
): Promise<DecryptedMediaResult> {
  const bytes =
    encryptedData instanceof Uint8Array
      ? encryptedData
      : new Uint8Array(encryptedData);

  const aesKey = await unwrapMediaAesKey(
    params.keyEnvelopes,
    params.currentDeviceId,
    params.myPrivateKeyJwk,
    params.legacyFallback
  );

  let metadata: MediaMetadataPayload | undefined;
  if (params.encryptedMetadata && params.metadataIv) {
    metadata = await decryptMediaMetadataWithKey(
      aesKey,
      params.encryptedMetadata,
      params.metadataIv
    );
  }

  const chunkCount = params.chunkCount || 1;
  const chunkSize = params.chunkSize || MEDIA_CHUNK_SIZE_BYTES;

  if (chunkCount <= 1) {
    const plaintext = await decryptSingleMediaBuffer(aesKey, bytes, params.mediaIv);
    return { plaintext, metadata };
  }

  const baseIv = new Uint8Array(base64ToArrayBuffer(params.mediaIv));
  const encryptedChunkStride = chunkSize + AES_GCM_TAG_BYTES;
  const expectedChunks = Math.ceil(bytes.byteLength / encryptedChunkStride);
  if (expectedChunks !== chunkCount) {
    throw new DecryptionError(
      "INTEGRITY_CHECK_FAILED",
      `Encrypted chunk count mismatch: expected ${chunkCount}, observed ${expectedChunks}.`
    );
  }

  const decryptedParts: Uint8Array[] = [];
  let totalPlainLength = 0;

  for (let i = 0; i < chunkCount; i++) {
    const start = i * encryptedChunkStride;
    const end = Math.min(start + encryptedChunkStride, bytes.byteLength);
    if (start >= bytes.byteLength) {
      throw new DecryptionError(
        "INTEGRITY_CHECK_FAILED",
        `Missing encrypted chunk ${i}.`
      );
    }
    const encSlice = bytes.subarray(start, end);
    const plainPart = await decryptMediaChunk(aesKey, encSlice, baseIv, i);
    decryptedParts.push(plainPart);
    totalPlainLength += plainPart.byteLength;
  }

  const plaintext = new Uint8Array(totalPlainLength);
  let offset = 0;
  for (const part of decryptedParts) {
    plaintext.set(part, offset);
    offset += part.byteLength;
  }

  return { plaintext, metadata };
}

/**
 * Generates an encrypted-ready client-side JPEG thumbnail (<= 320px) for images
 * without sending plaintext to the server. Returns null in non-DOM/SSR environments.
 */
export async function generateClientImageThumbnail(
  file: Blob,
  maxDim = 320
): Promise<Uint8Array | null> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") {
    return null;
  }

  try {
    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = () => reject(new Error("Image load failed"));
        image.src = url;
      });

      const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
      const width = Math.max(1, Math.round(img.width * scale));
      const height = Math.max(1, Math.round(img.height * scale));

      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, width, height);

      const thumbBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/jpeg", 0.72)
      );
      if (!thumbBlob) return null;
      return new Uint8Array(await thumbBlob.arrayBuffer());
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}

/**
 * Generates an encrypted-ready client-side JPEG poster thumbnail for videos.
 */
export async function generateClientVideoThumbnail(
  file: Blob,
  maxDim = 320
): Promise<Uint8Array | null> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return null;
  }
  if (!file.type.startsWith("video/")) {
    return null;
  }

  try {
    const url = URL.createObjectURL(file);
    try {
      const video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.preload = "metadata";
      video.src = url;

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Video thumb timeout")), 4000);
        video.onloadeddata = () => {
          clearTimeout(timer);
          resolve();
        };
        video.onerror = () => {
          clearTimeout(timer);
          reject(new Error("Video load error"));
        };
      });

      const vw = video.videoWidth || 320;
      const vh = video.videoHeight || 240;
      const scale = Math.min(1, maxDim / Math.max(vw, vh));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(vw * scale));
      canvas.height = Math.max(1, Math.round(vh * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

      const thumbBlob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), "image/jpeg", 0.7)
      );
      if (!thumbBlob) return null;
      return new Uint8Array(await thumbBlob.arrayBuffer());
    } finally {
      URL.revokeObjectURL(url);
    }
  } catch {
    return null;
  }
}
