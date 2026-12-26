'use strict';

function toInt(v) {
  var n = Number(v);
  if (!isFinite(n)) return null;
  return Math.round(n);
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object') return null;
  var x = toInt(raw.x);
  var y = toInt(raw.y);
  var width = toInt(raw.width);
  var height = toInt(raw.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width < 100 || height < 100 || width > 20000 || height > 20000) return null;
  return {
    x: x,
    y: y,
    width: width,
    height: height,
    maximized: raw.maximized === true
  };
}

function validWorkArea(area) {
  return !!area &&
    isFinite(area.x) && isFinite(area.y) &&
    isFinite(area.width) && isFinite(area.height) &&
    area.width > 0 && area.height > 0;
}

function intersectionArea(a, b) {
  var left = Math.max(a.x, b.x);
  var top = Math.max(a.y, b.y);
  var right = Math.min(a.x + a.width, b.x + b.width);
  var bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

function pickWorkArea(state, displays) {
  var areas = [];
  (displays || []).forEach(function (display) {
    var area = display && (display.workArea || display);
    if (validWorkArea(area)) areas.push(area);
  });
  if (!areas.length) return null;

  var best = null;
  var bestArea = 0;
  areas.forEach(function (area) {
    var overlap = intersectionArea(state, area);
    if (overlap > bestArea) {
      best = area;
      bestArea = overlap;
    }
  });
  if (best) return best;

  // 原显示器已断开：选择中心距离最近的一块屏幕
  var cx = state.x + state.width / 2;
  var cy = state.y + state.height / 2;
  var bestDist = Infinity;
  areas.forEach(function (area) {
    var ax = area.x + area.width / 2;
    var ay = area.y + area.height / 2;
    var dist = Math.abs(cx - ax) + Math.abs(cy - ay);
    if (dist < bestDist) {
      bestDist = dist;
      best = area;
    }
  });
  return best;
}

function clamp(state, displays, limits) {
  if (!state) return null;
  var minWidth = (limits && limits.minWidth) || 100;
  var minHeight = (limits && limits.minHeight) || 100;
  var area = pickWorkArea(state, displays);
  if (!area) {
    return {
      x: state.x,
      y: state.y,
      width: Math.max(minWidth, state.width),
      height: Math.max(minHeight, state.height)
    };
  }
  var width = Math.min(Math.max(state.width, minWidth), area.width);
  var height = Math.min(Math.max(state.height, minHeight), area.height);
  var x = Math.min(Math.max(state.x, area.x), area.x + area.width - width);
  var y = Math.min(Math.max(state.y, area.y), area.y + area.height - height);
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height)
  };
}

module.exports = {
  normalize: normalize,
  clamp: clamp,
  pickWorkArea: pickWorkArea
};
