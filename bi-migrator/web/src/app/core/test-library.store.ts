import { Injectable, computed, inject, signal } from '@angular/core';
import { ActivityStore } from './activity.store';
import { Api } from './api.service';
import { ToolId } from './tools';

/**
 * Test library (left menu → Tests): custom tests written once and reused across migrations.
 * Each test applies to every migration or to a chosen few; the test agent pairs its items
 * with each report it runs against. This is separate from a migration's own Tests tab,
 * whose tests belong to that one migration only.
 * Sample data; running tests needs the backend.
 */

export type LibKind = 'Data' | 'Look' | 'Security' | 'Behaviour';
export type LibRuns = 'After publish' | 'Nightly' | 'Manually';

export interface MigrationRef {
  id: string;
  name: string;
  from: ToolId;
  to: ToolId;
}

export const MIGRATIONS: MigrationRef[] = [
  { id: 'JOB-2026-0112-01', name: 'Sales Analysis', from: 'ql', to: 'pb' },
  { id: 'JOB-2026-0109-02', name: 'Marketing Funnel', from: 'lk', to: 'sg' },
  { id: 'JOB-2026-0108-01', name: 'Regional P&L', from: 'pb', to: 'tb' },
  { id: 'JOB-2026-0105-03', name: 'Customer 360', from: 'ts', to: 'pb' },
  { id: 'JOB-2026-0104-01', name: 'Inventory Health', from: 'do', to: 'fb' },
  { id: 'JOB-2026-0098-02', name: 'Executive KPIs', from: 'pb', to: 'om' },
];

export interface LibTest {
  id: string;
  name: string;
  kind: LibKind;
  /** What to check, in plain language. The test agent turns it into steps per report. */
  check: string;
  tolerance: string;
  appliesTo: 'all' | string[];
  runs: LibRuns;
  enabled: boolean;
  /** Last results across the migrations it applies to. */
  last: { pass: number; fail: number } | null;
}

export interface TestRunRow {
  id: number; job: string; status: 'queued' | 'running' | 'pass' | 'fail' | 'error';
  result: { summary?: string; evidence?: { what: string; expected?: string; actual?: string; ok?: boolean; file?: string }[]; costUsd?: number; seconds?: number };
  startedAt: string; finishedAt: string | null;
}

const INITIAL: LibTest[] = [
  { id: 'lt1', name: 'Totals by region match', kind: 'Data', check: 'Clear all filters, then compare total sales for every region in the source and the target.', tolerance: '± 0.5%', appliesTo: 'all', runs: 'After publish', enabled: true, last: { pass: 5, fail: 1 } },
  { id: 'lt2', name: 'Every page looks alike', kind: 'Look', check: 'Screenshot each page with no filters and compare it with the matching source sheet or dashboard.', tolerance: '≥ 95% similar', appliesTo: 'all', runs: 'After publish', enabled: true, last: { pass: 4, fail: 2 } },
  { id: 'lt3', name: 'West sales rep sees only West', kind: 'Security', check: 'Sign in as the test user in the West sales group and check that every visual shows only Region = West.', tolerance: 'exact', appliesTo: ['JOB-2026-0112-01', 'JOB-2026-0108-01'], runs: 'After publish', enabled: true, last: { pass: 1, fail: 0 } },
  { id: 'lt4', name: 'Date range: last 12 months', kind: 'Data', check: 'Set the date filter to the last 12 months and compare monthly totals and the number of months.', tolerance: '± 0.5%', appliesTo: ['JOB-2026-0112-01', 'JOB-2026-0109-02', 'JOB-2026-0105-03'], runs: 'Nightly', enabled: true, last: { pass: 2, fail: 0 } },
  { id: 'lt5', name: 'Top N keeps the same order', kind: 'Behaviour', check: 'Set Top N to 5 on every top-customers table and compare the names and their order.', tolerance: 'exact', appliesTo: ['JOB-2026-0112-01', 'JOB-2026-0098-02'], runs: 'After publish', enabled: true, last: { pass: 2, fail: 0 } },
  { id: 'lt6', name: 'Fiscal year starts in April', kind: 'Data', check: 'Pick fiscal year 2026 and check that it covers 1 April 2026 to 31 March 2027 in both tools.', tolerance: 'exact', appliesTo: ['JOB-2026-0108-01'], runs: 'Manually', enabled: false, last: null },
];

@Injectable({ providedIn: 'root' })
export class TestLibraryStore {
  private readonly api = inject(Api);
  readonly items = signal<LibTest[]>(INITIAL);
  private seq = 100;

  constructor() {
    this.api.whenReady().then((on) => { if (on) void this.reload(); });
  }

  async reload(): Promise<void> {
    try {
      this.items.set(await this.api.get<LibTest[]>('/tests'));
    } catch {
      /* keep what is shown */
    }
  }

  readonly failing = computed(() => this.items().filter((t) => t.enabled && (t.last?.fail ?? 0) > 0).length);

  appliedCount(t: LibTest): number {
    return t.appliesTo === 'all' ? MIGRATIONS.length : t.appliesTo.length;
  }

  private readonly activity = inject(ActivityStore);

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const t = this.items().find((x) => x.id === id);
    this.items.update((l) => l.map((x) => (x.id === id ? { ...x, enabled } : x)));
    if (this.api.online()) {
      try {
        await this.api.patch(`/tests/${encodeURIComponent(id)}/enabled`, { enabled });
        this.activity.reload();
      } catch (e) {
        this.items.update((l) => l.map((x) => (x.id === id ? { ...x, enabled: !enabled } : x)));
        throw e;
      }
      return;
    }
    if (t) this.activity.log({ type: 'test', text: `turned ${enabled ? 'on' : 'off'} the library test “${t.name}”` });
  }

  async save(test: LibTest): Promise<void> {
    const isEdit = this.items().some((t) => t.id === test.id);
    if (this.api.online()) {
      const { id, last, ...body } = test;
      const saved = isEdit
        ? await this.api.put<LibTest>(`/tests/${encodeURIComponent(id)}`, body)
        : await this.api.post<LibTest>('/tests', body);
      this.items.update((l) => (isEdit ? l.map((t) => (t.id === test.id ? saved : t)) : [...l, saved]));
      this.activity.reload();
      return;
    }
    this.items.update((l) => (isEdit ? l.map((t) => (t.id === test.id ? test : t)) : [...l, { ...test, id: `lt${this.seq++}` }]));
    const where = test.appliesTo === 'all' ? 'all migrations' : `${test.appliesTo.length} migration${test.appliesTo.length === 1 ? '' : 's'}`;
    this.activity.log({ type: 'test', text: `${isEdit ? 'edited' : 'added'} the library test “${test.name}” (${where})` });
  }

  /** Starts the test agent on every migration the test applies to (or one); returns the run ids. */
  async run(id: string, job?: string): Promise<number[] | null> {
    if (!this.api.online()) return null;
    const r = await this.api.post<{ runs: number[] }>(`/tests/${encodeURIComponent(id)}/run${job ? `?job=${encodeURIComponent(job)}` : ''}`, {});
    this.activity.reload();
    return r.runs;
  }

  async runs(id: string, job?: string): Promise<TestRunRow[]> {
    return this.api.get<TestRunRow[]>(`/tests/${encodeURIComponent(id)}/runs`, job ? { job } : undefined);
  }

  async remove(id: string): Promise<void> {
    const t = this.items().find((x) => x.id === id);
    if (this.api.online()) {
      await this.api.delete(`/tests/${encodeURIComponent(id)}`);
      this.items.update((l) => l.filter((x) => x.id !== id));
      this.activity.reload();
      return;
    }
    this.items.update((l) => l.filter((x) => x.id !== id));
    if (t) this.activity.log({ type: 'test', text: `removed the library test “${t.name}”` });
  }
}