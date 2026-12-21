import { Injectable, inject, signal } from '@angular/core';
import { Api } from './api.service';

/**
 * Activity: what happened, who or what did it, and where. Seeded with sample history;
 * actions taken in this session (gate decisions, checklist ticks, new connections…) are
 * added live by the other stores.
 */

export type ActorKind = 'person' | 'agent' | 'system';
export type ActivityType = 'approval' | 'agent' | 'run' | 'publish' | 'test' | 'change' | 'setup';

export interface ActivityEvent {
  id: number;
  at: Date;
  actor: { kind: ActorKind; name: string };
  type: ActivityType;
  /** Migration it belongs to, if any. */
  job?: string;
  migration?: string;
  text: string;
  /** Extra detail, shown monospaced when expanded. */
  detail?: string;
}

export const TYPE_LABEL: Record<ActivityType, string> = {
  approval: 'Gate decisions',
  agent: 'Agent work',
  run: 'Runs',
  publish: 'Publishing',
  test: 'Tests',
  change: 'Checklist and scope',
  setup: 'Setup',
};

const SA = { job: 'JOB-2026-0112-01', migration: 'Sales Analysis' };
const you = { kind: 'person' as const, name: 'You' };
const agent = { kind: 'agent' as const, name: 'Migration agent' };
const tester = { kind: 'agent' as const, name: 'Test agent' };
const system = { kind: 'system' as const, name: 'BI Migrator' };

/** Minutes before now. */
const ago = (min: number) => new Date(Date.now() - min * 60_000);

function seed(): ActivityEvent[] {
  const raw: Omit<ActivityEvent, 'id'>[] = [
    { at: ago(1), actor: system, type: 'approval', ...SA, text: 'stopped at the Semantic model gate for review', detail: 'Built in 94.6 s · 3 issues · 6/7 tables loaded · 7/8 measures returning' },
    { at: ago(3), actor: agent, type: 'agent', ...SA, text: 'planned a change for the next re-run', detail: 'Calendar[MonthStart]: Text → Date\nRolling 3M Sales: regenerate' },
    { at: ago(4), actor: you, type: 'agent', ...SA, text: 'asked the agent: “Cast Calendar[MonthStart] to a date and regenerate Rolling 3M Sales.”' },
    { at: ago(6), actor: agent, type: 'agent', ...SA, text: 'repaired Avg Order Value and proved it against the app', detail: 'Before: DIVIDE(SUM(Sales[Sales]), COUNTROWS(Sales))\nAfter:  DIVIDE(SUM(Sales[Sales]), DISTINCTCOUNT(Sales[OrderID]))\nReturns 412.37, the same as Qlik.' },
    { at: ago(8), actor: system, type: 'run', ...SA, text: 'ran the Semantic model stage', detail: '10 files written · 1,272,903 rows loaded · Returns loaded no rows' },
    { at: ago(10), actor: you, type: 'approval', ...SA, text: 'approved the Pre-check gate' },
    { at: ago(12), actor: system, type: 'run', ...SA, text: 'ran Pre-check: sources reachable, 6 of 6 data sources found' },
    { at: ago(14), actor: you, type: 'change', ...SA, text: 'left the sheet “Scratch” out of scope (with its 4 objects)' },
    { at: ago(18), actor: system, type: 'approval', job: 'JOB-2026-0109-02', migration: 'Marketing Funnel', text: 'is waiting for a decision on access filters' },
    { at: ago(32), actor: tester, type: 'test', ...SA, text: 'ran “Region West, Category Technology: Sales by Month”: 1 difference', detail: 'Nov: Qlik 81,092.77 · Power BI 76,410.25 · −5.77%\nOrder Date is local time in Qlik and UTC in the model.' },
    { at: ago(33), actor: tester, type: 'test', ...SA, text: 'ran “Top N = 5 on Top customers”: passed' },
    { at: ago(60), actor: tester, type: 'test', job: 'JOB-2026-0108-01', migration: 'Regional P&L', text: 'ran library test “Totals by region match”: failed in 1 region', detail: 'EMEA: Power BI 1,204,330.10 · Tableau 1,198,744.02 · −0.46% (tolerance ± 0.5% passed)\nAPAC: Tableau returned no rows for Q4' },
    { at: ago(120), actor: system, type: 'setup', job: 'JOB-2026-0105-03', migration: 'Customer 360', text: 'is waiting for a Microsoft sign-in to the target workspace' },
    { at: ago(180), actor: system, type: 'run', job: 'JOB-2026-0104-01', migration: 'Inventory Health', text: 'Pre-check failed: Domo returned 401', detail: 'The API client is missing the “data” scope.' },
    { at: ago(185), actor: you, type: 'setup', text: 'added the connection “Acme Domo”' },
    { at: ago(60 * 20), actor: you, type: 'publish', job: 'JOB-2026-0098-02', migration: 'Executive KPIs', text: 'approved the Publish gate; published to Acme Omni', detail: 'Branch: migrated/executive-kpis · 3 dashboards · 32 views' },
    { at: ago(60 * 21), actor: you, type: 'publish', job: 'JOB-2026-0111-01', migration: 'Sales Targets', text: 'approved the Publish gate; published to Finance (Prod)' },
    { at: ago(60 * 22), actor: agent, type: 'agent', job: 'JOB-2026-0111-01', migration: 'Sales Targets', text: 'chose Clustered bar for “Target by Rep” (closest to the Qlik bar chart)' },
    { at: ago(60 * 26), actor: you, type: 'setup', text: 'added the skill “Acme finance naming”' },
    { at: ago(60 * 27), actor: you, type: 'setup', text: 'added the library test “Fiscal year starts in April” (Regional P&L)' },
    { at: ago(60 * 50), actor: you, type: 'change', job: 'JOB-2026-0107-01', migration: 'Cash Flow', text: 'ticked “Set the data source credentials in the Power BI service”' },
    { at: ago(60 * 52), actor: you, type: 'publish', job: 'JOB-2026-0107-01', migration: 'Cash Flow', text: 'approved the Publish gate; published to Finance (Prod)' },
    { at: ago(60 * 72), actor: you, type: 'setup', text: 'created the project “Executive KPIs”' },
  ];
  return raw.map((e, i) => ({ ...e, id: raw.length - i }));
}

@Injectable({ providedIn: 'root' })
export class ActivityStore {
  private readonly api = inject(Api);
  readonly events = signal<ActivityEvent[]>(seed());
  private seq = -1;

  constructor() {
    this.api.whenReady().then((on) => { if (on) void this.reload(); });
  }

  /** Fetch the history from the backend (it records its own actions as they happen). */
  async reload(): Promise<void> {
    try {
      const rows = await this.api.get<(Omit<ActivityEvent, 'at'> & { at: string })[]>('/activity', { limit: 1000 });
      this.events.set(rows.map((r) => ({ ...r, at: new Date(r.at) })));
    } catch {
      /* keep what is shown */
    }
  }

  /**
   * Record something done in the web app. With the backend, actions that go through the API are
   * logged there; this is for what only the page sees. A person's actions are saved; system and
   * agent lines from the sample migration stay on this page.
   */
  log(e: Omit<ActivityEvent, 'id' | 'at' | 'actor'> & { actor?: ActivityEvent['actor'] }): void {
    // `actor` may be passed as undefined, so default it after the spread.
    const local: ActivityEvent = { ...e, actor: e.actor ?? you, id: this.seq--, at: new Date() };
    this.events.update((l) => [local, ...l]);
    if (!this.api.online() || local.actor.kind !== 'person') return;
    this.api.post<Omit<ActivityEvent, 'at'> & { at: string }>('/activity', { type: e.type, text: e.text, detail: e.detail, job: e.job, migration: e.migration })
      .then((saved) => this.events.update((l) => l.map((x) => (x.id === local.id ? { ...saved, at: new Date(saved.at) } : x))))
      .catch(() => undefined);
  }
}

export const SAMPLE_REF = SA;