/**
 * Edit Decision List — the intermediate format between planning and rendering.
 *
 * The planner produces a ReelEDL. The renderer executes it. This separation
 * makes the system debuggable (inspect plan without rendering), replayable
 * (same EDL = same output), and testable (validate plan before spending CPU).
 */

import type { ColorLook, MotionType, EntryFx, MotionStyle } from "./motion-planner";
import type { MomentumTransitionType } from "./momentum-transitions";
import type { TransitionSpec } from "./recipe-schema";

// ---------------------------------------------------------------------------
// Clip-level decisions
// ---------------------------------------------------------------------------

export interface EDLClipEntry {
  /** Index into the original scored asset array */
  assetIndex: number;
  /** Absolute path to source file */
  filePath: string;
  /** Human-readable filename */
  filename: string;
  /** true = image, false = video */
  isImage: boolean;
  /** Source needs HDR→SDR tonemap */
  isHdr: boolean;
  /** Source fps (for slow-mo decisions) */
  srcFps: number;
  /** Start timestamp in source file (seconds) */
  inSec: number;
  /** Duration this clip occupies in the reel timeline (seconds) */
  durationSec: number;
  /** Frame count at output fps */
  frames: number;
  /** Playback speed multiplier (1.0 = normal, 0.5 = half speed) */
  speed: number;
  /** Base zoom level for zoompan */
  baseZoom: number;
  /** Camera motion type applied to this clip */
  motion: MotionType;
  /** Entry effect on first frames */
  entryFx: EntryFx;
  /** Fade-out on last frames */
  exitFade: boolean;
  /** Subject-aware crop center (0..1) */
  cropFocusX: number;
  cropFocusY: number;
  /** Photo/short-clip needs ken burns treatment */
  needsKenBurns: boolean;
  /** Stutter cut from previous clip (punchy style) */
  stutter?: boolean;
}

// ---------------------------------------------------------------------------
// Transition decisions between clips
// ---------------------------------------------------------------------------

export interface EDLTransition {
  /** Position in the EDL (between clip[index] and clip[index+1]) */
  afterClipIndex: number;
  /** Transition category */
  type: "hard_cut" | "xfade" | "momentum";
  /** For xfade: FFmpeg xfade transition name */
  xfadeName?: string;
  /** For momentum: transition type from momentum-transitions module */
  momentumType?: MomentumTransitionType;
  /** Duration of the transition overlap (seconds) */
  durationSec: number;
  /** Cost score from Viterbi (lower = better fit) */
  cost: number;
  /** Why this transition was chosen */
  reason: string;
}

// ---------------------------------------------------------------------------
// SFX cues
// ---------------------------------------------------------------------------

export interface EDLSfxCue {
  /** Timeline position (seconds) */
  timeSec: number;
  /** SFX category */
  category: "whoosh" | "impact" | "riser" | "sparkle" | "click" | "none";
  /** Volume relative to music (0..1) */
  volume: number;
  /** Associated transition index, if any */
  transitionIndex?: number;
}

// ---------------------------------------------------------------------------
// Per-clip color correction
// ---------------------------------------------------------------------------

export interface EDLColorCorrection {
  /** Clip index this correction applies to */
  clipIndex: number;
  /** Temperature offset toward median (-0.1 to 0.1, negative = cool, positive = warm) */
  temperatureOffset: number;
  /** Exposure correction offset (-0.15 to 0.15) */
  exposureOffset: number;
  /** Saturation correction multiplier (0.85 to 1.15) */
  saturationMult: number;
}

// ---------------------------------------------------------------------------
// Caption / text overlay decisions
// ---------------------------------------------------------------------------

export interface EDLCaptionCue {
  /** Timeline start (seconds) */
  startSec: number;
  /** Timeline end (seconds) */
  endSec: number;
  /** Text content */
  text: string;
  /** Role determines styling */
  role: "hook" | "body" | "cta" | "synced_word";
  /** For synced_word: index of the active word in the phrase */
  activeWordIndex?: number;
}

// ---------------------------------------------------------------------------
// The complete EDL
// ---------------------------------------------------------------------------

export interface ReelEDL {
  /** Recipe that generated this plan */
  recipeId: string;
  recipeVersion: string;

  /** Render metadata */
  brandName: string;
  totalDurationSec: number;
  totalFrames: number;
  fps: number;

  /** Style decisions */
  style: MotionStyle;
  look: ColorLook;
  seed: number;
  bpm: number;
  spikeSynced: boolean;

  /** Ordered clip entries (the timeline) */
  clips: EDLClipEntry[];

  /** Transition between each pair of clips */
  transitions: EDLTransition[];

  /** SFX cues along the timeline */
  sfxCues: EDLSfxCue[];

  /** Per-clip color correction offsets */
  colorCorrections: EDLColorCorrection[];

  /** Audio decisions */
  audio: {
    /** Path to music file, null if no music */
    musicPath: string | null;
    /** Loudness normalization target (LUFS) */
    loudnormLufs: number;
    /** Fade in/out durations */
    fadeInSec: number;
    fadeOutSec: number;
    /** Duck music under voiceover by this many dB */
    duckUnderVoiceoverDb: number;
  };

  /** Grade decisions */
  grade: {
    preset: string;
    lutCube: string | null;
    eq: { contrast: number; saturation: number; brightness: number };
    vignette: boolean;
    grainStrength: number;
  };

  /** Cut timing landmarks for caption sync */
  cutTimingsSec: number[];

  /** Warnings generated during planning */
  warnings: string[];

  /** QC results (populated by pre-render QC pass) */
  qcPassed?: boolean;
  qcIssues?: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Compute cut timing landmarks from EDL clips */
export function computeCutTimings(clips: EDLClipEntry[]): number[] {
  const timings: number[] = [0];
  let acc = 0;
  for (const clip of clips) {
    acc += clip.durationSec;
    timings.push(Number(acc.toFixed(3)));
  }
  return timings;
}

/** Serialize EDL to JSON for debugging/inspection */
export function serializeEDL(edl: ReelEDL): string {
  return JSON.stringify(edl, null, 2);
}

/** Compute total duration from clips (source of truth) */
export function computeTotalDuration(clips: EDLClipEntry[]): number {
  return Number(clips.reduce((sum, c) => sum + c.durationSec, 0).toFixed(3));
}
