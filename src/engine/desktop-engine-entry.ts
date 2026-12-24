import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeAudioSpikes } from "./audio-analyzer";
import { scoreMediaAssets, type ScoredMediaAsset } from "./media-scorer";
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
  const thumbs: Array<{ index: number; b64: string }> = [];
  try {
    const limit = Math.min(15, assets.length);
    for (let i = 0; i < limit; i++) {
      const a = assets[i];
      const outJpg = path.join(workDir, `t-${i}.jpg`);
      try {
        if (a.isImage) {
          await runFfmpegCommand(
            ["-y", "-v", "error", "-i", a.filePath, "-frames:v", "1", "-vf", "scale=180:-1", outJpg],
            workDir
          );
        } else {
          const mid = Math.max(0.1, Math.min(a.durationSec - 0.1, a.durationSec * 0.4));
          await runFfmpegCommand(
            ["-y", "-v", "error", "-ss", mid.toFixed(2), "-i", a.filePath, "-frames:v", "1", "-vf", "scale=180:-1", outJpg],
            workDir
          );
        }
        const b64 = (await fs.readFile(outJpg)).toString("base64");
        thumbs.push({ index: a.index, b64 });
      } catch {
        // skip unreadable thumbnail
      }
    }
    return thumbs;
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
