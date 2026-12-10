import path from "node:path";
import { hammingDistanceHex64, type ScoredMediaAsset } from "./media-scorer";
import type { Recipe, RecipeSlot } from "./recipe-schema";
import { buildFlowSlots, optimizeShotFlow } from "./shot-flow";
import type { CreatorReelScript } from "./types";
import { string } from "zod";

export interface PlannedSlotAssignment {
  slotId: string;
  assetIndex: number;
  filePath: string;
  filename: string;
  isImage: boolean;
  isHdr: boolean;
  srcFps: number;
  inSec: number;
  durationSec: number;
  frames: number;
  startSec: number;
  endSec: number;
  cropFocusX: number;
  cropFocusY: number;
  needsKenBurns: boolean;
  isDropBeat: boolean;
}

export interface PlannedReelBlueprint {
  recipeId: string;
  recipeVersion: string;
  brandName: string;
  totalDurationSec: number;
  totalFrames: number;
  bpm: number;
  spikeSynced: boolean;
  slots: PlannedSlotAssignment[];
  script: CreatorReelScript;
  warnings: string[];
}

const FPS = 30;

function snapToFrameSec(sec: number): number {
  const frames = Math.max(1, Math.round(sec * FPS));
  return Number((frames / FPS).toFixed(4));
}

function selectAssetForSlot(params: {
  slot: RecipeSlot;
  candidates: ScoredMediaAsset[];
  recentAssetIndices: number[];
  minGap: number;
  duplicateMap: Map<number, number>;
}): { asset: ScoredMediaAsset; reused: boolean } {
  const { slot, candidates, recentAssetIndices, minGap, duplicateMap } = params;

  const recentSet = new Set(recentAssetIndices.slice(-minGap));
  const recentRoots = new Set(
    Array.from(recentSet).map((idx) => duplicateMap.get(idx) ?? idx)
  );

  const kindFiltered = candidates.filter((c) => {
    if (slot.kind === "video") return !c.isImage;
    if (slot.kind === "photo") return c.isImage;
    return true;
  });
  const pool = kindFiltered.length > 0 ? kindFiltered : candidates;

  const freshPool = pool.filter((c) => {
    const root = duplicateMap.get(c.index) ?? c.index;
    return !recentSet.has(c.index) && !recentRoots.has(root);
  });
  const freshAnyKindPool = candidates.filter((c) => {
    const root = duplicateMap.get(c.index) ?? c.index;
    return !recentSet.has(c.index) && !recentRoots.has(root);
  });
  const nonRecentPool = candidates.filter((c) => !recentSet.has(c.index));
  const activePool =
    freshPool.length > 0
      ? freshPool
      : freshAnyKindPool.length > 0
        ? freshAnyKindPool
        : nonRecentPool;

  if (activePool.length === 0) {
    // All unique assets appeared within minGap; pick least-recently-used directly
    const lru = [...candidates].sort(
      (a, b) =>
        recentAssetIndices.lastIndexOf(a.index) -
        recentAssetIndices.lastIndexOf(b.index)
    )[0];
    return {
      asset: lru,
      reused: recentSet.has(lru.index),
    };
  }

  const sorted = [...activePool].sort((a, b) => {
    switch (slot.selection_rule) {
      case "highest_score_motion":
        return b.motion * 60 + b.qualityScore - (a.motion * 60 + a.qualityScore);
      case "high_sharpness":
        return b.sharpness * 70 + b.qualityScore - (a.sharpness * 70 + a.qualityScore);
      case "bright_establishing":
        return b.exposure * 50 + b.qualityScore - (a.exposure * 50 + a.qualityScore);
      case "payoff_climax":
        return b.qualityScore + (b.isImage ? 0 : 12) - (a.qualityScore + (a.isImage ? 0 : 12));
      default:
        return b.qualityScore - a.qualityScore;
    }
  });

  const chosen = sorted[0];
  return {
    asset: chosen,
    reused: recentSet.has(chosen.index),
  };
}

/**
 * Generates snapped beat-aligned cut durations clamped between min_cut_sec and
 * min(max_cut_sec, max_clip_hold_sec) so no clip can ever hang for 9s accidentally.
 */
export function buildRecipeCutDurations(params: {
  recipe: Recipe;
  targetDurationSec: number;
  bpm: number;
  spikesSec?: number[];
  beatGridSec?: number[];
}): { durationsSec: number[]; spikeSynced: boolean } {
  const { recipe, targetDurationSec, bpm, spikesSec, beatGridSec } = params;
  const maxHold = recipe.allow_long_hold
    ? recipe.cut_pattern.max_cut_sec
    : Math.min(recipe.cut_pattern.max_cut_sec, recipe.max_clip_hold_sec);
  const minCut = recipe.cut_pattern.min_cut_sec;

  if (recipe.cut_pattern.mode === "fixed" && recipe.cut_pattern.fixed_interval_sec) {
    const step = Math.min(maxHold, Math.max(minCut, recipe.cut_pattern.fixed_interval_sec));
    const count = Math.max(2, Math.round(targetDurationSec / step));
    const durations = Array.from({ length: count }, () => snapToFrameSec(step));
    return { durationsSec: durations, spikeSynced: false };
  }

  const candidates = Array.from(
    new Set([...(spikesSec ?? []), ...(beatGridSec ?? [])])
  )
    .filter((t) => t > 0.25 && t < targetDurationSec - 0.25)
    .sort((a, b) => a - b);

  const boundaries: number[] = [0];
  const dropTime = targetDurationSec * recipe.cut_pattern.drop_timestamp_ratio;

  if (candidates.length >= 2) {
    for (const hit of candidates) {
      const prev = boundaries[boundaries.length - 1];
      const delta = hit - prev;
      const localMin =
        recipe.cut_pattern.mode === "accelerating" && hit >= dropTime
          ? Math.max(0.35, minCut * 0.85)
          : minCut;

      if (delta >= localMin) {
        // Subdivide if the beat gap exceeds maxHold
        if (delta > maxHold) {
          const steps = Math.ceil(delta / maxHold);
          const piece = delta / steps;
          for (let s = 1; s < steps; s++) {
            boundaries.push(snapToFrameSec(prev + piece * s));
          }
        }
        boundaries.push(snapToFrameSec(hit));
      }
    }
  } else {
    const beatSec = 60 / Math.max(80, Math.min(165, bpm || 120));
    const step = Math.min(maxHold, Math.max(minCut, beatSec * 2));
    let cur = step;
    while (cur < targetDurationSec - 0.3) {
      boundaries.push(snapToFrameSec(cur));
      cur += step;
    }
  }

  // Ensure the final segment never exceeds maxHold
  const last = boundaries[boundaries.length - 1];
  const tail = targetDurationSec - last;
  if (tail > maxHold) {
    const steps = Math.ceil(tail / maxHold);
    const piece = tail / steps;
    for (let s = 1; s < steps; s++) {
      boundaries.push(snapToFrameSec(last + piece * s));
    }
  }
  if (targetDurationSec - boundaries[boundaries.length - 1] >= 0.35) {
    boundaries.push(snapToFrameSec(targetDurationSec));
  } else {
    boundaries[boundaries.length - 1] = snapToFrameSec(targetDurationSec);
  }

  const durationsSec: number[] = [];
  for (let i = 1; i < boundaries.length; i++) {
    const d = snapToFrameSec(boundaries[i] - boundaries[i - 1]);
    if (d >= 0.25) durationsSec.push(d);
  }

  return {
    durationsSec,
    spikeSynced: candidates.length >= 2,
  };
}

function cleanFilenamePhrase(filename: string): string {
  const base = path.basename(filename, path.extname(filename));
  const cleaned = base
    .replace(/[-_]+/g, " ")
    .replace(/\b(vid|img|pxl|dsc|mov|clip)\b/gi, "")
    .replace(/\d{6,}/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length >= 3 ? cleaned : "";
}

export function chooseRecipeForMedia(params: {
  assets: ScoredMediaAsset[];
  recipes: Recipe[];
  requestedRecipeId?: string;
  bpm?: number;
  spikeCount?: number;
  speechWordCount?: number;
  userHook?: string;
  userCaptions?: string[];
  seed?: number;
}): Recipe {
  const {
    assets,
    recipes,
    requestedRecipeId,
    bpm = 120,
    spikeCount = 0,
    speechWordCount = 0,
    userHook = "",
    userCaptions = [],
    seed,
  } = params;

  if (requestedRecipeId && requestedRecipeId !== "auto") {
    const exact = recipes.find((r) => r.id === requestedRecipeId);
    if (exact) return exact;
  }

  const total = Math.max(1, assets.length);
  const photoRatio = assets.filter((a) => a.isImage).length / total;
  const avgMotion =
    assets.reduce((sum, a) => sum + a.motion, 0) / total;
  const maxFps = Math.max(...assets.map((a) => a.fps), 30);
  const combinedText = `${userHook} ${userCaptions.join(" ")}`.toLowerCase();

  const scored = recipes.map((recipe) => {
    let score = recipe.lifespan === "evergreen" ? 12 : 8;

    // 1. Photo-heavy uploads
    if (photoRatio >= 0.7) {
      if (recipe.id.includes("photo") || recipe.slots.some((s) => s.kind === "photo")) {
        score += 65;
      } else if (recipe.slots.every((s) => s.kind === "video")) {
        score -= 30;
      }
    }

    // 2. Spoken narration / lyrics detected
    if (speechWordCount >= 6) {
      if (recipe.id.includes("voiceover")) {
        score += 65;
      } else if (recipe.caption_style.preset === "karaoke-pop") {
        score += 15;
      }
    } else if (recipe.id.includes("aesthetic") && combinedText.trim().length < 8) {
      score += 18;
    }

    // 3. Intent cues from hook & captions
    if (/\b(pov|day in|morning routine|night routine)\b/i.test(combinedText)) {
      if (recipe.id.includes("pov")) score += 55;
    }
    if (/\b(before|after|reveal|transformation)\b/i.test(combinedText)) {
      if (recipe.id.includes("before-after")) score += 55;
    }
    if (/\b(\d+|top|best|spots|picks|reasons|ways)\b/i.test(combinedText)) {
      if (recipe.id.includes("listicle")) score += 50;
    }
    if (/\b(wait|payoff|watch till|worth it)\b/i.test(combinedText)) {
      if (recipe.id.includes("wait-for-it")) score += 50;
    }

    // 4. Audio tempo, beat spikes & clip motion energy
    const highEnergy = bpm >= 116 || spikeCount >= 4;
    if (highEnergy && avgMotion >= 0.5) {
      if (
        recipe.id.includes("beat-drop") ||
        recipe.id.includes("match-cut") ||
        recipe.id.includes("wait-for-it")
      ) {
        score += 28;
      }
    }

    // 5. High-FPS or calmer tempo favors cinematic slow-mo / speed-ramp
    if (maxFps >= 50 || bpm < 105) {
      if (recipe.id.includes("slowmo") || recipe.id.includes("aesthetic")) {
        score += 32;
      }
    }

    // 6. Clip count fit
    if (assets.length >= recipe.slots.length) {
      score += 6;
    }

    return { recipe, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const topScore = scored[0]?.score ?? 0;
  const nearTop = scored.filter((s) => s.score >= topScore - 5);

  if (seed !== undefined && nearTop.length > 1) {
    return nearTop[Math.abs(seed) % nearTop.length].recipe;
  }

  return scored[0].recipe;
}

export function planReelFromRecipe(params: {
  recipe: Recipe;
  assets: ScoredMediaAsset[];
  brandName: string;
  userHook?: string;
  userCaptions?: string[];
  userCta?: string;
  bpm?: number;
  spikesSec?: number[];
  beatGridSec?: number[];
}): PlannedReelBlueprint {
  const {
    recipe,
    assets,
    brandName,
    userHook,
    userCaptions,
    userCta,
    bpm = 120,
    spikesSec,
    beatGridSec,
  } = params;

  if (assets.length === 0) {
    throw new Error("Cannot plan reel with 0 media assets.");
  }

  const warnings: string[] = [];

  // Map near-duplicates via 64-bit dHash (hamming distance <= 6)
  const duplicateMap = new Map<number, number>();
  for (let i = 0; i < assets.length; i++) {
    let root = i;
    for (let j = 0; j < i; j++) {
      if (hammingDistanceHex64(assets[i].dhash64, assets[j].dhash64) <= 6) {
        root = duplicateMap.get(j) ?? j;
        warnings.push(
          `Near-duplicate media detected: "${assets[i].filename}" matches "${assets[j].filename}".`
        );
        break;
      }
    }
    duplicateMap.set(i, root);
  }

  const { durationsSec, spikeSynced } = buildRecipeCutDurations({
    recipe,
    targetDurationSec: recipe.duration.target_sec,
    bpm,
    spikesSec,
    beatGridSec,
  });

  const recentIndices: number[] = [];
  const usedWindowCursor = new Map<number, number>();
  const slots: PlannedSlotAssignment[] = [];
  const dropTime = recipe.duration.target_sec * recipe.cut_pattern.drop_timestamp_ratio;
  let accumSec = 0;

  for (let i = 0; i < durationsSec.length; i++) {
    const dur = durationsSec[i];
    const frames = Math.max(8, Math.round(dur * FPS));
    const exactDur = Number((frames / FPS).toFixed(4));
    const slotTemplate =
      i === 0
        ? recipe.slots[0]
        : recipe.slots[1 + ((i - 1) % Math.max(1, recipe.slots.length - 1))];

    const { asset, reused } = selectAssetForSlot({
      slot: slotTemplate,
      candidates: assets,
      recentAssetIndices: recentIndices,
      minGap: recipe.min_unique_clip_gap,
      duplicateMap,
    });

    if (reused && assets.length > 1) {
      warnings.push(
        `Clip "${asset.filename}" reused within min_unique_clip_gap=${recipe.min_unique_clip_gap} due to limited unique clips.`
      );
    }

    recentIndices.push(asset.index);

    // Slice non-overlapping temporal window if a video must be used more than once
    let inSec = i === 0 ? asset.bestStartSec : usedWindowCursor.get(asset.index) ?? 0;
    if (!asset.isImage) {
      if (inSec + exactDur > asset.durationSec) {
        // ponytail: stagger in-point on wrap so reused clips show different footage
        const usableRange = Math.max(0, asset.durationSec - exactDur);
        const reuseCount = recentIndices.filter((idx) => idx === asset.index).length;
        inSec = usableRange > 0.1
          ? Number(((reuseCount * usableRange * 0.618) % usableRange).toFixed(2))
          : 0;
      }
      usedWindowCursor.set(
        asset.index,
        Number(Math.min(asset.durationSec, inSec + exactDur + 0.5).toFixed(2))
      );
    } else {
      inSec = 0;
    }

    const startSec = Number(accumSec.toFixed(4));
    const endSec = Number((accumSec + exactDur).toFixed(4));
    accumSec = endSec;

    const isDropBeat = startSec <= dropTime && endSec >= dropTime;

    slots.push({
      slotId: `${slotTemplate.id}_${i + 1}`,
      assetIndex: asset.index,
      filePath: asset.filePath,
      filename: asset.filename,
      isImage: asset.isImage,
      isHdr: asset.isHdr,
      srcFps: asset.fps,
      inSec,
      durationSec: exactDur,
      frames,
      startSec,
      endSec,
      cropFocusX: asset.cropFocusX,
      cropFocusY: asset.cropFocusY,
      needsKenBurns: asset.isImage || asset.durationSec < exactDur,
      isDropBeat,
    });
  }

  // Post-assignment: optimize slot ordering for visual flow (keep hook + CTA locked)
  if (slots.length >= 4) {
    const flowSlots = buildFlowSlots(
      slots.map((s) => {
        const asset = assets.find((a) => a.index === s.assetIndex)!;
        return asset;
      })
    );
    const reorder = optimizeShotFlow(flowSlots);
    if (reorder.some((v, i) => v !== i)) {
      const reorderedSlots = reorder.map((i) => slots[i]);
      // Recalculate start/end times after reordering
      let runningTime = 0;
      for (const slot of reorderedSlots) {
        slot.startSec = Number(runningTime.toFixed(4));
        slot.endSec = Number((runningTime + slot.durationSec).toFixed(4));
        runningTime = slot.endSec;
      }
      slots.length = 0;
      slots.push(...reorderedSlots);
    }
  }

  // Content-grounded hook & captions — skip when filenames yield nothing useful
  const topLabel = cleanFilenamePhrase(slots[0].filename);
  const hook =
    userHook?.trim() ||
    (topLabel
      ? recipe.text_templates.hook_pattern
          .replace("{action_hook}", `${brandName}: ${topLabel}`)
          .replace("{brand_handle}", brandName)
      : brandName || "");

  const sceneCaptions =
    userCaptions && userCaptions.length > 0
      ? userCaptions
      : slots
        .slice(1, Math.min(4, slots.length))
        .map((s) => cleanFilenamePhrase(s.filename))
        .filter(Boolean);

  const cta =
    userCta?.trim() ||
    recipe.text_templates.cta_pattern.replace("{brand_handle}", brandName);

  const script: CreatorReelScript = {
    hook,
    scenes: sceneCaptions.map((text, idx) => ({
      order: idx + 1,
      durationSec: Math.max(1.5, Number((accumSec / Math.max(1, sceneCaptions.length)).toFixed(1))),
      visualCue: slots[Math.min(idx + 1, slots.length - 1)]?.filename || "clip",
      onScreenText: text,
    })),
    onScreenText: [hook, ...sceneCaptions],
    cta,
  };

  return {
    recipeId: recipe.id,
    recipeVersion: recipe.version,
    brandName,
    totalDurationSec: Number(accumSec.toFixed(4)),
    totalFrames: Math.round(accumSec * FPS),
    bpm,
    spikeSynced,
    slots,
    script,
    warnings,
  };
}
