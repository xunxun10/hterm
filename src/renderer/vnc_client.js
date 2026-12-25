import RFB from '../../lib/novnc/core/rfb.js';

function connect(target, options) {
  options = options || {};
  var handlers = options.handlers || {};
  var initOpts = { shared: options.shared !== false };
  if (options.password) initOpts.credentials = options.username ? { password: options.password, username: options.username } : { password: options.password };
  var rfb = new RFB(target, options.url, initOpts);
  rfb.scaleViewport = options.scaleViewport !== false;
  rfb.clipViewport = false;
  rfb.focusOnClick = true;
  rfb.background = options.background || '#0a1120';
  if (options.viewOnly) rfb.viewOnly = true;

  function bind(name) {
    if (typeof handlers[name] !== 'function') return;
    rfb.addEventListener(name, function (ev) {
      try { handlers[name](ev.detail || {}, ev); } catch (e) {}
    });
  }
  ['connect', 'disconnect', 'credentialsrequired', 'securityfailure', 'clipboard', 'bell', 'capabilities'].forEach(bind);

  return {
    rfb: rfb,
    disconnect: function () {
      try { rfb.disconnect(); } catch (e) {}
    },
    sendCredentials: function (creds) {
      try { rfb.sendCredentials(creds); } catch (e) {}
    },
    sendCtrlAltDel: function () {
      try { rfb.sendCtrlAltDel(); } catch (e) {}
    },
    clipboardPasteFrom: function (text) {
      try { rfb.clipboardPasteFrom(String(text || '')); } catch (e) {}
    },
    focus: function () {
      try { rfb.focus({ preventScroll: true }); } catch (e) {}
    }
  };
}

window.HtermVncClient = { connect: connect };
window.dispatchEvent(new Event('hterm-vnc-client-ready'));
