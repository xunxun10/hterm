'use strict';

const { contextBridge, ipcRenderer } = require('electron');

var listeners = [];

contextBridge.exposeInMainWorld('hterm', {
  invoke: function (channel, payload) {
    return ipcRenderer.invoke('hterm:invoke', { channel: channel, payload: payload || {} });
  },
  writeTerm: function (termId, data) {
    ipcRenderer.send('hterm:term-write', { termId: String(termId || ''), data: String(data || '') });
  },
  onEvent: function (callback) {
    if (typeof callback !== 'function') return function () {};
    var wrapped = function (event, msg) {
      if (!msg || typeof msg.name !== 'string') return;
      try { callback(msg.name, msg.payload || {}); } catch (e) {}
    };
    ipcRenderer.on('hterm:event', wrapped);
    listeners.push(wrapped);
    return function () {
      ipcRenderer.removeListener('hterm:event', wrapped);
      var i = listeners.indexOf(wrapped);
      if (i >= 0) listeners.splice(i, 1);
    };
  },
  platform: process.platform
});
