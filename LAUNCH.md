# Commercial Launch Checklist (`reel_renerator`)

Follow these 4 steps to deploy your Cloud Control Plane, publish your Shared Template Inventory, package the Desktop installer, and onboard paying creators.

---

## Step 1 — Deploy the Cloud Server (Brain & Admin)
Deploy `reel_renerator/` to **Railway**, **Render**, **Fly.io**, or a **VPS** using the included `Dockerfile` (which bundles FFmpeg 8.0.1 + fonts).

Set these environment variables on your host:
- `ADMIN_CONTROL_SECRET=<strong-random-secret>` *(required so only you & your mate can access `/admin` and publish/delete templates)*
- `OPENAI_API_KEY=<optional>` *(only if using Whisper speech caption timing)*

> Mount a persistent volume at `/app/storage` and `/app/recipes` if using Railway/Render/Fly so `control-db.json`, `user-blueprints.json`, and `previews/` persist across redeploys.

---

## Step 2 — Publish Your Shared Template Inventory
1. Open `https://your-domain.com/admin` and enter your `ADMIN_CONTROL_SECRET`.
2. Under **Shared Template Inventory**, upload reference reels (`.mp4`/`.mov`), pick a Vibe, and click **Publish**.
3. Every template you and your mate publish becomes immediately available to all logged-in creators.

---

## Step 3 — Build & Share the Desktop App (`.exe` / `.dmg`)
1. Edit `desktop/config.json` and set your live server URL:
   ```json
   {
     "cloudUrl": "https://your-domain.com"
   }
   ```
2. Build the installer:
   ```powershell
   cd desktop
   npm install
   npm run dist:win   # Windows .exe (or npm run dist:mac for macOS .dmg)
   ```
3. Upload the generated installer from `desktop/dist/` to **GitHub Releases** (`Shivanshdarji/reelgenerator`). `electron-updater` will auto-update future releases.

---

## Step 4 — Onboard Paying Customers
1. In `https://your-domain.com/admin` → **Issue New Creator License**:
   - Enter Name, Email, Login Password, Plan, Monthly Render Limit, and Max Devices.
2. Send your customer:
   - The Desktop App download link (from GitHub Releases) or Web URL (`https://your-domain.com`).
   - Their **Email + Password** (and/or `APPDICE-...` License Key).
3. Use `/admin` anytime to **Pause / Revoke** access instantly, top up quotas, reset bound devices, or raise `minSupportedVersion` (`426 Upgrade Required`) to force an app update.
