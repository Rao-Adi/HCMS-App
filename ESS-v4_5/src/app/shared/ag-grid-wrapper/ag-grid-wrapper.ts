import { CommonModule } from '@angular/common';
import {
  ChangeDetectorRef,
  Component,
  EventEmitter,
  input,
  Input,
  OnInit,
  OnChanges,
  Output,
  signal,
  SimpleChanges,
  NgZone,
} from '@angular/core';
import { AgGridAngular } from 'ag-grid-angular';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzSpinModule } from 'ng-zorro-antd/spin';
import {
  ClientSideRowModelModule,
  ColDef,
  ColGroupDef,
  ColumnApiModule,
  ColumnState,
  GridApi,
  GridOptions,
  GridReadyEvent,
  ModuleRegistry,
  ValidationModule,
} from 'ag-grid-community';
import { GridConfig } from '../editable-ag-grid-wrapper/editable-ag-grid-wrapper';
import { NzSwitchModule } from 'ng-zorro-antd/switch';
import { FormsModule } from '@angular/forms';
import { NzIconModule, NzIconService } from 'ng-zorro-antd/icon';
import { SettingOutline } from '@ant-design/icons-angular/icons';

import { SpinnerComponent } from '../spinner/spinner.component';
import { splitDateTime } from '@app/shared/utils/date-time-lines';

interface ColumnToggle {
  field: string;
  label: string;
  visible: boolean;
}

@Component({
  selector: 'app-ag-grid-wrapper',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    AgGridAngular,
    NzAlertModule,
    NzSpinModule,
    NzSwitchModule,
    NzIconModule,
    SpinnerComponent
  ],
  templateUrl: './ag-grid-wrapper.html',
  styleUrl: './ag-grid-wrapper.css',
})
export class AgGridWrapper implements OnInit, OnChanges {
  @Input() columnDefs: ColDef[] = [];
  @Input() autoSizeColumns: boolean = true;
  @Input() rowData: any[] = [];
  @Input() loading: boolean | null = null;
  isLoading = false;
  @Input() pageSize = 10;
  @Input() defaultColDef!: ColDef;

  // Bound to AG Grid as [defaultColDef], so it MUST be a stable object reference.
  //
  // As a getter this rebuilt the object -- and a fresh tooltipValueGetter closure -- on every
  // call, and Angular calls it once per change-detection pass. AG Grid saw a changed input each
  // time: it re-validated every column definition, tore down and rebuilt its cell components,
  // then recalculated layout. Profiling a single keystroke in a form field on Create/Update
  // Document showed 8.7s of a 15.3s profile inside AG Grid _isHorizontalScrollShowing alone,
  // with validateColDef / getCompDetails / destroyFunc / addEventListener underneath it --
  // the entire grid was being rebuilt on every character typed anywhere on the page.
  finalDefaultColDef: ColDef = {};

  private rebuildFinalDefaultColDef(): void {
    this.finalDefaultColDef = {
      ...this.defaultColDef,
      // wrapHeaderText only breaks at word boundaries if the column is wide enough for the
      // longest word -- placed after the spread (not before) so it's a genuine floor even
      // when the consumer's own defaultColDef sets a smaller minWidth (most of them set 100,
      // which was silently winning here and defeating this floor entirely). An individual
      // column's own minWidth in columnDefs still overrides this normally -- that's a
      // separate, higher-precedence merge layer AG Grid applies on top of defaultColDef.
      minWidth: 80,
      filter: false,
      suppressHeaderFilterButton: true,
      suppressHeaderMenuButton: true,
      wrapHeaderText: true,
      autoHeaderHeight: true,
      // Narrow columns (or long values like timestamps/names) silently clip cell text with no
      // way to see what was cut off -- a hover tooltip showing the full value fixes that for
      // every column in every grid using this wrapper, without having to widen columns (which
      // just pushes the same problem onto grids with many columns). A column's own
      // tooltipValueGetter/tooltipField in columnDefs still overrides this normally.
      //
      // A cell whose value is an object or a list (e.g. the Distribution List link, whose value is
      // the array of distribution rows) has no readable single-string form: String() on it gave the
      // tooltip "[object Object]". Those get no tooltip -- the column's own renderer is what shows
      // them. Dates are objects too and still read fine as text, so they are kept.
      tooltipValueGetter: (params: any) => {
        const value = params.value;
        if (value == null || value === '') return null;
        if (typeof value === 'object' && !(value instanceof Date)) return null;
        return String(value);
      },
      // The tooltip above only helps on hover -- the underlying complaint (e.g. "Muhammad
      // Wajahat Shahid" showing as "Muhammad Wajahat Sh...") is that values are hard clipped at
      // a glance. wrapText lets a cell that doesn't fit wrap onto a second line. autoHeight
      // (which lets the row itself grow to fit however many lines that takes, rather than
      // clipping at a fixed height) is only added when this particular grid instance isn't
      // server-paginated: AG Grid's Infinite Row Model (see isServerSide/getRows below) doesn't
      // support colDef.autoHeight -- pairing them was tried there and it broke column sizing
      // grid-wide instead of fixing it. Consumers that never bind (serverQuery) (e.g.
      // revision-history-modal.ts) run AG Grid's plain client-side row model instead, where
      // autoHeight works correctly -- finalRowHeight's fixed floor was clipping wrapped text
      // there for no reason, since autoHeight can size the row properly instead. A column's own
      // wrapText/autoHeight in columnDefs still overrides this normally.
      wrapText: true,
      autoHeight: !this.isServerSide,
    };
  }

  // Floor so a wrapped second line of text has room to actually show instead of being clipped
  // by the row's fixed height -- only relevant for server-paginated grids, where autoHeight
  // above is deliberately left off (see that comment). config.rowHeight can't just be defaulted
  // higher up top because nearly every consumer passes their own explicit rowHeight (commonly
  // 47, sized for one line), which would silently win over any default there. This mirrors
  // finalDefaultColDef's minWidth floor pattern: applied after reading the consumer's value,
  // not before.
  get finalRowHeight(): number | undefined {
    if (!this.isServerSide) return this.config.rowHeight;
    return Math.max(this.config.rowHeight ?? 47, 60);
  }
  @Input() totalRows = 0;
  @Input() gridStyle: any = {};

  // AG Grid's own noRowsOverlayComponent slot (used successfully in EditableAgGridWrapper)
  // depends on api.showNoRowsOverlay()/hideOverlay() actually taking effect for the infinite
  // row model this wrapper uses for every server-paginated grid -- tried twice now (this and
  // an earlier round) and it doesn't reliably show. This plain Angular binding sidesteps AG
  // Grid's overlay API entirely: Angular re-evaluates it on its own whenever totalRows changes,
  // no imperative "trigger the overlay now" call for AG Grid to silently drop.
  get showNoRowsMessage(): boolean {
    return this.isServerSide && !this.isLoading && this.totalRows === 0;
  }

  // With domLayout: 'autoHeight' (the config default), AG Grid computes and sets its own
  // height to fit the current page's rows -- a consumer-supplied fixed height in gridStyle
  // would fight that (either clipping the grid or leaving dead space) since it's an inline
  // style applied to the same host element. Width and any other style props still pass through.
  get finalGridStyle(): any {
    if (this.config.domLayout !== 'autoHeight') return this.gridStyle;
    const { height, ...rest } = this.gridStyle || {};
    return rest;
  }
  @Input() gridId!: string;
  @Input() isSelectionRequired: boolean = true;
  @Input() showDisplayOption: boolean = false;
  @Input() pageSizeOptions = [10, 20, 30, 50, 500];
  @Input() defaultPageSize = 10;
  @Input() columnToggles?: ColumnToggle[];

  @Input() config: GridConfig = {
    columns: [],
    enablePagination: true,
    pageSize: 10,
    pageSizeOptions: [10, 20, 50, 100, 500],
    enableSorting: true,
    enableFiltering: true,
    enableSelection: true,
    enableInlineAdd: false,
    enableInlineEdit: false,
    enableInlineDelete: false,
    rowHeight: 47,
    headerHeight: 40,
    domLayout: 'autoHeight',
    theme: 'ag-theme-alpine',
    suppressCellFocus: true,
  };

  @Output() rowEdited = new EventEmitter<any>();
  // @Input() pageSizeOptions = [1, 2, 3, 50];

  @Output() pageSizeChange = new EventEmitter<{ gridId: string; pageSize: number }>();
  @Output() cellClicked = new EventEmitter<any>();

  @Output() serverQuery = new EventEmitter<{
    pageNumber: number;
    pageSize: number;
    sortModel: any;
    filterModel: any;
    searchText?: string;
    searchTerm?: string;
  }>();

  @Output() gridReady = new EventEmitter<GridReadyEvent>();
  @Output() selectionChange = new EventEmitter<any>();
  @Output() rowSelected = new EventEmitter<any>();
  @Output() rowDeselected = new EventEmitter<any>();
  finalColumnDefs: ColDef[] = [];
  gridContext: any;
  gridApi!: GridApi;

  private isGridInitialized = false;
  isServerSide = false;
  private getRowsParams: any = null;

  pageNumber = 1;
  //pageSize!: number;
  totalPages = 0;

  constructor(
    private cdr: ChangeDetectorRef,
    private ngZone: NgZone,
    private iconService: NzIconService,
  ) {
    this.iconService.addIcon(SettingOutline);
    this.iconService.addIcon({ ...SettingOutline, name: 'setting-o' });
  }

  ngOnInit(): void {
    this.rebuildFinalDefaultColDef();

    if (this.loading !== null) {
      this.isLoading = this.loading;
    } else {
      // Only assume "still loading" when there is nothing to show yet.
      //
      // Angular runs ngOnChanges BEFORE ngOnInit on the first binding, so a grid re-created with
      // its data already in hand had the isLoading = false that ngOnChanges just set overwritten
      // here -- and nothing cleared it again, because no new rowData ever arrives when the data
      // was already there. That is the stuck spinner you get by leaving a tab and coming back:
      // the parent component stays alive and keeps its rows, only the grid is torn down and
      // rebuilt.
      //
      // Written as a check on the data rather than a reordering, so it holds whichever order the
      // two hooks run in.
      this.isLoading = !(this.rowData && this.rowData.length > 0);
    }

    this.isServerSide = this.serverQuery.observed;
    this.buildFinalColumnDefs();
  }

  private buildFinalColumnDefs(): void {
    const cols: ColDef[] = [];

    // ✅ Inject selection column if enabled
    if (this.isSelectionRequired) {
      cols.push(this.createSelectionColumn());
    }

    // ✅ Append parent columns AS-IS
    cols.push(...this.columnDefs);

    // ✅ Apply audit styling to all audit trail columns (header + cell) and wrap cellRenderer for highlighting
    cols.forEach((col: ColDef) => {
      // Column filters (the funnel in the header) are not wanted in these grids -- the grid's Search box is the filter. Columns
      // that set filter: true themselves are switched off here too, and the header filter/menu buttons are hidden.
      // Per-column minWidth values of 150-200 are what left the wide empty gaps between short columns (Document Number / Type / Title):
      // auto-size can never go below a column's minWidth. Capped so auto-size can fit each column to its content; it still measures
      // the header text too, so a header is never cut.
      if (col.minWidth !== undefined && col.minWidth > 80 && !col.checkboxSelection) {
        col.minWidth = 80;
      }
      col.filter = false;
      col.suppressHeaderFilterButton = true;
      col.suppressHeaderMenuButton = true;

      const isAuditCell =
        (typeof col.cellClass === 'string' && col.cellClass.includes('audit-cell')) ||
        (Array.isArray(col.cellClass) && col.cellClass.includes('audit-cell')) ||
        (col.headerName && /last saved|created|modified|requested|audit/i.test(col.headerName)) ||
        (col.field && /created|modified|saved|requested|audit/i.test(col.field));

      if (isAuditCell) {
        if (typeof col.headerClass === 'string') {
          if (!col.headerClass.includes('audit-cell')) {
            col.headerClass = `${col.headerClass} audit-cell`;
          }
        } else if (!col.headerClass) {
          col.headerClass = 'audit-cell';
        }

        if (typeof col.cellClass === 'string') {
          if (!col.cellClass.includes('audit-cell')) {
            col.cellClass = `${col.cellClass} audit-cell`;
          }
        } else if (!col.cellClass) {
          col.cellClass = 'audit-cell';
        }
      }

      // Wrap cell renderer for highlighting
      if (col.checkboxSelection) {
        return;
      }

      const originalCellRenderer = col.cellRenderer;
      const isFn = typeof originalCellRenderer === 'function';
      const isAngularComponent = isFn &&
        (!!(originalCellRenderer as any).ɵcmp ||
         !!(originalCellRenderer as any).ɵfac ||
         (originalCellRenderer.prototype && typeof originalCellRenderer.prototype.agInit === 'function'));

      // Only wrap if it's a function or if there is no custom renderer
      if (!originalCellRenderer || (isFn && !isAngularComponent)) {
        col.cellRenderer = (params: any) => {
          let content: any = null;
          if (originalCellRenderer) {
            content = originalCellRenderer(params);
          } else {
            if (col.valueFormatter && typeof col.valueFormatter === 'function') {
              content = col.valueFormatter(params);
            } else {
              content = params.value;
            }
          }

          if (content == null || content === '') {
            return '';
          }

          const searchTerm = this.searchValue ? this.searchValue.trim() : '';

          if (content instanceof HTMLElement) {
            this.highlightTextInElement(content, searchTerm);
            return content;
          }

          const contentStr = content.toString();
          const container = document.createElement('span');
          // A plain date-time value ("Nov 10, 2026 16:05:42") reads as two lines: the date, then the time under it. Only for
          // columns without a renderer of their own, so links, badges and the like are untouched.
          const dateTime = !originalCellRenderer ? splitDateTime(contentStr) : null;
          if (dateTime) {
            container.innerHTML = `${dateTime[0]}<br>${dateTime[1]}`;
            container.style.display = 'inline-block';
            container.style.lineHeight = '1.4';
            container.style.verticalAlign = 'middle';
          } else {
            container.innerHTML = contentStr;
          }
          this.highlightTextInElement(container, searchTerm);
          return container;
        };
      }
    });

    this.finalColumnDefs = cols;

    // The Display Options button is on every grid, but the panel behind it only has something to show when the screen passes
    // its own column list. A screen that does not (the Revision History modal, for one) opened an empty panel -- nothing
    // appeared. Without a list of its own, the grid offers every visible column by its heading.
    if (!this.columnToggles?.length || this.columnToggles === this.autoToggleList) {
      const auto: ColumnToggle[] = this.columnDefs
        .filter((c: ColDef) => !!c.field && !c.hide && !!c.headerName)
        .map((c: ColDef) => ({ field: c.field as string, label: c.headerName as string, visible: true }));
      this.autoToggleList = auto;
      this.columnToggles = auto;
    }
  }

  private autoToggleList?: ColumnToggle[];

  private createSelectionColumn(): ColDef {
    return {
      headerName: '',
      width: 50,
      minWidth: 50,
      pinned: 'left',
      lockPosition: true,
      // Padding / spacing of this narrow column are removed in styles.css (.dms-select-cell / .dms-select-header): the checkbox
      // plus AG Grid's default cell padding was wider than the column, so it was clipped on the left.
      cellClass: 'dms-select-cell',
      headerClass: 'dms-select-header',
      sortable: false,
      filter: false,
      resizable: false,

      checkboxSelection: true, // row checkbox
      headerCheckboxSelection: true, // header select-all checkbox
      headerCheckboxSelectionFilteredOnly: true, // select only filtered rows (recommended)

      cellStyle: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
      },
    };
  }

  gridOptions: GridOptions = {
    rowSelection: 'multiple',
    suppressRowClickSelection: true,
    // Auto-size adds this much on top of the measured content (default 20px) -- on every column, so a table of ten columns carried
    // 200px of empty space between its values. Small enough to keep text off the edge, together with the tighter cell padding in
    // ag-grid-wrapper.css.
    autoSizePadding: 4,
  };

  ngOnChanges(changes: SimpleChanges) {
    // Rebuilt only on a real input change, never per change-detection pass -- see the field.
    if (changes['defaultColDef']) {
      this.rebuildFinalDefaultColDef();
    }
    if (changes['loading'] && this.loading !== null) {
      this.isLoading = this.loading;
    }
    if (changes['rowData']) {
      if (this.loading === null) {
        this.isLoading = false;
      }
    }
    if (changes['columnDefs']) {
      this.buildFinalColumnDefs();
    }
    if (this.isServerSide && this.getRowsParams) {
      if (changes['rowData'] || changes['totalRows']) {
        const rows = this.rowData || [];
        this.getRowsParams.successCallback(rows, this.totalRows);
        this.getRowsParams = null; // Consume it so we don't double call
      }
    }
    // columnDefs changing on its own (not just rowData) matters too: several consumers
    // (my-approval-document.ts, draft-request-list.ts, etc.) mount the grid with a placeholder
    // set of columns, then rebuild columnDefs once an async cabinet-hierarchy lookup resolves
    // and adds Division/Department/SubDepartment columns. Without also scheduling here, those
    // newly-added columns are never measured at all -- autoSizeColumns() had already run (and
    // finished) against the earlier column set by the time they're added, so they're stuck at
    // whatever default/minWidth floor AG Grid gives a brand-new column, forever.
    if ((changes['rowData'] || changes['columnDefs']) && this.autoSizeColumns && this.gridApi) {
      this.scheduleAutoSize();
    }
  }

  onGridReady(event: GridReadyEvent) {
    this.gridApi = event.api;
    this.gridReady.emit(event);
    this.syncColumnState();

    if (this.isServerSide) {
      const dataSource = {
        getRows: (params: any) => {
          this.getRowsParams = params;
          this.pageNumber = Math.floor(params.startRow / this.pageSize) + 1;

          if (this.loading === null) {
            this.isLoading = true;
          }

          this.ngZone.run(() => {
            this.serverQuery.emit({
              pageNumber: this.pageNumber,
              pageSize: this.pageSize,
              sortModel: params.sortModel.map((c: any) => ({ colId: c.colId, sort: c.sort })),
              filterModel: params.filterModel,
              searchText: this.searchValue,
              searchTerm: this.searchValue,
            });
          });
        },
      };
      this.gridApi.setGridOption('datasource', dataSource);
    }

    // Subscribe to selection changes
    this.gridApi.addEventListener('selectionChanged', () => {
      const selectedRows = this.gridApi.getSelectedRows();
      this.selectionChange.emit(selectedRows);
    });

    setTimeout(() => {
      this.isGridInitialized = true;
    });
  }

  autoSizeGridColumns(): void {
    if (!this.gridApi) return;
    const columns = this.gridApi.getColumns();
    if (!columns || columns.length === 0) return;

    // Content-sized width only -- deliberately no sizeColumnsToFit() fallback here (a previous
    // version of this method called it whenever the auto-sized columns left the grid narrower
    // than its container -- see git history). That call proportionally re-stretches EVERY
    // column, including ones with short values like "SOP" or "1.0", to exactly fill the
    // container width, which both pads out short columns for no reason and, worse, can leave a
    // column narrower than the auto-size pass just gave it if the container is narrower than
    // the full content-fit total (this is what was still clipping "Regulatory Affairs Manager
    // (...)" et al. even after the auto-size call had correctly sized it -- the sizeColumnsToFit
    // call right after was silently overriding it back down). Columns that intentionally want
    // to fill available space still can via their own flex on the column def -- that's an
    // explicit per-grid choice, untouched by this method. Overflow now scrolls horizontally
    // instead, same as the reference Users grid.
    const allColumnIds = columns.map((col: any) => col.getId());
    this.gridApi.autoSizeColumns(allColumnIds);
    this.filled = false; // every width was just reset to its content width
  }

  // A grid with few or short columns ends well short of its container and leaves an empty strip
  // on the right (e.g. the three-column "Users in Role" modal). This shares that spare width out across
  // the columns in proportion to their content width -- and ONLY ever widens them.
  //
  // It is deliberately not sizeColumnsToFit(). That call rescales every column to an exact total,
  // so run against widths that were not final yet (an early pass, before every row had painted --
  // see scheduleAutoSize) it squeezed columns below what their text needs, and long values
  // started showing "..." (the "Information Technology123..." report). Adding to the widths the
  // auto-size pass already settled can at worst leave some of the strip unfilled; it can never
  // take space away from content.
  //
  // Called once, after the last auto-size pass, not on every pass. Skips columns that size
  // themselves (flex) or opt out (suppressSizeToFit), and anything pinned (not in the scrollable
  // centre area measured here).
  // Set once spare width has been handed out. If the grid later gets narrower (the page's own scrollbar appears, the side
  // menu opens), those widened columns would leave a horizontal scrollbar, so the columns are re-measured to their content
  // width and the spare is shared out again against the new width.
  private filled = false;

  private fillSpareWidth(retry = true): void {
    if (!this.gridApi) return;

    const range = this.gridApi.getHorizontalPixelRange();
    const viewportWidth = range.right - range.left;
    if (viewportWidth <= 0) return;

    const columns = this.gridApi.getDisplayedCenterColumns();
    const totalWidth = columns.reduce((sum, col) => sum + col.getActualWidth(), 0);

    // A few pixels of tolerance so rounding never triggers a pointless resize (or, worse, a
    // horizontal scrollbar for a 1px overshoot).
    const spare = viewportWidth - totalWidth - 4;
    if (spare <= 0) {
      if (this.filled && retry && totalWidth - viewportWidth > 2) {
        this.autoSizeGridColumns(); // resets `filled`
        this.fillSpareWidth(false);
      }
      return;
    }

    const growable = columns.filter((col) => {
      const def = col.getColDef();
      return !def.flex && !def.suppressSizeToFit && !!def.field;
    });
    if (growable.length === 0) return;

    // The spare width is shared out in proportion to each column's content width, so every column widens by the same
    // percentage: a short column (an ID, a Type) stays short, a long one gets more, and no single column is left with a big
    // empty gap after its text. Only ever widens, so no text is squeezed.
    const growTotal = growable.reduce((sum, col) => sum + col.getActualWidth(), 0);
    if (growTotal <= 0) return;
    this.gridApi.applyColumnState({
      state: growable.map((col) => ({
        colId: col.getColId(),
        width: col.getActualWidth() + Math.floor((spare * col.getActualWidth()) / growTotal),
      })),
    });
    this.filled = true;
  }

  // The grid's own width changes after the first fill when the page layout settles (side menu, tabs, modal opening) or the
  // window is resized. Fill again then: it only adds to widths when there is spare room, so repeating it is harmless.
  private fillTimer: any;
  onGridSizeChanged(): void {
    if (!this.autoSizeColumns) return;
    clearTimeout(this.fillTimer);
    this.fillTimer = setTimeout(() => this.fillSpareWidth(), 200);
  }

  onFirstDataRendered(event: any): void {
    if (this.autoSizeColumns) {
      this.scheduleAutoSize();
    }
  }

  onRowDataUpdated(event: any): void {
    if (this.autoSizeColumns) {
      this.scheduleAutoSize();
    }
  }

  // autoSizeColumns() measures whatever's CURRENTLY painted in the DOM -- for a grid that just
  // mounted (e.g. inside an nz-modal, or right after rowData loads), AG Grid doesn't guarantee
  // every row's cell text is committed to the DOM on the very first tick. A single immediate or
  // fixed-delay call can catch some rows before their content paints and permanently undersizes
  // that column, since this is a one-time calculation, not reactive -- observed directly: in a
  // 10-row page, most cells widened correctly but one ("Regulatory Affairs Manager (...)")
  // stayed clipped because its row hadn't painted yet when the single delayed call fired.
  // Re-running the measurement a few times over the following ~400ms reliably catches whichever
  // pass finally sees a fully-painted grid.
  //
  // Two things make that safe to do repeatedly without wrecking interactivity:
  //
  //   * runOutsideAngular -- autoSizeColumns() only mutates column widths inside AG Grid, which
  //     owns its own rendering. Left inside the zone, every rAF and timeout below triggered a
  //     full application-wide change-detection pass, and each of those also forces a synchronous
  //     layout because measuring cells reads geometry. With three passes per call from three
  //     call sites, a single grid load could fire nine reflow+CD cycles, which is what made every
  //     later click (the rich text editor, a form input) wait seconds before the browser painted.
  //
  //   * the in-flight guard -- onFirstDataRendered, onRowDataUpdated and ngOnChanges all fire for
  //     the same one data load. Without it each scheduled its own set of passes on top of the
  //     others; now the first one owns the burst and the rest are no-ops until it finishes.
  private autoSizeScheduled = false;

  private scheduleAutoSize(): void {
    if (this.autoSizeScheduled) return;
    this.autoSizeScheduled = true;

    this.ngZone.runOutsideAngular(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => this.autoSizeGridColumns()));
      setTimeout(() => this.autoSizeGridColumns(), 150);
      setTimeout(() => {
        this.autoSizeGridColumns();
        this.autoSizeScheduled = false;
        // Only now, once content widths are as settled as they will get, spend any spare width.
        this.fillSpareWidth();
      }, 400);
    });
  }

  onSelectionChanged() {
    const selectedRows = this.gridApi.getSelectedRows();
  }

  saveColumnPrefs() {
    localStorage.setItem('documentGridColumns', JSON.stringify(this.columnToggles));
  }

  toggleColumn(col: any, checked: boolean): void {
    //if (!this.gridApi) return;

    col.visible = checked;
    this.gridApi.setColumnsVisible([col.field], col.visible);
  }

  syncColumnState() {
    if (!this.gridApi || !this.columnToggles) return;

    this.columnToggles.forEach((c) => {
      const column = this.gridApi.getColumn(c.field);
      c.visible = !!column?.isVisible();
    });
  }

  // toggleAllColumns(event: any) {
  //   const visible = event.target.checked;

  //   this.columnToggles?.forEach((c) => {
  //     c.visible = visible;
  //   });
  // }

  onSortChanged() {
    if (!this.isGridInitialized) return;
    if (this.isServerSide) return; // AG Grid Infinite model automatically triggers getRows
    this.pageNumber = 1;
    this.emitQuery();
  }

  onFilterChanged() {
    if (!this.isGridInitialized) return;
    if (this.isServerSide) return; // AG Grid Infinite model automatically triggers getRows
    this.pageNumber = 1;
    this.emitQuery();
  }

  private emitQuery() {
    if (!this.gridApi) return;
    if (!this.pageSize || !this.pageNumber) return;

    if (this.loading === null) {
      this.isLoading = true;
    }

    this.serverQuery.emit({
      pageNumber: this.pageNumber,
      pageSize: this.pageSize,
      sortModel: this.gridApi
        .getColumnState()
        .filter((c) => c.sort)
        .map((c) => ({ colId: c.colId, sort: c.sort })),
      filterModel: this.gridApi.getFilterModel(),
      searchText: this.searchValue,
      searchTerm: this.searchValue,
    });
  }

  onCellValueChanged(event: any) {
    if (
      event.newValue === event.oldValue ||
      event.newValue === null ||
      event.newValue === undefined
    ) {
      return;
    }

    this.rowEdited.emit({
      data: event.data,
      field: event.colDef.field,
      newValue: event.newValue,
      oldValue: event.oldValue,
    });
  }

  onCellClicked(event: any) {
    this.cellClicked.emit(event);
  }

  onRowSelected(event: any): void {
    if (event.node.selected) {
      this.rowSelected.emit(event.node.data);
    } else {
      this.rowDeselected.emit(event.node.data);
    }
  }

  toggleShow = false;

  toggleDisplayOptions(): void {
    this.toggleShow = !this.toggleShow;
  }

  areAllColumnsVisible() {
    this.columnToggles?.every((c) => c.visible);
  }
  isAllSelected = true;

  toggleAllColumns(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;

    if (!this.gridApi || !this.columnToggles?.length) {
      return;
    }

    const fields = this.columnToggles.map((c) => c.field);

    this.columnToggles.forEach((col) => {
      col.visible = checked;
    });

    this.gridApi.setColumnsVisible(fields, checked);
  }

  searchValue = '';
  onSearchModelChange(value: string) {
    this.searchValue = value;
    // A grid with all its rows loaded here (no server query behind it) searches them itself; before, its Search box did
    // nothing unless a parent listened for (serverQuery).
    if (!this.isServerSide && this.gridApi) {
      this.gridApi.setGridOption('quickFilterText', value);
    }
    this.refresh();
  }

  onSearchEnter() {
    this.refresh();
  }

  refresh() {
    this.pageNumber = 1;
    if (this.gridApi) {
      this.gridApi.redrawRows();
    }
    if (this.isServerSide && this.gridApi) {
      // Both are needed HERE, unlike in onPaginationChanged. A caller asking for a refresh has
      // usually not changed the page size, so setGridOption is a no-op that fetches nothing --
      // refreshInfiniteCache is what actually re-requests. (Where the size HAS changed, the
      // setGridOption alone does the refetch and the second call is a duplicate; see the note
      // in onPaginationChanged.)
      this.gridApi.setGridOption('cacheBlockSize', this.pageSize);
      this.gridApi.refreshInfiniteCache();
    } else {
      this.emitQuery();
    }
  }

  onPaginationChanged(event: any): void {
    if (!this.gridApi || !this.isServerSide) return;

    const newPageSize = this.gridApi.paginationGetPageSize();
    if (newPageSize !== this.pageSize) {
      this.pageSize = newPageSize;
      this.pageSizeChange.emit({ gridId: this.gridId, pageSize: this.pageSize });

      // Changing cacheBlockSize is enough on its own: AG Grid discards the cache and re-requests
      // block 0 at the NEW size. The refreshInfiniteCache() that used to follow it was a second
      // fetch of the same rows -- measured on AG Grid 34 with this project's own build:
      //
      //   setGridOption('cacheBlockSize', 50) alone  -> 1 getRows, startRow=0 endRow=50
      //   refreshInfiniteCache() alone               -> 1 getRows, startRow=0 endRow=10  (stale size)
      //   both, as this did                          -> 2 getRows
      //
      // Note the middle row: refreshInfiniteCache on its own re-requests at the OLD block size,
      // so it is not the one to keep.
      this.gridApi.setGridOption('cacheBlockSize', this.pageSize);
    }
  }

  highlightTextInElement(element: Node, searchTerm: string): void {
    if (!searchTerm) return;
    const lowerSearch = searchTerm.toLowerCase();
    const children = Array.from(element.childNodes);

    for (const child of children) {
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.nodeValue || '';
        const lowerText = text.toLowerCase();
        if (lowerText.includes(lowerSearch)) {
          const fragment = document.createDocumentFragment();
          let lastIndex = 0;
          const escapedSearch = searchTerm.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&');
          const regex = new RegExp(`(${escapedSearch})`, 'gi');

          let match;
          while ((match = regex.exec(text)) !== null) {
            const matchIndex = match.index;
            const matchText = match[0];

            if (matchIndex > lastIndex) {
              fragment.appendChild(document.createTextNode(text.substring(lastIndex, matchIndex)));
            }

            const mark = document.createElement('mark');
            mark.style.backgroundColor = '#ffeb3b';
            mark.style.padding = '0 2px';
            mark.style.borderRadius = '2px';
            mark.textContent = matchText;
            fragment.appendChild(mark);

            lastIndex = regex.lastIndex;
          }

          if (lastIndex < text.length) {
            fragment.appendChild(document.createTextNode(text.substring(lastIndex)));
          }

          child.replaceWith(fragment);
        }
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        this.highlightTextInElement(child, searchTerm);
      }
    }
  }
}