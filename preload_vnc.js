'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function invoke(channel, payload) {
  return ipcRenderer.invoke('hterm:invoke', { channel: channel, payload: payload || {} });
}

contextBridge.exposeInMainWorld('htermVnc', {
  getConfig: function () { return invoke('vnc:get-config'); },
  reconnect: function (secret) { return invoke('vnc:reconnect', { secret: secret || null }); },
  toggleFullscreen: function () { return invoke('vnc:fullscreen'); },
  close: function () { return invoke('vnc:close'); },
  writeClipboard: function (text) { return invoke('clipboard:write', { text: String(text || '') }); },
  readClipboard: function () { return invoke('clipboard:read'); }
});
