import { NextResponse } from "next/dist/server/web/spec-extension/response";
import { connectDB } from "@/lib/db";
import { User } from "@/lib/models/User";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { normalizeUsername } from "@/lib/username";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const search = searchParams.get("search");

    // Privacy-first: Never return a global directory of all users.
    // Users can ONLY be found if the exact or prefix @username is known.
    if (!search || !search.trim()) {
      return NextResponse.json([], { status: 200 });
    }

    const cleanedSearch = normalizeUsername(search);
    if (cleanedSearch.length < 2) {
      return NextResponse.json([], { status: 200 });
    }

    await connectDB();

    const safeSearch = cleanedSearch.substring(0, 50).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&");

    // Strictly search by username handle only. Never search by name or email.
    const query: any = {
      _id: { $ne: session.user.id },
      deleted: { $ne: true },
      username: { $regex: `^${safeSearch}`, $options: "i" },
    };

    // Strictly omit email, password, and settings from discovery results
    const users = await User.find(query)
      .select("_id name username image isOnline lastSeen")
      .limit(15)
      .lean();

    return NextResponse.json(users, { status: 200 });
  } catch (error) {
    console.error("Failed to fetch users", error);
    return NextResponse.json(
      { message: "Internal server error" },
      { status: 500 }
    );
  }
}
