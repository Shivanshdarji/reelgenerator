# AppDice Reel Studio — Desktop App (Cloud Brain + Local 20GB+ Compute)

## How It Works
1. **Zero 20GB Uploads**: Creators pick 4K / 20GB+ videos directly from their local drive via native Electron file picker. FFmpeg demux-seeks (`-ss` + `-t` before `-i`) only the needed clip segments and renders on the creator's own CPU/GPU.
2. **100% Owner Control**: Before every render, the Desktop App calls `POST /api/control/authorize` with the creator's `licenseKey`, `deviceId`, `appVersion`, and ~5 KB of clip metadata.
   - If you **Pause** or **Revoke** their license in `/admin`, their next render is blocked immediately (`403`).
   - Monthly render limits (`monthlyLimit`) and max bound PCs (`maxDevices`) are enforced server-side.
   - All render completions/failures are logged in `/admin` via `POST /api/control/telemetry`.
3. **Instant Recipe Updates + Auto App Updates**:
   - **New Reel Templates / Recipes**: Updated on your server — desktop users receive new recipes automatically on their next render with **zero app reinstall**.
   - **Desktop App Binary Updates**: Built with `electron-updater` against GitHub Releases (`Shivanshdarji/reelgenerator`). Bump `desktop/package.json` version, run `npm run dist:win` / `dist:mac`, publish the GitHub Release, and set `minSupportedVersion` in `/admin` to force older clients (`426 Upgrade Required`) to update.

## Running Locally
```bash
cd desktop
npm install
APPDICE_CLOUD_URL=http://localhost:3000 npm start
```
