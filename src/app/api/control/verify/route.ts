import { NextRequest, NextResponse } from "next/server";
import { verifyLicenseSession } from "@/engine/control-store";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      licenseKey?: string;
      deviceId?: string;
      deviceLabel?: string;
      appVersion?: string;
    };

    if (!body.licenseKey?.trim()) {
      return NextResponse.json(
        { authorized: false, error: "License key is required." },
        { status: 400 }
      );
    }

    const result = await verifyLicenseSession({
      licenseKey: body.licenseKey,
      deviceId: body.deviceId || "web-browser",
      deviceLabel: body.deviceLabel || "Studio Browser",
      appVersion: body.appVersion || "1.0.0",
    });

    if (!result.authorized || !result.user) {
      return NextResponse.json(
        {
          authorized: false,
          error: result.error || "License verification failed.",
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
        plan: result.user.plan,
        monthlyLimit: result.user.monthlyLimit,
        usedThisMonth: result.user.usedThisMonth,
        status: result.user.status,
      },
      versionPolicy: result.versionPolicy,
    });
  } catch (err) {
    return NextResponse.json(
      {
        authorized: false,
        error: err instanceof Error ? err.message : "Failed to verify license",
      },
      { status: 500 }
    );
  }
}
