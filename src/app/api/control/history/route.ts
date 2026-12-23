import { NextRequest, NextResponse } from "next/server";
import { listReelHistory, recordReelHistory } from "@/engine/db";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const licenseKey = req.nextUrl.searchParams.get("licenseKey") || undefined;
  const limit = Number(req.nextUrl.searchParams.get("limit") || "50");
  const history = await listReelHistory({ licenseKey, limit });
  return NextResponse.json({ history });
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      userId?: string;
      userEmail?: string;
      licenseKey?: string;
      recipeId?: string;
      templateName?: string;
      brandName?: string;
      hook?: string;
      cta?: string;
      outputPath?: string;
      status?: "COMPLETED" | "FAILED";
      durationSec?: number;
      renderMs?: number;
      errorMessage?: string;
    };

    const item = await recordReelHistory({
      userId: body.userId || "unknown",
      userEmail: body.userEmail || "unknown",
      licenseKey: (body.licenseKey || "").trim().toUpperCase(),
      recipeId: body.recipeId || "auto",
      templateName: body.templateName || body.recipeId || "Custom Reel",
      brandName: body.brandName || "",
      hook: body.hook || "",
      cta: body.cta || "",
      outputPath: body.outputPath || "",
      status: body.status === "FAILED" ? "FAILED" : "COMPLETED",
      durationSec: Number(body.durationSec) || 0,
      renderMs: Number(body.renderMs) || 0,
      errorMessage: body.errorMessage,
    });

    return NextResponse.json({ item }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save history" },
      { status: 500 }
    );
  }
}
