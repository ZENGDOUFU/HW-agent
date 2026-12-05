'use strict';

/**
 * 零依赖 PDF 文本抽取器（纯 Node CommonJS + 内置 zlib）
 *
 * 支持：
 * - 传统 xref 表 + trailer（含 /Prev 链）与 PDF 1.5+ 交叉引用流（/Type /XRef，含 PNG Predictor）
 * - 压缩对象流（/Type /ObjStm）
 * - 页面树遍历与 /Resources 继承
 * - FlateDecode / ASCIIHexDecode / ASCII85Decode 内容流解压
 * - ToUnicode CMap（bfchar / bfrange / codespacerange）与 WinAnsi / MacRoman / Differences 常见编码
 * - 文本操作符 Tj / TJ / ' / " / Tf / Td / TD / Tm / T* / TL，以及 Form XObject（Do）
 */

const fs = require('node:fs');
const zlib = require('node:zlib');

// WinAnsi 0x80-0x9F 扩展字符映射
const WIN_ANSI_HIGH = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
  0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153,
  0x9e: 0x017e, 0x9f: 0x0178,
};

// 常见 Adobe Glyph Name → Unicode
const GLYPH_NAME_MAP = {
  space: ' ', exclam: '!', quotedbl: '"', numbersign: '#', dollar: '$',
  percent: '%', ampersand: '&', quotesingle: "'", parenleft: '(', parenright: ')',
  asterisk: '*', plus: '+', comma: ',', hyphen: '-', period: '.', slash: '/',
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6',
  seven: '7', eight: '8', nine: '9', colon: ':', semicolon: ';', less: '<',
  equal: '=', greater: '>', question: '?', at: '@', bracketleft: '[',
  backslash: '\\', bracketright: ']', asciicircum: '^', underscore: '_',
  grave: '`', braceleft: '{', bar: '|', braceright: '}', asciitilde: '~',
  minus: '-', endash: '–', emdash: '—', bullet: '•', periodcentered: '·',
  multiply: '×', divide: '÷', plusminus: '±', degree: '°', mu: 'μ', micro: 'μ',
  Omega: 'Ω', ohm: 'Ω', lessequal: '≤', greaterequal: '≥', notequal: '≠',
  approxequal: '≈', infinity: '∞', registered: '®', trademark: '™', copyright: '©',
  quoteleft: '‘', quoteright: '’', quotedblleft: '“', quotedblright: '”',
  fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl', nbspace: ' ',
};

function isWhitespace(b) {
  return b === 0x00 || b === 0x09 || b === 0x0a || b === 0x0c || b === 0x0d || b === 0x20;
}

function isDelimiter(b) {
  return (
    b === 0x28 || b === 0x29 || // ( )
    b === 0x3c || b === 0x3e || // < >
    b === 0x5b || b === 0x5d || // [ ]
    b === 0x7b || b === 0x7d || // { }
    b === 0x2f || b === 0x25    // / %
  );
}

/**
 * PDF 字节流词法与对象解析器
 */
class PdfParser {
  constructor(buf, pos = 0) {
    this.buf = buf;
    this.pos = pos;
    this.len = buf.length;
  }

  skipWS() {
    const { buf, len } = this;
    while (this.pos < len) {
      const b = buf[this.pos];
      if (isWhitespace(b)) {
        this.pos += 1;
      } else if (b === 0x25) {
        // % 注释到行尾
        while (this.pos < len && buf[this.pos] !== 0x0a && buf[this.pos] !== 0x0d) {
          this.pos += 1;
        }
      } else {
        break;
      }
    }
  }

  readName() {
    // 当前指向 '/'
    this.pos += 1;
    const start = this.pos;
    const { buf, len } = this;
    while (this.pos < len && !isWhitespace(buf[this.pos]) && !isDelimiter(buf[this.pos])) {
      this.pos += 1;
    }
    const raw = buf.subarray(start, this.pos).toString('latin1');
    return raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  }

  readLiteralString() {
    // 当前指向 '('
    this.pos += 1;
    const out = [];
    let depth = 1;
    const { buf, len } = this;
    while (this.pos < len && depth > 0) {
      const b = buf[this.pos++];
      if (b === 0x5c) {
        // 反斜杠转义
        if (this.pos >= len) break;
        const n = buf[this.pos++];
        if (n === 0x6e) out.push(0x0a); // \n
        else if (n === 0x72) out.push(0x0d); // \r
        else if (n === 0x74) out.push(0x09); // \t
        else if (n === 0x62) out.push(0x08); // \b
        else if (n === 0x66) out.push(0x0c); // \f
        else if (n === 0x0d) {
          if (this.pos < len && buf[this.pos] === 0x0a) this.pos += 1;
        } else if (n === 0x0a) {
          // 续行符忽略
        } else if (n >= 0x30 && n <= 0x37) {
          let oct = String.fromCharCode(n);
          for (let k = 0; k < 2 && this.pos < len; k++) {
            const c = buf[this.pos];
            if (c >= 0x30 && c <= 0x37) {
              oct += String.fromCharCode(c);
              this.pos += 1;
            } else {
              break;
            }
          }
          out.push(parseInt(oct, 8) & 0xff);
        } else {
          out.push(n);
        }
      } else if (b === 0x28) {
        depth += 1;
        out.push(b);
      } else if (b === 0x29) {
        depth -= 1;
        if (depth > 0) out.push(b);
      } else {
        out.push(b);
      }
    }
    return { type: 'str', bytes: Buffer.from(out) };
  }

  readHexString() {
    // 当前指向 '<'
    this.pos += 1;
    let hex = '';
    const { buf, len } = this;
    while (this.pos < len) {
      const b = buf[this.pos++];
      if (b === 0x3e) break; // '>'
      if (!isWhitespace(b)) {
        hex += String.fromCharCode(b);
      }
    }
    if (hex.length % 2 === 1) hex += '0';
    return { type: 'str', bytes: Buffer.from(hex, 'hex') };
  }

  readArray() {
    // 当前指向 '['
    this.pos += 1;
    const arr = [];
    while (this.pos < this.len) {
      this.skipWS();
      if (this.pos >= this.len) break;
      if (this.buf[this.pos] === 0x5d) {
        this.pos += 1;
        break;
      }
      const val = this.readValue();
      if (val === undefined) break;
      arr.push(val);
    }
    return arr;
  }

  readDict() {
    // 当前指向 '<<'
    this.pos += 2;
    const dict = Object.create(null);
    while (this.pos < this.len) {
      this.skipWS();
      if (this.pos >= this.len) break;
      if (this.buf[this.pos] === 0x3e && this.buf[this.pos + 1] === 0x3e) {
        this.pos += 2;
        break;
      }
      if (this.buf[this.pos] !== 0x2f) {
        // 容错：跳过异常 token
        this.readToken();
        continue;
      }
      const key = this.readName();
      const val = this.readValue();
      dict[key] = val;
    }
    return { type: 'dict', map: dict };
  }

  readToken() {
    this.skipWS();
    const start = this.pos;
    const { buf, len } = this;
    while (this.pos < len && !isWhitespace(buf[this.pos]) && !isDelimiter(buf[this.pos])) {
      this.pos += 1;
    }
    return buf.subarray(start, this.pos).toString('latin1');
  }

  readValue() {
    this.skipWS();
    if (this.pos >= this.len) return undefined;
    const b = this.buf[this.pos];
    if (b === 0x2f) return { type: 'name', value: this.readName() };
    if (b === 0x28) return this.readLiteralString();
    if (b === 0x5b) return this.readArray();
    if (b === 0x3c) {
      if (this.buf[this.pos + 1] === 0x3c) return this.readDict();
      return this.readHexString();
    }
    if (b === 0x3e && this.buf[this.pos + 1] === 0x3e) return undefined;
    if (b === 0x5d) return undefined;

    const tok = this.readToken();
    if (!tok) return undefined;
    if (tok === 'true') return true;
    if (tok === 'false') return false;
    if (tok === 'null') return null;

    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
      const num = Number(tok);
      // 检查是否为间接引用 "n g R"
      if (Number.isInteger(num) && num >= 0) {
        const saved = this.pos;
        const tok2 = this.readToken();
        if (/^\d+$/.test(tok2)) {
          const tok3 = this.readToken();
          if (tok3 === 'R') {
            return { type: 'ref', num, gen: Number(tok2) };
          }
        }
        this.pos = saved;
      }
      return num;
    }

    return { type: 'op', value: tok };
  }
}

/**
 * PNG Predictor 解码（FlateDecode /DecodeParms /Predictor >= 10）
 */
function unfilterPng(data, columns, colors = 1, bpc = 8) {
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowBytes = Math.ceil((columns * colors * bpc) / 8);
  const stride = rowBytes + 1;
  const rows = Math.floor(data.length / stride);
  const out = Buffer.alloc(rows * rowBytes);

  for (let r = 0; r < rows; r++) {
    const filter = data[r * stride];
    const srcOff = r * stride + 1;
    const dstOff = r * rowBytes;
    const prevOff = (r - 1) * rowBytes;

    for (let i = 0; i < rowBytes; i++) {
      const raw = data[srcOff + i];
      const left = i >= bpp ? out[dstOff + i - bpp] : 0;
      const up = r > 0 ? out[prevOff + i] : 0;
      const upLeft = r > 0 && i >= bpp ? out[prevOff + i - bpp] : 0;

      let val;
      if (filter === 0) val = raw;
      else if (filter === 1) val = (raw + left) & 0xff;
      else if (filter === 2) val = (raw + up) & 0xff;
      else if (filter === 3) val = (raw + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        val = (raw + pr) & 0xff;
      } else {
        val = raw;
      }
      out[dstOff + i] = val;
    }
  }
  return out;
}

function decodeAsciiHex(buf) {
  const hex = buf.toString('latin1').replace(/[^0-9a-fA-F]/g, '');
  return Buffer.from(hex.length % 2 === 1 ? `${hex}0` : hex, 'hex');
}

function decodeAscii85(buf) {
  const str = buf.toString('latin1');
  const out = [];
  let group = [];
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '~' && str[i + 1] === '>') break;
    if (/\s/.test(ch)) continue;
    if (ch === 'z' && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 33 || code > 117) continue;
    group.push(code - 33);
    if (group.length === 5) {
      let val = 0;
      for (let k = 0; k < 5; k++) val = val * 85 + group[k];
      out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
      group = [];
    }
  }
  if (group.length > 1) {
    const pad = 5 - group.length;
    for (let k = 0; k < pad; k++) group.push(84);
    let val = 0;
    for (let k = 0; k < 5; k++) val = val * 85 + group[k];
    const bytes = [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
    for (let k = 0; k < 4 - pad; k++) out.push(bytes[k]);
  }
  return Buffer.from(out);
}

function inflateSafe(buf) {
  try {
    return zlib.inflateSync(buf);
  } catch {
    try {
      return zlib.inflateRawSync(buf);
    } catch {
      // 某些流尾部带多余字节，截去首尾空白再试
      let start = 0;
      while (start < buf.length && (buf[start] === 0x0a || buf[start] === 0x0d)) start++;
      return zlib.inflateSync(buf.subarray(start));
    }
  }
}

/**
 * 解析 PDF 文档结构
 */
class PdfDocument {
  constructor(buf) {
    this.buf = buf;
    this.xref = new Map(); // objNum -> { type: 1, offset } | { type: 2, stmObj, index }
    this.objCache = new Map();
    this.objStmCache = new Map();
    this.trailer = null;
    this.warnings = [];
    this.encrypted = false;
  }

  init() {
    const startxrefOffset = this.findStartXref();
    if (startxrefOffset !== null) {
      this.parseXrefAt(startxrefOffset, 0);
    }
    if (!this.trailer || this.xref.size === 0) {
      this.scanObjectsFallback();
    }
    if (this.trailer && this.trailer.Encrypt) {
      this.encrypted = true;
      this.warnings.push('PDF 包含 /Encrypt 字典（已加密），零依赖解析器可能无法解密内容流');
    }
  }

  findStartXref() {
    const tailLen = Math.min(this.buf.length, 4096);
    const tail = this.buf.subarray(this.buf.length - tailLen).toString('latin1');
    const idx = tail.lastIndexOf('startxref');
    if (idx < 0) return null;
    const m = tail.slice(idx).match(/startxref\s+(\d+)/);
    return m ? Number(m[1]) : null;
  }

  parseXrefAt(offset, depth) {
    if (depth > 16 || !Number.isFinite(offset) || offset < 0 || offset >= this.buf.length) return;
    const p = new PdfParser(this.buf, offset);
    p.skipWS();
    const head = this.buf.subarray(p.pos, p.pos + 4).toString('latin1');
    if (head === 'xref') {
      this.parseXrefTable(p, depth);
    } else {
      this.parseXrefStream(p, depth);
    }
  }

  parseXrefTable(p, depth) {
    p.pos += 4; // skip 'xref'
    while (p.pos < p.len) {
      p.skipWS();
      const kw = this.buf.subarray(p.pos, p.pos + 7).toString('latin1');
      if (kw === 'trailer') {
        p.pos += 7;
        const dictObj = p.readValue();
        const map = dictObj && dictObj.type === 'dict' ? dictObj.map : null;
        if (map) {
          if (!this.trailer) this.trailer = map;
          if (typeof map.XRefStm === 'number') {
            this.parseXrefAt(map.XRefStm, depth + 1);
          }
          if (typeof map.Prev === 'number') {
            this.parseXrefAt(map.Prev, depth + 1);
          }
        }
        break;
      }
      const firstStr = p.readToken();
      const countStr = p.readToken();
      const first = Number(firstStr);
      const count = Number(countStr);
      if (!Number.isInteger(first) || !Number.isInteger(count) || count < 0) break;
      for (let i = 0; i < count; i++) {
        const offStr = p.readToken();
        const genStr = p.readToken();
        const flag = p.readToken();
        const objNum = first + i;
        if (flag === 'n' && !this.xref.has(objNum)) {
          this.xref.set(objNum, { type: 1, offset: Number(offStr), gen: Number(genStr) });
        }
      }
    }
  }

  parseXrefStream(p, depth) {
    const obj = this.readIndirectObjectAt(p.pos);
    if (!obj || obj.type !== 'stream') return;
    const dict = obj.dict;
    if (!this.trailer) this.trailer = dict;

    const wArr = dict.W;
    if (!Array.isArray(wArr) || wArr.length < 3) return;
    const [w0, w1, w2] = wArr.map(Number);
    const entryLen = w0 + w1 + w2;
    if (entryLen <= 0) return;

    const decoded = this.decodeStream(obj);
    if (!decoded) return;

    const size = Number(dict.Size) || 0;
    const indexArr = Array.isArray(dict.Index) ? dict.Index.map(Number) : [0, size];

    const readInt = (buf, off, len) => {
      let v = 0;
      for (let i = 0; i < len; i++) v = v * 256 + buf[off + i];
      return v;
    };

    let cursor = 0;
    for (let s = 0; s + 1 < indexArr.length; s += 2) {
      const startObj = indexArr[s];
      const count = indexArr[s + 1];
      for (let i = 0; i < count && cursor + entryLen <= decoded.length; i++) {
        const f0 = w0 === 0 ? 1 : readInt(decoded, cursor, w0);
        const f1 = w1 === 0 ? 0 : readInt(decoded, cursor + w0, w1);
        const f2 = w2 === 0 ? 0 : readInt(decoded, cursor + w0 + w1, w2);
        cursor += entryLen;

        const objNum = startObj + i;
        if (this.xref.has(objNum)) continue;
        if (f0 === 1) {
          this.xref.set(objNum, { type: 1, offset: f1, gen: f2 });
        } else if (f0 === 2) {
          this.xref.set(objNum, { type: 2, stmObj: f1, index: f2 });
        }
      }
    }

    if (typeof dict.Prev === 'number') {
      this.parseXrefAt(dict.Prev, depth + 1);
    }
  }

  scanObjectsFallback() {
    const str = this.buf.toString('latin1');
    const re = /(?:^|[\r\n])(\d+)\s+(\d+)\s+obj\b/g;
    let m;
    while ((m = re.exec(str)) !== null) {
      const num = Number(m[1]);
      const off = m.index + (str[m.index] === '\r' || str[m.index] === '\n' ? 1 : 0);
      if (!this.xref.has(num)) {
        this.xref.set(num, { type: 1, offset: off, gen: Number(m[2]) });
      }
    }
    if (!this.trailer) {
      const tIdx = str.lastIndexOf('trailer');
      if (tIdx >= 0) {
        const p = new PdfParser(this.buf, tIdx + 7);
        const d = p.readValue();
        if (d && d.type === 'dict') this.trailer = d.map;
      }
    }
  }

  readIndirectObjectAt(offset) {
    if (!Number.isFinite(offset) || offset < 0 || offset >= this.buf.length) return null;
    const p = new PdfParser(this.buf, offset);
    const numTok = p.readToken();
    const genTok = p.readToken();
    const objKw = p.readToken();
    if (objKw !== 'obj') return null;

    const val = p.readValue();
    p.skipWS();
    const nextKw = this.buf.subarray(p.pos, p.pos + 6).toString('latin1');
    if (nextKw === 'stream' && val && val.type === 'dict') {
      p.pos += 6;
      if (this.buf[p.pos] === 0x0d && this.buf[p.pos + 1] === 0x0a) p.pos += 2;
      else if (this.buf[p.pos] === 0x0a || this.buf[p.pos] === 0x0d) p.pos += 1;

      const streamStart = p.pos;
      let length = val.map.Length;
      if (length && length.type === 'ref') {
        length = this.getObject(length.num);
      }
      let streamEnd;
      if (typeof length === 'number' && length >= 0 && streamStart + length <= this.buf.length) {
        streamEnd = streamStart + length;
      } else {
        const endIdx = this.buf.indexOf('endstream', streamStart, 'latin1');
        streamEnd = endIdx >= 0 ? endIdx : streamStart;
      }
      return {
        type: 'stream',
        num: Number(numTok),
        gen: Number(genTok),
        dict: val.map,
        raw: this.buf.subarray(streamStart, streamEnd),
      };
    }
    return val;
  }

  getObject(objNum) {
    if (this.objCache.has(objNum)) return this.objCache.get(objNum);
    const entry = this.xref.get(objNum);
    if (!entry) return null;

    // 防止循环引用导致栈溢出
    this.objCache.set(objNum, null);
    let res = null;
    if (entry.type === 1) {
      res = this.readIndirectObjectAt(entry.offset);
    } else if (entry.type === 2) {
      res = this.readFromObjectStream(entry.stmObj, objNum);
    }
    this.objCache.set(objNum, res);
    return res;
  }

  readFromObjectStream(stmObjNum, targetObjNum) {
    let parsedStm = this.objStmCache.get(stmObjNum);
    if (!parsedStm) {
      const stm = this.getObject(stmObjNum);
      if (!stm || stm.type !== 'stream') return null;
      const decoded = this.decodeStream(stm);
      if (!decoded) return null;
      const n = Number(stm.dict.N) || 0;
      const first = Number(stm.dict.First) || 0;
      const p = new PdfParser(decoded, 0);
      const offsets = new Map();
      for (let i = 0; i < n; i++) {
        const oNum = Number(p.readToken());
        const oOff = Number(p.readToken());
        if (Number.isInteger(oNum) && Number.isInteger(oOff)) {
          offsets.set(oNum, first + oOff);
        }
      }
      parsedStm = { decoded, offsets };
      this.objStmCache.set(stmObjNum, parsedStm);
    }
    const off = parsedStm.offsets.get(targetObjNum);
    if (off === undefined) return null;
    const p = new PdfParser(parsedStm.decoded, off);
    return p.readValue();
  }

  resolve(val) {
    let cur = val;
    let guard = 0;
    while (cur && cur.type === 'ref' && guard < 8) {
      cur = this.getObject(cur.num);
      guard += 1;
    }
    return cur;
  }

  decodeStream(streamObj) {
    if (!streamObj || streamObj.type !== 'stream') return null;
    let data = streamObj.raw;
    const filterVal = this.resolve(streamObj.dict.Filter);
    const paramsVal = this.resolve(streamObj.dict.DecodeParms);

    const filters = [];
    if (filterVal && filterVal.type === 'name') filters.push(filterVal.value);
    else if (Array.isArray(filterVal)) {
      for (const f of filterVal) {
        const rf = this.resolve(f);
        if (rf && rf.type === 'name') filters.push(rf.value);
      }
    }

    const paramsList = Array.isArray(paramsVal) ? paramsVal : [paramsVal];

    for (let i = 0; i < filters.length; i++) {
      const name = filters[i];
      const dp = this.resolve(paramsList[i]);
      const dpMap = dp && dp.type === 'dict' ? dp.map : null;

      try {
        if (name === 'FlateDecode' || name === 'Fl') {
          data = inflateSafe(data);
          const predictor = dpMap ? Number(this.resolve(dpMap.Predictor) || 1) : 1;
          if (predictor >= 10) {
            const columns = Number(this.resolve(dpMap.Columns) || 1);
            const colors = Number(this.resolve(dpMap.Colors) || 1);
            const bpc = Number(this.resolve(dpMap.BitsPerComponent) || 8);
            data = unfilterPng(data, columns, colors, bpc);
          }
        } else if (name === 'ASCIIHexDecode' || name === 'AHx') {
          data = decodeAsciiHex(data);
        } else if (name === 'ASCII85Decode' || name === 'A85') {
          data = decodeAscii85(data);
        } else {
          this.warnings.push(`不支持的流过滤器: ${name}`);
          return null;
        }
      } catch (err) {
        this.warnings.push(`流解压失败(${name}): ${err.message}`);
        return null;
      }
    }
    return data;
  }

  getPages() {
    if (!this.trailer || !this.trailer.Root) return [];
    const catalog = this.resolve(this.trailer.Root);
    if (!catalog || catalog.type !== 'dict') return [];
    const pagesRoot = this.resolve(catalog.map.Pages);
    if (!pagesRoot || pagesRoot.type !== 'dict') return [];

    const result = [];
    const visited = new Set();

    const walk = (nodeRef, inheritedResources) => {
      if (nodeRef && nodeRef.type === 'ref') {
        if (visited.has(nodeRef.num)) return;
        visited.add(nodeRef.num);
      }
      const node = this.resolve(nodeRef);
      if (!node || node.type !== 'dict') return;
      const map = node.map;
      const res = map.Resources ? this.resolve(map.Resources) : inheritedResources;
      const typeObj = this.resolve(map.Type);
      const typeName = typeObj && typeObj.type === 'name' ? typeObj.value : '';

      if (typeName === 'Pages' && Array.isArray(map.Kids)) {
        for (const kid of map.Kids) {
          walk(kid, res);
        }
      } else if (typeName === 'Page' || map.Contents) {
        result.push({ pageDict: map, resources: res });
      }
    };

    walk(catalog.map.Pages, null);
    return result;
  }
}

/**
 * 解析 ToUnicode CMap 流
 */
function parseToUnicodeCMap(buf) {
  const str = buf.toString('latin1');
  const map = new Map();
  let codeLen = 1;

  // 检查 codespacerange 判断是否为 2 字节编码
  const csMatch = str.match(/begincodespacerange([\s\S]*?)endcodespacerange/);
  if (csMatch) {
    const hexes = csMatch[1].match(/<([0-9a-fA-F]+)>/g) || [];
    for (const h of hexes) {
      const byteLen = Math.ceil((h.length - 2) / 2);
      if (byteLen > codeLen) codeLen = byteLen;
    }
  }

  const hexToUnicode = (hexStr) => {
    if (!hexStr) return '';
    const clean = hexStr.length % 2 === 1 ? `0${hexStr}` : hexStr;
    const bytes = Buffer.from(clean, 'hex');
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      out += String.fromCharCode(code);
    }
    if (bytes.length === 1) {
      out = String.fromCharCode(bytes[0]);
    }
    return out;
  };

  // beginbfchar ... endbfchar
  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfcharRe.exec(str)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm;
    while ((pm = pairRe.exec(m[1])) !== null) {
      const srcByteLen = Math.ceil(pm[1].length / 2);
      if (srcByteLen > codeLen) codeLen = srcByteLen;
      map.set(parseInt(pm[1], 16), hexToUnicode(pm[2]));
    }
  }

  // beginbfrange ... endbfrange
  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrangeRe.exec(str)) !== null) {
    const body = m[1];
    const lineRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([\s\S]*?)\])/g;
    let lm;
    while ((lm = lineRe.exec(body)) !== null) {
      const start = parseInt(lm[1], 16);
      const end = parseInt(lm[2], 16);
      const srcByteLen = Math.ceil(lm[1].length / 2);
      if (srcByteLen > codeLen) codeLen = srcByteLen;
      if (end - start > 65536) continue;

      if (lm[3] !== undefined) {
        let dstCode = parseInt(lm[3], 16);
        for (let c = start; c <= end; c++) {
          if (dstCode <= 0xffff) {
            map.set(c, String.fromCharCode(dstCode));
          } else {
            map.set(c, String.fromCodePoint(dstCode));
          }
          dstCode += 1;
        }
      } else if (lm[4] !== undefined) {
        const items = lm[4].match(/<([0-9a-fA-F]+)>/g) || [];
        for (let i = 0; i < items.length && start + i <= end; i++) {
          map.set(start + i, hexToUnicode(items[i].slice(1, -1)));
        }
      }
    }
  }

  return { map, codeLen };
}

/**
 * 构建字体解码器
 */
function buildFontDecoder(doc, fontObj) {
  const font = doc.resolve(fontObj);
  const decoder = {
    toUnicode: null,
    codeLen: 1,
    differences: new Map(),
    isCid: false,
  };
  if (!font || font.type !== 'dict') return decoder;

  const subtype = doc.resolve(font.map.Subtype);
  if (subtype && subtype.type === 'name' && subtype.value === 'Type0') {
    decoder.isCid = true;
    decoder.codeLen = 2;
  }

  // 解析 /ToUnicode
  if (font.map.ToUnicode) {
    const tuStream = doc.resolve(font.map.ToUnicode);
    if (tuStream && tuStream.type === 'stream') {
      const decoded = doc.decodeStream(tuStream);
      if (decoded) {
        const parsed = parseToUnicodeCMap(decoded);
        decoder.toUnicode = parsed.map;
        decoder.codeLen = parsed.codeLen;
      }
    }
  }

  // 解析 /Encoding /Differences
  if (font.map.Encoding) {
    const enc = doc.resolve(font.map.Encoding);
    if (enc && enc.type === 'dict' && Array.isArray(enc.map.Differences)) {
      let curCode = 0;
      for (const item of enc.map.Differences) {
        if (typeof item === 'number') {
          curCode = item;
        } else if (item && item.type === 'name') {
          const ch = glyphNameToChar(item.value);
          if (ch) decoder.differences.set(curCode, ch);
          curCode += 1;
        }
      }
    }
  }

  return decoder;
}

function glyphNameToChar(name) {
  if (!name) return '';
  if (GLYPH_NAME_MAP[name]) return GLYPH_NAME_MAP[name];
  if (name.length === 1) return name;
  const uni = name.match(/^uni([0-9A-Fa-f]{4})$/);
  if (uni) return String.fromCharCode(parseInt(uni[1], 16));
  const u = name.match(/^u([0-9A-Fa-f]{4,6})$/);
  if (u) return String.fromCodePoint(parseInt(u[1], 16));
  return '';
}

function decodeTextBytes(bytes, fontDecoder) {
  if (!bytes || bytes.length === 0) return '';
  const step = fontDecoder && fontDecoder.codeLen === 2 ? 2 : 1;
  let out = '';

  if (step === 2) {
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      if (fontDecoder.toUnicode && fontDecoder.toUnicode.has(code)) {
        out += fontDecoder.toUnicode.get(code);
      } else if (code >= 0x20 && code <= 0x7e) {
        out += String.fromCharCode(code);
      } else if (fontDecoder.toUnicode && fontDecoder.toUnicode.has(bytes[i])) {
        out += fontDecoder.toUnicode.get(bytes[i]);
      }
    }
    return out;
  }

  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (fontDecoder && fontDecoder.toUnicode && fontDecoder.toUnicode.has(b)) {
      out += fontDecoder.toUnicode.get(b);
    } else if (fontDecoder && fontDecoder.differences && fontDecoder.differences.has(b)) {
      out += fontDecoder.differences.get(b);
    } else if (WIN_ANSI_HIGH[b]) {
      out += String.fromCharCode(WIN_ANSI_HIGH[b]);
    } else if (b >= 0x20 && b <= 0xff) {
      out += String.fromCharCode(b);
    } else if (b === 0x09 || b === 0x0a || b === 0x0d) {
      out += ' ';
    }
  }
  return out;
}

/**
 * 从页面内容流抽取文本（支持 Form XObject 递归）
 */
function extractTextFromContent(doc, contentBuf, resources, depth = 0) {
  if (!contentBuf || contentBuf.length === 0 || depth > 5) return '';

  const fonts = new Map();
  const resDict = resources && resources.type === 'dict' ? resources.map : null;
  if (resDict && resDict.Font) {
    const fontDict = doc.resolve(resDict.Font);
    if (fontDict && fontDict.type === 'dict') {
      for (const [k, v] of Object.entries(fontDict.map)) {
        fonts.set(k, buildFontDecoder(doc, v));
      }
    }
  }

  const xobjects = resDict && resDict.XObject ? doc.resolve(resDict.XObject) : null;

  const p = new PdfParser(contentBuf, 0);
  const operands = [];
  const chunks = [];
  let inText = false;
  let currentFont = null;
  let curX = 0;
  let curY = 0;
  let lastY = null;

  const appendText = (str) => {
    if (!str) return;
    chunks.push(str);
  };

  const maybeBreakLine = (newY) => {
    if (lastY !== null && Math.abs(newY - lastY) > 1.5) {
      chunks.push('\n');
    } else if (chunks.length > 0) {
      const prev = chunks[chunks.length - 1];
      if (prev && !/[\s\n]$/.test(prev)) {
        chunks.push(' ');
      }
    }
    lastY = newY;
  };

  while (p.pos < p.len) {
    const val = p.readValue();
    if (val === undefined) {
      p.pos += 1;
      continue;
    }

    if (val && val.type === 'op') {
      const op = val.value;
      if (op === 'BT') {
        inText = true;
        curX = 0;
        curY = 0;
      } else if (op === 'ET') {
        inText = false;
        if (chunks.length > 0 && chunks[chunks.length - 1] !== '\n') {
          chunks.push('\n');
        }
        lastY = null;
      } else if (op === 'Tf' && operands.length >= 2) {
        const fontNameObj = operands[operands.length - 2];
        if (fontNameObj && fontNameObj.type === 'name') {
          currentFont = fonts.get(fontNameObj.value) || null;
        }
      } else if ((op === 'Td' || op === 'TD') && operands.length >= 2) {
        const tx = Number(operands[operands.length - 2]) || 0;
        const ty = Number(operands[operands.length - 1]) || 0;
        curX += tx;
        curY += ty;
        if (inText) maybeBreakLine(curY);
      } else if (op === 'Tm' && operands.length >= 6) {
        const tx = Number(operands[operands.length - 2]) || 0;
        const ty = Number(operands[operands.length - 1]) || 0;
        curX = tx;
        curY = ty;
        if (inText) maybeBreakLine(curY);
      } else if (op === 'T*') {
        if (inText) chunks.push('\n');
      } else if (op === 'Tj' && operands.length >= 1) {
        const s = operands[operands.length - 1];
        if (s && s.type === 'str') {
          appendText(decodeTextBytes(s.bytes, currentFont));
        }
      } else if (op === 'TJ' && operands.length >= 1) {
        const arr = operands[operands.length - 1];
        if (Array.isArray(arr)) {
          let line = '';
          for (const item of arr) {
            if (item && item.type === 'str') {
              line += decodeTextBytes(item.bytes, currentFont);
            } else if (typeof item === 'number' && item < -180) {
              line += ' ';
            }
          }
          appendText(line);
        }
      } else if (op === "'" && operands.length >= 1) {
        chunks.push('\n');
        const s = operands[operands.length - 1];
        if (s && s.type === 'str') {
          appendText(decodeTextBytes(s.bytes, currentFont));
        }
      } else if (op === '"' && operands.length >= 3) {
        chunks.push('\n');
        const s = operands[operands.length - 1];
        if (s && s.type === 'str') {
          appendText(decodeTextBytes(s.bytes, currentFont));
        }
      } else if (op === 'Do' && operands.length >= 1 && xobjects && xobjects.type === 'dict') {
        const nameObj = operands[operands.length - 1];
        if (nameObj && nameObj.type === 'name' && xobjects.map[nameObj.value]) {
          const xobj = doc.resolve(xobjects.map[nameObj.value]);
          if (xobj && xobj.type === 'stream') {
            const sub = doc.resolve(xobj.dict.Subtype);
            if (sub && sub.type === 'name' && sub.value === 'Form') {
              const formBuf = doc.decodeStream(xobj);
              const formRes = xobj.dict.Resources ? doc.resolve(xobj.dict.Resources) : resources;
              const formText = extractTextFromContent(doc, formBuf, formRes, depth + 1);
              if (formText) chunks.push(formText + '\n');
            }
          }
        }
      }
      operands.length = 0;
    } else {
      operands.push(val);
    }
  }

  return chunks
    .join('')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 从 PDF 文件按页抽取纯文本
 *
 * @param {string} filePath PDF 文件路径
 * @returns {{ ok: boolean, pages: Array<{ page: number, text: string }>, totalChars: number, warnings: string[], error?: string }}
 */
function extractPdfText(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, pages: [], totalChars: 0, warnings: [], error: `文件不存在: ${filePath}` };
  }

  const buf = fs.readFileSync(filePath);
  const head = buf.subarray(0, Math.min(buf.length, 32)).toString('latin1');
  if (!head.includes('%PDF-')) {
    return { ok: false, pages: [], totalChars: 0, warnings: [], error: '文件不是有效的 PDF（缺少 %PDF- 文件头）' };
  }

  const doc = new PdfDocument(buf);
  doc.init();

  const pageEntries = doc.getPages();
  if (pageEntries.length === 0) {
    return {
      ok: false,
      pages: [],
      totalChars: 0,
      warnings: doc.warnings,
      error: doc.encrypted ? 'PDF 已加密，无法解析页面树' : '未能从 PDF 解析出任何页面',
    };
  }

  const pages = [];
  let totalChars = 0;

  for (let i = 0; i < pageEntries.length; i++) {
    const { pageDict, resources } = pageEntries[i];
    const contentsVal = doc.resolve(pageDict.Contents);
    const streamBuffers = [];

    if (contentsVal && contentsVal.type === 'stream') {
      const decoded = doc.decodeStream(contentsVal);
      if (decoded) streamBuffers.push(decoded);
    } else if (Array.isArray(contentsVal)) {
      for (const ref of contentsVal) {
        const stm = doc.resolve(ref);
        if (stm && stm.type === 'stream') {
          const decoded = doc.decodeStream(stm);
          if (decoded) streamBuffers.push(decoded);
        }
      }
    }

    const merged = streamBuffers.length > 0 ? Buffer.concat(streamBuffers) : Buffer.alloc(0);
    const text = extractTextFromContent(doc, merged, resources, 0);
    totalChars += text.length;
    pages.push({ page: i + 1, text });
  }

  // 统计有效可读字符（字母、数字、中文），过滤纯乱码或扫描件
  const readableChars = pages.reduce((sum, p) => {
    const m = p.text.match(/[A-Za-z0-9\u4e00-\u9fff]/g);
    return sum + (m ? m.length : 0);
  }, 0);

  if (readableChars < 10) {
    return {
      ok: false,
      pages,
      totalChars,
      warnings: doc.warnings,
      error: doc.encrypted
        ? 'PDF 已加密，未能提取有效文本'
        : '未能从 PDF 提取有效文本（可能为扫描件图片型 PDF 或使用了未支持的自定义编码）',
    };
  }

  return {
    ok: true,
    pages,
    totalChars,
    warnings: doc.warnings,
  };
}

module.exports = {
  extractPdfText,
  parseToUnicodeCMap,
};
