import { NextRequest, NextResponse } from "next/server";
import { readRenderJob } from "@/engine/render-queue";

export const runtime = "nodejs";

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  const { jobId } = await context.params;
  const job = await readRenderJob(jobId);
  if (!job) {
    return NextResponse.json({ error: "Render job not found." }, { status: 404 });
  }
  return NextResponse.json({ job });
}
