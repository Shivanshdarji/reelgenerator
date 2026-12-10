import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  hammingDistanceHex64,
  scoreMediaAssets,
} from "../src/engine/media-scorer";

async function runFfmpeg(args: string[]) {
  const bin = process.env.FFMPEG_PATH || "ffmpeg";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(bin, ["-y", "-v", "error", ...args]);
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr || `ffmpeg exited ${code}`));
    });
  });
}

describe("Phase 2: Media scorer & duplicate detection", () => {
  it("scores sharpness, orientation, motion, and detects duplicate clips via dHash", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scorer-test-"));
    try {
      const sharpVert = path.join(dir, "espresso_pour.mp4");
      const dupVert = path.join(dir, "espresso_pour_copy.mp4");
      const horizClip = path.join(dir, "cafe_interior_wide.mp4");
      const stillPhoto = path.join(dir, "croissant_plate.png");

      // Sharp moving vertical testsrc2 clip
      await runFfmpeg([
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=360x640:rate=30:duration=2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        sharpVert,
      ]);

      // Exact visual duplicate of sharpVert
      await fs.copyFile(sharpVert, dupVert);

      // Horizontal clip
      await runFfmpeg([
        "-f",
        "lavfi",
        "-i",
        "mandelbrot=size=640x360:rate=30",
        "-t",
        "2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        horizClip,
      ]);

      // Static photo
      await runFfmpeg([
        "-f",
        "lavfi",
        "-i",
        "testsrc=size=480x480:rate=1",
        "-frames:v",
        "1",
        stillPhoto,
      ]);

      const scored = await scoreMediaAssets([
        sharpVert,
        dupVert,
        horizClip,
        stillPhoto,
      ]);

      expect(scored).toHaveLength(4);
      expect(scored[0].orientation).toBe("vertical");
      expect(scored[2].orientation).toBe("horizontal");
      expect(scored[3].isImage).toBe(true);
      expect(scored[0].qualityScore).toBeGreaterThan(20);
      expect(scored[0].cropFocusX).toBeGreaterThanOrEqual(0.15);
      expect(scored[0].cropFocusX).toBeLessThanOrEqual(0.85);

      // Duplicate clips have dHash distance <= 2
      const dupDist = hammingDistanceHex64(scored[0].dhash64, scored[1].dhash64);
      expect(dupDist).toBeLessThanOrEqual(2);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }, 30000);
});
