import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { synthesizeCafeTrackWav } from "../src/engine/builtin-audio";
import { runFfmpegCommand } from "../src/engine/normalizer";
import {
  getRecipeHealthReport,
  recordRecipeTelemetry,
} from "../src/engine/recipe-telemetry";
import {
  approveDraftRecipe,
  ingestReferenceReelStructure,
  listDraftRecipes,
} from "../src/engine/trend-ingestor";
import { CURATED_OFFICIAL_TREND_SOURCES } from "../src/engine/trend-research";

describe("Phase 5: Trend ingestion pipeline, approval gate & telemetry", () => {
  it("extracts structure-only DRAFT recipe from reference reel and gates promotion behind approval", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "phase5-ingest-"));
    const draftsDir = path.join(tmp, "drafts");
    const recipesDir = path.join(tmp, "recipes");

    try {
      const refVideo = path.join(tmp, "reference.mp4");
      const refAudio = path.join(tmp, "ref.wav");
      await fs.writeFile(refAudio, synthesizeCafeTrackWav("indie-groove", 5));

      // Create a 4.5s reference video with distinct visual scene changes at ~1.5s and ~3.0s
      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=360x640:rate=30:duration=1.5",
          "-f",
          "lavfi",
          "-i",
          "color=c=blue:size=360x640:rate=30:duration=1.5",
          "-f",
          "lavfi",
          "-i",
          "mandelbrot=size=360x640:rate=30",
          "-i",
          refAudio,
          "-filter_complex",
          "[2:v]trim=duration=1.5,setpts=PTS-STARTPTS[v2];[0:v][1:v][v2]concat=n=3:v=1:a=0[vout]",
          "-map",
          "[vout]",
          "-map",
          "3:a",
          "-shortest",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          refVideo,
        ],
        tmp
      );

      const { draftPath, draft } = await ingestReferenceReelStructure({
        referenceVideoPath: refVideo,
        trendName: "Evening Espresso Drop",
        lifespan: "flash",
        sourceReferenceUrl: "https://creators.instagram.com/",
        draftsDir,
      });

      expect(draft.status).toBe("DRAFT");
      expect(draft.structure.durationSec).toBeGreaterThanOrEqual(4.0);
      expect(draft.structure.cutTimestampsSec.length).toBeGreaterThanOrEqual(2);
      expect(draft.structure.bpm).toBeGreaterThanOrEqual(80);

      // Ensure no reference footage/audio path leaked into the recipe JSON
      const serialized = JSON.stringify(draft.recipe);
      expect(serialized).not.toContain("reference.mp4");
      expect(serialized).not.toContain("ref.wav");

      // Draft exists in draftsDir, NOT yet in live recipesDir
      const drafts = await listDraftRecipes(draftsDir);
      expect(drafts).toHaveLength(1);
      await expect(fs.stat(draftPath)).resolves.toBeDefined();

      // Human approval gate promotes draft -> live recipe JSON
      const promoted = await approveDraftRecipe({
        recipeId: draft.recipe.id,
        draftsDir,
        recipesDir,
      });
      expect(promoted.recipe.id).toBe("evening-espresso-drop-v1");
      await expect(fs.stat(promoted.approvedPath)).resolves.toBeDefined();
      expect(await listDraftRecipes(draftsDir)).toHaveLength(0);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }, 30000);

  it("tracks usage, re-exports, and auto-flags stale recipes (> 30 days)", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "phase5-telem-"));
    try {
      const telemetryPath = path.join(tmp, "telemetry.json");
      await recordRecipeTelemetry({
        recipeId: "beat-drop-montage-v1",
        renderMs: 12000,
        isReExport: false,
        telemetryPath,
      });
      const second = await recordRecipeTelemetry({
        recipeId: "beat-drop-montage-v1",
        renderMs: 10000,
        isReExport: true,
        telemetryPath,
      });
      expect(second.renders).toBe(2);
      expect(second.reExports).toBe(1);
      expect(second.avgRenderMs).toBe(11000);

      // Check stale detection when checked 45 days in the future
      const future = new Date("2027-02-01T00:00:00Z");
      const report = await getRecipeHealthReport({
        recipesDir: path.resolve(process.cwd(), "recipes"),
        telemetryPath,
        now: future,
      });
      expect(report.length).toBeGreaterThanOrEqual(11);
      expect(report.every((r) => r.stale === true)).toBe(true);
      expect(CURATED_OFFICIAL_TREND_SOURCES.length).toBeGreaterThanOrEqual(3);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  });
});
