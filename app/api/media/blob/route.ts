import { Readable } from "stream";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { connectDB } from "@/lib/db";
import { MediaObject } from "@/lib/models/MediaObject";
import { Message } from "@/lib/models/Message";
import { getStorageProvider, verifySignedBlobToken } from "@/lib/storage";
import { extractEntityId } from "@/lib/messageSync";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const token = searchParams.get("token");
    const verified = verifySignedBlobToken(token);
    if (!verified.valid) {
      return NextResponse.json({ message: verified.reason }, { status: 403 });
    }

    if (verified.payload.userId !== session.user.id) {
      return NextResponse.json(
        { message: "Token does not match authenticated user" },
        { status: 403 }
      );
    }

    await connectDB();
    const mediaObj = await MediaObject.findOne({
      mediaId: verified.payload.mediaId,
    }).lean();

    if (!mediaObj) {
      return NextResponse.json({ message: "Media object not found" }, { status: 404 });
    }

    if (
      verified.payload.objectKey !== mediaObj.objectKey &&
      verified.payload.objectKey !== mediaObj.thumbnailObjectKey
    ) {
      return NextResponse.json({ message: "Object key mismatch" }, { status: 403 });
    }

    const now = new Date();
    if (
      mediaObj.status === "deleted" ||
      mediaObj.status === "expired" ||
      (mediaObj.expiresAt && new Date(mediaObj.expiresAt) <= now)
    ) {
      return NextResponse.json({ message: "Media expired or deleted" }, { status: 410 });
    }

    if (mediaObj.messageId) {
      const msg = await Message.findById(mediaObj.messageId)
        .select("deletedForEveryone deletedFor expiresAt")
        .lean();
      if (!msg || msg.deletedForEveryone || (msg.expiresAt && new Date(msg.expiresAt) <= now)) {
        return NextResponse.json({ message: "Media unavailable" }, { status: 410 });
      }
      if (
        Array.isArray(msg.deletedFor) &&
        msg.deletedFor.some((id: any) => extractEntityId(id) === session.user!.id)
      ) {
        return NextResponse.json({ message: "Media unavailable" }, { status: 404 });
      }
    }

    const storage = getStorageProvider();
    const { stream, contentLength } = await storage.getObjectStream(
      verified.payload.objectKey
    );

    const webStream = Readable.toWeb(stream) as ReadableStream;
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "private, no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
    };
    if (typeof contentLength === "number") {
      headers["Content-Length"] = String(contentLength);
    }

    return new NextResponse(webStream, { status: 200, headers });
  } catch (error: any) {
    if (error?.code === "ENOENT" || error?.name === "NoSuchKey") {
      return NextResponse.json({ message: "Encrypted blob missing" }, { status: 404 });
    }
    console.error("Media blob stream error:", error);
    return NextResponse.json({ message: "Failed to stream media" }, { status: 500 });
  }
}
