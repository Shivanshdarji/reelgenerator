import { NextRequest, NextResponse } from "next/server";
import { resolveSupabaseLicense, verifyLicenseSession } from "@/engine/control-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Public Supabase config for the Google sign-in button (read at runtime, not baked into the build). */
export async function GET() {
  return NextResponse.json({
    supabaseUrl: process.env.SUPABASE_URL?.replace(/\/$/, "") || null,
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY || null,
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      licenseKey?: string;
      accessToken?: string;
      email?: string;
      password?: string;
      deviceId?: string;
      deviceLabel?: string;
      appVersion?: string;
    };

    if (!body.licenseKey?.trim() && !body.accessToken && (!body.email?.trim() || !body.password)) {
      return NextResponse.json(
        { authorized: false, error: "Sign in with Google or a license key." },
        { status: 400 }
      );
    }

    let licenseKey = body.licenseKey;
    if (!licenseKey?.trim() && body.accessToken) {
      licenseKey = (await resolveSupabaseLicense(body.accessToken)) ?? undefined;
      if (!licenseKey) {
        return NextResponse.json(
          { authorized: false, error: "Google sign-in could not be verified." },
          { status: 401 }
        );
      }
    }

    const result = await verifyLicenseSession({
      licenseKey,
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
