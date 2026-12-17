import { CommonModule } from '@angular/common';
import { Component, Inject, OnInit } from '@angular/core';
import {
  FormBuilder,
  FormGroup,
  FormsModule,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { CustomDateFormatPipe } from '@app/shared/pipes/date-format-pipe';
import { DocumentRequestService } from '@app/shared/services/document-request.service';
import { EmployeeDraftObservationService } from '@app/shared/services/employee-draft-observation.service';
import { NotificationToastService } from '@app/shared/notification/notification.service';
import { NzModalRef, NZ_MODAL_DATA } from 'ng-zorro-antd/modal';

import { toHTML, Editor, Toolbar, NgxEditorModule } from 'ngx-editor';
import { TableSort, nextSort, noSort, searchRows, sortIcon, sortRows } from '@app/shared/utils/table-sort';
import { statusBadgeClass, normalizeStatusLabel } from '@app/shared/utils/document-status';
import { DateTimeLinesPipe } from '@app/shared/utils/date-time-lines';

export interface WorkflowObservationDialogData {
  executionId: number;
  stepId?: number;
  mode: 'view' | 'input';
  action?: 'Approve' | 'Reject' | 'Rework';
}

@Component({
  selector: 'app-workflow-observation-dialog-component',
  imports: [
    FormsModule,
    CommonModule,
    NgxEditorModule,
    ReactiveFormsModule,
    DateTimeLinesPipe,
  ],
  templateUrl: './workflow-observation-dialog-component.html',
  styleUrl: './workflow-observation-dialog-component.css',
})
export class WorkflowObservationDialogComponent implements OnInit {
  // Wording and colour for a decision, both from the one shared source so this modal can never
  // drift from the grids again.
  statusLabel(decision: unknown): string {
    return normalizeStatusLabel(decision) || 'Pending';
  }

  statusClass(decision: unknown): string {
    return statusBadgeClass(this.statusLabel(decision));
  }

  observations: any[] = [];

  // The standard grid Search box and click-to-sort headings (same as the other popup tables).
  searchText = '';
  sort: TableSort = noSort();

  sortBy(key: string): void {
    this.sort = nextSort(this.sort, key);
  }

  icon(key: string): string {
    return sortIcon(this.sort, key);
  }

  get shownObservations(): any[] {
    const plain = (html: any) => String(html ?? '').replace(/<[^>]*>/g, ' ');
    const found = searchRows(this.observations, this.searchText, (o) =>
      [o.EmployeeName, o.roleName, o.Designation, plain(o.Observation), this.statusLabel(o.Decision), o.ActionAt].join(' '),
    );
    return sortRows(found, this.sort, (o, key) => {
      switch (key) {
        case 'name':
          return o.EmployeeName;
        case 'role':
          return o.roleName;
        case 'designation':
          return o.Designation;
        case 'observation':
          return plain(o.Observation);
        case 'action':
          return this.statusLabel(o.Decision);
        case 'on':
          return o.ActionAt;
      }
      return '';
    });
  }
  loading = false;
  templateHtml: string = '';
  isViewMode = false;
  isInputMode = false;
  IsReadyOnly = false;

  displayedColumns: string[] = ['employeeName', 'role', 'observation', 'action', 'date'];

  editordoc = 'jsonDoc';
  jsonDoc: string = '';
  editor: Editor = new Editor();
  toolbar: Toolbar = [
    ['bold', 'italic'],
    ['underline', 'strike'],
    ['code', 'blockquote'],
    ['ordered_list', 'bullet_list'],
    [{ heading: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] }],
    ['text_color', 'background_color'],
    ['align_left', 'align_center', 'align_right', 'align_justify'],
  ];

  form: FormGroup;

  constructor(
    private fb: FormBuilder,
    private _doumentRequestService: DocumentRequestService,
    private _employeeDraftObservationService: EmployeeDraftObservationService,
    private _notificationToastService: NotificationToastService,
    private modalRef: NzModalRef,
    @Inject(NZ_MODAL_DATA) public modalData: any,
  ) {
    this.form = this.fb.group({
      observation: [''],
    });
  }

  ngOnInit(): void {
    this.isViewMode = this.modalData.mode === 'view';
    this.isInputMode = this.modalData.mode === 'input';

    if (this.isViewMode) {
      this.loadObservations();
    }

    if (this.isInputMode) {
      const actionStr = (this.modalData.action || '').toUpperCase();
      const isApprove = actionStr === 'APPROVED' || actionStr === 'APPROVE';
      if (!isApprove) {
        this.form.get('observation')?.setValidators([Validators.required]);
      }
      this.loadDraftObservation();
    }
  }

  loadDraftObservation() {
    // Scoped by (employee, entityType, entityId) -- without the entity id, a draft saved while
    // reviewing one document/request would incorrectly resurface for a different one, which is
    // what happened when this only sent the employee code.
    const entityId = this.modalData.id || this.modalData.Id;
    const entityType = this.modalData.entityType;
    if (!entityId || !entityType) return;

    this._employeeDraftObservationService.getDraftObservation(entityType, entityId).subscribe((res) => {
      if (res && res.Data && res.Data.ObservationText) {
        this.form.patchValue({
          observation: res.Data.ObservationText,
        });
      }
    });
  }

  loadObservations() {
    this.loading = true;
    const entityId = this.modalData.id || this.modalData.Id;
    const entityType = this.modalData.entityType;
    const decision = this.modalData.decision;
    this._doumentRequestService.GetWorkflowObservationDetails(entityId, entityType, decision).subscribe({
      next: (response) => {
        if (response && response.Data) {
          this.observations = response.Data.map((item: any) => ({
            Id: item.id || item.Id,
            EntityId: item.EntityId,
            EntityType: item.EntityType,
            StepOrder: item.StepOrder,
            StepType: item.StepType,
            AssignedUserId: item.AssignedUserId,
            EmployeeName: item.EmployeeName,
            EmployeeCode: item.EmployeeCode,
            Division: item.Division,
            Department: item.Department,
            roleName: item.RoleName,
            Designation: item.Designation,
            // Stored as 'Reworked'; shown to users everywhere as 'Reverted'. Translated once here
            // so the template can test a single value for both its label and its status colour --
            // it used to compare against 'Reverted', which the backend never sends, so a reverted
            // step rendered as the raw word "Reworked" with no badge colour at all.
            Decision: item.Decision === 'Reworked' ? 'Reverted' : item.Decision,
            Observation: item.Observation,
            // StatusUpdatedOn is the same column under its other alias -- kept as a fallback so
            // this keeps working whichever name the endpoint returns.
            ActionAt: new CustomDateFormatPipe().transform(
              item.ActionAt || item.actionAt || item.StatusUpdatedOn || '',
            ),
            IsActive: item.isActive || item.IsActive,
          }));
        } else {
          this.observations = [];
        }
        if (this.modalData.includeMyDraft) this.addMyDraft(entityType, entityId);
      },
      error: (err) => {
        // this._notificationToastService.createNotification(
        //   'error',
        //   'Error',
        //   err?.Message || 'Failed to fetch document details.',
        // );
      },
    });
  }

  // "Save Observation" keeps the text as the user's own draft, which is not part of the workflow history above. It is
  // listed as one more row so it can be read before any action is taken. A draft whose text has since been submitted
  // (the saved copy stays behind) is not listed twice.
  private addMyDraft(entityType: string, entityId: number): void {
    const plain = (html: any) => String(html ?? '').replace(/<[^>]*>|&nbsp;|\s+/g, '');
    this._employeeDraftObservationService.getDraftObservation(entityType, entityId).subscribe((res) => {
      const text: string = res?.Data?.ObservationText ?? '';
      if (!plain(text) || this.observations.some((o) => plain(o.Observation) === plain(text))) return;
      this.observations = [...this.observations, { EmployeeName: 'You', Observation: text, isDraft: true, ActionAt: '' }];
    });
  }

  submit() {
    if (this.form.invalid) return;

    this.modalRef.close({
      observation: this.form.value.observation,
    });
  }

  saveDraft() {
    const obsText = this.form.value.observation || '';
    if (!obsText) return;

    const entityId = this.modalData.id || this.modalData.Id;
    const entityType = this.modalData.entityType;
    if (!entityId || !entityType) {
      this._notificationToastService.createNotification(
        'error',
        'Draft Observation',
        'Unable to save draft: missing document/request reference.',
      );
      return;
    }

    const payload = {
      ObservationText: obsText,
      EntityType: entityType,
      EntityId: entityId,
    };

    this.loading = true;
    this._employeeDraftObservationService.create(payload).subscribe({
      next: (res: any) => {
        this.loading = false;
        if (res && (res.Success || res.success)) {
          this._notificationToastService.createNotification(
            'success',
            'Draft Observation',
            res.Message || res.message || 'Observation saved successfully as draft.',
          );
          this.modalRef.close();
        } else {
          this._notificationToastService.createNotification(
            'error',
            'Draft Observation',
            res.Message || res.message || 'Failed to save observation.',
          );
        }
      },
      error: (err: any) => {
        this.loading = false;
        this._notificationToastService.createNotification(
          'error',
          'Draft Observation',
          err.Message || err.message || 'Failed to save observation.',
        );
      },
    });
  }

  close() {
    this.modalRef.close();
  }
}
