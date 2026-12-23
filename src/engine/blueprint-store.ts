import fs from "node:fs/promises";
import path from "node:path";
import { extractBlueprint } from "./blueprint-extractor";
import { hasPostgres, pgDeleteTemplate, pgListTemplates, pgUpsertTemplate } from "./db";
import { parseRecipeJson } from "./recipe-loader";
import type { Recipe } from "./recipe-schema";
import type { VibeId } from "./vibe-catalog";

export interface UserBlueprintRecord {
  id: string;
  name: string;
  vibeId: VibeId;
  tagline: string;
  targetSec: number;
  bpm?: number;
  cutCount?: number;
  createdAt: string;
  previewUrl: string;
  recipe: Recipe;
}

const BLUEPRINTS_INDEX_PATH = path.resolve(
  process.cwd(),
  "storage",
  "user-blueprints.json"
);
const RECIPES_DIR = path.resolve(process.cwd(), "recipes");
const PREVIEWS_DIR = path.resolve(process.cwd(), "storage", "previews");

function slugifyId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${slug || "blueprint"}-v1`;
}

async function readIndex(indexPath = BLUEPRINTS_INDEX_PATH): Promise<UserBlueprintRecord[]> {
  try {
    const raw = await fs.readFile(indexPath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as UserBlueprintRecord[]) : [];
  } catch {
    return [];
  }
}

async function writeIndex(records: UserBlueprintRecord[], indexPath = BLUEPRINTS_INDEX_PATH): Promise<void> {
  await fs.mkdir(path.dirname(indexPath), { recursive: true });
  const tmp = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(records, null, 2), "utf8");
  await fs.rename(tmp, indexPath);
}

export async function listUserBlueprints(): Promise<UserBlueprintRecord[]> {
  if (hasPostgres()) {
    return pgListTemplates();
  }
  return readIndex();
}

export async function extractAndSaveBlueprint(params: {
  referenceVideoPath: string;
  name: string;
  vibeId: VibeId;
  tagline?: string;
}): Promise<UserBlueprintRecord> {
  const desiredId = slugifyId(params.name);
  const outputDir = path.join(
    process.cwd(),
    "storage",
    "blueprints",
    `bp_${Date.now()}`
  );

  // Use reelgenerator's own blueprint-extractor engine untouched
  const extracted = await extractBlueprint({
    videoPath: params.referenceVideoPath,
    outputDir,
    recipeId: desiredId,
  });

  const recipe: Recipe = {
    ...extracted.recipe,
    id: extracted.recipeId,
    name: params.name.trim().slice(0, 90),
    last_verified: new Date().toISOString().slice(0, 10),
  };

  await fs.mkdir(RECIPES_DIR, { recursive: true });
  await fs.writeFile(
    path.join(RECIPES_DIR, `${recipe.id}.json`),
    JSON.stringify(recipe, null, 2),
    "utf8"
  );

  await fs.mkdir(PREVIEWS_DIR, { recursive: true });
  await fs.copyFile(
    params.referenceVideoPath,
    path.join(PREVIEWS_DIR, `${recipe.id}.mp4`)
  );

  const record: UserBlueprintRecord = {
    id: recipe.id,
    name: recipe.name,
    vibeId: params.vibeId,
    tagline: params.tagline?.trim() || extracted.summary,
    targetSec: recipe.duration.target_sec,
    bpm: extracted.audio ? Math.round(extracted.audio.bpm) : undefined,
    cutCount: extracted.cuts.length,
    createdAt: new Date().toISOString(),
    previewUrl: `/api/previews/${recipe.id}`,
    recipe,
  };

  if (hasPostgres()) {
    await pgUpsertTemplate(record);
  } else {
    const existing = await readIndex();
    const filtered = existing.filter((b) => b.id !== record.id);
    filtered.unshift(record);
    await writeIndex(filtered);
  }

  return record;
}

export async function importBlueprintJson(params: {
  rawJson: string;
  vibeId: VibeId;
  nameOverride?: string;
  tagline?: string;
}): Promise<UserBlueprintRecord> {
  const parsedObj = JSON.parse(params.rawJson) as Record<string, unknown>;
  const recipeInput =
    parsedObj && typeof parsedObj === "object" && "recipe" in parsedObj && parsedObj.recipe
      ? (parsedObj.recipe as Record<string, unknown>)
      : parsedObj;

  if (params.nameOverride?.trim()) {
    recipeInput.name = params.nameOverride.trim().slice(0, 90);
  }

  const recipe = parseRecipeJson(recipeInput, String(recipeInput.id || "custom-blueprint"));

  await fs.mkdir(RECIPES_DIR, { recursive: true });
  await fs.writeFile(
    path.join(RECIPES_DIR, `${recipe.id}.json`),
    JSON.stringify(recipe, null, 2),
    "utf8"
  );

  const record: UserBlueprintRecord = {
    id: recipe.id,
    name: recipe.name,
    vibeId: params.vibeId,
    tagline:
      params.tagline?.trim() ||
      `${recipe.slots.length} slots · ${recipe.duration.target_sec}s ${recipe.cut_pattern}`,
    targetSec: recipe.duration.target_sec,
    createdAt: new Date().toISOString(),
    previewUrl: `/api/previews/${recipe.id}`,
    recipe,
  };

  if (hasPostgres()) {
    await pgUpsertTemplate(record);
  } else {
    const existing = await readIndex();
    const filtered = existing.filter((b) => b.id !== record.id);
    filtered.unshift(record);
    await writeIndex(filtered);
  }

  return record;
}

export async function updateUserBlueprint(params: {
  id: string;
  name?: string;
  vibeId?: VibeId;
  tagline?: string;
}): Promise<UserBlueprintRecord | null> {
  const list = await listUserBlueprints();
  const existing = list.find((b) => b.id === params.id);
  if (!existing) return null;

  const updatedName = params.name?.trim() ? params.name.trim().slice(0, 90) : existing.name;
  const updatedRecipe: Recipe = {
    ...existing.recipe,
    name: updatedName,
    last_verified: new Date().toISOString().slice(0, 10),
  };

  await fs.mkdir(RECIPES_DIR, { recursive: true });
  await fs.writeFile(
    path.join(RECIPES_DIR, `${updatedRecipe.id}.json`),
    JSON.stringify(updatedRecipe, null, 2),
    "utf8"
  );

  const updated: UserBlueprintRecord = {
    ...existing,
    name: updatedName,
    vibeId: params.vibeId ?? existing.vibeId,
    tagline: params.tagline?.trim() ? params.tagline.trim() : existing.tagline,
    recipe: updatedRecipe,
  };

  if (hasPostgres()) {
    await pgUpsertTemplate(updated);
  } else {
    const next = list.map((b) => (b.id === updated.id ? updated : b));
    await writeIndex(next);
  }

  return updated;
}

export async function deleteUserBlueprint(id: string): Promise<boolean> {
  if (hasPostgres()) {
    return pgDeleteTemplate(id);
  }
  const existing = await readIndex();
  const next = existing.filter((b) => b.id !== id);
  if (next.length === existing.length) return false;
  await writeIndex(next);
  return true;
}
