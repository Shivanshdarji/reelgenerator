export interface BuiltinCafeTrack {
  id: "lofi-morning" | "indie-groove" | "evening-chill";
  label: string;
  bpm: number;
  mood: string;
  filename: string;
}

export const BUILTIN_CAFE_TRACKS: BuiltinCafeTrack[] = [
  {
    id: "lofi-morning",
    label: "Lo-Fi Morning Espresso (110 BPM)",
    bpm: 110,
    mood: "Warm Rhodes chords + soft boom-bap groove",
    filename: "builtin-lofi-morning.wav",
  },
  {
    id: "indie-groove",
    label: "Sunny Indie Cafe Groove (120 BPM)",
    bpm: 120,
    mood: "Upbeat sunlit keys + crisp beat transients",
    filename: "builtin-indie-groove.wav",
  },
  {
    id: "evening-chill",
    label: "Evening Acoustic Chill (96 BPM)",
    bpm: 96,
    mood: "Cozy late-evening jazz chords + gentle pulse",
    filename: "builtin-evening-chill.wav",
  },
];

export function getBuiltinCafeTrack(id: string): BuiltinCafeTrack | undefined {
  return BUILTIN_CAFE_TRACKS.find((t) => t.id === id);
}

// Deterministic pseudo-random helper for warm lo-fi hi-hat / shaker texture
function lofiNoise(sampleIdx: number): number {
  const x = Math.sin(sampleIdx * 12.9898 + 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

/**
 * Generates an original, warm, royalty-free instrumental WAV track for cafe reels
 * with real rhythmic kick/snare transients (so beat-spike detection aligns cuts).
 */
export function synthesizeCafeTrackWav(
  trackId: BuiltinCafeTrack["id"],
  durationSec = 20
): Buffer {
  const track = getBuiltinCafeTrack(trackId) ?? BUILTIN_CAFE_TRACKS[0];
  const sampleRate = 44100;
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);

  // Chord progressions in Hz (warm jazz/lo-fi voicings)
  const progressions: Record<BuiltinCafeTrack["id"], number[][]> = {
    "lofi-morning": [
      [174.61, 220.0, 261.63, 329.63], // Fmaj7
      [164.81, 196.0, 246.94, 293.66], // Em7
      [146.83, 174.61, 220.0, 261.63], // Dm7
      [130.81, 164.81, 196.0, 246.94], // Cmaj7
    ],
    "indie-groove": [
      [261.63, 329.63, 392.0, 493.88], // Cmaj7
      [196.0, 246.94, 293.66, 329.63], // G6
      [220.0, 261.63, 329.63, 392.0], // Am7
      [174.61, 220.0, 261.63, 329.63], // Fmaj7
    ],
    "evening-chill": [
      [220.0, 261.63, 329.63, 392.0], // Am7
      [146.83, 220.0, 261.63, 329.63], // D9sus
      [196.0, 246.94, 293.66, 369.99], // Gmaj7
      [130.81, 164.81, 246.94, 293.66], // Cmaj9
    ],
  };

  const chords = progressions[track.id];
  const beatDur = 60 / track.bpm;
  const barDur = beatDur * 4;

  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const barIdx = Math.floor(t / barDur) % chords.length;
    const chord = chords[barIdx];

    const beatFloat = t / beatDur;
    const beatInBar = Math.floor(beatFloat) % 4;
    const beatPhaseSec = (beatFloat - Math.floor(beatFloat)) * beatDur;
    const halfBeatFloat = t / (beatDur * 0.5);
    const halfPhaseSec = (halfBeatFloat - Math.floor(halfBeatFloat)) * (beatDur * 0.5);
    const barPhaseSec = t % barDur;

    // 1. Warm Rhodes chord pad with soft attack/decay per bar
    const chordEnv =
      Math.min(1, barPhaseSec / 0.06) * Math.exp(-barPhaseSec * 0.55);
    let keys = 0;
    for (let n = 0; n < chord.length; n += 1) {
      const f = chord[n];
      keys +=
        Math.sin(2 * Math.PI * f * t) * 0.65 +
        Math.sin(2 * Math.PI * f * 2 * t) * 0.14 * Math.exp(-barPhaseSec * 1.4);
    }
    keys = (keys / chord.length) * chordEnv * 0.42;

    // 2. Soft sub-bass root note pulsing on beats 0 & 2
    const rootFreq = chord[0] * 0.5;
    const bassHit = beatInBar === 0 || beatInBar === 2 ? 1 : 0.45;
    const bassEnv = Math.min(1, beatPhaseSec / 0.015) * Math.exp(-beatPhaseSec * 3.5);
    const bass = Math.sin(2 * Math.PI * rootFreq * t) * bassEnv * bassHit * 0.24;

    // 3. Kick drum (beats 0, 2 — plus beat 1/3 for indie-groove)
    let kick = 0;
    const isKickBeat =
      track.id === "indie-groove"
        ? true
        : beatInBar === 0 || beatInBar === 2;
    if (isKickBeat && beatPhaseSec < 0.18) {
      const kickFreq = 54 + 95 * Math.exp(-beatPhaseSec * 38);
      const kickEnv = Math.exp(-beatPhaseSec * 18);
      kick = Math.sin(2 * Math.PI * kickFreq * beatPhaseSec) * kickEnv * 0.45;
    }

    // 4. Snare / Rimshot transient on beats 1 & 3 (gives clear beat spikes)
    let snare = 0;
    if ((beatInBar === 1 || beatInBar === 3) && beatPhaseSec < 0.12) {
      const snareEnv = Math.exp(-beatPhaseSec * 34);
      snare =
        (lofiNoise(i) * 0.55 + Math.sin(2 * Math.PI * 195 * beatPhaseSec) * 0.45) *
        snareEnv *
        0.3;
    }

    // 5. Crisp brushed hi-hat on 8th notes
    let hat = 0;
    if (halfPhaseSec < 0.035) {
      const hatEnv = Math.exp(-halfPhaseSec * 90);
      hat = (lofiNoise(i) - lofiNoise(i - 1)) * 0.5 * hatEnv * 0.08;
    }

    // Global gentle fade-in (0.2s) & fade-out (0.8s)
    const masterFadeIn = Math.min(1, t / 0.2);
    const masterFadeOut = Math.min(1, Math.max(0, (durationSec - t) / 0.8));
    const sample = (keys + bass + kick + snare + hat) * masterFadeIn * masterFadeOut;
    const clamped = Math.max(-0.95, Math.min(0.95, sample));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }

  return buf;
}
