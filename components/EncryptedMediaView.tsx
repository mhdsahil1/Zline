"use client";

import React, { useEffect, useState, useRef } from "react";
import { Download, Loader2, Lock, Play } from "lucide-react";
import VoicePlayer from "@/components/VoicePlayer";
import type { LocalDeviceIdentity } from "@/lib/crypto";
import {
  downloadAndDecryptMessageMedia,
  decryptMessageMediaMetadata,
} from "@/lib/mediaClient";

interface EncryptedMediaViewProps {
  message: any;
  isExpired: boolean;
  isMe: boolean;
  localDevice: LocalDeviceIdentity | null;
  currentUserId?: string;
  getFileIcon: (fileName: string) => React.ReactNode;
}

export default function EncryptedMediaView({
  message,
  isExpired,
  isMe,
  localDevice,
  currentUserId,
  getFileIcon,
}: EncryptedMediaViewProps) {
  const [mediaBlobUrl, setMediaBlobUrl] = useState<string | null>(null);
  const [thumbBlobUrl, setThumbBlobUrl] = useState<string | null>(null);
  const [resolvedName, setResolvedName] = useState<string>(
    message.fileName || (message.type === "image" ? "Image" : "Attachment")
  );
  const [resolvedMime, setResolvedMime] = useState<string>(message.mediaMimeType || "");
  const [resolvedSize, setResolvedSize] = useState<number>(
    message.mediaSize || message.fileSize || 0
  );
  const [loading, setLoading] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const mediaUrlRef = useRef<string | null>(null);
  const thumbUrlRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (mediaUrlRef.current) URL.revokeObjectURL(mediaUrlRef.current);
      if (thumbUrlRef.current) URL.revokeObjectURL(thumbUrlRef.current);
    };
  }, []);

  const isLegacy = !message.mediaEncrypted && Boolean(message.fileUrl);

  // Decrypt metadata immediately & auto-decrypt inline images/voice/thumbnails
  useEffect(() => {
    if (isExpired || isLegacy || !message.mediaEncrypted || !message.mediaId || !localDevice) {
      return;
    }

    let cancelled = false;

    const loadEncryptedPreview = async () => {
      try {
        const meta = await decryptMessageMediaMetadata(message, localDevice, currentUserId);
        if (cancelled) return;
        if (meta) {
          setResolvedName(meta.fileName || "Attachment");
          setResolvedMime(meta.mimeType || "");
          setResolvedSize(meta.originalSize || message.mediaSize || 0);
        }

        const mime = meta?.mimeType || message.mediaMimeType || "";

        // Load encrypted thumbnail first if available (for images/videos)
        if (message.mediaThumbnailObjectKey && !thumbUrlRef.current) {
          try {
            const thumb = await downloadAndDecryptMessageMedia(
              message,
              localDevice,
              currentUserId,
              "thumbnail"
            );
            if (cancelled) {
              URL.revokeObjectURL(thumb.blobUrl);
            } else {
              thumbUrlRef.current = thumb.blobUrl;
              setThumbBlobUrl(thumb.blobUrl);
            }
          } catch {
            // Fall through to full media if needed
          }
        }

        // Auto-load full decrypted blob for images and voice messages
        const shouldAutoLoad =
          message.type === "image" ||
          message.type === "voice" ||
          mime.startsWith("image/") ||
          mime.startsWith("audio/");

        if (shouldAutoLoad && !mediaUrlRef.current) {
          setLoading(true);
          const result = await downloadAndDecryptMessageMedia(
            message,
            localDevice,
            currentUserId,
            "media"
          );
          if (cancelled) {
            URL.revokeObjectURL(result.blobUrl);
            return;
          }
          mediaUrlRef.current = result.blobUrl;
          setMediaBlobUrl(result.blobUrl);
          setResolvedName(result.fileName);
          setResolvedMime(result.mimeType);
          setResolvedSize(result.originalSize);
        }
      } catch (err: any) {
        if (!cancelled) {
          if (err?.code === "NO_ENVELOPE_FOR_DEVICE") {
            setErrorText("Encrypted for other devices");
          } else {
            setErrorText("Unable to decrypt media");
          }
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    loadEncryptedPreview();
    return () => {
      cancelled = true;
    };
  }, [
    message,
    isExpired,
    isLegacy,
    localDevice,
    currentUserId,
  ]);

  const handleLoadAndDownload = async (triggerDownload = true) => {
    if (!localDevice || isExpired) return;
    if (mediaBlobUrl) {
      if (triggerDownload) {
        const a = document.createElement("a");
        a.href = mediaBlobUrl;
        a.download = resolvedName || "attachment";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
      return;
    }

    setLoading(true);
    setErrorText(null);
    try {
      const result = await downloadAndDecryptMessageMedia(
        message,
        localDevice,
        currentUserId,
        "media"
      );
      mediaUrlRef.current = result.blobUrl;
      setMediaBlobUrl(result.blobUrl);
      setResolvedName(result.fileName);
      setResolvedMime(result.mimeType);
      setResolvedSize(result.originalSize);

      if (triggerDownload) {
        const a = document.createElement("a");
        a.href = result.blobUrl;
        a.download = result.fileName || "attachment";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
    } catch (err: any) {
      setErrorText(err?.message || "Decryption failed");
    } finally {
      setLoading(false);
    }
  };

  if (message.type !== "text" && isExpired) {
    return (
      <div className="px-4 py-3 opacity-50 italic text-xs">
        {message.type === "image" ? "📷" : message.type === "voice" ? "🎤" : "📎"} This media has expired
      </div>
    );
  }

  // ─── Legacy Base64 / Unencrypted Compatibility ────────────────────────────
  if (isLegacy) {
    if (message.type === "image") {
      return (
        <div className="relative">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={message.fileUrl}
            alt={message.fileName || "Image"}
            className="max-w-[260px] max-h-[260px] object-cover w-full"
          />
          <a
            href={message.fileUrl}
            download={message.fileName || "image"}
            className="absolute top-2 right-2 bg-black/50 rounded-full p-1 hover:bg-black/70 transition-colors"
            title="Download"
          >
            <Download className="w-3.5 h-3.5 text-white" />
          </a>
        </div>
      );
    }

    if (message.type === "file") {
      return (
        <div className="px-4 py-3 flex items-center gap-3">
          <div
            className={`w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 ${
              isMe ? "bg-blue-500" : "bg-gray-100 dark:bg-zinc-700"
            }`}
          >
            {getFileIcon(message.fileName || "File")}
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-xs font-medium truncate">{message.fileName || "File"}</p>
            {message.fileSize && (
              <p
                className={`text-[10px] ${
                  isMe ? "text-blue-200" : "text-gray-400 dark:text-zinc-400"
                }`}
              >
                {(message.fileSize / (1024 * 1024)).toFixed(2)} MB
              </p>
            )}
          </div>
          <a
            href={message.fileUrl}
            download={message.fileName || "file"}
            className={`flex-shrink-0 p-1.5 rounded-full ${
              isMe
                ? "bg-blue-500 hover:bg-blue-400"
                : "bg-gray-100 hover:bg-gray-200 dark:bg-zinc-700 dark:hover:bg-zinc-600"
            } transition-colors`}
            title="Download"
          >
            <Download
              className={`w-3.5 h-3.5 ${
                isMe ? "text-white" : "text-gray-600 dark:text-zinc-300"
              }`}
            />
          </a>
        </div>
      );
    }

    if (message.type === "voice") {
      return (
        <VoicePlayer
          src={message.fileUrl}
          duration={message.voiceDuration}
          isMe={isMe}
        />
      );
    }
  }

  // ─── Phase 3 E2EE Object Storage Media ────────────────────────────────────
  if (!message.mediaEncrypted || !message.mediaId) {
    return null;
  }

  if (errorText) {
    return (
      <div className="px-4 py-3 flex items-center gap-2 text-xs opacity-80">
        <Lock className="w-3.5 h-3.5 flex-shrink-0" />
        <span>🔒 {errorText}</span>
      </div>
    );
  }

  if (message.type === "image") {
    const activeImgSrc = mediaBlobUrl || thumbBlobUrl;
    return (
      <div className="relative min-w-[160px] min-h-[120px] flex items-center justify-center bg-black/5 dark:bg-zinc-800/40">
        {activeImgSrc ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={activeImgSrc}
              alt={resolvedName}
              className={`max-w-[260px] max-h-[260px] object-cover w-full ${
                !mediaBlobUrl && loading ? "blur-[2px] opacity-80" : ""
              }`}
            />
            <button
              type="button"
              onClick={() => handleLoadAndDownload(true)}
              className="absolute top-2 right-2 bg-black/50 rounded-full p-1 hover:bg-black/70 transition-colors cursor-pointer"
              title="Download"
            >
              {loading ? (
                <Loader2 className="w-3.5 h-3.5 text-white animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5 text-white" />
              )}
            </button>
          </>
        ) : (
          <div className="px-6 py-8 flex flex-col items-center gap-1.5 text-xs opacity-70">
            <Loader2 className="w-5 h-5 animate-spin" />
            <span>Decrypting image...</span>
          </div>
        )}
      </div>
    );
  }

  if (message.type === "voice") {
    if (!mediaBlobUrl) {
      return (
        <div className="px-4 py-3 flex items-center gap-2 text-xs opacity-75">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Decrypting voice message...</span>
        </div>
      );
    }
    return (
      <VoicePlayer
        src={mediaBlobUrl}
        duration={message.voiceDuration}
        isMe={isMe}
      />
    );
  }

  // Video inline preview support inside "file" messages
  if (resolvedMime.startsWith("video/")) {
    return (
      <div className="max-w-[260px]">
        {mediaBlobUrl ? (
          <video
            src={mediaBlobUrl}
            poster={thumbBlobUrl || undefined}
            controls
            playsInline
            className="w-full max-h-[240px] bg-black"
          />
        ) : (
          <div className="relative flex items-center justify-center bg-black/20 min-h-[130px] min-w-[210px]">
            {thumbBlobUrl && (
              /* eslint-disable-next-line @next/next/no-img-element */
              <img
                src={thumbBlobUrl}
                alt={resolvedName}
                className="w-full max-h-[200px] object-cover opacity-80"
              />
            )}
            <button
              type="button"
              onClick={() => handleLoadAndDownload(false)}
              disabled={loading}
              className="absolute flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-black/65 hover:bg-black/80 text-white text-xs font-medium transition-colors cursor-pointer"
            >
              {loading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Play className="w-3.5 h-3.5" />
              )}
              <span>{loading ? "Decrypting..." : "Play Video"}</span>
            </button>
          </div>
        )}
        <div className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]">
          <span className="truncate opacity-80">{resolvedName}</span>
          <button
            type="button"
            onClick={() => handleLoadAndDownload(true)}
            className="p-1 rounded-full hover:bg-black/10 dark:hover:bg-white/10 cursor-pointer"
            title="Download"
          >
            <Download className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    );
  }

  // Encrypted Document / Generic File Card
  return (
    <div className="px-4 py-3 flex items-center gap-3">
      <div
        className={`w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 ${
          isMe ? "bg-blue-500" : "bg-gray-100 dark:bg-zinc-700"
        }`}
      >
        {getFileIcon(resolvedName)}
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-xs font-medium truncate">{resolvedName}</p>
        {resolvedSize > 0 && (
          <p
            className={`text-[10px] ${
              isMe ? "text-blue-200" : "text-gray-400 dark:text-zinc-400"
            }`}
          >
            {(resolvedSize / (1024 * 1024)).toFixed(2)} MB • E2EE
          </p>
        )}
      </div>
      <button
        type="button"
        disabled={loading}
        onClick={() => handleLoadAndDownload(true)}
        className={`flex-shrink-0 p-1.5 rounded-full cursor-pointer ${
          isMe
            ? "bg-blue-500 hover:bg-blue-400"
            : "bg-gray-100 hover:bg-gray-200 dark:bg-zinc-700 dark:hover:bg-zinc-600"
        } transition-colors`}
        title="Decrypt & Download"
      >
        {loading ? (
          <Loader2
            className={`w-3.5 h-3.5 animate-spin ${
              isMe ? "text-white" : "text-gray-600 dark:text-zinc-300"
            }`}
          />
        ) : (
          <Download
            className={`w-3.5 h-3.5 ${
              isMe ? "text-white" : "text-gray-600 dark:text-zinc-300"
            }`}
          />
        )}
      </button>
    </div>
  );
}
