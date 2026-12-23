const { contextBridge, ipcRenderer } = require("electron");
const pkg = require("./package.json");

contextBridge.exposeInMainWorld("reelDesktop", {
  isDesktop: true,
  appVersion: pkg.version,
  pickMediaFiles: () => ipcRenderer.invoke("reel:pick-media-files"),
  pickMediaFolder: () => ipcRenderer.invoke("reel:pick-media-folder"),
  pickFolderPath: () => ipcRenderer.invoke("reel:pick-folder-path"),
  pickAudioFile: () => ipcRenderer.invoke("reel:pick-audio-file"),
  renderLocalReel: (payload) => ipcRenderer.invoke("reel:render-local", payload),
  googleSignIn: (opts) => ipcRenderer.invoke("reel:google-sign-in", opts),
  onUpdateStatus: (callback) => {
    ipcRenderer.on("reel:update-status", (_event, message) => callback(message));
  },
});
