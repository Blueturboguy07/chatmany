import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { ChatmanyBridge, GateView } from "../shared/bridge";

/**
 * The window's only door to the main process: `window.chatmany`. A sandboxed
 * preload can load no file of its own, so the channel names are written out
 * here (shared/bridge.ts CHANNELS has the same list; a unit test compares
 * them). Nothing here holds or returns the publik key.
 */
const bridge: ChatmanyBridge = {
  gate: {
    get: () => ipcRenderer.invoke("gate:get"),
    signIn: () => ipcRenderer.invoke("gate:sign-in"),
    retry: () => ipcRenderer.invoke("gate:retry"),
    onChange(listener) {
      const wrapped = (_event: IpcRendererEvent, view: GateView) => listener(view);
      ipcRenderer.on("gate:changed", wrapped);
      return () => {
        ipcRenderer.removeListener("gate:changed", wrapped);
      };
    },
  },
  workspace: {
    status: (connectId) => ipcRenderer.invoke("workspace:status", connectId),
    connect: () => ipcRenderer.invoke("workspace:connect"),
    reopenConnect: () => ipcRenderer.invoke("workspace:reopen-connect"),
    connectToken: (token) => ipcRenderer.invoke("workspace:connect-token", token),
    disconnect: () => ipcRenderer.invoke("workspace:disconnect"),
    api: (path, init) => ipcRenderer.invoke("workspace:api", path, init ?? {}),
    exportCsv: (campaignId, platform) => ipcRenderer.invoke("workspace:export-csv", campaignId, platform),
    tiktokStatus: (connectId) => ipcRenderer.invoke("workspace:tiktok-status", connectId),
    tiktokConnect: () => ipcRenderer.invoke("workspace:tiktok-connect"),
    tiktokReopenConnect: () => ipcRenderer.invoke("workspace:tiktok-reopen-connect"),
    tiktokDisconnect: () => ipcRenderer.invoke("workspace:tiktok-disconnect"),
  },
  openExternal: (url) => ipcRenderer.invoke("app:open-external", url),
  copyOwnAppPrompt: () => ipcRenderer.invoke("app:copy-own-app-prompt"),
  info: { version: "0.1.7", platform: process.platform },
};

contextBridge.exposeInMainWorld("chatmany", bridge);
