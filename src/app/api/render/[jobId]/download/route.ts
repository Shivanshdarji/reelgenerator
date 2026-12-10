import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs/promises";
import { getJobOutputPath, readRenderJob } from "@/engine/render-queue";

export const runtime = "nodejs";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ jobId: string }> }
) {
  const { jobId } = await context.params;
  const job = await readRenderJob(jobId);
  if (!job || job.status !== "COMPLETED") {
    return NextResponse.json({ error: "Rendered reel not ready." }, { status: 404 });
  }

  const filePath = getJobOutputPath(jobId);
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return NextResponse.json({ error: "MP4 file missing." }, { status: 404 });
  }

  const buf = await fs.readFile(filePath);
  const download = req.nextUrl.searchParams.get("download") === "1";

  return new NextResponse(buf, {
    status: 200,
    headers: {
      "Content-Type": "video/mp4",
      "Content-Length": String(stat.size),
      "Accept-Ranges": "bytes",
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${job.brandName.replace(/[^a-zA-Z0-9_-]/g, "") || "creator"}-${job.id}.mp4"`,
    },
  });
}
