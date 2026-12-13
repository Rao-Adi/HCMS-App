// An uploaded .docx turned into HTML for the rich text editor, keeping how it looks in Word.
//
// This reads the document's own XML (document, styles, numbering, theme, relationships) instead of going through a generic converter, because
// what the client sees in Word is made of things such a converter drops: the colour / size / font a style gives a heading, the centred
// title, indents and spacing, shaded and bordered cells, column widths, the numbers of an automatic list, vertical alignment in a cell.
// Everything is RESOLVED here (document defaults -> paragraph style -> character style -> the run itself) and written onto the HTML
// in the vocabulary the editor and the Word export both understand (see quill-table-setup.ts and HtmlToOpenXmlConverter.cs):
//   inline : <strong> <em> <u> <s> <sub> <sup>, <span style="color / background-color / font-size (pt) / font-family / font-variant">
//   block  : class ql-align-*, style margin-left / margin-right / text-indent / margin-top / margin-bottom / line-height
//   lists  : <ol>/<ul><li data-list class="ql-indent-N"> -- only when the editor would number them the way Word does; any other
//            automatic number (continued after a table, "1.1", "A)", "8.0" ...) is written as the text Word shows, so it is never wrong
//   tables : <colgroup><col width=px>, colspan / rowspan, per-cell style (background, the four borders, vertical-align)
// Known limits: a table inside a table cell is written as lines of text (the editor's table cannot nest); text boxes, headers and footers
// are not part of the content; a page break is dropped.

import JSZip from 'jszip';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const VML = 'urn:schemas-microsoft-com:vml';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';

// ── tiny XML helpers ───────────────────────────────────────────────────────

function kids(el: Element | null | undefined, local: string, ns: string = W): Element[] {
  if (!el) return [];
  return Array.from(el.children).filter((c) => c.localName === local && c.namespaceURI === ns);
}
function kid(el: Element | null | undefined, local: string, ns: string = W): Element | null {
  return kids(el, local, ns)[0] ?? null;
}
function wattr(el: Element | null | undefined, name: string): string | null {
  if (!el) return null;
  return el.getAttributeNS(W, name) ?? el.getAttribute('w:' + name);
}
// A toggle (<w:b/>, <w:b w:val="0"/>): on unless it says false.
function toggle(el: Element | null): boolean | undefined {
  if (!el) return undefined;
  const v = (wattr(el, 'val') || '').toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'none');
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Marks where a page break sits inside a paragraph's inline HTML until the paragraph is split around it.
const PAGE_BREAK = '\u0001PB\u0001';
const PAGE_BREAK_HTML = '<div class="dx-page-break"></div>';
const px = (twips: number) => Math.round((twips / 15) * 10) / 10;

// ── properties ─────────────────────────────────────────────────────────────

interface RPr { b?: boolean; i?: boolean; u?: boolean; strike?: boolean; color?: string; size?: number; font?: string; hl?: string; shd?: string; vert?: 'sub' | 'sup'; caps?: boolean; smallCaps?: boolean; vanish?: boolean }
interface PPr { pbb?: boolean; jc?: string; left?: number; right?: number; first?: number; before?: number; after?: number; line?: number; lineRule?: string; rtl?: boolean; numId?: string; ilvl?: number }
interface Border { val: string; sz: number; color: string }
type Edges = { top?: Border; bottom?: Border; left?: Border; right?: Border; insideH?: Border; insideV?: Border };

const HIGHLIGHT: Record<string, string> = {
  yellow: 'FFFF00', green: '00FF00', cyan: '00FFFF', magenta: 'FF00FF', blue: '0000FF', red: 'FF0000', darkBlue: '000080', darkCyan: '008080',
  darkGreen: '008000', darkMagenta: '800080', darkRed: '800000', darkYellow: '808000', darkGray: '808080', lightGray: 'C0C0C0', black: '000000', white: 'FFFFFF',
};
const hex6 = (v: string | null) => (v && /^[0-9a-f]{6}$/i.test(v) ? v.toUpperCase() : undefined);

interface Ctx {
  styles: Map<string, StyleDef>;
  defaultsR: RPr;
  defaultsP: PPr;
  fonts: { major: string; minor: string };
  numbering: Numbering;
  rels: Map<string, { target: string; external: boolean }>;
  images: Map<string, string>; // relationship id -> data uri
  footnotes: Element[];        // footnote bodies referenced so far, in order
  footnoteSource: Map<string, Element>;
}

interface StyleDef {
  id: string; type: string; name: string; basedOn?: string; r: RPr; p: PPr; tblBorders?: Edges; tblPr?: Element | null; el: Element;
}

function parseRPr(el: Element | null, ctx: Pick<Ctx, 'fonts'>): RPr {
  const r: RPr = {};
  if (!el) return r;
  const b = toggle(kid(el, 'b')); if (b !== undefined) r.b = b;
  const i = toggle(kid(el, 'i')); if (i !== undefined) r.i = i;
  const strike = toggle(kid(el, 'strike')) ?? toggle(kid(el, 'dstrike')); if (strike !== undefined) r.strike = strike;
  const u = kid(el, 'u'); if (u) { const v = (wattr(u, 'val') || 'single').toLowerCase(); r.u = v !== 'none'; }
  const color = kid(el, 'color'); if (color) { const v = wattr(color, 'val'); r.color = hex6(v) ?? (v === 'auto' ? '' : undefined); }
  const sz = kid(el, 'sz'); if (sz && Number(wattr(sz, 'val')) > 0) r.size = Number(wattr(sz, 'val')) / 2;
  const hl = kid(el, 'highlight'); if (hl) { const v = wattr(hl, 'val') || ''; r.hl = v === 'none' ? '' : HIGHLIGHT[v]; }
  const shd = kid(el, 'shd'); if (shd) { const f = wattr(shd, 'fill'); r.shd = hex6(f) ?? (f === 'auto' ? '' : undefined); }
  const va = kid(el, 'vertAlign'); if (va) { const v = wattr(va, 'val'); r.vert = v === 'subscript' ? 'sub' : v === 'superscript' ? 'sup' : undefined; }
  const caps = toggle(kid(el, 'caps')); if (caps !== undefined) r.caps = caps;
  const sc = toggle(kid(el, 'smallCaps')); if (sc !== undefined) r.smallCaps = sc;
  const vanish = toggle(kid(el, 'vanish')); if (vanish !== undefined) r.vanish = vanish;
  const rf = kid(el, 'rFonts');
  if (rf) {
    const theme = wattr(rf, 'asciiTheme') || wattr(rf, 'hAnsiTheme');
    const name = wattr(rf, 'ascii') || wattr(rf, 'hAnsi') || wattr(rf, 'cs');
    if (theme) r.font = /major/i.test(theme) ? ctx.fonts.major : ctx.fonts.minor;
    else if (name) r.font = name;
  }
  return r;
}

function parsePPr(el: Element | null): PPr {
  const p: PPr = {};
  if (!el) return p;
  const jc = kid(el, 'jc'); if (jc) p.jc = wattr(jc, 'val') || undefined;
  const ind = kid(el, 'ind');
  if (ind) {
    const left = wattr(ind, 'left') ?? wattr(ind, 'start'); if (left !== null) p.left = Number(left);
    const right = wattr(ind, 'right') ?? wattr(ind, 'end'); if (right !== null) p.right = Number(right);
    const hanging = wattr(ind, 'hanging'); const firstLine = wattr(ind, 'firstLine');
    if (hanging !== null) p.first = -Number(hanging); else if (firstLine !== null) p.first = Number(firstLine);
  }
  const sp = kid(el, 'spacing');
  if (sp) {
    const before = wattr(sp, 'before'); if (before !== null) p.before = Number(before);
    const after = wattr(sp, 'after'); if (after !== null) p.after = Number(after);
    const line = wattr(sp, 'line'); if (line !== null) { p.line = Number(line); p.lineRule = wattr(sp, 'lineRule') || 'auto'; }
  }
  if (kid(el, 'pageBreakBefore')) p.pbb = toggle(kid(el, 'pageBreakBefore'));
  if (kid(el, 'bidi')) p.rtl = toggle(kid(el, 'bidi'));
  const numPr = kid(el, 'numPr');
  if (numPr) {
    const id = wattr(kid(numPr, 'numId'), 'val'); if (id !== null) p.numId = id;
    const lv = wattr(kid(numPr, 'ilvl'), 'val'); if (lv !== null) p.ilvl = Number(lv);
  }
  return p;
}

const merge = <T extends object>(base: T, over: T): T => {
  const out: any = { ...base };
  Object.entries(over).forEach(([k, v]) => { if (v !== undefined) out[k] = v; });
  return out;
};

// ── borders ────────────────────────────────────────────────────────────────

function parseBorder(el: Element | null): Border | undefined {
  if (!el) return undefined;
  const val = (wattr(el, 'val') || '').toLowerCase();
  if (!val) return undefined;
  return { val, sz: Number(wattr(el, 'sz') || 4), color: hex6(wattr(el, 'color')) ?? '000000' };
}
function parseEdges(el: Element | null): Edges {
  if (!el) return {};
  return {
    top: parseBorder(kid(el, 'top')), bottom: parseBorder(kid(el, 'bottom')),
    left: parseBorder(kid(el, 'left') ?? kid(el, 'start')), right: parseBorder(kid(el, 'right') ?? kid(el, 'end')),
    insideH: parseBorder(kid(el, 'insideH')), insideV: parseBorder(kid(el, 'insideV')),
  };
}
function cssBorder(b: Border | undefined): string {
  if (!b || b.val === 'none' || b.val === 'nil') return 'none';
  const width = Math.max(1, Math.round((b.sz / 8) * (4 / 3)));
  const style = b.val.includes('dash') ? 'dashed' : b.val.includes('dot') ? 'dotted' : b.val === 'double' ? 'double' : 'solid';
  return `${style === 'double' ? Math.max(3, width) : width}px ${style} #${b.color}`;
}

// ── numbering ──────────────────────────────────────────────────────────────

interface LevelDef { fmt: string; text: string; start: number; left?: number; hanging?: number; r?: RPr }
interface Numbering { levels: (numId: string) => LevelDef[]; override: (numId: string, lvl: number) => number | undefined }

function parseNumbering(xml: Document | null, fonts: { major: string; minor: string }, styleNum: Map<string, string>): Numbering {
  const abstracts = new Map<string, Map<number, LevelDef>>();
  const links = new Map<string, string>(); // abstractNum that only points at a numbering style (numStyleLink)
  const nums = new Map<string, { abstractId: string; startOverride: Map<number, number> }>();
  if (xml) {
    Array.from(xml.getElementsByTagNameNS(W, 'abstractNum')).forEach((an) => {
      const lv = new Map<number, LevelDef>();
      kids(an, 'lvl').forEach((l) => {
        const ind = kid(kid(l, 'pPr'), 'ind');
        lv.set(Number(wattr(l, 'ilvl')), {
          fmt: wattr(kid(l, 'numFmt'), 'val') || 'decimal',
          text: wattr(kid(l, 'lvlText'), 'val') ?? '',
          start: Number(wattr(kid(l, 'start'), 'val') ?? 1),
          left: ind ? Number(wattr(ind, 'left') ?? wattr(ind, 'start') ?? 0) : undefined,
          hanging: ind && wattr(ind, 'hanging') !== null ? Number(wattr(ind, 'hanging')) : undefined,
          r: parseRPr(kid(l, 'rPr'), { fonts }),
        });
      });
      abstracts.set(wattr(an, 'abstractNumId') || '', lv);
      const link = wattr(kid(an, 'numStyleLink'), 'val');
      if (link) links.set(wattr(an, 'abstractNumId') || '', link);
    });
    Array.from(xml.getElementsByTagNameNS(W, 'num')).forEach((n) => {
      const so = new Map<number, number>();
      kids(n, 'lvlOverride').forEach((o) => { const s = kid(o, 'startOverride'); if (s) so.set(Number(wattr(o, 'ilvl')), Number(wattr(s, 'val'))); });
      nums.set(wattr(n, 'numId') || '', { abstractId: wattr(kid(n, 'abstractNumId'), 'val') || '', startOverride: so });
    });
  }
  return {
    levels: (numId) => {
      // A list that takes its levels from a numbering style (numStyleLink) is looked up through that style's own list.
      let id = numId; let abstractId = nums.get(id)?.abstractId ?? '';
      for (let g = 0; g < 5 && links.has(abstractId) && !(abstracts.get(abstractId)?.size); g++) {
        const next = styleNum.get(links.get(abstractId) as string);
        if (!next || next === id) break;
        id = next; abstractId = nums.get(id)?.abstractId ?? '';
      }
      const lv = abstracts.get(abstractId);
      return lv && lv.size ? Array.from({ length: 9 }, (_, i) => lv.get(i) ?? { fmt: 'decimal', text: `%${i + 1}.`, start: 1 }) : [];
    },
    override: (numId, lvl) => nums.get(numId)?.startOverride.get(lvl),
  };
}

function formatNumber(fmt: string, n: number): string {
  const alpha = (v: number) => { let s = ''; for (let k = v; k > 0; k = Math.floor((k - 1) / 26)) s = String.fromCharCode(97 + ((k - 1) % 26)) + s; return s; };
  const roman = (v: number) => {
    const t: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let s = ''; let rest = v; t.forEach(([val, sym]) => { while (rest >= val) { s += sym; rest -= val; } }); return s;
  };
  switch (fmt) {
    case 'lowerLetter': return alpha(n);
    case 'upperLetter': return alpha(n).toUpperCase();
    case 'lowerRoman': return roman(n);
    case 'upperRoman': return roman(n).toUpperCase();
    case 'decimalZero': return n < 10 ? '0' + n : String(n);
    case 'none': return '';
    default: return String(n);
  }
}

// ── the converter ──────────────────────────────────────────────────────────

class Converter {
  private numState = new Map<string, (number | undefined)[]>();
  private footnoteOrder: string[] = [];

  constructor(private ctx: Ctx, private zip: JSZip) {}

  // The style chain of a style id, base first.
  private chain(id: string | undefined): StyleDef[] {
    const out: StyleDef[] = [];
    for (let g = 0; id && g < 12; g++) {
      const s = this.ctx.styles.get(id);
      if (!s) break;
      out.unshift(s);
      id = s.basedOn;
    }
    return out;
  }

  private paraStyleId(pEl: Element): string | undefined {
    return wattr(kid(kid(pEl, 'pPr'), 'pStyle'), 'val') || this.defaultStyle('paragraph');
  }
  private defaultStyle(type: string): string | undefined {
    for (const s of this.ctx.styles.values()) if (s.type === type && s.el.getAttributeNS(W, 'default') === '1') return s.id;
    return undefined;
  }

  private paraProps(pEl: Element): { p: PPr; r: RPr; styleId?: string } {
    const styleId = this.paraStyleId(pEl);
    let p = this.ctx.defaultsP; let r = this.ctx.defaultsR;
    this.chain(styleId).forEach((s) => { p = merge(p, s.p); r = merge(r, s.r); });
    p = merge(p, parsePPr(kid(pEl, 'pPr')));
    // The paragraph mark's own run properties do not style the text; only the paragraph style's run properties do (applied above).
    return { p, r, styleId };
  }

  // ── runs ─────────────────────────────────────────────────────────────────

  private runProps(rEl: Element, base: RPr, extra?: RPr): RPr {
    let r = base;
    const rs = wattr(kid(kid(rEl, 'rPr'), 'rStyle'), 'val');
    this.chain(rs ?? undefined).forEach((s) => { r = merge(r, s.r); });
    if (extra) r = merge(r, extra);
    return merge(r, parseRPr(kid(rEl, 'rPr'), this.ctx));
  }

  private span(text: string, r: RPr): string {
    if (!text) return '';
    let t = esc(r.caps ? text.toUpperCase() : text);
    const css: string[] = [];
    if (r.color) css.push(`color:#${r.color}`);
    const bg = r.hl || r.shd; if (bg) css.push(`background-color:#${bg}`);
    if (r.size) css.push(`font-size:${r.size}pt`);
    if (r.font) css.push(`font-family:${esc(r.font)}`);
    if (r.smallCaps) css.push('font-variant:small-caps');
    if (css.length) t = `<span style="${css.join(';')}">${t}</span>`;
    if (r.vert === 'sub') t = `<sub>${t}</sub>`;
    if (r.vert === 'sup') t = `<sup>${t}</sup>`;
    if (r.strike) t = `<s>${t}</s>`;
    if (r.u) t = `<u>${t}</u>`;
    if (r.i) t = `<em>${t}</em>`;
    if (r.b) t = `<strong>${t}</strong>`;
    return t;
  }

  private text(s: string): string {
    // Tabs and runs of spaces must survive the editor's whitespace collapsing.
    return s.replace(/\t/g, '    ').replace(/ {2,}/g, (m) => ' ' + ' '.repeat(m.length - 1));
  }

  private image(el: Element): string {
    const blip = el.getElementsByTagNameNS(A, 'blip')[0];
    let rid = blip ? blip.getAttributeNS(R, 'embed') : null;
    let w: number | undefined; let h: number | undefined;
    if (blip) {
      const ext = el.getElementsByTagNameNS(WP, 'extent')[0];
      if (ext) { w = Math.round(Number(ext.getAttribute('cx')) / 9525); h = Math.round(Number(ext.getAttribute('cy')) / 9525); }
    } else {
      const im = el.getElementsByTagNameNS(VML, 'imagedata')[0];
      rid = im ? im.getAttributeNS(R, 'id') : null;
      const shape = el.getElementsByTagNameNS(VML, 'shape')[0];
      const m = (shape?.getAttribute('style') || '').match(/width:([\d.]+)pt;height:([\d.]+)pt/);
      if (m) { w = Math.round(Number(m[1]) * (4 / 3)); h = Math.round(Number(m[2]) * (4 / 3)); }
    }
    const src = rid ? this.ctx.images.get(rid) : undefined;
    if (!src) return '';
    return `<img src="${src}"${w ? ` width="${w}"` : ''}${h ? ` height="${h}"` : ''}>`;
  }

  // The inline HTML of a paragraph (or of the text of a footnote).
  private inline(pEl: Element, base: RPr, extra?: RPr): { html: string; extraBlocks: string[] } {
    let html = '';
    const extraBlocks: string[] = [];
    const fieldStack: { sep: boolean }[] = [];
    const skipping = () => fieldStack.some((f) => !f.sep);

    const runEl = (rEl: Element, href?: string) => {
      const r = this.runProps(rEl, base, extra);
      if (r.vanish) return;
      let buf = '';
      const flush = () => { if (buf) { const s = this.span(this.text(buf), href ? merge(r, { u: true }) : r); html += href ? `<a href="${esc(href)}">${s}</a>` : s; buf = ''; } };
      Array.from(rEl.children).forEach((c) => {
        const n = c.localName;
        if (n === 'fldChar') {
          const t = wattr(c, 'fldCharType');
          if (t === 'begin') fieldStack.push({ sep: false });
          else if (t === 'separate' && fieldStack.length) fieldStack[fieldStack.length - 1].sep = true;
          else if (t === 'end') fieldStack.pop();
          return;
        }
        if (skipping()) return;
        if (n === 't') buf += c.textContent ?? '';
        else if (n === 'tab' || n === 'ptab') buf += '\t';
        else if (n === 'noBreakHyphen') buf += '-';
        else if (n === 'br' || n === 'cr') { flush(); html += wattr(c, 'type') === 'page' ? PAGE_BREAK : '<br>'; }
        else if (n === 'drawing' || n === 'pict') { flush(); html += this.image(c); this.textBoxes(c, extraBlocks); }
        else if (n === 'AlternateContent') {
          const choice = kid(c, 'Choice', MC) ?? kid(c, 'Fallback', MC);
          if (choice) { flush(); Array.from(choice.children).forEach((d) => { html += this.image(d); this.textBoxes(d, extraBlocks); }); }
        } else if (n === 'footnoteReference') {
          flush();
          const id = wattr(c, 'id') || '';
          if (!this.footnoteOrder.includes(id)) this.footnoteOrder.push(id);
          html += `<sup>[${this.footnoteOrder.indexOf(id) + 1}]</sup>`;
        }
      });
      flush();
    };

    const walk = (el: Element, href?: string) => {
      Array.from(el.children).forEach((c) => {
        const n = c.localName;
        if (c.namespaceURI === MC) { const ch = kid(c, 'Choice', MC) ?? kid(c, 'Fallback', MC); if (ch) walk(ch, href); return; }
        if (n === 'r') runEl(c, href);
        else if (n === 'hyperlink') {
          const rid = c.getAttributeNS(R, 'id');
          const rel = rid ? this.ctx.rels.get(rid) : undefined;
          walk(c, rel?.external ? rel.target : href);
        } else if (n === 'ins' || n === 'smartTag' || n === 'fldSimple' || n === 'customXml' || n === 'moveTo') walk(c, href);
        else if (n === 'sdt') walk(kid(c, 'sdtContent') ?? c, href);
      });
    };
    walk(pEl);
    return { html, extraBlocks };
  }

  // Paragraphs inside a text box: the editor has no text boxes, so their text follows the paragraph it was anchored to.
  private textBoxes(el: Element, out: string[]): void {
    Array.from(el.getElementsByTagNameNS(W, 'txbxContent')).forEach((box) => {
      if (box.parentElement?.closest('txbxContent')) return;
      out.push(this.blocks(Array.from(box.children), 'box'));
    });
  }

  // ── paragraphs ───────────────────────────────────────────────────────────

  private blockStyle(p: PPr, opts: { list?: boolean } = {}): { cls: string; style: string } {
    const cls: string[] = [];
    if (p.jc === 'center') cls.push('ql-align-center');
    else if (p.jc === 'right' || (p.jc === 'end' && !p.rtl)) cls.push('ql-align-right');
    else if (p.jc === 'both' || p.jc === 'distribute') cls.push('ql-align-justify');
    if (p.rtl) cls.push('ql-direction-rtl');
    const css: string[] = [];
    if (!opts.list) {
      if (p.left) css.push(`margin-left:${px(p.left)}px`);
      if (p.right) css.push(`margin-right:${px(p.right)}px`);
      if (p.first) css.push(`text-indent:${px(p.first)}px`);
    }
    if (p.before) css.push(`margin-top:${px(p.before)}px`);
    if (p.after) css.push(`margin-bottom:${px(p.after)}px`);
    if (p.line) {
      // 'auto' is a multiple of the single line (240); the editor's line-height is the same multiple of the font's natural line (about 1.2).
      if (p.lineRule === 'auto') css.push(`line-height:${Math.round((p.line / 240) * 1.2 * 100) / 100}`);
      else css.push(`line-height:${px(p.line)}px`);
    }
    return { cls: cls.join(' '), style: css.join(';') };
  }

  // One paragraph -> a block of HTML, or a list item waiting to be grouped.
  private paragraph(pEl: Element, extra?: RPr, allowBreaks = false): { html?: string; item?: ListItem; extraBlocks: string[] } {
    const { p, r, styleId } = this.paraProps(pEl);
    const { html: rawInline, extraBlocks } = this.inline(pEl, r, extra);
    // Page breaks only make sense between the paragraphs of the body; elsewhere (a table cell, a list item) they are dropped.
    const breaks = allowBreaks;
    const inlineHtml = breaks ? rawInline : rawInline.split(PAGE_BREAK).join('');

    if (p.numId && p.numId !== '0') {
      const levels = this.ctx.numbering.levels(p.numId);
      const level = Math.min(p.ilvl ?? 0, 8);
      const def = levels[level];
      if (def) {
        const label = this.nextLabel(p.numId, level, levels);
        // The number looks like the paragraph mark (and the numbering level): bold section numbers, the heading's font ...
        const labelR = merge(merge(r, def.r ?? {}), parseRPr(kid(kid(pEl, 'pPr'), 'rPr'), this.ctx));
        return { item: { level, bullet: def.fmt === 'bullet', label, labelHtml: this.span(this.text(label), labelR), def, inline: inlineHtml || '<br>', p }, extraBlocks };
      }
    }

    const style = this.ctx.styles.get(styleId || '');
    const name = (style?.name || '').toLowerCase();
    const hm = /^heading ([1-6])$/.exec(name) ?? (/^Heading([1-6])$/.exec(styleId || ''));
    const tag = hm ? `h${hm[1]}` : 'p';
    const { cls, style: css } = this.blockStyle(p);
    const open = `<${tag}${cls ? ` class="${cls}"` : ''}${css ? ` style="${css}"` : ''}>`;
    const parts = inlineHtml.split(PAGE_BREAK);
    let html = '';
    if (breaks && p.pbb) html += PAGE_BREAK_HTML;
    parts.forEach((seg, i) => {
      // A segment is written unless it is empty AND a page break touches it (the paragraph that only held the break).
      if (seg || parts.length === 1) html += `${open}${seg || '<br>'}</${tag}>`;
      if (i < parts.length - 1) html += PAGE_BREAK_HTML;
    });
    // A section break that starts a new page ends this paragraph.
    const sect = kid(kid(pEl, 'pPr'), 'sectPr');
    if (breaks && sect && (wattr(kid(sect, 'type'), 'val') || 'nextPage') !== 'continuous') html += PAGE_BREAK_HTML;
    return { html, extraBlocks };
  }

  private nextLabel(numId: string, level: number, levels: LevelDef[]): string {
    let st = this.numState.get(numId);
    if (!st) { st = []; this.numState.set(numId, st); }
    const start = st[level] === undefined ? (this.ctx.numbering.override(numId, level) ?? levels[level].start) : (st[level] as number) + 1;
    st[level] = start;
    for (let l = level + 1; l < st.length; l++) st[l] = undefined;
    return levels[level].text.replace(/%(\d)/g, (_m, d) => {
      const idx = Number(d) - 1;
      const lv = levels[idx];
      return lv ? formatNumber(lv.fmt, (st as number[])[idx] ?? lv.start) : '';
    });
  }

  // A run of consecutive list paragraphs. A real editor list for every item the editor would number as Word does; the rest as text.
  private flushList(items: ListItem[], where: string): string {
    let out = '';
    let open: 'ol' | 'ul' | '' = '';
    let sim: number[] = [];
    const close = () => { if (open) { out += `</${open}>`; open = ''; } };
    const quill = (level: number, n: number) => formatNumber(['decimal', 'lowerLetter', 'lowerRoman'][level % 3], n) + '.';

    items.forEach((it) => {
      let real = it.bullet;
      if (!it.bullet) {
        const n = (sim[it.level] ?? 0) + 1;
        // (In a table cell the editor draws a list number without its full stop, so a numbered cell is written as the text Word shows.)
        real = where !== 'cell' && it.label === quill(it.level, n);
        if (real) { sim[it.level] = n; sim.length = it.level + 1; }
      } else {
        sim.length = it.level + 1;
      }
      if (real) {
        const tag = it.bullet ? 'ul' : 'ol';
        if (open && open !== tag) close();
        if (!open) { out += `<${tag}>`; open = tag; }
        out += `<li data-list="${it.bullet ? 'bullet' : 'ordered'}"${it.level ? ` class="ql-indent-${it.level}"` : ''}>${it.inline}</li>`;
      } else {
        close();
        sim = [];
        const left = it.p.left ?? it.def.left ?? 0; const hanging = it.p.first !== undefined && it.p.first < 0 ? -it.p.first : it.def.hanging ?? 0;
        const { cls, style } = this.blockStyle({ ...it.p, left: undefined, right: undefined, first: undefined }, {});
        const css = [`margin-left:${px(left)}px`, hanging ? `text-indent:-${px(hanging)}px` : '', style].filter(Boolean).join(';');
        out += `<p${cls ? ` class="${cls}"` : ''} style="${css}">${it.labelHtml}   ${it.inline}</p>`;
      }
    });
    close();
    return out;
  }

  // ── a sequence of block elements (body, cell, text box, footnote) ───────

  blocks(els: Element[], where: 'body' | 'cell' | 'box' | 'note', cond?: CellCond): string {
    let out = '';
    let pending: ListItem[] = [];
    const flush = () => { if (pending.length) { out += this.flushList(pending, where); pending = []; } };

    const handle = (el: Element) => {
      const n = el.localName;
      if (el.namespaceURI === MC) { const ch = kid(el, 'Choice', MC) ?? kid(el, 'Fallback', MC); if (ch) Array.from(ch.children).forEach(handle); return; }
      if (n === 'p') {
        const res = this.paragraph(el, cond?.r, where === 'body');
        if (res.item) pending.push(res.item); else { flush(); out += res.html; }
        if (res.extraBlocks.length) { flush(); out += res.extraBlocks.join(''); }
      } else if (n === 'tbl') {
        flush();
        out += where === 'cell' ? this.flatTable(el) : this.table(el);
      } else if (n === 'sdt') {
        Array.from(kid(el, 'sdtContent')?.children ?? []).forEach(handle);
      }
    };
    els.forEach(handle);
    flush();
    return out;
  }

  // A table inside a cell cannot be nested in the editor: each row becomes a line, its cells separated by tabs.
  private flatTable(tbl: Element): string {
    return kids(tbl, 'tr').map((tr) => {
      const text = kids(tr, 'tc').map((tc) => Array.from(tc.getElementsByTagNameNS(W, 'p')).map((p) => this.inline(p, this.ctx.defaultsR).html.replace(/<[^>]+>/g, '')).join(' ')).join('    ');
      return `<p>${text || '<br>'}</p>`;
    }).join('');
  }

  // ── tables ───────────────────────────────────────────────────────────────

  private table(tbl: Element): string {
    const tblPr = kid(tbl, 'tblPr');
    const styleId = wattr(kid(tblPr, 'tblStyle'), 'val') || this.defaultStyle('table');
    const styleChain = this.chain(styleId);

    // Borders of the table: the style's, then the table's own.
    let tableEdges: Edges = {};
    styleChain.forEach((s) => { tableEdges = { ...tableEdges, ...stripUndefined(s.tblBorders ?? {}) }; });
    tableEdges = { ...tableEdges, ...stripUndefined(parseEdges(kid(tblPr, 'tblBorders'))) };

    // Which conditional parts of the style apply (tblLook).
    const look = kid(tblPr, 'tblLook');
    const lookVal = parseInt(wattr(look, 'val') || '0', 16) || 0;
        const flag = (name: string, bit: number) => { const a = wattr(look, name); return a !== null ? !(a === '0' || a === 'false') : (lookVal & bit) !== 0; };
    const firstRow = flag('firstRow', 0x20); const lastRow = flag('lastRow', 0x40);
    const firstCol = flag('firstColumn', 0x80); const lastCol = flag('lastColumn', 0x100);
    const noHBand = flag('noHBand', 0x200);

    const condOf = (type: string): CellCond => {
      let cond: CellCond = {};
      styleChain.forEach((s) => {
        kids(s.el, 'tblStylePr').filter((x) => wattr(x, 'type') === type).forEach((x) => {
          const shd = kid(kid(x, 'tcPr'), 'shd');
          cond = {
            r: merge(cond.r ?? {}, parseRPr(kid(x, 'rPr'), this.ctx)),
            fill: hex6(wattr(shd, 'fill')) ?? cond.fill,
            edges: { ...(cond.edges ?? {}), ...stripUndefined(parseEdges(kid(kid(x, 'tcPr'), 'tcBorders'))) },
          };
        });
      });
      return cond;
    };

    // The grid: every row's cells with the column they start in and what they span.
    const grid = kids(kid(tbl, 'tblGrid'), 'gridCol').map((c) => Number(wattr(c, 'w')));
    interface Cell { el: Element; col: number; span: number; vm: 'restart' | 'continue' | ''; rowSpan: number }
    const rows: Cell[][] = kids(tbl, 'tr').map((tr) => {
      const cells: Cell[] = [];
      let col = Number(wattr(kid(kid(tr, 'trPr'), 'gridBefore'), 'val') || 0);
      const cellEls = kids(tr, 'tc');
      cellEls.forEach((tc) => {
        const tcPr = kid(tc, 'tcPr');
        const span = Number(wattr(kid(tcPr, 'gridSpan'), 'val') || 1);
        const vmEl = kid(tcPr, 'vMerge');
        const vm = vmEl ? ((wattr(vmEl, 'val') || 'continue') === 'restart' ? 'restart' : 'continue') : '';
        cells.push({ el: tc, col, span, vm, rowSpan: 1 });
        col += span;
      });
      return cells;
    });
    const colCount = Math.max(grid.length, ...rows.map((r) => r.reduce((a, c) => Math.max(a, c.col + c.span), 0)));
    rows.forEach((cells, ri) => cells.forEach((c) => {
      if (c.vm !== 'restart') return;
      for (let k = ri + 1; k < rows.length; k++) {
        const below = rows[k].find((x) => x.col === c.col && x.vm === 'continue');
        if (!below) break;
        c.rowSpan++;
      }
    }));

    // Widths: the grid, shrunk when wider than the page text (a table never runs off the page).
    let cols = grid.length === colCount && grid.every((w) => w > 0) ? grid.map((w) => px(w)) : [];
    const total = cols.reduce((a, b) => a + b, 0);
    if (total > 624) cols = cols.map((w) => Math.max(14, Math.round((w * 624) / total)));

    let out = '<table>';
    if (cols.length) out += `<colgroup>${cols.map((w) => `<col width="${w}">`).join('')}</colgroup>`;
    out += '<tbody>';
    rows.forEach((cells, ri) => {
      out += '<tr>';
      const before = Number(wattr(kid(kid(kids(tbl, 'tr')[ri], 'trPr'), 'gridBefore'), 'val') || 0);
      if (before > 0) out += `<td${before > 1 ? ` colspan="${before}"` : ''} style="border:none"><p><br></p></td>`;
      cells.forEach((c) => {
        if (c.vm === 'continue') return;
        const tcPr = kid(c.el, 'tcPr');

        // Conditional parts of the table style that apply to this cell, weakest first.
        const conds: CellCond[] = [condOf('wholeTable')];
        const bandRow = firstRow ? ri - 1 : ri;
        if (!noHBand && bandRow >= 0 && !(firstRow && ri === 0)) conds.push(condOf(bandRow % 2 === 0 ? 'band1Horz' : 'band2Horz'));
        if (firstCol && c.col === 0) conds.push(condOf('firstCol'));
        if (lastCol && c.col + c.span === colCount) conds.push(condOf('lastCol'));
        if (firstRow && ri === 0) conds.push(condOf('firstRow'));
        if (lastRow && ri === rows.length - 1) conds.push(condOf('lastRow'));
        let cond: CellCond = {};
        conds.forEach((x) => { cond = { r: merge(cond.r ?? {}, x.r ?? {}), fill: x.fill ?? cond.fill, edges: { ...(cond.edges ?? {}), ...(x.edges ?? {}) } }; });

        // Fill: the cell's own, else the style's.
        const shdEl = kid(tcPr, 'shd');
        const own = hex6(wattr(shdEl, 'fill'));
        const fill = own ?? (wattr(shdEl, 'fill') === 'auto' ? undefined : cond.fill);

        // The four borders: the cell's own, else the style's cell borders, else the table's (outer at the edge, inside elsewhere).
        const cellEdges = parseEdges(kid(tcPr, 'tcBorders'));
        const lastRowOfCell = ri + c.rowSpan - 1;
        const pick = (own: Border | undefined, cs: Border | undefined, outer: Border | undefined, inner: Border | undefined, atEdge: boolean) =>
          cssBorder(own ?? cs ?? (atEdge ? outer : inner));
        const css: string[] = [
          `border-top:${pick(cellEdges.top, cond.edges?.top, tableEdges.top, tableEdges.insideH, ri === 0)}`,
          `border-bottom:${pick(cellEdges.bottom, cond.edges?.bottom, tableEdges.bottom, tableEdges.insideH, lastRowOfCell === rows.length - 1)}`,
          `border-left:${pick(cellEdges.left, cond.edges?.left, tableEdges.left, tableEdges.insideV, c.col === 0)}`,
          `border-right:${pick(cellEdges.right, cond.edges?.right, tableEdges.right, tableEdges.insideV, c.col + c.span >= colCount)}`,
        ];
        if (fill) css.push(`background-color:#${fill}`);
        const va = wattr(kid(tcPr, 'vAlign'), 'val');
        if (va === 'center') css.push('vertical-align:middle'); else if (va === 'bottom') css.push('vertical-align:bottom');

        let inner = this.blocks(Array.from(c.el.children), 'cell', cond);
        if (!inner) inner = '<p><br></p>';
        out += `<td${c.span > 1 ? ` colspan="${c.span}"` : ''}${c.rowSpan > 1 ? ` rowspan="${c.rowSpan}"` : ''} style="${css.join(';')}">${inner}</td>`;
      });
      out += '</tr>';
    });
    return out + '</tbody></table>';
  }

  footnotesHtml(): string {
    return this.footnoteOrder.map((id, i) => {
      const fn = this.ctx.footnoteSource.get(id);
      return fn ? `<p><sup>[${i + 1}]</sup> ${Array.from(fn.getElementsByTagNameNS(W, 'p')).map((p) => this.inline(p, this.ctx.defaultsR).html).join(' ')}</p>` : '';
    }).join('');
  }
}

interface ListItem { level: number; bullet: boolean; label: string; labelHtml: string; def: LevelDef; inline: string; p: PPr }
interface CellCond { r?: RPr; fill?: string; edges?: Edges }
const stripUndefined = (e: Edges): Edges => Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Edges;

// ── entry point ────────────────────────────────────────────────────────────

const parseXml = (xml: string | undefined) => (xml ? new DOMParser().parseFromString(xml, 'application/xml') : null);

export async function convertDocxToHtml(buffer: ArrayBuffer): Promise<{ value: string }> {
  const zip = await JSZip.loadAsync(buffer);
  const read = (p: string) => zip.file(p)?.async('string');
  const doc = parseXml(await read('word/document.xml'));
  if (!doc) throw new Error('Not a Word document.');
  const stylesDoc = parseXml(await read('word/styles.xml'));
  const numberingDoc = parseXml(await read('word/numbering.xml'));
  const themeDoc = parseXml(await read('word/theme/theme1.xml'));
  const relsDoc = parseXml(await read('word/_rels/document.xml.rels'));
  const footDoc = parseXml(await read('word/footnotes.xml'));

  const font = (tag: string) => themeDoc?.getElementsByTagNameNS(A, tag)[0]?.getElementsByTagNameNS(A, 'latin')[0]?.getAttribute('typeface') || '';
  const fonts = { major: font('majorFont') || 'Calibri Light', minor: font('minorFont') || 'Calibri' };

  const styles = new Map<string, StyleDef>();
  const dd = stylesDoc?.getElementsByTagNameNS(W, 'docDefaults')[0] ?? null;
  const defaultsR = parseRPr(kid(kid(dd, 'rPrDefault'), 'rPr'), { fonts });
  const defaultsP = parsePPr(kid(kid(dd, 'pPrDefault'), 'pPr'));
  Array.from(stylesDoc?.getElementsByTagNameNS(W, 'style') ?? []).forEach((s) => {
    const id = wattr(s, 'styleId') || '';
    styles.set(id, {
      id, type: wattr(s, 'type') || '', name: wattr(kid(s, 'name'), 'val') || '', basedOn: wattr(kid(s, 'basedOn'), 'val') || undefined,
      r: parseRPr(kid(s, 'rPr'), { fonts }), p: parsePPr(kid(s, 'pPr')),
      tblBorders: parseEdges(kid(kid(s, 'tblPr'), 'tblBorders')), tblPr: kid(s, 'tblPr'), el: s,
    });
  });

  const styleNum = new Map<string, string>();
  styles.forEach((s) => { if (s.p.numId) styleNum.set(s.id, s.p.numId); });

  const rels = new Map<string, { target: string; external: boolean }>();
  Array.from(relsDoc?.getElementsByTagName('Relationship') ?? []).forEach((r) => {
    rels.set(r.getAttribute('Id') || '', { target: r.getAttribute('Target') || '', external: r.getAttribute('TargetMode') === 'External' });
  });
  const images = new Map<string, string>();
  const mime: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml' };
  for (const [id, rel] of rels) {
    const ext = rel.target.split('.').pop()?.toLowerCase() ?? '';
    if (rel.external || !mime[ext]) continue;
    const file = zip.file('word/' + rel.target.replace(/^\//, '').replace(/^word\//, ''));
    if (file) images.set(id, `data:${mime[ext]};base64,${await file.async('base64')}`);
  }

  const footnoteSource = new Map<string, Element>();
  Array.from(footDoc?.getElementsByTagNameNS(W, 'footnote') ?? []).forEach((f) => footnoteSource.set(wattr(f, 'id') || '', f));

  const ctx: Ctx = { styles, defaultsR, defaultsP, fonts, numbering: parseNumbering(numberingDoc, fonts, styleNum), rels, images, footnotes: [], footnoteSource };
  const conv = new Converter(ctx, zip);
  const body = doc.getElementsByTagNameNS(W, 'body')[0];
  const html = conv.blocks(Array.from(body.children), 'body') + conv.footnotesHtml();
  return { value: html };
}
