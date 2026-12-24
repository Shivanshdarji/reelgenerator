# AppDice Reel Studio (Standalone Creator SaaS & API)
# AppDice Reel Studio (`reel_renerator`)

Turn raw videos, photos, and music into **1080×1920 beat-synced Reels** with motion graphics, split-screen layouts, and karaoke captions.
Automated **9:16 AI Reel Generator** built with **Next.js 15**, **TypeScript**, **FFmpeg**, and an **Electron Desktop wrapper** (`desktop/`).

## Features Included
- **7 Editorial Reel Formats**: `split-triptych`, `kinetic-hook`, `split-duo`, `polaroid-collage`, `punchy`, `smooth`, `mixed`
- **Real Audio Beat-Sync**: Detects BPM & audio transient spikes via `ffmpeg` PCM analysis and aligns cuts to the beat
- **Word-by-Word Karaoke Captions**: Optional OpenAI Whisper (`OPENAI_API_KEY`) lyric/speech timing + stylized ASS subtitles
- **Built-in Royalty-Free Audio**: Synthesizes beat-locked WAV tracks (`lofi-morning`, `indie-groove`, `evening-chill`) on demand
- **Sequential Server Queue**: Renders 1 reel at a time so low-cost servers (Railway, Render, Fly.io, 1–2 GB RAM VPS) never crash
- **Commercial REST API**: Protect `POST /api/render` with `CREATOR_API_KEYS` when selling API access
It uses a **Cloud Brain + Local Muscle** architecture:
- **Cloud Brain (this Next.js server):** Handles license authentication, kill-switches, monthly render quotas, device locks, version gates, protected JSON recipes, and smart shot-selection planning.
- **Local Muscle (Electron Desktop App or Server Queue):** Processes **20 GB+ 4K raw footage** directly on the creator's PC/Mac using FFmpeg demux pre-seek (`-ss` / `-t` before `-i`) — zero 20 GB uploads and zero cloud GPU costs.

## Quick Start
---

```bash
## End-to-End User Flow

```text
1. Auth Gate (/ or Desktop App)
   └─ Creator enters APPDICE-... license key -> POST /api/control/verify
      (Checks ACTIVE status, maxDevices, & minSupportedVersion — 0 quota used)
         │
         ▼
2. Vibe & Template Gallery
   └─ Creator picks a Vibe (Chill, Beat-Drop, POV/Story, Hooks/Reveals)
      and previews looping 9:16 cover reels (/api/previews/<recipeId>)
         │
         ▼
3. Input Clips or Whole Folder + Music
   └─ Desktop: picks individual files or scans an entire folder locally (ffprobe)
      Web: uploads clips (or folder) + custom MP3/WAV/M4A or built-in track
         │
         ▼
4. Authorize & Render
   └─ Desktop sends ~5 KB metadata -> POST /api/control/authorize
      Server deducts 1 quota credit, picks best non-repeating shots, returns blueprint
      Desktop renders 1080x1920 MP4 locally -> saves to Videos/AppDice-Reels/
      Desktop reports completion/failure -> POST /api/control/telemetry
```

---

## Project Structure

```text
reel_renerator/
├── recipes/                      # Versioned JSON reel templates (edit/add trends here)
├── desktop/                      # Electron Desktop App (20GB+ local compute & auto-updater)
│   ├── main.js                   # Native file/folder pickers, ffprobe, local FFmpeg render, autoUpdater
│   ├── preload.js                # Exposes window.reelDesktop bridge to the UI
│   └── package.json              # electron-builder config (GitHub Releases)
├── src/
│   ├── app/
│   │   ├── page.tsx              # Main Studio entry (CreatorStudio)
│   │   ├── admin/page.tsx        # Owner Admin Control Dashboard (/admin)
│   │   └── api/
│   │       ├── tracks/route.ts             # Lists vibes, enriched recipes, built-in tracks, plans
│   │       ├── previews/[recipeId]/route.ts# Streams cover preview MP4s from storage/previews/
│   │       ├── render/route.ts             # Web/API render endpoint (sequential queue)
│   │       ├── control/verify/route.ts     # Auth Gate session check (no quota deduction)
│   │       ├── control/authorize/route.ts  # Consumes 1 credit + returns protected blueprint
│   │       ├── control/telemetry/route.ts  # Logs COMPLETED / FAILED desktop renders
│   │       └── admin/users/route.ts        # Issue keys, Pause/Revoke, quotas, version gate
│   ├── components/
│   │   ├── CreatorStudio.tsx     # Auth Gate -> Vibe Gallery -> Template Editor UI
│   │   └── AdminControlPanel.tsx # Owner Control Plane UI (/admin)
│   └── engine/
│       ├── control-store.ts      # License DB (storage/control-db.json), kill-switch, quotas, semver gate
│       ├── vibe-catalog.ts       # Maps recipe IDs to Vibes, taglines, & pace badges
│       ├── recipe-loader.ts      # Loads & validates recipes/*.json with Zod
│       ├── recipe-schema.ts      # Strict JSON recipe schema
│       ├── smart-planner.ts      # Picks non-repeating shots, hook slot, & beat cuts
│       ├── media-scorer.ts       # Sharpness, motion, orientation, & dHash duplicate detection
│       ├── normalizer.ts         # 9:16 normalization, 30fps CFR, HDR->SDR, demux -ss pre-seek
│       ├── primitives.ts         # Registered FFmpeg filtergraph primitives
│       └── recipe-compiler.ts    # Compiles Recipe + Blueprint -> -filter_complex_script -> MP4
├── storage/                      # Runtime storage (gitignored: control-db.json, previews/, renders/)
└── tests/                        # Vitest unit & integration test suites
```

---

## Prerequisites

- **Node.js 20+**
- **FFmpeg & FFprobe** installed and available on `PATH` (tested with FFmpeg 8.0.1)

---

## Quick Start (Local Development)

### 1. Start the Web App & Cloud Control Plane (Port `3001`)

```powershell
cd reel_renerator
npm install
npm run dev
```

Open `http://localhost:3001`. Requires `ffmpeg` and `ffprobe` installed on the machine.
- **Creator Studio:** `http://localhost:3001`
- **Admin Control Plane:** `http://localhost:3001/admin`

To test licensing right away:
1. Open `http://localhost:3001/admin` and click **Create License Key** (generates an `APPDICE-...` key).
2. Open `http://localhost:3001` and paste the key into the Auth Gate (or click **Continue in Web Demo Mode** in a browser).

### 2. Start the Electron Desktop App (Optional — for 20 GB+ Local Folder Compute)

Keep the Next.js server running on port `3001`, then in a second terminal:

```powershell
cd reel_renerator\desktop
npm install
$env:APPDICE_CLOUD_URL="http://localhost:3001"
npm start
```

- Finished desktop renders are saved locally to your OS **Videos/AppDice-Reels** folder.

---

## Environment Variables

Copy `.env.example` to `.env` inside `reel_renerator/`:

| Variable | Required | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | Optional | Enables AI shot picking for B-roll and OpenAI Whisper word-level caption timing |
| `FFMPEG_PATH` | Optional | Path to `ffmpeg` binary (default: `ffmpeg`) |
| `FFPROBE_PATH` | Optional | Path to `ffprobe` binary (default: `ffprobe`) |
| `CREATOR_API_KEYS` | Optional | Comma-separated API keys for external `POST /api/render` callers |
| `ADMIN_CONTROL_SECRET` | Recommended in prod | Protects `/api/admin/users` via `x-admin-secret` header (open in local dev if unset) |
| `APPDICE_CLOUD_URL` | Desktop only | Cloud server URL loaded by Electron (default: `http://localhost:3000`) |

---

## Adding New Reel Templates & Cover Previews

You can ship new reel trends from the server without rebuilding the Desktop app:

1. **Add a recipe JSON** in `recipes/<your-recipe-id>.json` following `src/engine/recipe-schema.ts`.
2. **Map its Vibe metadata** in `src/engine/vibe-catalog.ts` (`chill`, `energy`, `story`, or `reveal`).
3. **(Optional) Add a looping 9:16 cover preview video** at:
   ```text
   storage/previews/<your-recipe-id>.mp4
   ```
   The gallery automatically streams it via `GET /api/previews/<your-recipe-id>`.

---

## Scripts & Verification

```powershell
# TypeScript typecheck
npm run typecheck

# Run Cloud Control Plane tests (auth, kill-switch, quota, device lock, 426 version gate)
npx vitest run tests/control-plane.test.ts

# Run full test suite
npm test
```

---

## Deployment & App Updates

- **Server / Cloud Brain:** Deploy `reel_renerator/` using the included `Dockerfile` (Railway, Render, Fly.io, or VPS) so `ffmpeg` and `ffprobe` are bundled. Set `ADMIN_CONTROL_SECRET` before going live.
- **Desktop Installers & Auto-Updates:**
  - `desktop/package.json` is configured with `electron-builder` + `electron-updater` targeting GitHub Releases (`Shivanshdarji/reelgenerator`).
  - Run `npm run dist:win` (NSIS `.exe`) or `npm run dist:mac` (`.dmg`) inside `desktop/` and publish the release.
  - To force older desktop installs to upgrade, raise `minSupportedVersion` in `/admin` — older clients immediately receive `426 Upgrade Required`.
