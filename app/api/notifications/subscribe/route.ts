import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { PushSubscription } from "@/lib/models/PushSubscription";
import { User } from "@/lib/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { isSafeHttpsPushEndpoint } from "@/lib/security";

const BASE64_URL_REGEX = /^[A-Za-z0-9+/_=-]+$/;

// POST: Save or update subscription
export async function POST(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("push-sub", session.user.id, 20, 10 * 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many subscription requests" }, { status: 429 });
    }

    const body = await req.json().catch(() => null);
    const endpoint = body?.endpoint;
    const keys = body?.keys;

    if (
      !isSafeHttpsPushEndpoint(endpoint) ||
      !keys ||
      typeof keys !== "object" ||
      typeof keys.p256dh !== "string" ||
      typeof keys.auth !== "string" ||
      keys.p256dh.length < 20 ||
      keys.p256dh.length > 256 ||
      keys.auth.length < 10 ||
      keys.auth.length > 128 ||
      !BASE64_URL_REGEX.test(keys.p256dh) ||
      !BASE64_URL_REGEX.test(keys.auth)
    ) {
      return NextResponse.json(
        { message: "Invalid subscription payload" },
        { status: 400 }
      );
    }

    await connectDB();

    const user = await User.findById(session.user.id).select("deleted").lean();
    if (!user || user.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    // Store or update subscription cleanly scoped to verified endpoint & validated keys
    await PushSubscription.findOneAndUpdate(
      { endpoint },
      {
        userId: session.user.id,
        endpoint,
        keys: {
          p256dh: keys.p256dh,
          auth: keys.auth,
        },
      },
      { upsert: true, new: true }
    );

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    console.error("Failed to subscribe push notification:", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}

// DELETE: Remove subscription
export async function DELETE(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    const endpoint = body?.endpoint;

    if (typeof endpoint !== "string" || !endpoint || endpoint.length > 2048) {
      return NextResponse.json(
        { message: "Endpoint is required" },
        { status: 400 }
      );
    }

    await connectDB();

    await PushSubscription.deleteOne({ endpoint, userId: session.user.id });

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    console.error("Failed to unsubscribe push notification:", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
