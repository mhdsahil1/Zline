import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Message } from "@/lib/models/Message";
import { Chat } from "@/lib/models/Chat";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { isValidObjectId } from "@/lib/security";
import {
  cleanupMediaObjectById,
  cleanupStorageKeysDirectly,
} from "@/lib/mediaCleanup";
import mongoose from "mongoose";

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const { messageId, scope = "everyone" } = body || {};

    if (!isValidObjectId(messageId)) {
      return NextResponse.json(
        { message: "Valid messageId is required" },
        { status: 400 }
      );
    }

    if (scope !== "everyone" && scope !== "me") {
      return NextResponse.json({ message: "Invalid delete scope" }, { status: 400 });
    }

    await connectDB();

    const message = await Message.findById(messageId);
    if (!message) {
      return NextResponse.json({ message: "Message not found" }, { status: 404 });
    }

    const chat = await Chat.findById(message.chat);
    if (!chat || !chat.users.some((u: any) => u.toString() === session.user!.id)) {
      return NextResponse.json({ message: "Access denied" }, { status: 403 });
    }

    if (scope === "me") {
      await Message.updateOne(
        { _id: message._id },
        { $addToSet: { deletedFor: new mongoose.Types.ObjectId(session.user.id) } }
      );
      return NextResponse.json(
        {
          messageId: message._id.toString(),
          scope: "me",
          chatId: chat._id.toString(),
        },
        { status: 200 }
      );
    }

    // Only the sender can delete for everyone
    if (message.sender.toString() !== session.user.id) {
      return NextResponse.json(
        { message: "You can only delete your own messages for everyone" },
        { status: 403 }
      );
    }

    const deletedMediaId = message.mediaId;
    const keysToDelete = [message.mediaObjectKey, message.mediaThumbnailObjectKey];

    message.deletedForEveryone = true;
    message.content = "";
    message.fileUrl = undefined;
    message.fileName = undefined;
    message.mediaId = undefined;
    message.mediaObjectKey = undefined;
    message.mediaThumbnailObjectKey = undefined;
    message.mediaEncrypted = false;
    message.mediaEncryptedMetadata = undefined;
    message.mediaMetadataIv = undefined;
    message.mediaIv = undefined;
    message.mediaThumbnailIv = undefined;
    message.mediaKeyEnvelopes = undefined;
    await message.save();

    if (deletedMediaId) {
      await cleanupMediaObjectById(deletedMediaId).catch((err) =>
        console.error("Failed to cleanup deleted media object:", err)
      );
    } else {
      await cleanupStorageKeysDirectly(keysToDelete).catch((err) =>
        console.error("Failed to cleanup deleted storage keys:", err)
      );
    }

    return NextResponse.json({
      messageId: message._id.toString(),
      scope: "everyone",
      chatId: chat.isGroup ? chat._id.toString() : null,
      isGroup: chat.isGroup || false,
      chatUsers: chat.users?.map((u: any) => u.toString()) || [],
    }, { status: 200 });
  } catch (error) {
    console.error("Delete message error:", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
