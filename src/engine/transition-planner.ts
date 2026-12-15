/**
 * Viterbi-style DP transition planner.
 *
 * Instead of picking transitions locally per boundary, this finds the
 * globally optimal transition sequence that minimizes total cost subject to:
 * - No same transition back-to-back
 * - Budget on stylized transitions (from recipe)
 * - Beat alignment rewards
 * - Energy delta context between adjacent clips
 * - Color delta smoothing
 */

import type { ClipCard } from "./clip-analyzer";
import type { Recipe, TransitionSpec } from "./recipe-schema";
import type { EDLTransition } from "./edl";
import type { MomentumTransitionType } from "./momentum-transitions";

// ---------------------------------------------------------------------------
// Transition vocabulary — all possible transitions with base costs
// ---------------------------------------------------------------------------

interface TransitionOption {
  type: "hard_cut" | "xfade" | "momentum";
  name: string;
  baseCost: number;
  durationSec: number;
  stylized: boolean; // counts toward stylized budget
}

const ALL_TRANSITIONS: TransitionOption[] = [
  // Hard cuts (cheapest, default)
  { type: "hard_cut", name: "hard_cut", baseCost: 0, durationSec: 0, stylized: false },

  // Xfade (mild style)
  { type: "xfade", name: "fade", baseCost: 1, durationSec: 0.14, stylized: false },
  { type: "xfade", name: "dissolve", baseCost: 1.2, durationSec: 0.2, stylized: false },
  { type: "xfade", name: "fadeblack", baseCost: 1.5, durationSec: 0.18, stylized: false },
  { type: "xfade", name: "fadewhite", baseCost: 1.5, durationSec: 0.16, stylized: false },

  // Xfade (geometric, more stylized)
  { type: "xfade", name: "wipeleft", baseCost: 2, durationSec: 0.16, stylized: true },
  { type: "xfade", name: "wiperight", baseCost: 2, durationSec: 0.16, stylized: true },
  { type: "xfade", name: "slideright", baseCost: 2, durationSec: 0.16, stylized: true },
  { type: "xfade", name: "slideleft", baseCost: 2, durationSec: 0.16, stylized: true },
  { type: "xfade", name: "circleopen", baseCost: 2.5, durationSec: 0.2, stylized: true },
  { type: "xfade", name: "radial", baseCost: 2.5, durationSec: 0.2, stylized: true },

  // Momentum (high impact, stylized)
  { type: "momentum", name: "whip_blur", baseCost: 3, durationSec: 0.2, stylized: true },
  { type: "momentum", name: "zoom_through", baseCost: 3.5, durationSec: 0.24, stylized: true },
  { type: "momentum", name: "glitch_cut", baseCost: 3, durationSec: 0.14, stylized: true },
  { type: "momentum", name: "luma_wipe", baseCost: 2.5, durationSec: 0.3, stylized: true },
  { type: "momentum", name: "parallax_slide", baseCost: 2.5, durationSec: 0.32, stylized: true },
];

// ---------------------------------------------------------------------------
// Context-aware cost modifiers
// ---------------------------------------------------------------------------

interface BoundaryContext {
  /** Motion energy delta between outgoing and incoming clip */
  energyDelta: number;
  /** Color palette distance (euclidean on dominant colors) */
  colorDelta: number;
  /** Is this boundary aligned with a beat? */
  onBeat: boolean;
  /** Is this the drop beat position? */
  onDrop: boolean;
  /** Outgoing clip motion level */
  outMotion: number;
  /** Incoming clip motion level */
  inMotion: number;
  /** Both clips are static */
  bothStatic: boolean;
  /** Both clips are high-motion */
  bothHighMotion: boolean;
}

function computeBoundaryContext(
  clipA: ClipCard,
  clipB: ClipCard,
  beatTimings: number[],
  dropTime: number,
  cutTimeSec: number,
  beatSnapToleranceSec = 0.08,
): BoundaryContext {
  const energyDelta = Math.abs(clipA.motion - clipB.motion);

  // Color distance: euclidean on first dominant color
  const colA = clipA.palette.dominant[0] || [128, 128, 128];
  const colB = clipB.palette.dominant[0] || [128, 128, 128];
  const colorDelta = Math.sqrt(
    (colA[0] - colB[0]) ** 2 + (colA[1] - colB[1]) ** 2 + (colA[2] - colB[2]) ** 2
  ) / 441.67; // normalize to 0..1 (max sqrt(3*255²))

  const onBeat = beatTimings.some(b => Math.abs(b - cutTimeSec) < beatSnapToleranceSec);
  const onDrop = Math.abs(cutTimeSec - dropTime) < 0.3;

  return {
    energyDelta,
    colorDelta,
    onBeat,
    onDrop,
    outMotion: clipA.motion,
    inMotion: clipB.motion,
    bothStatic: clipA.motion < 0.25 && clipB.motion < 0.25,
    bothHighMotion: clipA.motion > 0.6 && clipB.motion > 0.6,
  };
}

function contextualCost(option: TransitionOption, ctx: BoundaryContext): number {
  let cost = option.baseCost;

  // On-beat rewards for impactful transitions
  if (ctx.onBeat) {
    if (option.stylized) cost -= 1.5; // stylized on beat = good
    if (option.type === "hard_cut") cost -= 0.3; // cuts on beats feel tight
  } else {
    if (option.stylized) cost += 0.5; // stylized off-beat = less motivated
  }

  // Drop beat: reward high-impact transitions
  if (ctx.onDrop) {
    if (option.name === "zoom_through" || option.name === "glitch_cut") cost -= 3;
    else if (option.name === "whip_blur") cost -= 2;
    else if (option.type === "hard_cut") cost += 1; // hard cut on drop = wasted moment
  }

  // High energy delta: dissolve/fade to bridge the shift
  if (ctx.energyDelta > 0.4) {
    if (option.name === "dissolve" || option.name === "fade") cost -= 1;
    if (option.name === "whip_blur") cost -= 0.5;
  }

  // Large color delta: dissolve helps mask jarring shift
  if (ctx.colorDelta > 0.3) {
    if (option.name === "dissolve" || option.name === "fade" || option.name === "fadeblack") cost -= 1.5;
    if (option.type === "hard_cut") cost += 1; // hard cut across big color change = jarring
  }

  // Both static: add perceived motion with slide/parallax
  if (ctx.bothStatic) {
    if (option.name === "parallax_slide" || option.name === "slideleft" || option.name === "slideright") cost -= 1.5;
  }

  // Both high motion: hard cut carries momentum, transition would slow it
  if (ctx.bothHighMotion) {
    if (option.type === "hard_cut") cost -= 1;
    if (option.durationSec > 0.2) cost += 1; // long transitions break momentum
  }

  // High out-motion + low in-motion: whip blur transfers energy then settles
  if (ctx.outMotion > 0.5 && ctx.inMotion < 0.3) {
    if (option.name === "whip_blur") cost -= 1;
  }

  return cost;
}

// ---------------------------------------------------------------------------
// Filter available transitions by recipe's transition_set
// ---------------------------------------------------------------------------

function filterByRecipe(recipe: Recipe): TransitionOption[] {
  const allowed = new Set<string>();

  // Always allow hard cut
  allowed.add("hard_cut");

  for (const spec of recipe.transition_set) {
    if (spec.type === "xfade") {
      allowed.add(spec.name);
    } else if (spec.type === "primitive") {
      allowed.add(spec.name);
    }
  }

  return ALL_TRANSITIONS.filter(t => allowed.has(t.name));
}

// ---------------------------------------------------------------------------
// Viterbi DP: find minimum-cost transition sequence
// ---------------------------------------------------------------------------

export interface TransitionPlanResult {
  transitions: EDLTransition[];
  totalCost: number;
  stylizedCount: number;
}

export function planTransitions(params: {
  clips: ClipCard[];
  recipe: Recipe;
  beatTimings: number[];
  cutTimingsSec: number[];
  dropTimeSec: number;
  maxStylized?: number;
  seed?: number;
}): TransitionPlanResult {
  const { clips, recipe, beatTimings, cutTimingsSec, dropTimeSec, seed = 42 } = params;
  const boundaries = clips.length - 1;

  if (boundaries <= 0) {
    return { transitions: [], totalCost: 0, stylizedCount: 0 };
  }

  const maxStylized = params.maxStylized ?? Math.max(2, Math.floor(boundaries * 0.4));
  const options = filterByRecipe(recipe);

  if (options.length === 0) {
    // Fallback: hard cuts everywhere
    return {
      transitions: Array.from({ length: boundaries }, (_, i) => ({
        afterClipIndex: i,
        type: "hard_cut" as const,
        durationSec: 0,
        cost: 0,
        reason: "no transitions available in recipe",
      })),
      totalCost: 0,
      stylizedCount: 0,
    };
  }

  // DP states: [boundary_index][option_index] → { cost, stylizedUsed, prevOption }
  const N = boundaries;
  const K = options.length;

  // For small boundary counts (typical: 4-12), enumerate fully
  // State: (boundary, lastOptionIdx, stylizedUsed) → minCost + backpointer
  interface DPState {
    cost: number;
    prevOptionIdx: number;
    prevStylized: number;
  }

  // Compute boundary contexts
  const contexts: BoundaryContext[] = [];
  for (let b = 0; b < N; b++) {
    const cutTime = cutTimingsSec[b + 1] || 0;
    contexts.push(computeBoundaryContext(
      clips[b], clips[b + 1],
      beatTimings, dropTimeSec, cutTime,
      recipe.cut_pattern.snap_tolerance_ms / 1000,
    ));
  }

  // Simplified DP: track (boundary, lastOption) with greedy stylized budget
  // dp[b][k] = min cost to reach boundary b using option k, with how many stylized used
  const dp: { cost: number; stylized: number; prev: number }[][] =
    Array.from({ length: N }, () =>
      Array.from({ length: K }, () => ({ cost: Infinity, stylized: 0, prev: -1 }))
    );

  // Initialize first boundary
  for (let k = 0; k < K; k++) {
    const opt = options[k];
    const cost = contextualCost(opt, contexts[0]);
    const sty = opt.stylized ? 1 : 0;
    if (sty <= maxStylized) {
      dp[0][k] = { cost, stylized: sty, prev: -1 };
    }
  }

  // Fill forward
  for (let b = 1; b < N; b++) {
    for (let k = 0; k < K; k++) {
      const opt = options[k];
      const localCost = contextualCost(opt, contexts[b]);
      const addStylized = opt.stylized ? 1 : 0;

      for (let prev = 0; prev < K; prev++) {
        if (dp[b - 1][prev].cost === Infinity) continue;

        // No same transition back-to-back
        if (options[prev].name === opt.name && opt.name !== "hard_cut") continue;

        const totalStylized = dp[b - 1][prev].stylized + addStylized;
        if (totalStylized > maxStylized) continue;

        // Penalty for same type back-to-back (even if different name)
        const typePenalty = options[prev].type === opt.type && opt.type !== "hard_cut" ? 0.5 : 0;

        const totalCost = dp[b - 1][prev].cost + localCost + typePenalty;

        if (totalCost < dp[b][k].cost) {
          dp[b][k] = { cost: totalCost, stylized: totalStylized, prev };
        }
      }
    }
  }

  // Backtrack to find optimal sequence
  let bestK = 0;
  let bestCost = Infinity;
  for (let k = 0; k < K; k++) {
    if (dp[N - 1][k].cost < bestCost) {
      bestCost = dp[N - 1][k].cost;
      bestK = k;
    }
  }

  const chosenIndices: number[] = new Array(N);
  chosenIndices[N - 1] = bestK;
  for (let b = N - 1; b > 0; b--) {
    chosenIndices[b - 1] = dp[b][chosenIndices[b]].prev;
  }

  // Build EDL transitions
  const transitions: EDLTransition[] = [];
  let stylizedCount = 0;

  for (let b = 0; b < N; b++) {
    const optIdx = chosenIndices[b];
    const opt = optIdx >= 0 ? options[optIdx] : options[0];
    if (opt.stylized) stylizedCount++;

    const ctx = contexts[b];
    const reason = buildReason(opt, ctx);

    transitions.push({
      afterClipIndex: b,
      type: opt.type,
      xfadeName: opt.type === "xfade" ? opt.name : undefined,
      momentumType: opt.type === "momentum" ? opt.name as MomentumTransitionType : undefined,
      durationSec: opt.durationSec,
      cost: Number(contextualCost(opt, ctx).toFixed(2)),
      reason,
    });
  }

  return { transitions, totalCost: Number(bestCost.toFixed(2)), stylizedCount };
}

function buildReason(opt: TransitionOption, ctx: BoundaryContext): string {
  const parts: string[] = [];
  if (ctx.onDrop) parts.push("drop beat");
  else if (ctx.onBeat) parts.push("on beat");
  if (ctx.colorDelta > 0.3) parts.push("color bridge");
  if (ctx.energyDelta > 0.4) parts.push("energy shift");
  if (ctx.bothStatic) parts.push("add motion");
  if (ctx.bothHighMotion) parts.push("maintain momentum");
  if (parts.length === 0) parts.push("default");
  return `${opt.name}: ${parts.join(", ")}`;
}
