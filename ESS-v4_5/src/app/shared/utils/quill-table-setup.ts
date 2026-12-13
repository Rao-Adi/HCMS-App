// Tables in the rich text editor.
//
// Quill's own table cannot hold what a Word table is made of: no merged cells, no column widths, nothing but one line in a cell. A Word document
// converted to it came out as a different table (equal columns, a full-width row squeezed into one cell, bullets thrown out of their cell), and
// that damaged copy was what got saved, previewed and downloaded -- so every new document needed its own patch. quill-table-better replaces the
// table with one that keeps colspan / rowspan, <colgroup> widths and lists / several paragraphs in a cell, and the Word export
// (HtmlToOpenXmlConverter.ConvertTable) reads exactly those. Typing, the toolbar and the AI spell check stay as they were.

import Quill from 'quill';
import QuillTableBetter from 'quill-table-better';

// What Word can do to a paragraph or to text and Quill cannot out of the box: any font size / family, indents, spacing before / after, line
// height. They are plain CSS on the element (the same vocabulary docx-to-html.ts writes and the Word export reads), so an uploaded document keeps
// them and the editor can still add them. The editor's own size / font pickers (small / large, serif ...) keep working as before.
const Parchment: any = Quill.import('parchment');
const inline = { scope: Parchment.Scope.INLINE };
const block = { scope: Parchment.Scope.BLOCK };
[
  new Parchment.StyleAttributor('fontsize', 'font-size', inline),
  new Parchment.StyleAttributor('fontfamily', 'font-family', inline),
  new Parchment.StyleAttributor('fontvariant', 'font-variant', inline),
  new Parchment.StyleAttributor('indentleft', 'margin-left', block),
  new Parchment.StyleAttributor('indentright', 'margin-right', block),
  new Parchment.StyleAttributor('indentfirst', 'text-indent', block),
  new Parchment.StyleAttributor('spacebefore', 'margin-top', block),
  new Parchment.StyleAttributor('spaceafter', 'margin-bottom', block),
  new Parchment.StyleAttributor('lineheight', 'line-height', block),
].forEach((attributor) => Quill.register(attributor, true));

// A page break, shown in the editor as a dashed line and written to Word as a real page break.
const BlockEmbed: any = Quill.import('blots/block/embed');
class PageBreak extends BlockEmbed {
  static blotName = 'pagebreak';
  static tagName = 'div';
  static className = 'dx-page-break';
  static create(): HTMLElement {
    const node = super.create() as HTMLElement;
    node.setAttribute('contenteditable', 'false');
    return node;
  }
  static value(): boolean { return true; }
}
Quill.register(PageBreak, true);

const FONT_SIZES = [false, '8pt', '9pt', '10pt', '11pt', '12pt', '14pt', '16pt', '18pt', '20pt', '24pt', '28pt', '36pt'];
const FONT_FAMILIES = [false, 'Arial', 'Calibri', 'Cambria', 'Courier New', 'Georgia', 'Segoe UI', 'Tahoma', 'Times New Roman', 'Verdana'];

/** Handed to <quill-editor [customModules]>: registers the plugin before the editor is built. */
export const TABLE_CUSTOM_MODULES = [{ path: 'modules/table-better', implementation: QuillTableBetter }];

/** ngx-quill's default toolbar, with the plugin's "insert table" button in place of Quill's own. */
export const EDITOR_MODULES: any = {
  table: false,
  toolbar: {
    handlers: {
      pagebreak(this: any) {
        const range = this.quill.getSelection(true);
        this.quill.insertEmbed(range.index, 'pagebreak', true, 'user');
        this.quill.setSelection(range.index + 1, 0, 'silent');
      },
    },
    container: [
    ['bold', 'italic', 'underline', 'strike'],
    ['blockquote', 'code-block'],
    [{ header: 1 }, { header: 2 }],
    [{ list: 'ordered' }, { list: 'bullet' }],
    [{ script: 'sub' }, { script: 'super' }],
    [{ indent: '-1' }, { indent: '+1' }],
    [{ direction: 'rtl' }],
    [{ fontsize: FONT_SIZES }, { fontfamily: FONT_FAMILIES }],
    [{ header: [1, 2, 3, 4, 5, 6, false] }],
    [{ color: [] }, { background: [] }],
    [{ align: [] }],
    ['clean'],
    ['link', 'image', 'video'],
    ['table-better', 'pagebreak'],
    ],
  },
  'table-better': {
    language: 'en_US',
    menus: ['column', 'row', 'merge', 'table', 'cell', 'wrap', 'delete'],
    toolbarTable: true,
    // Inside a table cell the toolbar only works for the formats listed here: the plugin's own list plus the font size / family pickers.
    toolbarButtons: {
      whiteList: ['bold', 'italic', 'underline', 'strike', 'size', 'color', 'background', 'font', 'list', 'header', 'align', 'link', 'image', 'fontsize', 'fontfamily'],
    },
  },
  keyboard: { bindings: QuillTableBetter.keyboardBindings },
};

/**
 * Puts HTML into the editor, replacing what is there. The plugin needs updateContents for this: setContents (which is what
 * clipboard.dangerouslyPasteHTML ends in) drops the rows of a table and leaves only its column widths.
 */
export function loadHtml(quill: any, html: string): void {
  const delta = quill.clipboard.convert({ html });
  quill.setContents([], 'api');
  quill.updateContents(delta, 'api');
}

/** The editor's HTML as it should be saved: without the plugin's <temporary> helper line, which is not part of the document. */
export function editorHtml(quill: any): string {
  return (quill.root.innerHTML as string).replace(/<temporary[^>]*>.*?<\/temporary>/gi, '');
}
