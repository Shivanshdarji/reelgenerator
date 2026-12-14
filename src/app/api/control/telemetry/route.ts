import { NextRequest, NextResponse } from "next/server";
import { recordDesktopTelemetry } from "@/engine/control-store";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      licenseKey?: string;
      deviceId?: string;
      appVersion?: string;
      leaseId?: string;
      recipeId?: string;
      status?: "COMPLETED" | "FAILED";
      durationSec?: number;
      renderMs?: number;
      errorMessage?: string;
    };

    if (!body.licenseKey || !body.leaseId || !body.status) {
      return NextResponse.json(
        { error: "licenseKey, leaseId, and status are required." },
        { status: 400 }
      );
    }

    await recordDesktopTelemetry({
      licenseKey: body.licenseKey,
      deviceId: body.deviceId || "unknown-device",
      appVersion: body.appVersion || "1.0.0",
      leaseId: body.leaseId,
      recipeId: body.recipeId,
      status: body.status,
      durationSec: body.durationSec,
      renderMs: body.renderMs,
      errorMessage: body.errorMessage,
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Telemetry failed." },
      { status: 500 }
    );
  }
}
