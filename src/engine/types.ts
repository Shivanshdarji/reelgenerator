import type { ColorLook, MotionStyle } from "./motion-planner";

export interface ReelScene {
  order: number;
  durationSec: number;
  visualCue: string;
  onScreenText: string;
}

export interface CreatorReelScript {
  hook: string;
  scenes: ReelScene[];
  onScreenText: string[];
  cta: string;
  audioSuggestion?: string | null;
  triptychLabels?: Array<{ category: string; subtitle: string }> | null;
}

export type RenderJobStatus = "QUEUED" | "PROCESSING" | "COMPLETED" | "FAILED";

export interface CreatorRenderJob {
  id: string;
  status: RenderJobStatus;
  progress: number;
  stage: string;
  brandName: string;
  recipeId?: string;
  style: MotionStyle | "auto";
  look: ColorLook | "auto";
  seed: number;
  durationSec?: number;
  cutCount?: number;
  bpm?: number | null;
  spikeSynced?: boolean;
  outputFile?: string;
  errorMessage?: string;
  createdAt: string;
  completedAt?: string;
}

export interface CreatorPlan {
  id: "free" | "pro" | "agency";
  name: string;
  priceInr: number;
  priceUsd: number;
  monthlyRenders: number;
  tagline: string;
  features: string[];
}

export const CREATOR_PLANS: CreatorPlan[] = [
  {
    id: "free",
    name: "Starter Creator",
    priceInr: 0,
    priceUsd: 0,
    monthlyRenders: 5,
    tagline: "Test the 9:16 beat-sync engine with built-in cafe & creator audio.",
    features: [
      "5 HD 1080×1920 MP4 renders / month",
      "All 7 motion templates (Triptych, Kinetic Hook, Polaroid)",
      "Auto beat-spike cut alignment",
    ],
  },
  {
    id: "pro",
    name: "Pro Creator",
    priceInr: 999,
    priceUsd: 12,
    monthlyRenders: 100,
    tagline: "For daily Reels, Shorts & TikTok creators shipping high-retention edits.",
    features: [
      "100 HD 1080×1920 MP4 renders / month",
      "Custom MP3/WAV/M4A music + Whisper lyric/speech captions",
      "Unlimited 1-click seed remixing & 5 color looks",
      "No watermark + priority render queue",
    ],
  },
  {
    id: "agency",
    name: "Agency & SaaS API",
    priceInr: 2999,
    priceUsd: 39,
    monthlyRenders: 500,
    tagline: "White-label REST API (`POST /api/render`) for teams & client portals.",
    features: [
      "500 HD 1080×1920 MP4 renders / month",
      "REST API access for automated creator workflows",
      "Custom brand accents, fonts & batch rendering",
    ],
  },
];
