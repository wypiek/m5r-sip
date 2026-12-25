// The page can only hand over strings. What it may ask for is decided in main.js.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('setup', {
    load: () => ipcRenderer.invoke('setup:load'),
    save: (settings) => ipcRenderer.invoke('setup:save', settings),
  });
} else {
  contextBridge.exposeInMainWorld('m5rNative', { postMessage: (json) => ipcRenderer.send('m5r', String(json)) });
}
