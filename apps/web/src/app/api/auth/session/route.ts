import { NextResponse } from "next/server";
import { currentUser, signOut } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Who am I? Used by the shelf and the nav. */
export async function GET(): Promise<NextResponse> {
  const user = await currentUser();
  return NextResponse.json(
    { email: user?.email ?? null },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export async function DELETE(): Promise<NextResponse> {
  await signOut();
  return new NextResponse(null, { status: 204 });
}
