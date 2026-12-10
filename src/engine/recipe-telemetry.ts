import fs from "node:fs/promises";
import path from "node:path";
import { isRecipeStale, loadAllRecipes } from "./recipe-loader";

export interface RecipeTelemetryEntry {
  recipeId: string;
  renders: number;
  reExports: number;
  totalRenderMs: number;
  avgRenderMs: number;
  lastUsedAt: string | null;
}

const DEFAULT_TELEMETRY_PATH = path.resolve(
  process.cwd(),
  "storage",
  "recipe-telemetry.json"
);

export async function readAllTelemetry(
  telemetryPath = DEFAULT_TELEMETRY_PATH
): Promise<Record<string, RecipeTelemetryEntry>> {
  try {
    const raw = await fs.readFile(telemetryPath, "utf8");
    return JSON.parse(raw) as Record<string, RecipeTelemetryEntry>;
  } catch {
    return {};
  }
}

export async function recordRecipeTelemetry(params: {
  recipeId: string;
  renderMs: number;
  isReExport?: boolean;
  telemetryPath?: string;
}): Promise<RecipeTelemetryEntry> {
  const filePath = params.telemetryPath || DEFAULT_TELEMETRY_PATH;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const all = await readAllTelemetry(filePath);
  const existing = all[params.recipeId] ?? {
    recipeId: params.recipeId,
    renders: 0,
    reExports: 0,
    totalRenderMs: 0,
    avgRenderMs: 0,
    lastUsedAt: null,
  };

  const renders = existing.renders + 1;
  const reExports = existing.reExports + (params.isReExport ? 1 : 0);
  const totalRenderMs = existing.totalRenderMs + Math.max(0, Math.round(params.renderMs));
  const updated: RecipeTelemetryEntry = {
    recipeId: params.recipeId,
    renders,
    reExports,
    totalRenderMs,
    avgRenderMs: Math.round(totalRenderMs / renders),
    lastUsedAt: new Date().toISOString(),
  };

  all[params.recipeId] = updated;
  await fs.writeFile(filePath, JSON.stringify(all, null, 2), "utf8");
  return updated;
}

export async function getRecipeHealthReport(params?: {
  recipesDir?: string;
  telemetryPath?: string;
  now?: Date;
}) {
  const { recipes } = await loadAllRecipes(params?.recipesDir);
  const telemetry = await readAllTelemetry(params?.telemetryPath);
  const now = params?.now ?? new Date();

  return recipes.map((r) => {
    const stats = telemetry[r.id] ?? {
      recipeId: r.id,
      renders: 0,
      reExports: 0,
      totalRenderMs: 0,
      avgRenderMs: 0,
      lastUsedAt: null,
    };
    return {
      ...stats,
      name: r.name,
      lifespan: r.lifespan,
      last_verified: r.last_verified,
      stale: isRecipeStale(r, now),
    };
  });
}
