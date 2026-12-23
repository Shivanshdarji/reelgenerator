import { NextRequest, NextResponse } from "next/server";
import { verifyLicenseSession } from "@/engine/control-store";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      licenseKey?: string;
      email?: string;
      password?: string;
      deviceId?: string;
      deviceLabel?: string;
      appVersion?: string;
    };

    if (!body.licenseKey?.trim() && (!body.email?.trim() || !body.password)) {
      return NextResponse.json(
        { authorized: false, error: "Enter a license key or email & password." },
        { status: 400 }
      );
    }

    const result = await verifyLicenseSession({
      licenseKey: body.licenseKey,
      email: body.email,
      password: body.password,
      deviceId: body.deviceId || "web-browser",
      deviceLabel: body.deviceLabel || "Studio Browser",
      appVersion: body.appVersion || "1.0.0",
    });

    if (!result.authorized || !result.user) {
      return NextResponse.json(
        {
          authorized: false,
          error: result.error || "Authentication failed.",
          updateRequired: result.updateRequired,
          versionPolicy: result.versionPolicy,
        },
        { status: result.httpStatus }
      );
    }

    return NextResponse.json({
      authorized: true,
      user: {
        name: result.user.name,
        email: result.user.email,
        licenseKey: result.user.licenseKey,
        plan: result.user.plan,
        monthlyLimit: result.user.monthlyLimit,
        usedThisMonth: result.user.usedThisMonth,
        maxDevices: result.user.maxDevices,
        devices: result.user.devices,
        hasPassword: Boolean(result.user.passwordHash),
        status: result.user.status,
      },
      versionPolicy: result.versionPolicy,
    });
  } catch (err) {
    return NextResponse.json(
      {
        authorized: false,
        error: err instanceof Error ? err.message : "Failed to verify session",
      },
      { status: 500 }
    );
  }
}
