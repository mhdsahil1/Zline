import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { connectDB } from "@/lib/db";
import { User } from "@/lib/models/User";
import { checkSlidingWindowRateLimit } from "@/lib/rateLimit";
import { requireNextAuthSecret } from "@/lib/security";
import crypto from "crypto";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const rateLimit = checkSlidingWindowRateLimit("socket-token", session.user.id, 60, 60 * 1000);
    if (!rateLimit.allowed) {
      return NextResponse.json({ message: "Too many socket token requests" }, { status: 429 });
    }

    const secret = requireNextAuthSecret();

    await connectDB();
    const user = await User.findById(session.user.id).select("deleted").lean();
    if (!user || user.deleted) {
      return NextResponse.json({ message: "Account unavailable" }, { status: 403 });
    }

    const userId = session.user.id;
    const timestamp = Date.now().toString();
    const data = `${userId}:${timestamp}`;

    const signature = crypto
      .createHmac("sha256", secret)
      .update(data)
      .digest("hex");

    const token = `${userId}.${timestamp}.${signature}`;

    return NextResponse.json({ token }, { status: 200 });
  } catch (error) {
    console.error("Socket token generation error:", error);
    return NextResponse.json({ message: "Internal server error" }, { status: 500 });
  }
}
