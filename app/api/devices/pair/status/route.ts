import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { DevicePairing } from "@/lib/models/DevicePairing";
import { checkSlidingWindowRateLimit, extractClientIp } from "@/lib/rateLimit";
import { isValidPairingId, timingSafeEqualStrings } from "@/lib/security";

export const dynamic = "force-dynamic";

// GET /api/devices/pair/status?pairingId=... (requires x-pairing-challenge header)
export async function GET(req: Request) {
  try {
    const ip = extractClientIp(req);
    const ipLimit = checkSlidingWindowRateLimit("pair-status-ip", ip, 120, 60 * 1000);
    if (!ipLimit.allowed) {
      return NextResponse.json({ message: "Too many requests" }, { status: 429 });
    }

    const { searchParams } = new URL(req.url);
    const pairingId = searchParams.get("pairingId");
    const challenge =
      req.headers.get("x-pairing-challenge") || searchParams.get("challenge");

    if (!isValidPairingId(pairingId)) {
      return NextResponse.json({ message: "Valid pairingId is required" }, { status: 400 });
    }

    if (!challenge || typeof challenge !== "string" || challenge.length < 16) {
      return NextResponse.json(
        { message: "Pairing challenge proof is required" },
        { status: 401 }
      );
    }

    const pairingLimit = checkSlidingWindowRateLimit("pair-status-id", pairingId, 90, 60 * 1000);
    if (!pairingLimit.allowed) {
      return NextResponse.json({ message: "Too many status checks" }, { status: 429 });
    }

    await connectDB();

    const pairing = await DevicePairing.findOne({ pairingId }).lean();
    if (!pairing) {
      return NextResponse.json({ message: "Pairing session not found or expired" }, { status: 404 });
    }

    // Constant-time challenge verification ensures only the pairing initiator can read status/token
    if (!timingSafeEqualStrings(challenge, pairing.challenge)) {
      return NextResponse.json({ message: "Invalid pairing challenge" }, { status: 403 });
    }

    if (pairing.status === "pending" && new Date(pairing.expiresAt) < new Date()) {
      await DevicePairing.updateOne({ pairingId }, { $set: { status: "expired" } });
      return NextResponse.json({ status: "expired" }, { status: 200 });
    }

    if (pairing.status === "consumed") {
      return NextResponse.json(
        { status: "consumed", deviceId: pairing.targetDeviceId },
        { status: 200 }
      );
    }

    return NextResponse.json(
      {
        status: pairing.status,
        transferToken: pairing.status === "approved" ? pairing.transferToken : undefined,
        deviceId: pairing.targetDeviceId,
        approvedByUserId:
          pairing.status === "approved" && pairing.approvedByUserId
            ? pairing.approvedByUserId.toString()
            : undefined,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Failed to check pairing status:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

