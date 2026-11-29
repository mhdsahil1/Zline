import crypto from "crypto";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import { Readable } from "stream";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  requireNextAuthSecret,
  signHmacDomain,
  verifyHmacDomain,
  isValidObjectId,
} from "@/lib/security";

export const DEFAULT_MAX_UPLOAD_MB = 50;
export const MAX_ALLOWED_UPLOAD_MB = 100;
export const MEDIA_MULTIPART_CHUNK_BYTES = 5 * 1024 * 1024; // 5 MiB (meets S3 multipart 5 MiB minimum)
export const DEFAULT_SIGNED_URL_TTL_SECONDS = 60;
const BLOB_TOKEN_DOMAIN = "zline-media-blob-v1";
const OBJECT_KEY_REGEX =
  /^(media|thumb)\/\d{4}\/\d{2}\/[a-f0-9]{24}\/[a-f0-9-]{36}\.enc$/;

export function getMaxUploadBytes(): number {
  const raw = Number(process.env.MAX_UPLOAD_SIZE_MB);
  const mb =
    Number.isFinite(raw) && raw > 0
      ? Math.min(raw, MAX_ALLOWED_UPLOAD_MB)
      : DEFAULT_MAX_UPLOAD_MB;
  return Math.floor(mb * 1024 * 1024);
}

export function getSignedUrlTtlSeconds(): number {
  const raw = Number(process.env.STORAGE_SIGNED_URL_TTL_SECONDS);
  if (Number.isFinite(raw) && raw >= 15 && raw <= 300) {
    return Math.floor(raw);
  }
  return DEFAULT_SIGNED_URL_TTL_SECONDS;
}

export function isValidObjectKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    key.length > 0 &&
    key.length <= 256 &&
    OBJECT_KEY_REGEX.test(key) &&
    !key.includes("..")
  );
}

export function generateMediaObjectKey(
  chatId: string,
  kind: "media" | "thumb"
): string {
  if (!isValidObjectId(chatId)) {
    throw new Error("Invalid chatId for object key generation.");
  }
  const now = new Date();
  const year = now.getUTCFullYear().toString();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const uuid = crypto.randomUUID();
  return `${kind}/${year}/${month}/${chatId}/${uuid}.enc`;
}

export interface StorageProvider {
  readonly providerName: "s3" | "local";
  readonly supportsPresignedUrls: boolean;

  putObject(
    objectKey: string,
    body: Buffer | Uint8Array | Readable,
    contentType?: string
  ): Promise<{ etag?: string; size: number }>;

  getObjectStream(objectKey: string): Promise<{
    stream: Readable;
    contentLength?: number;
    contentType?: string;
  }>;

  headObject(objectKey: string): Promise<{
    exists: boolean;
    contentLength?: number;
    etag?: string;
  }>;

  deleteObject(objectKey: string): Promise<void>;
  deleteObjects(objectKeys: string[]): Promise<void>;

  getSignedUploadUrl(
    objectKey: string,
    ttlSeconds?: number,
    contentType?: string
  ): Promise<string | null>;

  getSignedDownloadUrl(
    objectKey: string,
    ttlSeconds?: number
  ): Promise<string | null>;

  createMultipartUpload(
    objectKey: string,
    contentType?: string
  ): Promise<string>;

  getSignedUploadPartUrl(
    objectKey: string,
    uploadId: string,
    partNumber: number,
    ttlSeconds?: number
  ): Promise<string | null>;

  uploadPart(
    objectKey: string,
    uploadId: string,
    partNumber: number,
    body: Buffer | Uint8Array
  ): Promise<{ etag: string }>;

  completeMultipartUpload(
    objectKey: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>
  ): Promise<{ etag?: string }>;

  abortMultipartUpload(objectKey: string, uploadId: string): Promise<void>;
}

// ─── S3-Compatible Object Storage Provider ────────────────────────────────────

export interface S3StorageConfig {
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  directPresignedUpload: boolean;
}

export class S3StorageProvider implements StorageProvider {
  readonly providerName = "s3" as const;
  readonly supportsPresignedUrls: boolean;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(config: S3StorageConfig) {
    this.bucket = config.bucket;
    this.supportsPresignedUrls = config.directPresignedUpload;
    this.client = new S3Client({
      region: config.region,
      endpoint: config.endpoint || undefined,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKeyId,
        secretAccessKey: config.secretAccessKey,
      },
    });
  }

  private assertKey(objectKey: string) {
    if (!isValidObjectKey(objectKey)) {
      throw new Error("Invalid object key");
    }
  }

  async putObject(
    objectKey: string,
    body: Buffer | Uint8Array | Readable,
    contentType = "application/octet-stream"
  ): Promise<{ etag?: string; size: number }> {
    this.assertKey(objectKey);

    let bufferBody: Buffer;
    if (Buffer.isBuffer(body)) {
      bufferBody = body;
    } else if (body instanceof Uint8Array) {
      bufferBody = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      bufferBody = Buffer.concat(chunks);
    }

    const res = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
        Body: bufferBody,
        ContentType: contentType,
        ContentLength: bufferBody.byteLength,
      })
    );

    return {
      etag: res.ETag?.replace(/"/g, ""),
      size: bufferBody.byteLength,
    };
  }

  async getObjectStream(objectKey: string): Promise<{
    stream: Readable;
    contentLength?: number;
    contentType?: string;
  }> {
    this.assertKey(objectKey);
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      })
    );

    if (!res.Body) {
      throw new Error("Empty object body from S3");
    }

    const stream =
      res.Body instanceof Readable
        ? res.Body
        : Readable.fromWeb(res.Body.transformToWebStream() as any);

    return {
      stream,
      contentLength: res.ContentLength,
      contentType: res.ContentType,
    };
  }

  async headObject(objectKey: string): Promise<{
    exists: boolean;
    contentLength?: number;
    etag?: string;
  }> {
    this.assertKey(objectKey);
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: objectKey,
        })
      );
      return {
        exists: true,
        contentLength: res.ContentLength,
        etag: res.ETag?.replace(/"/g, ""),
      };
    } catch (err: any) {
      const status = err?.$metadata?.httpStatusCode;
      if (status === 404 || err?.name === "NotFound") {
        return { exists: false };
      }
      throw err;
    }
  }

  async deleteObject(objectKey: string): Promise<void> {
    this.assertKey(objectKey);
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: objectKey,
      })
    );
  }

  async deleteObjects(objectKeys: string[]): Promise<void> {
    const validKeys = objectKeys.filter((k) => isValidObjectKey(k));
    if (validKeys.length === 0) return;

    // DeleteObjects accepts up to 1000 keys per request
    for (let i = 0; i < validKeys.length; i += 1000) {
      const batch = validKeys.slice(i, i + 1000);
      await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: {
            Objects: batch.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      );
    }
  }

  async getSignedUploadUrl(
    objectKey: string,
    ttlSeconds = getSignedUrlTtlSeconds(),
    contentType = "application/octet-stream"
  ): Promise<string | null> {
    if (!this.supportsPresignedUrls) return null;
    this.assertKey(objectKey);
    const cmd = new PutObjectCommand({
      Bucket: this.bucket,
      Key: objectKey,
      ContentType: contentType,
    });
    return await getSignedUrl(this.client, cmd, { expiresIn: ttlSeconds });
  }

  async getSignedDownloadUrl(
    objectKey: string,
    ttlSeconds = getSignedUrlTtlSeconds()
  ): Promise<string | null> {
    this.assertKey(objectKey);
    const cmd = new GetObjectCommand({
      Bucket: this.bucket,
      Key: objectKey,
      ResponseContentType: "application/octet-stream",
      ResponseContentDisposition: "attachment",
    });
    return await getSignedUrl(this.client, cmd, { expiresIn: ttlSeconds });
  }

  async createMultipartUpload(
    objectKey: string,
    contentType = "application/octet-stream"
  ): Promise<string> {
    this.assertKey(objectKey);
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: objectKey,
        ContentType: contentType,
      })
    );
    if (!res.UploadId) {
      throw new Error("S3 CreateMultipartUpload did not return UploadId");
    }
    return res.UploadId;
  }

  async getSignedUploadPartUrl(
    objectKey: string,
    uploadId: string,
    partNumber: number,
    ttlSeconds = getSignedUrlTtlSeconds()
  ): Promise<string | null> {
    if (!this.supportsPresignedUrls) return null;
    this.assertKey(objectKey);
    const cmd = new UploadPartCommand({
      Bucket: this.bucket,
      Key: objectKey,
      UploadId: uploadId,
      PartNumber: partNumber,
    });
    return await getSignedUrl(this.client, cmd, { expiresIn: ttlSeconds });
  }

  async uploadPart(
    objectKey: string,
    uploadId: string,
    partNumber: number,
    body: Buffer | Uint8Array
  ): Promise<{ etag: string }> {
    this.assertKey(objectKey);
    const buf = Buffer.isBuffer(body)
      ? body
      : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    const res = await this.client.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: objectKey,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: buf,
        ContentLength: buf.byteLength,
      })
    );
    return { etag: (res.ETag || "").replace(/"/g, "") };
  }

  async completeMultipartUpload(
    objectKey: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>
  ): Promise<{ etag?: string }> {
    this.assertKey(objectKey);
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const res = await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: objectKey,
        UploadId: uploadId,
        MultipartUpload: {
          Parts: sorted.map((p) => ({
            PartNumber: p.partNumber,
            ETag: p.etag.startsWith('"') ? p.etag : `"${p.etag}"`,
          })),
        },
      })
    );
    return { etag: res.ETag?.replace(/"/g, "") };
  }

  async abortMultipartUpload(objectKey: string, uploadId: string): Promise<void> {
    this.assertKey(objectKey);
    try {
      await this.client.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: objectKey,
          UploadId: uploadId,
        })
      );
    } catch (err: any) {
      const status = err?.$metadata?.httpStatusCode;
      if (status !== 404 && err?.name !== "NoSuchUpload") {
        throw err;
      }
    }
  }
}

// ─── Private Local Disk Storage Provider (outside public/) ───────────────────
// Used when S3 environment variables are not configured (local dev / testing).
// Never serves files directly; access is gated behind HMAC-signed short-lived API URLs.

export class LocalPrivateStorageProvider implements StorageProvider {
  readonly providerName = "local" as const;
  readonly supportsPresignedUrls = false;
  private readonly rootDir: string;
  private readonly tmpDir: string;

  constructor(rootDir?: string) {
    this.rootDir = path.resolve(
      rootDir || process.env.STORAGE_LOCAL_DIR || path.join(process.cwd(), ".zline_storage")
    );
    this.tmpDir = path.join(this.rootDir, "_multipart");
  }

  private resolveSafePath(objectKey: string): string {
    if (!isValidObjectKey(objectKey)) {
      throw new Error("Invalid object key");
    }
    const target = path.resolve(this.rootDir, objectKey);
    if (!target.startsWith(this.rootDir + path.sep)) {
      throw new Error("Path traversal detected");
    }
    return target;
  }

  private resolvePartDir(uploadId: string): string {
    if (!/^[a-f0-9-]{16,64}$/i.test(uploadId)) {
      throw new Error("Invalid uploadId");
    }
    const dir = path.resolve(this.tmpDir, uploadId);
    if (!dir.startsWith(this.tmpDir + path.sep)) {
      throw new Error("Path traversal detected");
    }
    return dir;
  }

  async putObject(
    objectKey: string,
    body: Buffer | Uint8Array | Readable
  ): Promise<{ etag?: string; size: number }> {
    const filePath = this.resolveSafePath(objectKey);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });

    let buf: Buffer;
    if (Buffer.isBuffer(body)) {
      buf = body;
    } else if (body instanceof Uint8Array) {
      buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    } else {
      const chunks: Buffer[] = [];
      for await (const chunk of body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      buf = Buffer.concat(chunks);
    }

    await fsp.writeFile(filePath, buf);
    const etag = crypto.createHash("md5").update(buf).digest("hex");
    return { etag, size: buf.byteLength };
  }

  async getObjectStream(objectKey: string): Promise<{
    stream: Readable;
    contentLength?: number;
    contentType?: string;
  }> {
    const filePath = this.resolveSafePath(objectKey);
    const stat = await fsp.stat(filePath);
    return {
      stream: fs.createReadStream(filePath),
      contentLength: stat.size,
      contentType: "application/octet-stream",
    };
  }

  async headObject(objectKey: string): Promise<{
    exists: boolean;
    contentLength?: number;
    etag?: string;
  }> {
    const filePath = this.resolveSafePath(objectKey);
    try {
      const stat = await fsp.stat(filePath);
      return {
        exists: true,
        contentLength: stat.size,
      };
    } catch {
      return { exists: false };
    }
  }

  async deleteObject(objectKey: string): Promise<void> {
    const filePath = this.resolveSafePath(objectKey);
    try {
      await fsp.unlink(filePath);
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
  }

  async deleteObjects(objectKeys: string[]): Promise<void> {
    for (const key of objectKeys) {
      if (isValidObjectKey(key)) {
        await this.deleteObject(key);
      }
    }
  }

  async getSignedUploadUrl(): Promise<string | null> {
    return null;
  }

  async getSignedDownloadUrl(): Promise<string | null> {
    return null;
  }

  async createMultipartUpload(objectKey: string): Promise<string> {
    this.resolveSafePath(objectKey);
    const uploadId = crypto.randomUUID();
    await fsp.mkdir(this.resolvePartDir(uploadId), { recursive: true });
    return uploadId;
  }

  async getSignedUploadPartUrl(): Promise<string | null> {
    return null;
  }

  async uploadPart(
    objectKey: string,
    uploadId: string,
    partNumber: number,
    body: Buffer | Uint8Array
  ): Promise<{ etag: string }> {
    this.resolveSafePath(objectKey);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 1000) {
      throw new Error("Invalid partNumber");
    }
    const dir = this.resolvePartDir(uploadId);
    await fsp.mkdir(dir, { recursive: true });
    const partPath = path.join(dir, `part_${partNumber}`);
    const buf = Buffer.isBuffer(body)
      ? body
      : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
    await fsp.writeFile(partPath, buf);
    const etag = crypto.createHash("md5").update(buf).digest("hex");
    return { etag };
  }

  async completeMultipartUpload(
    objectKey: string,
    uploadId: string,
    parts: Array<{ partNumber: number; etag: string }>
  ): Promise<{ etag?: string }> {
    const filePath = this.resolveSafePath(objectKey);
    const dir = this.resolvePartDir(uploadId);
    await fsp.mkdir(path.dirname(filePath), { recursive: true });

    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    const hash = crypto.createHash("md5");

    const writeHandle = await fsp.open(filePath, "w");
    try {
      for (const p of sorted) {
        const partPath = path.join(dir, `part_${p.partNumber}`);
        const data = await fsp.readFile(partPath);
        const actualEtag = crypto.createHash("md5").update(data).digest("hex");
        const cleanExpected = p.etag.replace(/"/g, "");
        if (cleanExpected && cleanExpected !== actualEtag) {
          throw new Error(`Part ${p.partNumber} ETag mismatch`);
        }
        await writeHandle.write(data);
        hash.update(data);
      }
    } finally {
      await writeHandle.close();
    }

    await fsp.rm(dir, { recursive: true, force: true });
    return { etag: hash.digest("hex") };
  }

  async abortMultipartUpload(_objectKey: string, uploadId: string): Promise<void> {
    const dir = this.resolvePartDir(uploadId);
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

// ─── Signed Blob URL Token Helpers ───────────────────────────────────────────

export interface SignedBlobTokenPayload {
  mediaId: string;
  objectKey: string;
  userId: string;
  exp: number;
}

export function createSignedBlobToken(
  payload: Omit<SignedBlobTokenPayload, "exp">,
  ttlSeconds = getSignedUrlTtlSeconds()
): string {
  const fullPayload: SignedBlobTokenPayload = {
    ...payload,
    exp: Date.now() + ttlSeconds * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), "utf8").toString("base64url");
  const sig = signHmacDomain(requireNextAuthSecret(), BLOB_TOKEN_DOMAIN, encoded);
  return `${encoded}.${sig}`;
}

export function verifySignedBlobToken(
  token: unknown
): { valid: true; payload: SignedBlobTokenPayload } | { valid: false; reason: string } {
  if (typeof token !== "string" || !token.includes(".")) {
    return { valid: false, reason: "Malformed token" };
  }
  const [encoded, sig] = token.split(".");
  if (!encoded || !sig) {
    return { valid: false, reason: "Malformed token" };
  }
  if (!verifyHmacDomain(requireNextAuthSecret(), BLOB_TOKEN_DOMAIN, encoded, sig)) {
    return { valid: false, reason: "Invalid signature" };
  }

  let parsed: SignedBlobTokenPayload;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return { valid: false, reason: "Invalid payload" };
  }

  if (
    !parsed ||
    typeof parsed.mediaId !== "string" ||
    !isValidObjectKey(parsed.objectKey) ||
    !isValidObjectId(parsed.userId) ||
    typeof parsed.exp !== "number"
  ) {
    return { valid: false, reason: "Invalid token fields" };
  }

  if (Date.now() > parsed.exp) {
    return { valid: false, reason: "Signed download URL has expired" };
  }

  return { valid: true, payload: parsed };
}

// ─── Singleton Provider Factory ──────────────────────────────────────────────

let cachedProvider: StorageProvider | null = null;
let testProviderOverride: StorageProvider | null = null;

export function setStorageProviderOverrideForTests(
  provider: StorageProvider | null
): void {
  testProviderOverride = provider;
}

export function resetStorageProviderCache(): void {
  cachedProvider = null;
}

export function getStorageProvider(): StorageProvider {
  if (testProviderOverride) {
    return testProviderOverride;
  }
  if (cachedProvider) {
    return cachedProvider;
  }

  const bucket = process.env.STORAGE_BUCKET;
  const accessKeyId =
    process.env.STORAGE_ACCESS_KEY_ID || process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey =
    process.env.STORAGE_SECRET_ACCESS_KEY || process.env.AWS_SECRET_ACCESS_KEY;
  const requested = (process.env.STORAGE_PROVIDER || "").toLowerCase();

  const shouldUseS3 =
    requested === "s3" || (requested !== "local" && Boolean(bucket && accessKeyId && secretAccessKey));

  if (shouldUseS3) {
    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "Server misconfiguration: STORAGE_PROVIDER=s3 requires STORAGE_BUCKET, STORAGE_ACCESS_KEY_ID, and STORAGE_SECRET_ACCESS_KEY."
      );
    }
    cachedProvider = new S3StorageProvider({
      endpoint: process.env.STORAGE_ENDPOINT,
      region: process.env.STORAGE_REGION || process.env.AWS_REGION || "us-east-1",
      bucket,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: process.env.STORAGE_FORCE_PATH_STYLE === "true",
      directPresignedUpload: process.env.STORAGE_DIRECT_PRESIGNED_UPLOAD !== "false",
    });
    return cachedProvider;
  }

  cachedProvider = new LocalPrivateStorageProvider(process.env.STORAGE_LOCAL_DIR);
  return cachedProvider;
}
