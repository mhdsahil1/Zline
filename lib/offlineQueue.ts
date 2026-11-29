/**
 * Offline outbound message queue backed by IndexedDB (with in-memory fallback
 * when IndexedDB is unavailable, such as SSR or test environments).
 *
 * Security & E2EE invariant:
 * Only the finalized network `requestBody` (containing `ciphertext`, `iv`,
 * `keyEnvelopes`, `clientMessageId`, etc.) is persisted here. Plaintext of
 * E2EE messages is NEVER stored in the queue, and E2EE key envelopes are NEVER
 * regenerated on retry so idempotency and multi-device cryptography remain intact.
 */

export interface OutboundQueueItem {
  clientMessageId: string;
  chatId: string;
  receiverId?: string | null;
  /** Ready-to-send POST /api/messages JSON payload. */
  requestBody: Record<string, unknown>;
  createdAt: number;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  meta?: {
    type?: string;
    isEncrypted?: boolean;
  };
}

const DB_NAME = "zline_offline_outbox_v1";
const DB_VERSION = 1;
const STORE_NAME = "outbound_messages";

const DEFAULT_BASE_RETRY_MS = 1500;
const DEFAULT_MAX_RETRY_MS = 60_000;

const memoryFallbackStore = new Map<string, OutboundQueueItem>();

function hasIndexedDB(): boolean {
  return typeof globalThis !== "undefined" && typeof (globalThis as any).indexedDB !== "undefined";
}

function openOutboxDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = (globalThis as any).indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event: IDBVersionChangeEvent) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "clientMessageId" });
        store.createIndex("by_chat", "chatId", { unique: false });
        store.createIndex("by_next_attempt", "nextAttemptAt", { unique: false });
      }
    };
    req.onsuccess = (event: Event) => {
      resolve((event.target as IDBOpenDBRequest).result);
    };
    req.onerror = (event: Event) => {
      reject((event.target as IDBOpenDBRequest).error || new Error("IndexedDB open failed"));
    };
  });
}

export function generateClientMessageId(): string {
  if (typeof globalThis !== "undefined" && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis !== "undefined" && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Exponential backoff delay with bounded +/- 20% jitter to avoid thundering herds.
 */
export function computeRetryDelayMs(
  attempts: number,
  baseMs = DEFAULT_BASE_RETRY_MS,
  maxMs = DEFAULT_MAX_RETRY_MS,
  jitterFactor?: number
): number {
  const exponent = Math.max(0, attempts - 1);
  const raw = Math.min(maxMs, baseMs * Math.pow(2, exponent));
  const factor = typeof jitterFactor === "number" ? jitterFactor : 0.8 + Math.random() * 0.4;
  return Math.max(250, Math.round(raw * factor));
}

export function isRetryableHttpStatus(status: number): boolean {
  if (status === 0 || status === 408 || status === 425 || status === 429) {
    return true;
  }
  return status >= 500;
}

export async function enqueueOutboundMessage(
  input: Omit<OutboundQueueItem, "attempts" | "nextAttemptAt"> & {
    attempts?: number;
    nextAttemptAt?: number;
  }
): Promise<OutboundQueueItem> {
  const item: OutboundQueueItem = {
    ...input,
    attempts: input.attempts ?? 0,
    nextAttemptAt: input.nextAttemptAt ?? Date.now(),
  };

  if (!hasIndexedDB()) {
    memoryFallbackStore.set(item.clientMessageId, item);
    return item;
  }

  const db = await openOutboxDB();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(item);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return item;
}

export async function getOutboundMessage(clientMessageId: string): Promise<OutboundQueueItem | null> {
  if (!hasIndexedDB()) {
    return memoryFallbackStore.get(clientMessageId) ?? null;
  }

  const db = await openOutboxDB();
  try {
    return await new Promise<OutboundQueueItem | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(clientMessageId);
      req.onsuccess = () => resolve((req.result as OutboundQueueItem | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

export async function listPendingOutboundMessages(chatId?: string): Promise<OutboundQueueItem[]> {
  let items: OutboundQueueItem[];

  if (!hasIndexedDB()) {
    items = Array.from(memoryFallbackStore.values());
  } else {
    const db = await openOutboxDB();
    try {
      items = await new Promise<OutboundQueueItem[]>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const req = chatId ? store.index("by_chat").getAll(chatId) : store.getAll();
        req.onsuccess = () => resolve((req.result as OutboundQueueItem[]) || []);
        req.onerror = () => reject(req.error);
      });
    } finally {
      db.close();
    }
  }

  return items
    .filter((item) => (!chatId ? true : item.chatId === chatId))
    .sort((a, b) => a.createdAt - b.createdAt);
}

export async function markOutboundAttemptFailed(
  clientMessageId: string,
  errorMessage: string,
  baseDelayMs = DEFAULT_BASE_RETRY_MS,
  now = Date.now(),
  jitterFactor?: number
): Promise<OutboundQueueItem | null> {
  const existing = await getOutboundMessage(clientMessageId);
  if (!existing) return null;

  const nextAttempts = existing.attempts + 1;
  const delayMs = computeRetryDelayMs(nextAttempts, baseDelayMs, DEFAULT_MAX_RETRY_MS, jitterFactor);
  const updated: OutboundQueueItem = {
    ...existing,
    attempts: nextAttempts,
    nextAttemptAt: now + delayMs,
    lastError: errorMessage,
  };

  if (!hasIndexedDB()) {
    memoryFallbackStore.set(clientMessageId, updated);
    return updated;
  }

  const db = await openOutboxDB();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(updated);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  return updated;
}

export async function removeOutboundMessage(clientMessageId: string): Promise<void> {
  if (!hasIndexedDB()) {
    memoryFallbackStore.delete(clientMessageId);
    return;
  }

  const db = await openOutboxDB();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(clientMessageId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function clearOutboundQueueForChat(chatId: string): Promise<void> {
  const items = await listPendingOutboundMessages(chatId);
  for (const item of items) {
    await removeOutboundMessage(item.clientMessageId);
  }
}

export function resetMemoryOutboundQueueForTests(): void {
  memoryFallbackStore.clear();
}
