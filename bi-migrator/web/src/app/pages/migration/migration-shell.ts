import { ChangeDetectionStrategy, Component, computed, effect, inject, input, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Title } from '@angular/platform-browser';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { ConfirmationService } from 'primeng/api';
import { ConfirmDialog } from 'primeng/confirmdialog';
import { filter, map } from 'rxjs';
import { PtIcon } from '../../ui/icon';
import { PtRoutePair } from '../../ui/tool-tile';
import { relativeWhen } from '../../core/api.service';
import { MigrationStore } from '../../core/migration.store';
import { Notify, downloadBlob, downloadText } from '../../core/notify.service';
import { ProjectsStore } from '../../core/projects.store';
import { SAMPLE_MIGRATION } from '../../core/sample-data';
import { Api } from '../../core/api.service';
import { LibTest, TestLibraryStore } from '../../core/test-library.store';
import { routeLabel } from '../../core/tools';

type TabId = 'connect' | 'analysis' | 'scope' | 'pipeline' | 'report' | 'changes' | 'tests' | 'activity';

const TAB_LABELS: Record<TabId, string> = {
  connect: 'Connect', analysis: 'Analysis', scope: 'Scope', pipeline: 'Pipeline',
  report: 'Report', changes: 'Changes required', tests: 'Tests', activity: 'Activity',
};

/** What each tab will show for a live migration, and what it is waiting for. */
const NOT_YET: Partial<Record<TabId, { what: string; needs: string }>> = {};

/** Header, tab strip and outlet shared by every tab of one migration. */
@Component({
  selector: 'app-migration-shell',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, PtIcon, PtRoutePair, ConfirmDialog],
  providers: [ConfirmationService],
  templateUrl: './migration-shell.html',
  styleUrl: './migration-shell.css',
})
export class MigrationShell {
  private readonly router = inject(Router);
  protected readonly store = inject(MigrationStore);
  private readonly projects = inject(ProjectsStore);
  private readonly notify = inject(Notify);
  private readonly title = inject(Title);

  protected readonly sampleId = SAMPLE_MIGRATION.id;

  /** Route parameter :id. */
  readonly id = input.required<string>();

  /** Header details: the backend's job when live, else the sample. */
  protected readonly m = computed(() => {
    const j = this.store.job();
    if (!j) {
      const s = SAMPLE_MIGRATION;
      return { id: s.id, name: s.name, from: s.from, to: s.to, project: s.project, projectLink: ['/'], runMode: 'Review each stage', when: '1m ago' };
    }
    const p = j.projectId ? this.projects.projects().find((x) => x.id === j.projectId) : undefined;
    return {
      id: j.id, name: j.name, from: j.from, to: j.to, project: p?.name ?? 'Migrations', projectLink: p ? ['/projects', p.id] : ['/'],
      runMode: j.runMode, when: relativeWhen(j.updatedAt),
    };
  });
  protected readonly route = computed(() => routeLabel(this.m().from, this.m().to));

  private readonly url = toSignal(
    this.router.events.pipe(filter((e) => e instanceof NavigationEnd), map((e) => (e as NavigationEnd).urlAfterRedirects)),
    { initialValue: this.router.url },
  );

  protected readonly tab = computed<TabId>(() => (this.url().split(/[?#]/)[0].split('/').pop() as TabId) || 'pipeline');
  protected readonly tabLabel = computed(() => TAB_LABELS[this.tab()] ?? 'Pipeline');
  /** For a live migration other than the sample, tabs whose content needs tools not built yet. */
  protected readonly notYet = computed(() => (this.store.isSample() ? undefined : NOT_YET[this.tab()]));

  protected readonly tabs = computed(() => {
    const sample = this.store.isSample();
    const read = sample || this.store.analysisState() === 'ready';
    const items = this.store.analysis()?.inventory?.reduce((n, i) => n + i.n, 0);
    return [
      { id: 'connect', label: 'Connect', done: sample },
      { id: 'analysis', label: 'Analysis', done: read, count: sample ? SAMPLE_MIGRATION.analysisCount : read ? items : undefined },
      { id: 'scope', label: 'Scope', done: read, count: read ? this.store.inScopeCount() : undefined },
      { id: 'pipeline', label: 'Pipeline' },
      { id: 'report', label: 'Report' },
      { id: 'changes', label: 'Changes required', warn: sample ? this.store.openChanges() || undefined : undefined },
      { id: 'tests', label: 'Tests', bad: sample ? '1 failed' : undefined },
      { id: 'activity', label: 'Activity' },
    ] as { id: TabId; label: string; done?: boolean; count?: number; warn?: number; bad?: string }[];
  });

  constructor() {
    // Only the route id should re-open; open() reads store signals that must not be tracked here.
    effect(() => {
      const id = this.id();
      untracked(() => void this.store.open(id));
    });
    // Route titles name the sample; use this migration's name instead.
    effect(() => {
      const state = this.store.loadState();
      const t = state === 'missing' ? 'Migration not found · BI Migrator'
        : state === 'ready' ? `${this.tabLabel()} · ${this.m().name}` : `${this.id()} · BI Migrator`;
      queueMicrotask(() => this.title.setTitle(t));
    });
  }

  private readonly confirm = inject(ConfirmationService);
  protected readonly canDelete = computed(() => {
    const j = this.store.job();
    return !!j && !this.store.isSample() && !['running', 'queued'].includes(j.state);
  });

  protected restartMigration(): void {
    const j = this.store.job();
    if (!j) return;
    this.confirm.confirm({
      header: `Restart “${j.name}”?`,
      message: 'This clears what the stages wrote (the extract, the BI summary, the build and sign-offs), reads the report again and runs every stage from the BI summary. Your answers to the summary’s questions are kept, and the stage history stays for the record.',
      acceptLabel: 'Restart', rejectLabel: 'Cancel', acceptButtonStyleClass: 'btn btn--primary', rejectButtonStyleClass: 'btn',
      accept: async () => {
        await this.store.restartMigration();
        this.notify.success('Restarted', `${j.name} is being read again; the BI summary follows.`);
      },
    });
  }

  protected deleteMigration(): void {
    const j = this.store.job();
    if (!j) return;
    this.confirm.confirm({
      header: `Delete “${j.name}”?`,
      message: 'This removes the migration, its stage history and its run folder (the uploaded export, the summary and anything built). It can’t be undone.',
      acceptLabel: 'Delete', rejectLabel: 'Keep it', acceptButtonStyleClass: 'btn btn--danger', rejectButtonStyleClass: 'btn',
      accept: async () => {
        try {
          await this.store.deleteMigration();
          this.notify.success('Migration deleted', j.name);
          void this.router.navigate(['/']);
        } catch (e) {
          this.notify.error('Couldn’t delete the migration', e);
        }
      },
    });
  }

  private readonly library = inject(TestLibraryStore);
  private readonly api = inject(Api);

  /** Every enabled test that applies to this migration (its own and the library's), run by the test agent. */
  private async runAllTests(): Promise<void> {
    const id = this.store.jobId();
    try {
      const own = await this.api.get<LibTest[]>('/tests', { job: id });
      const all = [...own, ...this.library.items().filter((t) => t.appliesTo === 'all' || t.appliesTo.includes(id))].filter((t) => t.enabled);
      if (!all.length) {
        this.notify.info('No tests to run', 'Add a custom test below, or a library test that applies to this migration.');
        return;
      }
      for (const t of all) await this.library.run(t.id, id);
      this.notify.success(`Running ${all.length} test(s)`, 'Results appear on this tab as each one finishes.');
    } catch (e) {
      this.notify.error('Couldn’t run the tests', e);
    }
  }

  protected action(): void {
    switch (this.tab()) {
      case 'report':
      case 'changes':
        if (this.store.isSample()) this.downloadNotes();
        else void this.downloadOutput();
        break;
      case 'tests':
        if (this.store.live() && !this.store.isSample()) void this.runAllTests();
        else this.notify.info('Run all tests', 'The Sales Analysis sample is fixed data.');
        break;
      default:
        if (this.store.live() && !this.store.isSample()) void this.downloadOutput();
        else this.notify.notConnected('Download files');
    }
  }

  protected readonly actionLabel = computed(() => {
    const live = this.store.live() && !this.store.isSample();
    switch (this.tab()) {
      case 'report':
      case 'changes': return live ? 'Download the build' : 'Download migration notes';
      case 'tests': return 'Run all tests';
      default: return live ? 'Download the build' : 'Download files';
    }
  });

  /** What the writer built (03-write-<target>/: build, plan, parity, write report), the summary and sign-offs, as a .zip. */
  private async downloadOutput(): Promise<void> {
    const res = await fetch(`/api/jobs/${encodeURIComponent(this.m().id)}/output`);
    if (!res.ok) {
      const detail = await res.json().then((b) => b.detail, () => '');
      this.notify.info('Nothing to download yet', detail || 'The writer builds at the Visuals and pages stage.');
      return;
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `${this.m().name}.zip`;
    downloadBlob(name, await res.blob());
  }

  /** Migration notes as Markdown, built from the live Changes required checklist. */
  private downloadNotes(): void {
    const m = this.m();
    const lines = [`# ${m.name} — migration notes`, '', `${this.route()} · ${m.id}`, '', '## Changes required', ''];
    for (const g of this.store.changeGroups()) {
      lines.push(`### ${g.group} (${g.label})`, '');
      for (const c of g.items) {
        lines.push(`- [${c.done ? 'x' : ' '}] **${c.title}** _(${c.tag})_ — ${c.detail}`);
        if (c.code) lines.push(`  \`${c.code}\``);
      }
      lines.push('');
    }
    downloadText(`${m.name.toLowerCase().replace(/\s+/g, '-')}-migration-notes.md`, lines.join('\n'), 'text/markdown');
  }
}
