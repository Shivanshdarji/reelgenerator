import { NextRequest, NextResponse } from "next/server";
import { approveDraftRecipe } from "@/engine/trend-ingestor";

export const runtime = "nodejs";

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { recipeId?: string };
    const recipeId = String(body.recipeId || "").trim();
    if (!recipeId) {
      return NextResponse.json(
        { error: "recipeId is required to approve draft." },
        { status: 400 }
      );
    }

    const result = await approveDraftRecipe({ recipeId });
    return NextResponse.json({
      approved: true,
      recipe: result.recipe,
    });
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Draft recipe not found or invalid.",
      },
      { status: 404 }
    );
  }
}
