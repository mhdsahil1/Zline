import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Chat } from "@/lib/models/Chat";
import { UserKey } from "@/lib/models/UserKey";
import { Device } from "@/lib/models/Device";
import { User } from "@/lib/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { isValidObjectId, validatePublicRsaJwk } from "@/lib/security";

// GET: Fetch public key of a user (requires shared chat membership unless querying self)
export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("keys-get", session.user.id, 60, 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many requests" }, { status: 429 });
    }

    const { searchParams } = new URL(req.url);
    const userId = searchParams.get("userId");

    if (!isValidObjectId(userId)) {
      return NextResponse.json({ message: "Valid userId is required" }, { status: 400 });
    }

    await connectDB();

    if (userId !== session.user.id) {
      const hasShared = await Chat.exists({
        users: { $all: [session.user.id, userId] },
        status: { $ne: "declined" },
      });
      if (!hasShared) {
        return NextResponse.json({ message: "Access denied" }, { status: 403 });
      }
    }

    const targetUser = await User.findById(userId).select("deleted").lean();
    if (!targetUser || targetUser.deleted) {
      return NextResponse.json({ message: "Public key not found" }, { status: 404 });
    }

    const userKey = await UserKey.findOne({ userId });
    if (!userKey) {
      return NextResponse.json({ message: "Public key not found" }, { status: 404 });
    }

    return NextResponse.json({ publicKey: userKey.publicKey }, { status: 200 });
  } catch (error) {
    console.error("Failed to fetch public key:", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}

// POST: Upload/Update public key
export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("keys-post", session.user.id, 20, 10 * 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many requests" }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    const keyValidation = await validatePublicRsaJwk(body?.publicKey);
    if (!keyValidation.valid) {
      return NextResponse.json({ message: keyValidation.error }, { status: 400 });
    }

    await connectDB();

    const user = await User.findById(session.user.id).select("deleted").lean();
    if (!user || user.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    await UserKey.findOneAndUpdate(
      { userId: session.user.id },
      { userId: session.user.id, publicKey: keyValidation.jwkStr },
      { upsert: true, new: true }
    );

    // Sync into Device collection if no device exists at all for this user
    const anyExistingDevice = await Device.exists({ userId: session.user.id });
    if (!anyExistingDevice) {
      await Device.create({
        userId: session.user.id,
        deviceId: `dev_primary_${session.user.id}`,
        deviceName: "Primary Device",
        deviceType: "browser",
        publicKey: keyValidation.jwkStr,
        fingerprint: keyValidation.fingerprint,
        isVerified: true,
        lastActiveAt: new Date(),
      });
    }

    return NextResponse.json({ success: true, fingerprint: keyValidation.fingerprint }, { status: 200 });
  } catch (error) {
    console.error("Failed to save public key:", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
