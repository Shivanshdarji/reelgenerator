import { NextRequest, NextResponse } from "next/server";
import {
  createControlledUser,
  readControlDb,
  updateControlledUser,
  updateVersionPolicy,
  type AccountStatus,
} from "@/engine/control-store";

export const runtime = "nodejs";

function checkAdminAuth(req: NextRequest): boolean {
  const configured = process.env.ADMIN_CONTROL_SECRET;
  if (!configured) return true; // Local dev fallback when secret not set
  return req.headers.get("x-admin-secret") === configured;
}

export async function GET(req: NextRequest) {
  if (!checkAdminAuth(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const db = await readControlDb();
  return NextResponse.json(db);
}

export async function POST(req: NextRequest) {
  if (!checkAdminAuth(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = (await req.json()) as {
    action?: "create_user" | "update_version_policy";
    name?: string;
    email?: string;
    password?: string;
    plan?: "starter" | "pro" | "agency";
    monthlyLimit?: number;
    maxDevices?: number;
    latestVersion?: string;
    minSupportedVersion?: string;
    downloadUrl?: string;
  };

  if (body.action === "update_version_policy") {
    const policy = await updateVersionPolicy({
      latestVersion: body.latestVersion,
      minSupportedVersion: body.minSupportedVersion,
      downloadUrl: body.downloadUrl,
    });
    return NextResponse.json({ versionPolicy: policy });
  }

  if (!body.name || !body.email) {
    return NextResponse.json(
      { error: "name and email are required." },
      { status: 400 }
    );
  }

  const user = await createControlledUser({
    name: body.name,
    email: body.email,
    password: body.password,
    plan: body.plan,
    monthlyLimit: body.monthlyLimit,
    maxDevices: body.maxDevices,
  });
  return NextResponse.json({ user }, { status: 201 });
}

export async function PATCH(req: NextRequest) {
  if (!checkAdminAuth(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = (await req.json()) as {
    userId?: string;
    status?: AccountStatus;
    monthlyLimit?: number;
    usedThisMonth?: number;
    maxDevices?: number;
    clearDevices?: boolean;
  };
  if (!body.userId) {
    return NextResponse.json({ error: "userId is required." }, { status: 400 });
  }

  const updated = await updateControlledUser({
    userId: body.userId,
    status: body.status,
    monthlyLimit: body.monthlyLimit,
    usedThisMonth: body.usedThisMonth,
    maxDevices: body.maxDevices,
    clearDevices: body.clearDevices,
  });

  if (!updated) {
    return NextResponse.json({ error: "User not found." }, { status: 404 });
  }

  return NextResponse.json({ user: updated });
}
