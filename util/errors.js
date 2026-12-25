'use strict';

/**
 * 统一的可展示错误。IPC 边界只返回 code / message / details，不把堆栈和敏感信息带到渲染进程。
 */
class AppError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'AppError';
    this.code = code || 'UNKNOWN';
    this.details = details || {};
  }
}

function toPublicError(err) {
  if (err instanceof AppError) {
    return { code: err.code, message: err.message, details: err.details };
  }
  var message = err && err.message ? String(err.message) : String(err || '未知错误');
  var code = (err && err.code) ? String(err.code) : 'UNKNOWN';
  return { code: code, message: message, details: {} };
}

function asAppError(err, fallbackCode, fallbackMessage) {
  if (err instanceof AppError) return err;
  var msg = (err && err.message) ? err.message : (fallbackMessage || fallbackCode || '操作失败');
  if (fallbackMessage && msg && msg.indexOf(fallbackMessage) < 0) {
    msg = fallbackMessage + ': ' + msg;
  }
  return new AppError(fallbackCode || 'UNKNOWN', msg, {});
}

module.exports = { AppError, toPublicError, asAppError };
