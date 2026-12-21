import { Injectable, computed, inject, signal } from '@angular/core';
import { ActivityStore } from './activity.store';
import { Api, relativeWhen } from './api.service';
import { Tone } from './sample-data';
import { ToolId, routeLabel } from './tools';

/**
 * Projects: groups of reports migrated together. Each report is one migration.
 * Sample data; the per-project totals add up from their reports.
 * Only Sales Analysis (JOB-2026-0112-01) has full migration screens in this build.
 */

export type RunMode = 'Review each stage' | 'Automatic';

export interface ReportRow {
  job: string;
  name: string;
  from: ToolId;
  to: ToolId;
  status: string;
  tone: Tone;
  stage: string;
  ok: number;
  not: number;
  todo: number;
  changes: number;
  tests: string;
  when: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  runMode: RunMode;
  targetConnection: string;
  reports: ReportRow[];
}

const r = (job: string, name: string, from: ToolId, to: ToolId, status: string, tone: Tone, stage: string, ok: number, not: number, todo: number, changes: number, tests: string, when: string): ReportRow =>
  ({ job, name, from, to, status, tone, stage, ok, not, todo, changes, tests, when });

const INITIAL: Project[] = [
  {
    id: 'PRJ-2026-0007', name: 'FY25 Sales Migration', description: 'The sales team’s Qlik apps, moving to Power BI before the Qlik licence renewal in March.',
    runMode: 'Review each stage', targetConnection: 'Finance (Prod)',
    reports: [
      r('JOB-2026-0112-01', 'Sales Analysis', 'ql', 'pb', 'Waiting for you', 'warn', 'Semantic model gate', 42, 6, 0, 4, '3/6', 'just now'),
      r('JOB-2026-0111-01', 'Sales Targets', 'ql', 'pb', 'Published', 'ok', 'Published', 31, 0, 0, 0, '4/4', 'yesterday'),
      r('JOB-2026-0110-01', 'Pipeline Forecast', 'ql', 'pb', 'Published', 'ok', 'Published', 23, 0, 0, 0, '5/5', 'Nov 21'),
      r('JOB-2026-0113-01', 'Customer Churn', 'ql', 'pb', 'Migrating', 'run', 'Pre-check', 0, 0, 18, 0, '—', '2m ago'),
      r('JOB-2026-0114-01', 'Product Mix', 'ql', 'pb', 'Not started', 'idle', '—', 0, 0, 12, 0, '—', 'Nov 20'),
      r('JOB-2026-0115-01', 'Rep Scorecard', 'ql', 'pb', 'Not started', 'idle', '—', 0, 0, 10, 0, '—', 'Nov 20'),
    ],
  },
  {
    id: 'PRJ-2026-0006', name: 'Finance Close Q3', description: 'Month-end close reports, moving both ways while finance trials Tableau.',
    runMode: 'Review each stage', targetConnection: 'acme · Tableau Cloud',
    reports: [
      r('JOB-2026-0108-01', 'Regional P&L', 'pb', 'tb', 'Check failed', 'bad', 'Validation', 20, 2, 0, 3, '15/16', '1h ago'),
      r('JOB-2026-0107-01', 'Cash Flow', 'tb', 'pb', 'Published', 'ok', 'Published', 25, 1, 0, 1, '6/6', 'Nov 22'),
      r('JOB-2026-0106-01', 'Balance Sheet', 'tb', 'pb', 'Published', 'ok', 'Published', 18, 1, 0, 1, '5/5', 'Nov 22'),
      r('JOB-2026-0109-01', 'Close Tracker', 'pb', 'tb', 'Waiting for you', 'warn', 'Visuals and pages gate', 8, 0, 9, 1, '—', '12m ago'),
    ],
  },
  {
    id: 'PRJ-2026-0005', name: 'Marketing Analytics', description: 'LookML dashboards moving to Sigma on the same Snowflake warehouse.',
    runMode: 'Review each stage', targetConnection: 'Acme Sigma',
    reports: [
      r('JOB-2026-0109-02', 'Marketing Funnel', 'lk', 'sg', 'Waiting for you', 'warn', 'Access filters: decide', 12, 2, 0, 2, '2/3', '18m ago'),
      r('JOB-2026-0103-02', 'Campaign ROI', 'lk', 'sg', 'Published', 'ok', 'Published', 14, 1, 0, 1, '2/3', 'Nov 19'),
      r('JOB-2026-0102-02', 'Web Traffic', 'lk', 'sg', 'Published', 'ok', 'Published', 12, 0, 0, 0, '2/2', 'Nov 18'),
    ],
  },
  {
    id: 'PRJ-2026-0004', name: 'Executive KPIs', description: 'Board and leadership dashboards, rebuilt in Omni.',
    runMode: 'Automatic', targetConnection: 'Acme Omni',
    reports: [
      r('JOB-2026-0098-02', 'Executive KPIs', 'pb', 'om', 'Published', 'ok', 'Published', 30, 2, 0, 0, '5/5', 'yesterday'),
      r('JOB-2026-0097-02', 'Board Pack', 'pb', 'om', 'Published', 'ok', 'Published', 24, 0, 0, 0, '3/3', 'yesterday'),
    ],
  },
  {
    id: 'PRJ-2026-0003', name: 'Supply Chain Ops', description: 'Operations reports from Domo and ThoughtSpot, consolidating on Microsoft.',
    runMode: 'Review each stage', targetConnection: 'Finance (Prod)',
    reports: [
      r('JOB-2026-0104-01', 'Inventory Health', 'do', 'fb', 'Failed', 'bad', 'Pre-check: source returned 401', 0, 0, 14, 0, '—', '3h ago'),
      r('JOB-2026-0105-03', 'Customer 360', 'ts', 'pb', 'Waiting for you', 'run', 'Microsoft sign-in', 21, 1, 0, 2, '—', '2h ago'),
      r('JOB-2026-0116-01', 'Supplier Scorecard', 'do', 'fb', 'Not started', 'idle', '—', 0, 0, 6, 0, '—', 'Nov 17'),
      r('JOB-2026-0117-01', 'Logistics', 'do', 'fb', 'Not started', 'idle', '—', 0, 0, 5, 0, '—', 'Nov 17'),
      r('JOB-2026-0118-01', 'Warehouse KPIs', 'ts', 'pb', 'Not started', 'idle', '—', 0, 0, 5, 0, '—', 'Nov 17'),
    ],
  },
  {
    id: 'PRJ-2026-0002', name: 'Customer 360 Pilot', description: 'Pilot of four Tableau workbooks. Not analysed yet.',
    runMode: 'Review each stage', targetConnection: 'Sales (Dev)',
    reports: [
      r('JOB-2026-0091-01', 'Customer Overview', 'tb', 'pb', 'Not started', 'idle', '—', 0, 0, 0, 0, '—', 'Nov 14'),
      r('JOB-2026-0092-01', 'Customer Segments', 'tb', 'pb', 'Not started', 'idle', '—', 0, 0, 0, 0, '—', 'Nov 14'),
      r('JOB-2026-0093-01', 'Retention', 'tb', 'pb', 'Not started', 'idle', '—', 0, 0, 0, 0, '—', 'Nov 14'),
      r('JOB-2026-0094-01', 'Support Tickets', 'tb', 'pb', 'Not started', 'idle', '—', 0, 0, 0, 0, '—', 'Nov 14'),
    ],
  },
];

export type ProjectGroup = 'needs' | 'running' | 'published' | 'other';

export interface ProjectSummary extends Project {
  routes: string;
  status: string;
  tone: Tone;
  group: ProjectGroup;
  ok: number;
  not: number;
  todo: number;
  published: number;
  openChanges: number;
  tests: string;
  when: string;
  meterLabel: string;
}

/** Roll a project's reports up into one status line, the way the Overview shows it. */
function summarise(p: Project): ProjectSummary {
  const sum = (k: 'ok' | 'not' | 'todo' | 'changes') => p.reports.reduce((n, x) => n + x[k], 0);
  const ok = sum('ok'), not = sum('not'), todo = sum('todo');
  const tones = p.reports.map((x) => x.tone);
  const published = p.reports.filter((x) => x.status === 'Published').length;
  const [status, tone, group]: [string, Tone, ProjectGroup] =
    !p.reports.length ? ['No reports yet', 'idle', 'other']
    : tones.includes('bad') ? ['Some failed', 'bad', 'needs']
    : tones.includes('warn') ? ['Waiting for you', 'warn', 'needs']
    : tones.includes('run') ? ['Migrating', 'run', 'running']
    : published === p.reports.length ? ['Published', 'ok', 'published']
    : ['Not started', 'idle', 'other'];
  const routes = [...new Set(p.reports.map((x) => routeLabel(x.from, x.to)))].join(' · ') || '—';
  const total = ok + not + todo;
  const testsRun = p.reports.filter((x) => x.tests !== '—');
  const tests = testsRun.length
    ? `${testsRun.reduce((n, x) => n + +x.tests.split('/')[0], 0)}/${testsRun.reduce((n, x) => n + +x.tests.split('/')[1], 0)}`
    : '—';
  const openChanges = sum('changes');
  return {
    ...p, routes, status, tone, group, ok, not, todo, published, openChanges, tests,
    when: p.reports[0]?.when ?? 'just now',
    meterLabel: total ? `${ok} of ${total} migrated${not ? `, ${not} not` : ''}` : 'Not analysed yet',
  };
}

/** One migration as GET /jobs lists it. */
export interface JobRow {
  id: string; job: string; name: string; from: ToolId; to: ToolId; status: string; tone: Tone; stage: string;
  state: string; ok: number; not: number; todo: number; changes: number; tests: string; updatedAt: string; error: string | null;
}

@Injectable({ providedIn: 'root' })
export class ProjectsStore {
  private readonly api = inject(Api);
  readonly projects = signal<Project[]>(INITIAL);
  readonly summaries = computed(() => this.projects().map(summarise));
  private seq = 8;

  constructor() {
    this.api.whenReady().then((on) => { if (on) void this.reload(); });
  }

  /** Every migration in the backend (null until it answers: the Overview then shows the sample). */
  readonly jobs = signal<JobRow[] | null>(null);

  async reload(): Promise<void> {
    try {
      const [rows, jobs] = await Promise.all([this.api.get<ApiProject[]>('/projects'), this.api.get<JobRow[]>('/jobs')]);
      this.projects.set(rows.map(fromApi));
      this.jobs.set(jobs);
    } catch {
      /* keep what is shown */
    }
  }

  find(id: string): ProjectSummary | undefined {
    return this.summaries().find((p) => p.id === id);
  }

  private readonly activity = inject(ActivityStore);

  async add(name: string, description: string, runMode: RunMode, targetConnection: string): Promise<string> {
    if (this.api.online()) {
      const p = fromApi(await this.api.post<ApiProject>('/projects', { name, description, runMode, targetConnection }));
      this.projects.update((l) => [p, ...l]);
      this.activity.reload();
      return p.id;
    }
    const id = `PRJ-2026-${String(this.seq++).padStart(4, '0')}`;
    this.projects.update((l) => [{ id, name, description, runMode, targetConnection, reports: [] }, ...l]);
    this.activity.log({ type: 'setup', text: `created the project “${name}”` });
    return id;
  }

  /** Delete a project; its migrations are deleted too, or kept without a project. */
  async remove(id: string, migrations: 'delete' | 'keep'): Promise<void> {
    await this.api.delete(`/projects/${encodeURIComponent(id)}?migrations=${migrations}`);
    await this.reload();
    this.activity.reload();
  }

  /** Delete one migration and its run folder. */
  async removeJob(id: string): Promise<void> {
    await this.api.delete(`/jobs/${encodeURIComponent(id)}`);
    await this.reload();
    this.activity.reload();
  }

  async update(id: string, patch: Partial<Pick<Project, 'name' | 'description' | 'runMode' | 'targetConnection'>>): Promise<void> {
    const before = this.projects().find((p) => p.id === id);
    if (this.api.online()) {
      const p = fromApi(await this.api.patch<ApiProject>(`/projects/${encodeURIComponent(id)}`, patch));
      this.projects.update((l) => l.map((x) => (x.id === id ? p : x)));
      this.activity.reload();
      return;
    }
    this.projects.update((l) => l.map((p) => (p.id === id ? { ...p, ...patch } : p)));
    if (!before) return;
    const what = [
      patch.name !== undefined && patch.name !== before.name && `renamed it from “${before.name}”`,
      patch.runMode && patch.runMode !== before.runMode && `runs: ${patch.runMode}`,
      patch.targetConnection && patch.targetConnection !== before.targetConnection && `publishes to ${patch.targetConnection}`,
      patch.description !== undefined && patch.description !== before.description && 'description',
    ].filter(Boolean).join(' · ');
    if (what) this.activity.log({ type: 'setup', text: `changed the project “${patch.name ?? before.name}”`, detail: what });
  }
}

/** What /api/projects returns: report rows carry a timestamp instead of a "when" label. */
type ApiProject = Omit<Project, 'reports'> & { reports: (Omit<ReportRow, 'when'> & { updatedAt: string })[] };

function fromApi(p: ApiProject): Project {
  return {
    id: p.id, name: p.name, description: p.description, runMode: p.runMode, targetConnection: p.targetConnection,
    reports: p.reports.map(({ updatedAt, ...r }) => ({ ...r, when: relativeWhen(updatedAt) })),
  };
}