// Pasting formatted content (Word, Google Docs, web pages, Excel, Outlook ...) into the rich text editor.
//
// What Word puts on the clipboard is not clean HTML: a <style> block with the document's styles (MsoNormal, MsoTableGrid ...), paragraphs that
// carry their list in "mso-list" with the number written as text, tables whose widths, borders and shading sit in classes and in "mso-" hints.
// Handed to the editor as it is, the editor's own paste reads little of it: tables lose their column widths and borders, every list item starts
// over at "a.", text runs across cell borders.
//
// This turns the pasted HTML into the same HTML an uploaded Word file is turned into (docx-to-html.ts) -- the one the editor and the Word export
// already agree on -- so a pasted document and an uploaded one look the same. The browser does the heavy part: the pasted HTML is laid out in a
// hidden frame, so every class, inherited property and default of the <style> block is resolved to the value Word meant (getComputedStyle).
//
// Any pasted HTML goes through it (Word is the one with the most structure to keep, but Google Docs, a web page or an Excel range arrive the same
// way and have the same problems). Left alone: content copied inside the editor itself (it already is in the editor's HTML) and plain text (Notepad,
// a PDF, "paste as text"), which the editor pastes line by line as it always did.

const NBSP = ' ';
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const r1 = (n: number) => Math.round(n * 10) / 10;
const PAGE_BREAK = '\u0001PB\u0001';
const PAGE_BREAK_HTML = '<div class="dx-page-break"></div>';
const MAX_TABLE_WIDTH = 624;

/** True when the clipboard HTML was written by Word. */
export function isWordHtml(html: string | null | undefined): boolean {
  return !!html && /urn:schemas-microsoft-com:office:(word|office)|<o:p>|class=["']?Mso[A-Za-z]|mso-[a-z-]+\s*:/i.test(html);
}

/** HTML the editor wrote itself (copy / paste inside the editor): already in the editor's format, converting it again would only damage it. */
export function isEditorHtml(html: string | null | undefined): boolean {
  return !!html && /class=["'][^"']*\bql-|data-list=|<temporary|ql-table-better|ql-editor/i.test(html);
}

interface Fmt { b?: boolean; i?: boolean; u?: boolean; s?: boolean; color?: string; bg?: string; size?: number; font?: string; sc?: boolean; sub?: boolean; sup?: boolean; href?: string }
interface Run { text?: string; fmt: Fmt; br?: boolean; pb?: boolean; img?: string }
interface ListItem { level: number; bullet: boolean; label: string; labelFmt: Fmt; inline: string; left: number; hanging: number; cls: string; lineCss: string }

const hex = (css: string): string | undefined => {
  const m = /rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+%?))?/.exec(css || '');
  if (!m) return undefined;
  if (m[4] !== undefined && parseFloat(m[4]) === 0) return undefined; // fully transparent
  return [m[1], m[2], m[3]].map((v) => Math.min(255, Number(v)).toString(16).padStart(2, '0')).join('').toUpperCase();
};

const SKIP_TAGS = new Set(['STYLE', 'SCRIPT', 'META', 'LINK', 'TITLE', 'XML', 'HEAD', 'O:P', 'NOSCRIPT', 'TEMPLATE', 'AREA', 'MAP']);
const BLOCK_TAGS = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'TABLE', 'BLOCKQUOTE', 'PRE', 'CENTER', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'FIGURE', 'ADDRESS', 'LI', 'DL', 'DT', 'DD', 'FORM', 'FIELDSET']);
const GENERIC_FONTS = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'symbol', 'wingdings', 'wingdings 2', 'wingdings 3', 'webdings', 'ui-serif', 'ui-sans-serif']);
const BULLET_LABEL = /^[·•●○o§▪■□◦–\-*◘➢]$/;

function toLetters(n: number): string {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(97 + ((x - 1) % 26)) + s;
  return s;
}
function toRoman(n: number): string {
  const t: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let s = ''; let x = n;
  for (const [v, r] of t) while (x >= v) { s += r; x -= v; }
  return s;
}
/** The number the editor itself draws for the n-th item of an ordered list at this depth. */
const quillLabel = (level: number, n: number) => (level % 3 === 0 ? String(n) : level % 3 === 1 ? toLetters(n) : toRoman(n)) + '.';

class WordHtmlConverter {
  constructor(private win: Window, private doc: Document) {}

  private cs(el: Element): CSSStyleDeclaration { return this.win.getComputedStyle(el); }
  private styleAttr(el: Element): string { return (el.getAttribute('style') || '').toLowerCase().replace(/\s+/g, ''); }

  private skip(el: Element): boolean {
    if (SKIP_TAGS.has(el.tagName) || /^(V|W|M|X):/.test(el.tagName)) return true;
    const st = this.styleAttr(el);
    if (st.includes('display:none') || st.includes('mso-hide:all')) return true;
    return false;
  }

  private pageBreakBefore(el: Element): boolean { const st = this.styleAttr(el); return st.includes('page-break-before:always') || st.includes('break-before:page'); }
  private pageBreakAfter(el: Element): boolean { const st = this.styleAttr(el); return st.includes('page-break-after:always') || st.includes('break-after:page'); }

  // ── text and runs ────────────────────────────────────────────────────────

  private fmtOf(el: Element, root: Element): Fmt {
    const cs = this.cs(el);
    const f: Fmt = {};
    const fw = cs.fontWeight;
    if (fw === 'bold' || parseInt(fw, 10) >= 600) f.b = true;
    if (cs.fontStyle === 'italic' || cs.fontStyle === 'oblique') f.i = true;
    // Underline, strike-through, highlight and sub/superscript are set on the element that carries them and are not inherited by the text
    // inside: look up through the paragraph for them.
    let inLink = false;
    for (let n: Element | null = el; n; n = n.parentElement) {
      const c = n === el ? cs : this.cs(n);
      const dec = c.textDecorationLine || c.textDecoration || '';
      if (dec.includes('underline')) f.u = true;
      if (dec.includes('line-through')) f.s = true;
      if (!f.bg) { const bg = hex(c.backgroundColor); if (bg && bg !== 'FFFFFF' && n.tagName !== 'TD' && n.tagName !== 'TH' && n.tagName !== 'TR' && n.tagName !== 'TABLE') f.bg = bg; }
      if (c.verticalAlign === 'sub' || n.tagName === 'SUB') f.sub = true;
      if (c.verticalAlign === 'super' || n.tagName === 'SUP') f.sup = true;
      if (n.tagName === 'S' || n.tagName === 'STRIKE' || n.tagName === 'DEL') f.s = true;
      if (n.tagName === 'A') inLink = true;
      if (n === root) break;
    }
    const color = hex(cs.color);
    if (color && color !== '000000' && !inLink) f.color = color;
    if (inLink) delete f.u; // a link looks like one in the editor
    const px = parseFloat(cs.fontSize);
    if (px > 0) f.size = Math.round(px * 0.75 * 2) / 2;
    const fam = (cs.fontFamily || '').split(',')[0].replace(/["']/g, '').trim();
    if (fam && !fam.startsWith('-') && !GENERIC_FONTS.has(fam.toLowerCase())) f.font = fam;
    if (cs.fontVariantCaps === 'small-caps') f.sc = true;
    return f;
  }

  private span(text: string, f: Fmt, upper = false): string {
    if (!text) return '';
    let t = esc(upper ? text.toUpperCase() : text);
    const css: string[] = [];
    if (f.color) css.push(`color:#${f.color}`);
    if (f.bg) css.push(`background-color:#${f.bg}`);
    if (f.size) css.push(`font-size:${f.size}pt`);
    if (f.font) css.push(`font-family:${esc(f.font)}`);
    if (f.sc) css.push('font-variant:small-caps');
    if (css.length) t = `<span style="${css.join(';')}">${t}</span>`;
    if (f.sub) t = `<sub>${t}</sub>`;
    if (f.sup) t = `<sup>${t}</sup>`;
    if (f.s) t = `<s>${t}</s>`;
    if (f.u) t = `<u>${t}</u>`;
    if (f.i) t = `<em>${t}</em>`;
    if (f.b) t = `<strong>${t}</strong>`;
    if (f.href) t = `<a href="${esc(f.href)}">${t}</a>`;
    return t;
  }

  private sameFmt(a: Fmt, b: Fmt): boolean { return JSON.stringify(a) === JSON.stringify(b); }

  /** Collects the runs of an element's inline content. */
  private runs(parent: Node, root: Element, out: Run[], href?: string): void {
    this.runsOf(Array.from(parent.childNodes), root, out, href);
  }

  private runsOf(nodes: Node[], root: Element, out: Run[], href?: string): void {
    nodes.forEach((n) => {
      if (n.nodeType === 3) {
        const el = n.parentElement;
        if (!el) return;
        const data = (n as Text).data;
        if (!data) return;
        const fmt = this.fmtOf(el, root);
        if (href) fmt.href = href;
        const ecs = this.cs(el);
        const upper = ecs.textTransform === 'uppercase';
        const text = upper ? data.toUpperCase() : data;
        if (/^pre/.test(ecs.whiteSpace)) {
          // Preformatted (a <pre>, text copied from a code editor): lines and spaces are real.
          text.replace(/\r\n?/g, '\n').split('\n').forEach((line, i) => {
            if (i > 0) out.push({ br: true, fmt: {} });
            if (line) out.push({ text: line.replace(/\t/g, NBSP.repeat(4)).replace(/ /g, NBSP), fmt });
          });
          return;
        }
        out.push({ text, fmt });
        return;
      }
      if (n.nodeType !== 1) return;
      const el = n as Element;
      if (this.skip(el)) return;
      if (/mso-list:\s*ignore/i.test(el.getAttribute('style') || '')) return; // the list number, handled by the list code
      if (el.tagName === 'BR') {
        if (this.pageBreakBefore(el) || this.pageBreakAfter(el) || /mso-break-type/i.test(el.getAttribute('style') || '')) out.push({ pb: true, fmt: {} });
        else out.push({ br: true, fmt: {} });
        return;
      }
      if (el.tagName === 'IMG') {
        const src = el.getAttribute('data-src') || el.getAttribute('src') || '';
        // Only a picture the editor can reach: an inline (data:) or web one. The file:// path Word writes for a pasted picture belongs to the
        // other computer's disk and cannot be read by a web page.
        if (/^(data:image\/|https?:)/i.test(src)) {
          const w = parseInt(el.getAttribute('width') || '', 10); const h = parseInt(el.getAttribute('height') || '', 10);
          out.push({ img: `<img src="${esc(src)}"${w ? ` width="${w}"` : ''}${h ? ` height="${h}"` : ''}>`, fmt: {} });
        }
        return;
      }
      if (this.pageBreakBefore(el) && el.tagName === 'SPAN') out.push({ pb: true, fmt: {} });
      if (el.tagName === 'A') {
        const h = el.getAttribute('href') || '';
        this.runs(el, root, out, /^(https?:|mailto:)/i.test(h) ? h : href);
        return;
      }
      this.runs(el, root, out, href);
      if (this.pageBreakAfter(el) && el.tagName === 'SPAN') out.push({ pb: true, fmt: {} });
    });
  }

  /** Runs -> inline HTML. HTML whitespace rules first (a line break in Word's source is a space), then runs of spaces kept visible. */
  private inlineHtml(runs: Run[]): string {
    // Collapse whitespace across run boundaries like a browser would.
    let prevSpace = true; // nothing yet: leading space is dropped
    const items: Run[] = [];
    for (const r of runs) {
      if (r.text !== undefined) {
        let t = r.text.replace(/[ \t\r\n\f]+/g, ' ');
        if (prevSpace && t.startsWith(' ')) t = t.slice(1);
        if (!t) continue;
        prevSpace = t.endsWith(' ');
        items.push({ ...r, text: t });
      } else {
        if (r.br || r.pb) prevSpace = true; else prevSpace = false;
        items.push(r);
      }
    }
    // A browser's placeholder <br> at the end of a paragraph that has text is not a line break.
    if (items.length > 1 && items[items.length - 1].br && items.slice(0, -1).some((r) => r.text !== undefined || r.img)) items.pop();
    // trailing space of the paragraph / before a line break
    for (let i = items.length - 1; i >= 0; i--) {
      const r = items[i];
      if (r.text !== undefined) { r.text = r.text.replace(/ +$/, ''); if (r.text) break; items.splice(i, 1); }
      else if (r.br || r.pb) continue;
      else break;
    }
    // Merge neighbours with the same format.
    const merged: Run[] = [];
    for (const r of items) {
      const last = merged[merged.length - 1];
      if (r.text !== undefined && last && last.text !== undefined && this.sameFmt(last.fmt, r.fmt)) last.text += r.text;
      else merged.push({ ...r });
    }
    return merged.map((r) => {
      if (r.pb) return PAGE_BREAK;
      if (r.br) return '<br>';
      if (r.img) return r.img;
      // Runs of spaces must survive the editor's whitespace collapsing.
      const t = (r.text as string).replace(/\t/g, NBSP.repeat(4)).replace(/ {2,}/g, (m) => ' ' + NBSP.repeat(m.length - 1));
      return this.span(t, r.fmt);
    }).join('');
  }

  // ── paragraphs ───────────────────────────────────────────────────────────

  private blockCss(el: Element, opts: { list?: boolean } = {}): { cls: string; style: string } {
    const cs = this.cs(el);
    const cls: string[] = [];
    const ta = cs.textAlign;
    if (ta === 'center') cls.push('ql-align-center');
    else if (ta === 'right' || ta === '-webkit-right') cls.push('ql-align-right');
    else if (ta === 'justify') cls.push('ql-align-justify');
    if (cs.direction === 'rtl') cls.push('ql-direction-rtl');
    const css: string[] = [];
    const num = (v: string) => { const n = parseFloat(v); return isNaN(n) ? 0 : n; };
    if (!opts.list) {
      const ml = num(cs.marginLeft); const mr = num(cs.marginRight); const ti = num(cs.textIndent);
      if (ml > 0.5) css.push(`margin-left:${r1(ml)}px`);
      if (mr > 0.5) css.push(`margin-right:${r1(mr)}px`);
      if (Math.abs(ti) > 0.5) css.push(`text-indent:${r1(ti)}px`);
    }
    const mt = num(cs.marginTop); const mb = num(cs.marginBottom);
    if (mt > 0.5) css.push(`margin-top:${r1(mt)}px`);
    if (mb > 0.5) css.push(`margin-bottom:${r1(mb)}px`);
    const lh = this.lineHeight(el, cs);
    if (lh) css.push(lh);
    return { cls: cls.join(' '), style: css.join(';') };
  }

  // A proportional line height (Word's "1.15 lines", written as a percentage) is a multiple of the font's own line, about 1.2 of the size;
  // an exact or at-least height (in points) stays a length.
  private lineHeight(el: Element, cs: CSSStyleDeclaration): string {
    const raw = (el.getAttribute('style') || '').toLowerCase();
    const m = /line-height:\s*([\d.]+)(%|pt|px|in|cm|mm)?/.exec(raw);
    const px = parseFloat(cs.lineHeight);
    const fs = parseFloat(cs.fontSize);
    if (cs.lineHeight === 'normal' || isNaN(px) || !fs) return '';
    if (m && m[2] && m[2] !== '%') return `line-height:${r1(px)}px`;
    const multiple = px / fs;
    if (Math.abs(multiple - 1) < 0.03 || multiple < 0.5) return '';
    return `line-height:${Math.round(multiple * 1.2 * 100) / 100}`;
  }

  /** A paragraph element -> a block, or a list item waiting to be grouped. */
  private paragraph(el: Element, where: 'body' | 'cell'): { html?: string; item?: ListItem } {
    const style = el.getAttribute('style') || '';
    const list = /mso-list:\s*(?!none)[^;]*?level(\d+)/i.exec(style);
    const runs: Run[] = [];
    this.runs(el, el, runs);
    const inline = this.inlineHtml(runs);

    if (list) {
      // The number Word wrote as text, in a span marked "mso-list:Ignore".
      const ign = Array.from(el.querySelectorAll('span')).find((s) => /mso-list:\s*ignore/i.test(s.getAttribute('style') || ''));
      const label = (ign?.textContent || '').replace(/[\s ]+/g, ' ').trim();
      const fam = ign ? (this.cs(ign).fontFamily || '').toLowerCase() : '';
      // A bullet is a single symbol character (or any single character drawn in Symbol / Wingdings).
      const bullet = !!label && [...label].length === 1 && (BULLET_LABEL.test(label) || /symbol|wingdings/.test(fam));
      const lab: Run[] = [];
      if (ign) this.runsOfLabel(ign, el, lab);
      const cs = this.cs(el);
      const ml = parseFloat(cs.marginLeft) || 0; const ti = parseFloat(cs.textIndent) || 0;
      const { cls, style: css } = this.blockCss(el, { list: true });
      return {
        item: {
          level: Math.max(0, Math.min(8, parseInt(list[1], 10) - 1)), bullet, label,
          labelFmt: lab.length && lab[0].text !== undefined ? lab[0].fmt : {}, inline: inline || '<br>',
          left: Math.max(0, ml), hanging: ti < 0 ? -ti : 0, cls, lineCss: css,
        },
      };
    }

    const hm = /^H([1-6])$/.exec(el.tagName);
    const tag = hm ? `h${hm[1]}` : 'p';
    const { cls, style: css } = this.blockCss(el);
    const open = `<${tag}${cls ? ` class="${cls}"` : ''}${css ? ` style="${css}"` : ''}>`;
    const parts = inline.split(PAGE_BREAK);
    let html = '';
    if (where === 'body' && this.pageBreakBefore(el)) html += PAGE_BREAK_HTML;
    parts.forEach((seg, i) => {
      if (seg || parts.length === 1) html += `${open}${seg || '<br>'}</${tag}>`;
      if (i < parts.length - 1 && where === 'body') html += PAGE_BREAK_HTML;
    });
    if (where === 'body' && this.pageBreakAfter(el)) html += PAGE_BREAK_HTML;
    return { html };
  }

  private runsOfLabel(ign: Element, root: Element, out: Run[]): void {
    const el = ign.firstChild?.nodeType === 3 ? ign : (Array.from(ign.querySelectorAll('*')).find((x) => x.firstChild?.nodeType === 3) as Element) || ign;
    const t = (ign.textContent || '').replace(/[\s ]+/g, ' ').trim();
    if (t) out.push({ text: t, fmt: this.fmtOf(el, root) });
  }

  // A run of consecutive list paragraphs: a real editor list for each item the editor would number the way Word does, the rest as text.
  private flushList(items: ListItem[], where: 'body' | 'cell'): string {
    let out = '';
    let open: 'ol' | 'ul' | '' = '';
    let sim: number[] = [];
    const close = () => { if (open) { out += `</${open}>`; open = ''; } };
    items.forEach((it) => {
      let real = it.bullet;
      if (!it.bullet) {
        const n = (sim[it.level] ?? 0) + 1;
        // (In a table cell the editor draws a list number without its full stop, so a numbered cell is written as the text Word shows.)
        real = where !== 'cell' && it.label === quillLabel(it.level, n);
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
        const css = [`margin-left:${r1(it.left)}px`, it.hanging ? `text-indent:-${r1(it.hanging)}px` : '', it.lineCss].filter(Boolean).join(';');
        const label = it.bullet ? '•' : it.label;
        out += `<p${it.cls ? ` class="${it.cls}"` : ''} style="${css}">${this.span(label, it.labelFmt)}${NBSP.repeat(3)}${it.inline}</p>`;
      }
    });
    close();
    return out;
  }

  // Real HTML lists (<ul>/<ol>) -- Word itself does not write them, other sources of "Word-like" HTML do.
  private realList(list: Element, level: number, out: ListItem[]): void {
    const lcs = this.cs(list);
    const lst = (lcs.listStyleType || '').toLowerCase();
    const ordered = list.tagName === 'OL' ? !/^(disc|circle|square|none)$/.test(lst) : /^(decimal|lower-|upper-)/.test(lst);
    let n = parseInt(list.getAttribute('start') || '1', 10) || 1;
    const type = list.getAttribute('type') || (/^lower-(alpha|latin)$/.test(lst) ? 'a' : /^upper-(alpha|latin)$/.test(lst) ? 'A' : lst === 'lower-roman' ? 'i' : lst === 'upper-roman' ? 'I' : '');
    Array.from(list.children).forEach((li) => {
      if (li.tagName === 'UL' || li.tagName === 'OL') { this.realList(li, level + 1, out); return; } // a list nested straight inside a list (Google Docs)
      if (li.tagName !== 'LI' || this.skip(li)) return;
      const runs: Run[] = [];
      // the text of the item itself, not of its nested lists
      this.runsOf(Array.from(li.childNodes).filter((c) => !(c.nodeType === 1 && /^(UL|OL)$/.test((c as Element).tagName))), li, runs);
      const label = ordered ? (type === 'a' ? toLetters(n) : type === 'A' ? toLetters(n).toUpperCase() : type === 'i' ? toRoman(n) : type === 'I' ? toRoman(n).toUpperCase() : String(n)) + '.' : '';
      out.push({ level, bullet: !ordered, label, labelFmt: {}, inline: this.inlineHtml(runs) || '<br>', left: 36 * (level + 1), hanging: 18, cls: '', lineCss: '' });
      n++;
      li.querySelectorAll(':scope > ul, :scope > ol').forEach((sub) => this.realList(sub, level + 1, out));
    });
  }

  // ── a sequence of block elements ─────────────────────────────────────────

  blocks(nodes: Node[], where: 'body' | 'cell'): string {
    let out = '';
    let pending: ListItem[] = [];
    let loose: Node[] = [];
    const flushList = () => { if (pending.length) { out += this.flushList(pending, where); pending = []; } };
    const flushLoose = () => {
      if (!loose.length) return;
      const holder = loose[0].parentElement;
      const runs: Run[] = [];
      if (holder) this.runsOf(loose, holder, runs);
      const html = this.inlineHtml(runs);
      if (html.replace(/<[^>]+>/g, '').replace(PAGE_BREAK, '').trim() || html.includes('<img') || html.includes(PAGE_BREAK)) {
        const parts = html.split(PAGE_BREAK);
        parts.forEach((seg, i) => {
          if (seg) { const cs = holder && holder.tagName !== 'BODY' && holder.tagName !== 'HTML' ? this.blockCss(holder) : { cls: '', style: '' }; out += `<p${cs.cls ? ` class="${cs.cls}"` : ''}${cs.style ? ` style="${cs.style}"` : ''}>${seg}</p>`; }
          if (i < parts.length - 1 && where === 'body') out += PAGE_BREAK_HTML;
        });
      }
      loose = [];
    };

    nodes.forEach((n) => {
      if (n.nodeType === 3) { if ((n as Text).data.trim() || loose.length) loose.push(n); return; }
      if (n.nodeType !== 1) return;
      const el = n as Element;
      if (this.skip(el)) return;
      if (!BLOCK_TAGS.has(el.tagName) && el.tagName !== 'BR' && el.tagName !== 'IMG' && el.querySelector('p,div,table,ul,ol,li,h1,h2,h3,h4,h5,h6,blockquote,pre')) {
        // Google Docs wraps everything in <b id="docs-internal-guid">, other sources in a <span> or <font>: the blocks inside are what count.
        flushLoose();
        flushList();
        out += this.blocks(Array.from(el.childNodes), where);
        return;
      }
      if (!BLOCK_TAGS.has(el.tagName)) {
        // A page break on its own, between blocks.
        if (el.tagName === 'BR' && !loose.length) { flushList(); if (this.pageBreakBefore(el) || /mso-break-type/i.test(el.getAttribute('style') || '')) { if (where === 'body') out += PAGE_BREAK_HTML; } else out += '<p><br></p>'; return; }
        loose.push(el);
        return;
      }
      flushLoose();
      const tag = el.tagName;
      if (tag === 'TABLE') { flushList(); out += where === 'cell' ? this.flatTable(el as HTMLTableElement) : this.table(el as HTMLTableElement); return; }
      if (tag === 'UL' || tag === 'OL') {
        flushList();
        const items: ListItem[] = [];
        this.realList(el, 0, items);
        out += this.flushList(items, where);
        return;
      }
      const hasBlockChild = Array.from(el.children).some((c) => BLOCK_TAGS.has(c.tagName) && !this.skip(c));
      if ((tag === 'DIV' || tag === 'CENTER' || tag === 'BLOCKQUOTE' || tag === 'SECTION' || tag === 'ARTICLE' || tag === 'FORM' || tag === 'FIELDSET') && hasBlockChild) {
        flushList();
        if (where === 'body' && this.pageBreakBefore(el)) out += PAGE_BREAK_HTML;
        out += this.blocks(Array.from(el.childNodes), where);
        if (where === 'body' && this.pageBreakAfter(el)) out += PAGE_BREAK_HTML;
        return;
      }
      const res = this.paragraph(el, where);
      if (res.item) pending.push(res.item); else { flushList(); out += res.html; }
    });
    flushLoose();
    flushList();
    return out;
  }

  /** The inline HTML of loose nodes, without a paragraph around it. */
  inlineOnly(nodes: Node[]): string {
    const holder = nodes.find((n) => n.parentElement)?.parentElement;
    if (!holder) return '';
    const runs: Run[] = [];
    this.runsOf(nodes, holder, runs);
    return this.inlineHtml(runs).split(PAGE_BREAK).join('');
  }

  // A table inside a cell cannot be nested in the editor: each row becomes a line, its cells separated by spaces.
  private flatTable(tbl: HTMLTableElement): string {
    return Array.from(tbl.rows).map((tr) => {
      const text = Array.from(tr.cells).map((c) => (c.textContent || '').replace(/[\s ]+/g, ' ').trim()).join(NBSP.repeat(4));
      return `<p>${esc(text) || '<br>'}</p>`;
    }).join('');
  }

  // ── tables ───────────────────────────────────────────────────────────────

  private length(v: string | null | undefined): number | undefined {
    const m = /^\s*([\d.]+)\s*(px|pt|in|cm|mm|%)?\s*$/i.exec(v || '');
    if (!m) return undefined;
    const n = parseFloat(m[1]);
    switch ((m[2] || 'px').toLowerCase()) {
      case 'pt': return n * (4 / 3);
      case 'in': return n * 96;
      case 'cm': return (n * 96) / 2.54;
      case 'mm': return (n * 96) / 25.4;
      case '%': return undefined;
      default: return n;
    }
  }

  private edge(cs: CSSStyleDeclaration, side: 'Top' | 'Right' | 'Bottom' | 'Left'): string {
    const style = (cs as any)[`border${side}Style`] as string;
    const w = parseFloat((cs as any)[`border${side}Width`]);
    if (!style || style === 'none' || style === 'hidden' || !(w > 0)) return 'none';
    const color = hex((cs as any)[`border${side}Color`]) || '000000';
    const kind = style === 'dashed' ? 'dashed' : style === 'dotted' ? 'dotted' : style === 'double' ? 'double' : 'solid';
    const width = Math.max(1, Math.round(w));
    return `${kind === 'double' ? Math.max(3, width) : width}px ${kind} #${color}`;
  }

  private table(tbl: HTMLTableElement): string {
    const rows = Array.from(tbl.rows).filter((r) => !this.skip(r));
    if (!rows.length) return '';

    // The grid: the column each cell starts in, taking the cells above that run down into a row into account.
    interface Cell { el: HTMLTableCellElement; row: number; col: number; cs: number; rs: number }
    const cells: Cell[] = [];
    const taken: boolean[][] = [];
    rows.forEach((tr, ri) => {
      taken[ri] = taken[ri] || [];
      let col = 0;
      Array.from(tr.cells).forEach((el) => {
        if (this.skip(el)) return;
        while (taken[ri][col]) col++;
        const cs = Math.max(1, el.colSpan || 1); const rs = Math.max(1, Math.min(el.rowSpan || 1, rows.length - ri));
        for (let r = 0; r < rs; r++) { taken[ri + r] = taken[ri + r] || []; for (let c = 0; c < cs; c++) taken[ri + r][col + c] = true; }
        cells.push({ el, row: ri, col, cs, rs });
        col += cs;
      });
    });
    const colCount = Math.max(1, ...cells.map((c) => c.col + c.cs));

    // Column widths: what Word wrote on the cells (width="61" / width:45.9pt), the columns of single cells first, the spanning cells fill in
    // the rest. Whatever is still unknown is taken from the laid-out table.
    const widths: (number | undefined)[] = new Array(colCount).fill(undefined);
    const specified = (el: HTMLElement) => this.length(el.style.width) ?? this.length(el.getAttribute('width'));
    cells.filter((c) => c.cs === 1).forEach((c) => { const w = specified(c.el); if (w) widths[c.col] = Math.max(widths[c.col] ?? 0, w); });
    cells.filter((c) => c.cs > 1).forEach((c) => {
      const w = specified(c.el); if (!w) return;
      const unknown: number[] = []; let known = 0;
      for (let k = c.col; k < c.col + c.cs; k++) { if (widths[k] === undefined) unknown.push(k); else known += widths[k] as number; }
      if (unknown.length && w > known) unknown.forEach((k) => (widths[k] = (w - known) / unknown.length));
    });
    for (let k = 0; k < colCount; k++) {
      if (widths[k] !== undefined) continue;
      const one = cells.find((c) => c.col === k && c.cs === 1);
      const any = one ?? cells.find((c) => c.col <= k && k < c.col + c.cs);
      widths[k] = any ? Math.max(14, any.el.getBoundingClientRect().width / any.cs) : 60;
    }
    let cols = (widths as number[]).map((w) => Math.max(14, Math.round(w)));
    const total = cols.reduce((a, b) => a + b, 0);
    if (total > MAX_TABLE_WIDTH) cols = cols.map((w) => Math.max(14, Math.round((w * MAX_TABLE_WIDTH) / total)));

    let out = '<table>';
    out += `<colgroup>${cols.map((w) => `<col width="${w}">`).join('')}</colgroup><tbody>`;
    rows.forEach((tr, ri) => {
      out += '<tr>';
      cells.filter((c) => c.row === ri).forEach((c) => {
        const cs = this.cs(c.el);
        const css = [`border-top:${this.edge(cs, 'Top')}`, `border-bottom:${this.edge(cs, 'Bottom')}`, `border-left:${this.edge(cs, 'Left')}`, `border-right:${this.edge(cs, 'Right')}`];
        const fill = hex(cs.backgroundColor) ?? hex(this.cs(tr).backgroundColor);
        if (fill && fill !== 'FFFFFF') css.push(`background-color:#${fill}`);
        const va = cs.verticalAlign;
        if (va === 'middle') css.push('vertical-align:middle'); else if (va === 'bottom') css.push('vertical-align:bottom');
        let inner = this.blocks(Array.from(c.el.childNodes), 'cell');
        if (!inner) inner = '<p><br></p>';
        out += `<td${c.cs > 1 ? ` colspan="${c.cs}"` : ''}${c.rs > 1 ? ` rowspan="${c.rs}"` : ''} style="${css.join(';')}">${inner}</td>`;
      });
      out += '</tr>';
    });
    return out + '</tbody></table>';
  }
}

/** Nothing in pasted HTML may load anything into the hidden frame: pictures are kept by address (data-src), stylesheets and url() are cut. */
function neutralise(html: string): string {
  return html
    .replace(/<img\b[^>]*>/gi, (tag) => tag.replace(/\ssrcset\s*=/gi, ' data-srcset=').replace(/\ssrc\s*=/i, ' data-src='))
    .replace(/<link\b[^>]*>/gi, '')
    .replace(/@import[^;]+;/gi, '')
    .replace(/url\s*\(/gi, 'blocked(');
}

/**
 * The editor's HTML for what was put on the clipboard, or '' when nothing could be made of it (the caller then lets the editor paste it as it
 * always did).
 */
export function wordHtmlToEditorHtml(html: string): string {
  const frame = document.createElement('iframe');
  // No scripts, no navigation; same-origin only so this page can read the laid-out result.
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;left:-12000px;top:0;width:1100px;height:800px;border:0;visibility:hidden;pointer-events:none';
  document.body.appendChild(frame);
  try {
    const doc = frame.contentDocument;
    const win = frame.contentWindow;
    if (!doc || !win) return '';
    doc.open();
    doc.write(neutralise(html));
    doc.close();

    let nodes: Node[] = Array.from(doc.body?.childNodes ?? []);
    const start = nodes.findIndex((n) => n.nodeType === 8 && /^\s*StartFragment/.test((n as Comment).data));
    const end = nodes.findIndex((n) => n.nodeType === 8 && /^\s*EndFragment/.test((n as Comment).data));
    if (start >= 0 && end > start) nodes = nodes.slice(start + 1, end);

    const conv = new WordHtmlConverter(win, doc);
    const hasBlock = nodes.some((n) => n.nodeType === 1 && ((n as Element).tagName === 'TABLE' || BLOCK_TAGS.has((n as Element).tagName) || (n as Element).querySelector('p,table,div,ul,ol,h1,h2,h3,h4,h5,h6')));
    // Part of one line (a few words copied out of a paragraph) has no block around it: it must be pasted into the line, not as a new paragraph.
    if (!hasBlock) return conv.inlineOnly(nodes);
    return conv.blocks(nodes, 'body');
  } catch {
    return '';
  } finally {
    frame.remove();
  }
}

/**
 * Makes the editor paste Word content through the converter above. Registered once per editor; anything that is not from Word, or that cannot
 * be converted, goes the editor's normal way.
 */
export function installWordPaste(quill: any): void {
  const host: HTMLElement | null = quill?.root?.parentElement ?? null;
  if (!host) return;
  host.addEventListener(
    'paste',
    (e: ClipboardEvent) => {
      const data = e.clipboardData;
      const html = data?.getData('text/html');
      if (!data || !html || isEditorHtml(html)) return;
      if (typeof quill.isEnabled === 'function' && !quill.isEnabled()) return;

      const converted = wordHtmlToEditorHtml(html);
      // Nothing visible came out (an empty selection, a picture the page cannot read): leave it to the editor.
      if (!converted.replace(/<[^>]+>/g, '').replace(/[\s\u00a0]+/g, '') && !/<(img|table)\b/i.test(converted)) return;

      const range = quill.getSelection(true);
      if (!range) return;
      // A table cannot go inside a table cell: leave that one to the editor.
      const [line] = quill.getLine(range.index);
      const inCell = !!line?.domNode?.closest?.('td,th');
      if (inCell && /<table[\s>]/i.test(converted)) return;

      e.preventDefault();
      e.stopImmediatePropagation();
      quill.clipboard.onPaste(range, { html: converted, text: data.getData('text/plain') });
    },
    true,
  );
}
