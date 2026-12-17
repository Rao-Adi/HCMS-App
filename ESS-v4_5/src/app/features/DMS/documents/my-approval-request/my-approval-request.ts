import { openDocumentPreview } from '@app/shared/document-preview/document-preview';
import { RevisionHistoryModal } from '../revision-history-modal/revision-history-modal';
import { CommonModule } from '@angular/common';
import { Component, ViewChild, TemplateRef, OnInit, OnDestroy } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { Subscription } from 'rxjs';
import { AgGridWrapper } from '@app/shared/ag-grid-wrapper/ag-grid-wrapper';
import { SafeTranslatePipe } from '@app/shared/pipes/filter-label/safeTranslate.pipe';
import { ColDef } from 'ag-grid-community';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NzSelectModule } from 'ng-zorro-antd/select';
import { NzSwitchModule } from 'ng-zorro-antd/switch';
import { NzRadioModule } from 'ng-zorro-antd/radio';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { CabinetSelection, ColumnToggle, SelectList } from '@app/shared/interfaces/interfaces';
import { FormsModule } from '@angular/forms';
import { DocumentTypeList } from '@app/shared/Dropdowns/document-type-list/document-type-list';
import { CabinetStructureList } from '@app/shared/Dropdowns/cabinet-structure-list/cabinet-structure-list';
import { DMSRichTextEdit } from '@app/shared/dmsrich-text-edit/dmsrich-text-edit';
import { DocumentRequestService } from '@app/shared/services/document-request.service';
import { NzModalModule, NzModalService } from 'ng-zorro-antd/modal';
import { WorkflowObservationDialogComponent } from '@app/shared/Dialog/workflow-observation-dialog-component/workflow-observation-dialog-component';
import { getWorkflowActionLabel, getWorkflowSuccessMessage } from '@app/shared/utils/workflow-action-label';
import { WorkflowApprovalHistoryComponent } from '@app/shared/Dialog/workflow-approval-history-component/workflow-approval-history-component';
import { PermissionService } from '@app/shared/services/permission.service';
import { EmployeeDraftObservationService } from '@app/shared/services/employee-draft-observation.service';
import { NotificationToastService } from '@app/shared/notification/notification.service';
import { CustomDateFormatPipe } from '@app/shared/pipes/date-format-pipe';
import { NavigationCountsService } from '@app/shared/services/navigation-counts.service';
import { TemplateService } from '@app/shared/services/template.service';
import { CabinetHierarchyService } from '@app/shared/services/CacheServices/cabinet-hierarchy-service';
import { statusCellRenderer } from '@app/shared/utils/document-status';


@Component({
  selector: 'app-my-approval-request',
  imports: [
    CommonModule,
    FormsModule,
    SafeTranslatePipe,
    NzSelectModule,
    AgGridWrapper,
    NzIconModule,
    NzSwitchModule,
    NzRadioModule,
    NzButtonModule,
    DocumentTypeList,
    CabinetStructureList,
    DMSRichTextEdit,
    NzModalModule,
  ],
  templateUrl: './my-approval-request.html',
  styleUrl: './my-approval-request.css',
})
export class MyApprovalRequest implements OnInit, OnDestroy {
  @ViewChild(AgGridWrapper) agGridWrapper!: AgGridWrapper;
  @ViewChild('documentModalTpl') documentModalTpl!: TemplateRef<any>;
  private subscriptions: Subscription[] = [];

  selectedTab: string = 'Pending';

  // --- PERMISSION FLAGS ---
  canAdd = false;
  canEdit = false;
  canDelete = false;
  formId = 'myapprovalrequest';

  selectedDivisions?: string = '';
  selectedDepartment?: string = '';
  selectedSubDepartment?: string = '';
  selectedBusinessDomain?: string = '';
  selectedDocumentType?: string = '';
  templateHtml: string = '';
  draftFileUrl: string = '';
  /**
   * Every checked row, so an action can be applied to all of them at once. requestId / stepId
   * below still track the FIRST selected row exactly as before, so the detail panel and the
   * single-record path are untouched.
   */
  selectedRows: any[] = [];

  requestId: number = 0;
  currentDocumentName: string = '';
  selectedDocumentTypeCode: string = '';

  // Default Column Definitions: Apply configuration across all columns
  defaultColDef: ColDef = {
    filter: true,
    cellDataType: false,
    editable: false,
  };

  totalPendingDocuments = 0;
  totalApprovedDocuments = 0;
  totalDisApprovedDocuments = 0;
  rowData: any[] = [];
  pendingRequestCount: number = 0;
  approvedRequestCount: number = 0;
  disapprovedRequestCount: number = 0;
  public noRowsOverlay: string = '';
  selectedPageSize = 10;
  LoginEmpId: string = '';

  documentRequestsData: any[] = [];
  totalRows = 0;
  pageNumber = 1;

  currentGridQuery: any = {
    pageNumber: 1,
    pageSize: 10,
    sortModel: [],
    filterModel: {},
    searchTerm: '',
  };

  // Track selection state
  hasSelectedRows = false;
  stepId: number = 0;
  selectedRow: any = null;
  employees: any[] = [];
  selectedEmployee?: string = '';
  observationData: any[] = [];
  observation: string = '';
  documentColumnDefsWithoutStatus: ColDef[] = [];

  // field name each cabinet level maps to in the row data, keyed by level number
  private readonly cabinetLevelFields: Record<number, { field: string; label: string }> = {
    1: { field: 'division', label: 'Division' },
    2: { field: 'department', label: 'Department' },
    3: { field: 'subdepartment', label: 'Sub-Department' },
    4: { field: 'businessdomain', label: 'Business Domain' },
  };

  // Columns before the cabinet (Division/Department/...) columns
  private readonly leadingColumnDefs: ColDef[] = [
    {
      field: 'documentType',
      headerName: 'Document Type',
    },
    {
      field: 'documentRequestId',
      headerName: 'Request ID',
    },
    {
      field: 'documentName',
      headerName: 'Document Name',
      cellRenderer: (params: any) => {
        if (!params.data) return '';
        return `
          <span
            style="color:#1976d2; cursor:pointer; text-decoration:underline"
            data-action="open"
          >
            ${params.value || 'View'}
          </span>
        `;
      },
      onCellClicked: (event: any) => {
        this.openDocumentModal(event.data);
      },
    },
    // The actual document this request is against -- so the approver can tell WHICH document a
    // Revision/Obsoletion request is for. Blank for a plain Creation request (no target document
    // exists yet), per the client's explicit ask.
    {
      field: 'documentNumber',
      headerName: 'Document Number',
    },
    {
      field: 'proposedContent',
      headerName: 'ProposedContent',
      hide: true,
    },
    {
      field: 'rowVersion',
      headerName: 'RowVersion',
      hide: true,
    },
    {
      field: 'stepId',
      headerName: 'StepId',
      hide: true,
    },
    {
      field: 'stepOrder',
      headerName: 'StepOrder',
      hide: true,
    },
    {
      field: 'startedAt',
      headerName: 'StartedAt',
      hide: true,
    },
    {
      field: 'justification',
      headerName: 'Rationale',
      editable: false,
      cellRenderer: (params: any) => {
        const val = params.value || (params.data && params.data.justification) || '';
        if (!val) return '<span>-</span>';
        return `
          <span
            style="color:#1976d2; cursor:pointer; text-decoration:underline"
            data-action="open-justification"
          >
            Rationale
          </span>
        `;
      },
      onCellClicked: (event: any) => {
        const val = event.value || (event.data && event.data.justification);
        if (val) {
          this.openJustificationModal(val);
        }
      },
    },
    // The observations given on this request's approval so far (the same history the Observation panel shows).
    {
      field: 'observation',
      headerName: 'My Observations',
      editable: false,
      sortable: false,
      filter: false,
      cellRenderer: (params: any) => {
        if (!params.data) return '';
        return `
          <span
            style="color:#1976d2; cursor:pointer; text-decoration:underline"
            data-action="open-observations"
          >
            My Observations
          </span>
        `;
      },
      onCellClicked: (event: any) => {
        if (event.data) this.openObservationHistory(event.data);
      },
    },
    // Revision History of the document a Revision request is against (new requirement 2026-11-12). "-" for Obsoletion / Creation.
    {
      field: 'revisionHistory',
      headerName: 'Revision History',
      editable: false,
      sortable: false,
      filter: false,
      cellRenderer: (params: any) => {
        if (!params.data) return '';
        if (!this.hasRevisionHistory(params.data)) return '<span>-</span>';
        return `
          <span
            style="color:#1976d2; cursor:pointer; text-decoration:underline"
            data-action="open-revision-history"
          >
            Revision History
          </span>
        `;
      },
      onCellClicked: (event: any) => {
        if (event.data && this.hasRevisionHistory(event.data)) this.openRevisionHistoryModal(event.data);
      },
    },
    // {
    //   field: 'proposedDocumentNumber',
    //   headerName: 'Proposed Document Number',

    // },
    {
      field: 'proposedVersionNumber',
      headerName: 'Proposed Version Number',
    },
  ];

  private readonly trailingColumnDefs: ColDef[] = [
    {
      field: 'executionStatus',
      headerName: 'Status',
      // Was an if/else chain of hex codes local to this grid -- and its reverted branch tested
      // for 'revered', a typo that never matched, so a reverted request fell through to the
      // default grey while other screens showed it in colour. Shared renderer now, so the word
      // and the colour are the same here as everywhere else.
      cellRenderer: statusCellRenderer,
    },
    // { field: 'dateOfApproval', headerName: 'Date of Approval' },
    {
      field: 'requestCreatedBy',
      headerName: 'Request Created By', 
      cellClass: 'audit-cell',
    },
    {
      field: 'requestCreatedOn',
      headerName: 'Request Created On', 
      cellClass: 'audit-cell',
    },
    {
      field: 'previousVersionCreatedBy',
      headerName: 'Previous Version Created By', 
      cellClass: 'audit-cell',
    },
    {
      field: 'previousVersionCreatedOn',
      headerName: 'Previous Version Created On', 
      cellClass: 'audit-cell',
    },
    {
      field: 'approvalHistory',
      headerName: 'Approval History',
      editable: false,
      cellRenderer: (params: any) => {
        return `
          <span 
            style="color:#1976d2; cursor:pointer; text-decoration:underline"
            data-action="open"
          >
            ${params.value ? 'Approval History' : 'Approval History'}
          </span>
        `;
      },
      onCellClicked: (event: any) => {
        this.openWorkflowDeatilsModal(event.data);
      },
    },
  ];

  // Rebuilt once the cabinet hierarchy loads (see ngOnInit), so it starts out
  // showing just the fixed columns until we know which levels are enabled.
  documentColumnDefs: ColDef[] = [...this.leadingColumnDefs, ...this.trailingColumnDefs];

  columnToggles?: ColumnToggle[] = [
    { field: 'documentType', label: 'Document Type', visible: true },
    { field: 'documentRequestId', label: 'Request ID', visible: true },
    { field: 'documentName', label: 'Document Name', visible: true },
    { field: 'documentNumber', label: 'Document Number', visible: true },
    { field: 'justification', label: 'Rationale', visible: true },
    { field: 'observation', label: 'My Observations', visible: true },
    { field: 'revisionHistory', label: 'Revision History', visible: true },
    // { field: 'proposedDocumentNumber', label: 'Proposed Document Number', visible: true },
    { field: 'proposedVersionNumber', label: 'Proposed Version Number', visible: true },
    // { field: 'dateOfApproval', label: 'Date Of Approval', visible: true },
    { field: 'requestCreatedBy', label: 'Request Created By', visible: true },
    { field: 'requestCreatedOn', label: 'Request Created On', visible: true },
    { field: 'previousVersionCreatedBy', label: 'Previous Version Created By', visible: true },
    { field: 'previousVersionCreatedOn', label: 'Previous Version Created On', visible: true },
    { field: 'approvalHistory', label: 'Approval History', visible: true },
  ];

  constructor(
    private _documentRequestService: DocumentRequestService,
    private modal: NzModalService,
    private _notificationToastService: NotificationToastService,
    private _permissionService: PermissionService,
    private route: ActivatedRoute,
    private _employeeDraftObservationService: EmployeeDraftObservationService,
    private _navigationCountsService: NavigationCountsService,
    private _cabinetHierarchyService: CabinetHierarchyService,
    private _templateService: TemplateService,
  ) {}

  ngOnInit() {
    // 1. Fetch synchronous data BEFORE any UI component can trigger an API call
    this.documentColumnDefsWithoutStatus = this.documentColumnDefs.filter(
      (col) => col.field !== 'executionStatus',
    );
    this.hasSelectedRows = false;
    this.GetLoginEmpId();

    // Matched case-insensitively: seen in production as "?tab=pending" (lowercase) even though
    // this app only ever sends "Pending" -- something outside this codebase (an email link
    // scanner/rewriter is the leading suspect) is altering the URL's casing in transit.
    // selectedTab drives strict 'Pending'/'Approved'/'Rejected' checks all over this component
    // (the tab content's *ngIf, the grid's own filter, the history modal's decision param) --
    // an unrecognized case silently matched none of them, rendering a completely blank page
    // instead of just missing the intended tab highlight.
    this.route.queryParams.subscribe((params) => {
      if (params['tab']) {
        const canonicalTab = ['Pending', 'Approved', 'Rejected'].find(
          (t) => t.toLowerCase() === String(params['tab']).toLowerCase(),
        );
        if (canonicalTab) {
          this.selectedTab = canonicalTab;
          if (this.agGridWrapper) {
            this.agGridWrapper.refresh();
          }
        }
      }
    });

    // Tab badges reflect the same shared count state the sidebar menu uses (see
    // NavigationCountsService), so this page and the menu never disagree.
    this.subscriptions.push(
      this._navigationCountsService.myRequestApprovalCounts$.subscribe((counts) => {
        this.pendingRequestCount = counts.pending;
        this.approvedRequestCount = counts.approved;
        this.disapprovedRequestCount = counts.rejectedOrReverted;
      }),
    );

    // Only show Division/Department/Sub-Department/Business Domain columns for cabinet
    // levels that are currently Enabled (CabinetLevel.isActive), labeled with whichever
    // title is configured for that level.
    this._cabinetHierarchyService.loadDropdownHierarchy().subscribe((levels) => {
      const activeLevelDefs = levels
        .filter((level) => level.isActive && this.cabinetLevelFields[level.level])
        .map((level) => ({
          ...this.cabinetLevelFields[level.level],
          title: level.title,
        }));

      this.documentColumnDefs = [
        ...this.leadingColumnDefs,
        ...activeLevelDefs.map((def) => ({ field: def.field, headerName: def.title })),
        ...this.trailingColumnDefs,
      ];
      this.documentColumnDefsWithoutStatus = this.documentColumnDefs.filter(
        (col) => col.field !== 'executionStatus',
      );

      this.columnToggles = [
        { field: 'documentType', label: 'Document Type', visible: true },
        { field: 'documentRequestId', label: 'Request ID', visible: true },
        { field: 'documentName', label: 'Document Name', visible: true },
        { field: 'documentNumber', label: 'Document Number', visible: true },
        { field: 'justification', label: 'Rationale', visible: true },
        { field: 'observation', label: 'My Observations', visible: true },
        { field: 'revisionHistory', label: 'Revision History', visible: true },
        // { field: 'proposedDocumentNumber', label: 'Proposed Document Number', visible: true },
        { field: 'proposedVersionNumber', label: 'Proposed Version Number', visible: true },
        ...activeLevelDefs.map((def) => ({ field: def.field, label: def.title, visible: true })),
        { field: 'requestCreatedBy', label: 'Request Created By', visible: true },
        { field: 'requestCreatedOn', label: 'Request Created On', visible: true },
        { field: 'previousVersionCreatedBy', label: 'Previous Version Created By', visible: true },
        { field: 'previousVersionCreatedOn', label: 'Previous Version Created On', visible: true },
        { field: 'approvalHistory', label: 'Approval History', visible: true },
      ];
    });

    this._permissionService.getPermissions(this.formId).subscribe((permissions) => {
      this.canAdd = permissions.canAdd;
      this.canEdit = permissions.canEdit;
      this.canDelete = permissions.canDelete;
      // Removed this.GetAllPendingDocuments(); to prevent double API call. AgGridWrapper triggers it automatically on init.
      this.getRequestCounts();
    });
  }

  ngOnDestroy(): void {
    this.subscriptions.forEach((sub) => sub.unsubscribe());
  }

  GetLoginEmpId() {
    this.LoginEmpId = localStorage.getItem('HRISEmpId') || '';
  }

  emptyAllFileds() {
    this.selectedDepartment = '';
    this.selectedSubDepartment = '';
    this.clearSelection();
  }

  clearSelection() {
    this.templateHtml = '';
    this.draftFileUrl = '';
    this.requestId = 0;
    this.currentDocumentName = '';
    this.selectedDocumentTypeCode = '';
    this.stepId = 0;
    this.selectedRow = null;
    this.observationData = [];
    this.hasSelectedRows = false;

    // Safely clear the selection from the ag-grid API to prevent row-index selection preservation
    if (this.agGridWrapper) {
      const wrapper = this.agGridWrapper as any;
      const api = wrapper.gridApi || wrapper.api || wrapper.agGrid?.api;
      if (api && typeof api.deselectAll === 'function') {
        api.deselectAll();
      }
    }
  }

  async onDocumentTypeChange(value: string) {
    // this.loading = true;
    this.selectedDocumentType = value;
    this.emptyAllFileds();
    this.pageNumber = 1;
    this.currentGridQuery.pageNumber = 1;
    // this.GetAllPendingDocuments();
    if (this.agGridWrapper) {
      this.agGridWrapper.refresh();
    }
  }

  async onTabChange(status: string) {
    this.selectedTab = status;
    this.emptyAllFileds();
    this.pageNumber = 1;
    this.currentGridQuery.pageNumber = 1;
    // Removed this.GetAllPendingDocuments(); to prevent double API call. AgGridWrapper triggers it automatically.
  }

  getRequestCounts() {
    // Fetches through the shared service; the ngOnInit subscription to
    // myRequestApprovalCounts$ applies the result to this page's tab badges, and
    // main-layout's own subscription applies the same result to the sidebar badge.
    this._navigationCountsService.refreshMyRequestApprovalCounts();
  }

  GetAllPendingDocuments(query?: any) {
    let searchText = '';
    let sortColumn = '';
    let sortBy = 'DESC';

    // If grid triggers the query, extract pagination parameters
    if (query && typeof query === 'object') {
      if (query.pageNumber) this.pageNumber = query.pageNumber;
      if (query.pageSize) this.selectedPageSize = query.pageSize;
      searchText = query.searchText || '';
      if (query.sortModel && query.sortModel.length > 0) {
        sortColumn = query.sortModel[0].colId;
        sortBy = query.sortModel[0].sort;
      }
    } else {
      // Otherwise, reset to page 1 for fresh filters
      this.pageNumber = 1;
    }

    const payload = {
      searchtext: searchText,
      sortby: sortBy,
      sortcolumn: sortColumn,
      isactive: true,
      pagenumber: this.pageNumber,
      pagesize: this.selectedPageSize || 10,
      divisioncode: this.selectedDivisions || '',
      departmentcode: this.selectedDepartment || '',
      subdepartmentcode: this.selectedSubDepartment || '',
      businessdomaincode: this.selectedBusinessDomain || '',
      documenttypecode: this.selectedDocumentType || '',
      requeststatus: this.selectedTab,
      empId: this.LoginEmpId || '',
    };

    // The tab this request is for. Each tab has its own grid but they all write into the same row list, so
    // a slow reply for a tab the user has already left (e.g. Approved, then back to Pending) used to land
    // afterwards and replace the Pending rows with the Approved ones -- Pending showed old approved items.
    const requestedTab = this.selectedTab;

    this._documentRequestService.getMyPendingDocumentRequest(payload).subscribe({
      next: (response) => {
        if (requestedTab !== this.selectedTab) return;
        if (response?.Success) {
          const data = response?.Data;
          const items = data?.Items || (Array.isArray(data) ? data : []);

          this.totalRows = data?.TotalCount ?? items.length;
          if (this.totalRows > 0) {
            this.documentRequestsData = items.map((item: any) => {
              // Case-insensitive helper to match backend keys
              const get = (keys: string[], defaultValue: any = ''): any => {
                for (const key of keys) {
                  if (item[key] !== undefined && item[key] !== null) return item[key];
                  const lower = key.toLowerCase();
                  if (item[lower] !== undefined && item[lower] !== null) return item[lower];
                }
                return defaultValue;
              };

              return {
                id: get(['Id', 'id']),
                documentRequestId: get(['RequestNumber', 'requestNumber', 'Id', 'id']),
                documentType: get(['DocumentType', 'documentType']),
                documentName: get(['DocumentName', 'documentName', 'Title', 'title']),
                observation: '',
                justification: get(['Justification', 'justification', 'Reason', 'reason'], ''),
                //proposedDocumentNumber: get(['DocumentNumber', 'documentNumber']),
                // The document actually being revised/obsoleted (blank for a plain Creation
                // request, which has no target document yet) -- distinct from
                // proposedDocumentNumber above, which shows a still-movable PROPOSED number even
                // for a Creation request.
                documentNumber: get(['TargetDocumentNumber', 'targetDocumentNumber']),
                // For the Revision History link: which kind of request this is (DRT-0002 = Revision) and the document it targets.
                requestTypeCode: get(['DocumentRequestTypeCode', 'documentRequestTypeCode']),
                targetDocumentId: get(['TargetDocumentId', 'targetDocumentId'], null),
                proposedVersionNumber: get(
                  ['ProposedVersionNumber', 'proposedVersionNumber', 'RowVersion', 'rowVersion'],
                  '1.0',
                ),
                division: get(['Division', 'division']),
                department: get(['Department', 'department']),
                subdepartment: get(['SubDepartment', 'subdepartment', 'subDepartment']),
                businessdomain: get(['BusinessDomain', 'businessDomain', 'businessdomain']),
                requestCreatedBy: get([
                  'CreatedBy',
                  'createdBy',
                  'RequestCreatedBy',
                  'requestCreatedBy',
                ]),
                requestCreatedOn: new CustomDateFormatPipe().transform(
                  get(['CreatedAt', 'createdAt', 'RequestCreatedAt', 'requestCreatedAt']),
                ),
                previousVersionCreatedOn: new CustomDateFormatPipe().transform(
                  get(['PreviousVersionCreatedOn', 'previousVersionCreatedOn']),
                ),
                previousVersionCreatedBy: get([
                  'PreviousVersionCreatedBy',
                  'previousVersionCreatedBy'
                ]),
                stepId: get(['StepId', 'stepId']),
                stepOrder: get(['StepOrder', 'stepOrder']),
                startedAt: get(['StartedAt', 'startedAt']),
                executionStatus: get(['ExecutionStatus', 'executionStatus']),
                proposedContent: get([
                  'ProposedContent',
                  'proposedContent',
                  'VersionContent',
                  'versionContent',
                  'Content',
                  'content',
                ]),
                draftFileUrl: get(['DraftFileUrl', 'draftFileUrl', 'draftfileurl', 'DraftFileURL']),
              };
            });
          } else {
            this.documentRequestsData = [];
            this.totalRows = 0;
          }
        } else {
          this.documentRequestsData = [];
          this.totalRows = 0;
        }
      },
      error: (err) => {
        this.documentRequestsData = [];
        this.totalRows = 0;
        this._notificationToastService.createNotification(
          'error',
          'Error',
          'Failed to fetch documents.',
        );
      },
    });
  }

  onPageSizeChanged(event: { gridId: string; pageSize: number }) {
    if (event && event.pageSize) {
      this.selectedPageSize = event.pageSize;
      this.currentGridQuery.pageSize = this.selectedPageSize;
    }
  }

  onHierarchyChange(values: CabinetSelection[]) {
    this.emptyAllFileds();

    this.selectedDivisions = values.find((v) => v.level === 1)?.value ?? null;
    this.selectedDepartment = values.find((v) => v.level === 2)?.value ?? null;
    this.selectedSubDepartment = values.find((v) => v.level === 3)?.value ?? null;
    this.selectedBusinessDomain = values.find((v) => v.level === 4)?.value ?? null;

    if (this.agGridWrapper) {
      this.agGridWrapper.refresh();
    }
  }
 
  // Handle selection changes
  onSelectionChange(selectedRows: any): void {
    this.selectedRows = Array.isArray(selectedRows) ? selectedRows : [];
    this.hasSelectedRows = selectedRows && selectedRows.length > 0;
    const row = selectedRows[0];
    if (row) {
      this.templateHtml = row.proposedContent || '';
      this.stepId = row.stepId || 0;
      this.selectedRow = row;
      this.draftFileUrl = row.draftFileUrl || '';
      this.requestId = row.requestId || row.Id || row.id;
      this.currentDocumentName = row.documentName || '';
      this.selectedDocumentTypeCode = row.documentTypeCode || '';
    } else {
      this.templateHtml = '';
      this.draftFileUrl = '';
      this.requestId = 0;
      this.currentDocumentName = '';
      this.selectedDocumentTypeCode = '';
      this.stepId = 0;
      this.selectedRow = null;
    }
    // Row selection (checkbox) is a separate AG Grid event from onCellClicked, and unlike that
    // handler this one never refreshed the Observation panel -- selecting a different document
    // this way left the previously-clicked document's observations on screen indefinitely.
    this.loadObservations(this.requestId);
  }

  openDocumentModal(rowData: any): void {
    const proposedContent = rowData?.proposedContent || '';
    const fileUrl = rowData?.draftFileUrl || '';

    if (!proposedContent && !fileUrl) {
      this._notificationToastService.createNotification(
        'warning',
        'Document',
        'No template found for this document.',
      );
      return;
    }

    this.templateHtml = proposedContent;
    this.draftFileUrl = fileUrl;
    this.requestId = rowData?.requestId || rowData?.Id || rowData?.id;
    this.currentDocumentName = rowData?.documentName || '';

    // What the approver gets depends on the Document Type's template, not on whether a file
    // happens to be attached: a Word template (with or without placeholders) is merged with this
    // content and downloaded, so the approver reviews the document as it will actually be issued
    // -- header, document number, version, signature block and all.
    //
    // An HTML template is the exception: there is no .docx to merge into, so its content is what
    // the document IS, and it is shown in the rich text modal instead.
    //
    // The lookup is cached per document type (TemplateService), so a reviewer clicking through a
    // list of the same type pays for it once. An unknown or failed lookup resolves to '' and falls
    // through to the download, which is the behaviour every one of these screens had before.
    this._templateService
      .getTemplateTypeByDocumentTypeCode(rowData?.documentTypeCode)
      .subscribe((templateType) => {
        if (templateType === TemplateService.TEMPLATE_TYPE_HTML) {
          this.openHtmlContentModal();
          return;
        }
        openDocumentPreview(this.modal, { documentId: 0, requestId: this.requestId, pending: true, title: this.currentDocumentName });
      });
  }

  /**
   * Shows the saved content in the rich text modal. Only reached for a document type whose
   * template is HTML -- for every other type the approver gets the merged .docx instead.
   */
  openHtmlContentModal(): void {
    this.modal.create({
      nzTitle: 'Document Content',
      nzContent: this.documentModalTpl,
      nzFooter: null,
      nzWidth: '70%',
      nzStyle: { top: '20px' },
    });
  }


  onCellClicked(event: any): void {
    const row = event.data;
    this.templateHtml = row?.proposedContent || '';
    this.draftFileUrl = row?.draftFileUrl || '';
    this.requestId = row?.requestId || row?.Id || row?.id;
    this.currentDocumentName = row?.documentName || '';
    this.selectedDocumentTypeCode = row?.documentTypeCode || '';
    this.stepId = row?.stepId || 0;
    this.loadObservations(row?.id);
    this.selectedRow = row;
  }

  openWorkflowDeatilsModal(rowData: any) {
    //console.log('Row clicked:', rowData);

    const modalRef = this.modal.create({
      nzTitle: 'Approval History',
      nzContent: WorkflowApprovalHistoryComponent,
      nzData: {
        id: rowData.id,
        entityType: 'Request',
        // selectedTab is passed straight through as the decision filter, but the backend's
        // filter only ever matches an exact 'Rejected'/'Reworked'/'Approved'/'All' -- neither
        // 'Rejected' (see below) nor 'Pending' as sent here ever appear as a step's OWN Decision
        // value, so both silently returned zero rows, always, regardless of what actually
        // happened on the request.
        //
        // 'Rejected': this tab's button is labeled "Reverted/Rejected" and lists BOTH outcomes
        // together (see the html: item.status can be 'Reverted' or 'Rejected' per row), but
        // selectedTab is always the single literal string 'Rejected' regardless of which one a
        // given row actually is. 'All' shows the row's complete history regardless of outcome
        // type, which is what "Approval History" should show either way.
        //
        // 'Pending': a still-pending request's earlier steps are already decided (by
        // definition -- a sequential workflow can't reach a later step until every prior one is
        // Approved), so asking for 'Approved' shows exactly that prior history. There's no
        // decision value that also includes the current not-yet-decided step, since Decision is
        // NULL until someone actually acts on it.
        decision:
          this.selectedTab === 'Rejected'
            ? 'All'
            : this.selectedTab === 'Pending'
              ? 'Approved'
              : this.selectedTab,
      },
      nzFooter: null, // custom footer handled inside component
      nzWidth: '70%',
    });

    modalRef.afterClose.subscribe((result) => {
      console.log('Modal closed with:', result);
    });
  }

  openJustificationModal(justificationText: string): void {
    const text = justificationText || 'No justification provided.';
    const modalRef = this.modal.create({
      nzTitle: 'Rationale',
      nzContent: `<div style="padding: 16px; font-size: 14px; line-height: 1.6; color: #1e293b; white-space: pre-wrap; word-break: break-word;">${text}</div>`,
      nzClosable: true,
      nzMaskClosable: true,
      // Only the X closes it: no Close button in the footer.
      nzFooter: null,
      nzWidth: 600,
    });
  }

  hasRevisionHistory(row: any): boolean {
    // A Revision or an Obsoletion is against an existing document, which has a history of versions to show.
    const code = String(row?.requestTypeCode ?? '').toUpperCase();
    return (code === 'DRT-0002' || code === 'DRT-0003') && !!row?.targetDocumentId;
  }

  // RevisionHistoryModal reads documentId from the row it is given -- here, the document the request revises.
  openRevisionHistoryModal(row: any): void {
    this.modal.create({
      nzTitle: 'Revision History',
      nzContent: RevisionHistoryModal,
      nzData: { data: { documentId: row.targetDocumentId } },
      nzFooter: null,
      nzWidth: '70%',
    });
  }

  // The "My Observations" link of a row: everything observed on that request so far, in the same dialog the document screen uses.
  openObservationHistory(rowData: any) {
    this.modal.create({
      nzTitle: 'Observation',
      nzContent: WorkflowObservationDialogComponent,
      nzData: {
        id: rowData.Id ?? rowData.id,
        entityType: 'Request',
        mode: 'view',
        includeMyDraft: this.selectedTab === 'Pending',
        action: 'Approver',
        // 'All' (not the tab): the backend filter matches a step's own decision, so 'Pending' matched nothing and 'Rejected'
        // left out reverted steps -- see loadObservations.
        decision: 'All',
      },
      nzFooter: null,
      nzWidth: '70%',
    });
  }

  loadObservations(requestId: any) {
    // Cleared up front, not just in the response branches below -- otherwise the previous
    // document's observations stay visible for the entire round trip to the new one's.
    this.observationData = [];
    if (!requestId) {
      return;
    }
    // 'All', not selectedTab: the backend filter matches a step's own Decision, which is only ever
    // Approved / Rejected / Reworked. 'Pending' matched nothing, and 'Rejected' excluded every
    // reverted step (stored as 'Reworked') -- so the action just performed was missing from the
    // history that exists to show it. Mirrors my-approval-document.ts.
    this._documentRequestService.GetWorkflowObservationDetails(requestId, 'Request', 'All').subscribe({
      next: (response) => {
        if (response && response.Data) {
          this.observationData = response.Data.map((item: any) => ({
            // Mapping to match the HTML template for observation cards
            loggedBy: item.EmployeeName,
            designation: item.Designation,
            // Stored as 'Reworked', shown everywhere as 'Reverted' -- the template's badge classes
            // and label both test for 'Reverted', so the raw value rendered with no status colour.
            status: item.Decision === 'Reworked' ? 'Reverted' : item.Decision,
            date: item.ActionAt || item.StatusUpdatedOn,
            observation: item.Observation,
            // You can keep other fields if needed for other logic
            ...item,
          }));
        } else {
          this.observationData = [];
        }
      },
    });
  }

  promptAction(action: string) {
    if (!this.selectedRow) return;

    const modalRef = this.modal.create({
      nzTitle: `Observation - ${getWorkflowActionLabel(action, 'Request')}`,
      nzContent: WorkflowObservationDialogComponent,
      nzData: {
        id: this.selectedRow.Id || this.selectedRow.id,
        entityType: 'Request',
        mode: 'input',
        action: action,
        decision: this.selectedTab
      },
      nzFooter: null,
      nzWidth: 800,
    });

    modalRef.afterClose.subscribe((result) => {
      if (!result) return;
      const actionStr = (action || '').toUpperCase();
      const isApprove = actionStr === 'APPROVED' || actionStr === 'APPROVE';
      if (!isApprove && (!result.observation || result.observation.trim() === '')) {
        return;
      }
      this.submitWorkflowAction(action, result.observation || '');
    });
  }

  submitWorkflowAction(action: string, observation: string) {
    if (action !== 'APPROVED' && (!observation || observation.trim() === '')) {
      this._notificationToastService.createNotification(
        'error',
        'Validation',
        'Observation is required',
      );
      return;
    }

    const targets = this.collectRequestTargets();

    this.runRequestActions(action, observation, targets, 0, {
      ok: 0,
      failed: [],
      lastMessage: 'Action completed successfully.',
    });
  }

  /**
   * One entry per checked row. When nothing is checked this falls back to the single request the
   * panel is showing, so the existing one-at-a-time behaviour is unchanged.
   *
   * Keyed on stepId because that is what this endpoint takes -- the approval step being actioned,
   * not the request itself.
   */
  private collectRequestTargets(): { stepId: number; name: string }[] {
    const targets = (this.selectedRows || [])
      .map((r: any) => ({
        stepId: r?.stepId ?? r?.StepId ?? 0,
        name: r?.documentName ?? r?.requestNumber ?? '',
      }))
      .filter((t: any) => t.stepId);

    if (!targets.length) {
      targets.push({ stepId: this.stepId, name: this.currentDocumentName || '' });
    }

    return targets;
  }

  /**
   * Applies the action to each target in turn.
   *
   * Sequential, not parallel, and deliberately so: each call mutates workflow state, and firing
   * them together would race the grid refresh and the badge counts. One failure does not abort
   * the rest -- it is collected and reported at the end.
   */
  private runRequestActions(
    action: string,
    observation: string,
    targets: { stepId: number; name: string }[],
    index: number,
    summary: { ok: number; failed: string[]; lastMessage: string },
  ): void {
    if (index >= targets.length) {
      this.finishRequestActions(action, targets, summary);
      return;
    }

    const target = targets[index];
    const label = target.name || String(target.stepId);

    const payLoad = {
      empId: this.LoginEmpId,
      stepId: target.stepId,
      action: action,
      observation: observation,
    };

    this._documentRequestService.takeWorkflowActionOnDocumentRequest(payLoad).subscribe({
      next: (response: any) => {
        if (response?.Success) {
          summary.ok++;
          // Message reflects the action actually taken -- the backend derives it from the same
          // decision value it just persisted, instead of duplicating that mapping here.
          summary.lastMessage = response?.Message || summary.lastMessage;
        } else {
          summary.failed.push(label + ': ' + (response?.Message || 'failed'));
        }
        this.runRequestActions(action, observation, targets, index + 1, summary);
      },
      error: (err: any) => {
        summary.failed.push(
          label + ': ' + (err?.error?.Message || 'Failed to take action on the request.'),
        );
        this.runRequestActions(action, observation, targets, index + 1, summary);
      },
    });
  }

  /** Refreshes once, after every target has been attempted, and reports what happened. */
  private finishRequestActions(
    action: string,
    targets: { stepId: number; name: string }[],
    summary: { ok: number; failed: string[]; lastMessage: string },
  ): void {
    if (summary.ok > 0) {
      this._notificationToastService.createNotification(
        'success',
        'Request',
        targets.length === 1
          ? getWorkflowSuccessMessage(action, 'request') || summary.lastMessage
          : summary.ok + ' of ' + targets.length + ' request(s) processed successfully.',
      );

      this.clearSelection();
      this.selectedRows = [];
      this.hasSelectedRows = false;
      // Every badge, not just this screen's: an approved request creates the document that the
      // Create/Update and approval queues count.
      this._navigationCountsService.refreshAfterAction('Request Workflow Action');

      // Refreshed once here rather than per record -- inside the loop this would fire one list
      // request per selected row.
      if (this.agGridWrapper) {
        this.agGridWrapper.refresh();
      } else {
        this.GetAllPendingDocuments(this.currentGridQuery);
      }
    }

    if (summary.failed.length) {
      this._notificationToastService.createNotification(
        'error',
        'Request',
        summary.failed.join(' | '),
      );
    }
  }

  exportDocumentRequests(): void {
    const payload = {
      searchtext: '',
      sortby: 'DESC',
      sortcolumn: '',
      isactive: true,
      pagenumber: 1,
      pagesize: 100000, // Export all records matching filters
      divisioncode: this.selectedDivisions || '',
      departmentcode: this.selectedDepartment || '',
      subdepartmentcode: this.selectedSubDepartment || '',
      businessdomaincode: this.selectedBusinessDomain || '',
      documenttypecode: this.selectedDocumentType || '',
      requeststatus: this.selectedTab,
      empId: this.LoginEmpId || '',
    };

    this._documentRequestService.exportMyPendingDocumentRequest(payload).subscribe({
      next: (response) => {
        // Backend (ExportMyInboxRequestsAsync) now returns a real .xlsx workbook. Use the blob
        // exactly as the server sent it (response.body already carries the server's actual
        // Content-Type) instead of re-wrapping it in a hardcoded MIME type -- forcing a
        // mismatched type here (e.g. declaring text/csv over real xlsx bytes, as a previous
        // version of this code did) is what produced a file Excel refused to open.
        const blob = response.body as Blob;
        if (!blob) {
          this._notificationToastService.createNotification(
            'error',
            'Export',
            'Failed to export document request list.',
          );
          return;
        }

        // Filename comes from the backend's own naming convention (Content-Disposition), e.g.
        // "Requests Approved by Me - (Aug 21, 2026).xlsx" -- fall back to a local name only if
        // that header is missing for some reason.
        let filename = `My_Approval_Requests_${this.selectedTab}_${new Date().toISOString().split('T')[0]}.xlsx`;
        const contentDisposition =
          response.headers.get('content-disposition') || response.headers.get('Content-Disposition');
        if (contentDisposition) {
          const matches = /filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/.exec(contentDisposition);
          if (matches != null && matches[1]) {
            filename = matches[1].replace(/['"]/g, '');
          }
        }

        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        window.URL.revokeObjectURL(url);
        this._notificationToastService.createNotification(
          'success',
          'Export',
          'Document request list exported successfully!',
        );
      },
      error: (err) => {
        console.error('Export failed', err);
        this._notificationToastService.createNotification(
          'error',
          'Export',
          'Failed to export document request list.',
        );
      },
    });
  }

  openObservationModal(rowData: any) {
    //console.log('Row clicked:', rowData);
    const modalRef = this.modal.create({
      nzTitle: 'Observation',
      nzContent: WorkflowObservationDialogComponent,
      nzData: {
        id: rowData.id,
        entityType: 'Request',
        mode: 'view',
        action: 'Approver',
        // 'All' -- see loadObservations above for why the tab name filtered out the very action
        // the user had just performed.
        decision: 'All',
      },
      nzFooter: null,
      nzWidth: '70%',
    });

    modalRef.afterClose.subscribe((result) => {
      if (!result) return;
      this.observation = result.observation;
    });
  }

  downloadDraft(): void {
    if (!this.requestId) {
      this._notificationToastService.createNotification(
        'warning',
        'Draft',
        'No drafted file available for download.',
      );
      return;
    }

    this._documentRequestService.DownloadDraftDocument(this.requestId).subscribe({
      next: (response: any) => {
        const body = response?.body || response;
        let blob: Blob | null = null;

        if (body instanceof Blob) {
          blob = body;
        } else if (body instanceof ArrayBuffer) {
          blob = new Blob([body]);
        }

        if (blob) {
          if (blob.type === 'application/json' || blob.type === 'application/problem+json') {
            blob.text().then((text) => {
              try {
                const res = JSON.parse(text);
                this._notificationToastService.createNotification(
                  'warning',
                  'Draft',
                  res.Message || 'Draft not available.',
                );
              } catch {
                this._notificationToastService.createNotification(
                  'error',
                  'Draft',
                  'Failed to read response.',
                );
              }
            });
            return;
          }

          let filename = `Draft_${this.currentDocumentName || this.requestId}`;
          const contentDisposition =
            response?.headers?.get('content-disposition') ||
            response?.headers?.get('Content-Disposition');
          if (contentDisposition) {
            const matches = /filename[^;=\n]*=((['"]).*?\2|[^;\n]*)/.exec(contentDisposition);
            if (matches != null && matches[1]) {
              filename = matches[1].replace(/['"]/g, '');
            }
          }

          const url = window.URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          window.URL.revokeObjectURL(url);
        } else {
          this._notificationToastService.createNotification(
            'warning',
            'Draft',
            'No drafted file available for download.',
          );
        }
      },
      error: (err: any) => {
        if (
          err.error instanceof Blob &&
          (err.error.type === 'application/json' || err.error.type === 'application/problem+json')
        ) {
          err.error.text().then((text: string) => {
            try {
              const res = JSON.parse(text);
              this._notificationToastService.createNotification(
                'error',
                'Draft',
                res.Message || 'Failed to download draft.',
              );
            } catch {
              this._notificationToastService.createNotification(
                'error',
                'Draft',
                'Failed to download draft.',
              );
            }
          });
        } else {
          console.error('Error downloading draft', err);
          this._notificationToastService.createNotification(
            'error',
            'Draft',
            'Failed to download draft.',
          );
        }
      },
    });
  }
}
