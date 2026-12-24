import path from "node:path";
import type { ClipTag } from "./ai-director";
import { hammingDistanceHex64, type ScoredMediaAsset } from "./media-scorer";
import { bestWindow, signatureSimilarity, type MomentWindow } from "./moment-analyzer";
import type { Recipe, RecipeSlot, TimelineEntry } from "./recipe-schema";
import type { CreatorReelScript } from "./types";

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
  look?: TimelineEntry["look"];
  fx?: TimelineEntry["fx"];
  /** Gentle per-shot correction so neighbouring shots share exposure and white balance */
  match?: { gamma: number; du: number; dv: number };
  /** Handheld jitter worth smoothing out */
  stabilize?: boolean;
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
/** Source seconds reserved per output second: covers the 1.15x B-roll speed-up and intro ramps up to 1.5x. */
export const SRC_RESERVE = 1.5;

function snapToFrameSec(sec: number): number {
  const frames = Math.max(1, Math.round(sec * FPS));
  return Number((frames / FPS).toFixed(4));
}

export interface PlanSegment {
  slot: RecipeSlot;
  startSec: number;
  endSec: number;
  cue?: TimelineEntry;
}

function nearestBeat(beats: number[], t: number, lo: number, hi: number): number | null {
  let best: number | null = null;
  for (const b of beats) {
    if (b < lo || b > hi) continue;
    if (best === null || Math.abs(b - t) < Math.abs(best - t)) best = b;
  }
  return best;
}

function cueSlot(recipe: Recipe, cue: TimelineEntry): RecipeSlot {
  const named = cue.slot ? recipe.slots.find((s) => s.id === cue.slot) : undefined;
  if (named) return named;
  return {
    id: "seg",
    kind: "video_or_photo",
    min_duration_sec: 0.25,
    max_duration_sec: 25,
    selection_rule:
      cue.shot === "wide" ? "bright_establishing" : cue.shot === "close" ? "subject_closeup" : "any_unique",
    required: true,
  };
}

/**
 * Cut plan. Timeline recipes replay the reference reel's own cut points, nudged onto the nearest
 * beat. Other recipes walk their slots in order (hook, body slots repeated, tag last), giving each
 * slot a length inside its own min/max range that ends on a beat whenever one is in range.
 */
export function buildPlanSegments(params: {
  recipe: Recipe;
  targetDurationSec: number;
  bpm: number;
  spikesSec?: number[];
  beatGridSec?: number[];
}): { segments: PlanSegment[]; spikeSynced: boolean } {
  const { recipe, targetDurationSec: target, bpm } = params;
  const heard = Array.from(new Set([...(params.spikesSec ?? []), ...(params.beatGridSec ?? [])])).sort(
    (a, b) => a - b
  );
  const spikeSynced = heard.length >= 2;
  const beatSec = 60 / Math.max(80, Math.min(165, bpm || 120));
  const beats = spikeSynced
    ? heard
    : Array.from({ length: Math.ceil(target / beatSec) + 1 }, (_, k) => k * beatSec);
  const segments: PlanSegment[] = [];

  if (recipe.timeline && recipe.timeline.length >= 2) {
    const tol = recipe.cut_pattern.snap_tolerance_ms / 1000;
    const cues = recipe.timeline.filter((c) => c.t < target - 0.25);
    const starts = [0];
    for (const cue of cues.slice(1)) {
      const snapped = nearestBeat(beats, cue.t, cue.t - tol, cue.t + tol) ?? cue.t;
      starts.push(snapToFrameSec(Math.max(starts[starts.length - 1] + 0.2, snapped)));
    }
    for (let i = 0; i < cues.length; i++) {
      const endSec = i + 1 < starts.length ? starts[i + 1] : snapToFrameSec(target);
      segments.push({ slot: cueSlot(recipe, cues[i]), startSec: starts[i], endSec, cue: cues[i] });
    }
    const last = segments[segments.length - 1];
    if (segments.length > 1 && last.endSec - last.startSec < 0.25) {
      segments.pop();
      segments[segments.length - 1].endSec = last.endSec;
    }
    return { segments, spikeSynced };
  }

  const maxHold = recipe.allow_long_hold
    ? recipe.cut_pattern.max_cut_sec
    : Math.min(recipe.cut_pattern.max_cut_sec, recipe.max_clip_hold_sec);
  const range = (s: RecipeSlot): [number, number] => {
    const lo = Math.min(maxHold, Math.max(recipe.cut_pattern.min_cut_sec, s.min_duration_sec));
    return [lo, Math.max(lo, Math.min(maxHold, s.max_duration_sec))];
  };
  let cursor = 0;
  const place = (slot: RecipeSlot, lo: number, hi: number) => {
    const want = (lo + hi) / 2;
    const end = snapToFrameSec(nearestBeat(beats, cursor + want, cursor + lo, cursor + hi) ?? cursor + want);
    segments.push({ slot, startSec: cursor, endSec: end });
    cursor = end;
  };

  const [first, ...rest] = recipe.slots;
  const tag = rest.length > 0 ? rest[rest.length - 1] : first;
  const middle = rest.slice(0, -1);
  const [tagLo, tagHi] = range(tag);
  place(first, ...range(first));
  for (let k = 0; middle.length > 0 && target - cursor > tagHi; k++) {
    const slot = middle[k % middle.length];
    const [lo, hi] = range(slot);
    const room = target - cursor - tagLo;
    if (room < 0.25) break;
    place(slot, Math.min(lo, room), Math.min(hi, room));
  }
  if (target - cursor >= 0.25) {
    segments.push({ slot: tag, startSec: cursor, endSec: snapToFrameSec(target) });
  } else {
    segments[segments.length - 1].endSec = snapToFrameSec(target);
  }
  return { segments, spikeSynced };
}

export function buildRecipeCutDurations(params: Parameters<typeof buildPlanSegments>[0]): {
  durationsSec: number[];
  spikeSynced: boolean;
} {
  const { segments, spikeSynced } = buildPlanSegments(params);
  return {
    durationsSec: segments.map((s) => snapToFrameSec(s.endSec - s.startSec)),
    spikeSynced,
  };
}

function ruleScore(rule: RecipeSlot["selection_rule"], a: ScoredMediaAsset): number {
  switch (rule) {
    case "highest_score_motion":
      return a.motion * 60 + a.qualityScore;
    case "high_sharpness":
      return a.sharpness * 70 + a.qualityScore;
    case "bright_establishing":
      return a.exposure * 50 + a.qualityScore;
    case "payoff_climax":
      return a.qualityScore + (a.isImage ? 0 : 12);
    default:
      return a.qualityScore;
  }
}

const ORDINARY = { quality: 0.7, moment: 0.4 };

/** Semantic fit from the AI tagger: right shot size and subject for this beat of the edit. */
function tagScore(seg: PlanSegment, tag: ClipTag | undefined): number {
  const closer = seg.slot.selection_rule === "payoff_climax";
  const moment = (tag?.moment ?? ORDINARY.moment) * (closer ? 120 : 35);
  // Taggers may only see part of a folder: an untagged clip counts as an ordinary one, not a bad one
  if (!tag) return ORDINARY.quality * 40 + moment;
  let s = tag.quality * 40 + moment - (tag.usable ? 0 : 150);
  // Steady and sharp is not enough: a back filling the frame has to lose to any ordinary shot
  s -= Math.max(0, 0.5 - tag.quality) * 200;
  const cue = seg.cue;
  if (cue && cue.shot !== "any") s += tag.shot === cue.shot ? 30 : -10;
  if (cue && cue.subject !== "any" && tag.subject === cue.subject) s += 35;
  const rule = seg.slot.selection_rule;
  if (closer && ["group", "crowd", "stage"].includes(tag.subject)) s += 30;
  // The right shot size only helps when the shot itself is worth showing
  if (tag.quality >= 0.5) {
    if (rule === "bright_establishing" && tag.shot === "wide") s += 20;
    if (rule === "subject_closeup" && tag.shot === "close") s += 20;
  }
  return s;
}

/** A folder of video clips with nothing else to go on is B-roll: cut it clean unless told otherwise. */
export function isBrollFolder(assets: ScoredMediaAsset[]): boolean {
  const videos = assets.filter((a) => !a.isImage).length;
  return videos >= 6 && videos / assets.length >= 0.6;
}

/** Shooting order. Falls back to input order when any clip has no capture time. */
function byCaptureTime(assets: ScoredMediaAsset[]): ScoredMediaAsset[] {
  const timed = assets.every((a) => a.capturedAtMs !== undefined);
  return [...assets].sort((x, y) => (timed ? x.capturedAtMs! - y.capturedAtMs! : 0) || x.index - y.index);
}

interface StoryPick {
  asset: ScoredMediaAsset;
  window: MomentWindow | null;
}

/** A break in shooting this long means the event moved on to something else. */
const CHAPTER_GAP_MS = 5 * 60_000;

/** What a closing shot gains for coming from the end of the event */
const CLOSING_BONUS = 25;
/** Tagged human interest from which a shot may close the reel out of filming order */
const STANDOUT_MOMENT = 0.75;

// ponytail: tuned on phone footage, where in-camera stabilizing already lands under 0.03; lower it for action cameras
const SHAKE_TO_STEADY = 0.03;

/** Source footage a clean cut needs: real-time speed plus a few spare frames. */
const cleanNeed = (seg: PlanSegment) => seg.endSec - seg.startSec + 0.1;

/**
 * Clean B-roll cut: the strongest shot opens, then every other shot plays in the order it was filmed.
 * Each clip appears once. Among all such orders, picks the one with the best footage and the least
 * look-alike neighbours. When the AI tagger found a standout human moment (smiles, a handover), the
 * reel may end on it out of order, the way an editor saves the best for last.
 * Returns null when there is not enough footage for the given segments.
 */
function pickStory(
  segments: PlanSegment[],
  ordered: ScoredMediaAsset[],
  tags?: Map<number, ClipTag>
): StoryPick[] | null {
  const value = (seg: PlanSegment, a: ScoredMediaAsset): { score: number; window: MomentWindow | null } | null => {
    const need = cleanNeed(seg);
    if (seg.slot.kind === "photo" ? !a.isImage : seg.slot.kind === "video" && a.isImage) return null;
    if (!a.isImage && a.durationSec < need) return null;
    const tag = tags?.get(a.index);
    const window = bestWindow(a.moments, need, a.durationSec, [], tag?.bestSec);
    if (!a.isImage && a.moments?.length && !window) return null;
    const footage = window ? window.score * 160 + window.activity * 25 : a.qualityScore;
    return { score: footage + tagScore(seg, tag), window };
  };
  // Shots filmed seconds apart show the same thing twice, even from another angle
  const sameMoment = (a: ScoredMediaAsset, b: ScoredMediaAsset) => {
    if (a.capturedAtMs === undefined || b.capturedAtMs === undefined) return 0;
    const [x, y] = a.capturedAtMs <= b.capturedAtMs ? [a, b] : [b, a];
    return y.capturedAtMs! - (x.capturedAtMs! + x.durationSec * 1000) < 45_000 ? 70 : 0;
  };
  const worthShowing = (a: ScoredMediaAsset) => (tags?.get(a.index)?.quality ?? 1) >= 0.5;
  // Compare what is actually shown: the look of the stretch each shot is cut from
  const lookOf = ({ asset, window }: StoryPick) => {
    const mid = window ? window.startSec + 1 : 0;
    const near = asset.looks?.reduce((x, y) => (Math.abs(y.t - mid) < Math.abs(x.t - mid) ? y : x), asset.looks[0]);
    return near?.signature ?? asset.signature;
  };
  const pairCost = (from: StoryPick, to: StoryPick) => {
    const [a, b] = [from.asset, to.asset];
    const alike = signatureSimilarity(lookOf(from), lookOf(to));
    const gapMs = (b.capturedAtMs ?? 0) - ((a.capturedAtMs ?? 0) + a.durationSec * 1000);
    // Order is chronological, so a jump this long lands in a new part of the day: cover the whole event,
    // unless it is the same framing again (one talk filmed three times is one beat of the story)
    // or a weak shot that would only be there to tick off that part of the day
    const newChapter = gapMs > CHAPTER_GAP_MS && worthShowing(a) && worthShowing(b);
    // Fades out as the framings get alike, so a hair's difference in one clip never reshuffles the reel
    const freshness = Math.min(1, Math.max(0, (0.75 - alike) / 0.25));
    return Math.max(0, alike - 0.45) * 250 + sameMoment(a, b) - (newChapter ? 40 * freshness : 0);
  };

  type Scored = StoryPick & { score: number };
  const rank = (seg: PlanSegment, bonus: (a: ScoredMediaAsset, w: MomentWindow | null) => number): Scored[] =>
    ordered
      .flatMap((asset) => {
        const v = value(seg, asset);
        return v ? [{ asset, window: v.window, score: v.score + bonus(asset, v.window) }] : [];
      })
      .sort((a, b) => b.score - a.score);
  const momentOf = (a: ScoredMediaAsset) => tags?.get(a.index)?.moment ?? ORDINARY.moment;

  const openers = rank(segments[0], (a, w) => (w?.activity ?? 0) * 25 + momentOf(a) * 45).slice(0, tags ? 4 : 1);
  if (openers.length === 0) return null;
  if (segments.length === 1) return [openers[0]];
  const finales =
    segments.length < 3
      ? []
      : rank(segments[segments.length - 1], () => CLOSING_BONUS)
          .filter((c) => momentOf(c.asset) >= STANDOUT_MOMENT)
          .slice(0, 3);

  /** Best chronological run of clips for the cuts between the opener and the finale (or the end) */
  const fill = (opener: Scored, finale: Scored | null): { picks: StoryPick[]; total: number } | null => {
    const body = segments.slice(1, finale ? -1 : undefined);
    const anchors = finale ? [opener.asset, finale.asset] : [opener.asset];
    const pool = ordered.filter((a) => !anchors.includes(a));
    if (pool.length < body.length) return null;
    // best[i][j]: best total for body cuts 0..i with clip j on cut i
    const vals = body.map((seg, i) =>
      pool.map((a, j) => {
        const v = value(seg, a);
        if (!v) return null;
        const last = i === body.length - 1;
        // End late in the day, so the reel closes where the event did
        const closing = last && !finale ? (j / Math.max(1, pool.length - 1)) * CLOSING_BONUS : 0;
        const intoFinale = last && finale ? pairCost({ asset: a, window: v.window }, finale) : 0;
        return { asset: a, window: v.window, score: v.score + closing - intoFinale - anchors.reduce((acc, x) => acc + sameMoment(x, a), 0) };
      })
    );
    const best = body.map(() => new Array<number>(pool.length).fill(-Infinity));
    const from = body.map(() => new Array<number>(pool.length).fill(-1));
    for (let i = 0; i < body.length; i++) {
      for (let j = i; j < pool.length; j++) {
        const v = vals[i][j];
        if (!v) continue;
        if (i === 0) {
          best[0][j] = v.score - pairCost(opener, v);
          continue;
        }
        for (let k = i - 1; k < j; k++) {
          const prev = vals[i - 1][k];
          if (!prev || best[i - 1][k] === -Infinity) continue;
          const total = best[i - 1][k] + v.score - pairCost(prev, v);
          if (total > best[i][j]) {
            best[i][j] = total;
            from[i][j] = k;
          }
        }
      }
    }
    const last = best[body.length - 1];
    let j = last.indexOf(Math.max(...last));
    if (last[j] === -Infinity) return null;
    const total = opener.score + last[j] + (finale ? finale.score - sameMoment(opener.asset, finale.asset) : 0);
    const picks: StoryPick[] = finale ? [finale] : [];
    for (let i = body.length - 1; i >= 0; i--) {
      picks.unshift(vals[i][j]!);
      j = from[i][j];
    }
    return { picks: [opener, ...picks], total };
  };

  let story: { picks: StoryPick[]; total: number } | null = null;
  for (const opener of openers) {
    for (const finale of [null, ...finales]) {
      if (finale?.asset === opener.asset) continue;
      const cand = fill(opener, finale);
      if (cand && (!story || cand.total > story.total)) story = cand;
    }
  }
  return story?.picks ?? null;
}

/** Nudge each shot part of the way to the reel's typical exposure and tint; never a full correction. */
function matchShots(windows: Array<MomentWindow | null>): Array<PlannedSlotAssignment["match"]> {
  const seen = windows.filter((w): w is MomentWindow => w !== null);
  if (seen.length === 0) return windows.map(() => undefined);
  const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
  const luma = clamp(median(seen.map((w) => w.luma)), 0.42, 0.5);
  const u = median(seen.map((w) => w.u));
  const v = median(seen.map((w) => w.v));
  return windows.map((w) => {
    if (!w) return undefined;
    const full = Math.log(clamp(w.luma, 0.05, 0.95)) / Math.log(luma);
    return {
      gamma: Number(clamp(1 + (full - 1) * 0.6, 0.88, 1.3).toFixed(3)),
      du: Math.round(clamp((u - w.u) * 0.4, -4, 4)),
      dv: Math.round(clamp((v - w.v) * 0.4, -4, 4)),
    };
  });
}

/** Start inside the clip: prefer the tagged best moment, else the middle; never reuse footage already shown. */
function pickInPoint(
  a: ScoredMediaAsset,
  srcNeed: number,
  used: Array<[number, number]>,
  preferStart: number | null
): number {
  if (a.isImage) return 0;
  const room = a.durationSec - srcNeed;
  if (room <= 0.05) return 0;
  const lo = Math.min(0.5, room);
  const hi = Math.max(lo, room - 0.15);
  const clamp = (x: number) => Math.min(hi, Math.max(lo, x));
  const mid = lo + (hi - lo) * 0.4;
  const spread = Array.from({ length: 11 }, (_, k) => lo + ((hi - lo) * k) / 10).sort(
    (x, y) => Math.abs(x - mid) - Math.abs(y - mid)
  );
  const cands = preferStart === null ? spread : [clamp(preferStart), ...spread];
  const overlap = (s: number) =>
    used.reduce((acc, [u0, u1]) => acc + Math.max(0, Math.min(s + srcNeed, u1) - Math.max(s, u0)), 0);
  let best = cands[0];
  let bestOverlap = Infinity;
  for (const c of cands) {
    const ov = overlap(c);
    if (ov < bestOverlap - 1e-6) {
      best = c;
      bestOverlap = ov;
    }
    if (ov === 0) break;
  }
  return Number(best.toFixed(2));
}

function cleanFilenamePhrase(filename?: string): string {
  if (!filename || typeof filename !== "string") return "";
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

    // 6. A folder of plain B-roll wants a clean edit, not effects
    if (recipe.edit_style === "clean" && !recipe.timeline && isBrollFolder(assets)) {
      score += (combinedText.trim() ? 40 : 65) - (recipe.id === "clean-broll-v1" ? 0 : 10);
    }

    // 7. Clip count fit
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
  tags?: Map<number, ClipTag>;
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
    tags,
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

  const segmentsFor = (targetDurationSec: number) =>
    buildPlanSegments({ recipe, targetDurationSec, bpm, spikesSec, beatGridSec });
  let { segments, spikeSynced } = segmentsFor(recipe.duration.target_sec);

  const rootOf = (idx: number) => duplicateMap.get(idx) ?? idx;

  // Clips recorded less than a minute apart usually show the same moment: spread moments across the reel.
  const sceneOf = new Map<number, number>();
  const timed = assets
    .filter((a) => a.capturedAtMs !== undefined)
    .sort((x, y) => x.capturedAtMs! - y.capturedAtMs!);
  timed.forEach((a, k) => {
    const prev = timed[k - 1];
    const gap = prev ? a.capturedAtMs! - (prev.capturedAtMs! + prev.durationSec * 1000) : 0;
    sceneOf.set(a.index, (prev ? sceneOf.get(prev.index)! : 0) + (gap > 60_000 ? 1 : 0));
  });

  // Clean edits never loop footage: with few clips the reel gets shorter instead.
  let story: StoryPick[] | null = null;
  if (recipe.edit_style === "clean") {
    const distinct = byCaptureTime(assets).filter((a) => rootOf(a.index) === a.index);
    const steady = distinct.filter(
      (a) => tags?.get(a.index)?.usable !== false && (!a.moments || (bestWindow(a.moments, 1, a.durationSec)?.score ?? 0) >= 0.7)
    );
    const shortest = recipe.timeline ? recipe.duration.target_sec : recipe.duration.min_sec;
    for (const pool of [steady, distinct]) {
      for (let t = recipe.duration.target_sec; !story && t >= shortest; t -= 1) {
        const plan = segmentsFor(t);
        story = pickStory(plan.segments, pool, tags);
        if (story) ({ segments, spikeSynced } = plan);
      }
    }
    if (!story) {
      warnings.push("Not enough distinct footage for a clean edit; some clips repeat.");
      ({ segments, spikeSynced } = segmentsFor(shortest));
    }
  }
  const matches = story ? matchShots(story.map((p) => p.window)) : [];

  const sceneUse = new Map<number, number>();
  const spentSec = (idx: number) => (usedRanges.get(idx) ?? []).reduce((acc, [a0, a1]) => acc + (a1 - a0), 0);
  const usage = new Map<number, number>();
  const usedRanges = new Map<number, Array<[number, number]>>();
  const recentIndices: number[] = [];
  const slots: PlannedSlotAssignment[] = [];
  const dropTime = recipe.duration.target_sec * recipe.cut_pattern.drop_timestamp_ratio;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const startFrame = Math.round(seg.startSec * FPS);
    const frames = Math.max(6, Math.round(seg.endSec * FPS) - startFrame);
    const durationSec = Number((frames / FPS).toFixed(4));
    const srcNeed = story ? cleanNeed(seg) : durationSec * SRC_RESERVE;

    // ponytail: greedy per-cut pick; a global assignment solver if greedy starves late cuts
    const recentRoots = new Set(recentIndices.slice(-recipe.min_unique_clip_gap).map(rootOf));
    const kindOk = (a: ScoredMediaAsset) =>
      seg.slot.kind === "video" ? !a.isImage : seg.slot.kind === "photo" ? a.isImage : true;
    // The closing payoff may bring back the best shot (the reference reels end that way), never back-to-back
    const repeatOk = i === segments.length - 1 && seg.slot.selection_rule === "payoff_climax";
    const recent = repeatOk ? new Set(recentIndices.slice(-1).map(rootOf)) : recentRoots;
    let asset = assets[0];
    let bestScore = -Infinity;
    for (const a of story ? [story[i].asset] : assets) {
      const steady = bestWindow(a.moments, Math.min(srcNeed, a.durationSec), a.durationSec, usedRanges.get(a.index));
      const score =
        ruleScore(seg.slot.selection_rule, a) +
        tagScore(seg, tags?.get(a.index)) -
        // shaky or blurred footage reads as "high motion" to the quality score; charge for it here
        (steady ? Math.max(0, 0.9 - steady.score) * 200 : 0) -
        (repeatOk ? 0 : (usage.get(rootOf(a.index)) ?? 0) * 18) -
        (recent.has(rootOf(a.index)) ? 500 : 0) -
        (sceneOf.has(a.index) ? (sceneUse.get(sceneOf.get(a.index)!) ?? 0) * 8 : 0) -
        (i > 0 && sceneOf.has(a.index) && sceneOf.get(a.index) === sceneOf.get(slots[i - 1].assetIndex) ? 60 : 0) -
        (kindOk(a) ? 0 : 200) -
        (a.isImage ? 0 : Math.max(0, srcNeed - a.durationSec) * 30) -
        // footage already shown: a 90s clip has fresh moments left, a 1.5s clip does not
        (a.isImage ? 0 : Math.min(1, spentSec(a.index) / a.durationSec) * 120);
      if (score > bestScore) {
        bestScore = score;
        asset = a;
      }
    }

    if (recentRoots.has(rootOf(asset.index)) && assets.length > 1) {
      warnings.push(
        `Clip "${asset.filename}" reused within min_unique_clip_gap=${recipe.min_unique_clip_gap} due to limited unique clips.`
      );
    }
    usage.set(rootOf(asset.index), (usage.get(rootOf(asset.index)) ?? 0) + 1);
    const scene = sceneOf.get(asset.index);
    if (scene !== undefined) sceneUse.set(scene, (sceneUse.get(scene) ?? 0) + 1);
    recentIndices.push(asset.index);

    const tag = tags?.get(asset.index);
    const preferStart = tag?.bestSec !== undefined ? tag.bestSec - durationSec * 0.3 : i === 0 ? asset.bestStartSec : null;
    const ranges = usedRanges.get(asset.index) ?? [];
    const steady =
      story?.[i].window ??
      (i === 0 && !tag ? null : bestWindow(asset.moments, srcNeed, asset.durationSec, ranges, tag?.bestSec));
    const inSec = steady ? steady.startSec : pickInPoint(asset, srcNeed, ranges, preferStart);
    ranges.push([inSec, inSec + srcNeed]);
    usedRanges.set(asset.index, ranges);

    const startSec = Number((startFrame / FPS).toFixed(4));
    const endSec = Number(((startFrame + frames) / FPS).toFixed(4));
    slots.push({
      slotId: `${seg.slot.id}_${i + 1}`,
      assetIndex: asset.index,
      filePath: asset.filePath,
      filename:
        asset.filename ||
        (asset as { originalName?: string }).originalName ||
        (asset.filePath ? path.basename(asset.filePath) : "clip.mp4"),
      isImage: asset.isImage,
      isHdr: asset.isHdr,
      srcFps: asset.fps,
      inSec,
      durationSec,
      frames,
      startSec,
      endSec,
      cropFocusX: asset.cropFocusX,
      cropFocusY: asset.cropFocusY,
      needsKenBurns: asset.isImage || asset.durationSec < durationSec,
      isDropBeat: startSec <= dropTime && endSec >= dropTime,
      look: seg.cue?.look,
      fx: seg.cue?.fx,
      match: matches[i],
      stabilize: (story?.[i].window?.shake ?? 0) > SHAKE_TO_STEADY,
    });
  }
  const accumSec = slots[slots.length - 1].endSec;

  // Content-grounded hook & captions — skip when filenames yield nothing useful
  // userHook === "" means user explicitly wants no text; undefined means auto-generate
  const topLabel = cleanFilenamePhrase(slots[0].filename);
  const hook =
    userHook !== undefined
      ? userHook
      : (topLabel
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
    userCta !== undefined
      ? userCta
      : recipe.text_templates.cta_pattern.replace("{brand_handle}", brandName);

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
