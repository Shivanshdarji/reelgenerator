import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { analyzeAudioSpikes, extractTimedWordsViaApi } from "./audio-analyzer";
import { parseRecipeJson } from "./recipe-loader";
import type { Recipe } from "./recipe-schema";

export interface ExtractedReelStructure {
  durationSec: number;
  cutTimestampsSec: number[];
  bpm: number;
  spikesSec: number[];
  speechWordCount: number;
  hasSpeech: boolean;
}

export interface DraftRecipeMetadata {
  status: "DRAFT";
  extractedFrom: string;
  sourceReferenceUrl: string | null;
  createdAt: string;
  structure: ExtractedReelStructure;
  recipe: Recipe;
}

async function detectSceneCutTimestamps(
  videoPath: string,
  threshold = 0.28
): Promise<{ cutTimestampsSec: number[]; durationSec: number }> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const ffprobeBin = process.env.FFPROBE_PATH || "ffprobe";

  const durationSec = await new Promise<number>((resolve) => {
    const child = spawn(ffprobeBin, [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      videoPath,
    ]);
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("error", () => resolve(12));
    child.on("close", () => {
      const n = Number(out.trim());
      resolve(Number.isFinite(n) && n > 0 ? n : 12);
    });
  });

  const stderrText = await new Promise<string>((resolve) => {
    const child = spawn(ffmpegBin, [
      "-v",
      "info",
      "-i",
      videoPath,
      "-vf",
      `select='gt(scene,${threshold})',showinfo`,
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

  const timestamps: number[] = [];
  const matches = stderrText.matchAll(/pts_time:([0-9.]+)/g);
  for (const m of matches) {
    const t = Number(m[1]);
    if (Number.isFinite(t) && t > 0.25 && t < durationSec - 0.2) {
      if (timestamps.length === 0 || t - timestamps[timestamps.length - 1] >= 0.35) {
        timestamps.push(Number(t.toFixed(3)));
      }
    }
  }

  return { cutTimestampsSec: timestamps, durationSec };
}

function slugifyRecipeId(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `${base || "trend-draft"}-v1`;
}

/**
 * Phase 5: Extracts structural timing/beats/pacing from a reference reel
 * into a DRAFT Recipe JSON. Never copies source footage, audio, or assets.
 */
export async function ingestReferenceReelStructure(params: {
  referenceVideoPath: string;
  trendName: string;
  lifespan?: "evergreen" | "seasonal" | "flash";
  nicheFit?: string[];
  sourceReferenceUrl?: string | null;
  draftsDir?: string;
}): Promise<{ draftPath: string; draft: DraftRecipeMetadata }> {
  const draftsDir =
    params.draftsDir || path.resolve(process.cwd(), "recipes", "drafts");
  await fs.mkdir(draftsDir, { recursive: true });

  const { cutTimestampsSec, durationSec } = await detectSceneCutTimestamps(
    params.referenceVideoPath
  );

  let bpm = 120;
  let spikesSec: number[] = [];
  try {
    const audio = await analyzeAudioSpikes(params.referenceVideoPath, 25);
    bpm = audio.bpm;
    spikesSec = audio.spikesSec;
  } catch {
    bpm = 120;
    spikesSec = [];
  }

  const workTmp = await fs.mkdtemp(path.join(os.tmpdir(), "trend-ingest-"));
  let speechWordCount = 0;
  try {
    const words = await extractTimedWordsViaApi({
      mediaPath: params.referenceVideoPath,
      workDir: workTmp,
      maxSeconds: 20,
    });
    speechWordCount = words.length;
  } finally {
    await fs.rm(workTmp, { recursive: true, force: true }).catch(() => {});
  }

  // Derive cut pacing from structural boundaries (without referencing any source media)
  const boundaries = [0, ...cutTimestampsSec, durationSec];
  const cutLengths: number[] = [];
  for (let i = 1; i < boundaries.length; i++) {
    cutLengths.push(Number((boundaries[i] - boundaries[i - 1]).toFixed(2)));
  }

  const minCut =
    cutLengths.length > 0
      ? Math.max(0.35, Math.min(2.0, Math.min(...cutLengths)))
      : 0.7;
  const maxCut =
    cutLengths.length > 0
      ? Math.min(2.8, Math.max(minCut + 0.3, Math.max(...cutLengths)))
      : 2.2;
  const targetSec = Math.min(24, Math.max(8, Math.round(durationSec)));
  const id = slugifyRecipeId(params.trendName);
  const todayIso = new Date().toISOString().slice(0, 10);

  const rawRecipe = {
    id,
    name: params.trendName.trim().slice(0, 90),
    version: "1.0.0",
    lifespan: params.lifespan ?? "flash",
    last_verified: todayIso,
    niche_fit:
      params.nicheFit && params.nicheFit.length > 0
        ? params.nicheFit
        : ["creator", "lifestyle"],
    aspect_ratio: "9:16" as const,
    resolution: { width: 1080 as const, height: 1920 as const, fps: 30 as const },
    duration: {
      min_sec: Math.max(6, Math.round(targetSec * 0.7)),
      max_sec: Math.min(30, Math.round(targetSec * 1.35)),
      target_sec: targetSec,
    },
    allow_long_hold: false,
    max_clip_hold_sec: Number(Math.max(2.0, maxCut).toFixed(2)),
    min_unique_clip_gap: 3,
    render_budget_sec: 45,
    slots: [
      {
        id: "hook_clip",
        kind: "video_or_photo" as const,
        min_duration_sec: minCut,
        max_duration_sec: Math.max(minCut + 0.4, maxCut),
        selection_rule: "highest_score_motion" as const,
        required: true,
      },
      {
        id: "broll_1",
        kind: "video_or_photo" as const,
        min_duration_sec: minCut,
        max_duration_sec: Math.max(minCut + 0.4, maxCut),
        selection_rule: "high_sharpness" as const,
        required: true,
      },
      {
        id: "payoff_slot",
        kind: "video_or_photo" as const,
        min_duration_sec: minCut,
        max_duration_sec: Math.max(minCut + 0.4, maxCut),
        selection_rule: "payoff_climax" as const,
        required: true,
      },
    ],
    cut_pattern: {
      mode: spikesSec.length >= 2 ? ("beat-snapped" as const) : ("accelerating" as const),
      snap_tolerance_ms: 40,
      drop_timestamp_ratio: 0.45,
      min_cut_sec: Number(minCut.toFixed(2)),
      max_cut_sec: Number(maxCut.toFixed(2)),
    },
    pacing: { speed_ramps: [], slow_mo_allow_minterpolate: false },
    caption_style: {
      engine: "ass" as const,
      preset: speechWordCount >= 4 ? ("karaoke-pop" as const) : ("pop-in" as const),
      font_family: "Plus Jakarta Sans",
      font_size: 66,
      primary_hex: "#FFFFFF",
      accent_hex: "#10B981",
      outline_px: 4,
      shadow_px: 2,
      safe_zone: { top_px: 260, bottom_px: 420, right_px: 150, left_px: 80 },
      min_contrast_ratio: 4.5,
    },
    transition_set: [
      { type: "xfade" as const, name: "fade" as const, duration_sec: 0.14 },
      { type: "xfade" as const, name: "slideright" as const, duration_sec: 0.16 },
    ],
    effects: {
      hook: [{ primitive: "punch_zoom" as const, params: { start_scale: 1.0, end_scale: 1.12 } }],
      drop: [{ primitive: "whip_shake" as const, params: { amplitude_px: 12, duration_sec: 0.22 } }],
      body: [],
      photo_default: [{ primitive: "ken_burns" as const, params: { zoom_end: 1.12 } }],
    },
    grade: {
      preset: "warm-cafe" as const,
      lut_cube: null,
      eq: { contrast: 1.07, saturation: 1.1, brightness: 0 },
      vignette: true,
      grain_strength: 3,
    },
    music_rules: {
      allow_custom_audio: true,
      fallback_builtin_track: "indie-groove" as const,
      loudnorm_lufs: -14,
      fade_in_sec: 0.15,
      fade_out_sec: 1.1,
      duck_under_voiceover_db: -10,
      export_sound_marker_when_muted: true,
    },
    text_templates: {
      hook_pattern: "{action_hook}",
      body_caption_source:
        speechWordCount >= 4
          ? ("whisper_or_visual_beats" as const)
          : ("visual_beats_only" as const),
      cta_pattern: "Follow {brand_handle}",
    },
  };

  const validated = parseRecipeJson(rawRecipe, id);
  const draft: DraftRecipeMetadata = {
    status: "DRAFT",
    extractedFrom: path.basename(params.referenceVideoPath),
    sourceReferenceUrl: params.sourceReferenceUrl ?? null,
    createdAt: new Date().toISOString(),
    structure: {
      durationSec: Number(durationSec.toFixed(2)),
      cutTimestampsSec,
      bpm,
      spikesSec,
      speechWordCount,
      hasSpeech: speechWordCount >= 4,
    },
    recipe: validated,
  };

  const draftPath = path.join(draftsDir, `${validated.id}.draft.json`);
  await fs.writeFile(draftPath, JSON.stringify(draft, null, 2), "utf8");
  return { draftPath, draft };
}

export async function listDraftRecipes(
  draftsDir = path.resolve(process.cwd(), "recipes", "drafts")
): Promise<DraftRecipeMetadata[]> {
  let entries: string[] = [];
  try {
    entries = await fs.readdir(draftsDir);
  } catch {
    return [];
  }
  const drafts: DraftRecipeMetadata[] = [];
  for (const file of entries.filter((f) => f.endsWith(".draft.json")).sort()) {
    try {
      const raw = await fs.readFile(path.join(draftsDir, file), "utf8");
      drafts.push(JSON.parse(raw) as DraftRecipeMetadata);
    } catch {
      // skip malformed draft
    }
  }
  return drafts;
}

/**
 * Human approval gate: promotes a DRAFT recipe into live recipes/<id>.json.
 */
export async function approveDraftRecipe(params: {
  recipeId: string;
  draftsDir?: string;
  recipesDir?: string;
}): Promise<{ approvedPath: string; recipe: Recipe }> {
  const draftsDir =
    params.draftsDir || path.resolve(process.cwd(), "recipes", "drafts");
  const recipesDir =
    params.recipesDir || path.resolve(process.cwd(), "recipes");
  const safeId = params.recipeId.replace(/[^a-z0-9-]/gi, "");
  const draftPath = path.join(draftsDir, `${safeId}.draft.json`);

  const raw = await fs.readFile(draftPath, "utf8");
  const draft = JSON.parse(raw) as DraftRecipeMetadata;

  const approvedRecipe = parseRecipeJson(
    {
      ...draft.recipe,
      last_verified: new Date().toISOString().slice(0, 10),
    },
    safeId
  );

  await fs.mkdir(recipesDir, { recursive: true });
  const approvedPath = path.join(recipesDir, `${approvedRecipe.id}.json`);
  await fs.writeFile(
    approvedPath,
    JSON.stringify(approvedRecipe, null, 2),
    "utf8"
  );
  await fs.unlink(draftPath);

  return { approvedPath, recipe: approvedRecipe };
}
