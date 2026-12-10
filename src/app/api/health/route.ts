import { NextResponse } from "next/server";
import { getQueueDepth } from "@/engine/render-queue";
import { inspectFfmpegCapabilities } from "@/engine/ffmpeg-capabilities";

export const runtime = "nodejs";

export async function GET() {
  try {
    const caps = inspectFfmpegCapabilities();
    return NextResponse.json({
      ok: caps.missing.length === 0,
      ffmpegVersion: caps.versionLine,
      requiredFilters: caps.requiredFilters,
      requiredEncoders: caps.requiredEncoders,
      missing: caps.missing,
      queueDepth: getQueueDepth(),
      whisperCaptionSyncEnabled: Boolean(
        process.env.OPENAI_API_KEY &&
          process.env.OPENAI_API_KEY !== "sk-proj-replace-me"
      ),
    });
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "FFmpeg check failed",
        queueDepth: getQueueDepth(),
      },
      { status: 500 }
    );
  }
}
