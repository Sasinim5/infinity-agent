'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function isAllowedPage() {
  try {
    const u = new URL(window.location.href);
    if (u.protocol === 'file:') return true;
    return u.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

if (isAllowedPage()) {
  const browser = {
    open: (url) => ipcRenderer.invoke('ia:browser-open', { url }),
    setBounds: (rect) => ipcRenderer.invoke('ia:browser-set-bounds', rect),
    navigate: (url) => ipcRenderer.invoke('ia:browser-navigate', { url }),
    back: () => ipcRenderer.invoke('ia:browser-back'),
    forward: () => ipcRenderer.invoke('ia:browser-forward'),
    reload: () => ipcRenderer.invoke('ia:browser-reload'),
    selectTab: (id) => ipcRenderer.invoke('ia:browser-select-tab', { id }),
    closeTab: (id) => ipcRenderer.invoke('ia:browser-close-tab', { id }),
    newTab: () => ipcRenderer.invoke('ia:browser-new-tab'),
    onState: (cb) => {
      if (typeof cb !== 'function') return () => {};
      const stateHandler = (_event, payload) => cb(payload);
      const showHandler = () => cb({ __show__: true });
      ipcRenderer.on('ia:browser-state', stateHandler);
      ipcRenderer.on('ia:browser-show', showHandler);
      return () => {
        ipcRenderer.removeListener('ia:browser-state', stateHandler);
        ipcRenderer.removeListener('ia:browser-show', showHandler);
      };
    },
  };

  contextBridge.exposeInMainWorld('iaDesktop', {
    isDesktop: true,
    restart: () => ipcRenderer.invoke('ia:app-restart'),
    browser,
  });
}
