'use strict';

/**
 * 左侧连接分组折叠状态：
 * - 仅保存分组名（未分组使用空字符串），属于界面偏好，不进入保险箱；
 * - 规范化时去重、限制数量与长度，忽略控制字符等非法名称。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GroupCollapse = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  var MAX_GROUPS = 500;
  var MAX_NAME_LENGTH = 100;

  function isValidName(name) {
    if (typeof name !== 'string') return false;
    if (name.length > MAX_NAME_LENGTH) return false;
    if (/[\x00-\x1f\x7f]/.test(name)) return false;
    return true;
  }

  function normalize(list) {
    if (!Array.isArray(list)) return [];
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var name = list[i];
      if (!isValidName(name)) continue;
      if (seen[name]) continue;
      seen[name] = true;
      out.push(name);
      if (out.length >= MAX_GROUPS) break;
    }
    return out;
  }

  function setCollapsed(list, name, collapsed) {
    if (!isValidName(name)) return normalize(list);
    var out = normalize(list).filter(function (item) { return item !== name; });
    if (collapsed && out.length < MAX_GROUPS) out.push(name);
    return out;
  }

  return {
    MAX_GROUPS: MAX_GROUPS,
    MAX_NAME_LENGTH: MAX_NAME_LENGTH,
    isValidName: isValidName,
    normalize: normalize,
    setCollapsed: setCollapsed
  };
});
