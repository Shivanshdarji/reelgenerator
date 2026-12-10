# AppDice Reel Studio (Standalone Creator SaaS & API)

Turn raw videos, photos, and music into **1080×1920 beat-synced Reels** with motion graphics, split-screen layouts, and karaoke captions.

## Features Included
- **7 Editorial Reel Formats**: `split-triptych`, `kinetic-hook`, `split-duo`, `polaroid-collage`, `punchy`, `smooth`, `mixed`
- **Real Audio Beat-Sync**: Detects BPM & audio transient spikes via `ffmpeg` PCM analysis and aligns cuts to the beat
- **Word-by-Word Karaoke Captions**: Optional OpenAI Whisper (`OPENAI_API_KEY`) lyric/speech timing + stylized ASS subtitles
- **Built-in Royalty-Free Audio**: Synthesizes beat-locked WAV tracks (`lofi-morning`, `indie-groove`, `evening-chill`) on demand
- **Sequential Server Queue**: Renders 1 reel at a time so low-cost servers (Railway, Render, Fly.io, 1–2 GB RAM VPS) never crash
- **Commercial REST API**: Protect `POST /api/render` with `CREATOR_API_KEYS` when selling API access

## Quick Start

```bash
npm install
npm run dev
```

Open `http://localhost:3001`. Requires `ffmpeg` and `ffprobe` installed on the machine.
