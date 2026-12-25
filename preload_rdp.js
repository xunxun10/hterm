'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, payload) {
  return ipcRenderer.invoke('hterm:invoke', { channel: channel, payload: payload || {} });
}

contextBridge.exposeInMainWorld('htermRdp', {
  getConfig: function () { return invoke('rdp:get-config'); },
  toggleFullscreen: function () { return invoke('rdp:fullscreen'); },
  close: function () { return invoke('rdp:close'); }
});
