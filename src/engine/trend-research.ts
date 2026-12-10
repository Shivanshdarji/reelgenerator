export interface CuratedTrendCandidate {
  id: string;
  title: string;
  officialSourceName: string;
  officialSourceUrl: string;
  lifespan: "evergreen" | "seasonal" | "flash";
  notes: string;
}

/**
 * Curated official trend pages & manually reviewed creative formats.
 * Strictly zero bulk scraping of social platforms.
 */
export const CURATED_OFFICIAL_TREND_SOURCES: CuratedTrendCandidate[] = [
  {
    id: "yt-shorts-beat-drop",
    title: "Fast 0.4s Beat-Drop Transition Montage",
    officialSourceName: "YouTube Culture & Trends",
    officialSourceUrl: "https://www.youtube.com/trends/",
    lifespan: "evergreen",
    notes: "0.4s–0.7s B-roll bursts leading into a kinetic impact drop at ~45% duration.",
  },
  {
    id: "ig-creators-photo-dump",
    title: "Monthly Photo Dump + Sticker Pill Captions",
    officialSourceName: "Instagram Creators Official",
    officialSourceUrl: "https://creators.instagram.com/",
    lifespan: "seasonal",
    notes: "Fixed 0.85s photo carousel pacing with subtle Ken Burns and punchy pill captions.",
  },
  {
    id: "tiktok-creative-before-after",
    title: "Before -> After Process Reveal",
    officialSourceName: "TikTok Creative Center (Official)",
    officialSourceUrl: "https://ads.tiktok.com/business/creativecenter/inspiration/topads/pc/en",
    lifespan: "evergreen",
    notes: "2-part setup + flash/whip transition into final reveal at 55% mark.",
  },
];
