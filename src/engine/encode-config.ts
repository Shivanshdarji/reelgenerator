export interface EncodeSettings {
  width: number;
  height: number;
  fps: number;
  videoCodec: "libx264";
  crf: number;
  preset: string;
  pixFmt: "yuv420p";
  audioCodec: "aac";
  audioBitrate: string;
  audioSampleRate: number;
  movflags: "+faststart";
}

export interface IntermediateEncodeSettings {
  codec: "libx264";
  crf: number;
  preset: string;
  pixFmt: "yuv420p";
}

export function getEncodeSettings(): EncodeSettings {
  const envCrf = Number(process.env.REEL_ENCODE_CRF);
  const crf =
    Number.isFinite(envCrf) && envCrf >= 14 && envCrf <= 28 ? envCrf : 19;

  return {
    width: 1080,
    height: 1920,
    fps: 30,
    videoCodec: "libx264",
    crf,
    preset: process.env.REEL_ENCODE_PRESET || "medium",
    pixFmt: "yuv420p",
    audioCodec: "aac",
    audioBitrate: "160k",
    audioSampleRate: 48000,
    movflags: "+faststart",
  };
}

// ponytail: lossless (CRF 0) intermediates prevent generation loss in multi-pass pipelines
export function getIntermediateEncodeSettings(): IntermediateEncodeSettings {
  const useLossless = process.env.REEL_LOSSLESS_INTERMEDIATES !== "false";
  return {
    codec: "libx264",
    crf: useLossless ? 0 : 6,
    preset: "ultrafast",
    pixFmt: "yuv420p",
  };
}
