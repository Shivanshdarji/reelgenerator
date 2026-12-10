import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAudioMixGraph,
  buildGradeFilterFragment,
  buildSpeedRampFilterChain,
  escapeDrawtextText,
  PRIMITIVE_REGISTRY,
} from "../src/engine/primitives";
import { normalizeMediaInput, runFfmpegCommand } from "../src/engine/normalizer";
import { compileAndRenderRecipe } from "../src/engine/recipe-compiler";
import { loadRecipeFromFile } from "../src/engine/recipe-loader";
import { planReelFromRecipe } from "../src/engine/smart-planner";
import { scoreMediaAssets } from "../src/engine/media-scorer";
import { synthesizeCafeTrackWav } from "../src/engine/builtin-audio";

async function probeStreamInfo(filePath: string) {
  const ffprobeBin = process.env.FFPROBE_PATH || "ffprobe";
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(ffprobeBin, [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      filePath,
    ]);
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`ffprobe exited ${code}`));
    });
  });

  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      nb_frames?: string;
      r_frame_rate?: string;
    }>;
  };
  const video = parsed.streams?.find((s) => s.codec_type === "video");
  const audio = parsed.streams?.find((s) => s.codec_type === "audio");
  return {
    duration: Number(parsed.format?.duration ?? 0),
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    nbFrames: Number(video?.nb_frames ?? 0),
    rFrameRate: video?.r_frame_rate ?? "",
    hasAudio: Boolean(audio),
  };
}

describe("Phase 3: FFmpeg primitives, normalizer & compiler", () => {
  it("normalizes horizontal video and still photo to 1080x1920 30fps", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "norm-test-"));
    try {
      const rawHoriz = path.join(dir, "horiz.mp4");
      const rawPhoto = path.join(dir, "photo.png");
      const outVid = path.join(dir, "out-vid.mp4");
      const outImg = path.join(dir, "out-img.mp4");

      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=640x360:rate=24:duration=1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          rawHoriz,
        ],
        dir
      );
      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc=size=400x400:rate=1",
          "-frames:v",
          "1",
          rawPhoto,
        ],
        dir
      );

      await normalizeMediaInput({
        inputPath: rawHoriz,
        outputPath: outVid,
        isImage: false,
        isHdr: false,
        cropFocusX: 0.4,
        cropFocusY: 0.5,
      });

      await normalizeMediaInput({
        inputPath: rawPhoto,
        outputPath: outImg,
        isImage: true,
        isHdr: false,
        durationSec: 1.5,
      });

      const vInfo = await probeStreamInfo(outVid);
      expect(vInfo.width).toBe(1080);
      expect(vInfo.height).toBe(1920);
      expect(vInfo.rFrameRate).toBe("30/1");
      expect(vInfo.nbFrames).toBe(30);

      const iInfo = await probeStreamInfo(outImg);
      expect(iInfo.width).toBe(1080);
      expect(iInfo.height).toBe(1920);
      expect(iInfo.rFrameRate).toBe("30/1");
      expect(iInfo.nbFrames).toBe(45);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }, 30000);

  it("renders a 1s test clip for every registered primitive without errors", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "prim-test-"));
    try {
      const srcVid = path.join(dir, "src.mp4");
      const srcImg = path.join(dir, "src.png");

      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=360x640:rate=30:duration=1",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          srcVid,
        ],
        dir
      );

      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc=size=360x640:rate=1",
          "-frames:v",
          "1",
          srcImg,
        ],
        dir
      );

      const videoPrimitives = [
        "punch_zoom",
        "punch_pull",
        "drift_pan",
        "soft_fade",
        "pip_expand",
        "letterbox_snap",
        "motion_blur_hit",
        "echo_trail",
        "beat_pump",
        "whip_shake",
        "flash_cut",
        "glitch_rgb",
        "vignette",
        "film_grain",
      ] as const;

      for (const name of videoPrimitives) {
        const vf = PRIMITIVE_REGISTRY[name](
          {},
          { width: 360, height: 640, fps: 30, durationSec: 1.0 }
        );
        const out = path.join(dir, `${name}.mp4`);
        await runFfmpegCommand(
          [
            "-y",
            "-v",
            "error",
            "-i",
            srcVid,
            "-vf",
            `${vf},format=yuv420p`,
            "-frames:v",
            "30",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            out,
          ],
          dir
        );
        const info = await probeStreamInfo(out);
        expect(info.nbFrames).toBe(30);
        expect(info.duration).toBeGreaterThanOrEqual(0.95);
      }

      // Ken Burns photo primitive (1s = 30 frames)
      const kbFilter = PRIMITIVE_REGISTRY.ken_burns(
        { zoom_end: 1.12 },
        { width: 360, height: 640, fps: 30, durationSec: 1.0 }
      );
      const kbOut = path.join(dir, "ken_burns.mp4");
      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-i",
          srcImg,
          "-vf",
          `${kbFilter},format=yuv420p`,
          "-frames:v",
          "30",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          kbOut,
        ],
        dir
      );
      const kbInfo = await probeStreamInfo(kbOut);
      expect(kbInfo.nbFrames).toBe(30);

      // Speed ramp primitive
      const srChain = buildSpeedRampFilterChain({
        inputLabel: "0:v",
        outputLabel: "vout",
        clipDurationSec: 1.0,
        segments: [
          { ratio: 0.5, speed: 1.0 },
          { ratio: 0.5, speed: 2.0 },
        ],
        fps: 30,
      });
      const srOut = path.join(dir, "speed_ramp.mp4");
      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-i",
          srcVid,
          "-filter_complex",
          srChain,
          "-map",
          "[vout]",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          srOut,
        ],
        dir
      );
      const srInfo = await probeStreamInfo(srOut);
      expect(srInfo.nbFrames).toBeGreaterThanOrEqual(20);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }, 45000);

  it("escapes drawtext strings and builds audio loudnorm + sidechain strings cleanly", () => {
    expect(escapeDrawtextText("100% Fresh: 'Espresso'\\Pour")).toBe(
      "100\\% Fresh\\: \\'Espresso\\'\\\\Pour"
    );

    const grade = buildGradeFilterFragment({
      preset: "warm-cafe",
      lut_cube: null,
      eq: { contrast: 1.08, saturation: 1.12, brightness: 0 },
      vignette: true,
      grain_strength: 4,
    });
    expect(grade).toContain("colorbalance=");
    expect(grade).toContain("vignette=");
    expect(grade).toContain("noise=alls=4:allf=t");

    const audioGraph = buildAudioMixGraph({
      musicInputIndex: 1,
      voiceInputIndex: 2,
      totalDurationSec: 12,
      musicRules: {
        allow_custom_audio: true,
        fallback_builtin_track: "indie-groove",
        loudnorm_lufs: -14,
        fade_in_sec: 0.2,
        fade_out_sec: 1.0,
        duck_under_voiceover_db: -10,
        export_sound_marker_when_muted: true,
      },
    });
    expect(audioGraph).toContain("loudnorm=I=-14");
    expect(audioGraph).toContain("sidechaincompress=");
  });

  it("compiles a full Recipe JSON via -filter_complex_script into a 1080x1920 MP4", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "compile-e2e-"));
    try {
      process.env.REEL_ENCODE_PRESET = "ultrafast";
      const recipe = await loadRecipeFromFile(
        path.resolve(process.cwd(), "recipes", "beat-drop-montage-v1.json")
      );
      const shortRecipe = {
        ...recipe,
        duration: { min_sec: 4, max_sec: 8, target_sec: 4.5 },
      };

      const clipA = path.join(dir, "espresso_pour.mp4");
      const clipB = path.join(dir, "cafe_seating.mp4");
      const audioWav = path.join(dir, "beat.wav");
      const outMp4 = path.join(dir, "final-reel.mp4");

      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=size=360x640:rate=30:duration=3",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          clipA,
        ],
        dir
      );
      await runFfmpegCommand(
        [
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "mandelbrot=size=360x640:rate=30",
          "-t",
          "3",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          clipB,
        ],
        dir
      );
      await fs.writeFile(audioWav, synthesizeCafeTrackWav("indie-groove", 6));

      const scored = await scoreMediaAssets([clipA, clipB]);
      const blueprint = planReelFromRecipe({
        recipe: shortRecipe,
        assets: scored,
        brandName: "@nodoubtcafe",
        bpm: 120,
        spikesSec: [1.5, 3.0],
      });

      const result = await compileAndRenderRecipe({
        workDir: dir,
        recipe: shortRecipe,
        blueprint,
        audioPath: audioWav,
        outputPath: outMp4,
      });

      expect(result.filterGraphText).toContain("ass=captions.ass");
      expect(result.filterGraphText).toContain("loudnorm=");
      const stat = await fs.stat(outMp4);
      expect(stat.size).toBeGreaterThan(20000);

      const info = await probeStreamInfo(outMp4);
      expect(info.width).toBe(1080);
      expect(info.height).toBe(1920);
      expect(info.hasAudio).toBe(true);

      // Also test dual-layer hero circle overlay + switching background (velocity-action-edit-v1)
      const velRecipe = await loadRecipeFromFile(
        path.resolve(process.cwd(), "recipes", "velocity-action-edit-v1.json")
      );
      const shortVel = {
        ...velRecipe,
        duration: { min_sec: 4, max_sec: 8, target_sec: 4.5 },
      };
      const velBlueprint = planReelFromRecipe({
        recipe: shortVel,
        assets: scored,
        brandName: "@nodoubtcafe",
        bpm: 120,
        spikesSec: [1.5, 3.0],
      });
      const velOut = path.join(dir, "velocity-dual.mp4");
      const velRes = await compileAndRenderRecipe({
        workDir: path.join(dir, "vel-work"),
        recipe: shortVel,
        blueprint: velBlueprint,
        audioPath: audioWav,
        outputPath: velOut,
      });
      expect(velRes.filterGraphText).toContain("colorbalance=");
      const velInfo = await probeStreamInfo(velOut);
      expect(velInfo.width).toBe(1080);
      expect(velInfo.height).toBe(1920);
    } finally {
      delete process.env.REEL_ENCODE_PRESET;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60000);
});
