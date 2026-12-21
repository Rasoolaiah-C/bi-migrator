import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { Textarea } from 'primeng/textarea';
import { ActivityStore } from '../../core/activity.store';
import { Api } from '../../core/api.service';
import { MigrationStore } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';

type Decision = 'accepted' | 'fixed-by-hand' | 'deferred' | 'recreated';
interface Signoff { decision: Decision; reason: string; by: string; at?: string }
interface Gap { id: string; kind: string; table?: string; page?: string; field?: string; detail: string; security: boolean; signoff: Signoff | null }
interface ParityResult { id: string; verdict: string; page?: string; title?: string; detail: string; mismatchCount?: number; signoff: Signoff | null }
interface Review { pair: string | null; supported: boolean; hasOutputs: boolean; gaps: Gap[]; parity: ParityResult[] }
type Item = { kind: 'gaps'; item: Gap } | { kind: 'parity'; item: ParityResult };

const DECISIONS: { id: Decision; label: string; hint: string }[] = [
  { id: 'accepted', label: 'Accept as is', hint: 'The difference is fine.' },
  { id: 'fixed-by-hand', label: 'Fixed by hand', hint: 'Someone corrected it in the target.' },
  { id: 'recreated', label: 'Recreated by hand', hint: 'Rebuilt in the target another way.' },
  { id: 'deferred', label: 'Deal with later', hint: 'Known, and tracked outside this migration.' },
];

/**
 * Changes required, for a live migration: the BI summary's and the write report's gaps, and the number checks that
 * didn't match, each needing a person's sign-off (bim-verify). Publishing waits for all gaps;
 * Validation waits for every parity difference.
 */
@Component({
  selector: 'app-gap-review',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NgTemplateOutlet, Textarea],
  template: `
    <div class="page page--wide" style="max-width: 960px">
      @if (loading()) {
        <p class="muted" role="status">Loading what needs review…</p>
      } @else if (!review()?.supported) {
        <section class="card card--pad stack" style="gap: 6px">
          <h2 class="card__title">Nothing for bim-verify to check on this route yet</h2>
          <p class="fs-14" style="margin: 0">{{ review()?.pair ?? 'This route' }} uses the Sigma gate scripts (Ruby), which bim-verify doesn’t wrap yet. The agent still reports gaps in the Pipeline chat.</p>
        </section>
      } @else if (!review()?.hasOutputs) {
        <section class="card card--pad stack" style="gap: 6px">
          <h2 class="card__title">Nothing to review yet</h2>
          <p class="fs-14" style="margin: 0">Gaps appear here once the Semantic model stage has written the BI summary, and number checks once Validation has written the write report.</p>
        </section>
      } @else {
        @if (blockedHere()) {
          <div class="callout" role="status">
            @if (open() === 0) {
              <span><span class="strong">Everything is signed off.</span> Re-run {{ store.job()?.currentStage }} to carry on.</span>
              <button type="button" class="btn btn--md btn--primary" [disabled]="store.busy()" (click)="store.rerun()">Re-run {{ store.job()?.currentStage }}</button>
            } @else {
              <span><span class="strong">{{ store.job()?.currentStage }} is waiting for your sign-off.</span>
                {{ open() }} {{ store.job()?.currentStage === 'Validation' ? 'number check' + (open() === 1 ? '' : 's') + ' below' : 'gap' + (open() === 1 ? '' : 's') + ' below' }} still need{{ open() === 1 ? 's' : '' }} a decision; then re-run it.</span>
            }
          </div>
        }

        <section class="card" aria-labelledby="gaps-h">
          <div class="card__head">
            <h2 class="card__title" id="gaps-h" style="flex: 1">What didn’t convert</h2>
            <span class="pill" [class]="'pill ' + (openGaps() ? 'tone-warn' : 'tone-ok')">{{ openGaps() ? openGaps() + ' to sign off' : 'All signed off' }}</span>
          </div>
          <p class="fs-13 muted lede">Publishing waits until each one has a decision and a reason.</p>
          @for (g of review()!.gaps; track g.id) {
            <ng-container *ngTemplateOutlet="row; context: { $implicit: { kind: 'gaps', item: g } }" />
          } @empty {
            <p class="fs-13 muted lede">No gaps were reported.</p>
          }
        </section>

        <section class="card" aria-labelledby="par-h">
          <div class="card__head">
            <h2 class="card__title" id="par-h" style="flex: 1">Number checks</h2>
            @if (review()!.parity.length) {
              <span class="fs-13 muted">{{ passCount() }} of {{ review()!.parity.length }} match</span>
            }
          </div>
          @if (!review()!.parity.length) {
            <p class="fs-13 muted lede">No results yet. They’re written when the Validation stage runs the checks.</p>
          } @else {
            @for (r of mismatches(); track r.id) {
              <ng-container *ngTemplateOutlet="row; context: { $implicit: { kind: 'parity', item: r } }" />
            } @empty {
              <p class="fs-13 lede" style="color: var(--green-700)">Every check matches.</p>
            }
          }
        </section>
      }
    </div>

    <ng-template #row let-x>
      <div class="item" [class.item--open]="!x.item.signoff">
        <div class="item__main">
          <div class="item__title">
            @if (x.kind === 'gaps') {
              <span class="tag">{{ x.item.kind }}</span>
              @if (x.item.security) { <span class="pill tone-bad">Security · never drop silently</span> }
              @if (where(x)) { <span class="fs-13 muted">{{ where(x) }}</span> }
            } @else {
              <span class="pill tone-bad">{{ x.item.verdict }}</span>
              <span class="semibold">{{ x.item.title }}</span>
              @if (x.item.page) { <span class="fs-13 muted">{{ x.item.page }}</span> }
            }
          </div>
          <span class="fs-14">{{ x.item.detail }}</span>
          @if (x.item.signoff && editing() !== x.item.id) {
            <span class="signed">
              <span class="strong">{{ label(x.item.signoff.decision) }}</span> · {{ x.item.signoff.reason }}
              <span class="muted"> — {{ x.item.signoff.by }}</span>
              <button type="button" class="btn btn--sm" (click)="startEdit(x)">Change</button>
            </span>
          }
        </div>
        @if (!x.item.signoff || editing() === x.item.id) {
          <form class="sign" (submit)="$event.preventDefault(); save(x)">
            <fieldset class="sign__choices">
              <legend class="sr-only">Decision for {{ x.item.title || x.item.detail }}</legend>
              @for (d of decisions; track d.id) {
                <label class="choice" [title]="d.hint">
                  <input type="radio" [attr.name]="'d-' + x.item.id" [attr.value]="d.id" [checked]="draftFor(x.item.id).decision === d.id"
                    (change)="setDraft(x.item.id, { decision: d.id })" />
                  {{ d.label }}
                </label>
              }
            </fieldset>
            <label class="sr-only" [attr.for]="'r-' + x.item.id">Reason</label>
            <textarea pTextarea rows="2" [attr.id]="'r-' + x.item.id" [attr.name]="'r-' + x.item.id" placeholder="Why, and who agreed (e.g. checked with finance)"
              [value]="draftFor(x.item.id).reason" (input)="setDraft(x.item.id, { reason: $any($event.target).value })"></textarea>
            <div class="sign__actions">
              @if (editing() === x.item.id) { <button type="button" class="btn btn--sm" (click)="editing.set(null)">Cancel</button> }
              <button type="submit" class="btn btn--sm btn--primary" [disabled]="!draftFor(x.item.id).decision || !draftFor(x.item.id).reason.trim() || saving() === x.item.id">Sign off</button>
            </div>
          </form>
        }
      </div>
    </ng-template>
  `,
  styles: `
    :host { display: block; }
    .page { gap: 16px; }
    .lede { margin: 0; padding: 0 20px 12px; }
    .callout { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 12px 16px; border-radius: 12px; background: var(--yellow-100); color: #5c2c00; font-size: 14px; }
    .callout span { flex: 1 1 280px; }
    .item { display: flex; flex-wrap: wrap; gap: 12px 20px; padding: 14px 20px; border-top: 1px solid var(--grey-100); }
    .item--open { background: #fffdf5; }
    .item__main { flex: 1 1 340px; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
    .item__title { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .signed { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; font-size: 13px; padding: 6px 10px; border-radius: 8px; background: var(--green-100); color: var(--green-800, #0b4d33); }
    .signed .btn { margin-left: auto; }
    .sign { flex: 1 1 320px; display: flex; flex-direction: column; gap: 8px; }
    .sign__choices { border: 0; margin: 0; padding: 0; display: flex; flex-wrap: wrap; gap: 6px 14px; font-size: 13px; }
    .choice { display: inline-flex; align-items: center; gap: 6px; cursor: pointer; }
    .sign textarea { width: 100%; resize: vertical; }
    .sign__actions { display: flex; justify-content: flex-end; gap: 8px; }
  `,
})
export class GapReview {
  protected readonly store = inject(MigrationStore);
  private readonly api = inject(Api);
  private readonly notify = inject(Notify);
  private readonly activity = inject(ActivityStore);

  protected readonly decisions = DECISIONS;
  protected readonly review = signal<Review | null>(null);
  protected readonly loading = signal(true);
  protected readonly saving = signal<string | null>(null);
  protected readonly editing = signal<string | null>(null);
  private readonly drafts = signal<Record<string, { decision: Decision | ''; reason: string }>>({});

  protected readonly mismatches = computed(() => (this.review()?.parity ?? []).filter((r) => r.verdict !== 'PASS'));
  protected readonly passCount = computed(() => (this.review()?.parity ?? []).filter((r) => r.verdict === 'PASS').length);
  protected readonly openGaps = computed(() => (this.review()?.gaps ?? []).filter((g) => !g.signoff).length);
  /** Open items the stopped stage is waiting for: Validation waits for number checks, Publish for gaps. */
  protected readonly open = computed(() =>
    this.store.job()?.currentStage === 'Validation' ? this.mismatches().filter((r) => !r.signoff).length : this.openGaps());
  /** The migration stopped at a bim-verify gate (failed with a gate error). */
  protected readonly blockedHere = computed(() => {
    const j = this.store.job();
    return !!j && j.state === 'failed' && /gate failed/.test(j.error ?? '');
  });

  constructor() {
    // Reload when the migration changes (e.g. a stage finished and wrote new output).
    effect(() => {
      const j = this.store.job();
      const key = j ? `${j.id}|${j.updatedAt}` : '';
      untracked(() => key && void this.load(j!.id));
    });
  }

  private async load(id: string): Promise<void> {
    try {
      this.review.set(await this.api.get<Review>(`/jobs/${encodeURIComponent(id)}/review`));
    } catch (e) {
      this.notify.error('Couldn’t load what needs review', e);
    } finally {
      this.loading.set(false);
    }
  }

  protected where(x: Item): string {
    if (x.kind !== 'gaps') return '';
    return [x.item.table, x.item.page, x.item.field].filter(Boolean).join(' / ');
  }

  protected label(d: Decision): string {
    return DECISIONS.find((x) => x.id === d)?.label ?? d;
  }

  protected draftFor(id: string): { decision: Decision | ''; reason: string } {
    return this.drafts()[id] ?? { decision: '', reason: '' };
  }

  protected setDraft(id: string, patch: Partial<{ decision: Decision; reason: string }>): void {
    this.drafts.update((d) => ({ ...d, [id]: { ...this.draftFor(id), ...patch } }));
  }

  protected startEdit(x: Item): void {
    const s = x.item.signoff!;
    this.setDraft(x.item.id, { decision: s.decision, reason: s.reason });
    this.editing.set(x.item.id);
  }

  protected async save(x: Item): Promise<void> {
    const j = this.store.job();
    const d = this.draftFor(x.item.id);
    if (!j || !d.decision || !d.reason.trim()) return;
    this.saving.set(x.item.id);
    try {
      const saved = await this.api.put<Gap | ParityResult>(`/jobs/${encodeURIComponent(j.id)}/signoff`,
        { kind: x.kind, id: x.item.id, decision: d.decision, reason: d.reason.trim() });
      this.review.update((r) => r && ({
        ...r,
        gaps: x.kind === 'gaps' ? r.gaps.map((g) => (g.id === saved.id ? (saved as Gap) : g)) : r.gaps,
        parity: x.kind === 'parity' ? r.parity.map((p) => (p.id === saved.id ? (saved as ParityResult) : p)) : r.parity,
      }));
      this.editing.set(null);
      this.drafts.update(({ [x.item.id]: _, ...rest }) => rest);
      void this.activity.reload();
    } catch (e) {
      this.notify.error('Couldn’t sign it off', e);
    } finally {
      this.saving.set(null);
    }
  }
}
