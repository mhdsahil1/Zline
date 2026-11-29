import mongoose, { Schema, Document, Model } from "mongoose";
import type { IKeyEnvelope } from "@/lib/models/Message";

export type MediaUploadStatus =
  | "initiated"
  | "uploading"
  | "completed"
  | "attached"
  | "deleted"
  | "expired";

export interface IUploadedPart {
  partNumber: number;
  etag: string;
  encryptedSize: number;
}

export interface IMediaObject extends Document {
  mediaId: string;
  objectKey: string;
  thumbnailObjectKey?: string;
  thumbnailUploaded: boolean;
  uploaderId: mongoose.Types.ObjectId;
  chatId: mongoose.Types.ObjectId;
  messageId?: mongoose.Types.ObjectId;
  mediaType: "image" | "file" | "voice";
  status: MediaUploadStatus;
  uploadMode: "single" | "multipart";
  s3UploadId?: string;
  chunkSize: number;
  totalParts: number;
  uploadedParts: IUploadedPart[];
  originalSize: number;
  encryptedSize: number;
  cryptoVersion: string;
  mediaIv: string;
  thumbnailIv?: string;
  encryptedMetadata: string;
  metadataIv: string;
  keyEnvelopes: IKeyEnvelope[];
  senderDeviceId?: string;
  idempotencyKey?: string;
  uploadExpiresAt: Date;
  expiresAt: Date;
  deletedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const uploadedPartSchema = new Schema<IUploadedPart>(
  {
    partNumber: { type: Number, required: true },
    etag: { type: String, required: true },
    encryptedSize: { type: Number, required: true },
  },
  { _id: false }
);

const mediaKeyEnvelopeSchema = new Schema<IKeyEnvelope>(
  {
    deviceId: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User" },
    algorithm: { type: String, default: "RSA-OAEP-256" },
    encryptedKey: { type: String, required: true },
  },
  { _id: false }
);

const mediaObjectSchema = new Schema<IMediaObject>(
  {
    mediaId: { type: String, required: true, unique: true },
    objectKey: { type: String, required: true, unique: true },
    thumbnailObjectKey: { type: String },
    thumbnailUploaded: { type: Boolean, default: false },
    uploaderId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    chatId: { type: Schema.Types.ObjectId, ref: "Chat", required: true },
    messageId: { type: Schema.Types.ObjectId, ref: "Message" },
    mediaType: {
      type: String,
      enum: ["image", "file", "voice"],
      required: true,
    },
    status: {
      type: String,
      enum: ["initiated", "uploading", "completed", "attached", "deleted", "expired"],
      default: "initiated",
    },
    uploadMode: {
      type: String,
      enum: ["single", "multipart"],
      default: "single",
    },
    s3UploadId: { type: String },
    chunkSize: { type: Number, required: true },
    totalParts: { type: Number, required: true, default: 1 },
    uploadedParts: [uploadedPartSchema],
    originalSize: { type: Number, required: true },
    encryptedSize: { type: Number, required: true },
    cryptoVersion: { type: String, default: "3.0-media" },
    mediaIv: { type: String, required: true },
    thumbnailIv: { type: String },
    encryptedMetadata: { type: String, required: true },
    metadataIv: { type: String, required: true },
    keyEnvelopes: { type: [mediaKeyEnvelopeSchema], required: true },
    senderDeviceId: { type: String },
    idempotencyKey: { type: String },
    uploadExpiresAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
    deletedAt: { type: Date },
  },
  { timestamps: true }
);

// Query & cleanup indexes (avoid TTL auto-deletion so cleanup job deletes storage objects first)
mediaObjectSchema.index({ chatId: 1, status: 1 });
mediaObjectSchema.index({ status: 1, uploadExpiresAt: 1 });
mediaObjectSchema.index({ status: 1, expiresAt: 1 });
mediaObjectSchema.index({ messageId: 1 });
mediaObjectSchema.index(
  { uploaderId: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  }
);

export const MediaObject: Model<IMediaObject> =
  mongoose.models.MediaObject ||
  mongoose.model<IMediaObject>("MediaObject", mediaObjectSchema);
