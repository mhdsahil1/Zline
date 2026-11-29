import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { DevicePairing } from "@/lib/models/DevicePairing";
import { Device } from "@/lib/models/Device";
import { User } from "@/lib/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import {
  isValidDeviceId,
  isValidPairingId,
  requireNextAuthSecret,
  signHmacDomain,
  timingSafeEqualStrings,
  validatePublicRsaJwk,
} from "@/lib/security";

const MAX_PAIRING_ATTEMPTS = 5;

// POST /api/devices/pair/approve - Approves an incoming device pairing request from a trusted device
export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const secret = requireNextAuthSecret();

    const userLimit = checkSlidingWindowRateLimit("pair-approve-user", session.user.id, 15, 10 * 60 * 1000);
    if (!userLimit.allowed) {
      return NextResponse.json(
        { message: "Too many device approval attempts. Please wait before trying again." },
        { status: 429 }
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ message: "Invalid JSON payload" }, { status: 400 });
    }

    const { pairingId, challenge, approvingDeviceId } = body;

    if (!isValidPairingId(pairingId) || typeof challenge !== "string" || challenge.length < 16 || challenge.length > 256) {
      return NextResponse.json(
        { message: "Valid pairingId and challenge are required" },
        { status: 400 }
      );
    }

    const pairingLimit = checkSlidingWindowRateLimit("pair-approve-id", pairingId, 10, 5 * 60 * 1000);
    if (!pairingLimit.allowed) {
      return NextResponse.json(
        { message: "Too many attempts for this pairing session" },
        { status: 429 }
      );
    }

    await connectDB();

    const user = await User.findById(session.user.id).select("deleted").lean();
    if (!user || user.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    // Verify approving device trust: if verified devices exist, only a verified active device may approve new devices
    const hasVerifiedDevice = await Device.exists({
      userId: session.user.id,
      isVerified: true,
      isRevoked: false,
    });

    let verifiedApprovingDeviceId = "trusted-device";
    if (typeof approvingDeviceId === "string" && approvingDeviceId !== "trusted-device") {
      if (!isValidDeviceId(approvingDeviceId)) {
        return NextResponse.json({ message: "Invalid approvingDeviceId" }, { status: 400 });
      }
      const approvingDev = await Device.findOne({
        deviceId: approvingDeviceId,
        userId: session.user.id,
        isRevoked: false,
      }).select("isVerified").lean();

      if (!approvingDev) {
        return NextResponse.json(
          { message: "Approving device not found or revoked" },
          { status: 403 }
        );
      }
      if (hasVerifiedDevice && !approvingDev.isVerified) {
        return NextResponse.json(
          { message: "Only a verified device can approve new linked devices" },
          { status: 403 }
        );
      }
      verifiedApprovingDeviceId = approvingDeviceId;
    } else if (hasVerifiedDevice) {
      return NextResponse.json(
        { message: "Verified approvingDeviceId is required" },
        { status: 403 }
      );
    }

    const pairing = await DevicePairing.findOne({ pairingId });
    if (!pairing) {
      return NextResponse.json({ message: "Pairing session not found or expired" }, { status: 404 });
    }

    if (pairing.status !== "pending") {
      return NextResponse.json(
        { message: `Pairing session is already ${pairing.status}` },
        { status: 400 }
      );
    }

    const now = new Date();
    if (pairing.expiresAt < now) {
      pairing.status = "expired";
      await pairing.save();
      return NextResponse.json({ message: "Pairing challenge has expired" }, { status: 400 });
    }

    if (pairing.attempts >= MAX_PAIRING_ATTEMPTS) {
      pairing.status = "rejected";
      await pairing.save();
      return NextResponse.json(
        { message: "Pairing session locked after too many invalid attempts" },
        { status: 403 }
      );
    }

    // Constant-time challenge verification
    if (!timingSafeEqualStrings(challenge, pairing.challenge)) {
      const updatedAttempts = (pairing.attempts || 0) + 1;
      await DevicePairing.updateOne(
        { _id: pairing._id },
        {
          $inc: { attempts: 1 },
          ...(updatedAttempts >= MAX_PAIRING_ATTEMPTS ? { $set: { status: "rejected" } } : {}),
        }
      );
      return NextResponse.json({ message: "Invalid challenge verification" }, { status: 403 });
    }

    // Re-validate stored public key & fingerprint before trusting it
    const keyValidation = await validatePublicRsaJwk(pairing.targetPublicKey);
    if (!keyValidation.valid || keyValidation.fingerprint !== pairing.targetFingerprint) {
      pairing.status = "rejected";
      await pairing.save();
      return NextResponse.json({ message: "Invalid pairing key material" }, { status: 400 });
    }

    // Check active device limit
    const activeCount = await Device.countDocuments({
      userId: session.user.id,
      isRevoked: false,
    });

    if (activeCount >= 10) {
      return NextResponse.json(
        { message: "Account has reached maximum authorized devices (10)" },
        { status: 400 }
      );
    }

    // Never overwrite another user's device or reactivate a revoked device
    const existingTargetDevice = await Device.findOne({ deviceId: pairing.targetDeviceId });
    if (existingTargetDevice) {
      if (existingTargetDevice.userId.toString() !== session.user.id) {
        return NextResponse.json(
          { message: "Target device belongs to another user account" },
          { status: 403 }
        );
      }
      if (existingTargetDevice.isRevoked) {
        return NextResponse.json(
          { message: "Target device has been revoked and cannot be re-paired" },
          { status: 403 }
        );
      }
    }

    // Generate short-lived domain-separated HMAC transfer token
    const timestamp = Date.now().toString();
    const tokenData = `${session.user.id}:${pairing.targetDeviceId}:${pairingId}:${timestamp}`;
    const signature = signHmacDomain(secret, "device-pairing", tokenData);
    const transferToken = `${tokenData}.${signature}`;

    // Atomically transition pairing from pending -> approved
    const approvedPairing = await DevicePairing.findOneAndUpdate(
      {
        pairingId,
        status: "pending",
        expiresAt: { $gt: now },
      },
      {
        $set: {
          status: "approved",
          approvedByUserId: session.user.id,
          approvedByDeviceId: verifiedApprovingDeviceId,
          transferToken,
        },
      },
      { new: true }
    );

    if (!approvedPairing) {
      return NextResponse.json(
        { message: "Pairing session was already processed or expired" },
        { status: 409 }
      );
    }

    if (existingTargetDevice) {
      existingTargetDevice.deviceName = pairing.targetDeviceName;
      existingTargetDevice.deviceType = pairing.targetDeviceType;
      existingTargetDevice.publicKey = keyValidation.jwkStr;
      existingTargetDevice.fingerprint = keyValidation.fingerprint;
      existingTargetDevice.isVerified = true;
      existingTargetDevice.verifiedByDeviceId = verifiedApprovingDeviceId;
      existingTargetDevice.lastActiveAt = new Date();
      await existingTargetDevice.save();
    } else {
      await Device.create({
        userId: session.user.id,
        deviceId: pairing.targetDeviceId,
        deviceName: pairing.targetDeviceName,
        deviceType: pairing.targetDeviceType,
        publicKey: keyValidation.jwkStr,
        fingerprint: keyValidation.fingerprint,
        isVerified: true,
        verifiedByDeviceId: verifiedApprovingDeviceId,
        isRevoked: false,
        lastActiveAt: new Date(),
      });
    }

    return NextResponse.json(
      {
        success: true,
        message: "Device approved and linked successfully",
        deviceId: pairing.targetDeviceId,
        targetDeviceName: pairing.targetDeviceName,
        targetFingerprint: pairing.targetFingerprint,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Failed to approve device pairing:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

