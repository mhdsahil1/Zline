/**
 * Zline Phase 3 Media Infrastructure, Encryption & Delivery Test Suite
 *
 * Tests:
 * - Client-side AES-256-GCM + RSA-OAEP-256 media, chunk & metadata E2EE
 * - Object storage abstraction (LocalPrivateStorageProvider + S3StorageProvider over loopback HTTP S3 mock)
 * - Real /api/media/upload/{init,chunk,complete,abort}, /api/media/{download,blob,cleanup}, /api/upload
 * - Real /api/messages and /api/messages/delete media integration
 * - Access control, quotas, resumable multipart upload, deletion/expiration cleanup, legacy compat
 */

import http from "http";
import os from "os";
import path from "path";
import crypto from "crypto";
import fs from "fs/promises";
import mongoose from "mongoose";
import { encode } from "next-auth/jwt";

process.env.NEXTAUTH_SECRET = "zline_phase3_test_secret_at_least_32_bytes_long!";
process.env.MONGO_URI = "mongodb://127.0.0.1:27017/zline_phase3_test";
process.env.CRON_SECRET = "zline_phase3_cron_secret_at_least_32_bytes!";
process.env.MAX_UPLOAD_SIZE_MB = "15";

const TEST_STORAGE_DIR = path.join(os.tmpdir(), `zline_p3_store_${Date.now()}`);
process.env.STORAGE_LOCAL_DIR = TEST_STORAGE_DIR;

// Shim next/headers for App Router session cookie auth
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

(global as any).mongoose = {
  conn: { readyState: 1 },
  promise: Promise.resolve({ readyState: 1 }),
};

// Silence / capture web push
import webpush from "web-push";
(webpush as any).setVapidDetails = () => {};
(webpush as any).sendNotification = async () => ({ statusCode: 201 });

// ─── Minimal In-Memory Mongo/Mongoose Adapter ──────────────────────────────
type DocRecord = Record<string, any>;

function toComparable(val: any): string {
  if (val && typeof val === "object" && typeof val.toHexString === "function") {
    return val.toHexString();
  }
  if (val && typeof val === "object" && val._id !== undefined) {
    return toComparable(val._id);
  }
  return String(val);
}

function getByPath(obj: any, pathStr: string): any {
  const parts = pathStr.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur instanceof Map ? cur.get(part) : cur[part];
  }
  return cur;
}

function setByPath(obj: any, pathStr: string, value: any) {
  const parts = pathStr.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] === undefined || cur[p] === null) cur[p] = {};
    cur = cur[p];
  }
  const last = parts[parts.length - 1];
  if (cur instanceof Map) cur.set(last, value);
  else cur[last] = value;
}

function matchesCondition(docVal: any, cond: any): boolean {
  if (
    cond !== null &&
    typeof cond === "object" &&
    !(cond instanceof Date) &&
    !(cond instanceof mongoose.Types.ObjectId) &&
    !cond._bsontype &&
    !Array.isArray(cond)
  ) {
    const ops = Object.keys(cond).filter((k) => k.startsWith("$"));
    if (ops.length > 0) {
      for (const op of ops) {
        const target = cond[op];
        if (op === "$in") {
          const list = target.map((t: any) => (t === null ? null : toComparable(t)));
          if (Array.isArray(docVal)) {
            if (!docVal.some((v) => list.includes(v === null ? null : toComparable(v)))) return false;
          } else {
            const cmp = docVal === null || docVal === undefined ? null : toComparable(docVal);
            if (!list.includes(cmp)) return false;
          }
        } else if (op === "$ne") {
          if (Array.isArray(docVal)) {
            if (docVal.some((v) => toComparable(v) === toComparable(target))) return false;
          } else if (target === null) {
            if (docVal === null) return false;
          } else if (docVal !== undefined && docVal !== null && toComparable(docVal) === toComparable(target)) {
            return false;
          }
        } else if (op === "$all") {
          if (!Array.isArray(docVal)) return false;
          const docList = docVal.map(toComparable);
          if (!target.every((r: any) => docList.includes(toComparable(r)))) return false;
        } else if (op === "$gt" || op === "$gte" || op === "$lt" || op === "$lte") {
          if (docVal === undefined || docVal === null) return false;
          const a = docVal instanceof Date ? docVal.getTime() : toComparable(docVal);
          const b = target instanceof Date ? target.getTime() : toComparable(target);
          if (op === "$gt" && !(a > b)) return false;
          if (op === "$gte" && !(a >= b)) return false;
          if (op === "$lt" && !(a < b)) return false;
          if (op === "$lte" && !(a <= b)) return false;
        } else if (op === "$exists") {
          const exists = docVal !== undefined && docVal !== null;
          if (target !== exists) return false;
        }
      }
      return true;
    }
  }
  if (cond === null) return docVal === null || docVal === undefined;
  if (Array.isArray(docVal)) return docVal.some((v) => toComparable(v) === toComparable(cond));
  return docVal !== undefined && docVal !== null && toComparable(docVal) === toComparable(cond);
}

function matchesFilter(doc: DocRecord, filter: Record<string, any>): boolean {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$and" && Array.isArray(cond)) {
      if (!cond.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (key === "$or" && Array.isArray(cond)) {
      if (!cond.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const docVal = key.includes(".") ? getByPath(doc, key) : doc[key];
    if (key.includes(".") && Array.isArray(doc[key.split(".")[0]])) {
      const [arrField, ...rest] = key.split(".");
      const subPath = rest.join(".");
      const subVals = (doc[arrField] as any[]).map((item) => getByPath(item, subPath));
      if (!matchesCondition(subVals, cond)) return false;
      continue;
    }
    if (!matchesCondition(docVal, cond)) return false;
  }
  return true;
}

function applyUpdate(doc: DocRecord, update: Record<string, any>) {
  if (update.$set) {
    for (const [k, v] of Object.entries(update.$set)) {
      if (k.includes(".")) setByPath(doc, k, v);
      else doc[k] = v;
    }
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      if (!doc[k].some((x: any) => toComparable(x) === toComparable(v))) {
        doc[k].push(v);
      }
    }
  }
  const hasDollar = Object.keys(update).some((k) => k.startsWith("$"));
  if (!hasDollar) Object.assign(doc, update);
  doc.updatedAt = new Date();
}

function cloneWithPopulates(doc: DocRecord, populates: Array<{ path: string }>, stores: Record<string, DocRecord[]>) {
  const out = { ...doc };
  const populatedPaths = new Set(populates.map((p) => p.path));
  for (const pop of populates) {
    if (pop.path === "users" && Array.isArray(out.users)) {
      out.users = out.users.map((uid: any) => stores.User?.find((x) => toComparable(x._id) === toComparable(uid)) || uid);
    } else if (pop.path === "sender" && out.sender) {
      const u = stores.User?.find((x) => toComparable(x._id) === toComparable(out.sender));
      if (u) out.sender = { _id: u._id, name: u.name, username: u.username, image: u.image };
    } else if (pop.path === "replyTo" && out.replyTo) {
      const m = stores.Message?.find((x) => toComparable(x._id) === toComparable(out.replyTo));
      if (m) out.replyTo = { ...m };
    }
  }
  Object.defineProperty(out, "save", {
    enumerable: false,
    configurable: true,
    value: async function () {
      for (const [k, v] of Object.entries(out)) {
        if (!populatedPaths.has(k)) doc[k] = v;
      }
      doc.updatedAt = new Date();
      return out;
    },
  });
  return out;
}

const storesByField: Record<string, DocRecord[]> = {};

function makeQueryChain(getDocs: () => DocRecord[], single: boolean, modelName: string) {
  const populates: Array<{ path: string }> = [];
  let sortSpec: Record<string, number> | null = null;
  let limitVal: number | null = null;

  const exec = async () => {
    let rows = getDocs();
    if (sortSpec) {
      const entries = Object.entries(sortSpec);
      rows = [...rows].sort((a, b) => {
        for (const [f, dir] of entries) {
          const av = a[f] instanceof Date ? a[f].getTime() : toComparable(a[f]);
          const bv = b[f] instanceof Date ? b[f].getTime() : toComparable(b[f]);
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    if (limitVal !== null) rows = rows.slice(0, limitVal);
    if (single) {
      const first = rows[0];
      return first ? cloneWithPopulates(first, populates, storesByField) : null;
    }
    return rows.map((r) => cloneWithPopulates(r, populates, storesByField));
  };

  const q: any = {
    select: () => q,
    lean: () => q,
    sort: (s: any) => {
      sortSpec = s;
      return q;
    },
    limit: (n: number) => {
      limitVal = n;
      return q;
    },
    populate: (p: any) => {
      if (typeof p === "string") populates.push({ path: p });
      else if (p?.path) populates.push(p);
      return q;
    },
    exec,
    then: (res: any, rej: any) => exec().then(res, rej),
  };
  return q;
}

function attachInMemoryModel(ModelObj: any, modelName: string, store: DocRecord[]) {
  storesByField[modelName] = store;
  ModelObj.find = (filter: any = {}) =>
    makeQueryChain(() => store.filter((d) => matchesFilter(d, filter)), false, modelName);
  ModelObj.findOne = (filter: any = {}) =>
    makeQueryChain(() => store.filter((d) => matchesFilter(d, filter)), true, modelName);
  ModelObj.findById = (id: any) =>
    makeQueryChain(() => store.filter((d) => toComparable(d._id) === toComparable(id)), true, modelName);
  ModelObj.exists = async (filter: any) => {
    const found = store.find((d) => matchesFilter(d, filter));
    return found ? { _id: found._id } : null;
  };
  ModelObj.create = async (input: any) => {
    if (modelName === "Message" && input.clientMessageId) {
      const dup = store.find(
        (d) =>
          toComparable(d.chat) === toComparable(input.chat) &&
          toComparable(d.sender) === toComparable(input.sender) &&
          d.clientMessageId === input.clientMessageId
      );
      if (dup) {
        const err: any = new Error("E11000 duplicate key");
        err.code = 11000;
        throw err;
      }
    }
    if (modelName === "MediaObject" && input.idempotencyKey) {
      const dup = store.find(
        (d) =>
          toComparable(d.uploaderId) === toComparable(input.uploaderId) &&
          d.idempotencyKey === input.idempotencyKey
      );
      if (dup) {
        const err: any = new Error("E11000 duplicate key");
        err.code = 11000;
        throw err;
      }
    }
    const now = new Date();
    const doc: DocRecord = {
      _id: input._id || new mongoose.Types.ObjectId(),
      blockedUsers: [],
      deletedFor: [],
      reactions: [],
      readBy: [],
      uploadedParts: [],
      createdAt: input.createdAt || now,
      updatedAt: input.updatedAt || now,
      ...input,
    };
    store.push(doc);
    return cloneWithPopulates(doc, [], storesByField);
  };
  ModelObj.updateOne = async (filter: any, update: any) => {
    const doc = store.find((d) => matchesFilter(d, filter));
    if (!doc) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdate(doc, update);
    return { matchedCount: 1, modifiedCount: 1 };
  };
  ModelObj.updateMany = async (filter: any, update: any) => {
    let count = 0;
    for (const d of store) {
      if (matchesFilter(d, filter)) {
        applyUpdate(d, update);
        count++;
      }
    }
    return { matchedCount: count, modifiedCount: count };
  };
  ModelObj.deleteMany = async (filter: any = {}) => {
    const remaining = store.filter((d) => !matchesFilter(d, filter));
    const removed = store.length - remaining.length;
    store.length = 0;
    store.push(...remaining);
    return { deletedCount: removed };
  };
}

// Models, helpers and routes will be imported dynamically inside main() after process.env setup

// ─── Test Runner ─────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err?.stack || err?.message || err}`);
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function setActiveUser(userId: string | null, name = "Test", email = "t@z.io") {
  if (!userId) {
    activeSessionCookieValue = null;
    return;
  }
  activeSessionCookieValue = await encode({
    token: { id: userId, name, email },
    secret: process.env.NEXTAUTH_SECRET!,
  });
}

function startMockS3Server() {
  const objects = new Map<string, { data: Buffer; etag: string }>();
  const multipartUploads = new Map<string, { key: string; parts: Map<number, { data: Buffer; etag: string }> }>();

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathParts = reqUrl.pathname.replace(/^\/+/, "").split("/");
    const bucket = pathParts[0] || "";
    const key = decodeURIComponent(pathParts.slice(1).join("/"));
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);

      if (req.method === "POST" && reqUrl.searchParams.has("uploads")) {
        const uploadId = crypto.randomUUID();
        multipartUploads.set(uploadId, { key, parts: new Map() });
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(`<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`);
        return;
      }

      if (req.method === "POST" && reqUrl.searchParams.has("uploadId")) {
        const uploadId = reqUrl.searchParams.get("uploadId")!;
        const mp = multipartUploads.get(uploadId);
        if (!mp) {
          res.writeHead(404);
          res.end("<Error><Code>NoSuchUpload</Code></Error>");
          return;
        }
        const ordered = Array.from(mp.parts.entries()).sort((a, b) => a[0] - b[0]);
        const full = Buffer.concat(ordered.map(([, p]) => p.data));
        const etag = crypto.createHash("md5").update(full).digest("hex");
        objects.set(key, { data: full, etag });
        multipartUploads.delete(uploadId);
        res.writeHead(200, { "Content-Type": "application/xml", ETag: `"${etag}"` });
        res.end(`<CompleteMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><ETag>"${etag}"</ETag></CompleteMultipartUploadResult>`);
        return;
      }

      if (req.method === "POST" && reqUrl.searchParams.has("delete")) {
        const xml = body.toString("utf8");
        const matches = xml.matchAll(/<Key>(.*?)<\/Key>/g);
        for (const m of matches) objects.delete(m[1]);
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end("<DeleteResult></DeleteResult>");
        return;
      }

      if (req.method === "DELETE" && reqUrl.searchParams.has("uploadId")) {
        multipartUploads.delete(reqUrl.searchParams.get("uploadId")!);
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === "PUT" && reqUrl.searchParams.has("uploadId")) {
        const uploadId = reqUrl.searchParams.get("uploadId")!;
        const partNum = parseInt(reqUrl.searchParams.get("partNumber") || "1", 10);
        const mp = multipartUploads.get(uploadId);
        if (!mp) {
          res.writeHead(404);
          res.end();
          return;
        }
        const etag = crypto.createHash("md5").update(body).digest("hex");
        mp.parts.set(partNum, { data: body, etag });
        res.writeHead(200, { ETag: `"${etag}"` });
        res.end();
        return;
      }

      if (req.method === "PUT") {
        const etag = crypto.createHash("md5").update(body).digest("hex");
        objects.set(key, { data: body, etag });
        res.writeHead(200, { ETag: `"${etag}"` });
        res.end();
        return;
      }

      if (req.method === "HEAD") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Length": String(obj.data.byteLength), ETag: `"${obj.etag}"` });
        res.end();
        return;
      }

      if (req.method === "GET") {
        const obj = objects.get(key);
        if (!obj) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(obj.data.byteLength) });
        res.end(obj.data);
        return;
      }

      if (req.method === "DELETE") {
        objects.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(400);
      res.end();
    });
  });

  return { server, objects, multipartUploads };
}

async function main() {
  console.log("\n=== Zline Phase 3 Media Infrastructure & Encryption Test Suite ===\n");

  const { User } = await import("../lib/models/User");
  const { Chat } = await import("../lib/models/Chat");
  const { Message } = await import("../lib/models/Message");
  const { Device } = await import("../lib/models/Device");
  const { MediaObject } = await import("../lib/models/MediaObject");

  const userStore: DocRecord[] = [];
  const chatStore: DocRecord[] = [];
  const messageStore: DocRecord[] = [];
  const deviceStore: DocRecord[] = [];
  const mediaStore: DocRecord[] = [];

  attachInMemoryModel(User, "User", userStore);
  attachInMemoryModel(Chat, "Chat", chatStore);
  attachInMemoryModel(Message, "Message", messageStore);
  attachInMemoryModel(Device, "Device", deviceStore);
  attachInMemoryModel(MediaObject, "MediaObject", mediaStore);

  const {
    generateE2EKeypair,
    exportKeyToJwk,
    computeFingerprint,
  } = await import("../lib/crypto");
  const {
    encryptMediaForUpload,
    decryptDownloadedMedia,
    deriveChunkIv,
  } = await import("../lib/mediaCrypto");
  const {
    S3StorageProvider,
    LocalPrivateStorageProvider,
    createSignedBlobToken,
    verifySignedBlobToken,
    generateMediaObjectKey,
    isValidObjectKey,
    setStorageProviderOverrideForTests,
  } = await import("../lib/storage");
  const { buildPushNotificationForRecipient } = await import("../lib/push");
  const { POST: legacyUploadPost } = await import("../app/api/upload/route");
  const { POST: initMediaPost } = await import("../app/api/media/upload/init/route");
  const {
    PUT: chunkUploadPut,
    GET: chunkStatusGet,
  } = await import("../app/api/media/upload/chunk/route");
  const { POST: completeMediaPost } = await import("../app/api/media/upload/complete/route");
  const { POST: abortMediaPost } = await import("../app/api/media/upload/abort/route");
  const { GET: downloadMediaGet } = await import("../app/api/media/download/route");
  const { GET: blobStreamGet } = await import("../app/api/media/blob/route");
  const { POST: cleanupMediaPost } = await import("../app/api/media/cleanup/route");
  const { POST: sendMessagePost, GET: fetchMessagesGet } = await import("../app/api/messages/route");
  const { POST: deleteMessagePost } = await import("../app/api/messages/delete/route");

  async function makeDevice(userId: string, deviceId: string) {
    const kp = await generateE2EKeypair();
    const publicKey = await exportKeyToJwk(kp.publicKey);
    const privateKey = await exportKeyToJwk(kp.privateKey);
    const fingerprint = await computeFingerprint(publicKey);
    await Device.create({
      deviceId,
      userId: new mongoose.Types.ObjectId(userId),
      deviceName: `Test ${deviceId}`,
      deviceType: "browser",
      publicKey,
      fingerprint,
      isVerified: true,
      isRevoked: false,
    });
    return { deviceId, userId, publicKey, privateKey };
  }

  const aliceId = new mongoose.Types.ObjectId().toString();
  const bobId = new mongoose.Types.ObjectId().toString();
  const eveId = new mongoose.Types.ObjectId().toString();
  const blockedId = new mongoose.Types.ObjectId().toString();

  await User.create({ _id: new mongoose.Types.ObjectId(aliceId), name: "Alice", email: "alice@z.io", username: "alice" });
  await User.create({ _id: new mongoose.Types.ObjectId(bobId), name: "Bob", email: "bob@z.io", username: "bob" });
  await User.create({ _id: new mongoose.Types.ObjectId(eveId), name: "Eve", email: "eve@z.io", username: "eve" });
  await User.create({
    _id: new mongoose.Types.ObjectId(blockedId),
    name: "BlockedUser",
    email: "blk@z.io",
    username: "blocked",
    blockedUsers: [new mongoose.Types.ObjectId(aliceId)],
  });

  const chat = await Chat.create({
    users: [new mongoose.Types.ObjectId(aliceId), new mongoose.Types.ObjectId(bobId)],
    isGroup: false,
    status: "accepted",
    disappearingTimer: 86400,
  });
  const chatId = chat._id.toString();

  const aliceDev1 = await makeDevice(aliceId, "dev_alice_1");
  const aliceDev2 = await makeDevice(aliceId, "dev_alice_2");
  const bobDev1 = await makeDevice(bobId, "dev_bob_1");
  const bobDev2 = await makeDevice(bobId, "dev_bob_2");
  const eveDev = await makeDevice(eveId, "dev_eve_1");

  // ── 1. Client-Side Media Encryption & Multi-Device Key Wrapping ────────────
  await runTest("1. Client-side AES-256-GCM + RSA-OAEP-256 single-part media & metadata E2EE", async () => {
    const secretMarker = "CONFIDENTIAL_PASSPORT_IMAGE_BYTES_12345";
    const plain = new TextEncoder().encode(secretMarker);
    const thumb = new TextEncoder().encode("TINY_THUMB_JPEG_BYTES");

    const pkg = await encryptMediaForUpload(
      plain,
      { fileName: "passport_scan.png", mimeType: "image/png", originalSize: plain.byteLength },
      [
        { deviceId: bobDev1.deviceId, userId: bobId, publicKey: bobDev1.publicKey },
        { deviceId: bobDev2.deviceId, userId: bobId, publicKey: bobDev2.publicKey },
        { deviceId: aliceDev2.deviceId, userId: aliceId, publicKey: aliceDev2.publicKey },
      ],
      { deviceId: aliceDev1.deviceId, userId: aliceId, publicKey: aliceDev1.publicKey },
      { thumbnailBytes: thumb }
    );

    assert(pkg.uploadMode === "single", "Expected single-part upload mode");
    assert(pkg.keyEnvelopes.length === 4, "Expected 4 device envelopes");
    const cipherStr = Buffer.from(pkg.encryptedChunks[0]).toString("utf8");
    assert(!cipherStr.includes("CONFIDENTIAL"), "Ciphertext leaked plaintext");
    assert(!pkg.encryptedMetadata.includes("passport_scan"), "Encrypted metadata leaked filename");

    // Verify all 4 authorized devices decrypt identically
    for (const dev of [aliceDev1, aliceDev2, bobDev1, bobDev2]) {
      const dec = await decryptDownloadedMedia(pkg.encryptedChunks[0], {
        mediaIv: pkg.mediaIv,
        chunkCount: 1,
        chunkSize: pkg.chunkSize,
        keyEnvelopes: pkg.keyEnvelopes,
        currentDeviceId: dev.deviceId,
        myPrivateKeyJwk: dev.privateKey,
        encryptedMetadata: pkg.encryptedMetadata,
        metadataIv: pkg.metadataIv,
      });
      assert(new TextDecoder().decode(dec.plaintext) === secretMarker, `Plaintext mismatch for ${dev.deviceId}`);
      assert(dec.metadata?.fileName === "passport_scan.png", `Metadata filename mismatch for ${dev.deviceId}`);
    }

    // Verify unauthorized Eve device is rejected
    let eveRejected = false;
    try {
      await decryptDownloadedMedia(pkg.encryptedChunks[0], {
        mediaIv: pkg.mediaIv,
        chunkCount: 1,
        chunkSize: pkg.chunkSize,
        keyEnvelopes: pkg.keyEnvelopes,
        currentDeviceId: eveDev.deviceId,
        myPrivateKeyJwk: eveDev.privateKey,
      });
    } catch (e: any) {
      eveRejected = e?.code === "NO_ENVELOPE_FOR_DEVICE";
    }
    assert(eveRejected, "Unauthorized device should fail with NO_ENVELOPE_FOR_DEVICE");
  });

  await runTest("2. Chunked encryption roundtrip & tamper/reorder AAD rejection", async () => {
    const chunkSize = 64 * 1024; // 64 KiB chunks for test speed
    const raw = crypto.randomBytes(chunkSize * 2 + 12345);
    const pkg = await encryptMediaForUpload(
      raw,
      { fileName: "large_video.mp4", mimeType: "video/mp4", originalSize: raw.byteLength },
      [{ deviceId: bobDev1.deviceId, userId: bobId, publicKey: bobDev1.publicKey }],
      { deviceId: aliceDev1.deviceId, userId: aliceId, publicKey: aliceDev1.publicKey },
      { chunkSize }
    );

    assert(pkg.uploadMode === "multipart", "Expected multipart mode");
    assert(pkg.chunkCount === 3, `Expected 3 chunks, got ${pkg.chunkCount}`);

    const iv0 = deriveChunkIv(Buffer.from(pkg.mediaIv, "base64"), 0);
    const iv1 = deriveChunkIv(Buffer.from(pkg.mediaIv, "base64"), 1);
    assert(Buffer.compare(Buffer.from(iv0), Buffer.from(iv1)) !== 0, "Chunk IVs must be unique");

    const concatenated = Buffer.concat(pkg.encryptedChunks.map((c) => Buffer.from(c)));
    const dec = await decryptDownloadedMedia(concatenated, {
      mediaIv: pkg.mediaIv,
      chunkCount: pkg.chunkCount,
      chunkSize: pkg.chunkSize,
      keyEnvelopes: pkg.keyEnvelopes,
      currentDeviceId: bobDev1.deviceId,
      myPrivateKeyJwk: bobDev1.privateKey,
    });
    assert(Buffer.compare(Buffer.from(dec.plaintext), raw) === 0, "Reassembled decrypted bytes differ");

    // Reorder chunks 0 and 1 -> must fail AAD integrity check
    const reordered = Buffer.concat([
      Buffer.from(pkg.encryptedChunks[1]),
      Buffer.from(pkg.encryptedChunks[0]),
      Buffer.from(pkg.encryptedChunks[2]),
    ]);
    let tamperCaught = false;
    try {
      await decryptDownloadedMedia(reordered, {
        mediaIv: pkg.mediaIv,
        chunkCount: pkg.chunkCount,
        chunkSize: pkg.chunkSize,
        keyEnvelopes: pkg.keyEnvelopes,
        currentDeviceId: bobDev1.deviceId,
        myPrivateKeyJwk: bobDev1.privateKey,
      });
    } catch (e: any) {
      tamperCaught = e?.code === "INTEGRITY_CHECK_FAILED";
    }
    assert(tamperCaught, "Reordered encrypted chunks must fail AAD authentication");
  });

  // ── 2. Storage Providers (LocalPrivate + S3StorageProvider with Presigned URLs) ──
  await runTest("3. LocalPrivateStorageProvider path traversal prevention & signed blob tokens", async () => {
    const local = new LocalPrivateStorageProvider(TEST_STORAGE_DIR);
    assert(isValidObjectKey(generateMediaObjectKey(chatId, "media")), "Valid key expected");
    assert(!isValidObjectKey("../../etc/passwd"), "Traversal key must fail validation");

    let blocked = false;
    try {
      await local.putObject("../escape.enc", Buffer.from("bad"));
    } catch {
      blocked = true;
    }
    assert(blocked, "Path traversal putObject must throw");

    const tok = createSignedBlobToken(
      { mediaId: "00000000-0000-4000-8000-000000000001", objectKey: generateMediaObjectKey(chatId, "media"), userId: aliceId },
      60
    );
    assert(verifySignedBlobToken(tok).valid, "Valid signed blob token should verify");
    const tampered = tok.slice(0, -4) + "abcd";
    assert(!verifySignedBlobToken(tampered).valid, "Tampered signed blob token must reject");
  });

  await runTest("4. S3StorageProvider presigned PUT/GET & multipart upload via loopback HTTP S3 mock", async () => {
    const mock = startMockS3Server();
    await new Promise<void>((r) => mock.server.listen(0, "127.0.0.1", () => r()));
    const port = (mock.server.address() as any).port;

    try {
      const s3 = new S3StorageProvider({
        endpoint: `http://127.0.0.1:${port}`,
        region: "us-east-1",
        bucket: "zline-private-test",
        accessKeyId: "test-access-key",
        secretAccessKey: "test-secret-key",
        forcePathStyle: true,
        directPresignedUpload: true,
      });

      const key = generateMediaObjectKey(chatId, "media");
      const putUrl = await s3.getSignedUploadUrl(key, 60);
      assert(putUrl && putUrl.includes("X-Amz-Signature="), "Expected SigV4 presigned PUT URL");

      const payload = Buffer.from("ENCRYPTED_S3_CIPHERTEXT_BLOB");
      const putRes = await fetch(putUrl!, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: payload,
      });
      assert(putRes.ok, `Presigned S3 PUT failed: ${putRes.status}`);

      const head = await s3.headObject(key);
      assert(head.exists && head.contentLength === payload.byteLength, "S3 headObject mismatch");

      const getUrl = await s3.getSignedDownloadUrl(key, 60);
      assert(getUrl && getUrl.includes("X-Amz-Signature="), "Expected SigV4 presigned GET URL");
      const getRes = await fetch(getUrl!);
      assert(getRes.ok, "Presigned S3 GET failed");
      const downloaded = Buffer.from(await getRes.arrayBuffer());
      assert(Buffer.compare(downloaded, payload) === 0, "S3 downloaded bytes differ");

      // Multipart test via S3StorageProvider
      const mpKey = generateMediaObjectKey(chatId, "media");
      const uploadId = await s3.createMultipartUpload(mpKey);
      const p1 = await s3.uploadPart(mpKey, uploadId, 1, Buffer.from("PART1_"));
      const p2 = await s3.uploadPart(mpKey, uploadId, 2, Buffer.from("PART2"));
      await s3.completeMultipartUpload(mpKey, uploadId, [
        { partNumber: 1, etag: p1.etag },
        { partNumber: 2, etag: p2.etag },
      ]);
      const mpHead = await s3.headObject(mpKey);
      assert(mpHead.exists && mpHead.contentLength === 11, "Completed S3 multipart size mismatch");

      await s3.deleteObjects([key, mpKey]);
      assert(!(await s3.headObject(key)).exists, "S3 object should be deleted");
    } finally {
      await new Promise<void>((r) => mock.server.close(() => r()));
    }
  });

  // Ensure local private storage provider for HTTP route integration tests
  setStorageProviderOverrideForTests(new LocalPrivateStorageProvider(TEST_STORAGE_DIR));

  // ── 3. Legacy /api/upload Deprecation & Direct Base64 Rejection ────────────
  await runTest("5. Legacy /api/upload disabled (410) & /api/messages rejects plaintext Base64", async () => {
    await setActiveUser(aliceId, "Alice");
    const legRes = await legacyUploadPost();
    assert(legRes.status === 410, `Expected 410 from legacy /api/upload, got ${legRes.status}`);

    const b64MsgRes = await sendMessagePost(
      new Request("http://localhost/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId,
          type: "image",
          fileUrl: "data:image/png;base64,iVBORw0KGgo=",
          fileName: "leak.png",
        }),
      })
    );
    assert(b64MsgRes.status === 400, `Expected 400 rejecting Base64 fileUrl, got ${b64MsgRes.status}`);
  });

  // ── 4. End-to-End Encrypted Media Upload -> Message -> Download -> Decrypt ─
  let attachedMessageId = "";
  let attachedMediaId = "";
  const originalPhotoBytes = crypto.randomBytes(4096);
  const originalThumbBytes = crypto.randomBytes(512);

  await runTest("6. Full E2EE media upload, attachment to message, push privacy, & signed download", async () => {
    await setActiveUser(aliceId, "Alice");

    const pkg = await encryptMediaForUpload(
      originalPhotoBytes,
      { fileName: "secret_photo.jpg", mimeType: "image/jpeg", originalSize: originalPhotoBytes.byteLength },
      [{ deviceId: bobDev1.deviceId, userId: bobId, publicKey: bobDev1.publicKey }],
      { deviceId: aliceDev1.deviceId, userId: aliceId, publicKey: aliceDev1.publicKey },
      { thumbnailBytes: originalThumbBytes }
    );

    const initRes = await initMediaPost(
      new Request("http://localhost/api/media/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId,
          mediaType: "image",
          originalSize: pkg.originalSize,
          encryptedSize: pkg.encryptedSize,
          uploadMode: "single",
          chunkSize: pkg.chunkSize,
          totalParts: 1,
          cryptoVersion: pkg.cryptoVersion,
          mediaIv: pkg.mediaIv,
          metadataIv: pkg.metadataIv,
          encryptedMetadata: pkg.encryptedMetadata,
          keyEnvelopes: pkg.keyEnvelopes,
          senderDeviceId: aliceDev1.deviceId,
          hasThumbnail: true,
          thumbnailIv: pkg.thumbnailIv,
          thumbnailEncryptedSize: pkg.encryptedThumbnail!.byteLength,
          idempotencyKey: "upload_key_single_0001",
        }),
      })
    );
    assert(initRes.status === 201, `Init failed: ${initRes.status}`);
    const initJson = await initRes.json();
    attachedMediaId = initJson.mediaId;

    // Upload encrypted media + encrypted thumbnail
    const chunkPut = await chunkUploadPut(
      new Request(`http://localhost/api/media/upload/chunk?mediaId=${attachedMediaId}&partNumber=1`, {
        method: "PUT",
        body: Buffer.from(pkg.encryptedChunks[0]),
      })
    );
    assert(chunkPut.status === 200, "Chunk PUT failed");

    const thumbPut = await chunkUploadPut(
      new Request(`http://localhost/api/media/upload/chunk?mediaId=${attachedMediaId}&kind=thumbnail`, {
        method: "PUT",
        body: Buffer.from(pkg.encryptedThumbnail!),
      })
    );
    assert(thumbPut.status === 200, "Thumb PUT failed");

    const compRes = await completeMediaPost(
      new Request("http://localhost/api/media/upload/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: attachedMediaId, thumbnailUploaded: true }),
      })
    );
    assert(compRes.status === 200, "Complete failed");

    // Attach to chat message
    const msgRes = await sendMessagePost(
      new Request("http://localhost/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId,
          type: "image",
          mediaId: attachedMediaId,
          mediaEncrypted: true,
          content: "",
          clientMessageId: "client_msg_media_0001",
        }),
      })
    );
    assert(msgRes.status === 201, `Send message failed: ${msgRes.status}`);
    const msgJson = await msgRes.json();
    attachedMessageId = msgJson._id;

    // Verify zero plaintext leakage in DB
    const storedMsg = messageStore.find((m) => m._id.toString() === attachedMessageId)!;
    assert(!storedMsg.fileUrl, "Message must not store fileUrl / Base64");
    assert(!storedMsg.fileName, "Message must not store plaintext fileName");
    assert(storedMsg.mediaEncrypted === true, "mediaEncrypted must be true");
    assert(storedMsg.mediaObjectKey && !storedMsg.mediaObjectKey.includes("secret_photo"), "ObjectKey leaked filename");

    // Duplicate attachment attempt to second message must fail with 409
    const dupAttachRes = await sendMessagePost(
      new Request("http://localhost/api/messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId,
          type: "image",
          mediaId: attachedMediaId,
          mediaEncrypted: true,
          clientMessageId: "client_msg_media_0002",
        }),
      })
    );
    assert(dupAttachRes.status === 409, `Duplicate attach should return 409, got ${dupAttachRes.status}`);

    // Verify push payload privacy
    const push = buildPushNotificationForRecipient(
      { _id: bobId, settings: { notificationPreview: true } },
      new Set(),
      {
        chatId,
        senderId: aliceId,
        senderName: "Alice",
        isGroup: false,
        type: "image",
        isEncrypted: true,
      }
    );
    assert(push?.body === "🔒 Encrypted photo", `Unexpected push body: ${push?.body}`);

    // Bob downloads signed URL, streams encrypted bytes, and decrypts on Bob's device
    await setActiveUser(bobId, "Bob");
    const dlAuthRes = await downloadMediaGet(
      new Request(`http://localhost/api/media/download?messageId=${attachedMessageId}`)
    );
    assert(dlAuthRes.status === 200, `Download auth failed: ${dlAuthRes.status}`);
    const dlAuth = await dlAuthRes.json();
    assert(dlAuth.downloadUrl.startsWith("/api/media/blob?token="), "Expected signed blob URL");
    assert(dlAuth.thumbnailDownloadUrl?.startsWith("/api/media/blob?token="), "Expected signed thumb URL");

    const blobRes = await blobStreamGet(new Request(`http://localhost${dlAuth.downloadUrl}`));
    assert(blobRes.status === 200, `Blob stream failed: ${blobRes.status}`);
    assert(blobRes.headers.get("content-type") === "application/octet-stream", "Unexpected blob content-type");
    assert(blobRes.headers.get("cache-control")?.includes("no-store"), "Missing no-store header");

    const encBlobBytes = new Uint8Array(await blobRes.arrayBuffer());
    const decrypted = await decryptDownloadedMedia(encBlobBytes, {
      mediaIv: dlAuth.mediaMeta.mediaIv,
      chunkCount: dlAuth.mediaMeta.mediaChunkCount,
      chunkSize: dlAuth.mediaMeta.mediaChunkSize,
      keyEnvelopes: dlAuth.mediaMeta.mediaKeyEnvelopes,
      currentDeviceId: bobDev1.deviceId,
      myPrivateKeyJwk: bobDev1.privateKey,
      encryptedMetadata: dlAuth.mediaMeta.mediaEncryptedMetadata,
      metadataIv: dlAuth.mediaMeta.mediaMetadataIv,
    });
    assert(Buffer.compare(Buffer.from(decrypted.plaintext), originalPhotoBytes) === 0, "Decrypted media differs from original");
    assert(decrypted.metadata?.fileName === "secret_photo.jpg", "Decrypted metadata filename mismatch");
  });

  // ── 5. Authorization, Rate/Size Limits & Token Scoping ─────────────────────
  await runTest("7. Unauthorized upload/download, cross-user blob token, & size limit enforcement", async () => {
    // Unauthenticated
    await setActiveUser(null);
    const unauthDl = await downloadMediaGet(
      new Request(`http://localhost/api/media/download?messageId=${attachedMessageId}`)
    );
    assert(unauthDl.status === 401, "Unauthenticated download must return 401");

    // Non-member Eve cannot download Bob/Alice media
    await setActiveUser(eveId, "Eve");
    const eveDl = await downloadMediaGet(
      new Request(`http://localhost/api/media/download?messageId=${attachedMessageId}`)
    );
    assert(eveDl.status === 403, "Non-member download must return 403");

    // Eve cannot upload into Alice-Bob chat
    const eveInit = await initMediaPost(
      new Request("http://localhost/api/media/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId,
          mediaType: "file",
          originalSize: 1000,
          encryptedSize: 1016,
          uploadMode: "single",
          chunkSize: 1024,
          totalParts: 1,
          cryptoVersion: "3.0-media",
          mediaIv: Buffer.alloc(12, 1).toString("base64"),
          metadataIv: Buffer.alloc(12, 2).toString("base64"),
          encryptedMetadata: "ciphertext_meta",
          keyEnvelopes: [{ deviceId: eveDev.deviceId, encryptedKey: "x".repeat(40) }],
        }),
      })
    );
    assert(eveInit.status === 403, `Non-member upload init must return 403, got ${eveInit.status}`);

    // Eve cannot replay Bob's signed blob URL
    await setActiveUser(bobId, "Bob");
    const bobDl = await (
      await downloadMediaGet(new Request(`http://localhost/api/media/download?messageId=${attachedMessageId}`))
    ).json();
    await setActiveUser(eveId, "Eve");
    const replayRes = await blobStreamGet(new Request(`http://localhost${bobDl.downloadUrl}`));
    assert(replayRes.status === 403, `Cross-user blob token replay must return 403, got ${replayRes.status}`);

    // Blocked user cannot initiate media upload to Alice
    await setActiveUser(blockedId, "Blocked");
    const blkInit = await initMediaPost(
      new Request("http://localhost/api/media/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          receiverId: aliceId,
          mediaType: "file",
          originalSize: 1000,
          encryptedSize: 1016,
          uploadMode: "single",
          chunkSize: 1024,
          totalParts: 1,
          cryptoVersion: "3.0-media",
          mediaIv: Buffer.alloc(12, 1).toString("base64"),
          metadataIv: Buffer.alloc(12, 2).toString("base64"),
          encryptedMetadata: "ciphertext_meta",
          keyEnvelopes: [{ deviceId: eveDev.deviceId, encryptedKey: "x".repeat(40) }],
        }),
      })
    );
    assert(blkInit.status === 403, `Blocked user init should return 403, got ${blkInit.status}`);

    // File exceeding MAX_UPLOAD_SIZE_MB (15MB) rejected with 413
    await setActiveUser(aliceId, "Alice");
    const bigRes = await initMediaPost(
      new Request("http://localhost/api/media/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId,
          mediaType: "file",
          originalSize: 20 * 1024 * 1024,
          encryptedSize: 20 * 1024 * 1024 + 64,
          uploadMode: "multipart",
          chunkSize: 5 * 1024 * 1024,
          totalParts: 4,
          cryptoVersion: "3.0-media",
          mediaIv: Buffer.alloc(12, 1).toString("base64"),
          metadataIv: Buffer.alloc(12, 2).toString("base64"),
          encryptedMetadata: "ciphertext_meta",
          keyEnvelopes: [{ deviceId: aliceDev1.deviceId, encryptedKey: "x".repeat(40) }],
        }),
      })
    );
    assert(bigRes.status === 413, `Oversized upload init must return 413, got ${bigRes.status}`);
  });

  // ── 6. Resumable Multipart Upload & Interruption Recovery ──────────────────
  await runTest("8. Resumable multipart upload across interruption with idempotencyKey", async () => {
    await setActiveUser(aliceId, "Alice");
    const chunkSize = 8192;
    const rawDoc = crypto.randomBytes(chunkSize * 2 + 500);
    const pkg = await encryptMediaForUpload(
      rawDoc,
      { fileName: "design_spec.pdf", mimeType: "application/pdf", originalSize: rawDoc.byteLength },
      [{ deviceId: bobDev1.deviceId, userId: bobId, publicKey: bobDev1.publicKey }],
      { deviceId: aliceDev1.deviceId, userId: aliceId, publicKey: aliceDev1.publicKey },
      { chunkSize }
    );
    assert(pkg.chunkCount === 3, "Expected 3 chunks");

    const initBody = {
      chatId,
      mediaType: "file",
      originalSize: pkg.originalSize,
      encryptedSize: pkg.encryptedSize,
      uploadMode: "multipart",
      chunkSize: pkg.chunkSize,
      totalParts: 3,
      cryptoVersion: pkg.cryptoVersion,
      mediaIv: pkg.mediaIv,
      metadataIv: pkg.metadataIv,
      encryptedMetadata: pkg.encryptedMetadata,
      keyEnvelopes: pkg.keyEnvelopes,
      senderDeviceId: aliceDev1.deviceId,
      idempotencyKey: "resumable_mp_key_001",
    };

    const r1 = await (
      await initMediaPost(
        new Request("http://localhost/api/media/upload/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(initBody),
        })
      )
    ).json();
    const mpMediaId = r1.mediaId;

    // Upload part 1 and part 2 only, then simulate network drop
    await chunkUploadPut(
      new Request(`http://localhost/api/media/upload/chunk?mediaId=${mpMediaId}&partNumber=1`, {
        method: "PUT",
        body: Buffer.from(pkg.encryptedChunks[0]),
      })
    );
    await chunkUploadPut(
      new Request(`http://localhost/api/media/upload/chunk?mediaId=${mpMediaId}&partNumber=2`, {
        method: "PUT",
        body: Buffer.from(pkg.encryptedChunks[1]),
      })
    );

    // Incomplete complete() must reject with missingParts: [3]
    const prematureComplete = await completeMediaPost(
      new Request("http://localhost/api/media/upload/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: mpMediaId }),
      })
    );
    assert(prematureComplete.status === 400, "Completing with missing parts must fail 400");

    // Resume via identical idempotencyKey -> returns same mediaId & [1, 2] uploaded
    const resumeRes = await initMediaPost(
      new Request("http://localhost/api/media/upload/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(initBody),
      })
    );
    assert(resumeRes.status === 200, "Resume init should return 200");
    const resumeData = await resumeRes.json();
    assert(resumeData.mediaId === mpMediaId, "Resume returned different mediaId");
    assert(
      resumeData.uploadedPartNumbers.length === 2 &&
        resumeData.uploadedPartNumbers.includes(1) &&
        resumeData.uploadedPartNumbers.includes(2),
      "Resume should report parts 1 and 2 uploaded"
    );

    const statusGetRes = await chunkStatusGet(
      new Request(`http://localhost/api/media/upload/chunk?mediaId=${mpMediaId}`)
    );
    assert(statusGetRes.status === 200, "Upload status GET failed");

    // Upload missing part 3 & complete
    await chunkUploadPut(
      new Request(`http://localhost/api/media/upload/chunk?mediaId=${mpMediaId}&partNumber=3`, {
        method: "PUT",
        body: Buffer.from(pkg.encryptedChunks[2]),
      })
    );
    const finRes = await completeMediaPost(
      new Request("http://localhost/api/media/upload/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: mpMediaId }),
      })
    );
    assert(finRes.status === 200, "Resumed multipart complete failed");

    // Attach to message & verify Bob decrypts exact original file
    const mpMsg = await (
      await sendMessagePost(
        new Request("http://localhost/api/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId,
            type: "file",
            mediaId: mpMediaId,
            mediaEncrypted: true,
            clientMessageId: "client_mp_msg_001",
          }),
        })
      )
    ).json();

    await setActiveUser(bobId, "Bob");
    const dlInfo = await (
      await downloadMediaGet(new Request(`http://localhost/api/media/download?messageId=${mpMsg._id}`))
    ).json();
    const encBytes = new Uint8Array(
      await (await blobStreamGet(new Request(`http://localhost${dlInfo.downloadUrl}`))).arrayBuffer()
    );
    const dec = await decryptDownloadedMedia(encBytes, {
      mediaIv: dlInfo.mediaMeta.mediaIv,
      chunkCount: dlInfo.mediaMeta.mediaChunkCount,
      chunkSize: dlInfo.mediaMeta.mediaChunkSize,
      keyEnvelopes: dlInfo.mediaMeta.mediaKeyEnvelopes,
      currentDeviceId: bobDev1.deviceId,
      myPrivateKeyJwk: bobDev1.privateKey,
      encryptedMetadata: dlInfo.mediaMeta.mediaEncryptedMetadata,
      metadataIv: dlInfo.mediaMeta.mediaMetadataIv,
    });
    assert(Buffer.compare(Buffer.from(dec.plaintext), rawDoc) === 0, "Resumed multipart decrypted bytes differ");
    assert(dec.metadata?.fileName === "design_spec.pdf", "Multipart metadata mismatch");
  });

  // ── 7. Deletion, Expiration Cleanup & Legacy Base64 Compatibility ──────────
  await runTest("9. deleteForMe preserves object for peer; deleteForEveryone removes storage blob", async () => {
    // Bob deletes attachedMessageId "for me"
    await setActiveUser(bobId, "Bob");
    const delMeRes = await deleteMessagePost(
      new Request("http://localhost/api/messages/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: attachedMessageId, scope: "me" }),
      })
    );
    assert(delMeRes.status === 200, "deleteForMe failed");

    // Bob can no longer download it, but Alice still can
    const bobBlockedDl = await downloadMediaGet(
      new Request(`http://localhost/api/media/download?messageId=${attachedMessageId}`)
    );
    assert(bobBlockedDl.status === 404, "Deleted-for-me user should not download media");

    await setActiveUser(aliceId, "Alice");
    const aliceStillDl = await downloadMediaGet(
      new Request(`http://localhost/api/media/download?messageId=${attachedMessageId}`)
    );
    assert(aliceStillDl.status === 200, "Sender should still access media after peer deleteForMe");

    const mediaDocBefore = mediaStore.find((m) => m.mediaId === attachedMediaId)!;
    const local = new LocalPrivateStorageProvider(TEST_STORAGE_DIR);
    assert((await local.headObject(mediaDocBefore.objectKey)).exists, "Blob should exist before deleteForEveryone");

    // Alice deletes for everyone -> encrypted blob & thumbnail wiped from storage
    const delAllRes = await deleteMessagePost(
      new Request("http://localhost/api/messages/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: attachedMessageId, scope: "everyone" }),
      })
    );
    assert(delAllRes.status === 200, "deleteForEveryone failed");
    assert(!(await local.headObject(mediaDocBefore.objectKey)).exists, "Object must be deleted on deleteForEveryone");
    if (mediaDocBefore.thumbnailObjectKey) {
      assert(!(await local.headObject(mediaDocBefore.thumbnailObjectKey)).exists, "Thumb must be deleted");
    }

    const postDelDl = await downloadMediaGet(
      new Request(`http://localhost/api/media/download?messageId=${attachedMessageId}`)
    );
    assert(postDelDl.status === 410, `Expected 410 after deleteForEveryone, got ${postDelDl.status}`);
  });

  await runTest("10. Expiration/orphan cleanup endpoint auth + storage purge & abort upload", async () => {
    await setActiveUser(aliceId, "Alice");
    // Create an upload and abort it explicitly
    const abortInit = await (
      await initMediaPost(
        new Request("http://localhost/api/media/upload/init", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId,
            mediaType: "voice",
            originalSize: 128,
            encryptedSize: 144,
            uploadMode: "single",
            chunkSize: 1024,
            totalParts: 1,
            cryptoVersion: "3.0-media",
            mediaIv: Buffer.alloc(12, 3).toString("base64"),
            metadataIv: Buffer.alloc(12, 4).toString("base64"),
            encryptedMetadata: "ciphertext_meta",
            keyEnvelopes: [{ deviceId: aliceDev1.deviceId, encryptedKey: "x".repeat(40) }],
          }),
        })
      )
    ).json();
    await chunkUploadPut(
      new Request(`http://localhost/api/media/upload/chunk?mediaId=${abortInit.mediaId}&partNumber=1`, {
        method: "PUT",
        body: Buffer.alloc(144, 7),
      })
    );
    const abortRes = await abortMediaPost(
      new Request("http://localhost/api/media/upload/abort", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mediaId: abortInit.mediaId }),
      })
    );
    assert(abortRes.status === 200, "Abort upload failed");

    // Seed an expired MediaObject whose file is on disk
    const expiredKey = generateMediaObjectKey(chatId, "media");
    const local = new LocalPrivateStorageProvider(TEST_STORAGE_DIR);
    await local.putObject(expiredKey, Buffer.from("EXPIRED_ENCRYPTED_BYTES"));
    await MediaObject.create({
      mediaId: crypto.randomUUID(),
      objectKey: expiredKey,
      uploaderId: new mongoose.Types.ObjectId(aliceId),
      chatId: new mongoose.Types.ObjectId(chatId),
      mediaType: "image",
      status: "attached",
      uploadMode: "single",
      chunkSize: 1024,
      totalParts: 1,
      originalSize: 10,
      encryptedSize: 23,
      mediaIv: Buffer.alloc(12, 5).toString("base64"),
      encryptedMetadata: "meta",
      metadataIv: Buffer.alloc(12, 6).toString("base64"),
      keyEnvelopes: [{ deviceId: aliceDev1.deviceId, encryptedKey: "x".repeat(40) }],
      uploadExpiresAt: new Date(Date.now() - 10_000),
      expiresAt: new Date(Date.now() - 5_000),
    });

    // Unauthenticated / wrong secret cleanup rejected
    const badCleanup = await cleanupMediaPost(
      new Request("http://localhost/api/media/cleanup", {
        method: "POST",
        headers: { Authorization: "Bearer wrong_secret" },
      })
    );
    assert(badCleanup.status === 401, "Unauthorized cleanup must fail 401");

    const goodCleanup = await cleanupMediaPost(
      new Request("http://localhost/api/media/cleanup", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
      })
    );
    assert(goodCleanup.status === 200, "Authorized cleanup failed");
    const cleanJson = await goodCleanup.json();
    assert(cleanJson.cleanedCount >= 1, "Expected at least 1 expired media cleaned");
    assert(!(await local.headObject(expiredKey)).exists, "Expired object should be deleted from disk");
  });

  await runTest("11. Legacy Base64 message attachments remain readable for backward compatibility", async () => {
    const legacyDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ";
    await Message.create({
      chat: new mongoose.Types.ObjectId(chatId),
      sender: new mongoose.Types.ObjectId(aliceId),
      content: "",
      type: "image",
      fileUrl: legacyDataUrl,
      fileName: "legacy_photo.png",
      fileSize: 64,
    });

    await setActiveUser(bobId, "Bob");
    const getRes = await fetchMessagesGet(
      new Request(`http://localhost/api/messages?chatId=${chatId}&limit=50`)
    );
    assert(getRes.status === 200, "GET messages failed");
    const data = await getRes.json();
    const legacyMsg = data.messages.find((m: any) => m.fileName === "legacy_photo.png");
    assert(legacyMsg && legacyMsg.fileUrl === legacyDataUrl, "Legacy Base64 attachment must remain intact");
  });

  // Cleanup temp storage directory
  await fs.rm(TEST_STORAGE_DIR, { recursive: true, force: true }).catch(() => {});

  console.log(`\nResults: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Fatal test error:", err);
  process.exit(1);
});
