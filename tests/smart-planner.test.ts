import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadAllRecipes, loadRecipeFromFile } from "../src/engine/recipe-loader";
import {
  PlaceholderValidationError,
  validateNoUnresolvedPlaceholders,
} from "../src/engine/placeholder-guard";
import {
  chooseRecipeForMedia,
  planReelFromRecipe,
} from "../src/engine/smart-planner";
import type { ScoredMediaAsset } from "../src/engine/media-scorer";

function makeAsset(
  index: number,
  filename: string,
  overrides: Partial<ScoredMediaAsset> = {}
): ScoredMediaAsset {
  return {
    index,
    filePath: `/tmp/${filename}`,
    filename,
    isImage: false,
    durationSec: 6,
    width: 1080,
    height: 1920,
    fps: 30,
    isHdr: false,
    hasAudio: false,
    orientation: "vertical",
    sharpness: 0.7,
    motion: 0.6,
    exposure: 0.55,
    qualityScore: 70,
    bestStartSec: 0,
    cropFocusX: 0.5,
    cropFocusY: 0.5,
    dhash64: `${index}00000000000000${index}`.slice(0, 16),
    ...overrides,
  };
}

describe("Phase 2: Smart planner & placeholder validation", () => {
  it("fails loudly if handle or caption contains unresolved placeholders", () => {
    expect(() =>
      validateNoUnresolvedPlaceholders({
        brandName: "@YOURHANDLE",
        hook: "Best iced coffee",
        captions: ["Fresh pour"],
        cta: "Visit us",
      })
    ).toThrow(PlaceholderValidationError);

    expect(() =>
      validateNoUnresolvedPlaceholders({
        brandName: "@nodoubtcafe",
        hook: "Welcome to {brand_handle}",
        captions: [],
        cta: "Follow @nodoubtcafe",
      })
    ).toThrow(PlaceholderValidationError);

    expect(() =>
      validateNoUnresolvedPlaceholders({
        brandName: "@nodoubtcafe",
        hook: "Cold brew morning rush",
        captions: ["Single origin roast", "Served till midnight"],
        cta: "Follow @nodoubtcafe",
      })
    ).not.toThrow();
  });

  it("assigns highest-scoring clip to hook, prevents near-duplicates & long static holds", async () => {
    const recipe = await loadRecipeFromFile(
      path.resolve(process.cwd(), "recipes", "beat-drop-montage-v1.json")
    );

    const assets: ScoredMediaAsset[] = [
      makeAsset(0, "cafe_sign_static.mp4", {
        qualityScore: 45,
        motion: 0.2,
        dhash64: "aaaaaaaaaaaaaaaa",
      }),
      makeAsset(1, "espresso_latte_art_hero.mp4", {
        qualityScore: 95,
        motion: 0.92,
        bestStartSec: 1.2,
        dhash64: "0f0f0f0f0f0f0f0f",
      }),
      makeAsset(2, "espresso_latte_art_dup.mp4", {
        qualityScore: 90,
        motion: 0.88,
        dhash64: "0f0f0f0f0f0f0f0e", // hamming distance = 1 from asset 1
      }),
      makeAsset(3, "croissant_bake_closeup.mp4", {
        qualityScore: 84,
        motion: 0.72,
        dhash64: "123456789abcdef0",
      }),
      makeAsset(4, "roastery_crowd_evening.mp4", {
        qualityScore: 80,
        motion: 0.78,
        dhash64: "fedcba9876543210",
      }),
    ];

    const blueprint = planReelFromRecipe({
      recipe,
      assets,
      brandName: "@nodoubtcafe",
      bpm: 120,
      spikesSec: [0.5, 1.5, 2.5, 4.0, 5.5, 7.0],
    });

    // Hook slot receives highest motion+quality clip
    expect(blueprint.slots[0].filename).toBe("espresso_latte_art_hero.mp4");
    expect(blueprint.slots[0].inSec).toBe(1.2);

    // No single cut exceeds recipe.max_clip_hold_sec
    for (const slot of blueprint.slots) {
      expect(slot.durationSec).toBeLessThanOrEqual(recipe.max_clip_hold_sec + 0.04);
    }

    // Near-duplicate warning emitted
    expect(
      blueprint.warnings.some((w) => w.includes("Near-duplicate media detected"))
    ).toBe(true);

    // No repeated source asset within min_unique_clip_gap
    for (let i = 1; i < blueprint.slots.length; i++) {
      expect(blueprint.slots[i].assetIndex).not.toBe(
        blueprint.slots[i - 1].assetIndex
      );
    }

    // Content-grounded hook & CTA (no placeholders)
    expect(blueprint.script.hook).toContain("@nodoubtcafe");
    expect(blueprint.script.cta).toBe("Follow @nodoubtcafe");
  });

  it("selects optimal recipe automatically across media, audio, and hook signals", async () => {
    const { recipes } = await loadAllRecipes(
      path.resolve(process.cwd(), "recipes")
    );

    // 1. Photos only -> photo-dump-carousel-v1
    const photosOnly = [0, 1, 2, 3].map((i) =>
      makeAsset(i, `photo_${i}.jpg`, { isImage: true, motion: 0.3 })
    );
    expect(
      chooseRecipeForMedia({ assets: photosOnly, recipes }).id
    ).toBe("photo-dump-carousel-v1");

    // 2. Spoken narration -> voiceover-storytime-v1
    const videos = [0, 1, 2, 3].map((i) =>
      makeAsset(i, `clip_${i}.mp4`, { motion: 0.55 })
    );
    expect(
      chooseRecipeForMedia({
        assets: videos,
        recipes,
        speechWordCount: 18,
      }).id
    ).toBe("voiceover-storytime-v1");

    // 3. POV hook -> pov-day-in-my-life-v1
    expect(
      chooseRecipeForMedia({
        assets: videos,
        recipes,
        userHook: "POV: opening our cafe at 6 AM",
      }).id
    ).toBe("pov-day-in-my-life-v1");

    // 4. Before/After reveal -> before-after-reveal-v1
    expect(
      chooseRecipeForMedia({
        assets: videos,
        recipes,
        userHook: "Before and after espresso bar makeover",
      }).id
    ).toBe("before-after-reveal-v1");

    // 5. High BPM + high motion -> beat-drop / match-cut / wait-for-it
    const highEnergyPick = chooseRecipeForMedia({
      assets: videos.map((v) => ({ ...v, motion: 0.85 })),
      recipes,
      bpm: 128,
      spikeCount: 8,
      userHook: "Morning rush at the bar",
    });
    expect([
      "beat-drop-montage-v1",
      "match-cut-showcase-v1",
      "wait-for-it-payoff-v1",
    ]).toContain(highEnergyPick.id);

    // 6. 60fps calm footage -> cinematic slow-mo or aesthetic
    const slowMoPick = chooseRecipeForMedia({
      assets: videos.map((v) => ({ ...v, fps: 60, motion: 0.35 })),
      recipes,
      bpm: 92,
      userHook: "Rainy afternoon pour",
    });
    expect([
      "cinematic-slowmo-speed-ramp-v1",
      "aesthetic-sound-driven-v1",
    ]).toContain(slowMoPick.id);
  });
});
