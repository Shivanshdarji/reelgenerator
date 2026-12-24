import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeAudioSpikes } from "./audio-analyzer";
import { scoreMediaAssets, type ScoredMediaAsset } from "./media-scorer";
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
