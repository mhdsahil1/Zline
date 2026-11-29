import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { User } from "@/lib/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { isValidUsername, normalizeUsername } from "@/lib/username";

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const rawUsername = searchParams.get("username") || "";
    const username = normalizeUsername(rawUsername);

    const validation = isValidUsername(username);
    if (!validation.valid) {
      return NextResponse.json(
        { available: false, message: validation.error },
        { status: 400 }
      );
    }

    await connectDB();
    const session = await getServerSession(authOptions);

    const existingUser = await User.findOne({
      username: { $regex: new RegExp(`^${username}$`, "i") },
      ...(session?.user?.id ? { _id: { $ne: session.user.id } } : {}),
    }).select("_id");

    if (existingUser) {
      return NextResponse.json(
        { available: false, message: "Username is already taken" },
        { status: 200 }
      );
    }

    return NextResponse.json(
      { available: true, message: "Username is available" },
      { status: 200 }
    );
  } catch (error) {
    console.error("Username check error:", error);
    return NextResponse.json(
      { available: false, message: "Internal server error" },
      { status: 500 }
    );
  }
}
