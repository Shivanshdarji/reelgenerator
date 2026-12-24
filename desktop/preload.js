const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("reelDesktop", {
  isDesktop: true,
  appVersion: "1.0.0",
  pickMediaFiles: () => ipcRenderer.invoke("reel:pick-media-files"),
  pickMediaFolder: () => ipcRenderer.invoke("reel:pick-media-folder"),
  pickFolderPath: () => ipcRenderer.invoke("reel:pick-folder-path"),
  pickAudioFile: () => ipcRenderer.invoke("reel:pick-audio-file"),
  renderLocalReel: (payload) => ipcRenderer.invoke("reel:render-local", payload),
  openOutputFolder: (filePath) => ipcRenderer.invoke("reel:open-folder", filePath),
  googleSignIn: (opts) => ipcRenderer.invoke("reel:google-sign-in", opts),
  onUpdateStatus: (callback) => {
    ipcRenderer.on("reel:update-status", (_event, message) => callback(message));
  },
  onRenderProgress: (callback) => {
    ipcRenderer.on("reel:render-progress", (_event, data) => callback(data));
  },
});
