import { MediaObject } from "@/lib/models/MediaObject";
import { getStorageProvider, isValidObjectKey } from "@/lib/storage";

export async function cleanupMediaObjectById(mediaId: string): Promise<boolean> {
  if (!mediaId) return false;
  const mediaObj = await MediaObject.findOne({ mediaId });
  if (!mediaObj) return false;

  const storage = getStorageProvider();
  const keysToDelete: string[] = [];

  if (mediaObj.uploadMode === "multipart" && mediaObj.s3UploadId && mediaObj.status !== "attached" && mediaObj.status !== "completed") {
    try {
      await storage.abortMultipartUpload(mediaObj.objectKey, mediaObj.s3UploadId);
    } catch (err) {
      console.warn(`Failed to abort multipart upload ${mediaObj.mediaId}:`, err);
    }
  }

  if (isValidObjectKey(mediaObj.objectKey)) {
    keysToDelete.push(mediaObj.objectKey);
  }
  if (mediaObj.thumbnailObjectKey && isValidObjectKey(mediaObj.thumbnailObjectKey)) {
    keysToDelete.push(mediaObj.thumbnailObjectKey);
  }

  if (keysToDelete.length > 0) {
    try {
      await storage.deleteObjects(keysToDelete);
    } catch (err) {
      console.error(`Failed to delete media objects for ${mediaId}:`, err);
    }
  }

  mediaObj.status = "deleted";
  mediaObj.deletedAt = new Date();
  await mediaObj.save();
  return true;
}

export async function cleanupStorageKeysDirectly(keys: Array<string | undefined | null>) {
  const validKeys = keys.filter((k): k is string => isValidObjectKey(k));
  if (validKeys.length === 0) return;
  const storage = getStorageProvider();
  await storage.deleteObjects(validKeys);
}

/**
 * Deletes expired media messages' storage blobs and aborts/cleans orphaned or
 * abandoned uploads whose upload window or retention TTL has lapsed.
 */
export async function cleanupExpiredAndOrphanedMedia(limit = 100): Promise<{
  cleanedCount: number;
  abortedMultipartCount: number;
  deletedKeysCount: number;
}> {
  const now = new Date();
  const storage = getStorageProvider();

  const expiredOrOrphaned = await MediaObject.find({
    status: { $ne: "deleted" },
    $or: [
      { expiresAt: { $lte: now } },
      { status: { $in: ["initiated", "uploading"] }, uploadExpiresAt: { $lte: now } },
      {
        status: "completed",
        uploadExpiresAt: { $lte: now },
        $or: [{ messageId: { $exists: false } }, { messageId: null }],
      },
    ],
  }).limit(limit);

  let cleanedCount = 0;
  let abortedMultipartCount = 0;
  const keysToDelete: string[] = [];
  const cleanedIds: any[] = [];

  for (const doc of expiredOrOrphaned) {
    if (
      doc.uploadMode === "multipart" &&
      doc.s3UploadId &&
      (doc.status === "initiated" || doc.status === "uploading")
    ) {
      try {
        await storage.abortMultipartUpload(doc.objectKey, doc.s3UploadId);
        abortedMultipartCount++;
      } catch (err) {
        console.warn(`Multipart abort warning for ${doc.mediaId}:`, err);
      }
    }

    if (isValidObjectKey(doc.objectKey)) {
      keysToDelete.push(doc.objectKey);
    }
    if (doc.thumbnailObjectKey && isValidObjectKey(doc.thumbnailObjectKey)) {
      keysToDelete.push(doc.thumbnailObjectKey);
    }

    cleanedIds.push(doc._id);
    cleanedCount++;
  }

  if (keysToDelete.length > 0) {
    await storage.deleteObjects(keysToDelete);
  }

  if (cleanedIds.length > 0) {
    await MediaObject.updateMany(
      { _id: { $in: cleanedIds } },
      { $set: { status: "deleted", deletedAt: now } }
    );
  }

  return {
    cleanedCount,
    abortedMultipartCount,
    deletedKeysCount: keysToDelete.length,
  };
}
