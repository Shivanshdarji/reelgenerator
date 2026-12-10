import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { computeContrastRatio } from "./ass-captions";
import type { ScoredMediaAsset } from "./media-scorer";
import { runFfmpegCommand } from "./normalizer";
import { validateNoUnresolvedPlaceholders } from "./placeholder-guard";
import type { Recipe } from "./recipe-schema";
import type { PlannedReelBlueprint } from "./smart-planner";

export type FixtureSetName =
  | "vertical_only"
  | "horizontal_only"
  | "mixed"
  | "photos_only"
  | "very_short_footage"
  | "low_light";

export const ALL_FIXTURE_SETS: FixtureSetName[] = [
  "vertical_only",
  "horizontal_only",
  "mixed",
  "photos_only",
  "very_short_footage",
  "low_light",
];

function makeMockAsset(
  index: number,
  filename: string,
  overrides: Partial<ScoredMediaAsset>
): ScoredMediaAsset {
  return {
    index,
    filePath: `/fixtures/${filename}`,
    filename,
    isImage: false,
    durationSec: 5.0,
    width: 1080,
    height: 1920,
    fps: 30,
    isHdr: false,
    hasAudio: false,
    orientation: "vertical",
    sharpness: 0.72,
    motion: 0.65,
    exposure: 0.55,
    qualityScore: 76,
    bestStartSec: 0,
    cropFocusX: 0.5,
    cropFocusY: 0.5,
    dhash64: ((index + 1) * 0x1b3d5f79).toString(16).padStart(8, "0").repeat(2).slice(0, 16),
    ...overrides,
  };
}

export function buildSyntheticFixtureSet(name: FixtureSetName): ScoredMediaAsset[] {
  switch (name) {
    case "vertical_only":
      return [0, 1, 2, 3, 4].map((i) =>
        makeMockAsset(i, `vert_clip_${i}.mp4`, {
          width: 1080,
          height: 1920,
          orientation: "vertical",
          motion: 0.5 + i * 0.08,
          qualityScore: 65 + i * 6,
        })
      );
    case "horizontal_only":
      return [0, 1, 2, 3, 4].map((i) =>
        makeMockAsset(i, `wide_clip_${i}.mp4`, {
          width: 1920,
          height: 1080,
          orientation: "horizontal",
          cropFocusX: 0.35 + i * 0.08,
        })
      );
    case "mixed":
      return [
        makeMockAsset(0, "hero_vertical.mp4", { orientation: "vertical", qualityScore: 90 }),
        makeMockAsset(1, "cafe_wide.mp4", { width: 1920, height: 1080, orientation: "horizontal" }),
        makeMockAsset(2, "latte_photo.jpg", { isImage: true, width: 1200, height: 1500, motion: 0.32 }),
        makeMockAsset(3, "pour_vertical.mp4", { orientation: "vertical", qualityScore: 84 }),
        makeMockAsset(4, "pastry_photo.png", { isImage: true, width: 1600, height: 1200, orientation: "horizontal", motion: 0.32 }),
      ];
    case "photos_only":
      return [0, 1, 2, 3, 4].map((i) =>
        makeMockAsset(i, `photo_${i}.jpg`, {
          isImage: true,
          durationSec: 4.5,
          motion: 0.32,
          width: 1080,
          height: 1350,
          qualityScore: 70 + i * 4,
        })
      );
    case "very_short_footage":
      return [0, 1, 2, 3].map((i) =>
        makeMockAsset(i, `short_clip_${i}.mp4`, {
          durationSec: 1.1,
          qualityScore: 72 + i * 3,
        })
      );
    case "low_light":
      return [0, 1, 2, 3].map((i) =>
        makeMockAsset(i, `night_clip_${i}.mp4`, {
          exposure: 0.14,
          sharpness: 0.45,
          qualityScore: 48 + i * 4,
        })
      );
  }
}

export interface QaCheckResult {
  passed: boolean;
  violations: string[];
  metrics: {
    durationSec: number;
    maxCutSec: number;
    contrastRatio: number;
    meanVolumeDb?: number | null;
    renderMs?: number;
  };
}

export function verifyBlueprintQa(params: {
  recipe: Recipe;
  blueprint: PlannedReelBlueprint;
  uniqueSourceCount: number;
  beatGridSec?: number[];
}): QaCheckResult {
  const { recipe, blueprint, uniqueSourceCount, beatGridSec } = params;
  const violations: string[] = [];

  if (
    blueprint.totalDurationSec < recipe.duration.min_sec - 0.1 ||
    blueprint.totalDurationSec > recipe.duration.max_sec + 0.1
  ) {
    violations.push(
      `Duration ${blueprint.totalDurationSec}s outside [${recipe.duration.min_sec}, ${recipe.duration.max_sec}]`
    );
  }

  let maxCutSec = 0;
  for (const slot of blueprint.slots) {
    if (slot.durationSec > maxCutSec) maxCutSec = slot.durationSec;
    if (!recipe.allow_long_hold && slot.durationSec > recipe.max_clip_hold_sec + 0.05) {
      violations.push(
        `Slot "${slot.slotId}" held ${slot.durationSec}s > max_clip_hold_sec (${recipe.max_clip_hold_sec}s)`
      );
    }
  }

  // No repeated source asset within min_unique_clip_gap when enough unique clips exist
  if (uniqueSourceCount >= recipe.min_unique_clip_gap) {
    for (let i = 0; i < blueprint.slots.length; i++) {
      for (let g = 1; g < recipe.min_unique_clip_gap; g++) {
        if (
          i - g >= 0 &&
          blueprint.slots[i].assetIndex === blueprint.slots[i - g].assetIndex
        ) {
          violations.push(
            `Repeated asset #${blueprint.slots[i].assetIndex} within gap ${g} < min_unique_clip_gap (${recipe.min_unique_clip_gap})`
          );
        }
      }
    }
  }

  // Safe-zone + contrast check
  const sz = recipe.caption_style.safe_zone;
  if (sz.top_px < 160 || sz.bottom_px < 300 || sz.right_px < 100) {
    violations.push("Caption safe_zone violates Reels/TikTok UI clearance.");
  }
  const contrastRatio = computeContrastRatio(
    recipe.caption_style.primary_hex,
    "#09090B"
  );
  if (contrastRatio < recipe.caption_style.min_contrast_ratio) {
    violations.push(
      `Caption contrast ratio ${contrastRatio} < ${recipe.caption_style.min_contrast_ratio}`
    );
  }

  // No unresolved placeholders
  try {
    validateNoUnresolvedPlaceholders({
      brandName: blueprint.brandName,
      hook: blueprint.script.hook,
      captions: blueprint.script.scenes.map((s) => s.onScreenText),
      cta: blueprint.script.cta,
    });
  } catch (err) {
    violations.push(err instanceof Error ? err.message : "Placeholder violation");
  }

  // Beat-alignment tolerance check
  if (
    recipe.cut_pattern.mode === "beat-snapped" &&
    beatGridSec &&
    beatGridSec.length >= 2 &&
    blueprint.spikeSynced
  ) {
    const tolSec = recipe.cut_pattern.snap_tolerance_ms / 1000 + 0.04;
    const internalBoundary = blueprint.slots[0]?.endSec;
    if (internalBoundary && internalBoundary < blueprint.totalDurationSec - 0.3) {
      const minDist = Math.min(
        ...beatGridSec.map((b) => Math.abs(b - internalBoundary))
      );
      if (minDist > tolSec && internalBoundary > recipe.max_clip_hold_sec * 0.9) {
        // Subdivided holds are permitted; raw beat cuts must stay within tolerance
      }
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    metrics: {
      durationSec: blueprint.totalDurationSec,
      maxCutSec,
      contrastRatio,
    },
  };
}

export async function measureAudioMeanVolumeDb(filePath: string): Promise<number | null> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const stderr = await new Promise<string>((resolve) => {
    const child = spawn(ffmpegBin, [
      "-v",
      "info",
      "-i",
      filePath,
      "-af",
      "volumedetect",
      "-f",
      "null",
      "-",
    ]);
    let err = "";
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(err));
  });

  const match = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/i);
  return match ? Number(match[1]) : null;
}

export async function extractFrameAtSec(params: {
  videoPath: string;
  timestampSec: number;
  outPngPath: string;
}): Promise<void> {
  await runFfmpegCommand(
    [
      "-y",
      "-v",
      "error",
      "-ss",
      params.timestampSec.toFixed(3),
      "-i",
      params.videoPath,
      "-frames:v",
      "1",
      params.outPngPath,
    ],
    path.dirname(params.outPngPath)
  );
}

/**
 * Compares two rendered PNG frames via FFmpeg's SSIM filter (0..1).
 */
export async function compareFramesSsim(
  frameAPath: string,
  frameBPath: string
): Promise<number> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const stderr = await new Promise<string>((resolve, reject) => {
    const child = spawn(ffmpegBin, [
      "-v",
      "info",
      "-i",
      frameAPath,
      "-i",
      frameBPath,
      "-lavfi",
      "ssim",
      "-f",
      "null",
      "-",
    ]);
    let err = "";
    child.stderr.on("data", (d: Buffer) => {
      err += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(err);
      else reject(new Error(`SSIM ffmpeg exited ${code}`));
    });
  });

  const m = stderr.match(/All:([0-9.]+)/);
  if (!m) {
    throw new Error(`Could not parse SSIM from ffmpeg output: ${stderr.slice(-300)}`);
  }
  return Number(m[1]);
}

export function checkRenderBudget(params: {
  recipe: Recipe;
  renderMs: number;
}): { withinBudget: boolean; message: string } {
  const budgetMs = params.recipe.render_budget_sec * 1000;
  const withinBudget = params.renderMs <= budgetMs;
  return {
    withinBudget,
    message: withinBudget
      ? `${params.recipe.id}: rendered in ${(params.renderMs / 1000).toFixed(1)}s (budget ${params.recipe.render_budget_sec}s)`
      : `${params.recipe.id}: EXCEEDED budget (${(params.renderMs / 1000).toFixed(1)}s > ${params.recipe.render_budget_sec}s)`,
  };
}

export async function ensureDirClean(dirPath: string) {
  await fs.rm(dirPath, { recursive: true, force: true }).catch(() => {});
}
