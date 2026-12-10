import fs from "node:fs/promises";
import path from "node:path";
import { ZodError } from "zod";
import { RecipeSchema, type Recipe } from "./recipe-schema";

export class RecipeValidationError extends Error {
  constructor(
    public readonly sourceLabel: string,
    public readonly issues: string[]
  ) {
    super(
      `Invalid recipe "${sourceLabel}":\n${issues.map((i) => `  - ${i}`).join("\n")}`
    );
    this.name = "RecipeValidationError";
  }
}

export function formatZodIssues(err: ZodError): string[] {
  return err.issues.map((issue) => {
    const loc = issue.path.length > 0 ? issue.path.join(".") : "root";
    return `${loc}: ${issue.message}`;
  });
}

export function parseRecipeJson(raw: unknown, sourceLabel = "inline"): Recipe {
  const result = RecipeSchema.safeParse(raw);
  if (!result.success) {
    throw new RecipeValidationError(sourceLabel, formatZodIssues(result.error));
  }
  return result.data;
}

export async function loadRecipeFromFile(filePath: string): Promise<Recipe> {
  const rawText = await fs.readFile(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new RecipeValidationError(path.basename(filePath), [
      `Malformed JSON: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
  return parseRecipeJson(parsed, path.basename(filePath));
}

export async function loadAllRecipes(
  dirPath = path.resolve(process.cwd(), "recipes")
): Promise<{
  recipes: Recipe[];
  errors: Array<{ file: string; error: string }>;
}> {
  let entries: string[] = [];
  try {
    entries = await fs.readdir(dirPath);
  } catch {
    return { recipes: [], errors: [] };
  }

  const jsonFiles = entries.filter((f) => f.endsWith(".json")).sort();
  const recipes: Recipe[] = [];
  const errors: Array<{ file: string; error: string }> = [];

  for (const file of jsonFiles) {
    try {
      const recipe = await loadRecipeFromFile(path.join(dirPath, file));
      recipes.push(recipe);
    } catch (err) {
      errors.push({
        file,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { recipes, errors };
}

export function isRecipeStale(recipe: Recipe, now = new Date()): boolean {
  const verifiedMs = Date.parse(`${recipe.last_verified}T00:00:00Z`);
  if (!Number.isFinite(verifiedMs)) return true;
  const ageDays = (now.getTime() - verifiedMs) / (1000 * 60 * 60 * 24);
  return ageDays > 30;
}
