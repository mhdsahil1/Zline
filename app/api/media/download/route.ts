import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { connectDB } from "@/lib/db";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { verifyMediaReadAccess } from "@/lib/mediaAccess";
import {
  createSignedBlobToken,
  getSignedUrlTtlSeconds,
  getStorageProvider,
} from "@/lib/storage";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit(
      "media-download",
      session.user.id,
      120,
      60 * 1000
    );
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { message: "Too many media download requests" },
        { status: 429 }
      );
    }

    const { searchParams } = new URL(req.url);
    const messageId = searchParams.get("messageId");
    const mediaId = searchParams.get("mediaId");
    const kind = searchParams.get("kind") === "thumbnail" ? "thumbnail" : "media";
    const forceProxy = searchParams.get("proxy") === "1";

    await connectDB();

    const access = await verifyMediaReadAccess(session.user.id, {
      messageId,
      mediaId,
    });
    if (!access.ok) {
      return NextResponse.json({ message: access.error }, { status: access.status });
    }

    const { mediaObj } = access;
    const storage = getStorageProvider();
    const ttlSeconds = getSignedUrlTtlSeconds();
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

    const resolveUrlForKey = async (objectKey: string): Promise<string> => {
      if (
        !forceProxy &&
        storage.providerName === "s3" &&
        process.env.STORAGE_DIRECT_DOWNLOAD !== "false"
      ) {
        const s3Signed = await storage.getSignedDownloadUrl(objectKey, ttlSeconds);
        if (s3Signed) return s3Signed;
      }
      const token = createSignedBlobToken(
        {
          mediaId: mediaObj.mediaId,
          objectKey,
          userId: session.user!.id,
        },
        ttlSeconds
      );
      return `/api/media/blob?token=${encodeURIComponent(token)}`;
    };

    const targetKey =
      kind === "thumbnail" ? mediaObj.thumbnailObjectKey : mediaObj.objectKey;
    if (!targetKey || (kind === "thumbnail" && !mediaObj.thumbnailUploaded)) {
      return NextResponse.json(
        { message: "Requested media asset not available" },
        { status: 404 }
      );
    }

    const downloadUrl = await resolveUrlForKey(targetKey);
    const thumbnailDownloadUrl =
      kind === "media" && mediaObj.thumbnailObjectKey && mediaObj.thumbnailUploaded
        ? await resolveUrlForKey(mediaObj.thumbnailObjectKey)
        : null;

    return NextResponse.json(
      {
        mediaId: mediaObj.mediaId,
        downloadUrl,
        thumbnailDownloadUrl,
        expiresAt,
        mediaMeta: {
          mediaId: mediaObj.mediaId,
          mediaType: mediaObj.mediaType,
          mediaIv: mediaObj.mediaIv,
          thumbnailIv: mediaObj.thumbnailIv,
          mediaChunkSize: mediaObj.chunkSize,
          mediaChunkCount: mediaObj.totalParts,
          mediaEncryptedMetadata: mediaObj.encryptedMetadata,
          mediaMetadataIv: mediaObj.metadataIv,
          mediaKeyEnvelopes: mediaObj.keyEnvelopes,
          mediaCryptoVersion: mediaObj.cryptoVersion,
          mediaSize: mediaObj.originalSize,
          encryptedSize: mediaObj.encryptedSize,
        },
      },
      {
        status: 200,
        headers: {
          "Cache-Control": "private, no-store, max-age=0",
        },
      }
    );
  } catch (error) {
    console.error("Media download URL error:", error);
    return NextResponse.json(
      { message: "Failed to authorize media download" },
      { status: 500 }
    );
  }
}
