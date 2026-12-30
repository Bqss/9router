import { NextResponse } from "next/server";
import { denyUnauthenticated } from "@/dashboardGuard";
import { updateSettings } from "@/lib/localDb";

// Reset dashboard password to default by clearing the stored hash.
// Local-only (enforced by dashboardGuard), and always needs a real session or CLI token. Never returns the default literal.
export async function POST(request) {
  const denied = await denyUnauthenticated(request, { strict: true });
  if (denied) return denied;
  try {
    await updateSettings({ password: null });
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
