/**
 * Zline Phase 1 Critical Security Verification Suite
 *
 * Exercises real authentication helpers, NextAuth device-pairing provider,
 * Next.js API route handlers (with real JWE NextAuth session cookies),
 * live Socket.IO server over loopback TCP, and push notification dispatch.
 */

import fs from "fs";
import path from "path";
import http from "http";
import crypto from "crypto";
import { Server as SocketIOServer } from "socket.io";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import mongoose from "mongoose";
import { encode } from "next-auth/jwt";

process.env.NEXTAUTH_SECRET = "zline_phase1_test_secret_at_least_32_bytes_long!";
process.env.MONGO_URI = "mongodb://127.0.0.1:27017/zline_phase1_test";
process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8";
process.env.VAPID_PRIVATE_KEY = "test_private_vapid_key_placeholder";

// Shared in-memory request context for next/headers shim during API route calls
let activeSessionCookieValue: string | null = null;
const nextHeadersPath = require.resolve("next/headers");
require.cache[nextHeadersPath] = {
  id: nextHeadersPath,
  filename: nextHeadersPath,
  loaded: true,
  exports: {
    headers: async () =>
      new Headers(
        activeSessionCookieValue
          ? { cookie: `next-auth.session-token=${activeSessionCookieValue}` }
          : {}
      ),
    cookies: async () => ({
      get: (name: string) =>
        name === "next-auth.session-token" && activeSessionCookieValue
          ? { name, value: activeSessionCookieValue }
          : undefined,
      getAll: () =>
        activeSessionCookieValue
          ? [{ name: "next-auth.session-token", value: activeSessionCookieValue }]
          : [],
    }),
  },
} as any;

// Mark global mongoose cache connected so lib/db.connectDB returns cleanly without network I/O
(global as any).mongoose = {
  conn: { readyState: 1 },
  promise: Promise.resolve({ readyState: 1 }),
};

// Suppress actual web-push HTTP requests and capture payloads cleanly
import webpush from "web-push";
const capturedPushes: Array<{ endpoint: string; payload: any }> = [];
(webpush as any).setVapidDetails = () => {};
(webpush as any).sendNotification = async (pushConfig: any, payloadStr: string) => {
  capturedPushes.push({
    endpoint: pushConfig.endpoint,
    payload: JSON.parse(payloadStr),
  });
  return { statusCode: 201 };
};

// ─── Minimal In-Memory Mongoose Model Adapter ──────────────────────────────
type DocRecord = Record<string, any>;

function toComparable(val: any): string {
  if (val && typeof val === "object" && typeof val.toHexString === "function") {
    return val.toHexString();
  }
  if (val && typeof val === "object" && val._id) {
    return toComparable(val._id);
  }
  return String(val);
}

function matchesFilter(doc: DocRecord, filter: Record<string, any>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or" && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const docVal = doc[key];
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId) && !cond._bsontype) {
      if ("$in" in cond) {
        const list = cond.$in.map(toComparable);
        if (Array.isArray(docVal)) {
          if (!docVal.some((v) => list.includes(toComparable(v)))) return false;
        } else if (!list.includes(toComparable(docVal))) {
          return false;
        }
      }
      if ("$all" in cond) {
        if (!Array.isArray(docVal)) return false;
        const docList = docVal.map(toComparable);
        if (!cond.$all.every((reqItem: any) => docList.includes(toComparable(reqItem)))) {
          return false;
        }
      }
      if ("$ne" in cond) {
        if (Array.isArray(docVal)) {
          if (docVal.some((v) => toComparable(v) === toComparable(cond.$ne))) return false;
        } else if (docVal !== undefined && toComparable(docVal) === toComparable(cond.$ne)) {
          return false;
        }
      }
      if ("$gt" in cond) {
        if (!docVal || new Date(docVal).getTime() <= new Date(cond.$gt).getTime()) return false;
      }
      if ("$exists" in cond) {
        const exists = docVal !== undefined && docVal !== null;
        if (cond.$exists !== exists) return false;
      }
    } else {
      if (Array.isArray(docVal)) {
        if (!docVal.some((v) => toComparable(v) === toComparable(cond))) return false;
      } else {
        if (docVal === undefined || toComparable(docVal) !== toComparable(cond)) return false;
      }
    }
  }
  return true;
}

function applyUpdate(doc: DocRecord, update: Record<string, any>) {
  if (update.$set) {
    Object.assign(doc, update.$set);
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      doc[k] = (doc[k] || 0) + (delta as number);
    }
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      doc[k].push(v);
    }
  }
  // Handle flat $set-less fields when no $ operators
  const hasDollar = Object.keys(update).some((k) => k.startsWith("$"));
  if (!hasDollar) {
    Object.assign(doc, update);
  }
  doc.updatedAt = new Date();
}

function wrapDoc(store: DocRecord[], doc: DocRecord): DocRecord {
  const clone = doc;
  Object.defineProperty(clone, "save", {
    enumerable: false,
    configurable: true,
    value: async function () {
      clone.updatedAt = new Date();
      return clone;
    },
  });
  return clone;
}

function makeQueryChain(resultPromise: Promise<any>) {
  const chain: any = {
    select: () => chain,
    populate: () => chain,
    sort: () => chain,
    limit: () => chain,
    lean: () => chain,
    then: (resolve: any, reject: any) => resultPromise.then(resolve, reject),
    catch: (reject: any) => resultPromise.catch(reject),
  };
  return chain;
}

function bindInMemoryStore(models: any[], store: DocRecord[]) {
  for (const Model of models) {
    Model.find = (filter: any = {}) =>
      makeQueryChain(
        Promise.resolve(store.filter((d) => matchesFilter(d, filter)).map((d) => wrapDoc(store, d)))
      );

    Model.findOne = (filter: any = {}) =>
      makeQueryChain(
        Promise.resolve(
          (() => {
            const found = store.find((d) => matchesFilter(d, filter));
            return found ? wrapDoc(store, found) : null;
          })()
        )
      );

    Model.findById = (id: any) =>
      Model.findOne({ _id: id });

    Model.exists = async (filter: any = {}) => {
      const found = store.find((d) => matchesFilter(d, filter));
      return found ? { _id: found._id } : null;
    };

    Model.countDocuments = async (filter: any = {}) =>
      store.filter((d) => matchesFilter(d, filter)).length;

    Model.distinct = async (field: string, filter: any = {}) => {
      const seen = new Set<string>();
      const out: any[] = [];
      for (const d of store) {
        if (matchesFilter(d, filter) && d[field] !== undefined) {
          const key = toComparable(d[field]);
          if (!seen.has(key)) {
            seen.add(key);
            out.push(d[field]);
          }
        }
      }
      return out;
    };

    Model.create = async (data: any) => {
      const created = wrapDoc(store, {
        _id: data._id || new mongoose.Types.ObjectId(),
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      });
      store.push(created);
      return created;
    };

    Model.findOneAndUpdate = (filter: any, update: any, opts: any = {}) =>
      makeQueryChain(
        (async () => {
          let found = store.find((d) => matchesFilter(d, filter));
          if (!found && opts?.upsert) {
            found = wrapDoc(store, {
              _id: new mongoose.Types.ObjectId(),
              createdAt: new Date(),
              ...filter,
            });
            store.push(found);
          }
          if (!found) return null;
          applyUpdate(found, update);
          return wrapDoc(store, found);
        })()
      );

    Model.findByIdAndUpdate = (id: any, update: any, opts: any = {}) =>
      Model.findOneAndUpdate({ _id: id }, update, opts);

    Model.updateOne = async (filter: any, update: any) => {
      const found = store.find((d) => matchesFilter(d, filter));
      if (found) applyUpdate(found, update);
      return { modifiedCount: found ? 1 : 0 };
    };

    Model.updateMany = async (filter: any, update: any) => {
      let count = 0;
      for (const d of store) {
        if (matchesFilter(d, filter)) {
          applyUpdate(d, update);
          count++;
        }
      }
      return { modifiedCount: count };
    };

    Model.deleteOne = async (filter: any) => {
      const idx = store.findIndex((d) => matchesFilter(d, filter));
      if (idx !== -1) store.splice(idx, 1);
      return { deletedCount: idx !== -1 ? 1 : 0 };
    };

    Model.deleteMany = async (filter: any) => {
      let count = 0;
      for (let i = store.length - 1; i >= 0; i--) {
        if (matchesFilter(store[i], filter)) {
          store.splice(i, 1);
          count++;
        }
      }
      return { deletedCount: count };
    };
  }
}

// ─── Test Assertions & Helpers ─────────────────────────────────────────────
let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, detail?: string) {
  if (condition) {
    console.log(`  ✅ [PASS] ${label}`);
    passed++;
  } else {
    console.error(`  ❌ [FAIL] ${label}${detail ? ` -> ${detail}` : ""}`);
    failed++;
  }
}

function signSocketToken(userId: string, timestampMs = Date.now(), secret = process.env.NEXTAUTH_SECRET!) {
  const ts = timestampMs.toString();
  const sig = crypto.createHmac("sha256", secret).update(`${userId}:${ts}`).digest("hex");
  return `${userId}.${ts}.${sig}`;
}

async function setSessionUser(user: { id: string; name: string; email: string } | null) {
  if (!user) {
    activeSessionCookieValue = null;
    return;
  }
  activeSessionCookieValue = await encode({
    token: {
      sub: user.id,
      id: user.id,
      name: user.name,
      email: user.email,
    },
    secret: process.env.NEXTAUTH_SECRET!,
  });
}

async function connectTestSocket(url: string, token?: string): Promise<ClientSocket> {
  return await new Promise((resolve, reject) => {
    const client = ioClient(url, {
      transports: ["websocket"],
      reconnection: false,
      auth: token !== undefined ? { token } : {},
    });
    const timer = setTimeout(() => {
      client.close();
      reject(new Error("Socket connection timeout"));
    }, 3000);
    client.on("connect", () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.on("connect_error", (err) => {
      clearTimeout(timer);
      client.close();
      reject(err);
    });
  });
}

async function emitWithAck(client: ClientSocket, event: string, payload?: any): Promise<{ ok: boolean; error?: string }> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Ack timeout for ${event}`)), 3000);
    client.emit(event, payload, (res: { ok: boolean; error?: string }) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

async function run() {
  console.log("================================================================================");
  console.log("🛡️  STARTING ZLINE PHASE 1 SECURITY VERIFICATION SUITE");
  console.log("================================================================================\n");

  // Import both socket-server models and Next app models, binding them to unified stores
  const { User: AppUser } = await import("../lib/models/User");
  const { Chat: AppChat } = await import("../lib/models/Chat");
  const { Message: AppMessage } = await import("../lib/models/Message");
  const { Device: AppDevice } = await import("../lib/models/Device");
  const { DevicePairing: AppDevicePairing } = await import("../lib/models/DevicePairing");
  const { UserKey: AppUserKey } = await import("../lib/models/UserKey");
  const { PushSubscription: AppPushSub } = await import("../lib/models/PushSubscription");

  const { User: SockUser } = await import("../socket-server/src/models/User");
  const { Chat: SockChat } = await import("../socket-server/src/models/Chat");
  const { Message: SockMessage } = await import("../socket-server/src/models/Message");
  const { Device: SockDevice } = await import("../socket-server/src/models/Device");
  const { DevicePairing: SockDevicePairing } = await import("../socket-server/src/models/DevicePairing");
  const { Call: SockCall } = await import("../socket-server/src/models/Call");

  const userStore: DocRecord[] = [];
  const chatStore: DocRecord[] = [];
  const msgStore: DocRecord[] = [];
  const devStore: DocRecord[] = [];
  const pairStore: DocRecord[] = [];
  const userKeyStore: DocRecord[] = [];
  const pushStore: DocRecord[] = [];
  const callStore: DocRecord[] = [];

  bindInMemoryStore([AppUser, SockUser], userStore);
  bindInMemoryStore([AppChat, SockChat], chatStore);
  bindInMemoryStore([AppMessage, SockMessage], msgStore);
  bindInMemoryStore([AppDevice, SockDevice], devStore);
  bindInMemoryStore([AppDevicePairing, SockDevicePairing], pairStore);
  bindInMemoryStore([AppUserKey], userKeyStore);
  bindInMemoryStore([AppPushSub], pushStore);
  bindInMemoryStore([SockCall], callStore);

  // Import app code & socket handlers AFTER binding stores
  const { generateE2EKeypair, exportKeyToJwk, computeFingerprint } = await import("../lib/crypto");
  const { requireNextAuthSecret } = await import("../lib/security");
  const { authOptions } = await import("../lib/auth");
  const { buildPushNotificationForRecipient } = await import("../lib/push");
  const pairInitRoute = await import("../app/api/devices/pair/init/route");
  const pairStatusRoute = await import("../app/api/devices/pair/status/route");
  const pairApproveRoute = await import("../app/api/devices/pair/approve/route");
  const devicesRoute = await import("../app/api/devices/route");
  const deviceKeysRoute = await import("../app/api/devices/keys/route");
  const messagesRoute = await import("../app/api/messages/route");
  const { attachSocketAuthMiddleware, registerSocketHandlers } = await import("../socket-server/src/handlers");
  const { verifySocketAuthToken } = await import("../socket-server/src/security");

  // Seed test identities
  const aliceId = new mongoose.Types.ObjectId();
  const bobId = new mongoose.Types.ObjectId();
  const eveId = new mongoose.Types.ObjectId(); // Outsider / Attacker (has blocked Alice in group tests)
  const deletedUserId = new mongoose.Types.ObjectId();

  userStore.push(
    { _id: aliceId, name: "Alice", email: "alice@example.com", blockedUsers: [], deleted: false, settings: { notificationPreview: true } },
    { _id: bobId, name: "Bob", email: "bob@example.com", blockedUsers: [], deleted: false, settings: { notificationPreview: false } },
    { _id: eveId, name: "Eve", email: "eve@example.com", blockedUsers: [aliceId], deleted: false, settings: { notificationPreview: true } },
    { _id: deletedUserId, name: "Deleted", email: "del@example.com", blockedUsers: [], deleted: true, settings: { notificationPreview: true } }
  );

  // Generate real RSA public keys
  const aliceKp = await generateE2EKeypair();
  const alicePubJwk = await exportKeyToJwk(aliceKp.publicKey);
  const alicePrivJwk = await exportKeyToJwk(aliceKp.privateKey);
  const aliceFp = await computeFingerprint(alicePubJwk);

  const bobKp1 = await generateE2EKeypair();
  const bobPub1 = await exportKeyToJwk(bobKp1.publicKey);
  const bobKp2 = await generateE2EKeypair();
  const bobPub2 = await exportKeyToJwk(bobKp2.publicKey);
  const bobKp3 = await generateE2EKeypair();
  const bobPub3 = await exportKeyToJwk(bobKp3.publicKey);

  const eveKp = await generateE2EKeypair();
  const evePub = await exportKeyToJwk(eveKp.publicKey);

  devStore.push(
    { _id: new mongoose.Types.ObjectId(), userId: aliceId, deviceId: "alice_dev_verified", deviceName: "Alice Laptop", deviceType: "laptop", publicKey: alicePubJwk, fingerprint: aliceFp, isVerified: true, isRevoked: false },
    { _id: new mongoose.Types.ObjectId(), userId: bobId, deviceId: "bob_dev_verified", deviceName: "Bob Phone", deviceType: "mobile", publicKey: bobPub1, fingerprint: await computeFingerprint(bobPub1), isVerified: true, isRevoked: false },
    { _id: new mongoose.Types.ObjectId(), userId: bobId, deviceId: "bob_dev_unverified", deviceName: "Bob Unverified", deviceType: "browser", publicKey: bobPub2, fingerprint: await computeFingerprint(bobPub2), isVerified: false, isRevoked: false },
    { _id: new mongoose.Types.ObjectId(), userId: bobId, deviceId: "bob_dev_revoked", deviceName: "Bob Old Tablet", deviceType: "tablet", publicKey: bobPub3, fingerprint: await computeFingerprint(bobPub3), isVerified: true, isRevoked: true }
  );

  const aliceBobChatId = new mongoose.Types.ObjectId();
  const groupChatId = new mongoose.Types.ObjectId(); // Alice & Bob ONLY (Eve NOT member)
  const declinedChatId = new mongoose.Types.ObjectId(); // Declined between Alice & Eve
  const aliceEveGroupChatId = new mongoose.Types.ObjectId(); // Shared group between Alice, Bob, Eve (for block push test)

  chatStore.push(
    { _id: aliceBobChatId, users: [aliceId, bobId], isGroup: false, status: "accepted", disappearingTimer: 604800, pinnedMessages: [] },
    { _id: groupChatId, users: [aliceId, bobId], isGroup: true, groupName: "Secret Project", groupAdmin: aliceId, status: "accepted", pinnedMessages: [] },
    { _id: declinedChatId, users: [aliceId, eveId], isGroup: false, status: "declined", requestedBy: eveId, pinnedMessages: [] },
    { _id: aliceEveGroupChatId, users: [aliceId, bobId, eveId], isGroup: true, groupName: "Public Group", groupAdmin: aliceId, status: "accepted", pinnedMessages: [] }
  );

  const aliceMsgId = new mongoose.Types.ObjectId();
  msgStore.push({
    _id: aliceMsgId,
    chat: aliceBobChatId,
    sender: aliceId,
    content: "CIPHER_AB==",
    type: "text",
    isEncrypted: true,
    status: "sent",
    reactions: [],
    readBy: [],
  });

  pushStore.push(
    { _id: new mongoose.Types.ObjectId(), userId: bobId, endpoint: "https://fcm.googleapis.com/fcm/send/bob-endpoint-1", keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7Dk=", auth: "tBHItJI5svbpez7KI4CCXg==" } },
    { _id: new mongoose.Types.ObjectId(), userId: eveId, endpoint: "https://fcm.googleapis.com/fcm/send/eve-endpoint-1", keys: { p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7Dk=", auth: "tBHItJI5svbpez7KI4CCXg==" } }
  );

  // ---------------------------------------------------------------------------
  // GROUP 1: Legacy Removal & Hardcoded Secret Removal
  // ---------------------------------------------------------------------------
  console.log("--- TEST GROUP 1: Legacy Removal & Secret Hygiene ---");
  assert(
    !fs.existsSync(path.join(process.cwd(), "pages/api/socket/io.ts")),
    "Legacy unauthenticated pages/api/socket/io.ts file has been removed"
  );

  const savedSecret = process.env.NEXTAUTH_SECRET;
  delete process.env.NEXTAUTH_SECRET;
  let secretThrew = false;
  try {
    requireNextAuthSecret();
  } catch {
    secretThrew = true;
  }
  const sockNoSecret = verifySocketAuthToken("anything", undefined);
  process.env.NEXTAUTH_SECRET = savedSecret;
  assert(secretThrew, "requireNextAuthSecret throws cleanly when NEXTAUTH_SECRET is missing (no hardcoded fallback)");
  assert(!sockNoSecret.valid && sockNoSecret.reason.includes("Server secret missing"), "Socket token verification rejects missing NEXTAUTH_SECRET");

  // ---------------------------------------------------------------------------
  // GROUP 2: Live Socket.IO Server Security Tests
  // ---------------------------------------------------------------------------
  console.log("\n--- TEST GROUP 2: Unauthorized Socket Connections & Events ---");
  const httpServer = http.createServer();
  const io = new SocketIOServer(httpServer);
  const noopConnectDB = async () => ({});
  attachSocketAuthMiddleware(io, noopConnectDB);
  registerSocketHandlers(io, noopConnectDB);

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = httpServer.address() as { port: number };
  const serverUrl = `http://127.0.0.1:${addr.port}`;

  // Unauthorized connections
  let rejectedNoToken = false;
  try { await connectTestSocket(serverUrl); } catch { rejectedNoToken = true; }
  assert(rejectedNoToken, "Socket rejects connection without auth token");

  let rejectedBadSig = false;
  try {
    await connectTestSocket(serverUrl, signSocketToken(aliceId.toString(), Date.now(), "wrong_secret_value_should_fail!"));
  } catch { rejectedBadSig = true; }
  assert(rejectedBadSig, "Socket rejects token with forged HMAC signature");

  let rejectedExpired = false;
  try {
    await connectTestSocket(serverUrl, signSocketToken(aliceId.toString(), Date.now() - 6 * 60 * 1000));
  } catch { rejectedExpired = true; }
  assert(rejectedExpired, "Socket rejects expired (>5 min) HMAC token");

  let rejectedDeleted = false;
  try {
    await connectTestSocket(serverUrl, signSocketToken(deletedUserId.toString()));
  } catch { rejectedDeleted = true; }
  assert(rejectedDeleted, "Socket rejects connection from soft-deleted account");

  // Connect valid authenticated clients: Alice, Bob, Attacker Eve
  const aliceSock = await connectTestSocket(serverUrl, signSocketToken(aliceId.toString()));
  const bobSock = await connectTestSocket(serverUrl, signSocketToken(bobId.toString()));
  const eveSock = await connectTestSocket(serverUrl, signSocketToken(eveId.toString()));

  // Enforce server-derived identity in join
  const aliceJoinAck = await emitWithAck(aliceSock, "join", bobId.toString()); // Tries passing Bob's ID!
  const bobJoinAck = await emitWithAck(bobSock, "join");
  const eveJoinAck = await emitWithAck(eveSock, "join");
  assert(aliceJoinAck.ok && bobJoinAck.ok && eveJoinAck.ok, "Authenticated users join own rooms & group rooms cleanly");

  // Unauthorized room joining tests
  const eveGroupJoinAck = await emitWithAck(eveSock, "join_group_room", { chatId: groupChatId.toString() });
  assert(!eveGroupJoinAck.ok, "Non-member Eve blocked from joining Secret Project group room");

  const eveDevJoinAck = await emitWithAck(eveSock, "join_device", { deviceId: "alice_dev_verified", userId: aliceId.toString() });
  assert(!eveDevJoinAck.ok, "Attacker Eve blocked from joining Alice's device room");

  const aliceDevJoinAck = await emitWithAck(aliceSock, "join_device", { deviceId: "alice_dev_verified" });
  assert(aliceDevJoinAck.ok, "Alice authorized to join her own active device room");

  // Create pending pairing to test pairing room security
  pairStore.push({
    _id: new mongoose.Types.ObjectId(),
    pairingId: "pair_0123456789abcdef0123456789abcdef",
    targetDeviceId: "comp_temp_001",
    challenge: "secret_pairing_challenge_hex_1234567890",
    status: "pending",
    expiresAt: new Date(Date.now() + 60_000),
  });
  const evePairRoomAck = await emitWithAck(eveSock, "join_pairing_room", {
    pairingId: "pair_0123456789abcdef0123456789abcdef",
    challenge: "wrong_challenge_guess_1234567890",
  });
  assert(!evePairRoomAck.ok, "Attacker blocked from joining pairing room with invalid challenge");

  // Forged message events & unauthenticated broadcasts
  let eveReceivedSecretGroupMsg = false;
  let bobReceivedForgedMsg = false;
  eveSock.on("receive_message", () => { eveReceivedSecretGroupMsg = true; });
  bobSock.on("receive_message", (msg: any) => {
    if (msg?.content === "FORGED_MESSAGE" || msg?.forged) bobReceivedForgedMsg = true;
  });

  const forgedUnpersistedAck = await emitWithAck(eveSock, "send_message", {
    receiverId: bobId.toString(),
    message: { _id: new mongoose.Types.ObjectId().toString(), sender: aliceId.toString(), content: "FORGED_MESSAGE" },
  });
  const forgedSpoofAck = await emitWithAck(eveSock, "send_message", {
    receiverId: bobId.toString(),
    message: { _id: aliceMsgId.toString(), sender: aliceId.toString(), content: "FORGED_MESSAGE", forged: true },
  });
  assert(!forgedUnpersistedAck.ok && !forgedSpoofAck.ok, "Socket blocks forged/unpersisted and spoofed-sender send_message events");

  const eveEditAck = await emitWithAck(eveSock, "message_edited", { message: { _id: aliceMsgId.toString() } });
  const eveDeleteAck = await emitWithAck(eveSock, "message_deleted", { messageId: aliceMsgId.toString() });
  const eveDelivAck = await emitWithAck(eveSock, "message_delivered", { messageId: aliceMsgId.toString(), senderId: aliceId.toString() });
  const aliceSelfDelivAck = await emitWithAck(aliceSock, "message_delivered", { messageId: aliceMsgId.toString(), senderId: aliceId.toString() });
  const eveAccountDelAck = await emitWithAck(eveSock, "account_deleted");
  assert(
    !eveEditAck.ok && !eveDeleteAck.ok && !eveDelivAck.ok && !aliceSelfDelivAck.ok && !eveAccountDelAck.ok,
    "Socket rejects unauthorized edit, delete, delivery spoofing, self-delivery, and forged account_deleted"
  );

  // Legitimate message delivery & group broadcast does NOT leak to outsider Eve
  const bobDelivAck = await emitWithAck(bobSock, "message_delivered", { messageId: aliceMsgId.toString() });
  assert(bobDelivAck.ok, "Authorized recipient Bob allowed to emit message_delivered");

  const secretGroupMsgId = new mongoose.Types.ObjectId();
  msgStore.push({
    _id: secretGroupMsgId,
    chat: groupChatId,
    sender: aliceId,
    content: "SECRET_CIPHER_GROUP",
    type: "text",
    isEncrypted: true,
    deletedForEveryone: false,
  });
  const legitGroupSendAck = await emitWithAck(aliceSock, "send_message", {
    chatId: groupChatId.toString(),
    message: { _id: secretGroupMsgId.toString(), sender: { _id: aliceId.toString() }, content: "SECRET_CIPHER_GROUP" },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert(legitGroupSendAck.ok && !eveReceivedSecretGroupMsg && !bobReceivedForgedMsg, "Group broadcast succeeds while outsider Eve receives zero events");

  // Unauthorized device_revoked over socket
  let aliceGotRevoked = false;
  aliceSock.on("device_revoked", () => { aliceGotRevoked = true; });
  const eveRevokeSockAck = await emitWithAck(eveSock, "device_revoked", {
    deviceId: "alice_dev_verified",
    userId: aliceId.toString(),
  });
  await new Promise((r) => setTimeout(r, 60));
  assert(!eveRevokeSockAck.ok && !aliceGotRevoked, "Attacker Eve blocked from revoking Alice's device via socket");

  // WebRTC signaling tests (Legitimate vs Unauthorized)
  const eveBlockedCallAck = await emitWithAck(eveSock, "call_user", {
    calleeId: aliceId.toString(),
    callerId: eveId.toString(),
    callType: "audio",
    offer: { type: "offer", sdp: "v=0..." },
  });
  assert(!eveBlockedCallAck.ok, "WebRTC call_user rejected for blocked/declined users");

  let bobIncomingCallerId: string | null = null;
  bobSock.on("incoming_call", (d: any) => { bobIncomingCallerId = d.callerId; });
  const aliceCallAck = await emitWithAck(aliceSock, "call_user", {
    calleeId: bobId.toString(),
    callerId: eveId.toString(), // Spoof attempt — server must overwrite with aliceId
    callType: "video",
    callerName: "Alice",
    offer: { type: "offer", sdp: "v=0..." },
  });
  await new Promise((r) => setTimeout(r, 60));
  assert(aliceCallAck.ok && bobIncomingCallerId === aliceId.toString(), "Legitimate WebRTC call succeeds with server-enforced callerId");

  const eveHijackCallAck = await emitWithAck(eveSock, "call_reject", { callerId: aliceId.toString() });
  const eveHijackIceAck = await emitWithAck(eveSock, "ice_candidate", { targetId: bobId.toString(), candidate: { candidate: "x" } });
  assert(!eveHijackCallAck.ok && !eveHijackIceAck.ok, "Outsider Eve cannot reject or inject ICE candidates into Alice<->Bob call");

  const bobAnswerCallAck = await emitWithAck(bobSock, "call_answer", { callerId: aliceId.toString(), answer: { type: "answer", sdp: "v=0..." } });
  const aliceEndCallAck = await emitWithAck(aliceSock, "call_end", { targetId: bobId.toString() });
  assert(bobAnswerCallAck.ok && aliceEndCallAck.ok, "Legitimate WebRTC call answer & end succeed cleanly");

  // Group WebRTC signaling tests
  const eveGroupCallAck = await emitWithAck(eveSock, "group_call_start", {
    chatId: groupChatId.toString(),
    callType: "audio",
  });
  const aliceGroupCallAck = await emitWithAck(aliceSock, "group_call_start", {
    chatId: groupChatId.toString(),
    callerName: "Alice",
    callType: "audio",
  });
  const eveGroupJoinCallAck = await emitWithAck(eveSock, "group_call_join", { chatId: groupChatId.toString() });
  const bobGroupJoinCallAck = await emitWithAck(bobSock, "group_call_join", { chatId: groupChatId.toString(), userName: "Bob" });
  const eveGroupSigAck = await emitWithAck(eveSock, "group_call_signal", {
    targetId: bobId.toString(),
    signal: { type: "offer", sdp: "fake" },
  });
  const aliceGroupSigAck = await emitWithAck(aliceSock, "group_call_signal", {
    targetId: bobId.toString(),
    signal: { type: "offer", sdp: "v=0..." },
  });
  await emitWithAck(bobSock, "group_call_leave", { chatId: groupChatId.toString() });
  await emitWithAck(aliceSock, "group_call_leave", { chatId: groupChatId.toString() });
  assert(
    !eveGroupCallAck.ok &&
      !eveGroupJoinCallAck.ok &&
      !eveGroupSigAck.ok &&
      aliceGroupCallAck.ok &&
      bobGroupJoinCallAck.ok &&
      aliceGroupSigAck.ok,
    "Group WebRTC signaling restricts start/join/signal strictly to active group members"
  );

  aliceSock.close();
  bobSock.close();
  eveSock.close();
  await new Promise<void>((resolve) => io.close(() => resolve()));

  // ---------------------------------------------------------------------------
  // GROUP 3: Device Key Access Control (app/api/devices/keys/route.ts)
  // ---------------------------------------------------------------------------
  console.log("\n--- TEST GROUP 3: Device Key Access Control ---");
  await setSessionUser(null);
  const unauthKeysRes = await deviceKeysRoute.GET(new Request(`http://localhost/api/devices/keys?userId=${bobId}`));
  assert(unauthKeysRes.status === 401, "Unauthenticated GET /api/devices/keys returns 401");

  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@example.com" });
  const badIdKeysRes = await deviceKeysRoute.GET(new Request("http://localhost/api/devices/keys?userId=not_an_object_id"));
  assert(badIdKeysRes.status === 400, "Invalid userId returns 400");

  // Eve has ONLY a declined chat with Alice, and Eve has NO shared chat with Bob's secret chat!
  // Let's test Eve querying a user she has zero non-declined chats with: Bob (wait — Eve IS in aliceEveGroupChatId with Bob!)
  // So let's create User Frank with zero chats with Eve:
  const frankId = new mongoose.Types.ObjectId();
  const frankKp = await generateE2EKeypair();
  const frankPub = await exportKeyToJwk(frankKp.publicKey);
  userStore.push({ _id: frankId, name: "Frank", email: "frank@example.com", blockedUsers: [], deleted: false });
  devStore.push({ _id: new mongoose.Types.ObjectId(), userId: frankId, deviceId: "frank_dev_1", deviceName: "Frank PC", deviceType: "desktop", publicKey: frankPub, fingerprint: await computeFingerprint(frankPub), isVerified: true, isRevoked: false });

  await setSessionUser({ id: eveId.toString(), name: "Eve", email: "eve@example.com" });
  const noSharedKeysRes = await deviceKeysRoute.GET(new Request(`http://localhost/api/devices/keys?userId=${frankId}`));
  assert(noSharedKeysRes.status === 403, "User without shared chat rejected with 403 on GET /api/devices/keys");

  // Declined 1:1 chat between Alice and Eve without groupId (using chatId=declinedChatId)
  const declinedChatKeysRes = await deviceKeysRoute.GET(new Request(`http://localhost/api/devices/keys?userId=${aliceId}&chatId=${declinedChatId}`));
  assert(declinedChatKeysRes.status === 403, "Declined chat returns 403 on GET /api/devices/keys");

  // Shared accepted chat Alice <-> Bob returns ONLY verified, non-revoked devices
  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@example.com" });
  const validKeysRes = await deviceKeysRoute.GET(new Request(`http://localhost/api/devices/keys?userId=${bobId}&chatId=${aliceBobChatId}`));
  const validKeysJson = await validKeysRes.json();
  const returnedIds = (validKeysJson.devices || []).map((d: any) => d.deviceId);
  assert(
    validKeysRes.status === 200 &&
      returnedIds.includes("bob_dev_verified") &&
      returnedIds.includes("alice_dev_verified") &&
      !returnedIds.includes("bob_dev_unverified") &&
      !returnedIds.includes("bob_dev_revoked"),
    "GET /api/devices/keys returns ONLY verified, non-revoked devices for shared chat members"
  );

  // ---------------------------------------------------------------------------
  // GROUP 4: Unauthorized Device Revocation (REST)
  // ---------------------------------------------------------------------------
  console.log("\n--- TEST GROUP 4: REST Unauthorized Device Revocation ---");
  await setSessionUser({ id: eveId.toString(), name: "Eve", email: "eve@example.com" });
  const eveRevokeRestRes = await devicesRoute.DELETE(
    new Request("http://localhost/api/devices?deviceId=alice_dev_verified", { method: "DELETE" })
  );
  const aliceDevStillActive = devStore.find((d) => d.deviceId === "alice_dev_verified" && !d.isRevoked);
  assert(eveRevokeRestRes.status === 404 && !!aliceDevStillActive, "Eve cannot revoke Alice's device via DELETE /api/devices");

  // ---------------------------------------------------------------------------
  // GROUP 5: QR Pairing Security & Single-Use Token
  // ---------------------------------------------------------------------------
  console.log("\n--- TEST GROUP 5: QR Pairing Security ---");
  // Reject private key submission in pair/init
  const privInitRes = await pairInitRoute.POST(
    new Request("http://localhost/api/devices/pair/init", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.10" },
      body: JSON.stringify({
        deviceId: "companion_bad_key",
        deviceName: "Bad Key Device",
        publicKey: alicePrivJwk,
      }),
    })
  );
  assert(privInitRes.status === 400, "POST /api/devices/pair/init rejects JWK containing private key components");

  // Reject colliding registered deviceId
  const collisionInitRes = await pairInitRoute.POST(
    new Request("http://localhost/api/devices/pair/init", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.11" },
      body: JSON.stringify({
        deviceId: "alice_dev_verified",
        deviceName: "Hijack Device",
        publicKey: evePub,
      }),
    })
  );
  assert(collisionInitRes.status === 409, "POST /api/devices/pair/init rejects already-registered deviceId collision");

  // Legitimate companion device init
  const compKp = await generateE2EKeypair();
  const compPub = await exportKeyToJwk(compKp.publicKey);
  const legitInitRes = await pairInitRoute.POST(
    new Request("http://localhost/api/devices/pair/init", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.12" },
      body: JSON.stringify({
        deviceId: "alice_companion_999",
        deviceName: "Alice iPad",
        deviceType: "tablet",
        publicKey: compPub,
      }),
    })
  );
  const legitInitJson = await legitInitRes.json();
  assert(legitInitRes.status === 201 && !!legitInitJson.pairingId && !!legitInitJson.challenge, "Legitimate QR pairing init returns pairingId and challenge");

  // Unauthenticated / unchallenged pair/status blocked
  const noChallengeStatusRes = await pairStatusRoute.GET(
    new Request(`http://localhost/api/devices/pair/status?pairingId=${legitInitJson.pairingId}`)
  );
  const wrongChallengeStatusRes = await pairStatusRoute.GET(
    new Request(`http://localhost/api/devices/pair/status?pairingId=${legitInitJson.pairingId}`, {
      headers: { "x-pairing-challenge": "wrong_challenge_should_be_rejected" },
    })
  );
  assert(noChallengeStatusRes.status === 401 && wrongChallengeStatusRes.status === 403, "GET /api/devices/pair/status requires valid challenge proof");

  // Approve: unauthenticated blocked
  await setSessionUser(null);
  const unauthApproveRes = await pairApproveRoute.POST(
    new Request("http://localhost/api/devices/pair/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingId: legitInitJson.pairingId, challenge: legitInitJson.challenge }),
    })
  );
  assert(unauthApproveRes.status === 401, "POST /api/devices/pair/approve requires authentication");

  // Approve: Bob's UNVERIFIED device rejected when Bob has a verified device
  await setSessionUser({ id: bobId.toString(), name: "Bob", email: "bob@example.com" });
  const unverifiedApproveRes = await pairApproveRoute.POST(
    new Request("http://localhost/api/devices/pair/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingId: legitInitJson.pairingId,
        challenge: legitInitJson.challenge,
        approvingDeviceId: "bob_dev_unverified",
      }),
    })
  );
  assert(unverifiedApproveRes.status === 403, "Unverified device cannot approve new companion device when verified devices exist");

  // Approve: wrong challenge rejected by Alice's verified device
  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@example.com" });
  const wrongApproveRes = await pairApproveRoute.POST(
    new Request("http://localhost/api/devices/pair/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingId: legitInitJson.pairingId,
        challenge: "tampered_wrong_challenge_string_000",
        approvingDeviceId: "alice_dev_verified",
      }),
    })
  );
  assert(wrongApproveRes.status === 403, "POST /api/devices/pair/approve rejects wrong challenge");

  // Approve: legitimate Alice verified device
  const legitApproveRes = await pairApproveRoute.POST(
    new Request("http://localhost/api/devices/pair/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingId: legitInitJson.pairingId,
        challenge: legitInitJson.challenge,
        approvingDeviceId: "alice_dev_verified",
      }),
    })
  );
  assert(legitApproveRes.status === 200, "Legitimate pairing approval succeeds for verified device");

  // Fetch transferToken using valid challenge
  const validStatusRes = await pairStatusRoute.GET(
    new Request(`http://localhost/api/devices/pair/status?pairingId=${legitInitJson.pairingId}`, {
      headers: { "x-pairing-challenge": legitInitJson.challenge },
    })
  );
  const validStatusJson = await validStatusRes.json();
  assert(
    validStatusRes.status === 200 && validStatusJson.status === "approved" && !!validStatusJson.transferToken,
    "Authorized companion polls transferToken securely with valid challenge"
  );

  // NextAuth device-pairing CredentialsProvider consumes transferToken ONCE and blocks replay
  const pairingProvider = authOptions.providers.find(
    (p: any) => p.options?.id === "device-pairing" || p.id === "device-pairing"
  ) as any;
  const authorizePairing = pairingProvider?.options?.authorize || pairingProvider?.authorize;
  const authResult = await authorizePairing({
    pairingId: legitInitJson.pairingId,
    transferToken: validStatusJson.transferToken,
  });
  assert(authResult?.id === aliceId.toString(), "NextAuth device-pairing provider authenticates valid single-use transferToken");

  let replayBlocked = false;
  try {
    await authorizePairing({
      pairingId: legitInitJson.pairingId,
      transferToken: validStatusJson.transferToken,
    });
  } catch {
    replayBlocked = true;
  }
  assert(replayBlocked, "Replaying consumed pairing transferToken is strictly rejected");

  // Rate limiting check on pair/init
  let rateLimitedStatus = 0;
  for (let i = 0; i < 16; i++) {
    const rlKp = await generateE2EKeypair();
    const rlPub = await exportKeyToJwk(rlKp.publicKey);
    const rlRes = await pairInitRoute.POST(
      new Request("http://localhost/api/devices/pair/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "198.51.100.77" },
        body: JSON.stringify({
          deviceId: `rate_limit_dev_${i}`,
          deviceName: "RL Dev",
          publicKey: rlPub,
        }),
      })
    );
    rateLimitedStatus = rlRes.status;
    if (rateLimitedStatus === 429) break;
  }
  assert(rateLimitedStatus === 429, "POST /api/devices/pair/init enforces IP rate limiting (429)");

  // ---------------------------------------------------------------------------
  // GROUP 6: Encrypted Push Notification Privacy & Blocked Users
  // ---------------------------------------------------------------------------
  console.log("\n--- TEST GROUP 6: Push Notification Privacy & Blocking ---");
  const encPushPayload = buildPushNotificationForRecipient(
    { _id: bobId, deleted: false, blockedUsers: [], settings: { notificationPreview: true } },
    new Set(),
    {
      chatId: aliceBobChatId.toString(),
      senderId: aliceId.toString(),
      senderName: "Alice",
      isGroup: false,
      type: "text",
      isEncrypted: true,
      content: "TOP_SECRET_CIPHERTEXT_BASE64==",
    }
  );
  assert(
    !!encPushPayload &&
      !JSON.stringify(encPushPayload).includes("TOP_SECRET_CIPHERTEXT_BASE64") &&
      encPushPayload.body === "🔒 Encrypted message",
    "Encrypted push payload never exposes raw ciphertext"
  );

  const previewDisabledPayload = buildPushNotificationForRecipient(
    { _id: bobId, deleted: false, blockedUsers: [], settings: { notificationPreview: false } },
    new Set(),
    {
      chatId: aliceBobChatId.toString(),
      senderId: aliceId.toString(),
      senderName: "Alice",
      isGroup: false,
      type: "text",
      isEncrypted: false,
      content: "Private plaintext dinner at 7pm",
    }
  );
  assert(
    !!previewDisabledPayload &&
      previewDisabledPayload.title === "Zline" &&
      previewDisabledPayload.body === "New message" &&
      !JSON.stringify(previewDisabledPayload).includes("dinner"),
    "notificationPreview: false hides sender details and message content"
  );

  const blockedPushPayload = buildPushNotificationForRecipient(
    { _id: eveId, deleted: false, blockedUsers: [aliceId], settings: { notificationPreview: true } },
    new Set(),
    {
      chatId: aliceEveGroupChatId.toString(),
      senderId: aliceId.toString(),
      senderName: "Alice",
      isGroup: true,
      groupName: "Public Group",
      type: "text",
      isEncrypted: false,
      content: "Hello group",
    }
  );
  assert(blockedPushPayload === null, "Blocked user receives zero push notifications even inside group chats");

  // End-to-end test via POST /api/messages dispatching real secure web-push payloads
  capturedPushes.length = 0;
  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@example.com" });
  const msgPostRes = await messagesRoute.POST(
    new Request("http://localhost/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chatId: aliceEveGroupChatId.toString(),
        type: "text",
        content: "E2EE_RAW_CIPHER_DO_NOT_LEAK_XYZ==",
        isEncrypted: true,
        iv: "MTIzNDU2Nzg5MDEy",
      }),
    })
  );
  await new Promise((r) => setTimeout(r, 150));
  const bobPush = capturedPushes.find((p) => p.endpoint.includes("bob-endpoint-1"));
  const evePush = capturedPushes.find((p) => p.endpoint.includes("eve-endpoint-1"));
  assert(
    msgPostRes.status === 201 &&
      !!bobPush &&
      bobPush.payload.title === "Zline" &&
      bobPush.payload.body === "New message" &&
      !JSON.stringify(bobPush).includes("E2EE_RAW_CIPHER_DO_NOT_LEAK_XYZ") &&
      !evePush,
    "POST /api/messages enforces E2EE push confidentiality, notificationPreview: false for Bob, and blocks push to Eve"
  );

  // Verify POST /api/messages with notificationPreview: true still hides E2EE ciphertext
  capturedPushes.length = 0;
  userStore.find((u) => u._id === bobId)!.settings.notificationPreview = true;
  const msgPostPreviewOnRes = await messagesRoute.POST(
    new Request("http://localhost/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chatId: aliceBobChatId.toString(),
        type: "text",
        content: "E2EE_CIPHER_MUST_NOT_APPEAR_IN_PUSH==",
        isEncrypted: true,
        iv: "MTIzNDU2Nzg5MDEy",
      }),
    })
  );
  await new Promise((r) => setTimeout(r, 150));
  const bobPreviewOnPush = capturedPushes.find((p) => p.endpoint.includes("bob-endpoint-1"));
  assert(
    msgPostPreviewOnRes.status === 201 &&
      !!bobPreviewOnPush &&
      bobPreviewOnPush.payload.body === "🔒 Encrypted message" &&
      !JSON.stringify(bobPreviewOnPush).includes("E2EE_CIPHER_MUST_NOT_APPEAR_IN_PUSH"),
    "POST /api/messages sends placeholder (never ciphertext) when notificationPreview is enabled"
  );

  httpServer.close();

  console.log("\n================================================================================");
  console.log(`🏁 PHASE 1 SECURITY SUITE COMPLETED: ${passed} PASSED, ${failed} FAILED`);
  console.log("================================================================================\n");

  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error("Phase 1 test suite crashed:", err);
  process.exit(1);
});
