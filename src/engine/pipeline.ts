/**
 * Reel Engine Pipeline Orchestrator
 *
 * Ties together the full decision stack:
 *   SCAN → ANALYZE → CLASSIFY → PLAN → QC → (render)
 *
 * Input:  footage folder + recipe + music (optional)
 * Output: validated ReelEDL ready for the renderer
 *
 * The renderer is NOT part of this pipeline — it receives the EDL
 * and executes it deterministically. This separation keeps planning
 * debuggable and testable without FFmpeg.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { scoreMediaAssets, type ScoredMediaAsset } from "./media-scorer";
import { analyzeAllClips, quickScanClips, type ClipCard } from "./clip-analyzer";
import { matchClipsToSlots, expandSlotsForCutCount } from "./slot-matcher";
import { planTransitions } from "./transition-planner";
import { computeColorCorrections, buildCorrectionFilter } from "./color-normalizer";
import { validateEDL, formatQCReport } from "./plan-qc";
import { buildFlowSlots, optimizeShotFlow } from "./shot-flow";
import { analyzeAudioSpikes } from "./audio-analyzer";
import { buildRecipeCutDurations, chooseRecipeForMedia } from "./smart-planner";
import { loadAllRecipes } from "./recipe-loader";
import type { Recipe } from "./recipe-schema";
import type {
  ReelEDL, EDLClipEntry, EDLSfxCue, EDLColorCorrection,
} from "./edl";
import type { MotionType, EntryFx, ColorLook, MotionStyle } from "./motion-planner";
import { createSeededRng, randomSeed, pickStyleForSeed, pickLookForStyle } from "./motion-planner";

// ---------------------------------------------------------------------------
// Supported media extensions
// ---------------------------------------------------------------------------

const VIDEO_EXTS = new Set([".mp4", ".mov", ".avi", ".mkv", ".webm", ".m4v", ".mts"]);
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif", ".bmp"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"]);

function isMediaFile(filename: string): boolean {
  const ext = path.extname(filename).toLowerCase();
  return VIDEO_EXTS.has(ext) || IMAGE_EXTS.has(ext);
}

// ---------------------------------------------------------------------------
// Pipeline configuration
// ---------------------------------------------------------------------------

export interface PipelineConfig {
  /** Path to folder containing footage */
  footagePath: string;
  /** Specific recipe ID, or "auto" for automatic selection */
  recipeId?: string;
  /** Path to music file, or null */
  musicPath?: string | null;
  /** Brand name for text overlays */
  brandName: string;
  /** User-provided hook text */
  userHook?: string;
  /** User-provided caption lines */
  userCaptions?: string[];
  /** User-provided CTA text */
  userCta?: string;
  /** Motion style override, or "auto" */
  style?: MotionStyle | "auto";
  /** Color look override */
  look?: ColorLook;
  /** Deterministic seed */
  seed?: number;
  /** Use quick scan (fast) or full analysis (better quality) */
  scanMode?: "quick" | "full";
  /** Progress callback */
  onProgress?: (stage: string, percent: number) => void;
}

export interface PipelineResult {
  edl: ReelEDL;
  qcReport: string;
  clipCards: ClipCard[];
  recipe: Recipe;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Main pipeline
// ---------------------------------------------------------------------------

export async function runPipeline(config: PipelineConfig): Promise<PipelineResult> {
  const seed = config.seed ?? randomSeed();
  const rng = createSeededRng(seed);
  const warnings: string[] = [];

  const progress = config.onProgress || (() => {});

  // =========================================================================
  // STEP 1: SCAN — discover and probe all media files
  // =========================================================================
  progress("scan", 0);

  const entries = await fs.readdir(config.footagePath);
  const mediaFiles = entries
    .filter(f => isMediaFile(f))
    .map(f => path.join(config.footagePath, f))
    .sort();

  if (mediaFiles.length === 0) {
    throw new Error(`No media files found in ${config.footagePath}`);
  }

  progress("scan", 5);

  // Score all media assets (sharpness, motion, exposure, dHash, focus)
  const scoredAssets = await scoreMediaAssets(mediaFiles);
  progress("scan", 15);

  // =========================================================================
  // STEP 2: ANALYZE — build full clip cards
  // =========================================================================
  progress("analyze", 15);

  const clipCards = config.scanMode === "full"
    ? await analyzeAllClips(scoredAssets)
    : await quickScanClips(scoredAssets);

  progress("analyze", 30);

  // =========================================================================
  // STEP 3: ANALYZE MUSIC
  // =========================================================================
  let bpm = 120;
  let spikesSec: number[] = [];
  let beatGridSec: number[] = [];
  let audioDurationSec = 0;

  if (config.musicPath) {
    progress("audio", 30);
    const audioAnalysis = await analyzeAudioSpikes(config.musicPath, 35);
    bpm = audioAnalysis.bpm;
    spikesSec = audioAnalysis.spikesSec;
    beatGridSec = audioAnalysis.beatGridSec;
    audioDurationSec = audioAnalysis.durationSec;
    progress("audio", 35);
  }

  // =========================================================================
  // STEP 4: SELECT RECIPE
  // =========================================================================
  progress("plan", 35);

  const { recipes } = await loadAllRecipes();
  const recipe = chooseRecipeForMedia({
    assets: scoredAssets,
    recipes,
    requestedRecipeId: config.recipeId,
    bpm,
    spikeCount: spikesSec.length,
    seed,
  });

  // =========================================================================
  // STEP 5: BUILD CUT DURATIONS (beat-aligned)
  // =========================================================================
  const targetDuration = audioDurationSec > 0
    ? Math.min(recipe.duration.max_sec, Math.max(recipe.duration.min_sec, audioDurationSec))
    : recipe.duration.target_sec;

  const { durationsSec, spikeSynced } = buildRecipeCutDurations({
    recipe,
    targetDurationSec: targetDuration,
    bpm,
    spikesSec,
    beatGridSec,
  });

  const cutCount = durationsSec.length;

  // =========================================================================
  // STEP 6: MATCH CLIPS TO SLOTS (constraint satisfaction)
  // =========================================================================
  progress("plan", 40);

  const expandedSlots = expandSlotsForCutCount(recipe, cutCount);
  const matchResult = matchClipsToSlots({
    recipe,
    clips: clipCards,
    expandedSlots,
  });

  warnings.push(...matchResult.warnings);

  if (matchResult.unfilledSlots.length > 0) {
    warnings.push(`Unfilled required slots: ${matchResult.unfilledSlots.join(", ")}`);
  }

  progress("plan", 50);

  // =========================================================================
  // STEP 7: SHOT FLOW OPTIMIZATION (reorder for visual continuity)
  // =========================================================================
  const assignedCards = matchResult.assignments.map(a => clipCards[a.clipIndex]);
  const flowSlots = buildFlowSlots(assignedCards);
  const flowOrder = optimizeShotFlow(flowSlots);

  // Reorder assignments
  const orderedAssignments = flowOrder.map(i => matchResult.assignments[i]);
  // Reorder durations to match
  const orderedDurations = flowOrder.map(i => durationsSec[Math.min(i, durationsSec.length - 1)]);

  progress("plan", 55);

  // =========================================================================
  // STEP 8: BUILD EDL CLIP ENTRIES
  // =========================================================================
  const style = pickStyleForSeed(config.style, rng);
  const look = config.look ?? pickLookForStyle(style, rng);
  const FPS = 30;

  const motions: MotionType[] = ["push", "pull", "drift_left", "drift_right", "punch"];
  const entryFxPool: EntryFx[] = style === "punchy"
    ? ["flash", "punch", "rgb", "none"]
    : ["punch", "fade", "none", "none"];

  const edlClips: EDLClipEntry[] = [];
  let prevFx: EntryFx = "none";

  for (let i = 0; i < orderedAssignments.length; i++) {
    const assignment = orderedAssignments[i];
    const clip = clipCards[assignment.clipIndex];
    const dur = orderedDurations[i] || durationsSec[0];
    const frames = Math.max(8, Math.round(dur * FPS));
    const exactDur = frames / FPS;

    const window = assignment.window;
    const inSec = clip.isImage ? 0 : window.startSec;

    // Speed: use slow-mo if source is high-fps and clip allows
    let speed = 1.0;
    if (!clip.isImage && clip.fps >= 48 && exactDur >= 1.1 && rng() < 0.3) {
      speed = 0.5;
    }

    // Motion: pick based on archetype
    let motion: MotionType;
    if (clip.archetype === "static") {
      motion = rng() < 0.5 ? "push" : "drift_left";
    } else if (clip.archetype === "spike") {
      motion = "punch";
    } else {
      motion = motions[Math.floor(rng() * motions.length)];
    }

    // Entry FX: first clip gets fade/punch, avoid repeats
    let entryFx: EntryFx;
    if (i === 0) {
      entryFx = style === "smooth" ? "fade" : "punch";
    } else {
      entryFx = entryFxPool[Math.floor(rng() * entryFxPool.length)];
      if (entryFx === prevFx && entryFx !== "none") entryFx = "none";
    }
    prevFx = entryFx;

    edlClips.push({
      assetIndex: clip.index,
      filePath: clip.filePath,
      filename: clip.filename,
      isImage: clip.isImage,
      isHdr: clip.isHdr,
      srcFps: clip.fps,
      inSec,
      durationSec: Number(exactDur.toFixed(3)),
      frames,
      speed,
      baseZoom: Number((1.02 + rng() * 0.06).toFixed(2)),
      motion,
      entryFx,
      exitFade: i === orderedAssignments.length - 1,
      cropFocusX: clip.cropFocusX,
      cropFocusY: clip.cropFocusY,
      needsKenBurns: clip.isImage || clip.durationSec < exactDur,
      stutter: false,
    });
  }

  // =========================================================================
  // STEP 9: PLAN TRANSITIONS (Viterbi DP)
  // =========================================================================
  progress("plan", 60);

  const cutTimingsSec: number[] = [0];
  let accSec = 0;
  for (const clip of edlClips) {
    accSec += clip.durationSec;
    cutTimingsSec.push(Number(accSec.toFixed(3)));
  }

  const dropTimeSec = targetDuration * recipe.cut_pattern.drop_timestamp_ratio;

  const transitionResult = planTransitions({
    clips: assignedCards,
    recipe,
    beatTimings: beatGridSec,
    cutTimingsSec,
    dropTimeSec,
    seed,
  });

  progress("plan", 70);

  // =========================================================================
  // STEP 10: COLOR CORRECTIONS
  // =========================================================================
  const assignedIndices = orderedAssignments.map(a => a.clipIndex);
  const colorCorrections = computeColorCorrections(clipCards, assignedIndices);

  // =========================================================================
  // STEP 11: SFX CUES (beat-aligned, budget-limited)
  // =========================================================================
  const sfxCues: EDLSfxCue[] = [];
  const maxSfx = Math.max(1, Math.floor(edlClips.length * 0.35));
  let sfxCount = 0;

  for (let i = 0; i < transitionResult.transitions.length && sfxCount < maxSfx; i++) {
    const trans = transitionResult.transitions[i];
    const cutTime = cutTimingsSec[i + 1] || 0;

    // SFX only on stylized transitions that land on beats
    if (trans.type !== "hard_cut") {
      const isOnBeat = beatGridSec.some(b => Math.abs(b - cutTime) < 0.1);
      if (isOnBeat || trans.type === "momentum") {
        const category: EDLSfxCue["category"] =
          trans.momentumType === "whip_blur" ? "whoosh" :
          trans.momentumType === "zoom_through" ? "riser" :
          trans.momentumType === "glitch_cut" ? "impact" :
          trans.xfadeName === "fadewhite" ? "sparkle" : "click";

        sfxCues.push({
          timeSec: cutTime,
          category,
          volume: 0.6,
          transitionIndex: i,
        });
        sfxCount++;
      }
    }
  }

  // =========================================================================
  // STEP 12: ASSEMBLE EDL
  // =========================================================================
  progress("plan", 75);

  const totalDuration = Number(accSec.toFixed(3));

  const edl: ReelEDL = {
    recipeId: recipe.id,
    recipeVersion: recipe.version,
    brandName: config.brandName,
    totalDurationSec: totalDuration,
    totalFrames: Math.round(totalDuration * FPS),
    fps: FPS,
    style,
    look,
    seed,
    bpm,
    spikeSynced,
    clips: edlClips,
    transitions: transitionResult.transitions,
    sfxCues,
    colorCorrections,
    audio: {
      musicPath: config.musicPath || null,
      loudnormLufs: recipe.music_rules.loudnorm_lufs,
      fadeInSec: recipe.music_rules.fade_in_sec,
      fadeOutSec: recipe.music_rules.fade_out_sec,
      duckUnderVoiceoverDb: recipe.music_rules.duck_under_voiceover_db,
    },
    grade: {
      preset: recipe.grade.preset,
      lutCube: recipe.grade.lut_cube,
      eq: {
        contrast: recipe.grade.eq.contrast,
        saturation: recipe.grade.eq.saturation,
        brightness: recipe.grade.eq.brightness,
      },
      vignette: recipe.grade.vignette,
      grainStrength: recipe.grade.grain_strength,
    },
    cutTimingsSec,
    warnings,
  };

  // =========================================================================
  // STEP 13: PRE-RENDER QC
  // =========================================================================
  progress("qc", 80);

  const qcResult = validateEDL(edl, recipe);
  edl.qcPassed = qcResult.passed;
  edl.qcIssues = qcResult.issues.map(i => `[${i.severity}] ${i.code}: ${i.message}`);

  if (!qcResult.passed) {
    warnings.push("QC failed — EDL has errors that may cause render issues.");
  }

  const qcReport = formatQCReport(qcResult);

  progress("done", 100);

  return {
    edl,
    qcReport,
    clipCards,
    recipe,
    warnings,
  };
}

/**
 * Convenience: get a debug summary of the EDL without rendering.
 */
export function summarizeEDL(edl: ReelEDL): string {
  const lines = [
    `Recipe: ${edl.recipeId} v${edl.recipeVersion}`,
    `Duration: ${edl.totalDurationSec.toFixed(1)}s | ${edl.totalFrames} frames | ${edl.fps}fps`,
    `Style: ${edl.style} | Look: ${edl.look} | BPM: ${edl.bpm} | Seed: ${edl.seed}`,
    `Clips: ${edl.clips.length} | Transitions: ${edl.transitions.length} | SFX: ${edl.sfxCues.length}`,
    `Beat-synced: ${edl.spikeSynced}`,
    "",
    "Timeline:",
  ];

  for (let i = 0; i < edl.clips.length; i++) {
    const c = edl.clips[i];
    const t = edl.cutTimingsSec[i] || 0;
    lines.push(
      `  [${t.toFixed(1)}s] ${c.filename} (${c.durationSec.toFixed(2)}s, ${c.motion}, ${c.entryFx})`
    );

    if (i < edl.transitions.length) {
      const tr = edl.transitions[i];
      const name = tr.xfadeName || tr.momentumType || "hard_cut";
      lines.push(`    → ${name} (${tr.durationSec.toFixed(2)}s) — ${tr.reason}`);
    }
  }

  if (edl.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const w of edl.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  if (edl.qcIssues && edl.qcIssues.length > 0) {
    lines.push("", `QC: ${edl.qcPassed ? "PASSED" : "FAILED"}`);
    for (const q of edl.qcIssues) {
      lines.push(`  ${q}`);
    }
  }

  return lines.join("\n");
}
