import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getRecipeHealthReport } from "@/engine/recipe-telemetry";
import {
  ingestReferenceReelStructure,
  listDraftRecipes,
} from "@/engine/trend-ingestor";
import { CURATED_OFFICIAL_TREND_SOURCES } from "@/engine/trend-research";

export const runtime = "nodejs";

export async function GET() {
  const [drafts, healthReport] = await Promise.all([
    listDraftRecipes(),
    getRecipeHealthReport(),
  ]);
  return NextResponse.json({
    drafts,
    recipeHealth: healthReport,
    curatedOfficialSources: CURATED_OFFICIAL_TREND_SOURCES,
  });
}

export async function POST(req: NextRequest) {
  let tmpDir: string | null = null;
  try {
    const form = await req.formData();
    const file = form.get("referenceVideo");
    if (!(file instanceof File) || file.size === 0) {
      return NextResponse.json(
        { error: "Upload a referenceVideo file (MP4/MOV)." },
        { status: 400 }
      );
    }

    const trendName = String(form.get("trendName") || "").trim();
    if (!trendName) {
      return NextResponse.json(
        { error: "trendName is required." },
        { status: 400 }
      );
    }

    const lifespanRaw = String(form.get("lifespan") || "flash");
    const lifespan =
      lifespanRaw === "evergreen" || lifespanRaw === "seasonal"
        ? lifespanRaw
        : "flash";
    const sourceReferenceUrl =
      String(form.get("sourceReferenceUrl") || "").trim() || null;

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "trend-ref-"));
    const ext = path.extname(file.name) || ".mp4";
    const refPath = path.join(tmpDir, `reference${ext}`);
    await fs.writeFile(refPath, Buffer.from(await file.arrayBuffer()));

    const { draft } = await ingestReferenceReelStructure({
      referenceVideoPath: refPath,
      trendName,
      lifespan,
      sourceReferenceUrl,
    });

    return NextResponse.json({ draft }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Could not ingest reference reel.",
      },
      { status: 500 }
    );
  } finally {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
