import { CommonModule } from '@angular/common';
import { Component, Inject, Input } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  EditableAgGridWrapper,
  GridColumn,
  GridConfig,
} from '@app/shared/editable-ag-grid-wrapper/editable-ag-grid-wrapper'; 
import { CabinetLevel } from '@app/shared/interfaces/interfaces';
import { NotificationToastService } from '@app/shared/notification/notification.service';
import { CustomDateFormatPipe } from '@app/shared/pipes/date-format-pipe';
import { AttributeMandatoryScopeService } from '@app/shared/services/attribute-mandatory-scope.service';
import { CabinetGridService } from '@app/shared/services/CacheServices/cabinet-grid.service';
import { CabinetHierarchyService } from '@app/shared/services/CacheServices/cabinet-hierarchy-service'; 
import { PermissionService } from '@app/shared/services/permission.service';
import { ColDef } from 'ag-grid-community';
import { NZ_MODAL_DATA, NzModalRef } from 'ng-zorro-antd/modal';

@Component({
  selector: 'app-mandatory-cabinet-wise-popup',
  imports: [CommonModule, FormsModule, EditableAgGridWrapper],
  templateUrl: './mandatory-cabinet-wise-popup.html',
  styleUrl: './mandatory-cabinet-wise-popup.css',
})
export class MandatoryCabinetWisePopup {
  @Input() data: any;

   // --- PERMISSION FLAGS ---
  canAdd = false;
  canEdit = false;
  canDelete = false;
  formId = 'cabinetstructure';

  cabinetId!: number;

  divisionPageSize = 10;
  employeePageSize = 10;
  // add more as needed...
  selectedPageSize = 1; // default value
  // Default Column Definitions: Apply configuration across all columns
  defaultColDef: ColDef = {
    filter: true,
    cellDataType: false,
  };

  totalCount = 0;
  rowData: any[] = [];

  gridConfig: GridConfig = {} as GridConfig;

  mandatoryCabinetData: any[] = [];

  mandatoryOptions = [
    { id: true, text: 'Yes' },
    { id: false, text: 'No' },
  ];

  divisions: any[] = [];
  departments: any[] = [];
  subDepartments: any[] = [];

  dropdownDataSources: Record<number, any[]> = {};
  cabinetHierarchy: CabinetLevel[] = [];
  levelTitles: Record<number, string> = {};

  constructor(
    private modalRef: NzModalRef,
    @Inject(NZ_MODAL_DATA) public modalData: any,
    private _attributeMandatoryService: AttributeMandatoryScopeService,
    private _notificationToastService: NotificationToastService,
    private readonly hierarchyService: CabinetHierarchyService,
    private cabinetGridService: CabinetGridService,
    private _permissionService: PermissionService
  ) {
    this.cabinetId = modalData.data;
    //console.log('Received cabinet id:', this.cabinetId);
 
  }

  ngOnInit() {
    this._permissionService.getPermissions(this.formId).subscribe((permissions) => {
      this.canAdd = permissions.canAdd;
      this.canEdit = permissions.canEdit;
      this.canDelete = permissions.canDelete;

      this.hierarchyService.loadDropdownHierarchy().subscribe((levels) => {
        this.cabinetHierarchy = levels;

        this.cabinetGridService.loadDropdownData(levels).subscribe(() => this.buildGrid());
      });

      this.loadScopes();
      // this.getAllDivisionList();
      // this.getAllDepartmentList();
      // this.getAllSubDepartmentList();
    });
  }

  private getColumns(): GridColumn[] {
    return [
      ...this.cabinetGridService.buildCabinetColumns(this.cabinetHierarchy, { blankMeansAll: true }),
      ...this.getRemainingColumns(),
    ];
  }

  private getRemainingColumns(): GridColumn[] {
    return [
      {
        field: 'mandatory',
        headerName: 'Mandatory',
        type: 'dropdown',
        dropdownOptions: this.mandatoryOptions,
        dropdownValueField: 'id',
        dropdownDisplayField: 'text',
      },
    ];
  }

  pinnedTopRowDataPlanning: UploadDocumentColumns[] = [
    {
      divisionId: null,
      divisionName: null,
      departmentId: null,
      departmentName: null,
      subDepartmentId: null,
      subDepartmentName: null,
      mandatory: true,
      isNewRow: true,
    },
  ];

  private buildGrid(): void {
    this.gridConfig = {
      columns: this.getColumns(),
      enablePagination: true,
      pageSize: 10,
      pageSizeOptions: [10, 20, 50, 100, 500],
      enableSorting: true,
      enableFiltering: true,
      enableSelection: true,
      enableInlineAdd: this.canAdd,
      enableInlineEdit: this.canEdit,
      enableInlineDelete: this.canDelete,
      rowHeight: 47,
      headerHeight: 40,
      domLayout: 'autoHeight',
      theme: 'ag-theme-alpine',
      suppressCellFocus: true,
    };
  }

  private getDisplayName(options: any[], id: any): string {
    const option = options.find((opt) => opt.id == id);
    return option ? option.text : '';
  }

  private generateId(): number {
    return Date.now();
  }

  private getTextById(options: any[], id: any, valueField: string, displayField: string): string {
    if (id === null || id === undefined) return '';
    return options.find((o) => o[valueField] === id)?.[displayField] ?? id;
  }

  onRowAdded(event: { rowData: any }): void {
    this._attributeMandatoryService.create(this.toPayload(event.rowData)).subscribe({
      next: () => this.saved('Mandatory setting added successfully!'),
      error: (err) => this.failed(err),
    });
  }

  onRowUpdated(event: { rowData: any }): void {
    const payLoad = { ...this.toPayload(event.rowData), id: event.rowData.Id, isActive: true };
    this._attributeMandatoryService.update(payLoad).subscribe({
      next: () => this.saved('Mandatory setting updated successfully!'),
      error: (err) => this.failed(err),
    });
  }

  onRowDeleted(rowIndex: number): void {
    const row = this.mandatoryCabinetData[rowIndex];
    if (!row) return;
    this._attributeMandatoryService.delete(String(row.Id)).subscribe({
      next: () => this.saved('Mandatory setting deleted successfully!'),
      error: (err) => this.failed(err),
    });
  }

  // The cabinet cells hold codes (level1Id..level4Id); a level left as "Any" is sent blank, meaning all.
  private toPayload(row: any) {
    const code = (value: any) => (value ? String(value) : null);
    return {
      documentAttributeId: this.cabinetId,
      divisionCode: code(row.level1Id),
      departmentCode: code(row.level2Id),
      subDepartmentCode: code(row.level3Id),
      businessDomainCode: code(row.level4Id),
      isMandatory: row.mandatory === true,
    };
  }

  private saved(message: string): void {
    this._notificationToastService.createNotification('success', 'Document Attribute', message);
    this.loadScopes();
  }

  private failed(err: any): void {
    const message = err?.error?.Message || err?.Message || 'Something went wrong. Please try again.';
    this._notificationToastService.createNotification('error', 'Document Attribute', message);
    this.loadScopes(); // put the grid back to what is saved
  }

  onSelectionChanged(selectedRows: any[]): void {
    console.log('Selected rows:', selectedRows);
    // Handle selection logic
  }

  onGridReady(gridApi: any): void {
    console.log('Grid ready:', gridApi);
    // Store grid API if needed for external operations
  }

  close() {
    this.modalRef.close();
  }

  loadScopes() {
    this._attributeMandatoryService.getAttributeMandatoryScopesById(this.cabinetId).subscribe({
      next: (res) => {
        const items = res?.Data?.Items;
        this.mandatoryCabinetData = Array.isArray(items)
          ? items.map((item: any) => ({
              Id: item.Id,
              level1Id: item.DivisionCode,
              level2Id: item.DepartmentCode,
              level3Id: item.SubDepartmentCode,
              level4Id: item.BusinessDomainCode,
              mandatory: item.IsMandatory,
              CreatedAt: new CustomDateFormatPipe().transform(item.CreatedAt || ''),
              CreatedBy: item.CreatedBy,
              LastModifiedAt: new CustomDateFormatPipe().transform(item.LastModifiedAt || ''),
              LastModifiedBy: item.LastModifiedBy,
            }))
          : [];
      },
      // No rows at all is answered with "not found".
      error: () => (this.mandatoryCabinetData = []),
    });
  }

  onPageSizeChanged(event: { gridId: string; pageSize: number }) {
    const { gridId, pageSize } = event;

    this.divisionPageSize = pageSize;
    this.loadScopes();
  }

  loadBusinessDomains(query: any): void {
    const sort = query.sortModel?.[0];

    // this._businessDomainService
    //   .GetAllBusinessDomains(
    //     query.filterModel?.Name?.filter || '',
    //     sort?.sort?.toUpperCase() || 'ASC',
    //     sort?.colId || 'Name',
    //     true,
    //     query.pageNumber,
    //     query.pageSize
    //   )
    //   .subscribe((res) => {
    //     if (res?.Success) {
    //       this.businessDomainData = res.Data.Items;
    //       this.totalBusinessDomains = res.Data.TotalCount;
    //     } else {
    //       this.businessDomainData = [];
    //       this.totalBusinessDomains = 0;
    //     }
    //   });
  }
}

class UploadDocumentColumns {
  divisionId: string | null = null;
  divisionName: string | null = null;
  departmentId: string | null = null;
  departmentName: string | null = null;
  subDepartmentId: string | null = null;
  subDepartmentName: string | null = null;
  mandatory: boolean = false;
  isNewRow: boolean = false;
}
