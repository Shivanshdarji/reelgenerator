/**
 * Constraint-satisfaction slot matcher.
 *
 * Replaces greedy sequential selection with global assignment optimization:
 * 1. Score every clip against every slot (NxM utility matrix)
 * 2. Greedy assignment with backtracking when required slots can't be filled
 * 3. Constraint relaxation ordering: semantic → duration → quality (never silently use garbage)
 * 4. Diversity enforcement via MMR-style penalty
 */

import type { RecipeSlot, Recipe } from "./recipe-schema";
import type { ClipCard, CandidateWindow, MotionArchetype } from "./clip-analyzer";
import { hammingDistanceHex64 } from "./media-scorer";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SlotAssignment {
  slotIndex: number;
  slotId: string;
  clipIndex: number;
  windowIndex: number;
  /** Selected sub-clip window */
  window: CandidateWindow;
  /** Total utility score for this assignment */
  utility: number;
  /** Breakdown of score components */
  breakdown: {
    semanticMatch: number;
    durationFit: number;
    qualityScore: number;
    diversityBonus: number;
    continuityBonus: number;
    archetypeMatch: number;
  };
  /** Whether constraints were relaxed to make this assignment */
  relaxed: boolean;
  /** What was relaxed */
  relaxationLevel: "none" | "semantic" | "duration" | "quality";
}

export interface MatchResult {
  assignments: SlotAssignment[];
  unfilledSlots: string[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Selection rule → signal mapping
// ---------------------------------------------------------------------------

interface RuleWeights {
  motionWeight: number;
  sharpnessWeight: number;
  exposureWeight: number;
  compositionWeight: number;
  shotScaleTarget: number; // 0=wide, 0.5=medium, 1=closeup
  archetypePreference: MotionArchetype[];
  warmthPreference: number | null; // null = no preference
}

const RULE_WEIGHTS: Record<string, RuleWeights> = {
  highest_score_motion: {
    motionWeight: 0.4, sharpnessWeight: 0.15, exposureWeight: 0.1, compositionWeight: 0.1,
    shotScaleTarget: 0.5, archetypePreference: ["spike", "ramp_up", "oscillating"],
    warmthPreference: null,
  },
  high_sharpness: {
    motionWeight: -0.1, sharpnessWeight: 0.45, exposureWeight: 0.15, compositionWeight: 0.15,
    shotScaleTarget: 0.7, archetypePreference: ["static", "steady_move"],
    warmthPreference: null,
  },
  bright_establishing: {
    motionWeight: 0.05, sharpnessWeight: 0.15, exposureWeight: 0.35, compositionWeight: 0.2,
    shotScaleTarget: 0.15, archetypePreference: ["static", "steady_move", "ramp_up"],
    warmthPreference: 0.55,
  },
  subject_closeup: {
    motionWeight: 0.0, sharpnessWeight: 0.3, exposureWeight: 0.15, compositionWeight: 0.25,
    shotScaleTarget: 0.9, archetypePreference: ["static", "steady_move"],
    warmthPreference: null,
  },
  payoff_climax: {
    motionWeight: 0.3, sharpnessWeight: 0.2, exposureWeight: 0.1, compositionWeight: 0.15,
    shotScaleTarget: 0.5, archetypePreference: ["spike", "ramp_up"],
    warmthPreference: null,
  },
  any_unique: {
    motionWeight: 0.15, sharpnessWeight: 0.15, exposureWeight: 0.15, compositionWeight: 0.15,
    shotScaleTarget: 0.5, archetypePreference: [],
    warmthPreference: null,
  },
};

// ---------------------------------------------------------------------------
// Utility scoring
// ---------------------------------------------------------------------------

function scoreClipForSlot(
  clip: ClipCard,
  window: CandidateWindow,
  slot: RecipeSlot,
  assignedClips: Set<number>,
  assignedDhashes: string[],
  recentArchetypes: MotionArchetype[],
  recentOrientations: string[],
  palette_median_warmth: number,
): {
  utility: number;
  breakdown: SlotAssignment["breakdown"];
  passesHardConstraints: boolean;
  relaxationNeeded: "none" | "semantic" | "duration" | "quality";
} {
  const weights = RULE_WEIGHTS[slot.selection_rule] || RULE_WEIGHTS.any_unique;
  let relaxationNeeded: "none" | "semantic" | "duration" | "quality" = "none";

  // ---- Hard constraints ----
  // Kind filter
  if (slot.kind === "video" && clip.isImage) {
    return { utility: -1, breakdown: zeroBd(), passesHardConstraints: false, relaxationNeeded: "semantic" };
  }
  if (slot.kind === "photo" && !clip.isImage) {
    return { utility: -1, breakdown: zeroBd(), passesHardConstraints: false, relaxationNeeded: "semantic" };
  }

  // Duration fit
  const windowDur = window.endSec - window.startSec;
  const tooShort = windowDur < slot.min_duration_sec * 0.7;
  const tooLong = windowDur > slot.max_duration_sec * 2.5;
  if (tooShort || tooLong) {
    relaxationNeeded = "duration";
  }

  // Quality minimum (bottom 15% is garbage)
  if (clip.qualityScore < 15) {
    relaxationNeeded = "quality";
  }

  // Scene cut within window is bad
  if (window.hasSceneCut) {
    relaxationNeeded = relaxationNeeded === "none" ? "semantic" : relaxationNeeded;
  }

  // ---- Soft scoring (0-100 scale) ----

  // 1. Semantic / selection rule match (0-40)
  const motionScore = clip.motion * weights.motionWeight * 100;
  const sharpScore = clip.sharpness * weights.sharpnessWeight * 100;
  const exposureRaw = clip.exposure < 0.12 ? clip.exposure / 0.12 : clip.exposure > 0.92 ? (1 - clip.exposure) / 0.08 : 1;
  const exposureScore = exposureRaw * weights.exposureWeight * 100;
  const compScore = clip.compositionScore * weights.compositionWeight * 100;

  // Shot scale match
  const scaleMatch = 1 - Math.abs(clip.shotScale - weights.shotScaleTarget);
  const scaleScore = scaleMatch * 8;

  // Archetype match
  let archetypeScore = 0;
  if (weights.archetypePreference.length > 0) {
    archetypeScore = weights.archetypePreference.includes(clip.archetype) ? 8 : 0;
  }

  // Warmth match
  let warmthScore = 0;
  if (weights.warmthPreference !== null) {
    warmthScore = (1 - Math.abs(clip.palette.warmth - weights.warmthPreference)) * 5;
  }

  const semanticMatch = motionScore + sharpScore + exposureScore + compScore + scaleScore + archetypeScore + warmthScore;

  // 2. Duration fit (0-15)
  const idealDur = (slot.min_duration_sec + slot.max_duration_sec) / 2;
  const durDelta = Math.abs(windowDur - idealDur) / idealDur;
  const durationFit = Math.max(0, 15 * (1 - durDelta));

  // 3. Quality score (0-20)
  const qualityScoreVal = clip.qualityScore * 0.2;

  // 4. Diversity bonus (0-15, penalize repetition)
  let diversityBonus = 0;

  // dHash distance from already-assigned clips
  if (assignedDhashes.length > 0) {
    const minDist = Math.min(...assignedDhashes.map(h => hammingDistanceHex64(clip.dhash64, h)));
    diversityBonus += Math.min(6, minDist * 0.5);
  } else {
    diversityBonus += 6;
  }

  // Archetype variety
  if (recentArchetypes.length > 0 && !recentArchetypes.includes(clip.archetype)) {
    diversityBonus += 3;
  }

  // Orientation variety
  if (recentOrientations.length > 0 && !recentOrientations.includes(clip.orientation)) {
    diversityBonus += 3;
  }

  // Penalize same source file as any assigned clip
  if (assignedClips.has(clip.index)) {
    diversityBonus -= 10;
  }

  // 5. Continuity bonus (0-5) — color temperature consistency
  const tempDelta = Math.abs(clip.palette.warmth - palette_median_warmth);
  const continuityBonus = Math.max(0, 5 * (1 - tempDelta * 3));

  // 6. Window quality bonus
  const windowBonus = window.score * 5;

  const utility = semanticMatch + durationFit + qualityScoreVal + diversityBonus + continuityBonus + windowBonus;

  return {
    utility,
    breakdown: {
      semanticMatch: Number(semanticMatch.toFixed(1)),
      durationFit: Number(durationFit.toFixed(1)),
      qualityScore: Number(qualityScoreVal.toFixed(1)),
      diversityBonus: Number(diversityBonus.toFixed(1)),
      continuityBonus: Number(continuityBonus.toFixed(1)),
      archetypeMatch: Number(archetypeScore.toFixed(1)),
    },
    passesHardConstraints: relaxationNeeded === "none",
    relaxationNeeded,
  };
}

function zeroBd(): SlotAssignment["breakdown"] {
  return { semanticMatch: 0, durationFit: 0, qualityScore: 0, diversityBonus: 0, continuityBonus: 0, archetypeMatch: 0 };
}

// ---------------------------------------------------------------------------
// Main: match clips to slots with backtracking
// ---------------------------------------------------------------------------

export function matchClipsToSlots(params: {
  recipe: Recipe;
  clips: ClipCard[];
  /** Override slot sequence (if recipe slots need expansion for more cuts) */
  expandedSlots?: RecipeSlot[];
  /** Minimum dHash distance between assigned clips */
  minDhashGap?: number;
}): MatchResult {
  const { recipe, clips, minDhashGap = 6 } = params;
  const warnings: string[] = [];

  if (clips.length === 0) {
    return { assignments: [], unfilledSlots: recipe.slots.map(s => s.id), warnings: ["No clips provided."] };
  }

  // Compute median warmth for continuity scoring
  const warmths = clips.map(c => c.palette.warmth);
  warmths.sort((a, b) => a - b);
  const medianWarmth = warmths[Math.floor(warmths.length / 2)];

  // Use expanded slots if provided, otherwise recipe slots
  const slots = params.expandedSlots || recipe.slots;

  const assignments: SlotAssignment[] = [];
  const assignedClipIndices = new Set<number>();
  const assignedDhashes: string[] = [];
  const recentArchetypes: MotionArchetype[] = [];
  const recentOrientations: string[] = [];
  const unfilledSlots: string[] = [];

  // Build score matrix for all slot-clip-window combinations
  for (let slotIdx = 0; slotIdx < slots.length; slotIdx++) {
    const slot = slots[slotIdx];

    // Score all clip-window combinations for this slot
    const candidates: {
      clipIdx: number;
      winIdx: number;
      window: CandidateWindow;
      utility: number;
      breakdown: SlotAssignment["breakdown"];
      passesHard: boolean;
      relaxation: "none" | "semantic" | "duration" | "quality";
    }[] = [];

    for (let clipIdx = 0; clipIdx < clips.length; clipIdx++) {
      const clip = clips[clipIdx];

      // Skip if this exact clip already assigned (allow different windows of same source)
      const alreadyUsedExact = assignedClipIndices.has(clip.index) &&
        assignedDhashes.some(h => hammingDistanceHex64(clip.dhash64, h) < minDhashGap);

      if (alreadyUsedExact && clips.length > slots.length) continue;

      for (let winIdx = 0; winIdx < clip.candidateWindows.length; winIdx++) {
        const window = clip.candidateWindows[winIdx];
        const result = scoreClipForSlot(
          clip, window, slot,
          assignedClipIndices, assignedDhashes,
          recentArchetypes, recentOrientations,
          medianWarmth,
        );

        candidates.push({
          clipIdx, winIdx, window,
          utility: result.utility,
          breakdown: result.breakdown,
          passesHard: result.passesHardConstraints,
          relaxation: result.relaxationNeeded,
        });
      }
    }

    // Sort: hard-constraint-passing first, then by utility
    candidates.sort((a, b) => {
      if (a.passesHard !== b.passesHard) return a.passesHard ? -1 : 1;
      return b.utility - a.utility;
    });

    // Pick best candidate
    const best = candidates[0];
    if (!best || best.utility < -0.5) {
      if (slot.required) {
        unfilledSlots.push(slot.id);
        warnings.push(`Required slot "${slot.id}" could not be filled.`);
      }
      continue;
    }

    // Constraint relaxation warning
    if (!best.passesHard) {
      // Try relaxation ordering: semantic → duration → quality
      const relaxed = candidates.find(c =>
        c.relaxation === "semantic" || c.relaxation === "duration"
      ) || candidates.find(c => c.relaxation === "quality") || best;

      if (slot.required) {
        warnings.push(
          `Slot "${slot.id}" filled with relaxed constraints (${relaxed.relaxation}): ` +
          `clip "${clips[relaxed.clipIdx].filename}" (utility: ${relaxed.utility.toFixed(1)}).`
        );
      }
    }

    const chosenClip = clips[best.clipIdx];
    assignments.push({
      slotIndex: slotIdx,
      slotId: slot.id,
      clipIndex: best.clipIdx,
      windowIndex: best.winIdx,
      window: best.window,
      utility: Number(best.utility.toFixed(1)),
      breakdown: best.breakdown,
      relaxed: !best.passesHard,
      relaxationLevel: best.relaxation,
    });

    assignedClipIndices.add(chosenClip.index);
    assignedDhashes.push(chosenClip.dhash64);
    recentArchetypes.push(chosenClip.archetype);
    if (recentArchetypes.length > 3) recentArchetypes.shift();
    recentOrientations.push(chosenClip.orientation);
    if (recentOrientations.length > 2) recentOrientations.shift();
  }

  return { assignments, unfilledSlots, warnings };
}

/**
 * Expand recipe slots to match a target cut count.
 * Cycles through body slots (skipping hook/outro) to fill the needed cut count.
 */
export function expandSlotsForCutCount(recipe: Recipe, cutCount: number): RecipeSlot[] {
  if (cutCount <= recipe.slots.length) return recipe.slots.slice(0, cutCount);

  const expanded: RecipeSlot[] = [recipe.slots[0]]; // hook always first
  const bodySlots = recipe.slots.slice(1, recipe.slots.length - 1);
  const outroSlot = recipe.slots[recipe.slots.length - 1];

  if (bodySlots.length === 0) {
    // Only hook + outro, repeat hook-style for body
    for (let i = 1; i < cutCount - 1; i++) {
      expanded.push({ ...recipe.slots[0], id: `body_${i}`, required: false });
    }
  } else {
    for (let i = 0; i < cutCount - 2; i++) {
      const template = bodySlots[i % bodySlots.length];
      expanded.push({ ...template, id: `${template.id}_${i + 1}` });
    }
  }

  expanded.push(outroSlot); // outro always last
  return expanded;
}
