export type MessageDeliveryStatus = "sent" | "delivered" | "seen";

const STATUS_RANK: Record<string, number> = {
  queued: 0,
  failed: 0,
  sent: 1,
  delivered: 2,
  seen: 3,
};

/**
 * Safely extracts a string identifier from an ObjectId, populated user/message
 * document ({ _id } / { id }), or string value.
 */
export function extractEntityId(value: unknown): string {
  if (!value) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") {
    const obj = value as Record<string, any>;
    if (typeof obj.toHexString === "function") return obj.toHexString();
    if (obj._id !== undefined) return extractEntityId(obj._id);
    if (obj.id !== undefined) return String(obj.id);
    if (typeof obj.toString === "function") {
      const str = obj.toString();
      return str === "[object Object]" ? "" : str;
    }
  }
  return String(value);
}

/** Returns true only when nextStatus strictly advances currentStatus (never regresses). */
export function shouldAdvanceStatus(
  currentStatus: string | undefined,
  nextStatus: MessageDeliveryStatus
): boolean {
  const curRank = STATUS_RANK[currentStatus || "sent"] ?? 1;
  const nextRank = STATUS_RANK[nextStatus] ?? 1;
  return nextRank > curRank;
}

/** Monotonically selects the highest status rank between two status strings. */
export function pickHigherStatus(
  a: string | undefined,
  b: string | undefined
): MessageDeliveryStatus {
  const rankA = STATUS_RANK[a || "sent"] ?? 1;
  const rankB = STATUS_RANK[b || "sent"] ?? 1;
  return (rankB > rankA ? b : a) as MessageDeliveryStatus || "sent";
}

/** Encodes a deterministic compound cursor `<epochMs>_<objectId>`. */
export function encodeMessageCursor(msg: {
  createdAt: Date | string;
  _id: unknown;
}): string {
  const ts = new Date(msg.createdAt).getTime();
  const id = extractEntityId(msg._id);
  return `${ts}_${id}`;
}

/** Parses a compound cursor or ISO/ObjectId cursor safely. */
export function decodeMessageCursor(
  cursor: string | null
): { createdAt: Date; id: string } | null {
  if (!cursor || typeof cursor !== "string") return null;
  const parts = cursor.trim().split("_");
  if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || !/^[a-fA-F0-9]{24}$/.test(parts[1])) {
    return null;
  }
  const ts = Number(parts[0]);
  if (!Number.isFinite(ts) || ts <= 0) return null;
  return { createdAt: new Date(ts), id: parts[1] };
}

/**
 * Merges incoming messages (older page, delta sync, or socket event) into existing state:
 * - Deduplicates by `_id` and reconciles optimistic entries via `clientMessageId`.
 * - Prevents status regression and preserves longer `readBy` coverage.
 * - Preserves strict chronological `(createdAt, _id)` ascending order.
 */
export function mergeMessagesChronologically(existing: any[], incoming: any[]): any[] {
  const byKey = new Map<string, any>();

  const upsert = (msg: any) => {
    if (!msg) return;
    const msgId = extractEntityId(msg._id);
    const clientMsgId = typeof msg.clientMessageId === "string" ? msg.clientMessageId : "";

    // Check if an existing optimistic local entry matches by clientMessageId
    if (clientMsgId) {
      for (const [k, existingItem] of byKey.entries()) {
        if (existingItem.clientMessageId === clientMsgId && k !== msgId && msgId) {
          // Never replace a persisted server message with an unpersisted queued placeholder
          if (msg._offlineQueued && !existingItem._offlineQueued) {
            return;
          }
          byKey.delete(k);
          break;
        }
      }
    }

    const key = msgId || clientMsgId;
    if (!key) return;

    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, msg);
      return;
    }

    // Merge updates cleanly without regressing delivery status or losing read receipts
    const mergedStatus =
      prev.status === "queued" || prev.status === "failed"
        ? msg.status || prev.status
        : pickHigherStatus(prev.status, msg.status);

    const readByMap = new Map<string, any>();
    for (const r of [...(prev.readBy || []), ...(msg.readBy || [])]) {
      const uid = extractEntityId(r.userId);
      if (uid && !readByMap.has(uid)) {
        readByMap.set(uid, r);
      }
    }

    byKey.set(key, {
      ...prev,
      ...msg,
      status: mergedStatus,
      readBy: Array.from(readByMap.values()),
    });
  };

  for (const m of existing) upsert(m);
  for (const m of incoming) upsert(m);

  return Array.from(byKey.values()).sort((a, b) => {
    const timeDiff =
      new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime();
    if (timeDiff !== 0) return timeDiff;
    return extractEntityId(a._id).localeCompare(extractEntityId(b._id));
  });
}
