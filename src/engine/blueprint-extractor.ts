import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import OpenAI from "openai";
import { analyzeAudioSpikes, type AudioAnalysisResult } from "./audio-analyzer";
import { recordLearnedPatterns } from "./db";
import {
  analyzeAudioFrequencyBands,
  correlateAudioVisualChoreography,
  type LearnedPatternInput,
} from "./frequency-choreographer";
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

// Analyze per-frame luminance, saturation, color balance, and motion/flash deltas via FFmpeg signalstats
interface SignalFrame {
  t: number;
  yavg: number;
  ydif: number;
  satavg: number;
  uavg: number;
  vavg: number;
}

interface VisualSignalSummary {
  avgY: number;
  avgSat: number;
  avgU: number;
  avgV: number;
  flashCount: number;
  whipCount: number;
  bwCount: number;
  frames: SignalFrame[];
}

async function analyzeVisualSignals(videoPath: string): Promise<VisualSignalSummary> {
  const ffmpegBin = process.env.FFMPEG_PATH || "ffmpeg";
  const frames: SignalFrame[] = [];

  await new Promise<void>((resolve) => {
    const proc = spawn(ffmpegBin, [
      "-v", "quiet",
      "-i", videoPath,
      "-vf", "fps=6,scale=320:-1,signalstats,metadata=print:file=-",
      "-f", "null", "-",
    ]);
    let buf = "";
    proc.stdout.on("data", (d: Buffer) => { buf += d.toString(); });
    proc.on("close", () => {
      let cur: Partial<SignalFrame> = {};
      for (const line of buf.split(/\r?\n/)) {
        const ptsMatch = line.match(/pts_time:([0-9.]+)/);
        if (ptsMatch) {
          if (typeof cur.t === "number" && typeof cur.yavg === "number") {
            frames.push({
              t: cur.t,
              yavg: cur.yavg,
              ydif: cur.ydif ?? 0,
              satavg: cur.satavg ?? 40,
              uavg: cur.uavg ?? 128,
              vavg: cur.vavg ?? 128,
            });
          }
          cur = { t: parseFloat(ptsMatch[1]) };
          continue;
        }
        const kv = line.match(/lavfi\.signalstats\.([A-Z]+)=([0-9.-]+)/);
        if (kv) {
          const val = parseFloat(kv[2]);
          if (kv[1] === "YAVG") cur.yavg = val;
          else if (kv[1] === "YDIF") cur.ydif = val;
          else if (kv[1] === "SATAVG") cur.satavg = val;
          else if (kv[1] === "UAVG") cur.uavg = val;
          else if (kv[1] === "VAVG") cur.vavg = val;
        }
      }
      if (typeof cur.t === "number" && typeof cur.yavg === "number") {
        frames.push({
          t: cur.t,
          yavg: cur.yavg,
          ydif: cur.ydif ?? 0,
          satavg: cur.satavg ?? 40,
          uavg: cur.uavg ?? 128,
          vavg: cur.vavg ?? 128,
        });
      }
      resolve();
    });
    proc.on("error", () => resolve());
  });

  if (frames.length === 0) {
    return { avgY: 120, avgSat: 45, avgU: 128, avgV: 128, flashCount: 0, whipCount: 0, bwCount: 0, frames: [] };
  }

  const avgY = frames.reduce((s, f) => s + f.yavg, 0) / frames.length;
  const avgSat = frames.reduce((s, f) => s + f.satavg, 0) / frames.length;
  const avgU = frames.reduce((s, f) => s + f.uavg, 0) / frames.length;
  const avgV = frames.reduce((s, f) => s + f.vavg, 0) / frames.length;
  const flashCount = frames.filter((f) => f.yavg > 235).length;
  const whipCount = frames.filter((f) => f.ydif > 28 && f.ydif <= 50).length;
  const bwCount = frames.filter((f) => f.satavg < 8).length;

  return { avgY, avgSat, avgU, avgV, flashCount, whipCount, bwCount, frames };
}

interface VisionCutAnnotation {
  shot?: "wide" | "medium" | "close" | "any";
  subject?: "crowd" | "speaker" | "stage" | "people" | "group" | "activity" | "product" | "venue" | "detail" | "any";
  look?: "normal" | "bw" | "invert";
  fx?: "none" | "whip" | "flash" | "zoom";
}

interface VisionManagerPlan {
  captionPreset?: "karaoke-pop" | "pop-in" | "clean" | "sticker-pill";
  accentHex?: string;
  hasTextHook?: boolean;
  paceProfile?: "slow" | "medium" | "fast" | "mixed";
  gradePreset?: "clean" | "warm-cafe" | "punchy" | "teal-orange" | "film";
  dualLayerOverlay?: { enabled: boolean; shape?: "circle" | "card" };
  motionDirections?: Array<"zoom_in" | "zoom_out" | "pan_left" | "pan_right" | "shake" | "static">;
  allowedEffects?: Array<
    "punch_zoom" | "punch_pull" | "drift_pan" | "soft_fade" | "beat_pump" | "whip_shake" | "flash_cut" | "glitch_rgb" | "motion_blur_hit"
  >;
  cuts?: VisionCutAnnotation[];
}

async function detectVisionStyleHints(
  videoPath: string,
  outputDir: string,
  totalDuration: number,
  starts: number[]
): Promise<VisionManagerPlan | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;
  try {
    const segCount = Math.min(12, starts.length);
    const sampledIndices = Array.from({ length: segCount }, (_, i) =>
      starts.length <= segCount
        ? i
        : Math.min(starts.length - 1, Math.round((i * (starts.length - 1)) / Math.max(1, segCount - 1)))
    );
    const sampleTimes = sampledIndices.map((cutIdx) => {
      const s = starts[cutIdx];
      const e = starts[cutIdx + 1] ?? totalDuration;
      return Math.max(0.08, Math.min(totalDuration - 0.15, (s + e) / 2));
    });
    const images: Array<{ type: "image_url"; image_url: { url: string; detail: "low" } }> = [];
    for (let i = 0; i < sampleTimes.length; i++) {
      const imgPath = path.join(outputDir, `vision-${i}.jpg`);
      try {
        await runFfmpegCommand(
          ["-y", "-v", "error", "-ss", sampleTimes[i].toFixed(2), "-i", videoPath, "-frames:v", "1", "-vf", "scale=240:-1", imgPath],
          outputDir
        );
        const b64 = (await fs.readFile(imgPath)).toString("base64");
        images.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}`, detail: "low" } });
      } catch (frameErr) {
        console.warn("[VisionManager] Frame sample skipped:", i, frameErr);
      }
    }
    if (images.length === 0) return null;
    const client = new OpenAI({ apiKey });
    const resp = await client.chat.completions.create({
      model: "gpt-4o-mini",
      max_tokens: 1100,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: `You are the Lead Video Editor & Template Manager. Inspect these ${images.length} sequential cut frames from a reference reel and extract ONLY the effects, layers, pacing, pan/zoom directions, and looks that ACTUALLY appear (never add unnecessary effects). Return JSON:
{
  "captionPreset": "karaoke-pop"|"pop-in"|"clean"|"sticker-pill",
  "accentHex": "#RRGGBB",
  "hasTextHook": boolean,
  "paceProfile": "slow"|"medium"|"fast"|"mixed",
  "gradePreset": "clean"|"warm-cafe"|"punchy"|"teal-orange"|"film",
  "dualLayerOverlay": { "enabled": boolean, "shape": "circle"|"card" },
  "motionDirections": ["zoom_in"|"zoom_out"|"pan_left"|"pan_right"|"shake"|"static"],
  "allowedEffects": ["punch_zoom"|"punch_pull"|"drift_pan"|"soft_fade"|"beat_pump"|"whip_shake"|"flash_cut"|"glitch_rgb"|"motion_blur_hit"],
  "cuts": [{ "shot": "wide"|"medium"|"close"|"any", "subject": "crowd"|"speaker"|"stage"|"people"|"group"|"activity"|"product"|"venue"|"detail"|"any", "look": "normal"|"bw"|"invert", "fx": "none"|"whip"|"flash"|"zoom" }]
}`,
            },
            ...images,
          ],
        },
      ],
    });
    const parsed = JSON.parse(resp.choices[0]?.message?.content || "{}") as VisionManagerPlan;
    if (Array.isArray(parsed.cuts) && parsed.cuts.length > 0 && starts.length > sampledIndices.length) {
      const mappedCuts: VisionCutAnnotation[] = [];
      for (let i = 0; i < sampledIndices.length; i++) {
        if (parsed.cuts[i]) mappedCuts[sampledIndices[i]] = parsed.cuts[i];
      }
      parsed.cuts = mappedCuts;
    }
    return parsed;
  } catch (err) {
    console.error("[VisionManager] OpenAI call failed:", err);
    return null;
  }
}

// Generate a Recipe JSON from extracted analysis
function buildRecipe(
  recipeId: string,
  pacing: PacingProfile,
  transitions: TransitionProfile,
  audio: AudioAnalysisResult | null,
  beatSyncScore: number,
  signals: VisualSignalSummary,
  visionHints: { captionPreset?: "karaoke-pop" | "pop-in" | "clean" | "sticker-pill"; accentHex?: string } | null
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

  const isHighEnergy =
    pacing.avgCutDurationSec < 0.85 ||
    pacing.minCutDurationSec < 0.45 ||
    signals.flashCount > 0 ||
    signals.whipCount >= 2;
  const isSmooth = pacing.avgCutDurationSec >= 1.5 && !isHighEnergy;

  // Choose transitions based on reference reel's energy & cut sharpness
  const transitionSet: Recipe["transition_set"] = [];
  if (isHighEnergy) {
    transitionSet.push({ type: "xfade", name: "zoomin", duration_sec: 0.16 });
    transitionSet.push({ type: "xfade", name: "smoothleft", duration_sec: 0.18 });
    transitionSet.push({ type: "xfade", name: "fadefast", duration_sec: 0.14 });
    transitionSet.push({ type: "xfade", name: "wipeleft", duration_sec: 0.18 });
  } else if (transitions.hasDissolves || isSmooth) {
    transitionSet.push({ type: "xfade", name: "dissolve", duration_sec: 0.35 });
    transitionSet.push({ type: "xfade", name: "smoothright", duration_sec: 0.3 });
    transitionSet.push({ type: "xfade", name: "fade", duration_sec: 0.28 });
  } else {
    transitionSet.push({ type: "xfade", name: "smoothleft", duration_sec: 0.24 });
    transitionSet.push({ type: "xfade", name: "zoomin", duration_sec: 0.22 });
    transitionSet.push({ type: "xfade", name: "fade", duration_sec: 0.22 });
  }

  // Real Color Grade derived from signalstats averages
  let gradePreset: Recipe["grade"]["preset"] = "clean";
  if (signals.avgSat < 26) gradePreset = "film";
  else if (signals.avgV > 133 && signals.avgSat > 45) gradePreset = "warm-cafe";
  else if (signals.avgU > 131 && signals.avgV < 129) gradePreset = "teal-orange";
  else if (isHighEnergy || signals.avgSat > 55) gradePreset = "punchy";

  const eqContrast = Number(Math.min(1.22, Math.max(0.98, isHighEnergy ? 1.12 : 1.05)).toFixed(2));
  const eqSat = Number(Math.min(1.3, Math.max(0.85, 0.95 + (signals.avgSat - 35) / 140)).toFixed(2));
  const eqBright = Number(Math.min(0.06, Math.max(-0.06, (signals.avgY - 125) / 1200)).toFixed(3));

  // Learned Effects & Speed Ramps
  const hookEffects: Recipe["effects"]["hook"] = isHighEnergy
    ? [
        { primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.14 } },
        ...(signals.flashCount > 0 ? [{ primitive: "flash_cut" as const, params: {} }] : []),
        { primitive: "whip_shake", params: { intensity: 7 } },
      ]
    : [
        { primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.08 } },
        { primitive: "soft_fade", params: {} },
      ];

  const dropEffects: Recipe["effects"]["drop"] = isHighEnergy
    ? [
        { primitive: "flash_cut", params: {} },
        { primitive: "whip_shake", params: { intensity: 10 } },
        { primitive: "beat_pump", params: {} },
        ...(pacing.minCutDurationSec < 0.45 ? [{ primitive: "glitch_rgb" as const, params: {} }] : []),
      ]
    : [
        { primitive: "beat_pump", params: {} },
        { primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.1 } },
      ];

  const bodyEffects: Recipe["effects"]["body"] = isHighEnergy
    ? [
        { primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.09 } },
        { primitive: "whip_shake", params: { intensity: 6 } },
        { primitive: "punch_pull", params: { start_scale: 1.1, end_scale: 1.0 } },
        { primitive: "motion_blur_hit", params: {} },
      ]
    : [
        { primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.05 } },
        { primitive: "drift_pan", params: { direction: "right", distance_px: 45 } },
        { primitive: "drift_pan", params: { direction: "left", distance_px: 45 } },
      ];

  const speedRamps: Recipe["pacing"]["speed_ramps"] = [];
  if (isHighEnergy && slots.length >= 2) {
    speedRamps.push({
      slot_id: "hook",
      segments: [
        { ratio: 0.4, speed: 1.35 },
        { ratio: 0.6, speed: 0.75 },
      ],
    });
    if (slots.some((s) => s.id === "segment_1")) {
      speedRamps.push({
        slot_id: "segment_1",
        segments: [
          { ratio: 0.35, speed: 1.5 },
          { ratio: 0.35, speed: 0.65 },
          { ratio: 0.3, speed: 1.2 },
        ],
      });
    }
  } else if (isSmooth && slots.some((s) => s.id === "segment_1")) {
    speedRamps.push({
      slot_id: "segment_1",
      segments: [
        { ratio: 0.45, speed: 1.15 },
        { ratio: 0.55, speed: 0.7 },
      ],
    });
  }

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
    edit_style: "styled",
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
    pacing: { speed_ramps: speedRamps, slow_mo_allow_minterpolate: false },
    caption_style: {
      engine: "ass",
      preset: visionHints?.captionPreset ?? (isHighEnergy ? "karaoke-pop" : "clean"),
      font_family: "Inter",
      font_size: isHighEnergy ? 60 : 54,
      primary_hex: "#FFFFFF",
      accent_hex: visionHints?.accentHex || (isHighEnergy ? "#10B981" : "#FFD700"),
      outline_px: 3,
      shadow_px: 2,
      safe_zone: { top_px: 220, bottom_px: 480, right_px: 160, left_px: 60 },
      min_contrast_ratio: 4.5,
    },
    transition_set: transitionSet,
    effects: {
      hook: hookEffects,
      drop: dropEffects,
      body: bodyEffects,
      photo_default: [{ primitive: "ken_burns", params: { scale: 1.12 } }],
    },
    grade: {
      preset: gradePreset,
      lut_cube: null,
      eq: { contrast: eqContrast, saturation: eqSat, brightness: eqBright },
      vignette: true,
      grain_strength: gradePreset === "film" ? 4 : isHighEnergy ? 2 : 0,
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

  const starts = [0];
  for (const c of rawCuts) {
    if (c.timestampSec >= 0.3 && c.timestampSec - starts[starts.length - 1] >= 0.3) {
      starts.push(Number(c.timestampSec.toFixed(3)));
    }
  }

  await opts.onProgress?.(78, "Analyzing 3-band frequencies, visual effects, & Vision shots...");
  const [signals, visionHints, bandEnv] = await Promise.all([
    analyzeVisualSignals(videoPath),
    detectVisionStyleHints(videoPath, outputDir, totalDuration, starts),
    audioPath
      ? analyzeAudioFrequencyBands(audioPath, totalDuration).catch(() => ({
          hz: 10,
          bass: [],
          vocal: [],
          high: [],
        }))
      : Promise.resolve({ hz: 10, bass: [], vocal: [], high: [] }),
  ]);

  const choreography = correlateAudioVisualChoreography({
    starts,
    totalDuration,
    envelope: bandEnv,
  });

  await opts.onProgress?.(88, "Generating choreography-matched blueprint recipe...");
  const recipe = buildRecipe(
    recipeId,
    pacing,
    transitions,
    audio,
    beatSyncScore,
    signals,
    visionHints
  );

  // OpenAI Template Manager overrides: strip unnecessary effects, apply exact layers/pan/zoom/pace
  if (visionHints) {
    if (visionHints.dualLayerOverlay?.enabled) {
      recipe.dual_layer_overlay = {
        enabled: true,
        start_ratio: 0.14,
        end_ratio: 0.74,
        shape: visionHints.dualLayerOverlay.shape === "card" ? "card" : "circle",
        fg_scale: 0.64,
        border_px: 6,
        border_color: "white",
      };
    }

    if (visionHints.gradePreset) {
      recipe.grade.preset = visionHints.gradePreset;
    }

    const dirs = visionHints.motionDirections ?? [];
    const allowed = new Set(visionHints.allowedEffects ?? []);
    if (allowed.size > 0 || dirs.length > 0) {
      const nextBody: Recipe["effects"]["body"] = [];
      if (dirs.includes("zoom_in") || allowed.has("punch_zoom")) {
        nextBody.push({ primitive: "punch_zoom", params: { start_scale: 1.0, end_scale: 1.07 } });
      }
      if (dirs.includes("zoom_out") || allowed.has("punch_pull")) {
        nextBody.push({ primitive: "punch_pull", params: { start_scale: 1.08, end_scale: 1.0 } });
      }
      if (dirs.includes("pan_left")) {
        nextBody.push({ primitive: "drift_pan", params: { direction: "left", distance_px: 45 } });
      }
      if (dirs.includes("pan_right")) {
        nextBody.push({ primitive: "drift_pan", params: { direction: "right", distance_px: 45 } });
      }
      if (dirs.includes("shake") || allowed.has("whip_shake")) {
        nextBody.push({ primitive: "whip_shake", params: { intensity: 6 } });
      }
      if (allowed.has("soft_fade")) {
        nextBody.push({ primitive: "soft_fade", params: {} });
      }
      if (nextBody.length > 0) {
        recipe.effects.body = nextBody;
      }

      if (!allowed.has("glitch_rgb")) {
        recipe.effects.drop = recipe.effects.drop.filter((e) => e.primitive !== "glitch_rgb");
      }
      if (!allowed.has("whip_shake") && !dirs.includes("shake")) {
        recipe.effects.hook = recipe.effects.hook.filter((e) => e.primitive !== "whip_shake");
        recipe.effects.drop = recipe.effects.drop.filter((e) => e.primitive !== "whip_shake");
      }
      if (!allowed.has("flash_cut")) {
        recipe.effects.hook = recipe.effects.hook.filter((e) => e.primitive !== "flash_cut");
        recipe.effects.drop = recipe.effects.drop.filter((e) => e.primitive !== "flash_cut");
      }
    }

    if (visionHints.paceProfile === "medium") {
      recipe.pacing.speed_ramps = [];
    }
  }

  // Merge frequency-band choreography transitions & fast<->slow speed ramps
  const uniqueTrans = Array.from(new Set(choreography.map((c) => c.suggestedTransition)));
  if (uniqueTrans.length > 0) {
    recipe.transition_set = uniqueTrans.slice(0, 6).map((name) => ({
      type: "xfade" as const,
      name,
      duration_sec: name === "dissolve" || name === "fade" ? 0.3 : 0.16,
    }));
  }

  // Detect real fast_to_slow / slow_to_fast shifts from reference reel & bind to slots
  const hasFastToSlow = choreography.some((c) => c.paceShift === "fast_to_slow");
  const hasSlowToFast = choreography.some((c) => c.paceShift === "slow_to_fast");
  if (hasFastToSlow && recipe.slots.some((s) => s.id === "segment_2")) {
    recipe.pacing.speed_ramps.push({
      slot_id: "segment_2",
      segments: [
        { ratio: 0.35, speed: 1.45 },
        { ratio: 0.65, speed: 0.6 },
      ],
    });
  }
  if (hasSlowToFast && recipe.slots.some((s) => s.id === "segment_3")) {
    recipe.pacing.speed_ramps.push({
      slot_id: "segment_3",
      segments: [
        { ratio: 0.45, speed: 0.7 },
        { ratio: 0.55, speed: 1.4 },
      ],
    });
  }

  // Annotate each cut segment in the timeline with Vision shots + 3-band choreography + signalstats looks
  const VALID_SHOTS = new Set(["wide", "medium", "close", "any"]);
  const VALID_SUBJECTS = new Set(["crowd", "speaker", "stage", "people", "group", "activity", "product", "venue", "detail", "any"]);
  const learnedBatch: LearnedPatternInput[] = [];

  recipe.timeline = starts.map((t, idx) => {
    const nextT = starts[idx + 1] ?? totalDuration;
    const segDur = nextT - t;
    const segFrames = signals.frames.filter((f) => f.t >= t && f.t < nextT);
    const interiorFrames = signals.frames.filter((f) => f.t >= t + 0.15 && f.t < nextT - 0.05);
    const maxY = segFrames.length ? Math.max(...segFrames.map((f) => f.yavg)) : signals.avgY;
    const minY = segFrames.length ? Math.min(...segFrames.map((f) => f.yavg)) : signals.avgY;
    const maxDif = interiorFrames.length ? Math.max(...interiorFrames.map((f) => f.ydif)) : 0;
    const avgSegSat = segFrames.length
      ? segFrames.reduce((s, f) => s + f.satavg, 0) / segFrames.length
      : signals.avgSat;

    const choreo = choreography[idx];
    const vCut = visionHints?.cuts?.[idx];
    const shot = vCut?.shot && VALID_SHOTS.has(vCut.shot) ? vCut.shot : "any";
    const subject = vCut?.subject && VALID_SUBJECTS.has(vCut.subject) ? vCut.subject : "any";
    const look: "normal" | "bw" | "invert" =
      vCut?.look === "bw" || avgSegSat < 8
        ? "bw"
        : vCut?.look === "invert" || (minY < 18 && maxDif > 55)
          ? "invert"
          : "normal";
    let fx: "none" | "whip" | "flash" | "zoom" = "none";
    if (vCut?.fx && vCut.fx !== "none") fx = vCut.fx;
    else if (maxY > 235) fx = "flash";
    else if (segDur < 0.6 || maxDif > 32) fx = "whip";
    else if (idx === 0 || maxDif > 16) fx = "zoom";
    else if (choreo && choreo.suggestedFx !== "none" && choreo.suggestedFx !== "flash") fx = choreo.suggestedFx;

    if (choreo) {
      const patternKey = `${choreo.trigger}:${choreo.paceShift}:${fx}:${look}:${choreo.suggestedEffect}`;
      learnedBatch.push({
        patternKey,
        trigger: choreo.trigger,
        paceShift: choreo.paceShift,
        fx,
        look,
        transitionName: choreo.suggestedTransition,
        effectPrimitive: choreo.suggestedEffect,
      });
    }

    return { t, shot, subject, look, fx };
  });

  // Self-learning: persist newly observed frequency -> effect choreography patterns
  await recordLearnedPatterns(learnedBatch).catch(() => {});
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
    visionHints ? `AI Manager: ${visionHints.paceProfile ?? "auto"} pace | ${visionHints.cuts?.length ?? 0} shots tagged` : "AI Manager: fallback mode",
    `Recipe saved: ${recipeId}.json`,
  ].join("\n");

  await opts.onProgress?.(100, "Done");

  return { recipeId, recipeName: recipe.name, cuts, audio, audioPath, pacing, transitions, recipe, summary };
}
