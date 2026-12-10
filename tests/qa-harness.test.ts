import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { synthesizeCafeTrackWav } from "../src/engine/builtin-audio";
import { scoreMediaAssets } from "../src/engine/media-scorer";
import { runFfmpegCommand } from "../src/engine/normalizer";
import {
  ALL_FIXTURE_SETS,
  buildSyntheticFixtureSet,
  checkRenderBudget,
  compareFramesSsim,
  extractFrameAtSec,
  measureAudioMeanVolumeDb,
  verifyBlueprintQa,
} from "../src/engine/qa-harness";
import { compileAndRenderRecipe } from "../src/engine/recipe-compiler";
import { loadAllRecipes } from "../src/engine/recipe-loader";
import { planReelFromRecipe } from "../src/engine/smart-planner";

describe("Phase 6: QA harness, fixture matrix & golden-frame SSIM", () => {
  it("passes all 60 combinations (10 recipes x 6 fixture sets) with zero QA violations", async () => {
    const { recipes, errors } = await loadAllRecipes(
      path.resolve(process.cwd(), "recipes")
    );
    expect(errors).toEqual([]);
    expect(recipes.length).toBeGreaterThanOrEqual(11);

    const beatGrid = [0.5, 1.4, 2.3, 3.2, 4.1, 5.2, 6.4, 7.8, 9.2, 10.6, 12.0];
    let checked = 0;

    for (const recipe of recipes) {
      for (const fixtureName of ALL_FIXTURE_SETS) {
        checked += 1;
        const assets = buildSyntheticFixtureSet(fixtureName);
        const blueprint = planReelFromRecipe({
          recipe,
          assets,
          brandName: "@nodoubtcafe",
          bpm: 120,
          spikesSec: beatGrid,
          beatGridSec: beatGrid,
        });

        const qa = verifyBlueprintQa({
          recipe,
          blueprint,
          uniqueSourceCount: assets.length,
          beatGridSec: beatGrid,
        });

        expect(qa.violations, `${recipe.id} x ${fixtureName}`).toEqual([]);
        expect(qa.passed).toBe(true);
      }
    }

    expect(checked).toBe(recipes.length * ALL_FIXTURE_SETS.length);
  });

  it("enforces audio loudness, golden-frame SSIM determinism, and render-time budget on a real render", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "qa-ssim-"));
    try {
      process.env.REEL_ENCODE_PRESET = "ultrafast";
      const { recipes } = await loadAllRecipes(
        path.resolve(process.cwd(), "recipes")
      );
      const recipe = recipes.find((r) => r.id === "beat-drop-montage-v1")!;
      const shortRecipe = {
        ...recipe,
        duration: { min_sec: 4, max_sec: 8, target_sec: 4.5 },
      };

      const clipA = path.join(tmp, "hero_pour.mp4");
      const clipB = path.join(tmp, "pastry_closeup.mp4");
      const audio = path.join(tmp, "track.wav");
      const out1 = path.join(tmp, "render-1.mp4");
      const out2 = path.join(tmp, "render-2.mp4");

      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=360x640:rate=30:duration=3",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          clipA,
        ],
        tmp
      );
      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "mandelbrot=size=360x640:rate=30",
          "-t",
          "3",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          clipB,
        ],
        tmp
      );
      await fs.writeFile(audio, synthesizeCafeTrackWav("indie-groove", 6));

      const scored = await scoreMediaAssets([clipA, clipB]);
      const blueprint = planReelFromRecipe({
        recipe: shortRecipe,
        assets: scored,
        brandName: "@nodoubtcafe",
        bpm: 120,
        spikesSec: [1.5, 3.0],
      });

      const r1 = await compileAndRenderRecipe({
        workDir: tmp,
        recipe: shortRecipe,
        blueprint,
        audioPath: audio,
        outputPath: out1,
      });

      // Audio loudness check
      const meanDb = await measureAudioMeanVolumeDb(out1);
      expect(meanDb).not.toBeNull();
      expect(meanDb!).toBeGreaterThan(-30);

      // Render budget check
      const budget = checkRenderBudget({
        recipe: shortRecipe,
        renderMs: r1.renderMs,
      });
      expect(budget.withinBudget, budget.message).toBe(true);

      // Deterministic golden-frame SSIM check against a second compile
      const tmp2 = await fs.mkdtemp(path.join(os.tmpdir(), "qa-ssim-2-"));
      try {
        const r2 = await compileAndRenderRecipe({
          workDir: tmp2,
          recipe: shortRecipe,
          blueprint,
          audioPath: audio,
          outputPath: out2,
        });
        expect(r2.durationSec).toBe(r1.durationSec);

        const frame1 = path.join(tmp, "f1.png");
        const frame2 = path.join(tmp, "f2.png");
        await extractFrameAtSec({ videoPath: out1, timestampSec: 1.0, outPngPath: frame1 });
        await extractFrameAtSec({ videoPath: out2, timestampSec: 1.0, outPngPath: frame2 });

        const ssim = await compareFramesSsim(frame1, frame2);
        expect(ssim).toBeGreaterThanOrEqual(0.95);
      } finally {
        await fs.rm(tmp2, { recursive: true, force: true }).catch(() => {});
      }
    } finally {
      delete process.env.REEL_ENCODE_PRESET;
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }, 60000);
});
