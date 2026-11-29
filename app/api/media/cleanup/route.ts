import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { cleanupExpiredAndOrphanedMedia } from "@/lib/mediaCleanup";
import { timingSafeEqualStrings } from "@/lib/security";

export async function POST(req: Request) {
  try {
    const expectedSecret =
      process.env.MEDIA_CLEANUP_SECRET || process.env.CRON_SECRET;
    if (!expectedSecret || expectedSecret.length < 16) {
      return NextResponse.json(
        { message: "Cleanup endpoint disabled: CRON_SECRET not configured" },
        { status: 503 }
      );
    }

    const authHeader = req.headers.get("authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token || !timingSafeEqualStrings(token, expectedSecret)) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();
    const result = await cleanupExpiredAndOrphanedMedia(200);
    return NextResponse.json({ ok: true, ...result }, { status: 200 });
  } catch (error) {
    console.error("Media cleanup error:", error);
    return NextResponse.json({ message: "Cleanup failed" }, { status: 500 });
  }
}
