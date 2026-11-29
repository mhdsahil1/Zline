import crypto from "crypto";
import mongoose from "mongoose";
import { computeFingerprint } from "@/lib/crypto";

const DEVICE_ID_REGEX = /^[a-zA-Z0-9_-]{6,128}$/;
const PAIRING_ID_REGEX = /^pair_[a-f0-9]{16,64}$/;
const ALLOWED_DEVICE_TYPES = ["desktop", "laptop", "mobile", "tablet", "browser"] as const;
const PRIVATE_RSA_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "oth"];

/**
 * Returns NEXTAUTH_SECRET strictly without any hardcoded fallback secret.
 * Throws explicitly when misconfigured so authentication fails closed.
 */
export function requireNextAuthSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret || secret.trim().length < 16) {
    throw new Error("Server misconfiguration: NEXTAUTH_SECRET must be set.");
  }
  return secret;
}

/** Signs a domain-separated payload using HMAC-SHA256. */
export function signHmacDomain(secret: string, domain: string, payload: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${domain}:${payload}`)
    .digest("hex");
}

/** Verifies a domain-separated HMAC-SHA256 signature in constant time. */
export function verifyHmacDomain(
  secret: string,
  domain: string,
  payload: string,
  signature: string
): boolean {
  if (!signature || typeof signature !== "string") return false;
  const expected = signHmacDomain(secret, domain, payload);
  return timingSafeEqualStrings(signature, expected);
}

/** Constant-time UTF-8 string equality helper that never leaks on length mismatch. */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export function isValidObjectId(value: unknown): value is string {
  return typeof value === "string" && mongoose.Types.ObjectId.isValid(value);
}

export function isValidDeviceId(value: unknown): value is string {
  return typeof value === "string" && DEVICE_ID_REGEX.test(value);
}

export function isValidPairingId(value: unknown): value is string {
  return typeof value === "string" && PAIRING_ID_REGEX.test(value);
}

export function normalizeDeviceType(
  value: unknown
): (typeof ALLOWED_DEVICE_TYPES)[number] | null {
  if (typeof value !== "string") return null;
  return (ALLOWED_DEVICE_TYPES as readonly string[]).includes(value)
    ? (value as (typeof ALLOWED_DEVICE_TYPES)[number])
    : null;
}

/**
 * Validates that a supplied JWK represents a public RSA-OAEP key and contains
 * no private key parameters.
 */
export async function validatePublicRsaJwk(
  publicKeyInput: unknown
): Promise<
  { valid: true; jwkStr: string; fingerprint: string } | { valid: false; error: string }
> {
  if (typeof publicKeyInput !== "string" && (typeof publicKeyInput !== "object" || !publicKeyInput)) {
    return { valid: false, error: "Invalid publicKey format" };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed =
      typeof publicKeyInput === "string"
        ? JSON.parse(publicKeyInput)
        : (publicKeyInput as Record<string, unknown>);
  } catch {
    return { valid: false, error: "publicKey must be valid JSON JWK" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false, error: "Invalid publicKey object" };
  }

  // Reject any private key components to uphold zero-knowledge key hygiene
  for (const field of PRIVATE_RSA_FIELDS) {
    if (field in parsed && parsed[field] !== undefined) {
      return { valid: false, error: "Private key material must not be sent to the server" };
    }
  }

  if (parsed.kty !== "RSA" || typeof parsed.n !== "string" || typeof parsed.e !== "string") {
    return { valid: false, error: "publicKey must be an RSA public JWK" };
  }

  if (parsed.n.length < 100 || parsed.n.length > 2048 || parsed.e.length < 2 || parsed.e.length > 32) {
    return { valid: false, error: "Invalid RSA key parameters" };
  }

  const jwkStr = typeof publicKeyInput === "string" ? publicKeyInput : JSON.stringify(parsed);
  if (jwkStr.length > 4096) {
    return { valid: false, error: "publicKey exceeds maximum size" };
  }

  const fingerprint = await computeFingerprint(parsed);
  if (!fingerprint || fingerprint === "INVALID_FINGERPRINT") {
    return { valid: false, error: "Failed to compute valid key fingerprint" };
  }

  return { valid: true, jwkStr, fingerprint };
}

/** Validates Web Push subscription endpoints to block non-HTTPS or internal SSRF targets. */
export function isSafeHttpsPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length < 10 || endpoint.length > 2048) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;

  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^0\./.test(host)
  ) {
    return false;
  }

  return true;
}
