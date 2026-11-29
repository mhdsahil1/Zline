import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { connectDB } from "@/lib/db";
import { MediaObject } from "@/lib/models/MediaObject";
import { isValidMediaId } from "@/lib/mediaAccess";
import { getMaxUploadBytes, getStorageProvider } from "@/lib/storage";
import { extractEntityId } from "@/lib/messageSync";

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ message: "Invalid JSON payload" }, { status: 400 });
    }

    const { mediaId, parts, thumbnailUploaded } = body;
    if (!isValidMediaId(mediaId)) {
      return NextResponse.json({ message: "Invalid mediaId" }, { status: 400 });
    }

    await connectDB();
    const mediaObj = await MediaObject.findOne({ mediaId });
    if (!mediaObj) {
      return NextResponse.json({ message: "Upload session not found" }, { status: 404 });
    }

    if (extractEntityId(mediaObj.uploaderId) !== session.user.id) {
      return NextResponse.json({ message: "Access denied" }, { status: 403 });
    }

    if (mediaObj.status === "deleted" || mediaObj.status === "expired") {
      return NextResponse.json({ message: "Upload session expired or deleted" }, { status: 410 });
    }

    // Idempotent completion
    if (mediaObj.status === "completed" || mediaObj.status === "attached") {
      return NextResponse.json(
        {
          ok: true,
          mediaId: mediaObj.mediaId,
          status: mediaObj.status,
          encryptedSize: mediaObj.encryptedSize,
          thumbnailUploaded: mediaObj.thumbnailUploaded,
        },
        { status: 200 }
      );
    }

    if (new Date() > new Date(mediaObj.uploadExpiresAt)) {
      mediaObj.status = "expired";
      await mediaObj.save();
      return NextResponse.json({ message: "Upload session expired" }, { status: 410 });
    }

    const storage = getStorageProvider();

    if (mediaObj.uploadMode === "multipart") {
      if (!mediaObj.s3UploadId) {
        return NextResponse.json({ message: "Missing multipart uploadId" }, { status: 500 });
      }

      // Merge tracked server-side uploaded parts with client-supplied S3 presigned part ETags
      const partMap = new Map<number, string>();
      for (const p of mediaObj.uploadedParts || []) {
        partMap.set(p.partNumber, p.etag);
      }
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (
            p &&
            Number.isInteger(p.partNumber) &&
            p.partNumber >= 1 &&
            p.partNumber <= mediaObj.totalParts &&
            typeof p.etag === "string" &&
            p.etag.trim().length > 0 &&
            !partMap.has(p.partNumber)
          ) {
            partMap.set(p.partNumber, p.etag.replace(/"/g, "").trim());
          }
        }
      }

      if (partMap.size !== mediaObj.totalParts) {
        const missing: number[] = [];
        for (let i = 1; i <= mediaObj.totalParts; i++) {
          if (!partMap.has(i)) missing.push(i);
        }
        return NextResponse.json(
          {
            message: `Incomplete multipart upload. Missing parts: ${missing.join(", ")}`,
            missingParts: missing,
          },
          { status: 400 }
        );
      }

      const finalParts = Array.from(partMap.entries())
        .map(([partNumber, etag]) => ({ partNumber, etag }))
        .sort((a, b) => a.partNumber - b.partNumber);

      await storage.completeMultipartUpload(
        mediaObj.objectKey,
        mediaObj.s3UploadId,
        finalParts
      );
    }

    // Verify encrypted object is actually present in object storage and bounded
    const head = await storage.headObject(mediaObj.objectKey);
    if (!head.exists) {
      return NextResponse.json(
        { message: "Uploaded encrypted object not found in storage" },
        { status: 400 }
      );
    }

    const maxAllowedBytes = getMaxUploadBytes() + mediaObj.totalParts * 64 + 64;
    if (
      typeof head.contentLength === "number" &&
      (head.contentLength < 17 || head.contentLength > maxAllowedBytes)
    ) {
      await storage.deleteObject(mediaObj.objectKey).catch(() => {});
      mediaObj.status = "deleted";
      mediaObj.deletedAt = new Date();
      await mediaObj.save();
      return NextResponse.json(
        { message: "Stored object violates upload size boundaries" },
        { status: 413 }
      );
    }

    if (thumbnailUploaded && mediaObj.thumbnailObjectKey && !mediaObj.thumbnailUploaded) {
      const thumbHead = await storage.headObject(mediaObj.thumbnailObjectKey);
      if (thumbHead.exists) {
        mediaObj.thumbnailUploaded = true;
      }
    }

    if (typeof head.contentLength === "number") {
      mediaObj.encryptedSize = head.contentLength;
    }
    mediaObj.status = "completed";
    await mediaObj.save();

    return NextResponse.json(
      {
        ok: true,
        mediaId: mediaObj.mediaId,
        status: mediaObj.status,
        encryptedSize: mediaObj.encryptedSize,
        thumbnailUploaded: mediaObj.thumbnailUploaded,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Media upload complete error:", error);
    return NextResponse.json(
      { message: "Failed to finalize media upload" },
      { status: 500 }
    );
  }
}
