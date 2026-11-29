import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Chat } from "@/lib/models/Chat";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json();
    const { chatId, action } = body;

    if (!chatId || !["accept", "decline"].includes(action)) {
      return NextResponse.json(
        { message: "Invalid payload: chatId and action ('accept' | 'decline') required" },
        { status: 400 }
      );
    }

    await connectDB();

    const chat = await Chat.findOne({
      _id: chatId,
      users: session.user.id,
    }).populate("users", "name username image isOnline lastSeen");

    if (!chat) {
      return NextResponse.json({ message: "Chat not found" }, { status: 404 });
    }

    if (chat.isGroup) {
      return NextResponse.json(
        { message: "Chat requests apply only to 1-on-1 chats" },
        { status: 400 }
      );
    }

    // Only the recipient (not the requester) can accept or decline
    if (chat.requestedBy && chat.requestedBy.toString() === session.user.id) {
      return NextResponse.json(
        { message: "You cannot accept or decline your own chat request" },
        { status: 400 }
      );
    }

    const newStatus = action === "accept" ? "accepted" : "declined";
    chat.status = newStatus;
    await chat.save();

    return NextResponse.json(
      {
        success: true,
        status: newStatus,
        chatId: chat._id.toString(),
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Chat request action error:", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
