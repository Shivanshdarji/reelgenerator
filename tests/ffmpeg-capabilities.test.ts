import { describe, expect, it } from "vitest";
import { verifyFfmpegCapabilities } from "../src/engine/ffmpeg-capabilities";

describe("Phase 1: FFmpeg capability guard", () => {
  it("verifies ffmpeg version and required filters/encoders", () => {
    const report = verifyFfmpegCapabilities(undefined, true);
    expect(report.versionLine.toLowerCase()).toContain("ffmpeg version");
    expect(report.missing).toEqual([]);
    expect(report.requiredFilters.ass).toBe(true);
    expect(report.requiredFilters.drawtext).toBe(true);
    expect(report.requiredFilters.xfade).toBe(true);
    expect(report.requiredFilters.lut3d).toBe(true);
    expect(report.requiredFilters.zscale).toBe(true);
    expect(report.requiredFilters.tonemap).toBe(true);
    expect(report.requiredFilters.loudnorm).toBe(true);
    expect(report.requiredFilters.sidechaincompress).toBe(true);
    expect(report.requiredEncoders.libx264).toBe(true);
    expect(report.requiredEncoders.aac).toBe(true);
  });

  it("fails clearly when ffmpeg binary is missing", () => {
    expect(() =>
      verifyFfmpegCapabilities("nonexistent-ffmpeg-binary-xyz", true)
    ).toThrow(/could not be executed/i);
  });
});
