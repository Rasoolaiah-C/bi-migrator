import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { ConfirmationService } from 'primeng/api';
import { ConfirmDialog } from 'primeng/confirmdialog';
import { Dialog } from 'primeng/dialog';
import { InputText } from 'primeng/inputtext';
import { Select } from 'primeng/select';
import { Textarea } from 'primeng/textarea';
import { PtIcon } from '../../ui/icon';
import { PtRoutePair } from '../../ui/tool-tile';
import { ConnectionsStore } from '../../core/connections.store';
import { Notify } from '../../core/notify.service';
import { Api } from '../../core/api.service';
import { ProjectsStore, ReportRow, RunMode } from '../../core/projects.store';
import { SAMPLE_MIGRATION } from '../../core/sample-data';
import { TestLibraryStore } from '../../core/test-library.store';
import { routeLabel } from '../../core/tools';

@Component({
  selector: 'app-project-detail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, RouterLink, Dialog, InputText, Select, Textarea, PtIcon, PtRoutePair, ConfirmDialog],
  providers: [ConfirmationService],
  templateUrl: './project-detail.html',
  styles: `
    .head { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 14px; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 16px; }
    .kpi { padding: 16px 20px; gap: 6px; }
    .kpi__v { font-size: 26px; line-height: 30px; font-weight: 700; }
    .reports td { vertical-align: middle; }
    .side { flex: 1 1 300px; min-width: 0; display: flex; flex-direction: column; gap: 20px; }
    .lib { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
    .lib li { display: flex; flex-direction: column; gap: 2px; font-size: 13px; }
  `,
})
export class ProjectDetail {
  private readonly store = inject(ProjectsStore);
  private readonly connections = inject(ConnectionsStore);
  private readonly library = inject(TestLibraryStore);
  private readonly notify = inject(Notify);
  protected readonly api = inject(Api);
  private readonly confirm = inject(ConfirmationService);
  private readonly router = inject(Router);

  /** Delete the project: its migrations go too, or stay without a project. */
  protected deleteProject(): void {
    const p = this.p();
    if (!p) return;
    const n = p.reports.length;
    const ask = (migrations: 'delete' | 'keep') => this.store.remove(p.id, migrations).then(
      () => { this.notify.success(`Deleted “${p.name}”`, n ? (migrations === 'delete' ? `${n} migration(s) deleted with it.` : `${n} migration(s) kept, without a project.`) : undefined); void this.router.navigate(['/projects']); },
      (e) => this.notify.error('Couldn’t delete the project', e));
    this.confirm.confirm({
      header: `Delete “${p.name}”?`,
      message: n ? `It has ${n} migration(s). Delete them too (with their run folders), or keep them without a project? This can’t be undone.`
        : 'This can’t be undone.',
      acceptLabel: n ? 'Delete project and migrations' : 'Delete project', rejectLabel: n ? 'Keep the migrations' : 'Cancel',
      acceptButtonStyleClass: 'btn btn--md btn--danger', rejectButtonStyleClass: 'btn btn--md',
      accept: () => ask('delete'),
      reject: (type: number) => { if (n && type === 1) void ask('keep'); },
    });
  }

  /** Delete one migration (report) and its run folder. */
  protected deleteReport(r: ReportRow): void {
    this.confirm.confirm({
      header: `Delete “${r.name}”?`,
      message: 'This removes the migration, its stage history and its run folder. It can’t be undone.',
      acceptLabel: 'Delete', rejectLabel: 'Keep it',
      acceptButtonStyleClass: 'btn btn--md btn--danger', rejectButtonStyleClass: 'btn btn--md',
      accept: () => this.store.removeJob(r.job).then(() => this.notify.success('Migration deleted', r.name), (e) => this.notify.error('Couldn’t delete the migration', e)),
    });
  }

  /** Route param. */
  readonly id = input.required<string>();

  protected readonly p = computed(() => this.store.find(this.id()));
  protected readonly sampleJob = SAMPLE_MIGRATION.id;
  protected readonly runModes: RunMode[] = ['Review each stage', 'Automatic'];
  protected readonly targets = computed(() => this.connections.items().filter((c) => c.kind === 'bi').map((c) => c.name));

  protected readonly rows = computed(() =>
    (this.p()?.reports ?? []).map((r) => ({
      ...r,
      route: routeLabel(r.from, r.to),
      total: r.ok + r.not + r.todo,
      meterLabel: r.ok + r.not + r.todo ? `${r.ok} of ${r.ok + r.not + r.todo} migrated${r.not ? `, ${r.not} not` : ''}` : 'Not analysed yet',
    })),
  );

  /** Library tests that run on at least one report in this project. */
  protected readonly libraryTests = computed(() => {
    const jobs = new Set((this.p()?.reports ?? []).map((r) => r.job));
    return this.library.items()
      .filter((t) => t.enabled && (t.appliesTo === 'all' || t.appliesTo.some((j) => jobs.has(j))))
      .map((t) => ({ name: t.name, where: t.appliesTo === 'all' ? 'Every report' : `${t.appliesTo.filter((j) => jobs.has(j)).length} report(s) here` }));
  });

  openReport(r: ReportRow): void {
    this.notify.info(`Start the backend to open ${r.name}`, `Migrations are kept by the BI Migrator backend; without it only the ${SAMPLE_MIGRATION.name} sample opens.`);
  }

  setDefault(patch: { runMode?: RunMode; targetConnection?: string }): void {
    this.store.update(this.id(), patch).then(
      () => this.notify.success('Project defaults saved', 'New migrations in this project start with them.'),
      (e) => this.notify.error('Couldn’t save the defaults', e),
    );
  }

  /* -------------------------------------------------- Edit details */

  protected readonly open = signal(false);
  protected readonly nameError = signal('');
  protected draft = { name: '', description: '' };

  edit(): void {
    const p = this.p();
    if (!p) return;
    this.draft = { name: p.name, description: p.description };
    this.nameError.set('');
    this.open.set(true);
  }

  save(): void {
    const name = this.draft.name.trim();
    if (!name) {
      this.nameError.set('Give the project a name.');
      queueMicrotask(() => document.getElementById('pd-name')?.focus());
      return;
    }
    this.store.update(this.id(), { name, description: this.draft.description.trim() }).then(
      () => {
        this.open.set(false);
        this.notify.success('Project saved');
      },
      (e) => this.notify.error('Couldn’t save the project', e),
    );
  }
}
