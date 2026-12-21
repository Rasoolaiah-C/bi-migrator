import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PtIcon } from '../../ui/icon';
import { MigrationStore, SourceAnalysis } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';
import { SAMPLE_MIGRATION } from '../../core/sample-data';
import {
  COMPLEXITY, INVENTORY, LOAD_SCRIPT, NO_EQUIVALENT, PRE_CHECKS, SCOPE_ITEMS, SOURCE_FACTS, TABLES, VARIABLES,
} from '../../core/source-data';
import { TOOLS } from '../../core/tools';
import { SourceUpload } from './source-upload';

/** What the Analysis tab shows: the sample's constants, or what bim-read found in the upload. */
interface View {
  app: string;
  inventory: { l: string; n: number }[];
  cx: { level: string; score: number; hoursSaved?: number; tag?: string; drivers: { l: string; pts: number }[] };
  facts: { k: string; v: string; mono?: boolean }[];
  note?: string;
  blocker?: string;
  checks: { check: string; state: 'pass' | 'warn' | 'fail'; detail: string; todo: string }[];
  noEquivalent: { name: string; kind: string; why: string; options: string }[];
  tables: { name: string; source: string; fields: number; rows: string }[];
  measures: SourceAnalysis['measures'];
  variables: { name: string; def: string; where: string }[];
  script: string;
  scriptLines: number;
}

const TAG_LABEL: Record<string, string> = {
  'migrate-first': 'Migrate first', 'easy-win': 'Easy win', moderate: 'Moderate', 'needs-gap-scout': 'Needs a gap review first', retire: 'Retire',
};

const SAMPLE_VIEW: View = {
  app: SAMPLE_MIGRATION.name, inventory: INVENTORY, cx: COMPLEXITY, facts: SOURCE_FACTS,
  note: '2 objects evaluate in an alternate state; Power BI has none, so they are migrated against the default selection.',
  checks: PRE_CHECKS, noEquivalent: NO_EQUIVALENT, tables: TABLES, measures: SCOPE_ITEMS.filter((i) => i.cat === 'Master measures'),
  variables: VARIABLES, script: LOAD_SCRIPT, scriptLines: 612,
};

/** Migration → Analysis tab: everything read from the source app, how hard it is, and what needs a person. */
@Component({
  selector: 'app-analysis',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, PtIcon, SourceUpload],
  templateUrl: './analysis.html',
  styles: `
    .inv { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 10px; }
    .inv .stat__v { font-size: 20px; line-height: 26px; font-weight: 700; }
    .score { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 20px; }
    .score__big { font-size: 30px; line-height: 34px; font-weight: 700; }
    .driver { display: grid; grid-template-columns: 160px 1fr 32px; align-items: center; gap: 10px; font-size: 13px; }
    .eq { display: flex; gap: 14px; padding: 16px 20px; border-bottom: 1px solid var(--grey-100); }
    .eq:last-child { border-bottom: 0; }
    .flag { font-family: 'JetBrains Mono', monospace; font-size: 10.5px; font-weight: 600; border-radius: 4px; padding: 1px 5px; background: var(--purple-100); color: var(--purple-700); }
    .flag--manual { background: var(--yellow-100); color: #8a3f00; }
  `,
})
export class Analysis {
  protected readonly notify = inject(Notify);
  protected readonly store = inject(MigrationStore);

  protected readonly view = computed<View | null>(() => {
    if (this.store.isSample()) return SAMPLE_VIEW;
    const a = this.store.analysis();
    if (!a?.available) return null;
    return {
      app: a.app, inventory: a.inventory, facts: a.facts, checks: a.preChecks, noEquivalent: a.noEquivalent,
      cx: { level: a.complexity.level, score: a.complexity.score, tag: TAG_LABEL[a.complexity.tag] ?? a.complexity.tag, drivers: a.complexity.drivers },
      tables: a.tables, measures: a.measures, variables: a.variables, script: a.script, scriptLines: a.scriptLines,
      blocker: a.blocker,
    };
  });

  protected readonly fromName = computed(() => TOOLS[this.store.job()?.sourceTool ?? SAMPLE_MIGRATION.from].name);
  protected readonly toName = computed(() => TOOLS[this.store.job()?.to ?? SAMPLE_MIGRATION.to].name);
  protected readonly checkLabel = { pass: 'Passed', warn: 'Degraded', fail: 'Failed' } as const;

  // Template helpers over the current view (signal reads inside getters are tracked).
  protected get v(): View { return this.view()!; }
  protected get total(): number { return this.v.inventory.reduce((n, i) => n + i.n, 0); }
  protected get maxPts(): number { return Math.max(1, ...this.v.cx.drivers.map((d) => d.pts)); }
  protected get degraded(): number { return this.v.checks.filter((c) => c.state !== 'pass').length; }
  protected get fields(): number { return this.v.inventory.find((i) => i.l === 'Fields')?.n ?? 0; }

  async readAgain(): Promise<void> {
    if (this.store.isSample()) {
      this.notify.info('Read the app again', 'The Sales Analysis sample is fixed data; real migrations read their uploaded export again.');
      return;
    }
    try {
      await this.store.rereadSource();
      this.notify.success('Read the export again', 'The Analysis and Scope tabs now show the latest read.');
    } catch (e) {
      this.notify.error('Couldn’t read the export again', e);
    }
  }

  async removeSource(): Promise<void> {
    try {
      await this.store.removeSource();
    } catch (e) {
      this.notify.error('Couldn’t remove the export', e);
    }
  }
}
