import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { ChangesList } from '../../ui/changes-list';
import { Api } from '../../core/api.service';
import { Notify } from '../../core/notify.service';
import { MigrationStore } from '../../core/migration.store';
import { CheckStatus, LOOK_ALIKE, MIGRATED_KINDS, NUMBER_CHECKS, SAMPLE_MIGRATION } from '../../core/sample-data';
import { TOOLS } from '../../core/tools';

const CHECK_TONE: Record<CheckStatus, string> = {
  PASS: 'tone-ok', FAIL: 'tone-bad', UNMATCHED_COLUMNS: 'tone-warn', NO_TARGET_DATA: 'tone-idle',
};
const VERDICT_TONE: Record<string, string> = { PASS: 'tone-ok', FAIL: 'tone-bad', 'NOT RUN': 'tone-idle' };
const STATUS_LABEL: Record<string, string> = { built: 'Built', adapted: 'Adapted', placeholder: 'Placeholder', skipped: 'Skipped' };
const STATUS_TONE: Record<string, string> = { built: 'tone-ok', adapted: 'tone-run', placeholder: 'tone-warn', skipped: 'tone-bad' };

interface LiveReport {
  route: string | null;
  target: string;
  summary: null | {
    purpose: string | null; approved: boolean; counts: Record<string, number>;
    confidence: { exact: number; interpreted: number; unresolved: number };
    openQuestions: { question: string; blocking?: boolean; answer?: string }[];
  };
  built: null | {
    items: { id: string; kind: string | null; name: string; status: string; targetName: string | null; note: string | null }[];
    byStatus: Record<string, number>; published: unknown; nextSteps: string[];
  };
  parity: { id: string; verdict: string; title: string; detail: string; signoff: { decision: string; reason: string } | null }[];
  gaps: { id: string; detail: string; severity: string | null; signoff: unknown }[];
  files: number;
}

@Component({
  selector: 'app-report',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, ChangesList],
  templateUrl: './report.html',
  styles: `
    .across { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; }
    .big { font-size: 30px; line-height: 34px; font-weight: 700; }
    .legend { display: flex; gap: 18px; flex-wrap: wrap; font-size: 12px; color: var(--grey-800); }
    .legend span { display: inline-flex; align-items: center; gap: 6px; }
    .check { display: flex; align-items: center; gap: 12px; padding: 12px 20px; border-bottom: 1px solid var(--grey-100); }
    .check:last-child { border-bottom: 0; }
    .check__status { flex: none; width: 136px; font-family: 'JetBrains Mono', monospace; font-size: 11px; font-weight: 600; border-radius: 6px; padding: 2px 6px; text-align: center; }
    .look { padding: 18px 20px; gap: 14px; }
    .empty { padding: 18px 20px; margin: 0; }
  `,
})
export class Report {
  private readonly notify = inject(Notify);
  private readonly api = inject(Api);
  protected readonly store = inject(MigrationStore);

  // The Sales Analysis sample.
  protected readonly kinds = MIGRATED_KINDS;
  protected readonly checks = NUMBER_CHECKS.map((c) => ({ ...c, tone: CHECK_TONE[c.status] }));
  protected readonly matched = NUMBER_CHECKS.filter((c) => c.status === 'PASS').length;
  protected readonly pages = LOOK_ALIKE.map((p) => ({ ...p, good: p.pct >= 95 }));

  protected readonly fromName = computed(() => TOOLS[this.store.job()?.sourceTool ?? SAMPLE_MIGRATION.from].name);
  protected readonly toName = computed(() => TOOLS[this.store.job()?.to ?? SAMPLE_MIGRATION.to].name);

  // A real migration.
  protected readonly live = signal<LiveReport | null>(null);
  protected readonly statusLabel = STATUS_LABEL;
  protected readonly statusTone = STATUS_TONE;
  protected readonly verdictTone = VERDICT_TONE;

  constructor() {
    effect(() => {
      const id = this.store.jobId();
      const live = this.store.live() && !this.store.isSample();
      this.store.job(); // reload when the migration moves on
      untracked(() => (live ? void this.load(id) : this.live.set(null)));
    });
  }

  private async load(id: string): Promise<void> {
    try {
      const r = await this.api.get<LiveReport>(`/jobs/${encodeURIComponent(id)}/report`);
      if (this.store.jobId() === id) this.live.set(r);
    } catch (e) {
      this.notify.error('Couldn’t load the report', e);
    }
  }

  protected readonly countList = computed(() => Object.entries(this.live()?.summary?.counts ?? {}).map(([l, v]) => ({ l, v })));
  protected readonly builtTotal = computed(() => this.live()?.built?.items.length ?? 0);
  protected readonly builtOk = computed(() => {
    const b = this.live()?.built?.byStatus ?? {};
    return (b['built'] ?? 0) + (b['adapted'] ?? 0);
  });
  protected readonly builtPct = computed(() => (this.builtTotal() ? Math.round((100 * this.builtOk()) / this.builtTotal()) : 0));
  protected readonly statusList = computed(() =>
    ['built', 'adapted', 'placeholder', 'skipped'].map((k) => ({ k, n: this.live()?.built?.byStatus[k] ?? 0 })));
  protected readonly parityPassed = computed(() => (this.live()?.parity ?? []).filter((p) => p.verdict === 'PASS').length);
  protected readonly openGaps = computed(() => (this.live()?.gaps ?? []).filter((g) => !g.signoff).length);
  protected readonly notOk = computed(() => (this.live()?.built?.items ?? []).filter((i) => i.status !== 'built'));

  runAgain(): void {
    if (this.store.isSample()) {
      this.notify.info('Run number checks again', 'The Sales Analysis sample is fixed data.');
      return;
    }
    this.notify.info('Run the number checks again', 'Re-run the Validation stage from the Pipeline tab: the writer runs every parity check again.');
  }
}
