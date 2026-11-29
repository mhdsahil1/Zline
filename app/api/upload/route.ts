import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";

// Deprecated in Phase 3: Plaintext Base64 media uploads into MongoDB are disabled.
// Clients must encrypt media client-side and upload via /api/media/upload/* endpoints.
export async function POST() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return NextResponse.json({ message: "Unauthorized" }, { status: 401 });
  }

  return NextResponse.json(
    {
      message:
        "Plaintext Base64 uploads are disabled. Encrypt media client-side and use /api/media/upload/init.",
    },
    { status: 410 }
  );
}
