/**
 * Shot flow optimizer — post-assignment pass that reorders cuts for visual continuity.
 *
 * Scores adjacent pairs on:
 * - Framing variety (penalize same-size shots back-to-back)
 * - Color temperature consistency (penalize jarring warm→cool jumps)
 * - Motion direction matching (exiting pan direction → entering pan direction)
 * - Subject diversity (don't repeat same crop region)
 *
 * Uses greedy swap optimization: iterate pairs, swap if flow score improves,
 * respecting the first (hook) and last (CTA) slot locks.
 */

import type { ScoredMediaAsset, MediaOrientation } from "./media-scorer";

export interface FlowScoredSlot {
  assetIndex: number;
  orientation: MediaOrientation;
  sharpness: number;
  motion: number;
  exposure: number;
  cropFocusX: number;
  cropFocusY: number;
  isImage: boolean;
}

interface PairScore {
  framingPenalty: number;
  colorJumpPenalty: number;
  motionClashPenalty: number;
  regionRepeatPenalty: number;
  total: number;
}

function scorePair(a: FlowScoredSlot, b: FlowScoredSlot): PairScore {
  // Framing: same orientation back-to-back is boring
  const framingPenalty = a.orientation === b.orientation ? 8 : 0;

  // Color temperature: big exposure jumps feel jarring
  const exposureDelta = Math.abs(a.exposure - b.exposure);
  const colorJumpPenalty = exposureDelta > 0.35 ? exposureDelta * 20 : 0;

  // Motion: two high-motion cuts back-to-back without a breather feels chaotic
  const bothHighMotion = a.motion > 0.7 && b.motion > 0.7;
  const bothStatic = a.motion < 0.25 && b.motion < 0.25;
  const motionClashPenalty = bothHighMotion ? 12 : bothStatic ? 6 : 0;

  // Region: same crop focus area = visually repetitive
  const focusDist = Math.sqrt(
    Math.pow(a.cropFocusX - b.cropFocusX, 2) +
    Math.pow(a.cropFocusY - b.cropFocusY, 2)
  );
  const regionRepeatPenalty = focusDist < 0.12 ? 10 : 0;

  // Bonus: image→video or video→image alternation feels editorial
  const typeAlternation = a.isImage !== b.isImage ? -4 : 0;

  // Bonus: motion variety (high→low or low→high) creates rhythm
  const motionVariety = Math.abs(a.motion - b.motion) > 0.3 ? -5 : 0;

  const total =
    framingPenalty +
    colorJumpPenalty +
    motionClashPenalty +
    regionRepeatPenalty +
    typeAlternation +
    motionVariety;

  return { framingPenalty, colorJumpPenalty, motionClashPenalty, regionRepeatPenalty, total };
}

function scoreSequence(slots: FlowScoredSlot[]): number {
  let total = 0;
  for (let i = 0; i < slots.length - 1; i++) {
    total += scorePair(slots[i], slots[i + 1]).total;
  }
  return total;
}

/**
 * Optimizes slot ordering for visual flow.
 * First and last slots are locked (hook + CTA positions).
 * Returns reordered indices into the original array.
 */
export function optimizeShotFlow(
  slots: FlowScoredSlot[],
  maxIterations = 200
): number[] {
  if (slots.length <= 3) {
    return slots.map((_, i) => i);
  }

  // Work with indices so we can track the reordering
  const indices = slots.map((_, i) => i);
  const working = [...slots];
  let bestScore = scoreSequence(working);

  // Greedy swap optimization on the middle section (skip first and last)
  for (let iter = 0; iter < maxIterations; iter++) {
    let improved = false;

    for (let i = 1; i < working.length - 2; i++) {
      for (let j = i + 1; j < working.length - 1; j++) {
        // Try swapping i and j
        [working[i], working[j]] = [working[j], working[i]];
        [indices[i], indices[j]] = [indices[j], indices[i]];

        const newScore = scoreSequence(working);
        if (newScore < bestScore) {
          bestScore = newScore;
          improved = true;
        } else {
          // Revert
          [working[i], working[j]] = [working[j], working[i]];
          [indices[i], indices[j]] = [indices[j], indices[i]];
        }
      }
    }

    if (!improved) break;
  }

  return indices;
}

/**
 * Builds flow-scored slots from scored media assets for the optimizer.
 */
export function buildFlowSlots(assets: ScoredMediaAsset[]): FlowScoredSlot[] {
  return assets.map((a) => ({
    assetIndex: a.index,
    orientation: a.orientation,
    sharpness: a.sharpness,
    motion: a.motion,
    exposure: a.exposure,
    cropFocusX: a.cropFocusX,
    cropFocusY: a.cropFocusY,
    isImage: a.isImage,
  }));
}

/**
 * Applies a cinematic shot-size progression: wide → medium → close → reaction.
 * Uses sharpness as a proxy for shot size (close-ups tend to be sharper).
 * Returns suggested reorder of the middle slots to follow this pattern.
 */
export function applyShotSizeProgression(slots: FlowScoredSlot[]): number[] {
  if (slots.length <= 3) {
    return slots.map((_, i) => i);
  }

  const indices = slots.map((_, i) => i);
  const middle = indices.slice(1, -1);

  // Sort middle slots by sharpness (proxy for shot tightness)
  // Pattern: alternate between low-sharpness (wide) and high-sharpness (close)
  const sorted = [...middle].sort(
    (a, b) => slots[a].sharpness - slots[b].sharpness
  );

  const reordered: number[] = [];
  let lo = 0;
  let hi = sorted.length - 1;
  let pickLow = true;

  while (lo <= hi) {
    if (pickLow) {
      reordered.push(sorted[lo++]);
    } else {
      reordered.push(sorted[hi--]);
    }
    pickLow = !pickLow;
  }

  return [indices[0], ...reordered, indices[indices.length - 1]];
}

/**
 * Full flow optimization pipeline: shot-size progression + pair swap optimization.
 */
export function optimizeFullShotFlow(
  assets: ScoredMediaAsset[],
  maxIterations = 200
): number[] {
  const flowSlots = buildFlowSlots(assets);

  // Phase 1: Apply shot-size progression as initial ordering
  const progOrder = applyShotSizeProgression(flowSlots);
  const progSlots = progOrder.map((i) => flowSlots[i]);

  // Phase 2: Swap-optimize for pairwise flow
  const swapOrder = optimizeShotFlow(progSlots, maxIterations);

  // Map back through both reorderings
  return swapOrder.map((i) => progOrder[i]);
}
