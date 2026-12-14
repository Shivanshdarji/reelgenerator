import fs from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ recipeId: string }> }
) {
  const { recipeId } = await context.params;
  const safeId = recipeId.replace(/[^a-zA-Z0-9_-]/g, "");
  const previewPath = path.resolve(process.cwd(), "storage", "previews", `${safeId}.mp4`);

  try {
    const data = await fs.readFile(previewPath);
    return new NextResponse(new Uint8Array(data), {
      status: 200,
      headers: {
        "Content-Type": "video/mp4",
        "Cache-Control": "public, max-age=3600",
      },
    });
  } catch {
    return NextResponse.json({ error: "Preview not generated yet." }, { status: 404 });
  }
}
