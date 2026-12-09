// Exposes the few native abilities the web UI can't have on its own.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shelf', {
  platform: 'electron',
  pickFolder: () => ipcRenderer.invoke('shelf:pick-folder'),
  mini: {
    show: (bookId, loc) => ipcRenderer.send('shelf:mini', { action: 'show', bookId, loc }),
    expand: (bookId, loc) => ipcRenderer.send('shelf:mini', { action: 'expand', bookId, loc }),
    hide: () => ipcRenderer.send('shelf:mini', { action: 'hide' }),
  },
});
