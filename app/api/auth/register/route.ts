import { NextResponse } from "next/dist/server/web/spec-extension/response";
import bcrypt from "bcryptjs";
import { connectDB } from "@/lib/db";
import { User } from "@/lib/models/User";
import { normalizeEmail } from "@/lib/normalizeEmail";
import { checkIpRateLimit, checkEmailRateLimit } from "@/lib/rateLimit";
import { isValidUsername, normalizeUsername } from "@/lib/username";

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email =
      typeof body.email === "string" ? normalizeEmail(body.email) : "";
    const password = typeof body.password === "string" ? body.password : "";
    const rawUsername = typeof body.username === "string" ? body.username : "";
    const username = normalizeUsername(rawUsername);

    if (!name || !email || !password || !username) {
      return NextResponse.json(
        { message: "Missing required fields" },
        { status: 400 }
      );
    }

    const usernameValidation = isValidUsername(username);
    if (!usernameValidation.valid) {
      return NextResponse.json(
        { message: usernameValidation.error },
        { status: 400 }
      );
    }

    if (password.length < 8) {
      return NextResponse.json(
        { message: "Password must be at least 8 characters" },
        { status: 400 }
      );
    }

    const ip = req.headers.get("x-forwarded-for") || req.headers.get("x-real-ip") || "unknown";
    const ipLimit = checkIpRateLimit(ip);
    if (!ipLimit.allowed) {
      return NextResponse.json(
        { message: "Too many attempts from this IP. Please try again later." },
        { status: 429 }
      );
    }

    const emailLimit = checkEmailRateLimit(email);
    if (!emailLimit.allowed) {
      return NextResponse.json(
        { message: "Too many attempts for this email. Please try again later." },
        { status: 429 }
      );
    }

    await connectDB();

    const existingEmail = await User.findOne({ email });
    if (existingEmail) {
      return NextResponse.json(
        { message: "User with this email already exists" },
        { status: 400 }
      );
    }

    const existingUsername = await User.findOne({
      username: { $regex: new RegExp(`^${username}$`, "i") },
    });
    if (existingUsername) {
      return NextResponse.json(
        { message: "Username is already taken" },
        { status: 400 }
      );
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const image = typeof body.image === "string" ? body.image : undefined;

    await User.create({
      name,
      email,
      username,
      password: hashedPassword,
      image,
      authProviders: ["credentials"],
    });

    return NextResponse.json(
      { message: "User registered successfully" },
      { status: 201 }
    );
  } catch (error) {
    console.error("Registration error:", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
