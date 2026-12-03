// Exposes the few native abilities the web UI can't have on its own.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shelf', {
  platform: 'electron',
  pickFolder: () => ipcRenderer.invoke('shelf:pick-folder'),
});
