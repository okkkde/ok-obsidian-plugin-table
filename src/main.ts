import {
  App,
  MarkdownPostProcessorContext,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
} from "obsidian";

const WIDTH_COMMENT_PREFIX = "ok-table-col-width";
const WIDTH_COMMENT_PATTERN =
  /<!--\s*ok-table-col-width\s*:\s*(\d+(?:\.\d+)?)px\s*-->/i;
const WIDTH_COMMENT_REMOVE_PATTERN =
  /\s*<!--\s*ok-table-col-width\s*:\s*\d+(?:\.\d+)?px\s*-->\s*/gi;
const MIN_COLUMN_WIDTH = 48;
const RESIZE_HIT_TARGET_WIDTH = 8;
const STYLE_ENABLED_CLASS = "ok-table-style-enabled";
const RESIZE_CURSOR_CLASS = "ok-table-column-resize-cursor";
const LOG_PREFIX = "[ok-table]";

interface TableStylePluginSettings {
  optimizeTableStyle: boolean;
}

const DEFAULT_SETTINGS: TableStylePluginSettings = {
  optimizeTableStyle: true,
};

interface ParsedTableRow {
  prefix: string;
  cells: string[];
  suffix: string;
}

interface TableResizeState {
  firstRowLineNumber: number | null;
  sourcePath: string | null;
  widths: Array<number | null>;
}

interface ResizeBoundary {
  table: HTMLTableElement;
  boundaryColumnIndex: number;
}

interface MarkdownTableSource {
  firstRowLineNumber: number;
  signature: string[];
  widths: Array<number | null>;
}

export default class TableStylePlugin extends Plugin {
  settings: TableStylePluginSettings = DEFAULT_SETTINGS;
  private tableResizeStates = new WeakMap<HTMLTableElement, TableResizeState>();

  async onload(): Promise<void> {
    await this.loadSettings();
    this.applyStyleSetting();
    this.addSettingTab(new TableStyleSettingTab(this.app, this));

    this.log("loaded", this.settings);

    this.registerMarkdownPostProcessor((el, ctx) => {
      this.processRenderedTables(el, ctx);
    });
    this.registerInterval(
      window.setInterval(() => {
        void this.refreshActiveMarkdownTables();
      }, 1000),
    );

    this.registerDomEvent(
      document,
      "pointermove",
      (event) => {
        if (!(event instanceof PointerEvent)) {
          return;
        }

        const boundary = getResizeBoundaryFromEvent(event);
        document.body.classList.toggle(RESIZE_CURSOR_CLASS, boundary !== null);
      },
      { capture: true },
    );

    this.registerDomEvent(
      document,
      "pointerdown",
      (event) => {
        if (!(event instanceof PointerEvent)) {
          return;
        }

        const boundary = getResizeBoundaryFromEvent(event);
        if (!boundary) {
          return;
        }

        this.startColumnResize(
          event,
          boundary.table,
          boundary.boundaryColumnIndex,
        );
      },
      { capture: true },
    );

    this.registerDomEvent(
      document,
      "pointerleave",
      () => {
        document.body.classList.remove(RESIZE_CURSOR_CLASS);
      },
      { capture: true },
    );
  }

  onunload(): void {
    document.body.classList.remove(STYLE_ENABLED_CLASS);
    document.body.classList.remove(RESIZE_CURSOR_CLASS);
    this.log("unloaded");
  }

  async loadSettings(): Promise<void> {
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(await this.loadData()),
    };
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.applyStyleSetting();
    this.log("settings saved", this.settings);
  }

  applyStyleSetting(): void {
    document.body.classList.toggle(
      STYLE_ENABLED_CLASS,
      this.settings.optimizeTableStyle,
    );
  }

  private log(message: string, details?: unknown): void {
    if (details === undefined) {
      console.log(LOG_PREFIX, message);
    } else {
      console.log(LOG_PREFIX, message, details);
    }
  }

  private async refreshActiveMarkdownTables(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    const activeLeaf = this.app.workspace.activeLeaf;
    const activeViewEl = activeLeaf?.view.containerEl;
    if (!file || !activeViewEl) {
      return;
    }

    const tables = Array.from(
      activeViewEl.querySelectorAll(
        ".markdown-source-view table, .markdown-preview-view table, .markdown-rendered table",
      ),
    ).filter(
      (table): table is HTMLTableElement => table instanceof HTMLTableElement,
    );
    if (tables.length === 0) {
      return;
    }

    const content = await this.app.vault.cachedRead(file);
    const tableSources = getMarkdownTableSources(content);

    for (const table of tables) {
      const tableSource = resolveTableSource(table, tableSources);
      if (!tableSource) {
        this.log("refresh skipped: table source match failed", {
          renderedSignature: getRenderedTableSignature(table),
          markdownSignatures: tableSources.map((source) => source.signature),
        });
        continue;
      }

      const widths = tableSource.widths;
      if (!widths.some((width) => width !== null)) {
        continue;
      }

      this.applyTableWidths(table, widths);
      table.dataset.okTableSourceLine = String(tableSource.firstRowLineNumber);
      this.tableResizeStates.set(table, {
        firstRowLineNumber: tableSource.firstRowLineNumber,
        sourcePath: file.path,
        widths,
      });
    }
  }

  private processRenderedTables(
    el: HTMLElement,
    ctx: MarkdownPostProcessorContext,
  ): void {
    const tables = Array.from(el.querySelectorAll("table"));
    const sectionInfo = ctx.getSectionInfo(el);
    if (!sectionInfo) {
      if (tables.length > 0) {
        this.log("postprocessor found tables but no section info", {
          tableCount: tables.length,
          sourcePath: ctx.sourcePath,
        });
      }
      return;
    }

    const tableLineOffsets = findMarkdownTableLineOffsets(sectionInfo.text);
    this.log("postprocessor section", {
      renderedTableCount: tables.length,
      markdownTableCount: tableLineOffsets.length,
      lineStart: sectionInfo.lineStart,
      sourcePath: ctx.sourcePath,
    });

    for (let tableIndex = 0; tableIndex < tables.length; tableIndex += 1) {
      const table = tables[tableIndex];
      const tableLineOffset = tableLineOffsets[tableIndex];
      if (tableLineOffset === undefined) {
        continue;
      }

      const tableLines = sectionInfo.text.split("\n").slice(tableLineOffset);
      const widths = tableLines
        ? getColumnWidthsFromFirstRow(tableLines[0])
        : [];
      const firstRowLineNumber = sectionInfo.lineStart + tableLineOffset;

      this.applyTableWidths(table, widths);
      this.registerTableState(table, widths, firstRowLineNumber, ctx.sourcePath);
    }
  }

  private applyTableWidths(table: HTMLTableElement, widths: Array<number | null>): void {
    const columnCount = table.rows[0]?.cells.length ?? widths.length;
    const normalizedWidths = normalizeColumnWidths(widths, columnCount);

    if (!normalizedWidths) {
      return;
    }

    table.addClass("ok-table-resizable");
    table.dataset.okTableColumnWidths = normalizedWidths
      .map((width) => width.toFixed(4))
      .join(",");

    let colgroup = table.querySelector("colgroup");
    if (!colgroup) {
      colgroup = table.createEl("colgroup");
      table.prepend(colgroup);
    }

    colgroup.empty();

    for (let index = 0; index < columnCount; index += 1) {
      const col = colgroup.createEl("col");
      const width = normalizedWidths[index];

      if (width !== null && width !== undefined) {
        col.style.width = `${width}%`;
      }
    }
  }

  private registerTableState(
    table: HTMLTableElement,
    widths: Array<number | null>,
    firstRowLineNumber: number,
    sourcePath: string,
  ): void {
    table.addClass("ok-table-resizable");
    table.dataset.okTableSourceLine = String(firstRowLineNumber);
    this.tableResizeStates.set(table, {
      firstRowLineNumber,
      sourcePath,
      widths,
    });

    this.log("registered table state", {
      firstRowLineNumber,
      sourcePath,
      columnCount: table.rows[0]?.cells.length ?? 0,
      widths,
    });
  }

  private startColumnResize(
    event: PointerEvent,
    table: HTMLTableElement,
    boundaryColumnIndex: number,
  ): void {
    event.preventDefault();
    event.stopPropagation();

    const state = this.getTableState(table);
    table.addClass("ok-table-resizable");
    const startX = event.clientX;
    const firstRowCells = Array.from(table.rows[0]?.cells ?? []);
    const measuredWidths = firstRowCells.map((cell) =>
      Math.round(cell.getBoundingClientRect().width),
    );
    const nextWidths = measuredWidths.map((width, index) =>
      state.widths[index] ?? Math.max(MIN_COLUMN_WIDTH, width),
    );
    const leftStartWidth = nextWidths[boundaryColumnIndex] ?? MIN_COLUMN_WIDTH;
    const rightColumnIndex = boundaryColumnIndex + 1;
    const rightStartWidth = nextWidths[rightColumnIndex] ?? MIN_COLUMN_WIDTH;

    this.log("resize start", {
      boundaryColumnIndex,
      firstRowLineNumber: state.firstRowLineNumber,
      sourcePath: state.sourcePath,
      measuredWidths,
      startX,
    });

    table.setPointerCapture(event.pointerId);
    table.addClass("ok-table-is-resizing");
    document.body.classList.add(RESIZE_CURSOR_CLASS);

    const onPointerMove = (moveEvent: PointerEvent): void => {
      const rawDelta = moveEvent.clientX - startX;
      const delta = Math.round(
        Math.max(
          MIN_COLUMN_WIDTH - leftStartWidth,
          Math.min(rightStartWidth - MIN_COLUMN_WIDTH, rawDelta),
        ),
      );
      nextWidths[boundaryColumnIndex] = leftStartWidth + delta;
      nextWidths[rightColumnIndex] = rightStartWidth - delta;
      this.applyTableWidths(table, nextWidths);
    };

    const onPointerUp = async (upEvent: PointerEvent): Promise<void> => {
      table.releasePointerCapture(upEvent.pointerId);
      table.removeClass("ok-table-is-resizing");
      document.body.classList.remove(RESIZE_CURSOR_CLASS);
      table.removeEventListener("pointermove", onPointerMove);
      table.removeEventListener("pointerup", onPointerUp);
      table.removeEventListener("pointercancel", onPointerUp);

      state.widths.splice(0, state.widths.length, ...nextWidths);
      this.tableResizeStates.set(table, state);
      await this.saveColumnWidthsForTable(table, state, nextWidths);
      this.log("resize saved", {
        firstRowLineNumber: state.firstRowLineNumber,
        sourcePath: state.sourcePath,
        widths: nextWidths,
      });
    };

    table.addEventListener("pointermove", onPointerMove);
    table.addEventListener("pointerup", onPointerUp);
    table.addEventListener("pointercancel", onPointerUp);
  }

  private getTableState(table: HTMLTableElement): TableResizeState {
    const existing = this.tableResizeStates.get(table);
    if (existing) {
      return existing;
    }

    const state: TableResizeState = {
      firstRowLineNumber: null,
      sourcePath: this.app.workspace.getActiveFile()?.path ?? null,
      widths: [],
    };
    this.tableResizeStates.set(table, state);
    this.log("created fallback table state", {
      sourcePath: state.sourcePath,
      tableIndex: getTableIndexInMarkdownSurface(table),
      signature: getRenderedTableSignature(table),
    });
    return state;
  }

  private async saveColumnWidthsForTable(
    table: HTMLTableElement,
    state: TableResizeState,
    widths: Array<number | null>,
  ): Promise<void> {
    if (state.sourcePath !== null && state.firstRowLineNumber !== null) {
      await this.saveColumnWidths(state.sourcePath, state.firstRowLineNumber, widths);
      return;
    }

    const inferred = await this.inferTableSourceLocation(table);
    if (!inferred) {
      this.log("save skipped: could not infer table source location");
      return;
    }

    state.sourcePath = inferred.sourcePath;
    state.firstRowLineNumber = inferred.firstRowLineNumber;
    this.tableResizeStates.set(table, state);
    await this.saveColumnWidths(inferred.sourcePath, inferred.firstRowLineNumber, widths);
  }

  private async inferTableSourceLocation(
    table: HTMLTableElement,
  ): Promise<{ sourcePath: string; firstRowLineNumber: number } | null> {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      this.log("infer skipped: no active file");
      return null;
    }

    const content = await this.app.vault.read(file);
    const tableSources = getMarkdownTableSources(content);
    const tableSource = resolveTableSource(table, tableSources);
    if (!tableSource) {
      this.log("infer skipped: table source match failed", {
        renderedSignature: getRenderedTableSignature(table),
        markdownTableCount: tableSources.length,
        sourcePath: file.path,
      });
      return null;
    }

    this.log("inferred table source location", {
      firstRowLineNumber: tableSource.firstRowLineNumber,
      signature: tableSource.signature,
      sourcePath: file.path,
    });
    return {
      sourcePath: file.path,
      firstRowLineNumber: tableSource.firstRowLineNumber,
    };
  }

  private async saveColumnWidths(
    sourcePath: string,
    firstRowLineNumber: number,
    widths: Array<number | null>,
  ): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    if (!(file instanceof TFile)) {
      this.log("save skipped: source path is not a file", { sourcePath });
      return;
    }

    const content = await this.app.vault.read(file);
    const lines = content.split("\n");
    if (firstRowLineNumber >= lines.length) {
      this.log("save skipped: line is outside file", {
        firstRowLineNumber,
        lineCount: lines.length,
        sourcePath,
      });
      return;
    }

    const updatedFirstRow = setColumnWidthsInFirstRow(
      lines[firstRowLineNumber],
      widths,
    );

    if (updatedFirstRow === null || updatedFirstRow === lines[firstRowLineNumber]) {
      this.log("save skipped: first row unchanged", {
        firstRowLineNumber,
        sourcePath,
      });
      return;
    }

    lines[firstRowLineNumber] = updatedFirstRow;
    await this.app.vault.modify(file, lines.join("\n"));
  }
}

class TableStyleSettingTab extends PluginSettingTab {
  plugin: TableStylePlugin;

  constructor(app: App, plugin: TableStylePlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl)
      .setName("优化表格样式")
      .setDesc("开启后应用插件的全宽、无竖线、紧凑边框表格样式。关闭后只保留列宽拖拽功能。")
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.optimizeTableStyle)
          .onChange(async (value) => {
            this.plugin.settings.optimizeTableStyle = value;
            await this.plugin.saveSettings();
          }),
      );
  }
}

function findMarkdownTableLineOffsets(text: string): number[] {
  const lines = text.split("\n");
  const offsets: number[] = [];
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (isMarkdownTableRow(lines[index]) && isMarkdownTableDelimiter(lines[index + 1])) {
      offsets.push(index);
    }
  }

  return offsets;
}

function getMarkdownTableSources(content: string): MarkdownTableSource[] {
  const lines = content.split("\n");
  return findMarkdownTableLineOffsets(content)
    .map((firstRowLineNumber) => {
      const row = parseMarkdownTableRow(lines[firstRowLineNumber]);
      if (!row) {
        return null;
      }

      return {
        firstRowLineNumber,
        signature: row.cells.map(normalizeTableCellSignature),
        widths: getColumnWidthsFromFirstRow(lines[firstRowLineNumber]),
      };
    })
    .filter((source): source is MarkdownTableSource => source !== null);
}

function resolveTableSource(
  table: HTMLTableElement,
  tableSources: MarkdownTableSource[],
): MarkdownTableSource | null {
  const renderedSignature = getRenderedTableSignature(table);
  if (renderedSignature.length === 0) {
    return null;
  }

  const exactMatches = tableSources.filter((source) =>
    tableSignaturesEqual(source.signature, renderedSignature),
  );
  if (exactMatches.length === 1) {
    return exactMatches[0];
  }

  if (exactMatches.length > 1) {
    return null;
  }

  const tableIndex = getTableIndexInMarkdownSurface(table);
  if (tableIndex === null || tableSources.length !== getRenderedTableCount(table)) {
    return null;
  }

  return tableSources[tableIndex] ?? null;
}

function getRenderedTableSignature(table: HTMLTableElement): string[] {
  const firstRow = table.rows[0];
  if (!firstRow) {
    return [];
  }

  return Array.from(firstRow.cells).map((cell) =>
    normalizeTableCellSignature(cell.textContent ?? ""),
  );
}

function tableSignaturesEqual(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    left.every((leftCell, index) => leftCell === right[index])
  );
}

function normalizeTableCellSignature(value: string): string {
  return value
    .replace(WIDTH_COMMENT_REMOVE_PATTERN, " ")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<a\b[^>]*>(.*?)<\/a>/gi, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/\\([\\`*_[\]{}()#+\-.!|>])/g, "$1")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function getColumnWidthsFromFirstRow(firstRowLine: string): Array<number | null> {
  const row = parseMarkdownTableRow(firstRowLine);
  if (!row) {
    return [];
  }

  return row.cells.map((cell) => {
    const match = cell.match(WIDTH_COMMENT_PATTERN);
    return match ? Number(match[1]) : null;
  });
}

function normalizeColumnWidths(
  widths: Array<number | null>,
  columnCount: number,
): number[] | null {
  const configuredWidths = widths.slice(0, columnCount);
  const configuredTotal = configuredWidths.reduce<number>((total, width) => {
    return total + (width !== null && width !== undefined ? width : 0);
  }, 0);

  if (configuredTotal <= 0 || columnCount <= 0) {
    return null;
  }

  const configuredCount = configuredWidths.filter(
    (width) => width !== null && width !== undefined,
  ).length;
  const fallbackWidth = configuredTotal / configuredCount;
  const effectiveWidths: number[] = configuredWidths.map((width) =>
    width ?? fallbackWidth,
  );
  const effectiveTotal = effectiveWidths.reduce((total, width) => total + width, 0);

  return effectiveWidths.map((width) => (width / effectiveTotal) * 100);
}

function setColumnWidthsInFirstRow(
  firstRowLine: string,
  widths: Array<number | null>,
): string | null {
  const row = parseMarkdownTableRow(firstRowLine);
  if (!row) {
    return null;
  }

  const cells = row.cells.map((cell, index) => {
    const cleanCell = cell.replace(WIDTH_COMMENT_REMOVE_PATTERN, " ").trim();
    const width = widths[index];

    if (width === null || width === undefined) {
      return cleanCell;
    }

    return `${cleanCell} <!-- ${WIDTH_COMMENT_PREFIX}: ${Math.round(width)}px -->`;
  });

  return `${row.prefix}${cells.join("|")}${row.suffix}`;
}

function parseMarkdownTableRow(line: string): ParsedTableRow | null {
  if (!line.includes("|")) {
    return null;
  }

  const leadingWhitespace = line.match(/^\s*/)?.[0] ?? "";
  const trimmedEnd = line.trimEnd();
  const hasLeadingPipe = trimmedEnd.trimStart().startsWith("|");
  const hasTrailingPipe = trimmedEnd.endsWith("|");
  const contentStart = hasLeadingPipe
    ? line.indexOf("|") + 1
    : leadingWhitespace.length;
  const contentEnd = hasTrailingPipe ? trimmedEnd.length - 1 : trimmedEnd.length;
  const content = line.slice(contentStart, contentEnd);
  const cells = splitMarkdownTableCells(content);

  if (cells.length === 0) {
    return null;
  }

  return {
    prefix: hasLeadingPipe ? `${leadingWhitespace}|` : leadingWhitespace,
    cells,
    suffix: hasTrailingPipe ? "|" : "",
  };
}

function splitMarkdownTableCells(content: string): string[] {
  const cells: string[] = [];
  let current = "";
  let isEscaped = false;

  for (const character of content) {
    if (character === "|" && !isEscaped) {
      cells.push(current.trim());
      current = "";
    } else {
      current += character;
    }

    isEscaped = character === "\\" && !isEscaped;
    if (character !== "\\") {
      isEscaped = false;
    }
  }

  cells.push(current.trim());
  return cells;
}

function isMarkdownTableRow(line: string): boolean {
  return parseMarkdownTableRow(line) !== null;
}

function isMarkdownTableDelimiter(line: string): boolean {
  const row = parseMarkdownTableRow(line);
  if (!row) {
    return false;
  }

  return row.cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function getResizeBoundaryFromEvent(event: PointerEvent): ResizeBoundary | null {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return null;
  }

  const table = target.closest("table");
  if (!(table instanceof HTMLTableElement) || !isMarkdownSurfaceTable(table)) {
    return null;
  }

  const boundaryColumnIndex = getResizeBoundaryColumnIndex(event, table);
  if (boundaryColumnIndex === null) {
    return null;
  }

  return {
    table,
    boundaryColumnIndex,
  };
}

function getResizeBoundaryColumnIndex(
  event: PointerEvent,
  table: HTMLTableElement,
): number | null {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return null;
  }

  const cell = target.closest("th, td");
  if (!(cell instanceof HTMLTableCellElement) || !table.contains(cell)) {
    return null;
  }

  const columnCount = table.rows[0]?.cells.length ?? 0;
  const rect = cell.getBoundingClientRect();
  const distanceFromLeft = event.clientX - rect.left;
  const distanceFromRight = rect.right - event.clientX;

  if (distanceFromLeft <= RESIZE_HIT_TARGET_WIDTH && cell.cellIndex > 0) {
    return cell.cellIndex - 1;
  }

  if (
    distanceFromRight <= RESIZE_HIT_TARGET_WIDTH &&
    cell.cellIndex < columnCount - 1
  ) {
    return cell.cellIndex;
  }

  return null;
}

function isMarkdownSurfaceTable(table: HTMLTableElement): boolean {
  return table.closest(
    ".markdown-preview-view, .markdown-rendered, .markdown-source-view",
  ) !== null;
}

function getTableIndexInMarkdownSurface(table: HTMLTableElement): number | null {
  const surface = table.closest(
    ".markdown-preview-view, .markdown-rendered, .markdown-source-view",
  );
  if (!(surface instanceof HTMLElement)) {
    return null;
  }

  const tables = Array.from(surface.querySelectorAll("table")).filter(
    (candidate): candidate is HTMLTableElement =>
      candidate instanceof HTMLTableElement && isMarkdownSurfaceTable(candidate),
  );
  const index = tables.indexOf(table);
  return index === -1 ? null : index;
}

function getRenderedTableCount(table: HTMLTableElement): number {
  const surface = table.closest(
    ".markdown-preview-view, .markdown-rendered, .markdown-source-view",
  );
  if (!(surface instanceof HTMLElement)) {
    return 0;
  }

  return Array.from(surface.querySelectorAll("table")).filter(
    (candidate): candidate is HTMLTableElement =>
      candidate instanceof HTMLTableElement && isMarkdownSurfaceTable(candidate),
  ).length;
}
