import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeAudioSpikes } from "./audio-analyzer";
import { candidateTimes, scoreMediaAssets, type ScoredMediaAsset } from "./media-scorer";
import { bestWindow } from "./moment-analyzer";
import { runFfmpegCommand } from "./normalizer";
import { compileAndRenderRecipe } from "./recipe-compiler";
import type { Recipe } from "./recipe-schema";
import type { PlannedReelBlueprint } from "./smart-planner";

export async function analyzeLocalAudio(audioPath: string | null) {
  if (!audioPath) return null;
  return analyzeAudioSpikes(audioPath, 25);
}

export async function scoreLocalMedia(filePaths: string[]): Promise<ScoredMediaAsset[]> {
  return scoreMediaAssets(filePaths);
}

export async function extractLocalThumbnails(
  assets: ScoredMediaAsset[]
): Promise<Array<{ index: number; b64: string }>> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "appdice-thumbs-"));
  try {
    // Strongest footage first, so a server that reads only part of the list still sees the likely picks
    const steadiness = (a: ScoredMediaAsset) => bestWindow(a.moments, Math.min(1.5, a.durationSec * 0.6), a.durationSec)?.score ?? 0.5;
    const ranked = [...assets].sort((x, y) => steadiness(y) - steadiness(x)).slice(0, 40);
    const thumbs = new Array<{ index: number; b64: string } | undefined>(ranked.length);
    const grab = async (i: number) => {
      const a = ranked[i];
      const outJpg = path.join(workDir, `t-${i}.jpg`);
      try {
        if (a.isImage) {
          await runFfmpegCommand(
            ["-y", "-v", "error", "-i", a.filePath, "-frames:v", "1", "-vf", "scale=180:-1", outJpg],
            workDir
          );
        } else {
          const [mid] = candidateTimes(a, 1);
          await runFfmpegCommand(
            ["-y", "-v", "error", "-ss", mid.toFixed(2), "-i", a.filePath, "-frames:v", "1", "-vf", "scale=180:-1", outJpg],
            workDir
          );
        }
        const b64 = (await fs.readFile(outJpg)).toString("base64");
        thumbs[i] = { index: a.index, b64 };
      } catch {
        // skip unreadable thumbnail
      }
    };
    let next = 0;
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        while (next < ranked.length) await grab(next++);
      })
    );
    return thumbs.filter((t) => t !== undefined);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function compileAndRenderLocalReel(params: {
  recipe: Recipe;
  blueprint: PlannedReelBlueprint;
  audioPath: string | null;
  outputPath: string;
  onProgress?: (progress: number, stage: string) => void | Promise<void>;
}) {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "appdice-compile-"));
  try {
    return await compileAndRenderRecipe({
      workDir,
      recipe: params.recipe,
      blueprint: params.blueprint,
      audioPath: params.audioPath,
      outputPath: params.outputPath,
      onProgress: params.onProgress,
    });
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}
