const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const http = require("node:http");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { autoUpdater } = require("electron-updater");
const engineBundle = require("./engine-bundle.cjs");

const execFileAsync = promisify(execFile);

function resolveCloudUrl() {
  if (process.env.APPDICE_CLOUD_URL) return process.env.APPDICE_CLOUD_URL;
  try {
    const cfg = require("./config.json");
    if (cfg && cfg.cloudUrl) return cfg.cloudUrl;
  } catch {
    // fallback
  }
  return "http://localhost:3001";
}

const CLOUD_API_URL = resolveCloudUrl();
const APP_VERSION = require("./package.json").version;
const MEDIA_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".jpg", ".jpeg", ".png", ".webp"]);

let mainWindow = null;

function getStableDeviceId() {
  const raw = `${os.hostname()}-${os.platform()}-${os.arch()}-${os.userInfo().username}`;
  return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 24);
}

function sendUpdateStatus(msg) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("reel:update-status", msg);
  }
}

function sendRenderProgress(progress, stage) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("reel:render-progress", { progress, stage });
  }
}

let previewPort = 47616;
function startLocalPreviewServer() {
  const outDir = path.join(app.getPath("videos"), "AppDice-Reels");
  const server = http.createServer((req, res) => {
    const rawName = decodeURIComponent((req.url || "/").split("?")[0].replace(/^\/+/, ""));
    const safeName = path.basename(rawName);
    if (!safeName || !safeName.endsWith(".mp4")) {
      res.writeHead(404);
      return res.end();
    }
    const filePath = path.join(outDir, safeName);
    fsSync.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404);
        return res.end();
      }
      const range = req.headers.range;
      res.setHeader("Access-Control-Allow-Origin", "*");
      if (range) {
        const [startStr, endStr] = range.replace(/bytes=/, "").split("-");
        const start = parseInt(startStr, 10) || 0;
        const end = endStr ? parseInt(endStr, 10) : stat.size - 1;
        res.writeHead(206, {
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
          "Content-Type": "video/mp4",
        });
        fsSync.createReadStream(filePath, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          "Content-Length": stat.size,
          "Accept-Ranges": "bytes",
          "Content-Type": "video/mp4",
        });
        fsSync.createReadStream(filePath).pipe(res);
      }
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (addr && typeof addr === "object") previewPort = addr.port;
  });
}

async function scanFolderForMedia(dirPath, collected = [], maxFiles = 30) {
  if (collected.length >= maxFiles) return collected;
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (collected.length >= maxFiles) break;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await scanFolderForMedia(full, collected, maxFiles);
    } else if (entry.isFile() && MEDIA_EXTS.has(path.extname(entry.name).toLowerCase())) {
      collected.push(full);
    }
  }
  return collected;
}

async function probeLocalMedia(filePath) {
  const stat = await fs.stat(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const isImage = [".jpg", ".jpeg", ".png", ".webp"].includes(ext);

  let durationSec = isImage ? 3.5 : 8.0;
  let width = 1080;
  let height = 1920;
  let isHdr = false;

  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=width,height,color_transfer",
      "-of",
      "json",
      filePath,
    ]);
    const parsed = JSON.parse(stdout);
    const vStream = (parsed.streams || []).find((s) => s.width && s.height);
    if (vStream) {
      width = Number(vStream.width) || width;
      height = Number(vStream.height) || height;
      const tr = String(vStream.color_transfer || "").toLowerCase();
      isHdr = tr.includes("smpte2084") || tr.includes("arib-std-b67");
    }
    if (!isImage && parsed.format?.duration) {
      durationSec = Math.max(0.5, Number(parsed.format.duration) || durationSec);
    }
  } catch {
    // Fallback defaults if ffprobe isn't in PATH during dev
  }

  return {
    filePath,
    filename: path.basename(filePath),
    originalName: path.basename(filePath),
    sizeBytes: stat.size,
    isImage,
    durationSec,
    width,
    height,
    isHdr,
    sharpnessScore: 0.85,
    motionScore: isImage ? 0.2 : 0.78,
  };
}

async function renderBlueprintLocally({ blueprint, localAudioPath, outputPath, onProgress }) {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "appdice-local-"));
  try {
    const segPaths = [];
    const slots = Array.isArray(blueprint?.slots) ? blueprint.slots : [];
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      if (!slot || typeof slot.filePath !== "string" || !slot.filePath) {
        throw new Error(`Missing filePath for slot ${i}`);
      }
      const pct = 40 + Math.round(((i + 1) / Math.max(1, slots.length)) * 48);
      onProgress?.(pct, `Rendering segment ${i + 1}/${slots.length} locally...`);
      const segPath = path.join(workDir, `seg-${i}.mp4`);
      segPaths.push(segPath);

      const dur = Math.max(0.4, Number(slot.durationSec) || 1.2);
      const inSec = Math.max(0, Number(slot.inSec) || 0);
      const args = ["-y", "-v", "error", "-threads", "2"];

      if (slot.isImage) {
        args.push("-loop", "1", "-t", dur.toFixed(3), "-i", slot.filePath);
      } else {
        if (inSec > 0) args.push("-ss", inSec.toFixed(3));
        args.push("-t", dur.toFixed(3), "-i", slot.filePath);
      }

      args.push(
        "-vf",
        "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30,setsar=1,format=yuv420p",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "20",
        segPath
      );

      await execFileAsync("ffmpeg", args);
    }

    onProgress?.(92, "Joining cuts & muxing beat-synced audio...");
    const concatFile = path.join(workDir, "concat.txt");
    await fs.writeFile(
      concatFile,
      segPaths.map((p) => `file '${p.replace(/\\/g, "/").replace(/'/g, "'\\''")}'`).join("\n"),
      "utf8"
    );

    const finalArgs = ["-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", concatFile];
    if (localAudioPath) {
      finalArgs.push("-i", localAudioPath, "-shortest", "-map", "0:v:0", "-map", "1:a:0");
    } else {
      finalArgs.push("-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-shortest");
    }
    finalArgs.push("-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", outputPath);

    await execFileAsync("ffmpeg", finalArgs);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

function setupAutoUpdater() {
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("checking-for-update", () => {
    sendUpdateStatus("Checking for app updates...");
  });
  autoUpdater.on("update-available", (info) => {
    sendUpdateStatus(`Update v${info.version} found. Downloading in background...`);
  });
  autoUpdater.on("update-downloaded", (info) => {
    sendUpdateStatus(`Update v${info.version} ready. Restart app to install.`);
  });
  autoUpdater.on("error", () => {
    // Silent fallback when offline or no GitHub Release published yet
  });

  if (app.isPackaged) {
    autoUpdater.checkForUpdatesAndNotify().catch(() => {});
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 880,
    backgroundColor: "#09090b",
    title: "AppDice Reel Studio (Desktop)",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadURL(CLOUD_API_URL);
}

app.whenReady().then(() => {
  startLocalPreviewServer();
  createWindow();
  setupAutoUpdater();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// Google sign-in via Supabase: Google blocks OAuth inside embedded windows, so open the
// system browser and catch the PKCE code on a loopback redirect. Add OAUTH_REDIRECT to
// Supabase > Auth > URL Configuration > Redirect URLs.
// ponytail: fixed port, one sign-in at a time; pick a free port if 47615 ever clashes.
const OAUTH_REDIRECT = "http://127.0.0.1:47615/callback";
let cancelPendingSignIn = null;

ipcMain.handle("reel:google-sign-in", async (_event, { supabaseUrl, codeChallenge }) => {
  const base = new URL(supabaseUrl);
  if (base.protocol !== "https:") throw new Error("Supabase URL must be https.");
  const authUrl = new URL("/auth/v1/authorize", base);
  authUrl.search = new URLSearchParams({
    provider: "google",
    redirect_to: OAUTH_REDIRECT,
    code_challenge: codeChallenge,
    code_challenge_method: "s256",
  }).toString();

  cancelPendingSignIn?.(); // a retry replaces an abandoned browser tab
  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, OAUTH_REDIRECT);
      if (url.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const authCode = url.searchParams.get("code");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" });
      res.end(
        `<body style="font-family:sans-serif;background:#09090b;color:#eee;padding:40px">` +
          (authCode
            ? "Signed in. You can close this tab and return to AppDice Reel Studio."
            : "Sign-in failed or was cancelled. Return to the app and try again.") +
          "</body>"
      );
      stop();
      authCode ? resolve(authCode) : reject(new Error("Google sign-in was cancelled."));
    });
    // Drop kept-alive sockets too, or a retry's callback can land on this stale listener.
    const stop = () => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    };
    const timer = setTimeout(() => {
      stop();
      reject(new Error("Google sign-in timed out."));
    }, 5 * 60 * 1000);
    cancelPendingSignIn = () => {
      stop();
      reject(new Error("Google sign-in restarted."));
    };
    server.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    server.listen(47615, "127.0.0.1", () => shell.openExternal(authUrl.toString()));
  }).finally(() => {
    cancelPendingSignIn = null;
  });

  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
  return code;
});

ipcMain.handle("reel:pick-media-files", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select Local Videos or Photos (4K / 20GB+ supported)",
    properties: ["openFile", "multiSelections"],
    filters: [
      {
        name: "Media Files",
        extensions: ["mp4", "mov", "webm", "mkv", "jpg", "jpeg", "png", "webp"],
      },
    ],
  });
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle("reel:pick-media-folder", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select Footage Folder (20GB+ supported with zero upload)",
    properties: ["openDirectory"],
  });
  if (result.canceled || !result.filePaths[0]) return [];
  return scanFolderForMedia(result.filePaths[0], [], 30);
});

ipcMain.handle("reel:pick-folder-path", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select Footage Folder",
    properties: ["openDirectory"],
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

ipcMain.handle("reel:pick-audio-file", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Select Custom Music Track",
    properties: ["openFile"],
    filters: [{ name: "Audio Files", extensions: ["mp3", "wav", "m4a", "aac"] }],
  });
  return result.canceled ? null : result.filePaths[0] || null;
});

ipcMain.handle("reel:open-folder", async (_event, filePath) => {
  if (typeof filePath === "string" && filePath) {
    shell.showItemInFolder(filePath);
  }
});

ipcMain.handle("reel:render-local", async (_event, payload) => {
  const deviceId = getStableDeviceId();
  const deviceLabel = `${os.hostname()} (${os.platform()})`;
  const startTime = Date.now();
  let leaseId = "";
  let recipeId = payload.recipeId || "auto";

  try {
    sendUpdateStatus("Scanning local 4K/20GB media metadata...");
    sendRenderProgress(10, "Scanning local footage folder...");
    const cleanStr = (s) => (typeof s === "string" ? s.trim().replace(/^["']+|["']+$/g, "").trim() : "");
    let targetPaths = Array.isArray(payload.localVideoPaths) ? payload.localVideoPaths : [];
    let resolvedAudioPath = cleanStr(payload.localAudioPath) || null;
    const cleanFolder = cleanStr(payload.folderPath);

    if (targetPaths.length === 0 && cleanFolder) {
      targetPaths = await scanFolderForMedia(cleanFolder, [], 30);
      if (!resolvedAudioPath) {
        const entries = await fs.readdir(cleanFolder).catch(() => []);
        const audioMatch = entries.find((f) =>
          [".mp3", ".wav", ".m4a", ".aac"].includes(path.extname(f).toLowerCase())
        );
        if (audioMatch) resolvedAudioPath = path.join(cleanFolder, audioMatch);
      }
    }

    if (targetPaths.length === 0) {
      return { ok: false, error: "No video or photo files found in the selected folder." };
    }

    let tempAudioDir = null;
    if (!resolvedAudioPath && payload.defaultAudioUrl) {
      try {
        sendRenderProgress(14, "Loading template default audio...");
        const resp = await fetch(payload.defaultAudioUrl);
        if (resp.ok) {
          tempAudioDir = await fs.mkdtemp(path.join(os.tmpdir(), "appdice-ref-audio-"));
          const refMp4 = path.join(tempAudioDir, "ref.mp4");
          const refM4a = path.join(tempAudioDir, "ref-audio.m4a");
          await fs.writeFile(refMp4, Buffer.from(await resp.arrayBuffer()));
          await execFileAsync("ffmpeg", ["-y", "-v", "error", "-i", refMp4, "-vn", "-c:a", "aac", refM4a]);
          resolvedAudioPath = refM4a;
        }
      } catch {
        // Fallback to silent/built-in if reference reel has no audio stream
      }
    }

    sendRenderProgress(18, `Scoring ${targetPaths.length} clips (sharpness, motion, HDR)...`);
    const assets = await engineBundle.scoreLocalMedia(targetPaths);

    sendRenderProgress(25, "Extracting lightweight clip previews for AI shot matching...");
    const thumbnails = await engineBundle.extractLocalThumbnails(assets).catch(() => []);

    sendRenderProgress(30, "Analyzing music beats & transient spikes...");
    const audioAnalysis = await engineBundle.analyzeLocalAudio(resolvedAudioPath).catch(() => null);

    sendUpdateStatus("Authorizing with Cloud Control Plane...");
    sendRenderProgress(35, "Authorizing license & planning blueprint...");
    const authRes = await fetch(`${CLOUD_API_URL}/api/control/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        licenseKey: payload.licenseKey,
        deviceId,
        deviceLabel,
        appVersion: APP_VERSION,
        recipeId: payload.recipeId || "auto",
        style: payload.style || "auto",
        look: payload.look || "auto",
        brandName: payload.brandName || "",
        hook: payload.hook || "",
        captions: payload.captions || "",
        cta: payload.cta || "",
        accentColor: payload.accentColor || "#10B981",
        bpm: audioAnalysis?.bpm ?? 120,
        spikesSec: audioAnalysis?.spikesSec ?? [],
        beatGridSec: audioAnalysis?.beatGridSec ?? [],
        thumbnails,
        assets,
      }),
    });

    const authData = await authRes.json();
    if (!authRes.ok || !authData.authorized) {
      if (authData.updateRequired && authData.downloadUrl) {
        sendUpdateStatus(`Update required (min v${authData.versionPolicy?.minSupportedVersion}).`);
      }
      return {
        ok: false,
        error: authData.error || `Authorization denied (${authRes.status})`,
      };
    }

    leaseId = authData.leaseId;
    recipeId = authData.recipe?.id || recipeId;

    const outDir = path.join(app.getPath("videos"), "AppDice-Reels");
    await fs.mkdir(outDir, { recursive: true });
    const outPath = path.join(outDir, `reel-${Date.now()}.mp4`);

    sendUpdateStatus("Rendering 1080x1920 MP4 locally via ReelGenerator Engine...");
    sendRenderProgress(40, "Compiling FFmpeg filtergraph & effects...");
    await engineBundle.compileAndRenderLocalReel({
      recipe: authData.recipe,
      blueprint: authData.blueprint,
      audioPath: resolvedAudioPath,
      outputPath: outPath,
      onProgress: (pct, stage) => {
        const mapped = Math.min(98, Math.max(40, Math.round(40 + (pct / 100) * 58)));
        sendRenderProgress(mapped, stage);
      },
    });
    sendRenderProgress(99, "Finalizing output & reporting telemetry...");

    await fetch(`${CLOUD_API_URL}/api/control/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        licenseKey: payload.licenseKey,
        deviceId,
        appVersion: APP_VERSION,
        leaseId,
        recipeId,
        status: "COMPLETED",
        durationSec: authData.blueprint?.totalDurationSec || 15,
        renderMs: Date.now() - startTime,
      }),
    }).catch(() => {});

    if (tempAudioDir) {
      await fs.rm(tempAudioDir, { recursive: true, force: true }).catch(() => {});
    }
    sendRenderProgress(100, "Reel generated!");
    const previewUrl = `http://127.0.0.1:${previewPort}/${encodeURIComponent(path.basename(outPath))}`;
    return {
      ok: true,
      outputPath: outPath,
      previewUrl,
      durationSec: authData.blueprint?.totalDurationSec || 15,
      cutCount: authData.blueprint?.slots?.length || 0,
      quota: authData.quota,
    };
  } catch (err) {
    if (leaseId) {
      await fetch(`${CLOUD_API_URL}/api/control/telemetry`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          licenseKey: payload.licenseKey,
          deviceId,
          appVersion: APP_VERSION,
          leaseId,
          recipeId,
          status: "FAILED",
          errorMessage: err instanceof Error ? err.message : "Local render error",
        }),
      }).catch(() => {});
    }
    const stackLine =
      err instanceof Error && err.stack ? err.stack.split("\n")[1]?.trim() : "";
    return {
      ok: false,
      error:
        err instanceof Error
          ? `${err.message}${stackLine ? ` (${stackLine})` : ""}`
          : "Local render failed",
    };
  }
});
