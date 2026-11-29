import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Message } from "@/lib/models/Message";
import { Chat } from "@/lib/models/Chat";
import { User } from "@/lib/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { isValidDeviceId, isValidObjectId } from "@/lib/security";
import {
  decodeMessageCursor,
  encodeMessageCursor,
  extractEntityId,
  shouldAdvanceStatus,
} from "@/lib/messageSync";
import {
  getChatMediaUsageBytes,
  isValidMediaId,
  MAX_CHAT_MEDIA_BYTES,
} from "@/lib/mediaAccess";
import { MediaObject } from "@/lib/models/MediaObject";
import mongoose from "mongoose";

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 100;
const CLIENT_MSG_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;
const ALLOWED_MESSAGE_TYPES = ["text", "image", "file", "voice", "poll"] as const;
type AllowedMessageType = (typeof ALLOWED_MESSAGE_TYPES)[number];

const REPLY_POPULATE = {
  path: "replyTo",
  select:
    "content sender type fileName isEncrypted encAesKey encAesKeyForSender iv keyEnvelopes senderDeviceId mediaId mediaEncrypted mediaEncryptedMetadata mediaMetadataIv mediaKeyEnvelopes mediaSize",
  populate: { path: "sender", select: "name" },
};

function isAllowedMessageType(value: unknown): value is AllowedMessageType {
  return typeof value === "string" && (ALLOWED_MESSAGE_TYPES as readonly string[]).includes(value);
}

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const receiverId = searchParams.get("receiverId");
    const chatId = searchParams.get("chatId");
    const cursorParam = searchParams.get("cursor");
    const sinceParam = searchParams.get("since");
    const limitParam = searchParams.get("limit");
    const markSeenParam = searchParams.get("markSeen");

    if (!receiverId && !chatId) {
      return NextResponse.json(
        { message: "Receiver ID or Chat ID is required" },
        { status: 400 }
      );
    }

    if ((chatId && !isValidObjectId(chatId)) || (receiverId && !isValidObjectId(receiverId))) {
      return NextResponse.json({ message: "Invalid identifier" }, { status: 400 });
    }

    let decodedCursor: { createdAt: Date; id: string } | null = null;
    if (cursorParam) {
      decodedCursor = decodeMessageCursor(cursorParam);
      if (!decodedCursor) {
        return NextResponse.json({ message: "Invalid pagination cursor" }, { status: 400 });
      }
    }

    let sinceDate: Date | null = null;
    if (sinceParam) {
      sinceDate = /^\d+$/.test(sinceParam)
        ? new Date(Number(sinceParam))
        : new Date(sinceParam);
      if (isNaN(sinceDate.getTime())) {
        return NextResponse.json({ message: "Invalid since timestamp" }, { status: 400 });
      }
    }

    const parsedLimit = limitParam ? parseInt(limitParam, 10) : DEFAULT_PAGE_LIMIT;
    const limit = Number.isFinite(parsedLimit)
      ? Math.max(1, Math.min(parsedLimit, MAX_PAGE_LIMIT))
      : DEFAULT_PAGE_LIMIT;

    await connectDB();

    const currentUser = await User.findById(session.user.id)
      .select("settings.readReceipts deleted")
      .lean();
    if (!currentUser || currentUser.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    let chat;
    if (chatId) {
      chat = await Chat.findOne({ _id: chatId, users: session.user.id });
    } else {
      chat = await Chat.findOne({
        isGroup: false,
        users: { $all: [session.user.id, receiverId] },
      });
    }

    const now = new Date();
    if (!chat) {
      return NextResponse.json(
        {
          messages: [],
          nextCursor: null,
          hasMore: false,
          serverTime: now.toISOString(),
        },
        { status: 200 }
      );
    }

    const userObjectId = new mongoose.Types.ObjectId(session.user.id);
    const baseFilter: Record<string, any> = {
      chat: chat._id,
      deletedFor: { $ne: userObjectId },
      $or: [
        { expiresAt: { $exists: false } },
        { expiresAt: null },
        { expiresAt: { $gt: now } },
      ],
    };

    let messages: any[] = [];
    let hasMore = false;
    let nextCursor: string | null = null;

    if (sinceDate) {
      // Delta synchronization mode: returns new & updated messages since last sync
      messages = await Message.find({
        ...baseFilter,
        updatedAt: { $gt: sinceDate },
      })
        .populate("sender", "name username image")
        .populate(REPLY_POPULATE)
        .sort({ createdAt: 1, _id: 1 })
        .limit(500);
    } else {
      const paginatedFilter: Record<string, any> = { ...baseFilter };
      if (decodedCursor) {
        paginatedFilter.$and = [
          {
            $or: [
              { createdAt: { $lt: decodedCursor.createdAt } },
              {
                createdAt: decodedCursor.createdAt,
                _id: { $lt: new mongoose.Types.ObjectId(decodedCursor.id) },
              },
            ],
          },
        ];
      }

      // Fetch latest `limit` (or `limit` strictly older than cursor) in reverse, then restore ascending order
      const descDocs = await Message.find(paginatedFilter)
        .populate("sender", "name username image")
        .populate(REPLY_POPULATE)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1);

      hasMore = descDocs.length > limit;
      const sliced = hasMore ? descDocs.slice(0, limit) : descDocs;
      messages = sliced.reverse();
      nextCursor =
        hasMore && messages.length > 0 ? encodeMessageCursor(messages[0]) : null;
    }

    // Read receipts and private unread cutoff only on foreground chat views (never on older pagination or silent fetch)
    const shouldProcessSeen = !decodedCursor && markSeenParam !== "false";
    const readReceiptsEnabled = currentUser.settings?.readReceipts !== false;

    if (shouldProcessSeen) {
      // Update private per-user read timestamp for accurate unread counts even when readReceipts is disabled
      await Chat.updateOne(
        { _id: chat._id },
        { $set: { [`lastReadAt.${session.user.id}`]: now } }
      );

      if (readReceiptsEnabled) {
        // Safely extract sender ID from populated sender document; never mark sender's own messages as seen
        const unseenIncoming = messages.filter(
          (m) =>
            !m.deletedForEveryone &&
            extractEntityId(m.sender) !== session.user!.id &&
            !m.readBy?.some((r: any) => extractEntityId(r.userId) === session.user!.id)
        );

        if (unseenIncoming.length > 0) {
          const unseenIds = unseenIncoming.map((m) => m._id);

          // Record this user's per-user read receipt once
          await Message.updateMany(
            {
              _id: { $in: unseenIds },
              "readBy.userId": { $ne: userObjectId },
            },
            {
              $addToSet: { readBy: { userId: userObjectId, readAt: now } },
            }
          );

          // Update in-memory list cleanly and check if all active recipients have read (for group/1:1 status elevation)
          const activeParticipantDocs = await User.find({
            _id: { $in: chat.users },
            deleted: { $ne: true },
          })
            .select("_id")
            .lean();
          const activeParticipantIds = activeParticipantDocs.map((u: any) =>
            u._id.toString()
          );

          const fullySeenIds: any[] = [];
          unseenIncoming.forEach((m) => {
            if (!m.readBy) m.readBy = [];
            if (!m.readBy.some((r: any) => extractEntityId(r.userId) === session.user!.id)) {
              m.readBy.push({ userId: userObjectId, readAt: now } as any);
            }

            const msgSenderId = extractEntityId(m.sender);
            const expectedReaderIds = activeParticipantIds.filter((id) => id !== msgSenderId);
            const readerSet = new Set(
              m.readBy.map((r: any) => extractEntityId(r.userId)).filter(Boolean)
            );
            const allRecipientsRead =
              expectedReaderIds.length > 0 &&
              expectedReaderIds.every((id) => readerSet.has(id));

            if (allRecipientsRead && shouldAdvanceStatus(m.status, "seen")) {
              m.status = "seen";
              fullySeenIds.push(m._id);
            }
          });

          if (fullySeenIds.length > 0) {
            await Message.updateMany(
              {
                _id: { $in: fullySeenIds },
                status: { $in: ["sent", "delivered"] },
              },
              { $set: { status: "seen", updatedAt: now } }
            );
          }
        }
      }
    }

    const requestedById = chat.requestedBy ? chat.requestedBy.toString() : null;
    const chatStatus = chat.status || "accepted";

    return NextResponse.json(
      {
        messages,
        nextCursor,
        hasMore,
        serverTime: now.toISOString(),
        chatMeta: {
          _id: chat._id.toString(),
          isGroup: Boolean(chat.isGroup),
          pinnedMessages: chat.pinnedMessages || [],
          disappearingTimer: chat.disappearingTimer,
          status: chatStatus,
          requestedBy: requestedById,
          isRequest: !chat.isGroup && chatStatus === "pending" && requestedById !== session.user.id,
          isPendingSender: !chat.isGroup && chatStatus === "pending" && requestedById === session.user.id,
          updatedAt: chat.updatedAt,
        },
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Failed to fetch messages", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("messages-post", session.user.id, 60, 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many messages sent. Slow down." }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ message: "Invalid JSON payload" }, { status: 400 });
    }

    const {
      receiverId,
      chatId,
      content,
      type = "text",
      fileUrl,
      fileName,
      fileSize,
      mediaId,
      mediaEncrypted,
      isEncrypted,
      encAesKey,
      encAesKeyForSender,
      iv,
      keyEnvelopes,
      senderDeviceId,
      cryptographicVersion,
      clientMessageId,
      replyTo,
      voiceDuration,
    } = body;

    if (clientMessageId !== undefined && (typeof clientMessageId !== "string" || !CLIENT_MSG_ID_REGEX.test(clientMessageId))) {
      return NextResponse.json({ message: "Invalid clientMessageId" }, { status: 400 });
    }

    if (!receiverId && !chatId) {
      return NextResponse.json(
        { message: "Missing required fields" },
        { status: 400 }
      );
    }

    if ((chatId && !isValidObjectId(chatId)) || (receiverId && !isValidObjectId(receiverId))) {
      return NextResponse.json({ message: "Invalid chatId or receiverId" }, { status: 400 });
    }

    if (replyTo && !isValidObjectId(replyTo)) {
      return NextResponse.json({ message: "Invalid replyTo identifier" }, { status: 400 });
    }

    if (!isAllowedMessageType(type)) {
      return NextResponse.json({ message: "Invalid message type" }, { status: 400 });
    }
    const validatedType: AllowedMessageType = type;

    if (content !== undefined && (typeof content !== "string" || content.length > 65536)) {
      return NextResponse.json({ message: "Invalid message content" }, { status: 400 });
    }

    if (senderDeviceId !== undefined && !isValidDeviceId(senderDeviceId)) {
      return NextResponse.json({ message: "Invalid senderDeviceId" }, { status: 400 });
    }

    if (isEncrypted && content && (typeof iv !== "string" || iv.length < 8 || iv.length > 128)) {
      return NextResponse.json({ message: "Invalid encryption metadata" }, { status: 400 });
    }

    // For text messages, content is required
    if (validatedType === "text" && !content) {
      return NextResponse.json(
        { message: "Missing required fields" },
        { status: 400 }
      );
    }

    const isMediaType =
      validatedType === "image" || validatedType === "file" || validatedType === "voice";

    // Reject plaintext Base64 data URLs and require encrypted Phase 3 mediaId
    if (isMediaType) {
      if (typeof fileUrl === "string" && fileUrl.trim().toLowerCase().startsWith("data:")) {
        return NextResponse.json(
          {
            message:
              "Base64 media payloads are no longer accepted. Encrypt and upload media via /api/media/upload/init.",
          },
          { status: 400 }
        );
      }
      if (!isValidMediaId(mediaId) || mediaEncrypted === false) {
        return NextResponse.json(
          { message: "Encrypted mediaId is required for media messages" },
          { status: 400 }
        );
      }
    }

    await connectDB();

    const senderDoc = await User.findById(session.user.id).select("deleted").lean();
    if (!senderDoc || senderDoc.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    if (receiverId && receiverId !== session.user.id) {
      const targetUser = await User.findById(receiverId).select("deleted").lean();
      if (!targetUser || targetUser.deleted) {
        return NextResponse.json({ message: "Recipient unavailable" }, { status: 404 });
      }
    }

    // Find or create chat
    let chat;
    if (chatId) {
      chat = await Chat.findOne({ _id: chatId, users: session.user.id });
      if (!chat) {
        return NextResponse.json(
          { message: "Chat not found or access denied" },
          { status: 404 }
        );
      }
    } else {
      chat = await Chat.findOne({
        isGroup: false,
        users: { $all: [session.user.id, receiverId] },
      });

      if (!chat) {
        chat = await Chat.create({
          users: [session.user.id, receiverId],
          isGroup: false,
          status: "pending",
          requestedBy: session.user.id,
        });
      }
    }

    // Enforce Chat Request status & permissions for 1-to-1 chats
    if (!chat.isGroup) {
      const currentChatStatus = chat.status || "accepted";
      if (currentChatStatus === "declined") {
        return NextResponse.json(
          { message: "This chat request was declined." },
          { status: 403 }
        );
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

    // Enforce Block System for 1-to-1 chats
    if (!chat.isGroup) {
      const otherUserId = chat.users.find((u: any) => u.toString() !== session.user.id);
      if (otherUserId) {
        const [sender, receiver] = await Promise.all([
          User.findById(session.user.id).select("blockedUsers"),
          User.findById(otherUserId).select("blockedUsers")
        ]);

        if (sender?.blockedUsers?.some(id => id.toString() === otherUserId.toString())) {
          return NextResponse.json({ message: "You have blocked this user." }, { status: 403 });
        }
        if (receiver?.blockedUsers?.some(id => id.toString() === session.user.id)) {
          return NextResponse.json({ message: "You have been blocked by this user." }, { status: 403 });
        }
      }
    }

    // Idempotency: if this clientMessageId was already persisted by this sender in this chat, return existing message
    if (clientMessageId) {
      const existingMessage = await Message.findOne({
        chat: chat._id,
        sender: session.user.id,
        clientMessageId,
      })
        .populate("sender", "name username image")
        .populate(REPLY_POPULATE);

      if (existingMessage) {
        return NextResponse.json(existingMessage, { status: 200 });
      }
    }

    // Disappearing Messages Retention Policy:
    const chatTimerSeconds = chat.disappearingTimer || 7 * 24 * 60 * 60;
    const clampedRetention = Math.max(3600, Math.min(chatTimerSeconds, 7 * 24 * 60 * 60));
    const mediaRetention = Math.min(clampedRetention, 24 * 60 * 60);
    const effectiveRetentionSeconds = isMediaType ? mediaRetention : clampedRetention;
    const expiresAt = new Date(Date.now() + effectiveRetentionSeconds * 1000);

    let verifiedMediaObj: any = null;
    if (isMediaType) {
      verifiedMediaObj = await MediaObject.findOne({ mediaId });
      if (!verifiedMediaObj) {
        return NextResponse.json({ message: "Media upload not found" }, { status: 404 });
      }
      if (extractEntityId(verifiedMediaObj.uploaderId) !== session.user.id) {
        return NextResponse.json({ message: "Media ownership mismatch" }, { status: 403 });
      }
      if (extractEntityId(verifiedMediaObj.chatId) !== chat._id.toString()) {
        return NextResponse.json({ message: "Media does not belong to this chat" }, { status: 403 });
      }
      if (verifiedMediaObj.status !== "completed") {
        return NextResponse.json(
          {
            message:
              verifiedMediaObj.status === "attached"
                ? "Media object is already attached to another message"
                : "Media upload is not completed",
          },
          { status: verifiedMediaObj.status === "attached" ? 409 : 400 }
        );
      }
      if (verifiedMediaObj.mediaType !== validatedType) {
        return NextResponse.json({ message: "Media type mismatch" }, { status: 400 });
      }
      if (new Date(verifiedMediaObj.expiresAt) <= new Date()) {
        return NextResponse.json({ message: "Media upload has expired" }, { status: 410 });
      }

      // Enforce 100MB per-chat active media cap (MediaObject is already accounted for if pending)
      const usedBytes = await getChatMediaUsageBytes(chat._id);
      if (usedBytes > MAX_CHAT_MEDIA_BYTES) {
        const usedMB = (usedBytes / (1024 * 1024)).toFixed(1);
        return NextResponse.json(
          {
            message: `Chat media storage is full (${usedMB}MB / 100MB used). Media messages expire after 1 day to free space.`,
          },
          { status: 413 }
        );
      }
    }

    let newMessage;
    try {
      newMessage = await Message.create({
        chat: chat._id,
        sender: session.user.id,
        content: content || "",
        type: validatedType,
        fileUrl: isMediaType ? undefined : fileUrl,
        fileName: isMediaType ? undefined : fileName,
        fileSize: verifiedMediaObj ? verifiedMediaObj.originalSize : fileSize,
        mediaId: verifiedMediaObj ? verifiedMediaObj.mediaId : undefined,
        mediaObjectKey: verifiedMediaObj ? verifiedMediaObj.objectKey : undefined,
        mediaThumbnailObjectKey:
          verifiedMediaObj && verifiedMediaObj.thumbnailUploaded
            ? verifiedMediaObj.thumbnailObjectKey
            : undefined,
        mediaEncrypted: Boolean(verifiedMediaObj),
        mediaSize: verifiedMediaObj ? verifiedMediaObj.originalSize : undefined,
        mediaIv: verifiedMediaObj ? verifiedMediaObj.mediaIv : undefined,
        mediaThumbnailIv:
          verifiedMediaObj && verifiedMediaObj.thumbnailUploaded
            ? verifiedMediaObj.thumbnailIv
            : undefined,
        mediaChunkSize: verifiedMediaObj ? verifiedMediaObj.chunkSize : undefined,
        mediaChunkCount: verifiedMediaObj ? verifiedMediaObj.totalParts : undefined,
        mediaEncryptedMetadata: verifiedMediaObj
          ? verifiedMediaObj.encryptedMetadata
          : undefined,
        mediaMetadataIv: verifiedMediaObj ? verifiedMediaObj.metadataIv : undefined,
        mediaKeyEnvelopes: verifiedMediaObj
          ? verifiedMediaObj.keyEnvelopes
          : undefined,
        mediaCryptoVersion: verifiedMediaObj
          ? verifiedMediaObj.cryptoVersion
          : undefined,
        voiceDuration,
        expiresAt: verifiedMediaObj ? verifiedMediaObj.expiresAt : expiresAt,
        replyTo: replyTo || undefined,
        isEncrypted: Boolean(isEncrypted || verifiedMediaObj),
        encAesKey,
        encAesKeyForSender,
        iv,
        keyEnvelopes:
          keyEnvelopes && Array.isArray(keyEnvelopes) ? keyEnvelopes : undefined,
        senderDeviceId: senderDeviceId || verifiedMediaObj?.senderDeviceId,
        cryptographicVersion:
          cryptographicVersion || (keyEnvelopes || verifiedMediaObj ? "3.0" : undefined),
        clientMessageId: clientMessageId || undefined,
      });

      if (verifiedMediaObj) {
        verifiedMediaObj.status = "attached";
        verifiedMediaObj.messageId = newMessage._id;
        await verifiedMediaObj.save();
      }
    } catch (createErr: any) {
      // Handle concurrent duplicate retries hitting the unique compound index
      if (createErr?.code === 11000 && clientMessageId) {
        const dupMessage = await Message.findOne({
          chat: chat._id,
          sender: session.user.id,
          clientMessageId,
        })
          .populate("sender", "name username image")
          .populate(REPLY_POPULATE);
        if (dupMessage) {
          return NextResponse.json(dupMessage, { status: 200 });
        }
      }
      throw createErr;
    }

    const populatedMessage = await Message.findById(newMessage._id)
      .populate("sender", "name username image")
      .populate(REPLY_POPULATE);

    chat.latestMessage = newMessage._id;
    await chat.save();

    // Send privacy-preserving push notifications to other participants asynchronously
    const usersToNotify = chat.users.filter((u: any) => u.toString() !== session.user!.id);
    if (usersToNotify.length > 0) {
      const senderName = session.user.name || "Zline User";
      import("@/lib/push").then(({ dispatchSecurePushNotifications }) => {
        dispatchSecurePushNotifications(usersToNotify, {
          chatId: chat._id.toString(),
          senderId: session.user!.id,
          senderName,
          isGroup: Boolean(chat.isGroup),
          groupName: chat.groupName,
          type: validatedType,
          isEncrypted: Boolean(isEncrypted),
          content: isEncrypted ? undefined : content,
          fileName: isEncrypted ? undefined : fileName,
          pollQuestion: isEncrypted ? undefined : newMessage.poll?.question,
        });
      }).catch(err => console.error("Web push dispatch error:", err));
    }

    return NextResponse.json(populatedMessage, { status: 201 });
  } catch (error) {
    console.error("Failed to send message", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("messages-patch", session.user.id, 120, 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many status updates" }, { status: 429 });
    }

    const { messageId, status } = await req.json();

    if (!isValidObjectId(messageId) || !status) {
      return NextResponse.json({ message: "Missing or invalid required fields" }, { status: 400 });
    }

    if (!["sent", "delivered", "seen"].includes(status)) {
      return NextResponse.json({ message: "Invalid status" }, { status: 400 });
    }

    await connectDB();

    const message = await Message.findById(messageId);
    if (!message) {
      return NextResponse.json({ message: "Message not found" }, { status: 404 });
    }

    const chat = await Chat.findById(message.chat);
    if (!chat || !chat.users.some((u: any) => u.toString() === session.user.id)) {
      return NextResponse.json({ message: "Access denied" }, { status: 403 });
    }

    if (extractEntityId(message.sender) === session.user.id) {
      return NextResponse.json({ message: "Cannot update status of own message" }, { status: 403 });
    }

    const now = new Date();
    const userObjectId = new mongoose.Types.ObjectId(session.user.id);

    // Prevent status regression: only advance sent -> delivered -> seen monotonically
    if (status === "sent") {
      return NextResponse.json({ success: true, status: message.status }, { status: 200 });
    }

    if (status === "delivered") {
      if (shouldAdvanceStatus(message.status, "delivered")) {
        await Message.updateOne(
          { _id: messageId, status: "sent" },
          { $set: { status: "delivered", updatedAt: now } }
        );
      }
      return NextResponse.json(
        { success: true, status: message.status === "seen" ? "seen" : "delivered" },
        { status: 200 }
      );
    }

    // status === "seen": check user.settings.readReceipts before writing readBy or updating seen state
    const reader = await User.findById(session.user.id)
      .select("settings.readReceipts deleted")
      .lean();
    if (!reader || reader.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    // Always update private lastReadAt so unread counts clear locally even if readReceipts is false
    await Chat.updateOne(
      { _id: chat._id },
      { $set: { [`lastReadAt.${session.user.id}`]: now } }
    );

    if (reader.settings?.readReceipts === false) {
      return NextResponse.json(
        { success: true, suppressed: true, status: message.status },
        { status: 200 }
      );
    }

    // Record per-user read receipt once
    await Message.updateOne(
      { _id: messageId, "readBy.userId": { $ne: userObjectId } },
      {
        $addToSet: {
          readBy: {
            userId: userObjectId,
            readAt: now,
          },
        },
        $set: { updatedAt: now },
      }
    );

    // Determine whether all active recipients have now read the message before setting global status = "seen"
    const updatedMsg = await Message.findById(messageId).select("status readBy sender").lean();
    const activeParticipantDocs = await User.find({
      _id: { $in: chat.users },
      deleted: { $ne: true },
    })
      .select("_id")
      .lean();
    const msgSenderId = extractEntityId(message.sender);
    const expectedReaders = activeParticipantDocs
      .map((u: any) => u._id.toString())
      .filter((id) => id !== msgSenderId);
    const currentReaders = new Set(
      (updatedMsg?.readBy || []).map((r: any) => extractEntityId(r.userId)).filter(Boolean)
    );
    const allRecipientsRead =
      expectedReaders.length > 0 && expectedReaders.every((id) => currentReaders.has(id));

    if (allRecipientsRead && shouldAdvanceStatus(updatedMsg?.status, "seen")) {
      await Message.updateOne(
        { _id: messageId, status: { $in: ["sent", "delivered"] } },
        { $set: { status: "seen", updatedAt: now } }
      );
    }

    return NextResponse.json(
      {
        success: true,
        status: allRecipientsRead ? "seen" : updatedMsg?.status || message.status,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Failed to update message status", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
