export type VibeId = "chill" | "energy" | "story" | "reveal";

export interface VibeDefinition {
  id: VibeId;
  label: string;
  subtitle: string;
  accent: string;
}

export const VIBE_CATALOG: VibeDefinition[] = [
  {
    id: "chill",
    label: "Chill & Aesthetic",
    subtitle: "Warm film tones, smooth slow-mo ramps, and relaxed photo dumps",
    accent: "#10B981",
  },
  {
    id: "energy",
    label: "Beat-Drop & High Energy",
    subtitle: "Fast beat-locked cuts, whip zooms, flash transitions, and velocity edits",
    accent: "#F59E0B",
  },
  {
    id: "story",
    label: "POV & Storytelling",
    subtitle: "Day-in-my-life pacing, timed captions, and numbered listicles",
    accent: "#38BDF8",
  },
  {
    id: "reveal",
    label: "Hooks & Reveals",
    subtitle: "Before/after transformations and wait-for-it payoff builds",
    accent: "#A855F7",
  },
];

export interface RecipeVibeMeta {
  vibeId: VibeId;
  tagline: string;
  recommendedClips: string;
  paceLabel: string;
}

const RECIPE_VIBE_META: Record<string, RecipeVibeMeta> = {
  "aesthetic-sound-driven-v1": {
    vibeId: "chill",
    tagline: "Sound-driven calm cuts with soft film grain & warm highlights",
    recommendedClips: "4–8 clips or photos",
    paceLabel: "Smooth · 1.4s–2.2s",
  },
  "cinematic-slowmo-speed-ramp-v1": {
    vibeId: "chill",
    tagline: "Dramatic slow-motion glides with smooth speed ramps",
    recommendedClips: "3–6 video clips",
    paceLabel: "Cinematic · Slow-Mo",
  },
  "photo-dump-carousel-v1": {
    vibeId: "chill",
    tagline: "Ken Burns motion on stills + clean sticker-style captions",
    recommendedClips: "5–12 photos",
    paceLabel: "Relaxed · 1.2s",
  },
  "beat-drop-montage-v1": {
    vibeId: "energy",
    tagline: "Tight build-up cuts snapping hard on the main beat drop",
    recommendedClips: "5–10 clips",
    paceLabel: "Beat-Locked · Fast",
  },
  "velocity-action-edit-v1": {
    vibeId: "energy",
    tagline: "High-impact velocity ramps, punch-ins, and flash accents",
    recommendedClips: "5–9 action clips",
    paceLabel: "Velocity · Punchy",
  },
  "reel1-speed-ramp-drop-v1": {
    vibeId: "energy",
    tagline: "Reference speed-ramp drop template synced to any new track",
    recommendedClips: "5–8 clips",
    paceLabel: "Speed-Ramp Drop",
  },
  "match-cut-showcase-v1": {
    vibeId: "energy",
    tagline: "Transition-heavy whip & zoom showcase between scenes",
    recommendedClips: "4–8 clips",
    paceLabel: "Transition Showcase",
  },
  "pov-day-in-my-life-v1": {
    vibeId: "story",
    tagline: "Casual POV diary cuts with clean timed on-screen hooks",
    recommendedClips: "5–10 clips",
    paceLabel: "Narrative · 1.5s",
  },
  "voiceover-storytime-v1": {
    vibeId: "story",
    tagline: "Clean b-roll pacing with high-contrast word-by-word captions",
    recommendedClips: "4–8 clips",
    paceLabel: "Storytime · Clear",
  },
  "numbered-listicle-v1": {
    vibeId: "story",
    tagline: "Structured 1-2-3 spot/tip countdown with punchy transitions",
    recommendedClips: "3–6 clips",
    paceLabel: "Listicle · Structured",
  },
  "before-after-reveal-v1": {
    vibeId: "reveal",
    tagline: "Tension build-up into a crisp high-contrast after reveal",
    recommendedClips: "2–5 clips",
    paceLabel: "Reveal · Impact",
  },
  "wait-for-it-payoff-v1": {
    vibeId: "reveal",
    tagline: "Hook buildup that actually delivers the payoff on the drop",
    recommendedClips: "4–7 clips",
    paceLabel: "Payoff · Drop",
  },
};

export function getRecipeVibeMeta(recipeId: string): RecipeVibeMeta {
  return (
    RECIPE_VIBE_META[recipeId] ?? {
      vibeId: "energy",
      tagline: "Automated beat-synced 9:16 template",
      recommendedClips: "4–8 clips",
      paceLabel: "Auto-Paced",
    }
  );
}
