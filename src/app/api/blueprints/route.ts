import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import {
  deleteUserBlueprint,
  extractAndSaveBlueprint,
  importBlueprintJson,
  listUserBlueprints,
  updateUserBlueprint,
} from "@/engine/blueprint-store";
import type { VibeId } from "@/engine/vibe-catalog";

export const runtime = "nodejs";
export const maxDuration = 120;

function checkAdminAuth(req: NextRequest): boolean {
  const configured = process.env.ADMIN_CONTROL_SECRET;
  if (!configured) return true;
  return req.headers.get("x-admin-secret") === configured;
}

export async function GET() {
  const blueprints = await listUserBlueprints();
  return NextResponse.json({ blueprints });
}

export async function POST(req: NextRequest) {
  let tmpDir: string | null = null;
  try {
    const contentType = req.headers.get("content-type") || "";

    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("referenceVideo");
      const name = String(form.get("name") || "").trim();
      const vibeId = (String(form.get("vibeId") || "energy") as VibeId) || "energy";
      const tagline = String(form.get("tagline") || "").trim();

      if (!(file instanceof File) || file.size === 0) {
        return NextResponse.json(
          { error: "Upload a reference video (.mp4 / .mov) to extract its blueprint." },
          { status: 400 }
        );
      }
      if (!name) {
        return NextResponse.json({ error: "Template name is required." }, { status: 400 });
      }

      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "blueprint-extract-"));
      const ext = path.extname(file.name) || ".mp4";
      const videoPath = path.join(tmpDir, `reference${ext}`);
      const buf = Buffer.from(await file.arrayBuffer());
      await fs.writeFile(videoPath, buf);

      const blueprint = await extractAndSaveBlueprint({
        referenceVideoPath: videoPath,
        name,
        vibeId,
        tagline,
      });

      return NextResponse.json({ blueprint }, { status: 201 });
    }

    const body = (await req.json()) as {
      videoPath?: string;
      name?: string;
      rawJson?: string;
      vibeId?: VibeId;
      nameOverride?: string;
      tagline?: string;
    };

    if (body.videoPath?.trim()) {
      const videoPath = body.videoPath.trim();
      await fs.access(videoPath);
      const blueprint = await extractAndSaveBlueprint({
        referenceVideoPath: videoPath,
        name: body.name?.trim() || path.basename(videoPath, path.extname(videoPath)),
        vibeId: body.vibeId || "energy",
        tagline: body.tagline,
      });
      return NextResponse.json({ blueprint }, { status: 201 });
    }

    if (!body.rawJson?.trim()) {
      return NextResponse.json(
        { error: "Provide a reference video file, videoPath, or Blueprint JSON." },
        { status: 400 }
      );
    }

    const blueprint = await importBlueprintJson({
      rawJson: body.rawJson,
      vibeId: body.vibeId || "energy",
      nameOverride: body.nameOverride,
      tagline: body.tagline,
    });

    return NextResponse.json({ blueprint }, { status: 201 });
  } catch (err) {
    console.error("[POST /api/blueprints] Error:", err);
    const msg =
      err instanceof Error && err.message.trim()
        ? err.message
        : String(err || "Failed to save blueprint");
    return NextResponse.json({ error: msg }, { status: 400 });
  } finally {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

export async function PATCH(req: NextRequest) {
  if (!checkAdminAuth(req)) {
    return NextResponse.json(
      { error: "Unauthorized: only admins can edit template details." },
      { status: 401 }
    );
  }
  try {
    const body = (await req.json()) as {
      id?: string;
      name?: string;
      vibeId?: VibeId;
      tagline?: string;
    };
    if (!body.id?.trim()) {
      return NextResponse.json({ error: "id is required" }, { status: 400 });
    }
    const updated = await updateUserBlueprint({
      id: body.id.trim(),
      name: body.name,
      vibeId: body.vibeId,
      tagline: body.tagline,
    });
    if (!updated) {
      return NextResponse.json({ error: "Template not found" }, { status: 404 });
    }
    return NextResponse.json({ blueprint: updated });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update template" },
      { status: 400 }
    );
  }
}

export async function DELETE(req: NextRequest) {
  if (!checkAdminAuth(req)) {
    return NextResponse.json(
      { error: "Unauthorized: only admins can delete shared templates." },
      { status: 401 }
    );
  }
  const id = req.nextUrl.searchParams.get("id")?.trim();
  if (!id) {
    return NextResponse.json({ error: "id is required" }, { status: 400 });
  }
  const removed = await deleteUserBlueprint(id);
  if (!removed) {
    return NextResponse.json({ error: "Blueprint not found" }, { status: 404 });
  }
  return NextResponse.json({ ok: true });
}
