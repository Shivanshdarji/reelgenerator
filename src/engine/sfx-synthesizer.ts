/**
 * Procedural SFX synthesis for industrial-grade reel transitions.
 * Generates whoosh, impact, riser, and reverse-cymbal sounds as raw PCM WAV buffers.
 * Zero external dependencies — pure math.
 */

const SAMPLE_RATE = 44100;

function writeWavHeader(buf: Buffer, numSamples: number): void {
  const dataSize = numSamples * 2;
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
}

function noise(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

/**
 * Directional whoosh — filtered noise sweep with velocity envelope.
 * Used on cut transitions to carry kinetic energy across edits.
 */
export function synthesizeWhoosh(
  durationSec = 0.28,
  variant: "left" | "right" | "up" = "left"
): Buffer {
  const numSamples = Math.floor(durationSec * SAMPLE_RATE);
  const buf = Buffer.alloc(44 + numSamples * 2);
  writeWavHeader(buf, numSamples);

  const freqStart = variant === "up" ? 200 : 800;
  const freqEnd = variant === "up" ? 2200 : 150;

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    const p = t / durationSec;

    // Hanning-ish envelope peaking at 40%
    const env = Math.sin(Math.PI * p) * (p < 0.4 ? p / 0.4 : 1) * 0.7;

    // Swept bandpass noise
    const freq = freqStart + (freqEnd - freqStart) * p;
    const n = noise(i) * 0.6 + noise(i + 1000) * 0.4;
    const bp = n * Math.sin(2 * Math.PI * freq * t);

    // Add subtle tonal sweep for directionality
    const tone = Math.sin(2 * Math.PI * (freq * 0.5) * t) * 0.15;

    const sample = (bp + tone) * env;
    const clamped = Math.max(-0.95, Math.min(0.95, sample));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * Percussive impact hit — transient thump + noise burst.
 * Layered on beat-drop cuts for punch.
 */
export function synthesizeImpact(
  durationSec = 0.18,
  variant: "hard" | "soft" | "sub" = "hard"
): Buffer {
  const numSamples = Math.floor(durationSec * SAMPLE_RATE);
  const buf = Buffer.alloc(44 + numSamples * 2);
  writeWavHeader(buf, numSamples);

  const bodyFreq = variant === "sub" ? 38 : variant === "hard" ? 55 : 48;
  const noiseAmt = variant === "hard" ? 0.5 : variant === "soft" ? 0.2 : 0.1;
  const bodyAmt = variant === "sub" ? 0.8 : 0.6;

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;

    // Sub-bass body with pitch drop
    const freq = bodyFreq + 180 * Math.exp(-t * 45);
    const body = Math.sin(2 * Math.PI * freq * t) * Math.exp(-t * 14) * bodyAmt;

    // Noise transient (first 30ms)
    const noiseEnv = t < 0.03 ? Math.exp(-t * 80) : 0;
    const noiseSig = noise(i) * noiseEnv * noiseAmt;

    // Click transient (first 2ms)
    const click = t < 0.002 ? (1 - t / 0.002) * 0.4 : 0;

    const sample = body + noiseSig + click;
    const clamped = Math.max(-0.95, Math.min(0.95, sample));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * Tension riser — ascending filtered noise building to a peak.
 * Used before beat drops to build anticipation.
 */
export function synthesizeRiser(durationSec = 1.5): Buffer {
  const numSamples = Math.floor(durationSec * SAMPLE_RATE);
  const buf = Buffer.alloc(44 + numSamples * 2);
  writeWavHeader(buf, numSamples);

  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    const p = t / durationSec;

    // Exponential volume build
    const env = p * p * 0.6;

    // Rising tone (100Hz -> 2kHz)
    const freq = 100 + 1900 * p * p;
    const tone = Math.sin(2 * Math.PI * freq * t) * 0.4;

    // Rising noise band
    const n = noise(i) * 0.3;
    const bp = n * Math.sin(2 * Math.PI * freq * 0.7 * t);

    // Subtle 16th-note pulse for rhythmic tension
    const pulseRate = 8 + 16 * p;
    const pulse = 0.7 + 0.3 * Math.sin(2 * Math.PI * pulseRate * t);

    const sample = (tone + bp) * env * pulse;
    const clamped = Math.max(-0.95, Math.min(0.95, sample));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

/**
 * Reverse cymbal swell — noise with rising high-pass character.
 * Classic pre-drop buildup element.
 */
export function synthesizeReverseCymbal(durationSec = 1.0): Buffer {
  const numSamples = Math.floor(durationSec * SAMPLE_RATE);
  const buf = Buffer.alloc(44 + numSamples * 2);
  writeWavHeader(buf, numSamples);

  let lp = 0;
  for (let i = 0; i < numSamples; i++) {
    const t = i / SAMPLE_RATE;
    const p = t / durationSec;

    // Volume envelope: exponential rise
    const env = Math.pow(p, 2.5) * 0.55;

    // Multiple noise layers for metallic shimmer
    const n1 = noise(i);
    const n2 = noise(i * 3 + 7777);
    const raw = n1 * 0.6 + n2 * 0.4;

    // Rising high-pass via simple 1-pole filter
    const alpha = 0.02 + 0.15 * p;
    lp += alpha * (raw - lp);
    const hp = raw - lp;

    const sample = hp * env;
    const clamped = Math.max(-0.95, Math.min(0.95, sample));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  return buf;
}

export type SfxType = "whoosh" | "impact" | "riser" | "reverse-cymbal";

export interface SfxEvent {
  type: SfxType;
  timestampSec: number;
  durationSec: number;
  variant?: string;
  gainDb?: number;
}

/**
 * Plans SFX events from beat analysis and recipe structure.
 * Maps beat spikes to impacts, transitions to whooshes, pre-drop zones to risers.
 */
export function planSfxEvents(params: {
  totalDurationSec: number;
  cutTimingsSec: number[];
  spikesSec?: number[];
  dropTimestampSec?: number;
  bpm?: number;
}): SfxEvent[] {
  const events: SfxEvent[] = [];
  const { cutTimingsSec, spikesSec, dropTimestampSec, totalDurationSec } = params;

  // Whoosh on every cut transition (alternating left/right)
  for (let i = 1; i < cutTimingsSec.length - 1; i++) {
    const t = cutTimingsSec[i];
    if (t > 0.2 && t < totalDurationSec - 0.3) {
      events.push({
        type: "whoosh",
        timestampSec: Math.max(0, t - 0.14),
        durationSec: 0.28,
        variant: i % 2 === 0 ? "left" : "right",
        gainDb: -8,
      });
    }
  }

  // Impact on strong beat spikes (every other to avoid overload)
  if (spikesSec) {
    const strongSpikes = spikesSec.filter((_, idx) => idx % 2 === 0);
    for (const spike of strongSpikes) {
      if (spike > 0.5 && spike < totalDurationSec - 0.5) {
        events.push({
          type: "impact",
          timestampSec: spike,
          durationSec: 0.18,
          variant: "soft",
          gainDb: -12,
        });
      }
    }
  }

  // Riser before the drop point
  if (dropTimestampSec && dropTimestampSec > 2.0) {
    const riserDuration = Math.min(2.0, dropTimestampSec * 0.3);
    events.push({
      type: "riser",
      timestampSec: dropTimestampSec - riserDuration,
      durationSec: riserDuration,
      gainDb: -10,
    });

    // Hard impact at the drop
    events.push({
      type: "impact",
      timestampSec: dropTimestampSec,
      durationSec: 0.22,
      variant: "hard",
      gainDb: -6,
    });
  }

  // Reverse cymbal swell before final CTA section
  if (totalDurationSec > 8) {
    const ctaStart = totalDurationSec * 0.78;
    events.push({
      type: "reverse-cymbal",
      timestampSec: Math.max(2, ctaStart - 1.0),
      durationSec: 1.0,
      gainDb: -14,
    });
  }

  return events;
}

/**
 * Synthesizes an SFX event into a WAV buffer.
 */
export function synthesizeSfxEvent(event: SfxEvent): Buffer {
  switch (event.type) {
    case "whoosh":
      return synthesizeWhoosh(
        event.durationSec,
        (event.variant as "left" | "right" | "up") ?? "left"
      );
    case "impact":
      return synthesizeImpact(
        event.durationSec,
        (event.variant as "hard" | "soft" | "sub") ?? "hard"
      );
    case "riser":
      return synthesizeRiser(event.durationSec);
    case "reverse-cymbal":
      return synthesizeReverseCymbal(event.durationSec);
  }
}
