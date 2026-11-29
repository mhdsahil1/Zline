/**
 * Zline Phase 2 Messaging Reliability, Correctness & Synchronization Test Suite
 *
 * Tests real lib/messageSync helpers, lib/offlineQueue IndexedDB/fallback retry queue,
 * real Next.js API route handlers (messages GET/POST/PATCH, messages/delete, chats GET),
 * and live Socket.IO handlers over loopback TCP.
 */

import http from "http";
import crypto from "crypto";
import { Server as SocketIOServer } from "socket.io";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import mongoose from "mongoose";
import { encode } from "next-auth/jwt";

process.env.NEXTAUTH_SECRET = "zline_phase2_test_secret_at_least_32_bytes_long!";
process.env.MONGO_URI = "mongodb://127.0.0.1:27017/zline_phase2_test";
process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8";
process.env.VAPID_PRIVATE_KEY = "test_private_vapid_key_placeholder";

// Shim next/headers for App Router route handler execution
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

// Capture outgoing push notifications without network calls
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

// ─── Full-Featured In-Memory Mongo/Mongoose Adapter ────────────────────────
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

function getByPath(obj: any, path: string): any {
  const parts = path.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (cur instanceof Map) {
      cur = cur.get(part);
    } else {
      cur = cur[part];
    }
  }
  return cur;
}

function setByPath(obj: any, path: string, value: any) {
  const parts = path.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i];
    if (cur[p] === undefined || cur[p] === null) {
      cur[p] = {};
    }
    cur = cur[p];
  }
  const last = parts[parts.length - 1];
  if (cur instanceof Map) {
    cur.set(last, value);
  } else {
    cur[last] = value;
  }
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
          const list = target.map(toComparable);
          if (Array.isArray(docVal)) {
            if (!docVal.some((v) => list.includes(toComparable(v)))) return false;
          } else if (docVal === undefined || !list.includes(toComparable(docVal))) {
            return false;
          }
        } else if (op === "$nin") {
          const list = target.map(toComparable);
          if (Array.isArray(docVal)) {
            if (docVal.some((v) => list.includes(toComparable(v)))) return false;
          } else if (docVal !== undefined && list.includes(toComparable(docVal))) {
            return false;
          }
        } else if (op === "$all") {
          if (!Array.isArray(docVal)) return false;
          const docList = docVal.map(toComparable);
          if (!target.every((reqItem: any) => docList.includes(toComparable(reqItem)))) return false;
        } else if (op === "$ne") {
          if (Array.isArray(docVal)) {
            if (docVal.some((v) => toComparable(v) === toComparable(target))) return false;
          } else if (target === null) {
            if (docVal === null) return false;
          } else if (docVal !== undefined && docVal !== null && toComparable(docVal) === toComparable(target)) {
            return false;
          }
        } else if (op === "$gt") {
          if (docVal === undefined || docVal === null) return false;
          const a = docVal instanceof Date ? docVal.getTime() : typeof docVal === "object" && docVal.toHexString ? docVal.toHexString() : docVal;
          const b = target instanceof Date ? target.getTime() : typeof target === "object" && target.toHexString ? target.toHexString() : target;
          if (!(a > b)) return false;
        } else if (op === "$gte") {
          if (docVal === undefined || docVal === null) return false;
          const a = docVal instanceof Date ? docVal.getTime() : typeof docVal === "object" && docVal.toHexString ? docVal.toHexString() : docVal;
          const b = target instanceof Date ? target.getTime() : typeof target === "object" && target.toHexString ? target.toHexString() : target;
          if (!(a >= b)) return false;
        } else if (op === "$lt") {
          if (docVal === undefined || docVal === null) return false;
          const a = docVal instanceof Date ? docVal.getTime() : typeof docVal === "object" && docVal.toHexString ? docVal.toHexString() : docVal;
          const b = target instanceof Date ? target.getTime() : typeof target === "object" && target.toHexString ? target.toHexString() : target;
          if (!(a < b)) return false;
        } else if (op === "$lte") {
          if (docVal === undefined || docVal === null) return false;
          const a = docVal instanceof Date ? docVal.getTime() : typeof docVal === "object" && docVal.toHexString ? docVal.toHexString() : docVal;
          const b = target instanceof Date ? target.getTime() : typeof target === "object" && target.toHexString ? target.toHexString() : target;
          if (!(a <= b)) return false;
        } else if (op === "$exists") {
          const exists = docVal !== undefined && docVal !== null;
          if (target !== exists) return false;
        } else if (op === "$elemMatch") {
          if (!Array.isArray(docVal)) return false;
          if (!docVal.some((elem) => matchesFilter(elem, target))) return false;
        }
      }
      return true;
    }
  }

  if (cond === null) {
    return docVal === null || docVal === undefined;
  }

  if (Array.isArray(docVal)) {
    return docVal.some((v) => toComparable(v) === toComparable(cond));
  }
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
    // Handle array of subdocuments dot-path (e.g. "readBy.userId")
    if (key.includes(".") && Array.isArray(doc[key.split(".")[0]])) {
      const [arrField, ...rest] = key.split(".");
      const subPath = rest.join(".");
      const arr = doc[arrField] as any[];
      const subVals = arr.map((item) => getByPath(item, subPath));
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
      if (k.includes(".")) {
        setByPath(doc, k, v);
      } else {
        doc[k] = v;
      }
    }
  }
  if (update.$inc) {
    for (const [k, delta] of Object.entries(update.$inc)) {
      doc[k] = (doc[k] || 0) + (delta as number);
    }
  }
  if (update.$push) {
    for (const [k, v] of Object.entries(update.$push)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      doc[k].push(v);
    }
  }
  if (update.$addToSet) {
    for (const [k, v] of Object.entries(update.$addToSet)) {
      if (!Array.isArray(doc[k])) doc[k] = [];
      if (!doc[k].some((item: any) => toComparable(item) === toComparable(v))) {
        doc[k].push(v);
      }
    }
  }
  const hasDollar = Object.keys(update).some((k) => k.startsWith("$"));
  if (!hasDollar) {
    Object.assign(doc, update);
  }
  doc.updatedAt = new Date();
}

interface RegistryEntry {
  store: DocRecord[];
  uniquePartialMessage?: boolean;
}

const collectionRegistry: Record<string, RegistryEntry> = {};

function wrapDoc(store: DocRecord[], doc: DocRecord): DocRecord {
  Object.defineProperty(doc, "save", {
    enumerable: false,
    configurable: true,
    value: async function () {
      doc.updatedAt = new Date();
      return doc;
    },
  });
  return doc;
}

function cloneWithPopulates(doc: DocRecord, populates: Array<{ path: string }>, storesByField: Record<string, DocRecord[]>) {
  const out = { ...doc };
  if (doc.lastReadAt instanceof Map) {
    out.lastReadAt = new Map(doc.lastReadAt);
  } else if (doc.lastReadAt && typeof doc.lastReadAt === "object") {
    out.lastReadAt = new Map(Object.entries(doc.lastReadAt));
  }

  const populatedPaths = new Set(populates.map((p) => p.path));

  for (const pop of populates) {
    const path = pop.path;
    if (path === "users" && Array.isArray(out.users)) {
      out.users = out.users.map((uid: any) => {
        const u = storesByField.User?.find((x) => toComparable(x._id) === toComparable(uid));
        return u ? { ...u } : uid;
      });
    } else if (path === "sender" && out.sender) {
      const u = storesByField.User?.find((x) => toComparable(x._id) === toComparable(out.sender));
      if (u) out.sender = { _id: u._id, name: u.name, email: u.email, image: u.image };
    } else if (path === "latestMessage" && out.latestMessage) {
      const m = storesByField.Message?.find((x) => toComparable(x._id) === toComparable(out.latestMessage));
      if (m) out.latestMessage = { ...m };
    } else if (path === "replyTo" && out.replyTo) {
      const m = storesByField.Message?.find((x) => toComparable(x._id) === toComparable(out.replyTo));
      if (m) {
        const senderDoc = storesByField.User?.find((x) => toComparable(x._id) === toComparable(m.sender));
        out.replyTo = {
          ...m,
          sender: senderDoc ? { _id: senderDoc._id, name: senderDoc.name } : m.sender,
        };
      }
    } else if (path === "readBy.userId" && Array.isArray(out.readBy)) {
      out.readBy = out.readBy.map((r: any) => {
        const u = storesByField.User?.find((x) => toComparable(x._id) === toComparable(r.userId));
        return { ...r, userId: u ? { _id: u._id, name: u.name } : r.userId };
      });
    } else if (path === "pinnedMessages" && Array.isArray(out.pinnedMessages)) {
      out.pinnedMessages = out.pinnedMessages.map((mid: any) => {
        const m = storesByField.Message?.find((x) => toComparable(x._id) === toComparable(mid));
        return m ? { ...m } : mid;
      });
    }
  }

  Object.defineProperty(out, "save", {
    enumerable: false,
    configurable: true,
    value: async function () {
      for (const [k, v] of Object.entries(out)) {
        if (!populatedPaths.has(k)) {
          doc[k] = v;
        }
      }
      doc.updatedAt = new Date();
      out.updatedAt = doc.updatedAt;
      return out;
    },
  });

  return out;
}

function sortDocs(docs: DocRecord[], sortSpec: Record<string, number> | null) {
  if (!sortSpec) return docs;
  const entries = Object.entries(sortSpec);
  return [...docs].sort((a, b) => {
    for (const [field, dir] of entries) {
      const av = a[field] instanceof Date ? a[field].getTime() : toComparable(a[field]);
      const bv = b[field] instanceof Date ? b[field].getTime() : toComparable(b[field]);
      if (av < bv) return -1 * dir;
      if (av > bv) return 1 * dir;
    }
    return 0;
  });
}

function makeQueryChain(
  getDocs: () => DocRecord[],
  singleResult: boolean,
  storesByField: Record<string, DocRecord[]>
) {
  let sortSpec: Record<string, number> | null = null;
  let limitCount: number | null = null;
  const populates: Array<{ path: string }> = [];

  const exec = async () => {
    let rows = getDocs();
    rows = sortDocs(rows, sortSpec);
    if (limitCount !== null) rows = rows.slice(0, limitCount);
    rows = rows.map((r) => cloneWithPopulates(r, populates, storesByField));
    return singleResult ? rows[0] ?? null : rows;
  };

  const chain: any = {
    select: () => chain,
    populate: (arg: any) => {
      if (typeof arg === "string") {
        populates.push({ path: arg });
      } else if (arg && typeof arg === "object") {
        populates.push({ path: arg.path });
      }
      return chain;
    },
    sort: (spec: Record<string, number>) => {
      sortSpec = spec;
      return chain;
    },
    limit: (n: number) => {
      limitCount = n;
      return chain;
    },
    lean: () => chain,
    then: (resolve: any, reject: any) => exec().then(resolve, reject),
    catch: (reject: any) => exec().catch(reject),
  };
  return chain;
}

function bindInMemoryStore(
  models: any[],
  store: DocRecord[],
  storesByField: Record<string, DocRecord[]>,
  opts?: { enforceClientMessageIdUnique?: boolean }
) {
  for (const Model of models) {
    Model.find = (filter: any = {}) =>
      makeQueryChain(() => store.filter((d) => matchesFilter(d, filter)).map((d) => wrapDoc(store, d)), false, storesByField);

    Model.findOne = (filter: any = {}) =>
      makeQueryChain(
        () => {
          const found = store.filter((d) => matchesFilter(d, filter)).map((d) => wrapDoc(store, d));
          return found;
        },
        true,
        storesByField
      );

    Model.findById = (id: any) => Model.findOne({ _id: id });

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
      if (opts?.enforceClientMessageIdUnique && typeof data.clientMessageId === "string") {
        const collision = store.find(
          (d) =>
            toComparable(d.chat) === toComparable(data.chat) &&
            toComparable(d.sender) === toComparable(data.sender) &&
            d.clientMessageId === data.clientMessageId
        );
        if (collision) {
          const dupErr: any = new Error("E11000 duplicate key error collection");
          dupErr.code = 11000;
          throw dupErr;
        }
      }
      const now = new Date();
      const created = wrapDoc(store, {
        _id: data._id || new mongoose.Types.ObjectId(),
        createdAt: data.createdAt || now,
        updatedAt: data.updatedAt || now,
        readBy: [],
        reactions: [],
        deletedFor: [],
        deletedForEveryone: false,
        status: data.status || "sent",
        ...data,
      });
      store.push(created);
      return created;
    };

    Model.aggregate = async (pipeline: any[]) => {
      let rows = [...store];
      for (const stage of pipeline) {
        if (stage.$match) {
          rows = rows.filter((d) => matchesFilter(d, stage.$match));
        } else if (stage.$group) {
          const groupKey = stage.$group._id;
          const counts = new Map<string, { rawId: any; count: number }>();
          for (const d of rows) {
            const fieldName = typeof groupKey === "string" && groupKey.startsWith("$") ? groupKey.slice(1) : groupKey;
            const rawVal = d[fieldName];
            const k = toComparable(rawVal);
            const entry = counts.get(k) || { rawId: rawVal, count: 0 };
            entry.count += 1;
            counts.set(k, entry);
          }
          return Array.from(counts.values()).map((v) => ({ _id: v.rawId, count: v.count }));
        }
      }
      return rows;
    };

    Model.findOneAndUpdate = (filter: any, update: any, optsArg: any = {}) =>
      makeQueryChain(
        () => {
          let found = store.find((d) => matchesFilter(d, filter));
          if (!found && optsArg?.upsert) {
            found = wrapDoc(store, {
              _id: new mongoose.Types.ObjectId(),
              createdAt: new Date(),
              ...filter,
            });
            store.push(found);
          }
          if (!found) return [];
          applyUpdate(found, update);
          return [wrapDoc(store, found)];
        },
        true,
        storesByField
      );

    Model.findByIdAndUpdate = (id: any, update: any, optsArg: any = {}) =>
      Model.findOneAndUpdate({ _id: id }, update, optsArg);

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

function emitWithAck(socket: ClientSocket, event: string, payload: unknown, timeoutMs = 4000): Promise<any> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: "ack-timeout" }), timeoutMs);
    socket.emit(event, payload, (res: any) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

async function main() {
  console.log("================================================================================");
  console.log("🚀 STARTING ZLINE PHASE 2 RELIABILITY, RECEIPTS & SYNC VERIFICATION SUITE");
  console.log("================================================================================\n");

  const { User } = await import("../lib/models/User");
  const { Chat } = await import("../lib/models/Chat");
  const { Message } = await import("../lib/models/Message");
  const { Device } = await import("../lib/models/Device");
  const { DevicePairing } = await import("../lib/models/DevicePairing");
  const { PushSubscription } = await import("../lib/models/PushSubscription");
  const { UserKey } = await import("../lib/models/UserKey");

  const { User: SocketUser } = await import("../socket-server/src/models/User");
  const { Chat: SocketChat } = await import("../socket-server/src/models/Chat");
  const { Message: SocketMessage } = await import("../socket-server/src/models/Message");
  const { Device: SocketDevice } = await import("../socket-server/src/models/Device");
  const { DevicePairing: SocketDevicePairing } = await import("../socket-server/src/models/DevicePairing");
  const { Call: SocketCall } = await import("../socket-server/src/models/Call");
  const { attachSocketAuthMiddleware, registerSocketHandlers } = await import("../socket-server/src/handlers");

  const messagesRoute = await import("../app/api/messages/route");
  const deleteMessageRoute = await import("../app/api/messages/delete/route");
  const chatsRoute = await import("../app/api/chats/route");

  const syncHelpers = await import("../lib/messageSync");
  const offlineQueue = await import("../lib/offlineQueue");

  const userStore: DocRecord[] = [];
  const chatStore: DocRecord[] = [];
  const messageStore: DocRecord[] = [];
  const deviceStore: DocRecord[] = [];
  const pairingStore: DocRecord[] = [];
  const pushStore: DocRecord[] = [];
  const callStore: DocRecord[] = [];
  const userKeyStore: DocRecord[] = [];

  const storesByField = {
    User: userStore,
    Chat: chatStore,
    Message: messageStore,
    Device: deviceStore,
  };

  bindInMemoryStore([User, SocketUser], userStore, storesByField);
  bindInMemoryStore([Chat, SocketChat], chatStore, storesByField);
  bindInMemoryStore([Message, SocketMessage], messageStore, storesByField, {
    enforceClientMessageIdUnique: true,
  });
  bindInMemoryStore([Device, SocketDevice], deviceStore, storesByField);
  bindInMemoryStore([DevicePairing, SocketDevicePairing], pairingStore, storesByField);
  bindInMemoryStore([PushSubscription], pushStore, storesByField);
  bindInMemoryStore([SocketCall], callStore, storesByField);
  bindInMemoryStore([UserKey], userKeyStore, storesByField);

  // Seed test identities: Alice, Bob, Carol (for group), Eve (outsider)
  const aliceId = new mongoose.Types.ObjectId();
  const bobId = new mongoose.Types.ObjectId();
  const carolId = new mongoose.Types.ObjectId();
  const eveId = new mongoose.Types.ObjectId();

  userStore.push(
    {
      _id: aliceId,
      name: "Alice",
      email: "alice@zline.dev",
      username: "alice",
      blockedUsers: [],
      deleted: false,
      settings: { readReceipts: true, notificationPreview: true },
    },
    {
      _id: bobId,
      name: "Bob",
      email: "bob@zline.dev",
      username: "bob",
      blockedUsers: [],
      deleted: false,
      settings: { readReceipts: true, notificationPreview: true },
    },
    {
      _id: carolId,
      name: "Carol",
      email: "carol@zline.dev",
      username: "carol",
      blockedUsers: [],
      deleted: false,
      settings: { readReceipts: true, notificationPreview: true },
    },
    {
      _id: eveId,
      name: "Eve",
      email: "eve@zline.dev",
      username: "eve",
      blockedUsers: [],
      deleted: false,
      settings: { readReceipts: true, notificationPreview: true },
    }
  );

  // Paired devices
  deviceStore.push(
    {
      _id: new mongoose.Types.ObjectId(),
      userId: aliceId,
      deviceId: "alice_laptop",
      deviceName: "Laptop",
      publicKey: '{"kty":"EC"}',
      fingerprint: "AA:11",
      isVerified: true,
      isRevoked: false,
    },
    {
      _id: new mongoose.Types.ObjectId(),
      userId: bobId,
      deviceId: "bob_phone",
      deviceName: "Phone",
      publicKey: '{"kty":"EC"}',
      fingerprint: "BB:22",
      isVerified: true,
      isRevoked: false,
    }
  );

  const directChatId = new mongoose.Types.ObjectId();
  const groupChatId = new mongoose.Types.ObjectId();
  const paginationChatId = new mongoose.Types.ObjectId();

  chatStore.push(
    {
      _id: directChatId,
      users: [aliceId, bobId],
      isGroup: false,
      status: "accepted",
      pinnedMessages: [],
      disappearingTimer: 7 * 24 * 60 * 60,
      lastReadAt: new Map(),
      createdAt: new Date(Date.now() - 100000),
      updatedAt: new Date(),
    },
    {
      _id: groupChatId,
      users: [aliceId, bobId, carolId],
      isGroup: true,
      groupName: "Core Engineering",
      groupAdmin: aliceId,
      status: "accepted",
      pinnedMessages: [],
      disappearingTimer: 7 * 24 * 60 * 60,
      lastReadAt: new Map(),
      createdAt: new Date(Date.now() - 100000),
      updatedAt: new Date(),
    },
    {
      _id: paginationChatId,
      users: [aliceId, carolId],
      isGroup: false,
      status: "accepted",
      pinnedMessages: [],
      disappearingTimer: 7 * 24 * 60 * 60,
      lastReadAt: new Map(),
      createdAt: new Date(Date.now() - 200000),
      updatedAt: new Date(),
    }
  );

  // ═══════════════════════════════════════════════════════════════════════════
  console.log("--- TEST GROUP 1: Schema Indexes, Monotonic Status, Cursor & Merge Helpers ---");

  const msgIndexes = Message.schema.indexes();
  const hasIdempotencyIdx = msgIndexes.some(
    ([fields, opts]: any) =>
      fields.chat === 1 &&
      fields.sender === 1 &&
      fields.clientMessageId === 1 &&
      opts?.unique === true &&
      opts?.partialFilterExpression?.clientMessageId?.$type === "string"
  );
  const hasPaginationIdx = msgIndexes.some(
    ([fields]: any) => fields.chat === 1 && fields.createdAt === -1 && fields._id === -1
  );
  const hasDeltaSyncIdx = msgIndexes.some(
    ([fields]: any) => fields.chat === 1 && fields.updatedAt === 1
  );
  assert(hasIdempotencyIdx, "Message schema defines partial unique idempotency index on (chat, sender, clientMessageId)");
  assert(hasPaginationIdx && hasDeltaSyncIdx, "Message schema defines compound pagination and delta-sync indexes");

  assert(syncHelpers.extractEntityId({ _id: aliceId, name: "Alice" }) === aliceId.toString(), "extractEntityId handles populated objects");
  assert(syncHelpers.extractEntityId(aliceId) === aliceId.toString(), "extractEntityId handles raw ObjectId");

  assert(syncHelpers.shouldAdvanceStatus("sent", "delivered") === true, "sent -> delivered allowed");
  assert(syncHelpers.shouldAdvanceStatus("delivered", "seen") === true, "delivered -> seen allowed");
  assert(syncHelpers.shouldAdvanceStatus("seen", "delivered") === false, "seen -> delivered regression rejected");
  assert(syncHelpers.shouldAdvanceStatus("delivered", "sent") === false, "delivered -> sent regression rejected");
  assert(syncHelpers.pickHigherStatus("seen", "sent") === "seen", "pickHigherStatus never regresses seen back to sent");

  const dupServerMsg = {
    _id: "660000000000000000000001",
    clientMessageId: "cid-1",
    status: "seen",
    createdAt: "2026-01-01T10:00:00.000Z",
    content: "Real server message",
    readBy: [{ userId: bobId.toString(), readAt: "2026-01-01T10:01:00.000Z" }],
  };
  const staleQueuedMsg = {
    _id: "queued_cid-1",
    clientMessageId: "cid-1",
    status: "queued",
    createdAt: "2026-01-01T10:00:00.000Z",
    content: "Queued placeholder",
    _offlineQueued: true,
    readBy: [],
  };
  const mergedNoDup = syncHelpers.mergeMessagesChronologically([dupServerMsg], [staleQueuedMsg, { ...dupServerMsg, status: "delivered", readBy: [] }]);
  assert(
    mergedNoDup.length === 1 &&
      mergedNoDup[0]._id === "660000000000000000000001" &&
      mergedNoDup[0].status === "seen" &&
      mergedNoDup[0].readBy.length === 1,
    "mergeMessagesChronologically deduplicates, rejects queued overwrite, and prevents status/readBy regression"
  );

  // ═══════════════════════════════════════════════════════════════════════════
  console.log("\n--- TEST GROUP 2: Read Receipts, Sender Comparison & Unread Counts ---");

  // 1) Alice sends a message in 1:1 chat with Bob (status: "sent")
  const m1Id = new mongoose.Types.ObjectId();
  await Message.create({
    _id: m1Id,
    chat: directChatId,
    sender: aliceId,
    content: "ciphertext_m1",
    isEncrypted: true,
    iv: "iv_1",
    keyEnvelopes: [
      { deviceId: "alice_laptop", encAesKey: "enc_a" },
      { deviceId: "bob_phone", encAesKey: "enc_b" },
    ],
    senderDeviceId: "alice_laptop",
    cryptographicVersion: "3.0",
    status: "sent",
    createdAt: new Date(Date.now() - 50000),
    updatedAt: new Date(Date.now() - 50000),
  });

  // Alice (the sender!) fetches her own chat — sender is populated Object! Must NOT mark m1 as seen or delivered!
  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@zline.dev" });
  const aliceGetRes = await messagesRoute.GET(
    new Request(`http://localhost/api/messages?chatId=${directChatId.toString()}`)
  );
  const aliceGetData = await aliceGetRes.json();
  const aliceFetchedM1 = aliceGetData.messages.find((m: any) => m._id.toString() === m1Id.toString());
  const dbM1AfterAliceGet = messageStore.find((m) => m._id.toString() === m1Id.toString())!;
  assert(
    aliceFetchedM1?.status === "sent" &&
      dbM1AfterAliceGet.status === "sent" &&
      dbM1AfterAliceGet.readBy.length === 0,
    "Sender fetching chat with populated sender NEVER marks own message as seen or delivered"
  );

  // 2) Bob fetches with markSeen=false (e.g. background prefetch) — NEVER marks as delivered merely from GET!
  await setSessionUser({ id: bobId.toString(), name: "Bob", email: "bob@zline.dev" });
  await messagesRoute.GET(
    new Request(`http://localhost/api/messages?chatId=${directChatId.toString()}&markSeen=false`)
  );
  assert(
    dbM1AfterAliceGet.status === "sent" && dbM1AfterAliceGet.readBy.length === 0,
    "GET /api/messages with markSeen=false does NOT mark message delivered merely because it was fetched"
  );

  // 3) Check unread count for Bob before foreground read: Bob also has an expired message and a deletedFor message
  const deletedForBobId = new mongoose.Types.ObjectId();
  const expiredForBobId = new mongoose.Types.ObjectId();
  await Message.create({
    _id: deletedForBobId,
    chat: directChatId,
    sender: aliceId,
    content: "hidden_deleted_for_bob",
    status: "sent",
    deletedFor: [bobId],
    createdAt: new Date(Date.now() - 40000),
  });
  await Message.create({
    _id: expiredForBobId,
    chat: directChatId,
    sender: aliceId,
    content: "expired_msg",
    status: "sent",
    expiresAt: new Date(Date.now() - 1000),
    createdAt: new Date(Date.now() - 30000),
  });
  await Chat.findByIdAndUpdate(directChatId, { $set: { latestMessage: deletedForBobId } });
  let bobChatsRes = await chatsRoute.GET();
  let bobChats = await bobChatsRes.json();
  let bobDirectChat = bobChats.find((c: any) => c._id.toString() === directChatId.toString());
  assert(
    bobDirectChat?.unreadCount === 1,
    "Unread count for Bob is exactly 1 (excludes deletedFor and expired messages)",
    `got unreadCount=${bobDirectChat?.unreadCount}`
  );
  assert(
    bobDirectChat?.latestMessage?._id?.toString() === m1Id.toString() &&
      Array.isArray(bobDirectChat?.latestMessage?.keyEnvelopes) &&
      bobDirectChat.latestMessage.keyEnvelopes.length === 2,
    "GET /api/chats latestMessage falls back past deletedFor and expired messages to visible message with keyEnvelopes"
  );

  // Verify latestMessage exclusion when the newest message is deletedFor Bob:
  const mLatestAlice = await Message.create({
    _id: new mongoose.Types.ObjectId(),
    chat: directChatId,
    sender: aliceId,
    content: "cipher_latest_visible",
    isEncrypted: true,
    iv: "iv_latest",
    keyEnvelopes: [{ deviceId: "bob_phone", encAesKey: "enc_latest_bob" }],
    senderDeviceId: "alice_laptop",
    cryptographicVersion: "3.0",
    status: "sent",
    createdAt: new Date(Date.now() - 10000),
  });
  await Chat.findByIdAndUpdate(directChatId, { $set: { latestMessage: mLatestAlice._id } });
  bobChatsRes = await chatsRoute.GET();
  bobChats = await bobChatsRes.json();
  bobDirectChat = bobChats.find((c: any) => c._id.toString() === directChatId.toString());
  assert(
    bobDirectChat?.unreadCount === 2 &&
      bobDirectChat?.latestMessage?.keyEnvelopes?.[0]?.deviceId === "bob_phone" &&
      bobDirectChat?.latestMessage?.senderDeviceId === "alice_laptop",
    "GET /api/chats includes keyEnvelopes & senderDeviceId in latestMessage and counts both visible unread messages"
  );

  // 4) Set Bob's settings.readReceipts = false and have Bob view the chat
  const bobUserDoc = userStore.find((u) => u._id.toString() === bobId.toString())!;
  bobUserDoc.settings.readReceipts = false;
  await messagesRoute.GET(
    new Request(`http://localhost/api/messages?chatId=${directChatId.toString()}`)
  );
  const dbM1Privacy = messageStore.find((m) => m._id.toString() === m1Id.toString())!;
  assert(
    dbM1Privacy.status === "sent" && dbM1Privacy.readBy.length === 0,
    "User with settings.readReceipts: false does NOT reveal seen status or readBy entry on GET"
  );

  bobChatsRes = await chatsRoute.GET();
  bobChats = await bobChatsRes.json();
  bobDirectChat = bobChats.find((c: any) => c._id.toString() === directChatId.toString());
  assert(
    bobDirectChat?.unreadCount === 0,
    "Private Chat.lastReadAt clears Bob's unreadCount to 0 even when readReceipts is disabled",
    `got unreadCount=${bobDirectChat?.unreadCount}`
  );

  // Also PATCH { status: "seen" } respects readReceipts: false
  const patchHiddenRes = await messagesRoute.PATCH(
    new Request("http://localhost/api/messages", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: m1Id.toString(), status: "seen" }),
    })
  );
  assert(
    patchHiddenRes.status === 200 && dbM1Privacy.status === "sent" && dbM1Privacy.readBy.length === 0,
    "PATCH /api/messages respects settings.readReceipts: false and suppresses peer read receipt"
  );

  // Re-enable Bob's readReceipts = true and verify monotonic status + non-regression
  bobUserDoc.settings.readReceipts = true;
  await messagesRoute.PATCH(
    new Request("http://localhost/api/messages", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: m1Id.toString(), status: "seen" }),
    })
  );
  assert(
    dbM1Privacy.status === "seen" && dbM1Privacy.readBy.length === 1,
    "With readReceipts: true, Bob advances m1 status to seen with single readBy entry"
  );

  // Attempt status regression: seen -> delivered must be ignored!
  await messagesRoute.PATCH(
    new Request("http://localhost/api/messages", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: m1Id.toString(), status: "delivered" }),
    })
  );
  assert(dbM1Privacy.status === "seen", "PATCH refuses status regression from seen -> delivered");

  // 5) Group Read Receipts (Alice sends to Bob & Carol):
  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@zline.dev" });
  const gMsg = await Message.create({
    _id: new mongoose.Types.ObjectId(),
    chat: groupChatId,
    sender: aliceId,
    content: "Group hello",
    status: "sent",
    createdAt: new Date(),
  });

  // Bob reads first -> recorded in readBy, status must NOT become "seen" until Carol reads too!
  await setSessionUser({ id: bobId.toString(), name: "Bob", email: "bob@zline.dev" });
  await messagesRoute.GET(
    new Request(`http://localhost/api/messages?chatId=${groupChatId.toString()}`)
  );
  assert(
    gMsg.readBy.length === 1 &&
      gMsg.readBy[0].userId.toString() === bobId.toString() &&
      gMsg.status === "sent",
    "Group receipt: first reader (Bob) records per-user readBy without marking entire message seen"
  );

  // Carol reads second -> now all non-sender group members read -> status advances to "seen"!
  await setSessionUser({ id: carolId.toString(), name: "Carol", email: "carol@zline.dev" });
  await messagesRoute.GET(
    new Request(`http://localhost/api/messages?chatId=${groupChatId.toString()}`)
  );
  assert(
    gMsg.readBy.length === 2 && gMsg.status === "seen",
    "Group receipt: after all non-sender recipients (Bob & Carol) read, status advances to seen"
  );

  // ═══════════════════════════════════════════════════════════════════════════
  console.log("\n--- TEST GROUP 3: Cursor Pagination, deletedFor Exclusion & Delta Sync ---");

  // Seed 120 messages in paginationChatId (including identical-timestamp ties!)
  const baseTs = new Date("2026-06-01T12:00:00.000Z").getTime();
  const seededIds: string[] = [];
  for (let i = 0; i < 120; i++) {
    const _id = new mongoose.Types.ObjectId();
    seededIds.push(_id.toString());
    // Group pairs share identical timestamps around index 68-72 to verify cursor tie-breaking
    const tsOffset = i >= 68 && i <= 72 ? 70 * 1000 : i * 1000;
    await Message.create({
      _id,
      chat: paginationChatId,
      sender: i % 2 === 0 ? aliceId : carolId,
      content: `msg_${String(i).padStart(3, "0")}`,
      status: "sent",
      createdAt: new Date(baseTs + tsOffset),
      updatedAt: new Date(baseTs + tsOffset),
    });
  }
  // Ensure strict deterministic sort order matching (createdAt, _id) ascending as reference truth
  const expectedOrdered = messageStore
    .filter((m) => m.chat.toString() === paginationChatId.toString())
    .sort((a, b) => {
      const td = a.createdAt.getTime() - b.createdAt.getTime();
      if (td !== 0) return td;
      return a._id.toString().localeCompare(b._id.toString());
    })
    .map((m) => m._id.toString());

  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@zline.dev" });
  const page1Res = await messagesRoute.GET(
    new Request(`http://localhost/api/messages?chatId=${paginationChatId.toString()}&limit=50`)
  );
  const page1 = await page1Res.json();
  const page1Ids = page1.messages.map((m: any) => m._id.toString());

  assert(
    page1Ids.length === 50 &&
      page1.hasMore === true &&
      typeof page1.nextCursor === "string" &&
      JSON.stringify(page1Ids) === JSON.stringify(expectedOrdered.slice(70, 120)),
    "Initial load fetches latest 50 messages in ascending chronological order with nextCursor & hasMore=true"
  );

  // Page 2 (older 50 messages)
  const page2Res = await messagesRoute.GET(
    new Request(
      `http://localhost/api/messages?chatId=${paginationChatId.toString()}&limit=50&cursor=${encodeURIComponent(
        page1.nextCursor
      )}&markSeen=false`
    )
  );
  const page2 = await page2Res.json();
  const page2Ids = page2.messages.map((m: any) => m._id.toString());
  assert(
    page2Ids.length === 50 &&
      page2.hasMore === true &&
      JSON.stringify(page2Ids) === JSON.stringify(expectedOrdered.slice(20, 70)),
    "Second upward page fetches exact 50 older messages including equal-timestamp ties without duplicates or gaps"
  );

  // Page 3 (oldest remaining 20 messages)
  const page3Res = await messagesRoute.GET(
    new Request(
      `http://localhost/api/messages?chatId=${paginationChatId.toString()}&limit=50&cursor=${encodeURIComponent(
        page2.nextCursor
      )}&markSeen=false`
    )
  );
  const page3 = await page3Res.json();
  const page3Ids = page3.messages.map((m: any) => m._id.toString());
  assert(
    page3Ids.length === 20 &&
      page3.hasMore === false &&
      page3.nextCursor === null &&
      JSON.stringify(page3Ids) === JSON.stringify(expectedOrdered.slice(0, 20)),
    "Final upward page fetches oldest 20 messages with hasMore=false and nextCursor=null"
  );

  // Delete-for-me exclusion test on newest message
  const targetDeleteForMeId = expectedOrdered[119];
  const delForMeRes = await deleteMessageRoute.POST(
    new Request("http://localhost/api/messages/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: targetDeleteForMeId, scope: "me" }),
    })
  );
  const pageAfterDeleteRes = await messagesRoute.GET(
    new Request(`http://localhost/api/messages?chatId=${paginationChatId.toString()}&limit=50`)
  );
  const pageAfterDelete = await pageAfterDeleteRes.json();
  await setSessionUser({ id: carolId.toString(), name: "Carol", email: "carol@zline.dev" });
  const carolPageRes = await messagesRoute.GET(
    new Request(`http://localhost/api/messages?chatId=${paginationChatId.toString()}&limit=50`)
  );
  const carolPage = await carolPageRes.json();
  assert(
    delForMeRes.status === 200 &&
      !pageAfterDelete.messages.some((m: any) => m._id.toString() === targetDeleteForMeId) &&
      carolPage.messages.some((m: any) => m._id.toString() === targetDeleteForMeId),
    "POST /api/messages/delete scope=me excludes message for requester while peer Carol retains visibility"
  );

  // Delta sync (?since=...) recovers missed new message, edit, reaction, and deletedForEveryone update
  const syncSince = new Date(Date.now() - 50).toISOString();
  await new Promise((r) => setTimeout(r, 15));
  await setSessionUser({ id: carolId.toString(), name: "Carol", email: "carol@zline.dev" });
  const missedPostRes = await messagesRoute.POST(
    new Request("http://localhost/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chatId: paginationChatId.toString(),
        content: "missed_while_offline",
        type: "text",
      }),
    })
  );
  const missedMsg = await missedPostRes.json();
  // Edit an earlier message & delete another for everyone
  const editedTarget = messageStore.find((m) => m._id.toString() === expectedOrdered[118])!;
  editedTarget.content = "edited_content_v2";
  editedTarget.isEdited = true;
  editedTarget.reactions = [{ userId: carolId, emoji: "🔥" }];
  editedTarget.updatedAt = new Date();

  const deletedTarget = messageStore.find((m) => m._id.toString() === expectedOrdered[117])!;
  deletedTarget.deletedForEveryone = true;
  deletedTarget.content = "";
  deletedTarget.updatedAt = new Date();

  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@zline.dev" });
  const deltaRes = await messagesRoute.GET(
    new Request(
      `http://localhost/api/messages?chatId=${paginationChatId.toString()}&since=${encodeURIComponent(syncSince)}`
    )
  );
  const deltaPayload = await deltaRes.json();
  const mergedOnClient = syncHelpers.mergeMessagesChronologically(pageAfterDelete.messages, deltaPayload.messages);
  const syncedEdit = mergedOnClient.find((m: any) => m._id.toString() === expectedOrdered[118]);
  const syncedDelete = mergedOnClient.find((m: any) => m._id.toString() === expectedOrdered[117]);
  const syncedMissed = mergedOnClient.filter((m: any) => m._id.toString() === missedMsg._id.toString());

  assert(
    syncedMissed.length === 1 &&
      syncedEdit?.isEdited === true &&
      syncedEdit?.content === "edited_content_v2" &&
      syncedEdit?.reactions?.length === 1 &&
      syncedDelete?.deletedForEveryone === true &&
      mergedOnClient.length === pageAfterDelete.messages.length + 1,
    "Delta sync (?since=) + mergeMessagesChronologically recovers missed messages, edits, reactions, and deletions with zero duplicates"
  );

  // ═══════════════════════════════════════════════════════════════════════════
  console.log("\n--- TEST GROUP 4: Offline Queue, Backoff & Server Idempotency ---");

  offlineQueue.resetMemoryOutboundQueueForTests();
  const idempClientMsgId = offlineQueue.generateClientMessageId();
  const frozenEnvelope = [
    { deviceId: "alice_laptop", encAesKey: "wrapped_for_alice_laptop_v1" },
    { deviceId: "bob_phone", encAesKey: "wrapped_for_bob_phone_v1" },
  ];
  const frozenBody = {
    chatId: directChatId.toString(),
    clientMessageId: idempClientMsgId,
    content: "base64_ciphertext_frozen",
    isEncrypted: true,
    iv: "frozen_iv_12bytes",
    keyEnvelopes: frozenEnvelope,
    senderDeviceId: "alice_laptop",
    cryptographicVersion: "3.0",
    type: "text",
  };

  await offlineQueue.enqueueOutboundMessage({
    clientMessageId: idempClientMsgId,
    chatId: directChatId.toString(),
    receiverId: bobId.toString(),
    requestBody: frozenBody,
    createdAt: Date.now(),
  });

  const t0 = 1_700_000_000_000;
  const fail1 = await offlineQueue.markOutboundAttemptFailed(idempClientMsgId, "Offline 1", 1000, t0, 1.0);
  const fail2 = await offlineQueue.markOutboundAttemptFailed(idempClientMsgId, "Offline 2", 1000, t0, 1.0);
  const fail3 = await offlineQueue.markOutboundAttemptFailed(idempClientMsgId, "Offline 3", 1000, t0, 1.0);

  assert(
    fail1?.attempts === 1 &&
      fail1.nextAttemptAt === t0 + 1000 &&
      fail2?.attempts === 2 &&
      fail2.nextAttemptAt === t0 + 2000 &&
      fail3?.attempts === 3 &&
      fail3.nextAttemptAt === t0 + 4000,
    "Offline queue applies exponential backoff across retries (1s -> 2s -> 4s)"
  );

  const queuedAfterFailures = await offlineQueue.getOutboundMessage(idempClientMsgId);
  assert(
    queuedAfterFailures !== null &&
      JSON.stringify(queuedAfterFailures.requestBody.keyEnvelopes) === JSON.stringify(frozenEnvelope) &&
      queuedAfterFailures.requestBody.content === "base64_ciphertext_frozen" &&
      queuedAfterFailures.requestBody.clientMessageId === idempClientMsgId &&
      offlineQueue.isRetryableHttpStatus(503) &&
      offlineQueue.isRetryableHttpStatus(429) &&
      !offlineQueue.isRetryableHttpStatus(403),
    "Offline queue preserves identical E2EE ciphertext, iv, keyEnvelopes & clientMessageId without regeneration across retries"
  );

  // Send same payload twice to POST /api/messages (simulating network retry after ambiguous timeout)
  pushStore.push({
    _id: new mongoose.Types.ObjectId(),
    userId: bobId,
    endpoint: "https://push.example/bob",
    keys: { p256dh: "k", auth: "a" },
  });
  capturedPushes.length = 0;

  await setSessionUser({ id: aliceId.toString(), name: "Alice", email: "alice@zline.dev" });
  const send1 = await messagesRoute.POST(
    new Request("http://localhost/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(queuedAfterFailures!.requestBody),
    })
  );
  const doc1 = await send1.json();

  const send2 = await messagesRoute.POST(
    new Request("http://localhost/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(queuedAfterFailures!.requestBody),
    })
  );
  const doc2 = await send2.json();

  const matchingDocs = messageStore.filter(
    (m) => m.chat.toString() === directChatId.toString() && m.clientMessageId === idempClientMsgId
  );
  assert(
    send1.status === 201 &&
      send2.status === 200 &&
      doc1._id.toString() === doc2._id.toString() &&
      matchingDocs.length === 1 &&
      capturedPushes.length === 1,
    "POST /api/messages clientMessageId idempotency returns original message on retry with 1 DB doc and 1 push notification"
  );

  await offlineQueue.removeOutboundMessage(idempClientMsgId);
  const afterClear = await offlineQueue.listPendingOutboundMessages(directChatId.toString());
  assert(afterClear.length === 0, "Removing queued item clears pending outbox cleanly");

  // ═══════════════════════════════════════════════════════════════════════════
  console.log("\n--- TEST GROUP 5: Socket Read Receipts, Status Non-Regression & Multi-Device Sync ---");

  const httpServer = http.createServer();
  const io = new SocketIOServer(httpServer, { cors: { origin: "*" } });
  const noopConnect = async () => ({ readyState: 1 });
  attachSocketAuthMiddleware(io, noopConnect);
  registerSocketHandlers(io, noopConnect);

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (httpServer.address() as any).port;
  const serverUrl = `http://127.0.0.1:${port}`;

  const connectClient = async (userId: string): Promise<ClientSocket> => {
    const client = ioClient(serverUrl, {
      auth: { token: signSocketToken(userId) },
      transports: ["websocket"],
      reconnection: false,
    });
    await new Promise<void>((resolve, reject) => {
      client.once("connect", () => resolve());
      client.once("connect_error", (err) => reject(err));
    });
    await emitWithAck(client, "join", {});
    return client;
  };

  const aliceSock = await connectClient(aliceId.toString());
  const bobSock = await connectClient(bobId.toString());
  const eveSock = await connectClient(eveId.toString());

  // 1) Read receipt suppression over Socket.IO when Bob has settings.readReceipts = false
  bobUserDoc.settings.readReceipts = false;
  let aliceSeenEvents = 0;
  let aliceReadReceiptEvents = 0;
  aliceSock.on("messages_seen", () => { aliceSeenEvents++; });
  aliceSock.on("read_receipt", () => { aliceReadReceiptEvents++; });

  await emitWithAck(bobSock, "mark_seen", { chatId: directChatId.toString() });
  await emitWithAck(bobSock, "read_receipt", { messageId: doc1._id.toString() });
  await new Promise((r) => setTimeout(r, 80));
  assert(
    aliceSeenEvents === 0 && aliceReadReceiptEvents === 0,
    "Socket mark_seen & read_receipt are suppressed when user settings.readReceipts === false"
  );

  // 2) Re-enable readReceipts = true -> Alice receives mark_seen & read_receipt with chatId
  bobUserDoc.settings.readReceipts = true;
  await emitWithAck(bobSock, "mark_seen", { chatId: directChatId.toString() });
  await emitWithAck(bobSock, "read_receipt", { messageId: doc1._id.toString() });
  await new Promise((r) => setTimeout(r, 80));
  assert(
    aliceSeenEvents === 1 && aliceReadReceiptEvents === 1,
    "Socket mark_seen & read_receipt emit normally once settings.readReceipts === true"
  );

  // 3) Socket message_delivered advances sent -> delivered and cannot regress seen -> delivered
  const dbDoc1 = messageStore.find((m) => m._id.toString() === doc1._id.toString())!;
  const statusUpdates: any[] = [];
  aliceSock.on("message_status_update", (payload: any) => statusUpdates.push(payload));
  await emitWithAck(bobSock, "message_delivered", { messageId: doc1._id.toString() });
  await new Promise((r) => setTimeout(r, 60));
  const advancedToDelivered = dbDoc1.status === "delivered" && statusUpdates.length === 1 && statusUpdates[0]?.status === "delivered";

  dbDoc1.status = "seen";
  statusUpdates.length = 0;
  await emitWithAck(bobSock, "message_delivered", { messageId: doc1._id.toString() });
  await new Promise((r) => setTimeout(r, 60));
  assert(
    advancedToDelivered && dbDoc1.status === "seen" && statusUpdates.length === 0,
    "Socket message_delivered advances sent->delivered and refuses to regress already-seen message back to delivered"
  );

  // 4) device_paired & device_revoked emit device_list_updated to BOTH self and active chat peers (never outsider Eve)
  const aliceDeviceUpdates: any[] = [];
  const bobDeviceUpdates: any[] = [];
  const eveDeviceUpdates: any[] = [];
  aliceSock.on("device_list_updated", (p: any) => aliceDeviceUpdates.push(p));
  bobSock.on("device_list_updated", (p: any) => bobDeviceUpdates.push(p));
  eveSock.on("device_list_updated", (p: any) => eveDeviceUpdates.push(p));

  {
    const validPairingId = `pair_${"a1b2c3d4e5f60718"}`;
    const aliceNewDevId = "alice_tablet_2";
    await DevicePairing.create({
      pairingId: validPairingId,
      targetDeviceId: aliceNewDevId,
      targetDeviceName: "iPad",
      targetDeviceType: "tablet",
      targetPublicKey: '{"kty":"EC"}',
      targetFingerprint: "AA:22",
      challenge: "c".repeat(32),
      status: "approved",
      approvedByUserId: aliceId,
      expiresAt: new Date(Date.now() + 60000),
    });
    const pairAck = await emitWithAck(aliceSock, "device_paired", { pairingId: validPairingId });

    await Device.create({
      userId: aliceId,
      deviceId: "alice_revoked_dev",
      deviceName: "Old",
      deviceType: "browser",
      publicKey: '{"kty":"EC"}',
      fingerprint: "AA:99",
      isVerified: true,
      isRevoked: true,
    });
    const revAck = await emitWithAck(aliceSock, "device_revoked", { deviceId: "alice_revoked_dev" });

    await new Promise((r) => setTimeout(r, 80));
    assert(
      pairAck.ok === true &&
        revAck.ok === true &&
        aliceDeviceUpdates.length === 2 &&
        bobDeviceUpdates.length === 2 &&
        bobDeviceUpdates.every((u) => u?.userId === aliceId.toString()) &&
        eveDeviceUpdates.length === 0,
      "device_paired & device_revoked notify self & active chat peers with { userId } while excluding outsider Eve",
      `pairAck=${JSON.stringify(pairAck)} revAck=${JSON.stringify(revAck)} bob=${bobDeviceUpdates.length} alice=${aliceDeviceUpdates.length} eve=${eveDeviceUpdates.length}`
    );
  }

  aliceSock.disconnect();
  bobSock.disconnect();
  eveSock.disconnect();
  io.close();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));

  console.log("\n================================================================================");
  console.log(`🏁 PHASE 2 RELIABILITY SUITE COMPLETED: ${passed} PASSED, ${failed} FAILED`);
  console.log("================================================================================");

  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error("Phase 2 test suite crashed:", err);
  process.exit(1);
});
