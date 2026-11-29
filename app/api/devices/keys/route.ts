import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { Chat } from "@/lib/models/Chat";
import { Device } from "@/lib/models/Device";
import { User } from "@/lib/models/User";
import { UserKey } from "@/lib/models/UserKey";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { isValidObjectId } from "@/lib/security";
import mongoose from "mongoose";

export const dynamic = "force-dynamic";

const MAX_TARGET_USERS = 100;

// GET /api/devices/keys?userIds=id1,id2 OR ?userId=id (&optional chatId=...)
// Returns only active, verified, non-revoked devices for users sharing a valid chat with the requester.
export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("device-keys-get", session.user.id, 60, 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many key requests" }, { status: 429 });
    }

    const { searchParams } = new URL(req.url);
    const userIdParam = searchParams.get("userId");
    const userIdsParam = searchParams.get("userIds");
    const chatIdParam = searchParams.get("chatId");

    if (chatIdParam && !isValidObjectId(chatIdParam)) {
      return NextResponse.json({ message: "Invalid chatId" }, { status: 400 });
    }

    const rawTargets: string[] = [];
    if (userIdParam) rawTargets.push(userIdParam.trim());
    if (userIdsParam) {
      rawTargets.push(...userIdsParam.split(",").map((s) => s.trim()).filter(Boolean));
    }

    for (const id of rawTargets) {
      if (!isValidObjectId(id)) {
        return NextResponse.json({ message: "Invalid target userId" }, { status: 400 });
      }
    }

    const uniqueTargets = Array.from(new Set(rawTargets));
    if (uniqueTargets.length > MAX_TARGET_USERS) {
      return NextResponse.json({ message: "Too many requested users" }, { status: 400 });
    }

    // Always include current user so sender can wrap keys for their own verified devices
    if (!uniqueTargets.includes(session.user.id)) {
      uniqueTargets.push(session.user.id);
    }

    await connectDB();

    const requester = await User.findById(session.user.id).select("deleted blockedUsers").lean();
    if (!requester || requester.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    // Verify shared chat membership for every target other than the requester themselves
    const externalTargetIds = uniqueTargets.filter((id) => id !== session.user.id);
    if (externalTargetIds.length > 0) {
      if (chatIdParam) {
        const sharedChat = await Chat.findOne({
          _id: chatIdParam,
          users: session.user.id,
          status: { $ne: "declined" },
        }).select("users isGroup").lean();

        if (!sharedChat) {
          return NextResponse.json(
            { message: "Access denied: chat not found or unavailable" },
            { status: 403 }
          );
        }

        const memberSet = new Set(sharedChat.users.map((u: any) => u.toString()));
        for (const extId of externalTargetIds) {
          if (!memberSet.has(extId)) {
            return NextResponse.json(
              { message: "Access denied: user is not a member of this chat" },
              { status: 403 }
            );
          }
        }
      } else {
        const sharedChats = await Chat.find({
          users: session.user.id,
          status: { $ne: "declined" },
        }).select("users isGroup").lean();

        for (const extId of externalTargetIds) {
          const hasShared = sharedChats.some((c) =>
            c.users.some((u: any) => u.toString() === extId)
          );
          if (!hasShared) {
            return NextResponse.json(
              { message: "Access denied: no shared chat with requested user" },
              { status: 403 }
            );
          }
        }
      }
    }

    // Exclude soft-deleted users from device key distribution
    const targetObjectIds = uniqueTargets.map((id) => new mongoose.Types.ObjectId(id));
    const activeUsers = await User.find({
      _id: { $in: targetObjectIds },
      deleted: { $ne: true },
    }).select("_id").lean();

    const validObjectIds = activeUsers.map((u) => u._id);

    // 1. Fetch strictly VERIFIED and NON-REVOKED devices
    const devices = await Device.find({
      userId: { $in: validObjectIds },
      isVerified: true,
      isRevoked: false,
    })
      .select("userId deviceId deviceName deviceType publicKey fingerprint isVerified lastActiveAt")
      .lean();

    // 2. Legacy v2.0 fallback ONLY for users who have zero records in the Device collection
    const registeredUserIds = await Device.distinct("userId", {
      userId: { $in: validObjectIds },
    });
    const registeredSet = new Set(registeredUserIds.map((id: any) => id.toString()));
    const legacyCandidateIds = validObjectIds.filter(
      (id) => !registeredSet.has(id.toString())
    );

    if (legacyCandidateIds.length > 0) {
      const legacyKeys = await UserKey.find({ userId: { $in: legacyCandidateIds } }).lean();
      for (const lk of legacyKeys) {
        devices.push({
          userId: lk.userId,
          deviceId: `legacy_${lk.userId.toString()}`,
          deviceName: "Legacy Client",
          deviceType: "browser",
          publicKey: lk.publicKey,
          fingerprint: "LEGACY_V2_KEY",
          isVerified: true,
          lastActiveAt: lk.updatedAt || new Date(),
        } as any);
      }
    }

    return NextResponse.json({ devices }, { status: 200 });
  } catch (error) {
    console.error("Failed to fetch device keys:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}

