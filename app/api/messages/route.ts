import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Message } from "@/lib/models/Message";
import { Chat } from "@/lib/models/Chat";
import { User } from "@/lib/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { isValidDeviceId, isValidObjectId } from "@/lib/security";
import mongoose from "mongoose";

const MAX_CHAT_MEDIA_BYTES = 100 * 1024 * 1024; // 100MB per chat
const ALLOWED_MESSAGE_TYPES = ["text", "image", "file", "voice", "poll"] as const;
type AllowedMessageType = (typeof ALLOWED_MESSAGE_TYPES)[number];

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

    if (!receiverId && !chatId) {
      return NextResponse.json(
        { message: "Receiver ID or Chat ID is required" },
        { status: 400 }
      );
    }

    if ((chatId && !isValidObjectId(chatId)) || (receiverId && !isValidObjectId(receiverId))) {
      return NextResponse.json({ message: "Invalid identifier" }, { status: 400 });
    }

    await connectDB();

    let chat;
    if (chatId) {
      chat = await Chat.findOne({ _id: chatId, users: session.user.id });
    } else {
      chat = await Chat.findOne({
        isGroup: false,
        users: { $all: [session.user.id, receiverId] },
      });
    }

    if (!chat) {
      return NextResponse.json([], { status: 200 });
    }

    const now = new Date();
    const messages = await Message.find({
      chat: chat._id,
      $or: [
        { expiresAt: { $exists: false } },
        { expiresAt: { $gt: now } },
      ],
    })
      .populate("sender", "name username image")
      .populate({
        path: "replyTo",
        select: "content sender type fileName",
        populate: { path: "sender", select: "name" },
      })
      .sort({
        createdAt: 1,
      });

    // Mark messages as seen if they were not sent by the current user and current user is not in readBy yet
    const unseenMessages = messages.filter(
      (m) => m.sender.toString() !== session.user!.id && 
             (!m.readBy || !m.readBy.some((r: any) => r.userId.toString() === session.user!.id))
    );

    if (unseenMessages.length > 0) {
      const userObjectId = new mongoose.Types.ObjectId(session.user.id);
      await Message.updateMany(
        { _id: { $in: unseenMessages.map((m) => m._id) } },
        {
          $set: { status: "seen" },
          $addToSet: { readBy: { userId: userObjectId, readAt: new Date() } },
        }
      );
      
      // Update the local array to reflect the new status
      unseenMessages.forEach((m) => {
        m.status = "seen";
        if (!m.readBy) m.readBy = [];
        if (!m.readBy.some((r: any) => r.userId.toString() === session.user!.id)) {
          m.readBy.push({ userId: userObjectId, readAt: new Date() } as any);
        }
      });
    }

    return NextResponse.json(messages, { status: 200 });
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
      isEncrypted,
      encAesKey,
      encAesKeyForSender,
      iv,
      keyEnvelopes,
      senderDeviceId,
      cryptographicVersion,
      replyTo,
      voiceDuration,
    } = body;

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

    if (isEncrypted && (typeof iv !== "string" || iv.length < 8 || iv.length > 128)) {
      return NextResponse.json({ message: "Invalid encryption metadata" }, { status: 400 });
    }

    // For text messages, content is required
    if (validatedType === "text" && !content) {
      return NextResponse.json(
        { message: "Missing required fields" },
        { status: 400 }
      );
    }

    // For media messages, fileUrl is required
    if (validatedType !== "text" && (!fileUrl || typeof fileUrl !== "string")) {
      return NextResponse.json(
        { message: "Missing file data" },
        { status: 400 }
      );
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

        if (sender?.blockedUsers.some(id => id.toString() === otherUserId.toString())) {
          return NextResponse.json({ message: "You have blocked this user." }, { status: 403 });
        }
        if (receiver?.blockedUsers.some(id => id.toString() === session.user.id)) {
          return NextResponse.json({ message: "You have been blocked by this user." }, { status: 403 });
        }
      }
    }

    // Enforce 100MB per-chat media cap
    if (validatedType !== "text" && fileSize) {
      const mediaMessages = await Message.find({
        chat: chat._id,
        type: { $in: ["image", "file", "voice"] },
        fileSize: { $exists: true },
      }).select("fileSize");

      const totalUsed = mediaMessages.reduce((sum, m) => sum + (m.fileSize || 0), 0);

      if (totalUsed + fileSize > MAX_CHAT_MEDIA_BYTES) {
        const usedMB = (totalUsed / (1024 * 1024)).toFixed(1);
        return NextResponse.json(
          { message: `Chat media storage is full (${usedMB}MB / 100MB used). Media messages expire after 1 day to free space.` },
          { status: 413 }
        );
      }
    }

    // Disappearing Messages Retention Policy:
    // Maximum retention: 7 days (604800s). Default: 7 days.
    // User configurable per chat: 1 hour, 6 hours, 12 hours, 1 day, 3 days, 7 days.
    const chatTimerSeconds = chat.disappearingTimer || (7 * 24 * 60 * 60);
    const clampedRetention = Math.max(3600, Math.min(chatTimerSeconds, 7 * 24 * 60 * 60));

    // Media messages expire at min(24h, clampedRetention) to protect storage
    const mediaRetention = Math.min(clampedRetention, 24 * 60 * 60);
    const effectiveRetentionSeconds = validatedType !== "text" ? mediaRetention : clampedRetention;
    const expiresAt = new Date(Date.now() + effectiveRetentionSeconds * 1000);

    const newMessage = await Message.create({
      chat: chat._id,
      sender: session.user.id,
      content: content || "",
      type: validatedType,
      fileUrl,
      fileName,
      fileSize,
      voiceDuration,
      expiresAt,
      replyTo: replyTo || undefined,
      isEncrypted: !!isEncrypted,
      encAesKey,
      encAesKeyForSender,
      iv,
      keyEnvelopes: keyEnvelopes && Array.isArray(keyEnvelopes) ? keyEnvelopes : undefined,
      senderDeviceId,
      cryptographicVersion: cryptographicVersion || (keyEnvelopes ? "3.0" : undefined),
    });

    const populatedMessage = await Message.findById(newMessage._id)
      .populate("sender", "name username image")
      .populate({
        path: "replyTo",
        select: "content sender type fileName",
        populate: { path: "sender", select: "name" },
      });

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

    if (message.sender.toString() === session.user.id) {
      return NextResponse.json({ message: "Cannot update status of own message" }, { status: 403 });
    }

    const update: any = { status };

    // When marking as "seen", also add the user to readBy
    if (status === "seen") {
      await Message.findByIdAndUpdate(messageId, {
        ...update,
        $addToSet: {
          readBy: {
            userId: new mongoose.Types.ObjectId(session.user.id),
            readAt: new Date(),
          },
        },
      });
    } else {
      await Message.findByIdAndUpdate(messageId, update);
    }

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    console.error("Failed to update message status", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
