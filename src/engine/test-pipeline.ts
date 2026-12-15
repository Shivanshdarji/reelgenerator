/**
 * CLI test harness for the reel engine pipeline.
 *
 * Usage:
 *   npx tsx src/engine/test-pipeline.ts <footage_folder> [music_file]
 *
 * Runs the full scan→analyze→plan→QC pipeline and prints the EDL summary.
 * Does NOT render (no FFmpeg needed to verify the decision engine).
 */

import { runPipeline, summarizeEDL } from "./pipeline";

async function main() {
  const footagePath = process.argv[2];
  if (!footagePath) {
    console.error("Usage: npx tsx src/engine/test-pipeline.ts <footage_folder> [music_file]");
    process.exit(1);
  }

  const musicPath = process.argv[3] || null;

  console.log(`\nReel Engine — test run`);
  console.log(`Footage: ${footagePath}`);
  console.log(`Music:   ${musicPath || "(none)"}\n`);

  const result = await runPipeline({
    footagePath,
    musicPath,
    brandName: "TestBrand",
    scanMode: "quick",
    onProgress: (stage, pct) => {
      process.stdout.write(`\r  [${stage}] ${pct}%`);
    },
  });

  console.log("\n\n" + "=".repeat(60));
  console.log(summarizeEDL(result.edl));
  console.log("=".repeat(60));
  console.log(`\nQC: ${result.qcReport}`);

  if (result.warnings.length > 0) {
    console.log(`\nWarnings:`);
    for (const w of result.warnings) {
      console.log(`  - ${w}`);
    }
  }

  console.log(`\nClip cards analyzed: ${result.clipCards.length}`);
  for (const card of result.clipCards) {
    console.log(`  ${card.filename}: ${card.archetype} | windows=${card.candidateWindows.length} | warmth=${card.palette.warmth} | scale=${card.shotScale.toFixed(2)}`);
  }
}

main().catch((err) => {
  console.error("Pipeline failed:", err);
  process.exit(1);
});
