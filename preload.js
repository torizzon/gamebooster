'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Superfície mínima e explícita exposta ao frontend.
// O renderer NUNCA tem acesso a Node, child_process ou ipcRenderer diretamente.
contextBridge.exposeInMainWorld('gameBooster', {
  getStatus: () => ipcRenderer.invoke('system:status'),
  elevate: () => ipcRenderer.invoke('system:elevate'),
  boostPriority: () => ipcRenderer.invoke('boost:priority'),
  cleanJunk: (options) =>
    ipcRenderer.invoke('clean:junk', {
      userTemp: Boolean(options && options.userTemp),
      winTemp: Boolean(options && options.winTemp),
      prefetch: Boolean(options && options.prefetch),
    }),
  setPowerPlan: () => ipcRenderer.invoke('power:highPerformance'),
  optimizeNetwork: () => ipcRenderer.invoke('network:optimize'),
  analyzePc: () => ipcRenderer.invoke('diag:analyze'),
  startSession: (minutes) => ipcRenderer.invoke('session:start', Number(minutes) || 5),
  stopSession: () => ipcRenderer.invoke('session:stop'),
  listVram: () => ipcRenderer.invoke('vram:list'),
  closeVram: (names) =>
    ipcRenderer.invoke(
      'vram:close',
      Array.isArray(names) ? names.slice(0, 50).map((n) => String(n)) : []
    ),
  applyTweaks: () => ipcRenderer.invoke('tweaks:apply'),
  revertTweaks: () => ipcRenderer.invoke('tweaks:revert'),
});
