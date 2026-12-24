import { createHash } from "node:crypto";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { tagThumbnails, type ClipTag } from "../src/engine/ai-director";
import { mixAmbience } from "../src/engine/ambience";
import type { ScoredMediaAsset } from "../src/engine/media-scorer";
import { bestWindow, probeStarts, type Moment } from "../src/engine/moment-analyzer";
import { loadAllRecipes, loadRecipeFromFile } from "../src/engine/recipe-loader";
import { chooseRecipeForMedia, planReelFromRecipe } from "../src/engine/smart-planner";

const track = (durationSec: number, q: (t: number) => number): Moment[] =>
  Array.from({ length: Math.floor(durationSec * 8) }, (_, i) => ({
    t: i / 8, q: q(i / 8), activity: 0.3, shake: 0.05, luma: 0.4, u: 120, v: 134,
  }));

/** Clips filmed two minutes apart, handed over in reverse order. */
const clip = (i: number, over: Partial<ScoredMediaAsset> = {}): ScoredMediaAsset => ({
  index: i,
  filePath: `/f/c${i}.mp4`,
  filename: `c${i}.mp4`,
  isImage: false,
  durationSec: 8,
  width: 1080,
  height: 1920,
  fps: 30,
  isHdr: false,
  hasAudio: true,
  orientation: "vertical",
  sharpness: 0.7,
  motion: 0.5,
  exposure: 0.4,
  qualityScore: 70,
  bestStartSec: 0,
  cropFocusX: 0.5,
  cropFocusY: 0.5,
  dhash64: createHash("sha1").update(`clip${i}`).digest("hex").slice(0, 16),
  capturedAtMs: 1_000_000_000 - i * 120_000,
  // steady only between 3s and 7s
  moments: track(8, (t) => (t >= 3 && t < 7 ? 0.95 : 0.4)),
  ...over,
});

const recipePath = path.resolve(process.cwd(), "recipes", "clean-broll-v1.json");

describe("Clean B-roll edit", () => {
  it("finds the steady stretch and never bridges a gap between sampled windows", () => {
    const w = bestWindow(clip(0).moments, 2, 8)!;
    expect(w.startSec).toBeGreaterThanOrEqual(3);
    expect(w.startSec + 2).toBeLessThanOrEqual(7.01);
    const gappy = track(8, () => 0.9).filter((m) => m.t < 1.5 || m.t > 6.5);
    expect(bestWindow(gappy, 2, 8)).toBeNull();
  });

  it("opens on the best shot, then plays each clip once in filming order on steady footage", async () => {
    const recipe = await loadRecipeFromFile(recipePath);
    const assets = Array.from({ length: 14 }, (_, i) =>
      clip(i, i === 5 ? { moments: track(8, () => 1) } : i === 9 ? { moments: track(8, () => 0.3) } : {})
    );
    const bp = planReelFromRecipe({ recipe, assets, brandName: "x", userHook: "", userCta: "", bpm: 104 });

    expect(bp.slots[0].assetIndex).toBe(5);
    const body = bp.slots.slice(1).map((s) => s.assetIndex);
    expect(body).toEqual([...body].sort((a, b) => b - a)); // higher index = filmed earlier
    expect(new Set(bp.slots.map((s) => s.assetIndex)).size).toBe(bp.slots.length);
    expect(body).not.toContain(9); // shaky throughout
    for (const s of bp.slots.slice(1)) {
      expect(s.inSec).toBeGreaterThanOrEqual(2.5);
      expect(s.inSec + s.durationSec).toBeLessThanOrEqual(7.5);
      expect(s.match).toBeDefined();
    }
    expect(bp.totalDurationSec).toBeCloseTo(recipe.duration.target_sec, 1);
  });

  it("does not favour early clips when only part of the folder is tagged", async () => {
    const recipe = await loadRecipeFromFile(recipePath);
    // untagged second half is slightly better footage; no capture times, so nothing else separates them
    const assets = Array.from({ length: 24 }, (_, i) =>
      clip(i, { capturedAtMs: undefined, moments: track(8, () => (i < 12 ? 0.9 : 0.95)) })
    );
    const tags = new Map(
      Array.from({ length: 12 }, (_, i) => [i, { shot: "any", subject: "any", quality: 0.75, usable: true, note: "" }] as const)
    );
    const bp = planReelFromRecipe({ recipe, assets, tags, brandName: "x", userHook: "", userCta: "", bpm: 104 });
    expect(bp.slots.filter((s) => s.assetIndex >= 12).length).toBeGreaterThan(bp.slots.length / 2);
  });

  it("gets shorter instead of repeating footage when there are few clips", async () => {
    const recipe = await loadRecipeFromFile(recipePath);
    const bp = planReelFromRecipe({
      recipe, assets: [0, 1, 2, 3, 4].map((i) => clip(i)), brandName: "x", userHook: "", userCta: "", bpm: 104,
    });
    expect(bp.slots.length).toBeLessThanOrEqual(5);
    expect(new Set(bp.slots.map((s) => s.assetIndex)).size).toBe(bp.slots.length);
    expect(bp.totalDurationSec).toBeGreaterThanOrEqual(recipe.duration.min_sec);
  });

  it("is what a plain folder of clips gets when no recipe is named", async () => {
    const { recipes } = await loadAllRecipes(path.resolve(process.cwd(), "recipes"));
    const assets = Array.from({ length: 10 }, (_, i) => clip(i));
    // near-ties are broken by seed, so the clean edit has to win outright
    for (const bpm of [92, 128]) {
      for (let seed = 0; seed < 6; seed++) {
        expect(chooseRecipeForMedia({ assets, recipes, bpm, spikeCount: 8, userHook: "", userCaptions: ["", ""], seed }).id).toBe("clean-broll-v1");
      }
    }
    expect(chooseRecipeForMedia({ assets, recipes, userHook: "Top 5 spots" }).id).toBe("numbered-listicle-v1");
  });

  it("looks at every part of a long clip and probes where each part is best", () => {
    // one second per frame, dull everywhere except 71s..75s
    const skim = Array.from({ length: 120 }, (_, t) => ({ t, promise: t >= 71 && t <= 75 ? 0.9 : 0.3 }));
    const starts = probeStarts(120, skim);
    expect(starts).toContain(71);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(3.6);
    expect(starts[0]).toBeLessThan(15);
    expect(starts[starts.length - 1]).toBeGreaterThan(100);
    // nothing to go on: evenly spread, still inside the clip
    expect(probeStarts(600, []).every((t) => t > 0 && t + 3.6 <= 600)).toBe(true);
  });

  it("with tags, drops a back filling the frame and saves the standout moment for last", async () => {
    const recipe = await loadRecipeFromFile(recipePath);
    const assets = Array.from({ length: 14 }, (_, i) => clip(i, i === 6 ? { moments: track(8, () => 1) } : {}));
    const tag = (over: Partial<ClipTag>): ClipTag => ({ shot: "medium", subject: "people", quality: 0.7, moment: 0.4, usable: true, note: "", ...over });
    const tags = new Map(assets.map((a) => [a.index, tag({})]));
    tags.set(6, tag({ quality: 0.2, moment: 0.1 })); // steadiest clip of all, but only shows a back
    tags.set(7, tag({ subject: "group", quality: 0.85, moment: 0.9 }));
    const ids = planReelFromRecipe({ recipe, assets, tags, brandName: "x", userHook: "", userCta: "", bpm: 104 }).slots.map((s) => s.assetIndex);
    expect(ids).not.toContain(6);
    expect(ids[ids.length - 1]).toBe(7);
    expect(new Set(ids).size).toBe(ids.length);
    const body = ids.slice(1, -1);
    expect(body).toEqual([...body].sort((a, b) => b - a));
  });

  it("matches thumbnail tags by id and leaves a failed batch untagged", async () => {
    const seen: number[] = [];
    const client = {
      chat: { completions: { create: async (req: { messages: Array<{ content: unknown }> }) => {
        const ids = (req.messages[1].content as Array<{ text?: string }>).flatMap((c) => (c.text ? [Number(c.text.slice(3))] : []));
        seen.push(ids.length);
        if (ids.includes(12)) throw new Error("rate limited");
        // reversed, one skipped, one invented
        const clips = [...ids].reverse().filter((id) => id !== 3).map((id) => ({ id, shot: "wide", subject: "crowd", quality: id / 100, usable: true, moment: 0.5 }));
        return { choices: [{ message: { content: JSON.stringify({ clips: [...clips, { id: 99, quality: 1 }] }) } }] };
      } } },
    } as unknown as Parameters<typeof tagThumbnails>[1];
    const tags = (await tagThumbnails(Array.from({ length: 15 }, (_, index) => ({ index, b64: "x" })), client))!;
    expect(seen).toEqual([10, 5]);
    expect([...tags.keys()].sort((a, b) => a - b)).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9]);
    expect(tags.get(8)!.quality).toBeCloseTo(0.08);
  });

  it("levels each shot's own sound and keeps it on that shot", () => {
    const tone = (sec: number, amp: number) => Int16Array.from({ length: sec * 96000 }, (_, i) => Math.round(amp * Math.sin(i / 20)));
    const cut = (startSec: number, amp: number) => ({ samples: tone(1, amp), startSec, fadeInSec: 0.05, fadeOutSec: 0.05 });
    const bed = mixAmbience([cut(0, 20000), cut(2, 3000)], 3, -26);
    expect(bed.length).toBe(3 * 96000);
    const level = (from: number, to: number) => {
      const part = bed.subarray(from * 96000, to * 96000);
      return 20 * Math.log10(Math.sqrt(part.reduce((a, x) => a + x * x, 0) / part.length) / 32768 + 1e-9);
    };
    expect(level(0.25, 0.75)).toBeCloseTo(-26, 0); // loud and quiet clips land at the same level
    expect(level(2.25, 2.75)).toBeCloseTo(-26, 0);
    expect(level(1.25, 1.75)).toBeLessThan(-100); // nothing between them
  });
});
