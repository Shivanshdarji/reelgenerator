import { NextRequest, NextResponse } from "next/server";
import OpenAI from "openai";
import type { ClipTag } from "@/engine/ai-director";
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

    let clipTags: Map<number, ClipTag> | undefined;
    const apiKey = process.env.OPENAI_API_KEY;
    const thumbs = Array.isArray(body.thumbnails) ? body.thumbnails.slice(0, 15) : [];
    if (apiKey && thumbs.length > 0) {
      try {
        const client = new OpenAI({ apiKey });
        const resp = await client.chat.completions.create({
          model: "gpt-4o-mini",
          max_tokens: 500,
          response_format: { type: "json_object" },
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `Tag these ${thumbs.length} video clip thumbnails for an editor. Return JSON: {"clips":[{"shot":"wide"|"medium"|"close"|"any","subject":"crowd"|"speaker"|"stage"|"people"|"group"|"activity"|"product"|"venue"|"detail"|"any","quality":0.0-1.0,"usable":true}]}`,
                },
                ...thumbs.map((t) => ({
                  type: "image_url" as const,
                  image_url: { url: `data:image/jpeg;base64,${t.b64}`, detail: "low" as const },
                })),
              ],
            },
          ],
        });
        const parsed = JSON.parse(resp.choices[0]?.message?.content || "{}") as {
          clips?: Array<{ shot?: string; subject?: string; quality?: number; usable?: boolean }>;
        };
        if (Array.isArray(parsed.clips)) {
          clipTags = new Map<number, ClipTag>();
          thumbs.forEach((t, i) => {
            const c = parsed.clips?.[i];
            const asset = assets.find((a) => a.index === t.index);
            clipTags!.set(t.index, {
              shot: (c?.shot as ClipTag["shot"]) || "any",
              subject: (c?.subject as ClipTag["subject"]) || "any",
              quality: typeof c?.quality === "number" ? c.quality : 0.75,
              usable: c?.usable ?? true,
              bestSec: asset ? asset.durationSec * 0.35 : 0,
              note: "",
            });
          });
        }
      } catch {
        clipTags = undefined;
      }
    }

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
