'use strict';

/**
 * 终端本地语法高亮：
 * - 仅对远端未输出 ANSI 颜色的普通文本做轻量着色（提示符、命令名、ls -l 列表、路径、数字、常见关键字等）
 * - 远端已带颜色的输出、全屏程序（vim/less/htop 等备用屏幕）原样透传
 * - 不缓存整行：字符先原样写入，遇到分隔符时用退格回写颜色，保证输入回显与提示符实时可见
 */
(function (root) {
  var MONTHS = /^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)$/i;
  var KEYWORDS_BAD = /^(error|errors|fail|failed|failure|fatal|denied|invalid|warning|warn|unknown|refused|unsupported|not\s+found)$/i;
  var KEYWORDS_GOOD = /^(ok|success|successful|done|passed|enabled|active|running)$/i;
  var CMD_CHAINS = { sudo: true, env: true, time: true, nohup: true, exec: true, command: true, xargs: true };

  var PALETTES = {
    dark: {
      green: '#4ade80', cyan: '#22d3ee', blue: '#60a5fa', yellow: '#fbbf24',
      red: '#f87171', magenta: '#c084fc', dim: '#94a3b8'
    },
    light: {
      green: '#15803d', cyan: '#0e7490', blue: '#1d4ed8', yellow: '#a16207',
      red: '#c81e1e', magenta: '#7e22ce', dim: '#64748b'
    }
  };

  function charWidth(cp) {
    if (cp === 0) return 0;
    if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
    if (cp >= 0x300 && cp <= 0x36f) return 0;
    if (cp >= 0x200b && cp <= 0x200f) return 0;
    if (cp >= 0xfe00 && cp <= 0xfe0f) return 0;
    if ((cp >= 0x1100 && cp <= 0x115f) ||
        (cp >= 0x2e80 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe30 && cp <= 0xfe4f) ||
        (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1faff) ||
        (cp >= 0x20000 && cp <= 0x3fffd)) return 2;
    return 1;
  }

  function sgr(color, bold) {
    var hex = String(color || '').replace('#', '');
    if (hex.length !== 6) return '';
    var r = parseInt(hex.slice(0, 2), 16);
    var g = parseInt(hex.slice(2, 4), 16);
    var b = parseInt(hex.slice(4, 6), 16);
    if (isNaN(r) || isNaN(g) || isNaN(b)) return '';
    return '\x1b[0m\x1b[' + (bold ? '1;' : '') + '38;2;' + r + ';' + g + ';' + b + 'm';
  }

  function repeatBackspace(n) {
    var s = '';
    for (var i = 0; i < n; i++) s += '\b';
    return s;
  }

  function TerminalHighlighter(app, term) {
    this.app = app;
    this.term = term;
    this.reset();
  }

  TerminalHighlighter.prototype.reset = function () {
    this.state = 'normal';
    this.csi = '';
    this.oscEsc = false;
    this.alt = false;
    this.remoteSgr = false;
    this.token = null;
    this.col = 0;
    this.line = this._newLine();
  };

  TerminalHighlighter.prototype._newLine = function () {
    return {
      simple: true,
      index: 0,
      expectCommand: false,
      promptOpen: false,
      promptSeen: false,
      isList: false,
      listType: '',
      listExec: false,
      afterArrow: false
    };
  };

  TerminalHighlighter.prototype._palette = function () {
    var name = this.app && this.app.theme === 'light' ? 'light' : 'dark';
    return PALETTES[name];
  };

  TerminalHighlighter.prototype._cols = function () {
    return (this.term && this.term.cols) ? this.term.cols : 80;
  };

  TerminalHighlighter.prototype._appendTokenChar = function (str, width) {
    if (!this.token) this.token = { text: '', width: 0, col: this.col, ok: true, remote: false };
    if (this.remoteSgr) this.token.remote = true;
    if (this.token.text.length >= 120) {
      this.token.ok = false;
    } else {
      this.token.text += str;
    }
    this.token.width += width;
    this.col += width;
  };

  TerminalHighlighter.prototype._classify = function (text, delim, line) {
    var pal = this._palette();
    var idx = line.index++;
    var isLast = delim === '\r' || delim === '\n';
    var m;

    // 提示符：user@host / user@host:path# / [user@host
    if (text.indexOf('@') >= 0 && text.indexOf(' ') < 0) {
      m = /^(\[?[^\s@]+@[^\s:]+)(?::([^\s]*?))?([#$%>])?$/.exec(text);
      if (m) {
        var segs = [{ text: m[1], color: pal.green, bold: true }];
        if (m[2] !== undefined) segs.push({ text: ':' + m[2], color: pal.blue, bold: false });
        if (m[3]) {
          segs.push({ text: m[3], color: pal.yellow, bold: true });
          line.expectCommand = true;
          line.promptOpen = false;
        } else {
          line.promptOpen = true;
        }
        line.promptSeen = true;
        return segs;
      }
    }
    // [user@host ~]# 或 ~]$ 这类提示符尾段
    if (text.length <= 80 && /[#$%>]$/.test(text) && (line.promptOpen || line.promptSeen || idx === 0)) {
      var sym = text.charAt(text.length - 1);
      var prefix = text.slice(0, -1);
      if (!prefix || /^[\]\)~.\w@\/:-]+$/.test(prefix)) {
        var out = [];
        if (prefix) out.push({ text: prefix, color: pal.blue, bold: false });
        out.push({ text: sym, color: pal.yellow, bold: true });
        line.expectCommand = true;
        line.promptOpen = false;
        line.promptSeen = true;
        return out;
      }
    }
    if ((text === '#' || text === '$' || text === '%' || text === '>') && (line.promptSeen || line.promptOpen || idx === 0)) {
      line.expectCommand = true;
      line.promptSeen = true;
      line.promptOpen = false;
      return [{ text: text, color: pal.yellow, bold: true }];
    }

    // 命令名
    if (line.expectCommand) {
      line.expectCommand = !!CMD_CHAINS[text];
      return [{ text: text, color: pal.cyan, bold: true }];
    }

    // ls -l / ll 的权限列
    if (idx === 0 && /^[dlbcps-][rwxStTs-]{9}[.+@]?$/.test(text)) {
      line.isList = true;
      line.listType = text.charAt(0);
      var exec = /[xsStT]/.test(text.charAt(3)) || /[xsStT]/.test(text.charAt(6)) || /[xsStT]/.test(text.charAt(9));
      line.listExec = exec;
      if (line.listType === 'd') return [{ text: text, color: pal.blue, bold: true }];
      if (line.listType === 'l') return [{ text: text, color: pal.cyan, bold: false }];
      if (exec) return [{ text: text, color: pal.green, bold: false }];
      return [{ text: text, color: pal.dim, bold: false }];
    }

    // 目录列表行
    if (line.isList) {
      if (line.afterArrow) {
        line.afterArrow = false;
        return [{ text: text, color: pal.cyan, bold: false }];
      }
      if (text === '->') {
        line.afterArrow = true;
        return null;
      }
      if (isLast) {
        if (line.listType === 'd') return [{ text: text, color: pal.blue, bold: true }];
        if (line.listType === 'l') return [{ text: text, color: pal.cyan, bold: false }];
        if (line.listExec) return [{ text: text, color: pal.green, bold: false }];
        return null;
      }
      if (/^\d+$/.test(text)) return [{ text: text, color: pal.yellow, bold: false }];
      if (MONTHS.test(text) || /^\d{1,2}:\d{2}(?::\d{2})?$/.test(text) || /^\d{4}-\d{2}-\d{2}$/.test(text) || /^\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/.test(text)) {
        return [{ text: text, color: pal.cyan, bold: false }];
      }
      if (text.indexOf('/') >= 0 || text.indexOf('~') === 0) return [{ text: text, color: pal.blue, bold: false }];
      return null;
    }

    // 常见输出关键字
    if (KEYWORDS_BAD.test(text)) return [{ text: text, color: pal.red, bold: true }];
    if (KEYWORDS_GOOD.test(text)) return [{ text: text, color: pal.green, bold: true }];

    // URL / 路径 / 数字 / 邮箱式主机名
    if (/^(https?|ftps?|file|scp|sftp):\/\//i.test(text)) return [{ text: text, color: pal.cyan, bold: false }];
    if (/^(~\/|\.{1,2}\/|\/)/.test(text) || /^[\w.@+-]+\/[\w.@+\-/]*$/.test(text)) return [{ text: text, color: pal.blue, bold: false }];
    if (text.indexOf('@') > 0 && /^[\w.-]+@[\w.-]+$/.test(text)) return [{ text: text, color: pal.green, bold: false }];
    if (/^\d+(?:\.\d+)?%?$/.test(text)) return [{ text: text, color: pal.yellow, bold: false }];
    if (/^"[^"]*"$/.test(text) || /^'[^']*'$/.test(text)) return [{ text: text, color: pal.green, bold: false }];
    return null;
  };

  TerminalHighlighter.prototype._finishToken = function (delim) {
    if (!this.token) return '';
    var tok = this.token;
    this.token = null;
    var line = this.line;
    var segments = null;
    if (!this.alt) {
      segments = this._classify(tok.text, delim, line);
      if (delim === '\r' || delim === '\n') this.line = this._newLine();
    }
    if (!segments || !segments.length) return '';
    if (this.alt || this.remoteSgr || tok.remote || !line.simple || !tok.ok) return '';
    if (tok.width <= 0 || tok.width > 48 || tok.col + tok.width > this._cols()) return '';
    var out = repeatBackspace(tok.width);
    for (var i = 0; i < segments.length; i++) {
      var seg = segments[i];
      if (!seg.text) continue;
      out += sgr(seg.color, seg.bold) + seg.text;
    }
    out += '\x1b[0m';
    return out;
  };

  TerminalHighlighter.prototype._onEscape = function () {
    if (this.token && !this.alt) {
      // 远端在 token 后插入 ANSI 序列：只更新行状态，不回写颜色
      this._classify(this.token.text, ' ', this.line);
    }
    this.token = null;
  };

  TerminalHighlighter.prototype._processCsi = function (body, final) {
    var priv = '';
    if (body.charAt(0) === '?' || body.charAt(0) === '>' || body.charAt(0) === '!') {
      priv = body.charAt(0);
      body = body.slice(1);
    }
    var params = body.split(';');
    if (final === 'm') {
      if (!body) {
        this.remoteSgr = false;
      } else {
        for (var i = 0; i < params.length; i++) {
          var raw = params[i];
          var p = parseInt(raw || '0', 10);
          if (isNaN(p)) continue;
          if (p === 0 || p === 22 || p === 23 || p === 24 || p === 25 || p === 27 || p === 28 || p === 29 || p === 39 || p === 49) this.remoteSgr = false;
          else this.remoteSgr = true;
        }
      }
      return;
    }
    if (priv === '?' && (final === 'h' || final === 'l')) {
      var set = final === 'h';
      for (var j = 0; j < params.length; j++) {
        var mode = parseInt(params[j], 10);
        if (mode === 47 || mode === 1047 || mode === 1049) {
          this.alt = set;
          this.token = null;
          this.col = 0;
          this.line = this._newLine();
          return;
        }
      }
      return;
    }
    // 私有模式（隐藏光标、括号粘贴、鼠标等）不影响当前行高亮
    if (priv) return;
    // 光标移动、擦除、清屏等：当前行不再做回写，避免干扰 shell 行编辑或全屏程序
    if (this.alt) return;
    this.token = null;
    this.line.simple = false;
    if (final === 'J' || final === 'H' || final === 'f' || final === 'd' || final === 'G') this.col = 0;
  };

  TerminalHighlighter.prototype.write = function (data) {
    if (typeof data !== 'string' || !data) return data || '';
    var out = '';
    var i = 0;
    var len = data.length;
    while (i < len) {
      var ch = data.charAt(i);
      if (this.state === 'normal') {
        if (ch === '\x1b') {
          this._onEscape();
          out += ch;
          this.state = 'esc';
          i++;
          continue;
        }
        if (this.alt) {
          out += ch;
          i++;
          continue;
        }
        var code = data.charCodeAt(i);
        if (code >= 0xD800 && code <= 0xDBFF && i + 1 < len) {
          var low = data.charCodeAt(i + 1);
          if (low >= 0xDC00 && low <= 0xDFFF) {
            var pair = data.substr(i, 2);
            out += pair;
            this._appendTokenChar(pair, 2);
            i += 2;
            continue;
          }
        }
        if (ch === '\r' || ch === '\n') {
          out += this._finishToken(ch) + ch;
          this.col = 0;
          if (ch === '\n') this.line.simple = true;
          i++;
          continue;
        }
        if (ch === ' ') {
          out += this._finishToken(ch) + ch;
          this.col++;
          i++;
          continue;
        }
        if (ch === '\t') {
          out += this._finishToken(ch) + ch;
          this.col = (Math.floor(this.col / 8) + 1) * 8;
          i++;
          continue;
        }
        if (ch === '\b' || ch === '\x7f') {
          this.token = null;
          this.line.simple = false;
          if (this.col > 0) this.col--;
          out += ch;
          i++;
          continue;
        }
        if (code < 0x20) {
          if (code !== 0x07) {
            this.token = null;
            this.line.simple = false;
          }
          out += ch;
          i++;
          continue;
        }
        out += ch;
        this._appendTokenChar(ch, charWidth(code));
        i++;
        continue;
      }
      if (this.state === 'esc') {
        out += ch;
        if (ch === '[') { this.state = 'csi'; this.csi = ''; }
        else if (ch === ']') { this.state = 'osc'; this.oscEsc = false; }
        else if (ch === 'P' || ch === '^' || ch === '_') { this.state = 'osc'; this.oscEsc = false; }
        else this.state = 'normal';
        i++;
        continue;
      }
      if (this.state === 'csi') {
        out += ch;
        var c = ch.charCodeAt(0);
        if (c >= 0x40 && c <= 0x7e) {
          this._processCsi(this.csi, ch);
          this.csi = '';
          this.state = 'normal';
        } else {
          this.csi += ch;
        }
        i++;
        continue;
      }
      if (this.state === 'osc') {
        out += ch;
        if (this.oscEsc) {
          this.oscEsc = false;
          if (ch === '\\') this.state = 'normal';
        } else if (ch === '\x07') {
          this.state = 'normal';
        } else if (ch === '\x1b') {
          this.oscEsc = true;
        }
        i++;
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  };

  root.TerminalHighlighter = TerminalHighlighter;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { TerminalHighlighter: TerminalHighlighter, charWidth: charWidth };
  }
})(typeof window !== 'undefined' ? window : globalThis);
