/**
 * Per-clip color normalization.
 *
 * Footage from mixed lighting looks incoherent without correction.
 * This module computes per-clip color correction offsets that shift
 * each clip toward the median warmth/exposure of the entire reel,
 * BEFORE the recipe grade is applied on top.
 *
 * Output: FFmpeg filter fragment per clip (prepended to the grade chain).
 */

import type { ClipCard } from "./clip-analyzer";
import type { EDLColorCorrection } from "./edl";

// ---------------------------------------------------------------------------
// Compute correction offsets
// ---------------------------------------------------------------------------

export function computeColorCorrections(
  clips: ClipCard[],
  assignedIndices: number[],
): EDLColorCorrection[] {
  if (assignedIndices.length === 0) return [];

  const assigned = assignedIndices.map(i => clips[i]);

  // Compute medians
  const warmths = assigned.map(c => c.palette.warmth).sort((a, b) => a - b);
  const brightnesses = assigned.map(c => c.palette.avgBrightness).sort((a, b) => a - b);
  const saturations = assigned.map(c => c.palette.avgSaturation).sort((a, b) => a - b);

  const medianWarmth = warmths[Math.floor(warmths.length / 2)];
  const medianBrightness = brightnesses[Math.floor(brightnesses.length / 2)];
  const medianSaturation = saturations[Math.floor(saturations.length / 2)];

  const corrections: EDLColorCorrection[] = [];

  for (let i = 0; i < assignedIndices.length; i++) {
    const clip = clips[assignedIndices[i]];

    // Temperature: warmth delta → colorbalance offset
    // Positive = needs warming (more red, less blue)
    // Negative = needs cooling (more blue, less red)
    const warmthDelta = medianWarmth - clip.palette.warmth;
    // Clamp to prevent extreme shifts
    const temperatureOffset = Math.max(-0.08, Math.min(0.08, warmthDelta * 0.4));

    // Exposure: brightness delta → eq brightness offset
    const brightDelta = medianBrightness - clip.palette.avgBrightness;
    const exposureOffset = Math.max(-0.12, Math.min(0.12, brightDelta * 0.5));

    // Saturation: ratio toward median
    const satRatio = medianSaturation > 0.01
      ? clip.palette.avgSaturation / medianSaturation
      : 1;
    // Invert: if clip is 1.3x median saturation, we multiply by 1/1.3 ≈ 0.77
    const saturationMult = Math.max(0.85, Math.min(1.15, 1 / Math.max(0.5, satRatio)));

    // Skip correction if changes are negligible
    if (
      Math.abs(temperatureOffset) < 0.005 &&
      Math.abs(exposureOffset) < 0.005 &&
      Math.abs(saturationMult - 1) < 0.02
    ) {
      corrections.push({
        clipIndex: i,
        temperatureOffset: 0,
        exposureOffset: 0,
        saturationMult: 1,
      });
      continue;
    }

    corrections.push({
      clipIndex: i,
      temperatureOffset: Number(temperatureOffset.toFixed(4)),
      exposureOffset: Number(exposureOffset.toFixed(4)),
      saturationMult: Number(saturationMult.toFixed(3)),
    });
  }

  return corrections;
}

// ---------------------------------------------------------------------------
// Generate FFmpeg filter fragment from correction
// ---------------------------------------------------------------------------

/**
 * Returns an FFmpeg filter fragment that normalizes this clip's color
 * toward the reel median. Prepend this BEFORE the recipe grade filter.
 * Returns empty string if no correction needed.
 */
export function buildCorrectionFilter(correction: EDLColorCorrection): string {
  const parts: string[] = [];

  // Temperature correction via colorbalance
  if (Math.abs(correction.temperatureOffset) >= 0.005) {
    const t = correction.temperatureOffset;
    // Warm: add red shadows/highlights, reduce blue
    // Cool: add blue shadows/highlights, reduce red
    parts.push(
      `colorbalance=rs=${(t * 0.5).toFixed(3)}:gs=${(t * 0.15).toFixed(3)}:bs=${(-t * 0.5).toFixed(3)}:` +
      `rh=${(t * 0.4).toFixed(3)}:bh=${(-t * 0.4).toFixed(3)}`
    );
  }

  // Exposure + saturation correction via eq
  const hasExposure = Math.abs(correction.exposureOffset) >= 0.005;
  const hasSaturation = Math.abs(correction.saturationMult - 1) >= 0.02;

  if (hasExposure || hasSaturation) {
    const eqParts: string[] = [];
    if (hasExposure) {
      eqParts.push(`brightness=${correction.exposureOffset.toFixed(3)}`);
    }
    if (hasSaturation) {
      eqParts.push(`saturation=${correction.saturationMult.toFixed(2)}`);
    }
    parts.push(`eq=${eqParts.join(":")}`);
  }

  return parts.join(",");
}

/**
 * Checks if correction values are within safe ranges for skin tones.
 * Returns true if correction might affect skin tones adversely.
 */
export function checkSkinToneSafety(correction: EDLColorCorrection): boolean {
  // Skin tones live in warm-orange range. Large blue shifts or
  // desaturation hurt skin. Flag for manual review.
  return correction.temperatureOffset < -0.05 || correction.saturationMult < 0.88;
}
