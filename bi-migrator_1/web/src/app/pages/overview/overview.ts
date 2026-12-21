import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PtIcon } from '../../ui/icon';
import { PtRoutePair } from '../../ui/tool-tile';
import { relativeWhen } from '../../core/api.service';
import { MigrationStore } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';
import { ProjectsStore } from '../../core/projects.store';
import { NEEDS, ProjectFilter, ROUTES_IN_USE, SAMPLE_MIGRATION } from '../../core/sample-data';
import { ToolId, routeLabel } from '../../core/tools';

const NEED_PILL: Record<string, { pill: string; tone: string }> = {
  waiting: { pill: 'Review', tone: 'warn' }, failed: { pill: 'Failed', tone: 'bad' }, rejected: { pill: 'Rejected', tone: 'bad' },
};

@Component({
  selector: 'app-overview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, PtIcon, PtRoutePair],
  templateUrl: './overview.html',
  styleUrl: './overview.css',
})
export class Overview {
  protected readonly store = inject(MigrationStore);
  protected readonly notify = inject(Notify);
  private readonly projectsStore = inject(ProjectsStore);

  /** Real migrations once the backend answers; the sample's figures only when it isn't running. */
  private readonly jobs = this.projectsStore.jobs;
  protected readonly live = computed(() => this.jobs() !== null);

  protected readonly kpis = computed(() => {
    const jobs = this.jobs();
    if (!jobs) {
      return { migrations: 24, note: '12 published · 7 routes', ok: 412, found: 451, not: 39, changes: this.store.workspaceOpenChanges(), parity: '46/52' };
    }
    const ok = jobs.reduce((n, j) => n + j.ok, 0);
    const not = jobs.reduce((n, j) => n + j.not, 0);
    const found = ok + not + jobs.reduce((n, j) => n + j.todo, 0);
    const routes = new Set(jobs.map((j) => `${j.from}>${j.to}`)).size;
    const [pass, total] = jobs.map((j) => j.tests.split('/').map(Number)).filter((t) => t.length === 2 && !t.some(isNaN))
      .reduce(([p, t], [a, b]) => [p + a, t + b], [0, 0]);
    return {
      migrations: jobs.length, note: `${jobs.filter((j) => j.state === 'published').length} published · ${routes} route${routes === 1 ? '' : 's'}`,
      ok, found, not, changes: jobs.reduce((n, j) => n + j.changes, 0), parity: total ? `${pass}/${total}` : '—',
    };
  });
  protected readonly pct = computed(() => (this.kpis().found ? Math.round((100 * this.kpis().ok) / this.kpis().found) : 0));

  protected readonly needs = computed(() => {
    const jobs = this.jobs();
    if (!jobs) {
      return NEEDS.map((n) => ({ ...n, route: routeLabel(n.from, n.to), link: `/migrations/${SAMPLE_MIGRATION.id}/pipeline` }));
    }
    return jobs.filter((j) => NEED_PILL[j.state]).map((j) => ({
      name: j.name, from: j.from, to: j.to, route: routeLabel(j.from, j.to), what: j.state === 'waiting' ? j.stage : (j.error ?? j.stage).slice(0, 90),
      ...NEED_PILL[j.state], when: relativeWhen(j.updatedAt), link: `/migrations/${j.id}/pipeline`,
    }));
  });

  protected readonly routes = computed(() => {
    const jobs = this.jobs();
    const counts: { from: ToolId; to: ToolId; n: number }[] = jobs
      ? Object.values(jobs.reduce<Record<string, { from: ToolId; to: ToolId; n: number }>>((m, j) => {
          const k = `${j.from}>${j.to}`;
          (m[k] ??= { from: j.from, to: j.to, n: 0 }).n++;
          return m;
        }, {})).sort((a, b) => b.n - a.n)
      : ROUTES_IN_USE;
    const max = Math.max(1, ...counts.map((r) => r.n));
    return counts.map((r) => ({ ...r, label: routeLabel(r.from, r.to), pct: Math.round((r.n / max) * 100) }));
  });

  protected readonly filter = signal<ProjectFilter>('all');
  protected readonly filters = computed(() =>
    (['all', 'needs', 'running', 'published'] as ProjectFilter[]).map((id) => ({
      id,
      label: { all: 'All', needs: 'Needs you', running: 'Running', published: 'Published' }[id],
      n: id === 'all' ? this.projectsStore.summaries().length : this.projectsStore.summaries().filter((p) => p.group === id).length,
    })),
  );

  protected readonly projects = computed(() =>
    this.projectsStore.summaries()
      .filter((p) => this.filter() === 'all' || p.group === this.filter())
      .map((p) => ({ ...p, action: p.group === 'needs' ? 'Review' : p.group === 'published' ? 'View' : 'Open' })),
  );
}
