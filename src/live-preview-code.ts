import { Range } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";

export const CODE_LINE_CLASS = "dynamic-wide-content-code-line";
export const CODE_COLUMNS_PROPERTY = "--dynamic-wide-content-code-columns";

export interface FencedCodeBlock {
  fromLine: number;
  toLine: number;
  columns: number;
}

const OPENING_FENCE = /^(`{3,}|~{3,})/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})\s*$/;

export function findFencedCodeBlocks(lines: Iterable<string>, tabSize: number): FencedCodeBlock[] {
  const blocks: FencedCodeBlock[] = [];
  let open: { fence: string; fromLine: number; columns: number } | null = null;
  let lineNumber = 0;

  for (const text of lines) {
    lineNumber++;

    if (!open) {
      const match = OPENING_FENCE.exec(text);
      if (match && !(match[1][0] === "`" && text.slice(match[1].length).includes("`"))) {
        open = { fence: match[1], fromLine: lineNumber, columns: columnCount(text, tabSize) };
      }
      continue;
    }

    open.columns = Math.max(open.columns, columnCount(text, tabSize));

    const close = CLOSING_FENCE.exec(text);
    if (close && close[1][0] === open.fence[0] && close[1].length >= open.fence.length) {
      blocks.push({ fromLine: open.fromLine, toLine: lineNumber, columns: open.columns });
      open = null;
    }
  }

  if (open) {
    blocks.push({ fromLine: open.fromLine, toLine: lineNumber, columns: open.columns });
  }

  return blocks;
}

export function columnCount(text: string, tabSize: number): number {
  let columns = 0;

  for (const char of text) {
    columns = char === "\t" ? columns + tabSize - (columns % tabSize) : columns + 1;
  }

  return columns;
}

export const liveCodeBlockWidths = ViewPlugin.fromClass(
  class {
    blocks: FencedCodeBlock[];
    decorations: DecorationSet;

    constructor(view: EditorView) {
      this.blocks = findFencedCodeBlocks(view.state.doc.iterLines(), view.state.tabSize);
      this.decorations = buildCodeLineDecorations(view, this.blocks);
    }

    update(update: ViewUpdate) {
      if (update.docChanged) {
        this.blocks = findFencedCodeBlocks(update.state.doc.iterLines(), update.state.tabSize);
      }

      if (update.docChanged || update.viewportChanged) {
        this.decorations = buildCodeLineDecorations(update.view, this.blocks);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations
  }
);

function buildCodeLineDecorations(view: EditorView, blocks: readonly FencedCodeBlock[]): DecorationSet {
  const { doc } = view.state;
  const decorations: Range<Decoration>[] = [];
  const decorated = new Set<number>();

  for (const { from, to } of view.visibleRanges) {
    const firstLine = doc.lineAt(from).number;
    const lastLine = doc.lineAt(to).number;

    for (const block of blocks) {
      if (block.toLine < firstLine || block.fromLine > lastLine) continue;

      const decoration = Decoration.line({
        attributes: {
          class: CODE_LINE_CLASS,
          style: `${CODE_COLUMNS_PROPERTY}: ${block.columns}`
        }
      });

      for (let lineNumber = Math.max(block.fromLine, firstLine); lineNumber <= Math.min(block.toLine, lastLine); lineNumber++) {
        if (decorated.has(lineNumber)) continue;

        decorated.add(lineNumber);
        decorations.push(decoration.range(doc.line(lineNumber).from));
      }
    }
  }

  return Decoration.set(decorations, true);
}
