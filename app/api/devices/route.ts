import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Device } from "@/lib/models/Device";
import { DevicePairing } from "@/lib/models/DevicePairing";
import { User } from "@/lib/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { isValidDeviceId, normalizeDeviceType, validatePublicRsaJwk } from "@/lib/security";

export const dynamic = "force-dynamic";

// GET /api/devices - List all registered devices for current user
export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    await connectDB();

    const devices = await Device.find({ userId: session.user.id })
      .sort({ createdAt: -1 })
      .lean();

    return NextResponse.json({ devices }, { status: 200 });
  } catch (error) {
    console.error("Failed to fetch devices:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

// POST /api/devices - Register or update a device
export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("devices-write", session.user.id, 20, 10 * 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many device requests" }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ message: "Invalid JSON payload" }, { status: 400 });
    }

    const { deviceId, deviceName, deviceType, publicKey } = body;

    if (!isValidDeviceId(deviceId)) {
      return NextResponse.json({ message: "Invalid deviceId format" }, { status: 400 });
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

    // Validate RSA public JWK and recompute fingerprint server-side
    const keyValidation = await validatePublicRsaJwk(publicKey);
    if (!keyValidation.valid) {
      return NextResponse.json({ message: keyValidation.error }, { status: 400 });
    }

    await connectDB();

    const user = await User.findById(session.user.id).select("deleted").lean();
    if (!user || user.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    const pendingPairing = await DevicePairing.exists({
      targetDeviceId: deviceId,
      status: "pending",
    });

    // Check if device is already registered
    const existing = await Device.findOne({ deviceId });

    if (existing) {
      if (existing.userId.toString() !== session.user.id) {
        return NextResponse.json(
          { message: "Device belongs to another user account" },
          { status: 403 }
        );
      }

      if (existing.isRevoked) {
        return NextResponse.json(
          { message: "This device has been revoked and cannot be reused" },
          { status: 403 }
        );
      }

      // Update existing device metadata; authenticated direct sessions verify non-pairing devices
      existing.deviceName = cleanedDeviceName;
      existing.deviceType = normalizedType;
      existing.publicKey = keyValidation.jwkStr;
      existing.fingerprint = keyValidation.fingerprint;
      if (!existing.isVerified && !pendingPairing) {
        existing.isVerified = true;
      }
      existing.lastActiveAt = new Date();
      await existing.save();

      return NextResponse.json({ success: true, device: existing }, { status: 200 });
    }

    // Check device count limit per account (maximum 10 active devices)
    const activeCount = await Device.countDocuments({
      userId: session.user.id,
      isRevoked: false,
    });

    if (activeCount >= 10) {
      return NextResponse.json(
        { message: "Maximum device limit reached (10 active devices). Please unlink an older device first." },
        { status: 400 }
      );
    }

    // Devices registered directly under an authenticated NextAuth session (non-pairing) are verified
    const isVerifiedSessionDevice = !pendingPairing;

    const newDevice = await Device.create({
      userId: session.user.id,
      deviceId,
      deviceName: cleanedDeviceName,
      deviceType: normalizedType,
      publicKey: keyValidation.jwkStr,
      fingerprint: keyValidation.fingerprint,
      isVerified: isVerifiedSessionDevice,
      lastActiveAt: new Date(),
    });

    return NextResponse.json({ success: true, device: newDevice }, { status: 201 });
  } catch (error) {
    console.error("Failed to register device:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

// PATCH /api/devices - Rename a device
export async function PATCH(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("devices-write", session.user.id, 20, 10 * 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many device requests" }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    const deviceId = body?.deviceId;
    const deviceName = typeof body?.deviceName === "string" ? body.deviceName.trim() : "";

    if (!isValidDeviceId(deviceId) || !deviceName || deviceName.length > 100) {
      return NextResponse.json(
        { message: "Valid deviceId and deviceName (1-100 chars) are required" },
        { status: 400 }
      );
    }

    await connectDB();

    const device = await Device.findOne({ deviceId, userId: session.user.id });
    if (!device) {
      return NextResponse.json({ message: "Device not found" }, { status: 404 });
    }

    device.deviceName = deviceName;
    await device.save();

    return NextResponse.json({ success: true, device }, { status: 200 });
  } catch (error) {
    console.error("Failed to rename device:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

// DELETE /api/devices - Revoke a device
export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("devices-write", session.user.id, 20, 10 * 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many device requests" }, { status: 429 });
    }

    const { searchParams } = new URL(req.url);
    const deviceIdParam = searchParams.get("deviceId");
    let deviceId = deviceIdParam;

    if (!deviceId) {
      const body = await req.json().catch(() => ({}));
      deviceId = body?.deviceId;
    }

    if (!isValidDeviceId(deviceId)) {
      return NextResponse.json({ message: "Valid deviceId is required" }, { status: 400 });
    }

    await connectDB();

    const device = await Device.findOne({ deviceId, userId: session.user.id });
    if (!device) {
      return NextResponse.json({ message: "Device not found" }, { status: 404 });
    }

    device.isRevoked = true;
    device.revokedAt = new Date();
    await device.save();

    return NextResponse.json(
      { success: true, message: "Device revoked successfully", deviceId },
      { status: 200 }
    );
  } catch (error) {
    console.error("Failed to revoke device:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

