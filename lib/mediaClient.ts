"use client";

import type { LocalDeviceIdentity, RecipientDeviceTarget } from "@/lib/crypto";
import {
  decryptDownloadedMedia,
  decryptMediaMetadataOnly,
  decryptSingleMediaBuffer,
  encryptMediaForUpload,
  generateClientImageThumbnail,
  generateClientVideoThumbnail,
  MEDIA_CHUNK_SIZE_BYTES,
  unwrapMediaAesKey,
  type MediaMetadataPayload,
} from "@/lib/mediaCrypto";
import { generateClientMessageId } from "@/lib/offlineQueue";

export interface EncryptedUploadParams {
  file: Blob;
  fileName: string;
  mimeType: string;
  mediaType: "image" | "file" | "voice";
  chatId?: string | null;
  receiverId?: string | null;
  targetDevices: RecipientDeviceTarget[];
  senderDevice: RecipientDeviceTarget;
  voiceDuration?: number;
  idempotencyKey?: string;
  onProgress?: (percent: number) => void;
}

export interface EncryptedUploadResult {
  mediaId: string;
  chatId: string;
  originalSize: number;
  mediaType: "image" | "file" | "voice";
}

function uploadBytesWithXhr(
  url: string,
  method: "PUT",
  data: Uint8Array,
  headers: Record<string, string>,
  onProgress?: (loaded: number, total: number) => void,
  withCredentials = false
): Promise<{ status: number; etag?: string; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    xhr.withCredentials = withCredentials;
    for (const [k, v] of Object.entries(headers)) {
      xhr.setRequestHeader(k, v);
    }

    if (onProgress) {
      xhr.upload.addEventListener("progress", (ev) => {
        if (ev.lengthComputable) {
          onProgress(ev.loaded, ev.total);
        }
      });
    }

    xhr.addEventListener("load", () => {
      const etag = xhr.getResponseHeader("ETag")?.replace(/"/g, "") || undefined;
      resolve({ status: xhr.status, etag, bodyText: xhr.responseText });
    });

    xhr.addEventListener("error", () => {
      reject(new Error("Network upload error"));
    });

    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    xhr.send(new Blob([copy], { type: "application/octet-stream" }));
  });
}

async function uploadChunkWithRetry(
  mediaId: string,
  partNumber: number,
  chunkBytes: Uint8Array,
  presignedUrl: string | null | undefined,
  onProgress?: (loaded: number, total: number) => void,
  maxAttempts = 3
): Promise<{ partNumber: number; etag?: string }> {
  let useServerProxy = !presignedUrl;
  let lastError: Error | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      if (!useServerProxy && presignedUrl) {
        const res = await uploadBytesWithXhr(
          presignedUrl,
          "PUT",
          chunkBytes,
          { "Content-Type": "application/octet-stream" },
          onProgress,
          false
        );
        if (res.status >= 200 && res.status < 300) {
          return { partNumber, etag: res.etag };
        }
        // CORS or S3 direct PUT failure: switch cleanly to authenticated server streaming endpoint
        useServerProxy = true;
      }

      const serverUrl = `/api/media/upload/chunk?mediaId=${encodeURIComponent(
        mediaId
      )}&partNumber=${partNumber}`;
      const serverRes = await uploadBytesWithXhr(
        serverUrl,
        "PUT",
        chunkBytes,
        { "Content-Type": "application/octet-stream" },
        onProgress,
        true
      );
      if (serverRes.status >= 200 && serverRes.status < 300) {
        const parsed = JSON.parse(serverRes.bodyText || "{}");
        return { partNumber, etag: parsed.etag };
      }

      let message = `Upload failed with status ${serverRes.status}`;
      try {
        message = JSON.parse(serverRes.bodyText)?.message || message;
      } catch {
        // ignore
      }
      if (serverRes.status >= 400 && serverRes.status < 500 && serverRes.status !== 408 && serverRes.status !== 429) {
        throw new Error(message);
      }
      lastError = new Error(message);
    } catch (err: any) {
      if (!useServerProxy && presignedUrl) {
        // First failure on direct S3 presigned URL (commonly CORS): retry immediately via server stream
        useServerProxy = true;
        continue;
      }
      lastError = err instanceof Error ? err : new Error("Upload chunk error");
    }

    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, Math.min(4000, 600 * Math.pow(2, attempt - 1))));
    }
  }

  throw lastError || new Error(`Failed to upload chunk ${partNumber}`);
}

export async function encryptAndUploadMedia(
  params: EncryptedUploadParams
): Promise<EncryptedUploadResult> {
  const {
    file,
    fileName,
    mimeType,
    mediaType,
    chatId,
    receiverId,
    targetDevices,
    senderDevice,
    voiceDuration,
    onProgress,
  } = params;

  const idempotencyKey = params.idempotencyKey || generateClientMessageId();
  const plainBytes = new Uint8Array(await file.arrayBuffer());

  // Generate encrypted client-side thumbnail for images/videos (never sent in plaintext)
  let rawThumbnail: Uint8Array | null = null;
  if (mimeType.startsWith("image/")) {
    rawThumbnail = await generateClientImageThumbnail(file);
  } else if (mimeType.startsWith("video/")) {
    rawThumbnail = await generateClientVideoThumbnail(file);
  }

  const encryptedPkg = await encryptMediaForUpload(
    plainBytes,
    {
      fileName,
      mimeType: mimeType || "application/octet-stream",
      originalSize: plainBytes.byteLength,
      voiceDuration,
    },
    targetDevices,
    senderDevice,
    {
      chunkSize: MEDIA_CHUNK_SIZE_BYTES,
      thumbnailBytes: rawThumbnail,
    }
  );

  // 1. Initialize encrypted upload session (or resume existing session via idempotencyKey)
  const initRes = await fetch("/api/media/upload/init", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chatId: chatId || undefined,
      receiverId: !chatId ? receiverId || undefined : undefined,
      mediaType,
      originalSize: encryptedPkg.originalSize,
      encryptedSize: encryptedPkg.encryptedSize,
      uploadMode: encryptedPkg.uploadMode,
      chunkSize: encryptedPkg.chunkSize,
      totalParts: encryptedPkg.chunkCount,
      cryptoVersion: encryptedPkg.cryptoVersion,
      mediaIv: encryptedPkg.mediaIv,
      metadataIv: encryptedPkg.metadataIv,
      encryptedMetadata: encryptedPkg.encryptedMetadata,
      keyEnvelopes: encryptedPkg.keyEnvelopes,
      senderDeviceId: senderDevice.deviceId,
      hasThumbnail: Boolean(encryptedPkg.encryptedThumbnail),
      thumbnailIv: encryptedPkg.thumbnailIv,
      thumbnailEncryptedSize: encryptedPkg.encryptedThumbnail?.byteLength,
      idempotencyKey,
    }),
  });

  if (!initRes.ok) {
    const err = await initRes.json().catch(() => ({}));
    throw new Error(err.message || "Failed to initialize encrypted upload");
  }

  const initData = await initRes.json();
  const mediaId: string = initData.mediaId;
  const resolvedChatId: string = initData.chatId || chatId || "";

  if (initData.alreadyCompleted) {
    onProgress?.(100);
    return {
      mediaId,
      chatId: resolvedChatId,
      originalSize: encryptedPkg.originalSize,
      mediaType,
    };
  }

  // 2. Upload encrypted thumbnail if present and not yet uploaded
  let thumbnailUploaded = Boolean(initData.thumbnailUploaded);
  if (encryptedPkg.encryptedThumbnail && !thumbnailUploaded) {
    try {
      let thumbDone = false;
      if (initData.thumbnailPresignedUrl) {
        const directRes = await uploadBytesWithXhr(
          initData.thumbnailPresignedUrl,
          "PUT",
          encryptedPkg.encryptedThumbnail,
          { "Content-Type": "application/octet-stream" },
          undefined,
          false
        ).catch(() => ({ status: 0 }));
        thumbDone = directRes.status >= 200 && directRes.status < 300;
      }
      if (!thumbDone) {
        const proxyRes = await uploadBytesWithXhr(
          `/api/media/upload/chunk?mediaId=${encodeURIComponent(mediaId)}&kind=thumbnail`,
          "PUT",
          encryptedPkg.encryptedThumbnail,
          { "Content-Type": "application/octet-stream" },
          undefined,
          true
        );
        thumbDone = proxyRes.status >= 200 && proxyRes.status < 300;
      }
      thumbnailUploaded = thumbDone;
    } catch {
      // Non-fatal: full encrypted media upload continues
    }
  }

  // 3. Upload encrypted chunks (skipping already-uploaded parts when resuming)
  const uploadedPartSet = new Set<number>(initData.uploadedPartNumbers || []);
  const completedParts: Array<{ partNumber: number; etag?: string }> = [];
  const totalBytes = encryptedPkg.encryptedSize;
  let bytesCompletedBeforeCurrent = 0;

  for (let idx = 0; idx < encryptedPkg.encryptedChunks.length; idx++) {
    const partNumber = idx + 1;
    const chunk = encryptedPkg.encryptedChunks[idx];

    if (uploadedPartSet.has(partNumber)) {
      bytesCompletedBeforeCurrent += chunk.byteLength;
      onProgress?.(Math.min(98, Math.round((bytesCompletedBeforeCurrent / totalBytes) * 100)));
      continue;
    }

    const partUrl =
      encryptedPkg.uploadMode === "single"
        ? initData.presignedUrl
        : initData.presignedPartUrls?.[partNumber];

    const partResult = await uploadChunkWithRetry(
      mediaId,
      partNumber,
      chunk,
      partUrl,
      (loaded) => {
        const overall = bytesCompletedBeforeCurrent + Math.min(loaded, chunk.byteLength);
        onProgress?.(Math.min(98, Math.round((overall / totalBytes) * 100)));
      }
    );

    bytesCompletedBeforeCurrent += chunk.byteLength;
    completedParts.push(partResult);
  }

  // 4. Finalize upload
  const completeRes = await fetch("/api/media/upload/complete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mediaId,
      parts: completedParts.filter((p) => p.etag),
      thumbnailUploaded,
    }),
  });

  if (!completeRes.ok) {
    const err = await completeRes.json().catch(() => ({}));
    throw new Error(err.message || "Failed to finalize encrypted upload");
  }

  onProgress?.(100);
  return {
    mediaId,
    chatId: resolvedChatId,
    originalSize: encryptedPkg.originalSize,
    mediaType,
  };
}

export async function decryptMessageMediaMetadata(
  message: any,
  localDevice: LocalDeviceIdentity | null,
  currentUserId?: string
): Promise<MediaMetadataPayload | null> {
  if (
    !localDevice ||
    !message?.mediaEncrypted ||
    !message?.mediaEncryptedMetadata ||
    !message?.mediaMetadataIv
  ) {
    return null;
  }

  const senderId =
    typeof message.sender === "object" && message.sender !== null
      ? String(message.sender._id || message.sender.id || "")
      : String(message.sender || "");

  return await decryptMediaMetadataOnly(
    message.mediaEncryptedMetadata,
    message.mediaMetadataIv,
    message.mediaKeyEnvelopes,
    localDevice.deviceId,
    localDevice.privateKeyJwk,
    { isSender: senderId === currentUserId }
  );
}

async function fetchEncryptedBytesWithFallback(
  url: string,
  fallbackProxyEndpoint: string
): Promise<Uint8Array> {
  try {
    const isRelative = url.startsWith("/");
    const res = await fetch(url, isRelative ? { credentials: "include" } : undefined);
    if (res.ok) {
      return new Uint8Array(await res.arrayBuffer());
    }
    if (isRelative) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.message || `Download failed (${res.status})`);
    }
  } catch (err) {
    if (url.startsWith("/")) throw err;
  }

  // Fallback to authenticated server proxy stream (e.g., S3 CORS issue)
  const proxyRes = await fetch(fallbackProxyEndpoint, { credentials: "include" });
  if (!proxyRes.ok) {
    const errBody = await proxyRes.json().catch(() => ({}));
    throw new Error(errBody.message || `Download proxy failed (${proxyRes.status})`);
  }
  const proxyData = await proxyRes.json();
  const blobRes = await fetch(proxyData.downloadUrl, { credentials: "include" });
  if (!blobRes.ok) {
    throw new Error(`Blob fetch failed (${blobRes.status})`);
  }
  return new Uint8Array(await blobRes.arrayBuffer());
}

export async function downloadAndDecryptMessageMedia(
  message: any,
  localDevice: LocalDeviceIdentity,
  currentUserId?: string,
  kind: "media" | "thumbnail" = "media"
): Promise<{
  blobUrl: string;
  mimeType: string;
  fileName: string;
  originalSize: number;
}> {
  const query = message._id
    ? `messageId=${encodeURIComponent(message._id)}&kind=${kind}`
    : `mediaId=${encodeURIComponent(message.mediaId)}&kind=${kind}`;

  const authRes = await fetch(`/api/media/download?${query}`, {
    credentials: "include",
  });
  if (!authRes.ok) {
    const err = await authRes.json().catch(() => ({}));
    throw new Error(err.message || "Failed to authorize media download");
  }

  const authData = await authRes.json();
  const meta = authData.mediaMeta || {};
  const encBytes = await fetchEncryptedBytesWithFallback(
    authData.downloadUrl,
    `/api/media/download?${query}&proxy=1`
  );

  const senderId =
    typeof message.sender === "object" && message.sender !== null
      ? String(message.sender._id || message.sender.id || "")
      : String(message.sender || "");

  if (kind === "thumbnail") {
    const aesKey = await unwrapMediaAesKey(
      meta.mediaKeyEnvelopes || message.mediaKeyEnvelopes,
      localDevice.deviceId,
      localDevice.privateKeyJwk,
      { isSender: senderId === currentUserId }
    );
    const thumbPlain = await decryptSingleMediaBuffer(
      aesKey,
      encBytes,
      meta.thumbnailIv || message.mediaThumbnailIv
    );
    const copy = new Uint8Array(thumbPlain.byteLength);
    copy.set(thumbPlain);
    const blob = new Blob([copy], { type: "image/jpeg" });
    return {
      blobUrl: URL.createObjectURL(blob),
      mimeType: "image/jpeg",
      fileName: "thumbnail.jpg",
      originalSize: thumbPlain.byteLength,
    };
  }

  const decrypted = await decryptDownloadedMedia(encBytes, {
    mediaIv: meta.mediaIv || message.mediaIv,
    chunkCount: meta.mediaChunkCount || message.mediaChunkCount || 1,
    chunkSize: meta.mediaChunkSize || message.mediaChunkSize || MEDIA_CHUNK_SIZE_BYTES,
    keyEnvelopes: meta.mediaKeyEnvelopes || message.mediaKeyEnvelopes,
    currentDeviceId: localDevice.deviceId,
    myPrivateKeyJwk: localDevice.privateKeyJwk,
    encryptedMetadata: meta.mediaEncryptedMetadata || message.mediaEncryptedMetadata,
    metadataIv: meta.mediaMetadataIv || message.mediaMetadataIv,
    legacyFallback: { isSender: senderId === currentUserId },
  });

  const mimeType = decrypted.metadata?.mimeType || message.mediaMimeType || "application/octet-stream";
  const fileName = decrypted.metadata?.fileName || message.fileName || "attachment";
  const copy = new Uint8Array(decrypted.plaintext.byteLength);
  copy.set(decrypted.plaintext);
  const blob = new Blob([copy], { type: mimeType });

  return {
    blobUrl: URL.createObjectURL(blob),
    mimeType,
    fileName,
    originalSize: decrypted.metadata?.originalSize || decrypted.plaintext.byteLength,
  };
}
