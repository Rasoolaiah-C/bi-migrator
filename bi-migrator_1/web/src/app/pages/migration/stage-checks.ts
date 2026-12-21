import { ChangeDetectionStrategy, Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PtIcon } from '../../ui/icon';
import { Api } from '../../core/api.service';
import { MigrationStore } from '../../core/migration.store';

type State = 'pass' | 'fail' | 'skip' | 'notrun' | 'running';
interface Check {
  id: string; name: string; when: string; blocking: boolean; state: State; result: string;
  what: string; against: string; description: string; lines: string[];
}
interface StageChecksView {
  stage: string;
  agent: null | { state: State; reason: string; steps: number | null; maxSteps: number | null; costUsd: number | null; seconds: number | null; attempt: number; stopReason?: string; noAgent?: boolean; quick?: boolean };
  checks: Check[];
  outputs: { path: string; what: string; present: boolean; files: number | null; size: number | null }[];
}

const LABEL: Record<State, string> = { pass: 'Passed', fail: 'Failed', skip: 'Skipped', notrun: 'Not run', running: 'Running' };
const TONE: Record<State, string> = { pass: 'tone-ok', fail: 'tone-bad', skip: 'tone-idle', notrun: 'tone-idle', running: 'tone-run' };

/** A stage's outcome: did the agent finish, what each check compared against what, and which files it left. */
@Component({
  selector: 'app-stage-checks',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, PtIcon],
  template: `
    @if (view(); as v) {
      <section class="card" aria-labelledby="chk-h">
        <div class="card__head">
          <h2 class="card__title" id="chk-h" style="flex: 1 1 200px">Checks · {{ v.stage }}</h2>
          <span class="fs-12 muted">{{ summary() }}</span>
        </div>

        @if (v.agent; as a) {
          <div class="row">
            <span class="pill" [class]="'pill ' + tone[a.state]">{{ a.state === 'pass' ? 'Finished' : a.state === 'running' ? 'Working' : 'Didn’t finish' }}</span>
            <div class="stack" style="flex: 1; min-width: 0; gap: 4px">
              <span class="semibold">{{ a.noAgent ? 'BI Migrator (no agent)' : a.quick ? 'BI Migrator + quick Claude calls' : 'The agent' }} <span class="muted fs-12" style="font-weight: 400">· attempt {{ a.attempt }}{{ a.steps && !a.noAgent ? ' · ' + a.steps + (a.quick ? ' calls' : (a.maxSteps ? ' of ' + a.maxSteps : '') + ' steps') : '' }}{{ a.seconds != null ? ' · ' + round(a.seconds) + ' s' : '' }}{{ a.costUsd != null ? ' · $' + a.costUsd.toFixed(2) : '' }}</span></span>
              <span class="fs-13" [style.color]="a.state === 'fail' ? 'var(--red-700)' : 'var(--grey-800)'">{{ a.reason }}</span>
              @if (a.state === 'fail' && outOfSteps(a)) {
                <a class="fs-13 semibold" routerLink="/settings" style="text-decoration: none">Raise “Agent steps per stage” in Settings →</a>
              }
            </div>
          </div>
        } @else {
          <p class="fs-13 muted row" style="margin: 0">This stage hasn’t run yet.</p>
        }

        <div class="table-wrap">
          <table class="table checks">
            <thead><tr><th style="width: 110px">Result</th><th>Check</th><th>What it checks</th><th>Checked against</th></tr></thead>
            <tbody>
              @for (c of v.checks; track c.id) {
                <tr [class.clickable]="c.lines.length" (click)="toggle(c.id)">
                  <td><span class="pill" [class]="'pill ' + tone[c.state]">{{ label[c.state] }}</span>
                    @if (c.blocking) { <div class="fs-11 muted" style="margin-top: 4px">blocks the stage</div> }</td>
                  <td>
                    <div class="semibold">{{ c.name }} <span class="fs-12 muted" style="font-weight: 400">· {{ c.when === 'Before' ? (v.agent?.noAgent ? 'before reading' : 'before the agent') : c.when === 'After' ? (v.agent?.noAgent ? 'after reading' : 'after the agent') : c.when }}</span></div>
                    <div class="fs-12 muted">{{ c.result }}</div>
                    @if (c.lines.length) {
                      <button type="button" class="linkish fs-12" [attr.aria-expanded]="open().has(c.id)" (click)="$event.stopPropagation(); toggle(c.id)">{{ open().has(c.id) ? 'Hide details' : 'Show ' + c.lines.length + ' detail line' + (c.lines.length === 1 ? '' : 's') }}</button>
                      @if (open().has(c.id)) { <pre class="lines">{{ c.lines.join('\\n') }}</pre> }
                    }
                  </td>
                  <td class="fs-13">{{ c.what }}</td>
                  <td class="fs-13">{{ c.against }}</td>
                </tr>
              } @empty {
                <tr><td colspan="4" class="fs-13 muted">No checks are switched on for this stage (Customize → Utilities).</td></tr>
              }
            </tbody>
          </table>
        </div>

        @if (v.outputs.length) {
          <div class="outs">
            <span class="semibold fs-13">What this stage should leave</span>
            @for (o of v.outputs; track o.path) {
              <div class="out">
                <pt-icon [icon]="o.present ? 'check' : 'x'" [size]="14" [style.color]="o.present ? 'var(--green-600)' : 'var(--red-600)'" />
                <span class="mono fs-12">{{ o.path }}</span>
                <span class="fs-12 muted">{{ o.what }}{{ o.files != null ? ' · ' + o.files + ' file' + (o.files === 1 ? '' : 's') : o.size != null ? ' · ' + kb(o.size) : '' }}{{ o.present ? '' : ' · missing' }}</span>
              </div>
            }
          </div>
        }
      </section>
    }
  `,
  styles: `
    .row { display: flex; gap: 12px; align-items: flex-start; padding: 14px 20px; border-bottom: 1px solid var(--grey-100); }
    .checks td { vertical-align: top; }
    .clickable { cursor: pointer; }
    .linkish { background: none; border: 0; padding: 0; color: var(--brand); cursor: pointer; font: inherit; margin-top: 4px; }
    .lines { margin: 6px 0 0; padding: 8px 10px; background: #0f172a; color: #e2e8f0; border-radius: 8px; font-size: 12px; line-height: 17px;
      white-space: pre-wrap; overflow-wrap: anywhere; max-height: 260px; overflow: auto; }
    .outs { display: flex; flex-direction: column; gap: 6px; padding: 14px 20px; border-top: 1px solid var(--grey-100); }
    .out { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  `,
})
export class StageChecks {
  private readonly api = inject(Api);
  private readonly store = inject(MigrationStore);
  /** The stage to show. */
  readonly stage = input.required<string>();

  protected readonly label = LABEL;
  protected readonly tone = TONE;
  protected readonly view = signal<StageChecksView | null>(null);
  protected readonly open = signal<ReadonlySet<string>>(new Set());

  constructor() {
    effect(() => {
      const stage = this.stage();
      const j = this.store.job();
      const key = j ? `${j.id}|${j.updatedAt}|${j.state}|${j.stages.length}` : null;
      untracked(() => (j && !this.store.isSample() ? void this.load(j.id, stage, key!) : this.view.set(null)));
    });
  }

  private lastKey = '';
  private async load(id: string, stage: string, key: string): Promise<void> {
    if (`${key}|${stage}` === this.lastKey) return;
    this.lastKey = `${key}|${stage}`;
    try {
      const v = await this.api.get<StageChecksView>(`/jobs/${encodeURIComponent(id)}/checks`, { stage });
      if (this.stage() === stage) this.view.set(v);
    } catch {
      /* keep what is shown */
    }
  }

  protected readonly summary = computed(() => {
    const c = this.view()?.checks ?? [];
    const n = (s: State) => c.filter((x) => x.state === s).length;
    return [n('pass') && `${n('pass')} passed`, n('fail') && `${n('fail')} failed`, n('skip') && `${n('skip')} skipped`, n('notrun') && `${n('notrun')} not run`]
      .filter(Boolean).join(' · ');
  });

  protected toggle(id: string): void {
    this.open.update((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  }
  protected outOfSteps(a: NonNullable<StageChecksView['agent']>): boolean {
    return a.stopReason === 'error_max_turns' || /ran out of steps/i.test(a.reason);
  }
  protected round(n: number): number { return Math.round(n); }
  protected kb(n: number): string { return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`; }
}
