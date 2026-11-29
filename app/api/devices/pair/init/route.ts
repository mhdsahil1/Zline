import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Device } from "@/lib/models/Device";
import { DevicePairing } from "@/lib/models/DevicePairing";
import crypto from "crypto";
import QRCode from "qrcode";
import { checkSlidingWindowRateLimit, extractClientIp } from "@/lib/rateLimit";
import { isValidDeviceId, normalizeDeviceType, validatePublicRsaJwk } from "@/lib/security";

// POST /api/devices/pair/init - Initiates a QR device pairing challenge for a new device
export async function POST(req: Request) {
  try {
    const ip = extractClientIp(req);
    const ipLimit = checkSlidingWindowRateLimit("pair-init-ip", ip, 15, 10 * 60 * 1000);
    if (!ipLimit.allowed) {
      return NextResponse.json(
        { message: "Too many pairing initialization requests. Please try again later." },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ message: "Invalid JSON payload" }, { status: 400 });
    }

    const { deviceId, deviceName, deviceType, publicKey } = body;

    if (!isValidDeviceId(deviceId)) {
      return NextResponse.json(
        { message: "Invalid deviceId format" },
        { status: 400 }
      );
    }

    const cleanedDeviceName = typeof deviceName === "string" ? deviceName.trim() : "";
    if (!cleanedDeviceName || cleanedDeviceName.length > 100) {
      return NextResponse.json(
        { message: "deviceName must be between 1 and 100 characters" },
        { status: 400 }
      );
    }

    const normalizedType = deviceType === undefined ? "browser" : normalizeDeviceType(deviceType);
    if (!normalizedType) {
      return NextResponse.json({ message: "Invalid deviceType" }, { status: 400 });
    }

    const devLimit = checkSlidingWindowRateLimit("pair-init-device", deviceId, 5, 10 * 60 * 1000);
    if (!devLimit.allowed) {
      return NextResponse.json(
        { message: "Too many pairing attempts for this device. Please wait before retrying." },
        { status: 429 }
      );
    }

    // Validate RSA public JWK (rejects malformed keys or private key parameters)
    const keyValidation = await validatePublicRsaJwk(publicKey);
    if (!keyValidation.valid) {
      return NextResponse.json({ message: keyValidation.error }, { status: 400 });
    }

    await connectDB();

    // Prevent colliding/hijacking an already-registered deviceId
    const existingDevice = await Device.findOne({ deviceId }).select("_id").lean();
    if (existingDevice) {
      return NextResponse.json(
        { message: "This device identifier is already registered." },
        { status: 409 }
      );
    }

    // Invalidate older pending pairing sessions for this deviceId
    await DevicePairing.updateMany(
      { targetDeviceId: deviceId, status: "pending" },
      { $set: { status: "expired" } }
    );

    // Generate cryptographically secure pairing ID and challenge
    const pairingId = "pair_" + crypto.randomBytes(16).toString("hex");
    const challenge = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes TTL

    await DevicePairing.create({
      pairingId,
      targetDeviceId: deviceId,
      targetDeviceName: cleanedDeviceName,
      targetDeviceType: normalizedType,
      targetPublicKey: keyValidation.jwkStr,
      targetFingerprint: keyValidation.fingerprint,
      challenge,
      status: "pending",
      attempts: 0,
      expiresAt,
    });

    // Generate secure QR payload
    const qrPayload = JSON.stringify({
      protocol: "zline-pair-v3",
      pairingId,
      challenge,
      deviceId,
      deviceName: cleanedDeviceName,
      fingerprint: keyValidation.fingerprint,
      exp: expiresAt.getTime(),
    });

    const qrCodeDataUrl = await QRCode.toDataURL(qrPayload, {
      errorCorrectionLevel: "M",
      margin: 2,
      width: 280,
      color: {
        dark: "#1e1b4b",
        light: "#ffffff",
      },
    });

    return NextResponse.json(
      {
        pairingId,
        challenge,
        fingerprint: keyValidation.fingerprint,
        qrCodeDataUrl,
        rawPayload: qrPayload,
        expiresAt: expiresAt.toISOString(),
      },
      { status: 201 }
    );
  } catch (error) {
    console.error("Failed to initiate device pairing:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

