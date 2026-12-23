import { NextRequest, NextResponse } from "next/server";
import { updateUserPassword } from "@/engine/control-store";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      licenseKey?: string;
      currentPassword?: string;
      newPassword?: string;
    };

    if (!body.licenseKey?.trim() || !body.newPassword) {
      return NextResponse.json(
        { ok: false, error: "licenseKey and newPassword are required." },
        { status: 400 }
      );
    }

    const res = await updateUserPassword({
      licenseKey: body.licenseKey,
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
    });

    if (!res.ok) {
      return NextResponse.json({ ok: false, error: res.error }, { status: 400 });
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "Account update failed" },
      { status: 500 }
    );
  }
}
