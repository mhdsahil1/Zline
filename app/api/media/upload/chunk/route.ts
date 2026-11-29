import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { connectDB } from "@/lib/db";
import { MediaObject } from "@/lib/models/MediaObject";
import { isValidMediaId } from "@/lib/mediaAccess";
import { getMaxUploadBytes, getStorageProvider } from "@/lib/storage";
import { extractEntityId } from "@/lib/messageSync";

const MAX_THUMBNAIL_BYTES = 512 * 1024;
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const mediaId = searchParams.get("mediaId");
    if (!isValidMediaId(mediaId)) {
      return NextResponse.json({ message: "Invalid mediaId" }, { status: 400 });
    }

    await connectDB();
    const mediaObj = await MediaObject.findOne({ mediaId }).lean();
    if (!mediaObj) {
      return NextResponse.json({ message: "Upload session not found" }, { status: 404 });
    }

    if (extractEntityId(mediaObj.uploaderId) !== session.user.id) {
      return NextResponse.json({ message: "Access denied" }, { status: 403 });
    }

    return NextResponse.json(
      {
        mediaId: mediaObj.mediaId,
        status: mediaObj.status,
        uploadMode: mediaObj.uploadMode,
        totalParts: mediaObj.totalParts,
        uploadedPartNumbers: (mediaObj.uploadedParts || []).map((p) => p.partNumber),
        thumbnailUploaded: Boolean(mediaObj.thumbnailUploaded),
        uploadExpiresAt: mediaObj.uploadExpiresAt,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Media upload status error:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const mediaId = searchParams.get("mediaId");
    const kind = searchParams.get("kind") === "thumbnail" ? "thumbnail" : "media";
    const partParam = searchParams.get("partNumber");
    const partNumber = partParam ? parseInt(partParam, 10) : 1;

    if (!isValidMediaId(mediaId)) {
      return NextResponse.json({ message: "Invalid mediaId" }, { status: 400 });
    }

    if (!Number.isInteger(partNumber) || partNumber < 1) {
      return NextResponse.json({ message: "Invalid partNumber" }, { status: 400 });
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

    if (mediaObj.status === "completed" || mediaObj.status === "attached") {
      return NextResponse.json({ message: "Upload already finalized" }, { status: 409 });
    }

    if (new Date() > new Date(mediaObj.uploadExpiresAt)) {
      mediaObj.status = "expired";
      await mediaObj.save();
      return NextResponse.json({ message: "Upload session expired" }, { status: 410 });
    }

    const rawBuffer = Buffer.from(await req.arrayBuffer());
    if (rawBuffer.byteLength === 0) {
      return NextResponse.json({ message: "Empty upload payload" }, { status: 400 });
    }

    const storage = getStorageProvider();

    if (kind === "thumbnail") {
      if (!mediaObj.thumbnailObjectKey) {
        return NextResponse.json(
          { message: "Thumbnail upload not enabled for this mediaId" },
          { status: 400 }
        );
      }
      if (rawBuffer.byteLength > MAX_THUMBNAIL_BYTES) {
        return NextResponse.json({ message: "Encrypted thumbnail too large" }, { status: 413 });
      }
      const res = await storage.putObject(
        mediaObj.thumbnailObjectKey,
        rawBuffer,
        "application/octet-stream"
      );
      mediaObj.thumbnailUploaded = true;
      await mediaObj.save();
      return NextResponse.json(
        { ok: true, kind: "thumbnail", etag: res.etag, size: rawBuffer.byteLength },
        { status: 200 }
      );
    }

    const maxTotalBytes = getMaxUploadBytes() + 1024 * 1024;
    if (rawBuffer.byteLength > maxTotalBytes) {
      return NextResponse.json({ message: "Payload exceeds upload size limit" }, { status: 413 });
    }

    if (mediaObj.uploadMode === "single") {
      if (partNumber !== 1) {
        return NextResponse.json(
          { message: "Single-part upload only accepts partNumber=1" },
          { status: 400 }
        );
      }
      if (rawBuffer.byteLength > mediaObj.encryptedSize + 64) {
        return NextResponse.json(
          { message: "Encrypted payload exceeds declared encryptedSize" },
          { status: 413 }
        );
      }
      const res = await storage.putObject(
        mediaObj.objectKey,
        rawBuffer,
        "application/octet-stream"
      );
      const etag = res.etag || "ok";
      mediaObj.uploadedParts = [
        { partNumber: 1, etag, encryptedSize: rawBuffer.byteLength },
      ];
      mediaObj.status = "uploading";
      await mediaObj.save();

      return NextResponse.json(
        { ok: true, partNumber: 1, etag, size: rawBuffer.byteLength },
        { status: 200 }
      );
    }

    // Multipart chunk upload
    if (partNumber > mediaObj.totalParts) {
      return NextResponse.json(
        { message: `partNumber exceeds totalParts (${mediaObj.totalParts})` },
        { status: 400 }
      );
    }
    if (!mediaObj.s3UploadId) {
      return NextResponse.json(
        { message: "Missing multipart uploadId" },
        { status: 500 }
      );
    }
    if (rawBuffer.byteLength > mediaObj.chunkSize + 64) {
      return NextResponse.json(
        { message: "Chunk exceeds declared chunkSize" },
        { status: 413 }
      );
    }

    const partRes = await storage.uploadPart(
      mediaObj.objectKey,
      mediaObj.s3UploadId,
      partNumber,
      rawBuffer
    );

    const filtered = (mediaObj.uploadedParts || []).filter(
      (p) => p.partNumber !== partNumber
    );
    filtered.push({
      partNumber,
      etag: partRes.etag,
      encryptedSize: rawBuffer.byteLength,
    });
    filtered.sort((a, b) => a.partNumber - b.partNumber);

    mediaObj.uploadedParts = filtered;
    mediaObj.status = "uploading";
    await mediaObj.save();

    return NextResponse.json(
      { ok: true, partNumber, etag: partRes.etag, size: rawBuffer.byteLength },
      { status: 200 }
    );
  } catch (error) {
    console.error("Media chunk upload error:", error);
    return NextResponse.json(
      { message: "Failed to store encrypted media chunk" },
      { status: 500 }
    );
  }
}
