import { ChangeDetectionStrategy, Component, OnInit, computed, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { InputText } from 'primeng/inputtext';
import { Select } from 'primeng/select';
import { PtIcon } from '../../ui/icon';
import { PtToolTile } from '../../ui/tool-tile';
import { PtReportPicker, SourceItem } from '../../ui/report-picker';
import { ActivityStore } from '../../core/activity.store';
import { Api } from '../../core/api.service';
import { ConnectionsStore } from '../../core/connections.store';
import { Notify } from '../../core/notify.service';
import { ProjectsStore } from '../../core/projects.store';
import { SettingsStore } from '../../core/settings.store';
import { SAMPLE_MIGRATION } from '../../core/sample-data';
import { SOURCE_UPLOADS, SourceUploadSpec, acceptsFile } from '../../core/source-uploads';
import { MATURITY_LABEL, SOURCES, TARGETS, TOOLS, ToolId, isRouteBlocked, pairMaturity, pairSkill } from '../../core/tools';

type RunMode = 'review' | 'auto';

@Component({
  selector: 'app-new-migration',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, FormsModule, InputText, Select, PtIcon, PtToolTile, PtReportPicker],
  templateUrl: './new-migration.html',
  styleUrl: './new-migration.css',
})
export class NewMigration implements OnInit {
  private readonly router = inject(Router);
  private readonly notify = inject(Notify);
  private readonly projectsStore = inject(ProjectsStore);
  private readonly connectionsStore = inject(ConnectionsStore);
  private readonly activity = inject(ActivityStore);
  protected readonly api = inject(Api);

  /** ?project=<id> preselects the project (from a project's Add a report button). */
  readonly projectId = input<string | undefined>(undefined, { alias: 'project' });

  protected readonly tools = TOOLS;
  protected readonly sources = SOURCES;

  protected readonly from = signal<ToolId>('ql');
  private readonly picked = signal<ToolId>('pb');
  private readonly settings = inject(SettingsStore).settings();
  protected readonly mode = signal<RunMode>(this.settings.runMode === 'Automatic' ? 'auto' : 'review');
  protected readonly connectBy = signal<'signin' | 'upload'>('signin');

  protected name = '';
  protected project = 'No project';
  protected readonly projects = computed(() => [...this.projectsStore.projects().map((p) => p.name), 'No project']);
  protected readonly connection = signal('');
  protected readonly fileName = signal('');

  protected readonly maturityLabel = MATURITY_LABEL;
  protected readonly publishTo = signal<'workspace' | 'fabric'>('workspace');

  protected readonly targets = computed(() =>
    TARGETS.map((t) => ({ ...t, blocked: isRouteBlocked(this.from(), t.id), maturity: pairMaturity(this.from(), t.id) })),
  );
  protected readonly targetCount = computed(() => this.targets().filter((t) => !t.blocked).length);

  /** If the picked target is blocked for this source, fall back to the first allowed one. */
  protected readonly to = computed<ToolId>(() => {
    const t = this.picked();
    return isRouteBlocked(this.from(), t) ? TARGETS.find((x) => !isRouteBlocked(this.from(), x.id))!.id : t;
  });

  protected readonly source = computed(() => SOURCES.find((s) => s.id === this.from())!);
  protected readonly target = computed(() => TARGETS.find((t) => t.id === this.to())!);
  protected readonly maturity = computed(() => pairMaturity(this.from(), this.to()));
  protected readonly skill = computed(() => pairSkill(this.from(), this.to()));
  /** Saved connections for the chosen source tool (from Connections), plus a way to add one. */
  protected readonly sourceConnections = computed(() => this.connectionsStore.forTool(this.from()).map((c) => c.name));
  protected readonly connOptions = computed(() => [...this.sourceConnections(), 'Add a connection…']);
  /** The chosen connection's id (for listing its reports). */
  protected readonly connId = computed(() => this.connectionsStore.forTool(this.from()).find((c) => c.name === this.connection())?.id ?? null);
  /** Reports ticked in the connection's list; each becomes its own migration. */
  protected readonly reports = signal<SourceItem[]>([]);
  protected readonly many = computed(() => this.connectBy() === 'signin' && this.reports().length > 1);

  constructor() {
    // Reset the connection to the source's default whenever the source changes.
    effect(() => {
      this.connection.set(this.sourceConnections()[0] ?? '');
      this.fileName.set('');
    });
  }

  ngOnInit(): void {
    const p = this.projectsStore.projects().find((x) => x.id === this.projectId());
    if (p) {
      this.project = p.name;
      this.name = '';
      this.mode.set(p.runMode === 'Automatic' ? 'auto' : 'review');
    }
  }

  pickTarget(id: ToolId, blocked: boolean): void {
    if (!blocked) this.picked.set(id);
  }

  onConnection(value: string): void {
    if (value === 'Add a connection…') {
      this.router.navigate(['/connections'], { queryParams: { add: this.from() } });
      return;
    }
    this.connection.set(value);
  }

  /** The chosen export (.zip), read by bim-read once the migration is created. */
  private file: File | null = null;

  onFile(e: Event): void {
    const files = (e.target as HTMLInputElement).files;
    this.file = files?.[0] ?? null;
    this.fileName.set(files?.length ? Array.from(files).map((f) => f.name).join(', ') : '');
  }

  protected readonly nameError = signal('');
  protected readonly starting = signal(false);

  /**
   * With the backend: create the migration and start Pre-check. Without it, open the sample.
   * Run mode and gates come from Settings (or "Automatic" when picked here).
   */
  async start(): Promise<void> {
    if (!this.api.online()) {
      const isSample = this.from() === SAMPLE_MIGRATION.from && this.to() === SAMPLE_MIGRATION.to;
      if (!isSample) this.notify.notConnected('Start migration');
      this.router.navigate(['/migrations', SAMPLE_MIGRATION.id, 'pipeline']);
      return;
    }
    const project = this.projectsStore.projects().find((p) => p.name === this.project);
    const conn = this.connectBy() === 'signin' ? this.connectionsStore.forTool(this.from()).find((c) => c.name === this.connection()) : undefined;
    const picks = this.connectBy() === 'signin' ? this.reports() : [];
    if (picks.length) {
      await this.startMany(picks, project?.id ?? null, conn?.id ?? null);
      return;
    }
    const name = this.name.trim();
    this.nameError.set(name ? '' : 'Give the migration a name, usually the report’s, or tick reports in the list.');
    if (!name) {
      queueMicrotask(() => document.getElementById('nm-name')?.focus());
      return;
    }
    // Every source takes its own files (as in ATA). A Qlik app is read by bim-read before Pre-check
    // starts; the others are checked and unpacked here, and the agent reads them in Pre-check.
    const upload = this.connectBy() === 'upload' && this.file && this.canUpload() ? this.file : null;
    if (upload && !acceptsFile(this.from(), upload.name)) {
      this.notify.info(`Choose a ${this.uploadSpec()?.accept.split(',').join(' or ')} file`, `${this.uploadSpec()?.hint}.`);
      return;
    }
    this.starting.set(true);
    let jobId = '';
    try {
      const job = await this.api.post<{ id: string }>('/jobs', {
        name, projectId: project?.id ?? null, sourceTool: this.from(), targetTool: this.to(),
        publishTo: this.to() === 'pb' ? this.publishTo() : null, sourceConnectionId: conn?.id ?? null,
        runMode: this.mode() === 'auto' ? 'Automatic' : 'Review each stage', gates: this.settings.gates, start: !upload,
      });
      jobId = job.id;
      if (upload) {
        await this.api.upload(`/jobs/${encodeURIComponent(job.id)}/source`, upload, upload.name);
        await this.api.post(`/jobs/${encodeURIComponent(job.id)}/start`);
      }
      void this.projectsStore.reload();
      void this.activity.reload();
      this.router.navigate(['/migrations', job.id, upload && this.canRead() ? 'analysis' : 'pipeline']);
    } catch (e) {
      this.notify.error(jobId ? 'The migration was created, but the file couldn’t be used' : 'Couldn’t start the migration', e);
      if (jobId) this.router.navigate(['/migrations', jobId, 'analysis']);
    } finally {
      this.starting.set(false);
    }
  }

  /** One migration per ticked report, each started (they queue up and run a few at a time). */
  private async startMany(picks: SourceItem[], projectId: string | null, connId: string | null): Promise<void> {
    this.starting.set(true);
    const made: string[] = [];
    try {
      for (const it of picks) {
        const name = picks.length === 1 && this.name.trim() ? this.name.trim() : it.name;
        const job = await this.api.post<{ id: string }>('/jobs', {
          name, projectId, sourceTool: this.from(), targetTool: this.to(),
          publishTo: this.to() === 'pb' ? this.publishTo() : null, sourceConnectionId: connId,
          sourceObject: { id: it.id, name: it.name, kind: it.kind, folder: it.folder },
          runMode: this.mode() === 'auto' ? 'Automatic' : 'Review each stage', gates: this.settings.gates, start: true,
        });
        made.push(job.id);
      }
      void this.projectsStore.reload();
      void this.activity.reload();
      if (made.length > 1) this.notify.success(`Started ${made.length} migrations`, 'They run a few at a time; each stops at its gates for you.');
      // A picked Qlik app is read straight away: show it being read on Analysis.
      if (made.length === 1 || !projectId) this.router.navigate(['/migrations', made[0], this.from() === 'ql' ? 'analysis' : 'pipeline']);
      else this.router.navigate(['/projects', projectId]);
    } catch (e) {
      this.notify.error(made.length ? `Started ${made.length} of ${picks.length}; the next one failed` : 'Couldn’t start the migration', e);
      if (made.length) this.router.navigate(['/migrations', made[0], 'pipeline']);
    } finally {
      this.starting.set(false);
    }
  }

  /** Sources bim-read can read from an uploaded export (Analysis and Scope fill in before Pre-check). */
  protected canRead(): boolean {
    return this.from() === 'ql';
  }

  /** What this source takes as an upload (ATA's list), or undefined when it can't be uploaded. */
  protected uploadSpec(): SourceUploadSpec | undefined {
    return SOURCE_UPLOADS[this.from()];
  }

  protected canUpload(): boolean {
    return !!this.uploadSpec();
  }
}
