import { NextRequest, NextResponse } from "next/server";
import { tagThumbnails } from "@/engine/ai-director";
import { authorizeAndConsumeRender } from "@/engine/control-store";
import { listUserBlueprints } from "@/engine/blueprint-store";
import type { ScoredMediaAsset } from "@/engine/media-scorer";
import {
  PlaceholderValidationError,
  validateNoUnresolvedPlaceholders,
} from "@/engine/placeholder-guard";
import { loadAllRecipes } from "@/engine/recipe-loader";
import { chooseRecipeForMedia, planReelFromRecipe } from "@/engine/smart-planner";
import type { ColorLook } from "@/engine/motion-planner";

export const runtime = "nodejs";

const MAX_THUMBNAILS = 40;

/**
 * Cloud Brain endpoint for Desktop Clients:
 * - Validates license, kill-switch status, device limit, monthly quota, and minimum app version
 * - Accepts ~5 KB local media metadata (zero 20 GB video upload!)
 * - Runs protected server-side Recipe selection + Smart Planner
 * - Returns signed Render Lease + Recipe + PlannedReelBlueprint for local FFmpeg execution
 */
export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      licenseKey?: string;
      deviceId?: string;
      deviceLabel?: string;
      appVersion?: string;
      assets?: ScoredMediaAsset[];
      brandName?: string;
      hook?: string;
      captions?: string[];
      cta?: string;
      recipeId?: string;
      look?: ColorLook | "auto";
      bpm?: number;
      spikesSec?: number[];
      beatGridSec?: number[];
      speechWordCount?: number;
      thumbnails?: Array<{ index: number; b64: string }>;
      seed?: number;
    };

    const licenseKey = String(body.licenseKey || "").trim();
    const deviceId = String(body.deviceId || "unknown-device").trim();
    const appVersion = String(body.appVersion || "1.0.0").trim();
    const assets = Array.isArray(body.assets) ? body.assets : [];

    if (!licenseKey) {
      return NextResponse.json(
        { error: "licenseKey is required." },
        { status: 401 }
      );
    }
    if (assets.length === 0) {
      return NextResponse.json(
        { error: "At least 1 scored media asset is required." },
        { status: 400 }
      );
    }

    const brandName = String(body.brandName || "").trim().slice(0, 60);
    const hook = String(body.hook || "").trim().slice(0, 120);
    const captions = Array.isArray(body.captions) ? body.captions : [];
    const cta = String(body.cta || (brandName ? `Follow ${brandName}` : ""))
      .trim()
      .slice(0, 120);

    try {
      validateNoUnresolvedPlaceholders({
        brandName,
        hook: hook || (brandName ? `${brandName} highlights` : ""),
        captions,
        cta,
      });
    } catch (err) {
      return NextResponse.json(
        {
          error:
            err instanceof PlaceholderValidationError
              ? err.message
              : "Invalid text or unresolved placeholder.",
        },
        { status: 400 }
      );
    }

    const [{ recipes: diskRecipes }, dbBlueprints] = await Promise.all([
      loadAllRecipes(),
      listUserBlueprints().catch(() => []),
    ]);
    const recipeMap = new Map(diskRecipes.map((r) => [r.id, r]));
    for (const bp of dbBlueprints) {
      if (bp.recipe && !recipeMap.has(bp.id)) {
        recipeMap.set(bp.id, bp.recipe);
      }
    }
    const recipes = Array.from(recipeMap.values());
    if (recipes.length === 0) {
      return NextResponse.json(
        { error: "No recipes available on control server." },
        { status: 500 }
      );
    }

    const selected = chooseRecipeForMedia({
      assets,
      recipes,
      requestedRecipeId:
        body.recipeId && body.recipeId !== "auto" ? body.recipeId : undefined,
      bpm: body.bpm ?? 120,
      spikeCount: body.spikesSec?.length ?? 0,
      speechWordCount: body.speechWordCount ?? 0,
      userHook: hook,
      userCaptions: captions,
      seed: body.seed,
    });

    const recipe =
      body.look && body.look !== "auto"
        ? { ...selected, grade: { ...selected.grade, preset: body.look } }
        : selected;

    const auth = await authorizeAndConsumeRender({
      licenseKey,
      deviceId,
      deviceLabel: body.deviceLabel,
      appVersion,
      recipeId: recipe.id,
      clipCount: assets.length,
    });

    if (!auth.authorized) {
      return NextResponse.json(
        {
          error: auth.error,
          updateRequired: auth.updateRequired ?? false,
          versionPolicy: auth.versionPolicy,
        },
        { status: auth.httpStatus }
      );
    }

    const thumbs = (Array.isArray(body.thumbnails) ? body.thumbnails : [])
      .filter((t) => Number.isInteger(t?.index) && typeof t?.b64 === "string")
      .slice(0, MAX_THUMBNAILS);
    const clipTags = (await tagThumbnails(thumbs)) ?? undefined;

    const blueprint = planReelFromRecipe({
      recipe,
      tags: clipTags,
      assets,
      brandName,
      userHook: hook,
      userCaptions: captions,
      userCta: cta,
      bpm: body.bpm ?? 120,
      spikesSec: body.spikesSec,
      beatGridSec: body.beatGridSec,
    });

    return NextResponse.json({
      authorized: true,
      leaseId: auth.leaseId,
      quota: {
        used: auth.user?.usedThisMonth,
        limit: auth.user?.monthlyLimit,
        plan: auth.user?.plan,
      },
      versionPolicy: auth.versionPolicy,
      recipe,
      blueprint,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Authorization error.",
      },
      { status: 500 }
    );
  }
}
