import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isRecipeStale,
  loadAllRecipes,
  loadRecipeFromFile,
  parseRecipeJson,
  RecipeValidationError,
} from "../src/engine/recipe-loader";

describe("Phase 1: Recipe schema & loader", () => {
  it("loads and validates recipes/beat-drop-montage-v1.json cleanly", async () => {
    const recipePath = path.resolve(
      process.cwd(),
      "recipes",
      "beat-drop-montage-v1.json"
    );
    const recipe = await loadRecipeFromFile(recipePath);
    expect(recipe.id).toBe("beat-drop-montage-v1");
    expect(recipe.aspect_ratio).toBe("9:16");
    expect(recipe.resolution).toEqual({ width: 1080, height: 1920, fps: 30 });
    expect(recipe.slots.length).toBeGreaterThanOrEqual(4);

    const all = await loadAllRecipes(path.resolve(process.cwd(), "recipes"));
    expect(all.errors).toEqual([]);
    expect(all.recipes.length).toBeGreaterThanOrEqual(11);
    expect(all.recipes.some((r) => r.id === "reel1-speed-ramp-drop-v1")).toBe(true);
    expect(all.recipes.some((r) => r.id === "beat-drop-montage-v1")).toBe(true);
    expect(all.recipes.some((r) => r.lifespan === "evergreen")).toBe(true);
    expect(all.recipes.some((r) => r.lifespan === "seasonal")).toBe(true);
    expect(all.recipes.some((r) => r.lifespan === "flash")).toBe(true);
    for (const r of all.recipes) {
      expect(isRecipeStale(r, new Date("2026-12-10T00:00:00Z"))).toBe(false);
    }
  });

  it("rejects invalid recipes with clear, specific errors", async () => {
    const recipePath = path.resolve(
      process.cwd(),
      "recipes",
      "beat-drop-montage-v1.json"
    );
    const valid = await loadRecipeFromFile(recipePath);

    // 1. max_cut_sec > max_clip_hold_sec
    expect(() =>
      parseRecipeJson(
        {
          ...valid,
          max_clip_hold_sec: 1.5,
          cut_pattern: { ...valid.cut_pattern, max_cut_sec: 3.0 },
        },
        "bad-hold"
      )
    ).toThrow(RecipeValidationError);

    // 2. unknown effect primitive
    expect(() =>
      parseRecipeJson(
        {
          ...valid,
          effects: {
            ...valid.effects,
            hook: [{ primitive: "unknown_magic_fx", params: {} }],
          },
        },
        "bad-primitive"
      )
    ).toThrow(/Invalid recipe "bad-primitive"/);

    // 3. duplicate slot IDs
    expect(() =>
      parseRecipeJson(
        {
          ...valid,
          slots: [valid.slots[0], { ...valid.slots[1], id: valid.slots[0].id }],
        },
        "dup-slots"
      )
    ).toThrow(/Duplicate slot id/);

    // 4. fixed cut mode missing fixed_interval_sec
    expect(() =>
      parseRecipeJson(
        {
          ...valid,
          cut_pattern: {
            mode: "fixed",
            snap_tolerance_ms: 40,
            drop_timestamp_ratio: 0.45,
            min_cut_sec: 0.5,
            max_cut_sec: 1.5,
          },
        },
        "missing-fixed"
      )
    ).toThrow(/fixed_interval_sec/);
  });

  it("flags recipes older than 30 days as stale", async () => {
    const recipePath = path.resolve(
      process.cwd(),
      "recipes",
      "beat-drop-montage-v1.json"
    );
    const valid = await loadRecipeFromFile(recipePath);

    expect(
      isRecipeStale(valid, new Date("2026-12-20T00:00:00Z"))
    ).toBe(false);
    expect(
      isRecipeStale(
        { ...valid, last_verified: "2026-10-01" },
        new Date("2026-12-10T00:00:00Z")
      )
    ).toBe(true);
  });
});
