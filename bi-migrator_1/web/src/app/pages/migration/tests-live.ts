import { ChangeDetectionStrategy, Component, OnDestroy, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { InputText } from 'primeng/inputtext';
import { Select } from 'primeng/select';
import { Textarea } from 'primeng/textarea';
import { PtIcon } from '../../ui/icon';
import { Api, relativeWhen } from '../../core/api.service';
import { MigrationStore } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';
import { LibKind, LibTest, TestLibraryStore, TestRunRow } from '../../core/test-library.store';

const STATUS_TONE: Record<TestRunRow['status'], string> = { queued: 'tone-idle', running: 'tone-run', pass: 'tone-ok', fail: 'tone-bad', error: 'tone-warn' };
const STATUS_LABEL: Record<TestRunRow['status'], string> = { queued: 'Queued', running: 'Running', pass: 'Passed', fail: 'Failed', error: 'Couldn’t run' };

/** Migration → Tests for a real migration: its own tests and the library tests that apply, run by the test agent. */
@Component({
  selector: 'app-tests-live',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, InputText, Select, Textarea, PtIcon],
  template: `
    <div class="page page--wide">
      <section class="card" aria-labelledby="tl-h">
        <div class="card__head">
          <div class="stack" style="flex: 1 1 280px; gap: 2px">
            <h2 class="card__title" id="tl-h">Tests for this migration</h2>
            <span class="fs-13 muted">The test agent opens both sides read-only and checks each one. It needs the source and target connections on the Connect tab, and something to open in the target.</span>
          </div>
          <button type="button" class="btn btn--md btn--primary" (click)="adding.set(!adding())"><pt-icon icon="plus" />New custom test</button>
        </div>

        @if (adding()) {
          <form class="add" (ngSubmit)="add()">
            <div class="field"><label for="nt-name">Name</label><input pInputText id="nt-name" name="name" [(ngModel)]="draft.name" required /></div>
            <div class="field"><label for="nt-kind">Kind</label>
              <p-select inputId="nt-kind" name="kind" [options]="kinds" [(ngModel)]="draft.kind" /></div>
            <div class="field field--wide"><label for="nt-check">What to check</label>
              <textarea pTextarea id="nt-check" name="check" rows="3" [(ngModel)]="draft.check" required placeholder="e.g. Clear all filters, then compare total sales for every region."></textarea></div>
            <div class="field"><label for="nt-tol">Tolerance</label><input pInputText id="nt-tol" name="tol" [(ngModel)]="draft.tolerance" /></div>
            <div class="add__actions">
              <button type="button" class="btn btn--md" (click)="adding.set(false)">Cancel</button>
              <button type="submit" class="btn btn--md btn--primary">Add test</button>
            </div>
          </form>
        }

        @for (t of tests(); track t.id) {
          @let r = latest()[t.id];
          <div class="row">
            <div class="stack" style="flex: 1 1 320px; min-width: 0; gap: 2px">
              <span class="semibold fs-14">{{ t.name }} <span class="pill pill--xs tone-idle">{{ t.kind }}</span>@if (!t.job) { <span class="pill pill--xs tone-idle">Library</span> }</span>
              <span class="fs-13 muted">{{ t.check }} · Tolerance: {{ t.tolerance }}</span>
              @if (r) {
                <span class="fs-13"><span class="pill pill--xs" [class]="'pill pill--xs ' + tone[r.status]">{{ label[r.status] }}</span>
                  {{ r.result.summary || '' }} <span class="muted fs-12">· {{ when(r) }}@if (r.result.costUsd) { · \${{ r.result.costUsd.toFixed(2) }} }</span></span>
                @for (e of r.result.evidence ?? []; track $index) {
                  <span class="fs-12" [style.color]="e.ok === false ? 'var(--red-600)' : 'var(--grey-800)'">· {{ e.what }}@if (e.expected || e.actual) { : expected {{ e.expected }}, got {{ e.actual }} }@if (e.file) { <span class="mono"> ({{ e.file }})</span> }</span>
                }
              } @else {
                <span class="fs-12 muted">Not run on this migration yet.</span>
              }
            </div>
            <button type="button" class="btn btn--sm" [disabled]="!t.enabled || r?.status === 'running' || r?.status === 'queued'" (click)="run(t)">
              <pt-icon icon="play" [filled]="true" [size]="12" />{{ r?.status === 'running' || r?.status === 'queued' ? 'Running…' : 'Run' }}</button>
          </div>
        } @empty {
          <p class="fs-13 muted" style="margin: 0; padding: 18px 20px">No tests apply yet. Add a custom test, or add library tests on the Test library page.</p>
        }
      </section>
    </div>
  `,
  styles: `
    .row { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-start; padding: 14px 20px; border-top: 1px solid var(--grey-100); }
    .add { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); gap: 12px; padding: 0 20px 18px; }
    .field { display: flex; flex-direction: column; gap: 4px; }
    .field--wide { grid-column: 1 / -1; }
    .add__actions { grid-column: 1 / -1; display: flex; gap: 8px; justify-content: flex-end; }
  `,
})
export class TestsLive implements OnDestroy {
  private readonly api = inject(Api);
  private readonly notify = inject(Notify);
  private readonly store = inject(MigrationStore);
  private readonly library = inject(TestLibraryStore);

  protected readonly tone = STATUS_TONE;
  protected readonly label = STATUS_LABEL;
  protected readonly kinds: LibKind[] = ['Data', 'Look', 'Security', 'Behaviour'];
  protected readonly adding = signal(false);
  protected draft = { name: '', kind: 'Data' as LibKind, check: '', tolerance: '± 0.5%' };

  private readonly own = signal<(LibTest & { job?: string })[]>([]);
  protected readonly latest = signal<Record<string, TestRunRow | undefined>>({});
  private timer: ReturnType<typeof setInterval> | null = null;

  protected readonly tests = computed<(LibTest & { job?: string })[]>(() => {
    const id = this.store.jobId();
    const lib = this.library.items().filter((t) => t.appliesTo === 'all' || t.appliesTo.includes(id));
    return [...this.own(), ...lib];
  });

  constructor() {
    effect(() => {
      const id = this.store.jobId();
      untracked(() => void this.load(id));
    });
    this.timer = setInterval(() => {
      if (Object.values(this.latest()).some((r) => r && (r.status === 'running' || r.status === 'queued'))) void this.loadRuns();
    }, 3000);
  }

  ngOnDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async load(id: string): Promise<void> {
    try {
      this.own.set(await this.api.get<(LibTest & { job?: string })[]>('/tests', { job: id }));
      await this.loadRuns();
    } catch (e) {
      this.notify.error('Couldn’t load the tests', e);
    }
  }

  private async loadRuns(): Promise<void> {
    const id = this.store.jobId();
    const out: Record<string, TestRunRow | undefined> = {};
    await Promise.all(this.tests().map(async (t) => { out[t.id] = (await this.library.runs(t.id, id).catch(() => []))[0]; }));
    this.latest.set(out);
  }

  protected when(r: TestRunRow): string {
    return r.finishedAt ? `finished ${relativeWhen(r.finishedAt)}` : `started ${relativeWhen(r.startedAt)}`;
  }

  async run(t: LibTest): Promise<void> {
    try {
      await this.library.run(t.id, this.store.jobId());
      this.notify.info(`Running “${t.name}”`, 'The test agent is checking both sides. This can take a few minutes.');
      await this.loadRuns();
    } catch (e) {
      this.notify.error(`Couldn’t run “${t.name}”`, e);
    }
  }

  async add(): Promise<void> {
    const d = this.draft;
    if (!d.name.trim() || !d.check.trim()) {
      this.notify.info('Name and what to check are both needed');
      return;
    }
    try {
      await this.api.post('/tests', { name: d.name, kind: d.kind, check: d.check, tolerance: d.tolerance || 'exact', job: this.store.jobId(), runs: 'Manually' });
      this.draft = { name: '', kind: 'Data', check: '', tolerance: '± 0.5%' };
      this.adding.set(false);
      await this.load(this.store.jobId());
    } catch (e) {
      this.notify.error('Couldn’t add the test', e);
    }
  }
}
