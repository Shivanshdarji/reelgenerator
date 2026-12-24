import fs from "node:fs/promises";
import path from "node:path";
import { runFfmpegCommand } from "./normalizer";

/** Real sound from the footage (room, applause, chatter), laid under the music of a clean edit. */

const RATE = 48000;
const CHANNELS = 2;
/** Neighbouring shots overlap by this much either side of the cut, so the room changes without a click. */
const OVERLAP_SEC = 0.12;
/** A silent room stays quiet instead of being pumped up into hiss. */
const MAX_BOOST_DB = 10;

export const AMBIENCE_INPUT_ARGS = ["-f", "s16le", "-ar", String(RATE), "-ac", String(CHANNELS)];

export interface AmbienceCut {
  /** Interleaved stereo; the first sample belongs at startSec on the reel */
  samples: Int16Array;
  startSec: number;
  fadeInSec: number;
  fadeOutSec: number;
}

const toGain = (db: number) => Math.pow(10, db / 20);

/** Levels every cut to the same loudness and sums them on the reel's own timeline. */
export function mixAmbience(cuts: AmbienceCut[], totalSec: number, targetDb: number): Int16Array {
  const out = new Float32Array(Math.round(totalSec * RATE) * CHANNELS);
  // Claps and laughs may stand out from the room, but never by more than this
  const ceiling = 32767 * toGain(targetDb + 14);
  for (const cut of cuts) {
    const frames = Math.floor(cut.samples.length / CHANNELS);
    if (frames === 0) continue;
    let sq = 0;
    for (let i = 0; i < cut.samples.length; i++) sq += cut.samples[i] * cut.samples[i];
    const rms = Math.sqrt(sq / cut.samples.length) / 32768;
    if (rms < 1e-5) continue;
    const gain = Math.min(toGain(MAX_BOOST_DB), toGain(targetDb) / rms);
    const at = Math.round(cut.startSec * RATE);
    const fadeIn = Math.max(1, cut.fadeInSec * RATE);
    const fadeOut = Math.max(1, cut.fadeOutSec * RATE);
    for (let f = 0; f < frames; f++) {
      const o = (at + f) * CHANNELS;
      if (o < 0 || o >= out.length) continue;
      const env = Math.min(1, f / fadeIn, (frames - 1 - f) / fadeOut) * gain;
      for (let c = 0; c < CHANNELS; c++) {
        out[o + c] += ceiling * Math.tanh((cut.samples[f * CHANNELS + c] * env) / ceiling);
      }
    }
  }
  return Int16Array.from(out, (x) => Math.max(-32768, Math.min(32767, Math.round(x))));
}

/**
 * Pulls the original sound of every video cut and writes one raw PCM bed as long as the reel.
 * Returns the file name inside workDir, or null when no clip has usable sound.
 */
export async function buildAmbienceBed(params: {
  workDir: string;
  cuts: Array<{ filePath: string; isImage: boolean; inSec: number; startSec: number; durationSec: number }>;
  totalSec: number;
  targetDb: number;
  fadeOutSec: number;
}): Promise<string | null> {
  const { workDir, cuts, totalSec } = params;
  const loaded = await Promise.all(
    cuts.map(async (cut, i): Promise<AmbienceCut | null> => {
      if (cut.isImage) return null;
      const last = i === cuts.length - 1;
      const lead = i === 0 ? 0 : Math.min(OVERLAP_SEC, cut.inSec);
      const file = `amb-${i}.pcm`;
      try {
        await runFfmpegCommand(
          [
            "-y", "-v", "error", "-threads", "1",
            "-ss", (cut.inSec - lead).toFixed(3),
            "-t", (lead + cut.durationSec + (last ? 0 : OVERLAP_SEC)).toFixed(3),
            "-i", cut.filePath,
            // Handling rumble and wind live below the voices
            "-vn", "-af", "highpass=f=110",
            ...AMBIENCE_INPUT_ARGS, file,
          ],
          workDir
        );
        const raw = await fs.readFile(path.join(workDir, file));
        return {
          samples: new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length - (raw.length % 4))),
          startSec: cut.startSec - lead,
          fadeInSec: i === 0 ? 0.05 : lead * 2,
          fadeOutSec: last ? params.fadeOutSec : OVERLAP_SEC * 2,
        };
      } catch {
        return null; // clip recorded without sound
      }
    })
  );
  const usable = loaded.filter((c): c is AmbienceCut => c !== null && c.samples.length > 0);
  const bed = mixAmbience(usable, totalSec, params.targetDb);
  if (!bed.some((x) => x !== 0)) return null;
  await fs.writeFile(path.join(workDir, "ambience.pcm"), Buffer.from(bed.buffer));
  return "ambience.pcm";
}
