import { ChangeDetectionStrategy, Component, OnInit, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { Dialog } from 'primeng/dialog';
import { InputText } from 'primeng/inputtext';
import { Select } from 'primeng/select';
import { Textarea } from 'primeng/textarea';
import { PtIcon } from '../../ui/icon';
import { PtReportPicker, SourceItem } from '../../ui/report-picker';
import { Api } from '../../core/api.service';
import { SOURCES, TARGETS, TOOLS, ToolId, isRouteBlocked } from '../../core/tools';
import { ConnectionsStore } from '../../core/connections.store';
import { Notify } from '../../core/notify.service';
import { oneShotQueryParams } from '../../core/one-shot-param';
import { ProjectGroup, ProjectsStore, RunMode } from '../../core/projects.store';
import { SettingsStore } from '../../core/settings.store';

type Filter = 'all' | ProjectGroup;
type Sort = 'activity' | 'name' | 'progress';

@Component({
  selector: 'app-projects',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, RouterLink, Dialog, InputText, Select, Textarea, PtIcon, PtReportPicker],
  templateUrl: './projects.html',
  styles: `
    .intro { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 16px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(340px, 100%), 1fr)); gap: 16px; }
    .proj { padding: 18px 20px; gap: 12px; text-decoration: none; color: inherit; transition: box-shadow var(--dur-fast) var(--ease-standard), border-color var(--dur-fast) var(--ease-standard); }
    .proj:hover { box-shadow: var(--shadow-hover); border-color: var(--grey-200); color: inherit; }
    .proj__top { display: flex; align-items: flex-start; gap: 10px; }
    .proj__name { font-size: 16px; line-height: 20px; font-weight: 700; }
    .proj__desc { font-size: 13px; color: var(--grey-700); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .proj__stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; border-top: 1px solid var(--grey-100); padding-top: 12px; }
    .proj__stats span:first-child { font-weight: 700; }
    .sort { display: inline-flex; align-items: center; gap: 8px; margin-left: auto; font-size: 13px; }
    .reports { border: 1px solid var(--grey-100); border-radius: 10px; padding: 12px 14px; margin: 4px 0 0; display: flex; flex-direction: column; gap: 10px; }
    .start-now { display: inline-flex; gap: 8px; align-items: center; font-size: 13px; }
    .sort select { height: 36px; border-radius: 8px; border: 1px solid var(--grey-200); padding: 0 8px; font: inherit; font-size: 13px; background: #fff; }
  `,
})
export class Projects implements OnInit {
  protected readonly store = inject(ProjectsStore);
  private readonly connections = inject(ConnectionsStore);
  private readonly router = inject(Router);
  private readonly clearParams = oneShotQueryParams();
  private readonly notify = inject(Notify);
  private readonly settings = inject(SettingsStore);

  /** ?new=1 opens the New project dialog (used by the Overview's New project button). */
  readonly new = input<string>();

  protected readonly filter = signal<Filter>('all');
  protected readonly query = signal('');
  protected readonly sort = signal<Sort>('activity');

  protected readonly filters = computed(() =>
    (['all', 'needs', 'running', 'published', 'other'] as Filter[]).map((id) => ({
      id,
      label: { all: 'All', needs: 'Needs you', running: 'Running', published: 'Published', other: 'Not started' }[id],
      n: id === 'all' ? this.store.summaries().length : this.store.summaries().filter((p) => p.group === id).length,
    })),
  );

  protected readonly list = computed(() => {
    const q = this.query().trim().toLowerCase();
    const l = this.store.summaries()
      .filter((p) => this.filter() === 'all' || p.group === this.filter())
      .filter((p) => !q || `${p.name} ${p.id} ${p.routes} ${p.description} ${p.reports.map((r) => r.name).join(' ')}`.toLowerCase().includes(q));
    if (this.sort() === 'name') return [...l].sort((a, b) => a.name.localeCompare(b.name));
    if (this.sort() === 'progress') {
      const pct = (p: typeof l[number]) => (p.ok + p.not + p.todo ? p.ok / (p.ok + p.not + p.todo) : -1);
      return [...l].sort((a, b) => pct(b) - pct(a));
    }
    return l;
  });

  /* -------------------------------------------------- New project */

  protected readonly open = signal(false);
  protected readonly errors = signal<Record<string, string>>({});
  protected readonly runModes: RunMode[] = ['Review each stage', 'Automatic'];
  protected readonly targets = computed(() => this.connections.items().filter((c) => c.kind === 'bi').map((c) => c.name));
  protected draft = { name: '', description: '', runMode: 'Review each stage' as RunMode, target: '' };

  ngOnInit(): void {
    if (this.new()) {
      this.openNew();
      this.clearParams();
    }
  }

  /* Reports picked from a source connection: each becomes a migration in the new project. */
  private readonly api = inject(Api);
  protected readonly sourceOptions = SOURCES.map((s) => ({ label: TOOLS[s.id].name, value: s.id }));
  protected readonly srcTool = signal<ToolId>('ql');
  protected readonly tgtTool = signal<ToolId>('pb');
  protected readonly targetOptions = computed(() =>
    TARGETS.filter((t) => !isRouteBlocked(this.srcTool(), t.id)).map((t) => ({ label: TOOLS[t.id].name, value: t.id })));
  protected readonly connOptions = computed(() => this.connections.forTool(this.srcTool()).map((c) => ({ label: c.name, value: c.id })));
  protected readonly connId = signal<string | null>(null);
  protected readonly connName = computed(() => this.connOptions().find((c) => c.value === this.connId())?.label ?? '');
  protected readonly picked = signal<SourceItem[]>([]);
  protected readonly creating = signal(false);
  protected startNow = false;

  protected toolName(id: ToolId): string { return TOOLS[id].name; }

  /** Connections can arrive after the dialog opens: keep a valid one picked. */
  private readonly keepConnection = effect(() => {
    const opts = this.connOptions();
    const cur = untracked(() => this.connId());
    if (!opts.some((o) => o.value === cur)) untracked(() => this.connId.set(opts[0]?.value ?? null));
  });

  protected setSource(id: ToolId): void {
    this.srcTool.set(id);
    if (isRouteBlocked(id, this.tgtTool())) this.tgtTool.set(this.targetOptions()[0]?.value ?? 'pb');
    this.connId.set(this.connOptions()[0]?.value ?? null);
    this.picked.set([]);
  }

  openNew(): void {
    this.draft = { name: '', description: '', runMode: this.settings.settings().runMode, target: this.targets()[0] ?? '' };
    this.setSource(this.srcTool());
    this.startNow = false;
    this.errors.set({});
    this.open.set(true);
  }

  async create(): Promise<void> {
    const name = this.draft.name.trim();
    const er: Record<string, string> = {};
    if (!name) er['name'] = 'Give the project a name.';
    else if (this.store.projects().some((p) => p.name.toLowerCase() === name.toLowerCase())) er['name'] = 'A project with this name already exists.';
    this.errors.set(er);
    if (er['name']) {
      queueMicrotask(() => document.getElementById('np-name')?.focus());
      return;
    }
    this.creating.set(true);
    try {
      const id = await this.store.add(name, this.draft.description.trim(), this.draft.runMode, this.draft.target);
      const picks = this.picked();
      let made = 0;
      try {
        for (const it of picks) {
          await this.api.post('/jobs', {
            name: it.name, projectId: id, sourceTool: this.srcTool(), targetTool: this.tgtTool(), sourceConnectionId: this.connId(),
            sourceObject: { id: it.id, name: it.name, kind: it.kind, folder: it.folder }, runMode: this.draft.runMode,
            gates: this.settings.settings().gates, start: this.startNow,
          });
          made++;
        }
      } catch (e) {
        this.notify.error(`The project was created, but only ${made} of ${picks.length} reports were added`, e);
      }
      await this.store.reload();
      this.open.set(false);
      this.notify.success(`Created “${name}”`, picks.length
        ? `${made} migration${made === 1 ? '' : 's'} ${this.startNow ? 'started' : 'added, ready to start'}.`
        : 'Add reports to it from New migration.');
      this.router.navigate(['/projects', id]);
    } catch (e) {
      this.notify.error('Couldn’t create the project', e);
    } finally {
      this.creating.set(false);
    }
  }
}
