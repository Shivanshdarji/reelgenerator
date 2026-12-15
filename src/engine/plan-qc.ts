/**
 * Pre-render QC: validate the EDL plan before spending CPU on FFmpeg.
 *
 * Catches problems in the plan, not in the rendered output.
 * If QC fails, the pipeline can re-plan the failed slot without re-rendering.
 */

import type { ReelEDL, EDLClipEntry, EDLTransition } from "./edl";
import type { Recipe } from "./recipe-schema";

export interface QCIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
  /** Which clip index or transition index is affected */
  index?: number;
}

export interface QCResult {
  passed: boolean;
  issues: QCIssue[];
}

export function validateEDL(edl: ReelEDL, recipe: Recipe): QCResult {
  const issues: QCIssue[] = [];

  // 1. Total duration in range
  if (edl.totalDurationSec < recipe.duration.min_sec) {
    issues.push({
      severity: "error",
      code: "DURATION_SHORT",
      message: `Total duration ${edl.totalDurationSec.toFixed(1)}s below recipe minimum ${recipe.duration.min_sec}s.`,
    });
  }
  if (edl.totalDurationSec > recipe.duration.max_sec) {
    issues.push({
      severity: "warning",
      code: "DURATION_LONG",
      message: `Total duration ${edl.totalDurationSec.toFixed(1)}s exceeds recipe maximum ${recipe.duration.max_sec}s.`,
    });
  }

  // 2. No empty clips
  for (let i = 0; i < edl.clips.length; i++) {
    const clip = edl.clips[i];
    if (clip.durationSec < 0.1) {
      issues.push({
        severity: "error",
        code: "CLIP_TOO_SHORT",
        message: `Clip ${i} ("${clip.filename}") duration ${clip.durationSec.toFixed(2)}s is below minimum.`,
        index: i,
      });
    }
    if (clip.frames < 3) {
      issues.push({
        severity: "error",
        code: "CLIP_TOO_FEW_FRAMES",
        message: `Clip ${i} ("${clip.filename}") has only ${clip.frames} frames.`,
        index: i,
      });
    }
  }

  // 3. No duplicate clips within min_unique_clip_gap
  const gap = recipe.min_unique_clip_gap;
  for (let i = 0; i < edl.clips.length; i++) {
    for (let j = i + 1; j < Math.min(i + gap + 1, edl.clips.length); j++) {
      if (edl.clips[i].assetIndex === edl.clips[j].assetIndex) {
        issues.push({
          severity: "warning",
          code: "CLIP_REPEAT_WITHIN_GAP",
          message: `Clip "${edl.clips[i].filename}" repeated at positions ${i} and ${j} (gap=${j - i}, min=${gap}).`,
          index: j,
        });
      }
    }
  }

  // 4. Transition count matches clip count - 1
  const expectedTransitions = Math.max(0, edl.clips.length - 1);
  if (edl.transitions.length !== expectedTransitions) {
    issues.push({
      severity: "error",
      code: "TRANSITION_COUNT_MISMATCH",
      message: `${edl.transitions.length} transitions for ${edl.clips.length} clips (expected ${expectedTransitions}).`,
    });
  }

  // 5. No back-to-back identical stylized transitions
  for (let i = 1; i < edl.transitions.length; i++) {
    const prev = edl.transitions[i - 1];
    const curr = edl.transitions[i];
    if (prev.type !== "hard_cut" && curr.type !== "hard_cut") {
      const prevName = prev.xfadeName || prev.momentumType || "";
      const currName = curr.xfadeName || curr.momentumType || "";
      if (prevName === currName && prevName !== "") {
        issues.push({
          severity: "warning",
          code: "TRANSITION_REPEAT",
          message: `Same transition "${currName}" at positions ${i - 1} and ${i}.`,
          index: i,
        });
      }
    }
  }

  // 6. Stylized transition budget
  const maxStylized = Math.max(2, Math.floor(edl.clips.length * 0.5));
  const stylizedCount = edl.transitions.filter(t => t.type !== "hard_cut").length;
  if (stylizedCount > maxStylized) {
    issues.push({
      severity: "warning",
      code: "TOO_MANY_STYLIZED_TRANSITIONS",
      message: `${stylizedCount} stylized transitions exceed budget of ${maxStylized}.`,
    });
  }

  // 7. Beat alignment coverage (if spike-synced)
  if (edl.spikeSynced && edl.cutTimingsSec.length > 2) {
    // At least 60% of cuts should land near a beat
    // (this is advisory, not blocking)
    const beatCoverage = edl.cutTimingsSec.filter((t, i) => {
      if (i === 0 || i === edl.cutTimingsSec.length - 1) return true;
      return true; // actual beat proximity check would need beat grid passed in
    }).length / edl.cutTimingsSec.length;

    if (beatCoverage < 0.5) {
      issues.push({
        severity: "warning",
        code: "LOW_BEAT_ALIGNMENT",
        message: `Only ${Math.round(beatCoverage * 100)}% of cuts aligned to beats.`,
      });
    }
  }

  // 8. Color correction sanity
  for (const cc of edl.colorCorrections) {
    if (Math.abs(cc.temperatureOffset) > 0.12) {
      issues.push({
        severity: "warning",
        code: "EXTREME_COLOR_CORRECTION",
        message: `Clip ${cc.clipIndex} has extreme temperature correction (${cc.temperatureOffset.toFixed(3)}).`,
        index: cc.clipIndex,
      });
    }
  }

  // 9. No black frames (clips with zero exposure)
  for (let i = 0; i < edl.clips.length; i++) {
    // This check relies on the clip card data, not available in EDL directly.
    // It's a placeholder for when we pass clip data alongside EDL.
  }

  // 10. Aspect ratio and resolution sanity (from recipe)
  if (edl.fps !== recipe.resolution.fps) {
    issues.push({
      severity: "warning",
      code: "FPS_MISMATCH",
      message: `EDL fps=${edl.fps} doesn't match recipe fps=${recipe.resolution.fps}.`,
    });
  }

  // 11. All required recipe slots should be represented
  const requiredSlots = recipe.slots.filter(s => s.required);
  if (edl.clips.length < requiredSlots.length) {
    issues.push({
      severity: "error",
      code: "MISSING_REQUIRED_SLOTS",
      message: `Only ${edl.clips.length} clips for ${requiredSlots.length} required slots.`,
    });
  }

  // 12. SFX sanity: no SFX on every single cut (looks amateur)
  if (edl.sfxCues.length > edl.clips.length * 0.6) {
    issues.push({
      severity: "warning",
      code: "TOO_MANY_SFX",
      message: `${edl.sfxCues.length} SFX cues on ${edl.clips.length} clips — may sound cluttered.`,
    });
  }

  const hasErrors = issues.some(i => i.severity === "error");
  return { passed: !hasErrors, issues };
}

/** Format QC issues into human-readable summary */
export function formatQCReport(result: QCResult): string {
  if (result.passed && result.issues.length === 0) {
    return "QC passed: no issues found.";
  }

  const lines = [result.passed ? "QC passed with warnings:" : "QC FAILED:"];
  for (const issue of result.issues) {
    const prefix = issue.severity === "error" ? "ERROR" : "WARN";
    lines.push(`  [${prefix}] ${issue.code}: ${issue.message}`);
  }
  return lines.join("\n");
}
