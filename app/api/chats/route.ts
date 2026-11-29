import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Chat } from "@/lib/models/Chat";
import { Message } from "@/lib/models/Message";
import { User } from "@/lib/models/User";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { isValidObjectId } from "@/lib/security";
import mongoose from "mongoose";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();

    const userId = session.user.id;

    // Find all chats the user is part of, sorted by latest activity
    const chats = await Chat.find({ users: userId })
      .populate("users", "name username image isOnline lastSeen")
      .populate({
        path: "latestMessage",
        select:
          "content sender createdAt type isEncrypted encAesKey encAesKeyForSender iv keyEnvelopes senderDeviceId cryptographicVersion deletedFor deletedForEveryone mediaEncrypted mediaEncryptedMetadata mediaMetadataIv mediaKeyEnvelopes",
      })
      .sort({ updatedAt: -1 })
      .lean();

    // Compute accurate per-user unread counts (group-safe via readBy.userId + private lastReadAt + non-expired)
    const chatIds = chats.map((c) => c._id);
    const userObjectId = new mongoose.Types.ObjectId(userId);
    const now = new Date();

    const perChatReadCutoffs = chats.map((c: any) => {
      const rawLastRead = c.lastReadAt;
      const cutoff =
        rawLastRead instanceof Map
          ? rawLastRead.get(userId)
          : rawLastRead && typeof rawLastRead === "object"
          ? rawLastRead[userId]
          : undefined;
      return cutoff
        ? { chat: c._id, createdAt: { $gt: new Date(cutoff) } }
        : { chat: c._id };
    });

    const unreadCounts =
      chatIds.length > 0
        ? await Message.aggregate([
            {
              $match: {
                $and: [
                  { $or: perChatReadCutoffs },
                  {
                    sender: { $ne: userObjectId },
                    deletedFor: { $ne: userObjectId },
                    deletedForEveryone: { $ne: true },
                    "readBy.userId": { $ne: userObjectId },
                  },
                  {
                    $or: [
                      { expiresAt: { $exists: false } },
                      { expiresAt: null },
                      { expiresAt: { $gt: now } },
                    ],
                  },
                ],
              },
            },
            { $group: { _id: "$chat", count: { $sum: 1 } } },
          ])
        : [];

    const unreadMap = new Map(
      unreadCounts.map((item) => [item._id.toString(), item.count])
    );

    // Build response with chat info (mask latestMessage if user deleted it for themselves)
    const result = await Promise.all(
      chats.map(async (chat: any) => {
        const otherUsers = (chat.users as any[]).filter(
          (u) => u._id.toString() !== userId
        );

        let visibleLatest = chat.latestMessage;
        if (
          visibleLatest &&
          Array.isArray(visibleLatest.deletedFor) &&
          visibleLatest.deletedFor.some((id: any) => id.toString() === userId)
        ) {
          visibleLatest = await Message.findOne({
            chat: chat._id,
            deletedFor: { $ne: userObjectId },
            $or: [
              { expiresAt: { $exists: false } },
              { expiresAt: null },
              { expiresAt: { $gt: now } },
            ],
          })
            .select(
              "content sender createdAt type isEncrypted encAesKey encAesKeyForSender iv keyEnvelopes senderDeviceId cryptographicVersion deletedForEveryone mediaEncrypted mediaEncryptedMetadata mediaMetadataIv mediaKeyEnvelopes"
            )
            .sort({ createdAt: -1, _id: -1 })
            .lean();
        }

        return {
          _id: chat._id,
          isGroup: chat.isGroup,
          groupName: chat.groupName,
          users: chat.users,
          // For 1-on-1 chats, show the other user's info
          chatName: chat.isGroup
            ? chat.groupName
            : otherUsers[0]?.name || "Unknown",
          chatImage: chat.isGroup ? null : otherUsers[0]?.image,
          chatInitial: chat.isGroup
            ? (chat.groupName || "G").charAt(0).toUpperCase()
            : (otherUsers[0]?.name || "?").charAt(0).toUpperCase(),
          isOnline: !chat.isGroup && otherUsers[0]?.isOnline,
          lastSeen: !chat.isGroup ? otherUsers[0]?.lastSeen : null,
          otherUser: !chat.isGroup ? otherUsers[0] : null,
          latestMessage: visibleLatest,
          unreadCount: unreadMap.get(chat._id.toString()) || 0,
          disappearingTimer: chat.disappearingTimer || 7 * 24 * 60 * 60,
          status: chat.status || "accepted",
          requestedBy: chat.requestedBy,
          isRequest: !chat.isGroup && chat.status === "pending" && chat.requestedBy?.toString() !== userId,
          isPendingSender: !chat.isGroup && chat.status === "pending" && chat.requestedBy?.toString() === userId,
          updatedAt: chat.updatedAt,
        };
      })
    );

    return NextResponse.json(result, { status: 200 });
  } catch (error) {
    console.error("Failed to fetch chats", error);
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

    const rateLimit = checkSlidingWindowRateLimit("chats-post", session.user.id, 30, 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many requests" }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    const receiverId = body?.receiverId;

    if (!isValidObjectId(receiverId) || receiverId === session.user.id) {
      return NextResponse.json({ message: "Valid receiverId is required" }, { status: 400 });
    }

    await connectDB();

    const [sender, receiver] = await Promise.all([
      User.findById(session.user.id).select("deleted blockedUsers").lean(),
      User.findById(receiverId).select("deleted blockedUsers").lean(),
    ]);

    if (!sender || sender.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }
    if (!receiver || receiver.deleted) {
      return NextResponse.json({ message: "Recipient not found" }, { status: 404 });
    }
    if (
      sender.blockedUsers?.some((id: any) => id.toString() === receiverId) ||
      receiver.blockedUsers?.some((id: any) => id.toString() === session.user!.id)
    ) {
      return NextResponse.json({ message: "Cannot initiate chat due to user block" }, { status: 403 });
    }

    let chat = await Chat.findOne({
      isGroup: false,
      users: { $all: [session.user.id, receiverId] },
    }).lean();

    if (chat) {
      if (chat.status === "declined") {
        return NextResponse.json({ message: "This chat request was declined." }, { status: 403 });
      }
      return NextResponse.json(chat, { status: 200 });
    }

    chat = await Chat.create({
      users: [session.user.id, receiverId],
      isGroup: false,
      status: "pending",
      requestedBy: session.user.id,
    });

    return NextResponse.json(chat, { status: 201 });
  } catch (error) {
    console.error("Failed to initiate chat:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const { chatId, disappearingTimer } = body || {};

    if (!isValidObjectId(chatId) || typeof disappearingTimer !== "number") {
      return NextResponse.json({ message: "Invalid payload: chatId and disappearingTimer required" }, { status: 400 });
    }

    // Clamp timer: minimum 1 hour (3600s), maximum 7 days (604800s)
    const validTimer = Math.max(3600, Math.min(disappearingTimer, 7 * 24 * 60 * 60));

    await connectDB();
    const chat = await Chat.findOne({ _id: chatId, users: session.user.id });
    if (!chat) {
      return NextResponse.json({ message: "Chat not found" }, { status: 404 });
    }

    chat.disappearingTimer = validTimer;
    await chat.save();

    return NextResponse.json({ success: true, disappearingTimer: validTimer }, { status: 200 });
  } catch (error) {
    console.error("Failed to update chat timer:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
