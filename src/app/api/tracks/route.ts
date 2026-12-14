import { NextResponse } from "next/server";
import { BUILTIN_CAFE_TRACKS } from "@/engine/builtin-audio";
import { isRecipeStale, loadAllRecipes } from "@/engine/recipe-loader";
import { CREATOR_PLANS } from "@/engine/types";
import { getRecipeVibeMeta, VIBE_CATALOG } from "@/engine/vibe-catalog";

export const runtime = "nodejs";

export async function GET() {
  const { recipes, errors } = await loadAllRecipes();
  return NextResponse.json({
    tracks: BUILTIN_CAFE_TRACKS,
    plans: CREATOR_PLANS,
    vibes: VIBE_CATALOG,
    recipes: recipes.map((r) => {
      const vibeMeta = getRecipeVibeMeta(r.id);
      return {
        id: r.id,
        name: r.name,
        version: r.version,
        lifespan: r.lifespan,
        last_verified: r.last_verified,
        stale: isRecipeStale(r),
        niche_fit: r.niche_fit,
        target_sec: r.duration.target_sec,
        vibeId: vibeMeta.vibeId,
        tagline: vibeMeta.tagline,
        recommendedClips: vibeMeta.recommendedClips,
        paceLabel: vibeMeta.paceLabel,
        previewUrl: `/api/previews/${r.id}`,
      };
    }),
    recipeLoadErrors: errors,
  });
}
