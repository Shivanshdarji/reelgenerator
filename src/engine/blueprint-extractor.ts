import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { analyzeAudioSpikes, type AudioAnalysisResult } from "./audio-analyzer";
import { runFfmpegCommand } from "./normalizer";
import type { Recipe } from "./recipe-schema";

export interface ExtractedBlueprint {
  recipeId: string;
  recipeName: string;
  cuts: CutInfo[];
  audio: AudioAnalysisResult | null;
  audioPath: string | null;
  pacing: PacingProfile;
  transitions: TransitionProfile;
  recipe: Recipe;
  summary: string;
}

export interface CutInfo {
  timestampSec: number;
  score: number;
  durationSec: number; // duration of segment AFTER this cut (until next cut or end)
}

export interface PacingProfile {
  totalDurationSec: number;
  cutCount: number;
  avgCutDurationSec: number;
  minCutDurationSec: number;
  maxCutDurationSec: number;
  mode: "beat-snapped" | "fixed" | "accelerating";
  dropTimestampRatio: number;
  cutDurationVariance: number;
  // pacing curve: normalized cut durations over time (0=start, 1=end)
  curve: Array<{ position: number; durationSec: number }>;
}

export interface TransitionProfile {
  hardCutRatio: number; // 0-1, how many cuts are hard (instant scene change)
  avgTransitionScore: number;
  hasDissolves: boolean;
}

// Detect scene changes using FFmpeg's scene filter
async function detectCuts(
  videoPath: string,
  threshold = 0.3
): Promise<Array<{ timestampSec: number; score: number }>> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";

  const raw = await new Promise<string>((resolve, reject) => {
    const child = spawn(ffmpegBin, [
      "-v", "error",
      "-i", videoPath,
      "-vf", `select='gt(scene,${threshold})',metadata=print:file=-`,
      "-an", "-f", "null", "-",
    ]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`Scene detection failed: ${stderr.slice(0, 200)}`));
    });
  });

  const cuts: Array<{ timestampSec: number; score: number }> = [];
  let currentPts = 0;
  let currentScore = 0;

  for (const line of raw.split("\n")) {
    const ptsMatch = line.match(/pts_time:([\d.]+)/);
    if (ptsMatch) currentPts = parseFloat(ptsMatch[1]);
    const scoreMatch = line.match(/scene_score=([\d.]+)/);
    if (scoreMatch) {
      currentScore = parseFloat(scoreMatch[1]);
      cuts.push({ timestampSec: currentPts, score: currentScore });
    }
  }

  return cuts;
}

// Get video duration via ffprobe
async function getVideoDuration(videoPath: string): Promise<number> {
  const ffprobeBin = process.env.FFPROBE_PATH || "ffprobe";
  const raw = await new Promise<string>((resolve, reject) => {
    const child = spawn(ffprobeBin, [
      "-v", "error",
      "-show_entries", "format=duration",
      "-of", "csv=p=0",
      videoPath,
    ]);
    let stdout = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error("ffprobe duration failed"));
    });
  });
  return parseFloat(raw) || 0;
}

// Extract audio track from video
async function extractAudio(
  videoPath: string,
  outputDir: string
): Promise<string | null> {
  const outPath = path.join(outputDir, "extracted-audio.mp3");
  try {
    await runFfmpegCommand([
      "-y", "-v", "error",
      "-i", videoPath,
      "-vn", "-ac", "2", "-ar", "44100",
      "-c:a", "libmp3lame", "-b:a", "192k",
      outPath,
    ], outputDir);
    // Verify file has content
    const stat = await fs.stat(outPath);
    return stat.size > 1000 ? outPath : null;
  } catch {
    return null;
  }
}

// Compute pacing profile from cut timestamps
function computePacing(
  cuts: Array<{ timestampSec: number; score: number }>,
  totalDuration: number
): PacingProfile {
  // Compute segment durations (time between consecutive cuts)
  const timestamps = [0, ...cuts.map((c) => c.timestampSec), totalDuration];
  const durations: number[] = [];
  for (let i = 0; i < timestamps.length - 1; i++) {
    durations.push(timestamps[i + 1] - timestamps[i]);
  }

  const avgDur = durations.reduce((s, d) => s + d, 0) / durations.length;
  const minDur = Math.min(...durations);
  const maxDur = Math.max(...durations);
  const variance = durations.reduce((s, d) => s + (d - avgDur) ** 2, 0) / durations.length;

  // Detect pacing mode
  // Fixed: low variance (consistent timing)
  // Accelerating: durations decrease over time
  // Beat-snapped: needs audio correlation (set later)
  const coeffOfVar = Math.sqrt(variance) / avgDur;
  let mode: PacingProfile["mode"] = "fixed";
  if (coeffOfVar > 0.5) {
    // High variance — check if accelerating
    const firstHalf = durations.slice(0, Math.floor(durations.length / 2));
    const secondHalf = durations.slice(Math.floor(durations.length / 2));
    const avgFirst = firstHalf.reduce((s, d) => s + d, 0) / firstHalf.length;
    const avgSecond = secondHalf.reduce((s, d) => s + d, 0) / secondHalf.length;
    mode = avgSecond < avgFirst * 0.7 ? "accelerating" : "fixed";
  }

  // Find the "drop" — shortest segment cluster (highest energy moment)
  let shortestClusterStart = 0;
  let shortestClusterAvg = Infinity;
  const windowSize = Math.max(2, Math.floor(durations.length / 4));
  for (let i = 0; i <= durations.length - windowSize; i++) {
    const windowAvg = durations.slice(i, i + windowSize).reduce((s, d) => s + d, 0) / windowSize;
    if (windowAvg < shortestClusterAvg) {
      shortestClusterAvg = windowAvg;
      shortestClusterStart = i;
    }
  }
  const dropTimestampRatio = timestamps[shortestClusterStart] / totalDuration;

  // Pacing curve
  const curve = durations.map((d, i) => ({
    position: timestamps[i] / totalDuration,
    durationSec: d,
  }));

  return {
    totalDurationSec: totalDuration,
    cutCount: cuts.length,
    avgCutDurationSec: Number(avgDur.toFixed(3)),
    minCutDurationSec: Number(minDur.toFixed(3)),
    maxCutDurationSec: Number(maxDur.toFixed(3)),
    mode,
    dropTimestampRatio: Number(Math.max(0.1, Math.min(0.85, dropTimestampRatio)).toFixed(3)),
    cutDurationVariance: Number(variance.toFixed(4)),
    curve,
  };
}

// Compute cut-to-beat correlation — how tightly cuts land on beats
function computeBeatSyncScore(
  cuts: Array<{ timestampSec: number }>,
  beatGrid: number[]
): { score: number; avgOffsetMs: number } {
  if (!beatGrid.length || !cuts.length) return { score: 0, avgOffsetMs: 999 };

  let totalOffset = 0;
  let synced = 0;

  for (const cut of cuts) {
    // Find nearest beat
    let minDist = Infinity;
    for (const beat of beatGrid) {
      const dist = Math.abs(cut.timestampSec - beat);
      if (dist < minDist) minDist = dist;
    }
    totalOffset += minDist;
    if (minDist < 0.08) synced++; // within 80ms = on beat
  }

  return {
    score: Number((synced / cuts.length).toFixed(3)),
    avgOffsetMs: Number(((totalOffset / cuts.length) * 1000).toFixed(1)),
  };
}

// Analyze transitions by looking at frame difference patterns around cuts
function analyzeTransitions(
  cuts: Array<{ score: number }>
): TransitionProfile {
  // High scene score (>0.6) = hard cut, lower = dissolve/fade
  const hardCuts = cuts.filter((c) => c.score > 0.6).length;
  return {
    hardCutRatio: Number((hardCuts / Math.max(1, cuts.length)).toFixed(3)),
    avgTransitionScore: Number(
      (cuts.reduce((s, c) => s + c.score, 0) / Math.max(1, cuts.length)).toFixed(3)
    ),
    hasDissolves: cuts.some((c) => c.score < 0.5 && c.score > 0.15),
  };
}

// Generate a Recipe JSON from extracted analysis
function buildRecipe(
  recipeId: string,
  pacing: PacingProfile,
  transitions: TransitionProfile,
  audio: AudioAnalysisResult | null,
  beatSyncScore: number
): Recipe {
  const slotCount = Math.min(16, Math.max(2, pacing.cutCount + 1));
  const selectionRules: Recipe["slots"][0]["selection_rule"][] = [
    "bright_establishing", "highest_score_motion", "high_sharpness",
    "subject_closeup", "any_unique", "payoff_climax",
  ];

  const slots: Recipe["slots"] = [];
  for (let i = 0; i < slotCount; i++) {
    const segDur = pacing.curve[i]?.durationSec ?? pacing.avgCutDurationSec;
    const id = i === 0 ? "hook" : i === slotCount - 1 ? "tag" : `segment_${i}`;
    slots.push({
      id,
      kind: "video_or_photo",
      min_duration_sec: Number(Math.max(0.25, segDur * 0.6).toFixed(2)),
      max_duration_sec: Number(Math.max(0.3, segDur * 0.6, Math.min(15, segDur * 1.4)).toFixed(2)),
      selection_rule: selectionRules[i % selectionRules.length],
      required: i < 4 || i === slotCount - 1,
    });
  }

  const mode = beatSyncScore > 0.4 ? "beat-snapped" : pacing.mode;

  // Choose transitions based on what reference reel uses
  const transitionSet: Recipe["transition_set"] = [];
  if (transitions.hardCutRatio > 0.8) {
    transitionSet.push({ type: "xfade", name: "fade", duration_sec: 0.15 });
  } else if (transitions.hasDissolves) {
    transitionSet.push({ type: "xfade", name: "dissolve", duration_sec: 0.4 });
    transitionSet.push({ type: "xfade", name: "fade", duration_sec: 0.3 });
  } else {
    transitionSet.push({ type: "xfade", name: "smoothleft", duration_sec: 0.35 });
    transitionSet.push({ type: "xfade", name: "fade", duration_sec: 0.3 });
  }

  // Grade preset based on average scene score (high contrast = punchy, low = cinematic)
  const gradePreset = transitions.avgTransitionScore > 0.7
    ? "punchy" : transitions.avgTransitionScore > 0.5
    ? "warm-cafe" : "film";

  return {
    id: recipeId,
    name: `Extracted: ${recipeId}`,
    version: "1.0.0",
    lifespan: "evergreen",
    last_verified: new Date().toISOString().split("T")[0],
    niche_fit: ["event", "recap", "general"],
    aspect_ratio: "9:16",
    resolution: { width: 1080, height: 1920, fps: 30 },
    duration: {
      min_sec: Math.max(4, Math.floor(pacing.totalDurationSec * 0.7)),
      max_sec: Math.min(90, Math.ceil(pacing.totalDurationSec * 1.3)),
      target_sec: Math.round(pacing.totalDurationSec),
    },
    allow_long_hold: pacing.maxCutDurationSec > 5,
    max_clip_hold_sec: Number(Math.min(12, Math.max(0.6, pacing.maxCutDurationSec * 1.1)).toFixed(1)),
    min_unique_clip_gap: Math.min(10, Math.max(1, Math.floor(slotCount / 3))),
    render_budget_sec: 45,
    slots,
    cut_pattern: {
      mode,
      snap_tolerance_ms: mode === "beat-snapped" ? 40 : 80,
      drop_timestamp_ratio: pacing.dropTimestampRatio,
      min_cut_sec: Number(Math.max(0.25, pacing.minCutDurationSec * 0.8).toFixed(2)),
      // same expression as max_clip_hold_sec: the schema rejects a max cut longer than the max hold
      max_cut_sec: Number(Math.min(12, Math.max(0.6, pacing.maxCutDurationSec * 1.1)).toFixed(1)),
      ...(mode === "fixed" ? { fixed_interval_sec: pacing.avgCutDurationSec } : {}),
    },
    pacing: { speed_ramps: [], slow_mo_allow_minterpolate: false },
    caption_style: {
      engine: "ass",
      preset: "clean",
      font_family: "Inter",
      font_size: 54,
      primary_hex: "#FFFFFF",
      accent_hex: "#FFD700",
      outline_px: 3,
      shadow_px: 2,
      safe_zone: { top_px: 220, bottom_px: 480, right_px: 160, left_px: 60 },
      min_contrast_ratio: 4.5,
    },
    transition_set: transitionSet,
    effects: {
      hook: [{ primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.08 } }],
      drop: [{ primitive: "flash_cut", params: {} }],
      body: [
        { primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.04 } },
        { primitive: "drift_pan", params: { direction: "right", distance_px: 40 } },
      ],
      photo_default: [{ primitive: "ken_burns", params: { scale: 1.12 } }],
    },
    grade: {
      preset: gradePreset,
      lut_cube: null,
      eq: { contrast: 1.06, saturation: 1.08, brightness: 0 },
      vignette: true,
      grain_strength: gradePreset === "film" ? 3 : 0,
    },
    music_rules: {
      allow_custom_audio: true,
      fallback_builtin_track: "indie-groove",
      loudnorm_lufs: -14,
      fade_in_sec: 0.2,
      fade_out_sec: 1.5,
      duck_under_voiceover_db: -10,
      export_sound_marker_when_muted: true,
    },
    text_templates: {
      hook_pattern: "{action_hook}",
      body_caption_source: "visual_beats_only",
      cta_pattern: "Follow {brand_handle}",
    },
  };
}

export interface ExtractOptions {
  videoPath: string;
  outputDir: string;
  recipeId?: string;
  sceneThreshold?: number;
  onProgress?: (percent: number, stage: string) => Promise<void> | void;
}

export async function extractBlueprint(opts: ExtractOptions): Promise<ExtractedBlueprint> {
  const { videoPath, outputDir, sceneThreshold = 0.3 } = opts;
  // Recipe ids must be kebab-case or the loader rejects the file and generation silently uses another recipe
  const slug = (opts.recipeId ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const recipeId = slug.length >= 3 ? slug.slice(0, 64) : `extracted-${Date.now()}`;

  await fs.mkdir(outputDir, { recursive: true });

  await opts.onProgress?.(5, "Getting video duration...");
  const totalDuration = await getVideoDuration(videoPath);
  if (totalDuration < 2) throw new Error("Video too short (< 2s)");

  await opts.onProgress?.(10, "Detecting scene cuts...");
  const rawCuts = await detectCuts(videoPath, sceneThreshold);

  // Filter cuts too close together (< 0.2s)
  const cuts: CutInfo[] = [];
  let prevTime = 0;
  for (const cut of rawCuts) {
    if (cut.timestampSec - prevTime < 0.2) continue;
    const nextCut = rawCuts.find((c) => c.timestampSec > cut.timestampSec);
    cuts.push({
      timestampSec: cut.timestampSec,
      score: cut.score,
      durationSec: (nextCut?.timestampSec ?? totalDuration) - cut.timestampSec,
    });
    prevTime = cut.timestampSec;
  }

  await opts.onProgress?.(30, `Found ${cuts.length} cuts. Extracting audio...`);
  const audioPath = await extractAudio(videoPath, outputDir);

  let audio: AudioAnalysisResult | null = null;
  let beatSyncScore = 0;

  if (audioPath) {
    await opts.onProgress?.(50, "Analyzing audio (BPM, beats, spikes)...");
    audio = await analyzeAudioSpikes(audioPath, Math.ceil(totalDuration));

    await opts.onProgress?.(65, "Computing beat-sync correlation...");
    const beatSync = computeBeatSyncScore(cuts, audio.beatGridSec);
    beatSyncScore = beatSync.score;
  }

  await opts.onProgress?.(75, "Computing pacing profile...");
  const pacing = computePacing(rawCuts, totalDuration);

  // Override mode if audio analysis shows strong beat correlation
  if (beatSyncScore > 0.4) pacing.mode = "beat-snapped";

  const transitions = analyzeTransitions(rawCuts);

  await opts.onProgress?.(85, "Generating recipe...");
  const recipe = buildRecipe(recipeId, pacing, transitions, audio, beatSyncScore);
  // Replay the reference's own cut rhythm; flash/whip frames under 0.3s apart collapse into one cut.
  // Shot/look/fx stay "any"/"normal"/"none" until someone (or an AI pass) annotates them.
  const starts = [0];
  for (const c of rawCuts) {
    if (c.timestampSec >= 0.3 && c.timestampSec - starts[starts.length - 1] >= 0.3) {
      starts.push(Number(c.timestampSec.toFixed(3)));
    }
  }
  recipe.timeline = starts.map((t) => ({ t, shot: "any", subject: "any", look: "normal", fx: "none" }));
  recipe.duration.target_sec = Number(totalDuration.toFixed(1));

  // Write recipe to output dir
  const recipePath = path.join(outputDir, `${recipeId}.json`);
  await fs.writeFile(recipePath, JSON.stringify(recipe, null, 2), "utf8");

  // Build summary
  const summary = [
    `Duration: ${totalDuration.toFixed(1)}s | ${cuts.length} cuts | Avg cut: ${pacing.avgCutDurationSec.toFixed(2)}s`,
    `Pacing: ${pacing.mode} | Drop at ${(pacing.dropTimestampRatio * 100).toFixed(0)}%`,
    `Transitions: ${(transitions.hardCutRatio * 100).toFixed(0)}% hard cuts${transitions.hasDissolves ? " + dissolves" : ""}`,
    audio ? `Audio: ${audio.bpm} BPM | ${audio.spikesSec.length} spikes | Beat-sync: ${(beatSyncScore * 100).toFixed(0)}%` : "Audio: none detected",
    `Recipe saved: ${recipeId}.json`,
  ].join("\n");

  await opts.onProgress?.(100, "Done");

  return { recipeId, recipeName: recipe.name, cuts, audio, audioPath, pacing, transitions, recipe, summary };
}
