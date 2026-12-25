// The pages can only hand over strings. What they may ask for is decided in main.js.
const { contextBridge, ipcRenderer } = require('electron');

if (location.protocol !== 'file:') {
  contextBridge.exposeInMainWorld('m5rNative', { postMessage: (json) => ipcRenderer.send('m5r', String(json)) });
} else if (location.pathname.endsWith('/card.html')) {
  contextBridge.exposeInMainWorld('card', {
    send: (action) => ipcRenderer.send('card', String(action)),
    onCall: (fn) => ipcRenderer.on('card', (_e, call) => fn(call)),
  });
} else {
  contextBridge.exposeInMainWorld('setup', {
    load: () => ipcRenderer.invoke('setup:load'),
    save: (settings) => ipcRenderer.invoke('setup:save', settings),
  });
}
