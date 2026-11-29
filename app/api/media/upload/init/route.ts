import crypto from "crypto";
import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { connectDB } from "@/lib/db";
import { MediaObject } from "@/lib/models/MediaObject";
import { Device } from "@/lib/models/Device";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { isValidDeviceId } from "@/lib/security";
import {
  generateMediaObjectKey,
  getMaxUploadBytes,
  getSignedUrlTtlSeconds,
  getStorageProvider,
  MEDIA_MULTIPART_CHUNK_BYTES,
} from "@/lib/storage";
import {
  getChatMediaUsageBytes,
  isAllowedMediaType,
  isValidAesGcmIv,
  MAX_CHAT_MEDIA_BYTES,
  validateMediaKeyEnvelopes,
  verifyChatMediaWriteAccess,
} from "@/lib/mediaAccess";
import { MEDIA_CRYPTO_VERSION } from "@/lib/mediaCrypto";

const IDEMPOTENCY_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;
const UPLOAD_SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour to complete upload
const MAX_THUMBNAIL_BYTES = 512 * 1024; // 512 KB encrypted thumbnail cap

export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit(
      "media-upload-init",
      session.user.id,
      30,
      60 * 1000
    );
    if (!rateLimit.allowed) {
      return NextResponse.json(
        { message: "Too many media upload requests. Please slow down." },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ message: "Invalid JSON payload" }, { status: 400 });
    }

    const {
      chatId,
      receiverId,
      mediaType = "file",
      originalSize,
      encryptedSize,
      uploadMode = "single",
      chunkSize = MEDIA_MULTIPART_CHUNK_BYTES,
      totalParts = 1,
      cryptoVersion,
      mediaIv,
      metadataIv,
      encryptedMetadata,
      keyEnvelopes,
      senderDeviceId,
      hasThumbnail = false,
      thumbnailIv,
      thumbnailEncryptedSize,
      idempotencyKey,
    } = body;

    if (!isAllowedMediaType(mediaType)) {
      return NextResponse.json({ message: "Invalid mediaType" }, { status: 400 });
    }

    if (cryptoVersion !== MEDIA_CRYPTO_VERSION) {
      return NextResponse.json(
        { message: "Client-side E2EE v3.0-media encryption is required" },
        { status: 400 }
      );
    }

    if (!isValidAesGcmIv(mediaIv) || !isValidAesGcmIv(metadataIv)) {
      return NextResponse.json({ message: "Invalid AES-GCM IV" }, { status: 400 });
    }

    if (
      typeof encryptedMetadata !== "string" ||
      encryptedMetadata.length < 8 ||
      encryptedMetadata.length > 32768
    ) {
      return NextResponse.json({ message: "Invalid encryptedMetadata" }, { status: 400 });
    }

    const envCheck = validateMediaKeyEnvelopes(keyEnvelopes);
    if (!envCheck.valid) {
      return NextResponse.json({ message: envCheck.error }, { status: 400 });
    }

    if (senderDeviceId !== undefined && !isValidDeviceId(senderDeviceId)) {
      return NextResponse.json({ message: "Invalid senderDeviceId" }, { status: 400 });
    }

    if (
      idempotencyKey !== undefined &&
      (typeof idempotencyKey !== "string" || !IDEMPOTENCY_REGEX.test(idempotencyKey))
    ) {
      return NextResponse.json({ message: "Invalid idempotencyKey" }, { status: 400 });
    }

    const maxBytes = getMaxUploadBytes();
    if (
      typeof originalSize !== "number" ||
      !Number.isInteger(originalSize) ||
      originalSize <= 0
    ) {
      return NextResponse.json({ message: "Invalid originalSize" }, { status: 400 });
    }
    if (originalSize > maxBytes) {
      return NextResponse.json(
        {
          message: `File too large. Maximum size is ${Math.round(
            maxBytes / (1024 * 1024)
          )}MB (your file: ${(originalSize / (1024 * 1024)).toFixed(1)}MB).`,
        },
        { status: 413 }
      );
    }

    if (uploadMode !== "single" && uploadMode !== "multipart") {
      return NextResponse.json({ message: "Invalid uploadMode" }, { status: 400 });
    }

    if (!Number.isInteger(totalParts) || totalParts < 1 || totalParts > 100) {
      return NextResponse.json({ message: "Invalid totalParts" }, { status: 400 });
    }

    if (!Number.isInteger(chunkSize) || chunkSize < 1024 || chunkSize > 16 * 1024 * 1024) {
      return NextResponse.json({ message: "Invalid chunkSize" }, { status: 400 });
    }

    if (
      typeof encryptedSize !== "number" ||
      !Number.isInteger(encryptedSize) ||
      encryptedSize < originalSize + 16 ||
      encryptedSize > originalSize + totalParts * 64 + 64
    ) {
      return NextResponse.json({ message: "Invalid encryptedSize" }, { status: 400 });
    }

    if (hasThumbnail) {
      if (!isValidAesGcmIv(thumbnailIv)) {
        return NextResponse.json({ message: "Invalid thumbnailIv" }, { status: 400 });
      }
      if (
        typeof thumbnailEncryptedSize !== "number" ||
        !Number.isInteger(thumbnailEncryptedSize) ||
        thumbnailEncryptedSize <= 16 ||
        thumbnailEncryptedSize > MAX_THUMBNAIL_BYTES
      ) {
        return NextResponse.json(
          { message: "Invalid thumbnailEncryptedSize" },
          { status: 400 }
        );
      }
    }

    await connectDB();

    if (senderDeviceId) {
      const revoked = await Device.exists({
        deviceId: senderDeviceId,
        userId: session.user.id,
        isRevoked: true,
      });
      if (revoked) {
        return NextResponse.json(
          { message: "Sender device has been revoked" },
          { status: 403 }
        );
      }
    }

    const access = await verifyChatMediaWriteAccess(session.user.id, {
      chatId,
      receiverId,
    });
    if (!access.ok) {
      return NextResponse.json({ message: access.error }, { status: access.status });
    }

    const chat = access.chat;
    const storage = getStorageProvider();
    const signedTtl = getSignedUrlTtlSeconds();

    // Idempotent resume check for interrupted uploads
    if (idempotencyKey) {
      const existing = await MediaObject.findOne({
        uploaderId: session.user.id,
        idempotencyKey,
      });
      if (existing) {
        if (existing.chatId.toString() !== chat._id.toString()) {
          return NextResponse.json(
            { message: "idempotencyKey belongs to a different chat" },
            { status: 409 }
          );
        }
        if (existing.status === "deleted" || existing.status === "expired") {
          return NextResponse.json(
            { message: "Upload session expired or cancelled" },
            { status: 410 }
          );
        }

        const uploadedSet = new Set(existing.uploadedParts.map((p) => p.partNumber));
        let presignedUrl: string | null = null;
        let presignedPartUrls: Record<number, string> | null = null;
        let thumbnailPresignedUrl: string | null = null;

        if (storage.supportsPresignedUrls && existing.status !== "completed" && existing.status !== "attached") {
          if (existing.uploadMode === "single") {
            presignedUrl = await storage.getSignedUploadUrl(
              existing.objectKey,
              signedTtl
            );
          } else if (existing.s3UploadId) {
            presignedPartUrls = {};
            for (let p = 1; p <= existing.totalParts; p++) {
              if (!uploadedSet.has(p)) {
                const url = await storage.getSignedUploadPartUrl(
                  existing.objectKey,
                  existing.s3UploadId,
                  p,
                  signedTtl
                );
                if (url) presignedPartUrls[p] = url;
              }
            }
          }
          if (existing.thumbnailObjectKey && !existing.thumbnailUploaded) {
            thumbnailPresignedUrl = await storage.getSignedUploadUrl(
              existing.thumbnailObjectKey,
              signedTtl
            );
          }
        }

        return NextResponse.json(
          {
            mediaId: existing.mediaId,
            chatId: chat._id.toString(),
            uploadMode: existing.uploadMode,
            alreadyCompleted:
              existing.status === "completed" || existing.status === "attached",
            uploadedPartNumbers: Array.from(uploadedSet),
            thumbnailUploaded: existing.thumbnailUploaded,
            presignedUrl,
            presignedPartUrls,
            thumbnailPresignedUrl,
            uploadExpiresAt: existing.uploadExpiresAt,
          },
          { status: 200 }
        );
      }
    }

    // Enforce 100MB per-chat active media quota
    const usedBytes = await getChatMediaUsageBytes(chat._id);
    if (usedBytes + originalSize > MAX_CHAT_MEDIA_BYTES) {
      const usedMB = (usedBytes / (1024 * 1024)).toFixed(1);
      return NextResponse.json(
        {
          message: `Chat media storage is full (${usedMB}MB / 100MB used). Media messages expire after 1 day to free space.`,
        },
        { status: 413 }
      );
    }

    const now = new Date();
    const chatIdStr = chat._id.toString();
    const mediaId = crypto.randomUUID();
    const objectKey = generateMediaObjectKey(chatIdStr, "media");
    const thumbnailObjectKey = hasThumbnail
      ? generateMediaObjectKey(chatIdStr, "thumb")
      : undefined;

    const chatTimerSeconds = chat.disappearingTimer || 7 * 24 * 60 * 60;
    const clampedRetention = Math.max(3600, Math.min(chatTimerSeconds, 7 * 24 * 60 * 60));
    const mediaRetention = Math.min(clampedRetention, 24 * 60 * 60);
    const expiresAt = new Date(now.getTime() + mediaRetention * 1000);
    const uploadExpiresAt = new Date(now.getTime() + UPLOAD_SESSION_TTL_MS);

    let s3UploadId: string | undefined;
    if (uploadMode === "multipart") {
      s3UploadId = await storage.createMultipartUpload(
        objectKey,
        "application/octet-stream"
      );
    }

    const mediaObj = await MediaObject.create({
      mediaId,
      objectKey,
      thumbnailObjectKey,
      thumbnailUploaded: false,
      uploaderId: session.user.id,
      chatId: chat._id,
      mediaType,
      status: "initiated",
      uploadMode,
      s3UploadId,
      chunkSize,
      totalParts,
      uploadedParts: [],
      originalSize,
      encryptedSize,
      cryptoVersion: MEDIA_CRYPTO_VERSION,
      mediaIv,
      thumbnailIv: hasThumbnail ? thumbnailIv : undefined,
      encryptedMetadata,
      metadataIv,
      keyEnvelopes: envCheck.normalized,
      senderDeviceId,
      idempotencyKey: idempotencyKey || undefined,
      uploadExpiresAt,
      expiresAt,
    });

    let presignedUrl: string | null = null;
    let presignedPartUrls: Record<number, string> | null = null;
    let thumbnailPresignedUrl: string | null = null;

    if (storage.supportsPresignedUrls) {
      if (uploadMode === "single") {
        presignedUrl = await storage.getSignedUploadUrl(objectKey, signedTtl);
      } else if (s3UploadId) {
        presignedPartUrls = {};
        for (let p = 1; p <= totalParts; p++) {
          const url = await storage.getSignedUploadPartUrl(
            objectKey,
            s3UploadId,
            p,
            signedTtl
          );
          if (url) presignedPartUrls[p] = url;
        }
      }
      if (thumbnailObjectKey) {
        thumbnailPresignedUrl = await storage.getSignedUploadUrl(
          thumbnailObjectKey,
          signedTtl
        );
      }
    }

    return NextResponse.json(
      {
        mediaId: mediaObj.mediaId,
        chatId: chatIdStr,
        uploadMode: mediaObj.uploadMode,
        alreadyCompleted: false,
        uploadedPartNumbers: [],
        thumbnailUploaded: false,
        presignedUrl,
        presignedPartUrls,
        thumbnailPresignedUrl,
        uploadExpiresAt: mediaObj.uploadExpiresAt,
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("Media upload init error:", error);
    return NextResponse.json(
      { message: "Failed to initialize media upload" },
      { status: 500 }
    );
  }
}
