import { NextResponse } from "next/server";
import { listLearnedPatterns } from "@/engine/db";

export const runtime = "nodejs";

export async function GET() {
  const patterns = await listLearnedPatterns();
  return NextResponse.json({ patterns });
}
