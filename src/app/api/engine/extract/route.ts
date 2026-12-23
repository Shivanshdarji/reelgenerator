import { NextResponse } from "next/server";
import path from "node:path";
import fs from "node:fs/promises";
import { extractBlueprint } from "@/engine/blueprint-extractor";

export const maxDuration = 120;

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const videoPath = (body.videoPath ?? "").trim();
    const recipeId = (body.recipeId ?? "").trim() || undefined;

    if (!videoPath) {
      return NextResponse.json({ error: "videoPath required" }, { status: 400 });
    }

    // Validate file exists
    try {
      await fs.access(videoPath);
    } catch {
      return NextResponse.json(
        { error: `Video not found: ${videoPath}` },
        { status: 400 }
      );
    }

    const outputDir = path.join(
      process.cwd(),
      "storage",
      "blueprints",
      `bp_${Date.now()}`
    );

    const result = await extractBlueprint({
      videoPath,
      outputDir,
      recipeId,
    });

    // Copy recipe to recipes folder for immediate use
    const recipesDir = path.join(process.cwd(), "recipes");
    await fs.mkdir(recipesDir, { recursive: true });
    const recipeDest = path.join(recipesDir, `${result.recipeId}.json`);
    await fs.writeFile(
      recipeDest,
      JSON.stringify(result.recipe, null, 2),
      "utf8"
    );

    return NextResponse.json({
      recipeId: result.recipeId,
      recipePath: recipeDest,
      audioPath: result.audioPath,
      summary: result.summary,
      cuts: result.cuts.length,
      pacing: result.pacing,
      beatSync: result.audio
        ? {
            bpm: result.audio.bpm,
            spikes: result.audio.spikesSec.length,
            beatGrid: result.audio.beatGridSec.length,
          }
        : null,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
