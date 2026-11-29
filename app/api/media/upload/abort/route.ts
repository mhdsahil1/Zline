import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { connectDB } from "@/lib/db";
import { MediaObject } from "@/lib/models/MediaObject";
import { isValidMediaId } from "@/lib/mediaAccess";
import { cleanupMediaObjectById } from "@/lib/mediaCleanup";
import { extractEntityId } from "@/lib/messageSync";

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const mediaId = body?.mediaId;
    if (!isValidMediaId(mediaId)) {
      return NextResponse.json({ message: "Invalid mediaId" }, { status: 400 });
    }

    await connectDB();
    const mediaObj = await MediaObject.findOne({ mediaId }).lean();
    if (!mediaObj) {
      return NextResponse.json({ message: "Upload not found" }, { status: 404 });
    }

    if (extractEntityId(mediaObj.uploaderId) !== session.user.id) {
      return NextResponse.json({ message: "Access denied" }, { status: 403 });
    }

    if (mediaObj.status === "attached") {
      return NextResponse.json(
        { message: "Cannot abort media already attached to a message" },
        { status: 409 }
      );
    }

    await cleanupMediaObjectById(mediaId);
    return NextResponse.json({ ok: true, mediaId, status: "deleted" }, { status: 200 });
  } catch (error) {
    console.error("Media upload abort error:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
