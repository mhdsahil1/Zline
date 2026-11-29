import mongoose from "mongoose";
import { Chat } from "@/lib/models/Chat";
import { User } from "@/lib/models/User";
import { Message } from "@/lib/models/Message";
import { MediaObject } from "@/lib/models/MediaObject";
import { isValidDeviceId, isValidObjectId } from "@/lib/security";
import { extractEntityId } from "@/lib/messageSync";

export const MAX_CHAT_MEDIA_BYTES = 100 * 1024 * 1024; // 100MB per chat
export const ALLOWED_MEDIA_TYPES = ["image", "file", "voice"] as const;
export type AllowedMediaType = (typeof ALLOWED_MEDIA_TYPES)[number];

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidMediaId(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

export function isAllowedMediaType(value: unknown): value is AllowedMediaType {
  return (
    typeof value === "string" &&
    (ALLOWED_MEDIA_TYPES as readonly string[]).includes(value)
  );
}

export function isValidAesGcmIv(ivBase64: unknown): ivBase64 is string {
  if (typeof ivBase64 !== "string" || ivBase64.length < 12 || ivBase64.length > 64) {
    return false;
  }
  try {
    const buf = Buffer.from(ivBase64, "base64");
    return buf.byteLength === 12;
  } catch {
    return false;
  }
}

export function validateMediaKeyEnvelopes(
  envelopes: unknown
): { valid: true; normalized: any[] } | { valid: false; error: string } {
  if (!Array.isArray(envelopes) || envelopes.length === 0 || envelopes.length > 250) {
    return { valid: false, error: "keyEnvelopes must be a non-empty array" };
  }

  const normalized: any[] = [];
  for (const env of envelopes) {
    if (!env || typeof env !== "object") {
      return { valid: false, error: "Invalid key envelope entry" };
    }
    const item = env as Record<string, unknown>;
    if (!isValidDeviceId(item.deviceId)) {
      return { valid: false, error: "Invalid deviceId in keyEnvelopes" };
    }
    if (
      typeof item.encryptedKey !== "string" ||
      item.encryptedKey.length < 32 ||
      item.encryptedKey.length > 4096
    ) {
      return { valid: false, error: "Invalid encryptedKey in keyEnvelopes" };
    }
    if (item.userId !== undefined && !isValidObjectId(String(item.userId))) {
      return { valid: false, error: "Invalid userId in keyEnvelopes" };
    }
    normalized.push({
      deviceId: item.deviceId,
      userId: item.userId ? new mongoose.Types.ObjectId(String(item.userId)) : undefined,
      algorithm: typeof item.algorithm === "string" ? item.algorithm : "RSA-OAEP-256",
      encryptedKey: item.encryptedKey,
    });
  }

  return { valid: true, normalized };
}

export async function getChatMediaUsageBytes(chatId: mongoose.Types.ObjectId | string): Promise<number> {
  const now = new Date();
  const [mediaMessages, pendingUploads] = await Promise.all([
    Message.find({
      chat: chatId,
      type: { $in: ["image", "file", "voice"] },
      deletedForEveryone: { $ne: true },
      $or: [
        { expiresAt: { $exists: false } },
        { expiresAt: null },
        { expiresAt: { $gt: now } },
      ],
    })
      .select("fileSize mediaSize")
      .lean(),
    MediaObject.find({
      chatId,
      status: { $in: ["initiated", "uploading", "completed"] },
      uploadExpiresAt: { $gt: now },
      $or: [{ messageId: { $exists: false } }, { messageId: null }],
    })
      .select("originalSize")
      .lean(),
  ]);

  const msgBytes = mediaMessages.reduce(
    (sum: number, m: any) => sum + (m.mediaSize || m.fileSize || 0),
    0
  );
  const pendingBytes = pendingUploads.reduce(
    (sum: number, u: any) => sum + (u.originalSize || 0),
    0
  );
  return msgBytes + pendingBytes;
}

export async function verifyChatMediaWriteAccess(
  userId: string,
  opts: { chatId?: unknown; receiverId?: unknown }
) {
  const userDoc = await User.findById(userId).select("deleted blockedUsers").lean();
  if (!userDoc || userDoc.deleted) {
    return { ok: false as const, status: 403, error: "Account unavailable" };
  }

  let chat: any = null;
  if (opts.chatId) {
    if (!isValidObjectId(opts.chatId)) {
      return { ok: false as const, status: 400, error: "Invalid chatId" };
    }
    chat = await Chat.findOne({ _id: opts.chatId, users: userId });
    if (!chat) {
      return { ok: false as const, status: 403, error: "Chat not found or access denied" };
    }
  } else if (opts.receiverId) {
    if (!isValidObjectId(opts.receiverId)) {
      return { ok: false as const, status: 400, error: "Invalid receiverId" };
    }
    if (opts.receiverId !== userId) {
      const targetUser = await User.findById(opts.receiverId)
        .select("deleted blockedUsers")
        .lean();
      if (!targetUser || targetUser.deleted) {
        return { ok: false as const, status: 404, error: "Recipient unavailable" };
      }
    }
    chat = await Chat.findOne({
      isGroup: false,
      users: { $all: [userId, opts.receiverId] },
    });
    if (!chat) {
      chat = await Chat.create({
        users: [userId, opts.receiverId],
        isGroup: false,
        status: "pending",
        requestedBy: userId,
      });
    }
  } else {
    return { ok: false as const, status: 400, error: "chatId or receiverId is required" };
  }

  if (!chat.isGroup) {
    const currentStatus = chat.status || "accepted";
    if (currentStatus === "declined") {
      return { ok: false as const, status: 403, error: "This chat request was declined." };
    }
    if (currentStatus === "pending" && chat.requestedBy?.toString() !== userId) {
      return {
        ok: false as const,
        status: 403,
        error: "You must accept this chat request before sending media.",
      };
    }

    const otherUserId = chat.users.find((u: any) => u.toString() !== userId);
    if (otherUserId) {
      const otherDoc = await User.findById(otherUserId)
        .select("deleted blockedUsers")
        .lean();
      if (!otherDoc || otherDoc.deleted) {
        return { ok: false as const, status: 403, error: "Recipient unavailable" };
      }
      if (
        userDoc.blockedUsers?.some((id: any) => id.toString() === otherUserId.toString())
      ) {
        return { ok: false as const, status: 403, error: "You have blocked this user." };
      }
      if (otherDoc.blockedUsers?.some((id: any) => id.toString() === userId)) {
        return {
          ok: false as const,
          status: 403,
          error: "You have been blocked by this user.",
        };
      }
    }
  }

  return { ok: true as const, chat };
}

export async function verifyMediaReadAccess(
  userId: string,
  params: { messageId?: string | null; mediaId?: string | null }
) {
  const userDoc = await User.findById(userId).select("deleted").lean();
  if (!userDoc || userDoc.deleted) {
    return { ok: false as const, status: 403, error: "Account unavailable" };
  }

  const now = new Date();
  let message: any = null;
  let mediaObj: any = null;

  if (params.messageId) {
    if (!isValidObjectId(params.messageId)) {
      return { ok: false as const, status: 400, error: "Invalid messageId" };
    }
    message = await Message.findById(params.messageId).lean();
    if (!message) {
      return { ok: false as const, status: 404, error: "Message not found" };
    }
    if (message.deletedForEveryone) {
      return { ok: false as const, status: 410, error: "Media was deleted" };
    }
    if (
      Array.isArray(message.deletedFor) &&
      message.deletedFor.some((id: any) => extractEntityId(id) === userId)
    ) {
      return { ok: false as const, status: 404, error: "Message not found" };
    }
    if (message.expiresAt && new Date(message.expiresAt) <= now) {
      return { ok: false as const, status: 410, error: "Media has expired" };
    }
    if (message.mediaId) {
      mediaObj = await MediaObject.findOne({ mediaId: message.mediaId }).lean();
    }
  } else if (params.mediaId) {
    if (!isValidMediaId(params.mediaId)) {
      return { ok: false as const, status: 400, error: "Invalid mediaId" };
    }
    mediaObj = await MediaObject.findOne({ mediaId: params.mediaId }).lean();
    if (mediaObj?.messageId) {
      message = await Message.findById(mediaObj.messageId).lean();
      if (message) {
        if (message.deletedForEveryone) {
          return { ok: false as const, status: 410, error: "Media was deleted" };
        }
        if (
          Array.isArray(message.deletedFor) &&
          message.deletedFor.some((id: any) => extractEntityId(id) === userId)
        ) {
          return { ok: false as const, status: 404, error: "Message not found" };
        }
        if (message.expiresAt && new Date(message.expiresAt) <= now) {
          return { ok: false as const, status: 410, error: "Media has expired" };
        }
      }
    }
  } else {
    return { ok: false as const, status: 400, error: "messageId or mediaId is required" };
  }

  if (!mediaObj) {
    return { ok: false as const, status: 404, error: "Media object not found" };
  }

  if (mediaObj.status === "deleted" || mediaObj.status === "expired") {
    return { ok: false as const, status: 410, error: "Media is no longer available" };
  }
  if (mediaObj.expiresAt && new Date(mediaObj.expiresAt) <= now) {
    return { ok: false as const, status: 410, error: "Media has expired" };
  }

  const chatId = message ? extractEntityId(message.chat) : extractEntityId(mediaObj.chatId);
  const chat = await Chat.findOne({
    _id: chatId,
    users: userId,
    status: { $ne: "declined" },
  })
    .select("_id users isGroup status")
    .lean();

  if (!chat) {
    return { ok: false as const, status: 403, error: "Access denied" };
  }

  // Unattached media objects are only accessible by their uploader
  if (mediaObj.status !== "attached" && extractEntityId(mediaObj.uploaderId) !== userId) {
    return { ok: false as const, status: 403, error: "Media upload not yet shared" };
  }

  return { ok: true as const, chat, message, mediaObj };
}
