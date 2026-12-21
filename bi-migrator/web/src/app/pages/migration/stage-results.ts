import { ChangeDetectionStrategy, Component, effect, inject, input, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { Api } from '../../core/api.service';
import { MigrationStore } from '../../core/migration.store';

interface ResultItem { name: string; kind: string; detail?: string; todo?: string | null; severity?: string | null; verdict?: string; tone?: string; page?: string }
interface ResultGroup { key: string; title: string; tone: string; hint: string; count: number; items: ResultItem[] }
interface StageResultsView {
  stage: string; available: boolean; note?: string;
  headline?: { label: string; value: number | string; tone: string }[];
  groups?: ResultGroup[];
  actions?: string[];
}

/** From Semantic model on: what the stage converted, what it didn't, and what to do about it. */
@Component({
  selector: 'app-stage-results',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
  template: `
    @if (view(); as v) {
      <section class="card" aria-labelledby="res-h">
        <div class="card__head">
          <h2 class="card__title" id="res-h" style="flex: 1 1 200px">What {{ v.stage }} produced</h2>
          @if (v.available) { <a class="fs-13 semibold" routerLink="../changes" style="text-decoration: none">Changes required →</a> }
        </div>
        @if (!v.available) {
          <p class="fs-13 muted pad" style="margin: 0">{{ v.note }}</p>
        } @else {
          <div class="heads">
            @for (h of v.headline; track h.label) {
              <div class="head" [class]="'head head--' + h.tone"><span class="head__v">{{ h.value }}</span><span class="fs-12">{{ h.label }}</span></div>
            }
          </div>

          @if (v.actions?.length) {
            <div class="todo">
              <span class="semibold fs-13">What to do</span>
              <ol>
                @for (a of v.actions; track a) { <li class="fs-13">{{ a }}</li> }
              </ol>
            </div>
          }

          @for (g of v.groups; track g.key) {
            @if (g.count) {
              <div class="grp">
                <button type="button" class="grp__head" [attr.aria-expanded]="isOpen(g)" (click)="toggle(g.key)">
                  <span class="dot" [class]="'dot dot--' + g.tone"></span>
                  <span class="semibold">{{ g.title }}</span>
                  <span class="pill" [class]="'pill tone-' + g.tone">{{ g.count }}</span>
                  @if (g.hint) { <span class="fs-12 muted grp__hint">{{ g.hint }}</span> }
                  <span class="fs-12 muted" style="margin-left: auto">{{ isOpen(g) ? 'Hide' : 'Show' }}</span>
                </button>
                @if (isOpen(g)) {
                  <ul class="items">
                    @for (it of g.items; track $index) {
                      <li class="item">
                        <div class="item__top">
                          <span class="semibold">{{ it.name }}</span>
                          <span class="fs-12 muted">{{ it.kind }}{{ it.page ? ' · ' + it.page : '' }}</span>
                          @if (it.verdict) { <span class="pill" [class]="'pill tone-' + (it.tone || 'idle')">{{ it.verdict }}</span> }
                          @if (it.severity === 'blocker') { <span class="pill tone-bad">blocks the build</span> }
                        </div>
                        @if (it.detail) { <span class="fs-13" style="color: var(--grey-800)">{{ it.detail }}</span> }
                        @if (it.todo) { <span class="item__do"><span class="strong">Do this:</span> {{ it.todo }}</span> }
                      </li>
                    }
                  </ul>
                }
              </div>
            }
          }
        }
      </section>
    }
  `,
  styles: `
    .pad { padding: 16px 20px; }
    .heads { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; padding: 16px 20px; }
    .head { display: flex; flex-direction: column; gap: 2px; padding: 10px 12px; border-radius: 10px; background: var(--grey-50, #f8fafc); border: 1px solid var(--grey-100); }
    .head__v { font-size: 22px; line-height: 26px; font-weight: 700; }
    .head--ok .head__v { color: var(--green-600); }
    .head--warn .head__v { color: var(--yellow-700); }
    .head--bad .head__v { color: var(--red-600); }
    .todo { margin: 0 20px 14px; padding: 10px 14px; border-radius: 10px; background: var(--blue-50); }
    .todo ol { margin: 6px 0 0; padding-left: 20px; display: flex; flex-direction: column; gap: 4px; }
    .grp { border-top: 1px solid var(--grey-100); }
    .grp__head { width: 100%; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 12px 20px; background: none; border: 0; cursor: pointer; font: inherit; color: inherit; text-align: left; }
    .grp__head:hover { background: var(--grey-50, #f8fafc); }
    .grp__hint { flex: 1 1 200px; }
    .dot { width: 10px; height: 10px; border-radius: 9999px; background: var(--grey-300); flex: none; }
    .dot--ok { background: var(--green-500); } .dot--warn { background: var(--yellow-500); } .dot--bad { background: var(--red-500); }
    .items { list-style: none; margin: 0; padding: 0 20px 12px; display: flex; flex-direction: column; gap: 8px; max-height: 480px; overflow: auto; }
    .item { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; border: 1px solid var(--grey-100); border-radius: 10px; }
    .item__top { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .item__do { font-size: 13px; padding: 6px 10px; border-radius: 8px; background: var(--blue-50); }
  `,
})
export class StageResults {
  private readonly api = inject(Api);
  private readonly store = inject(MigrationStore);
  readonly stage = input.required<string>();

  protected readonly view = signal<StageResultsView | null>(null);
  /** Groups opened or closed by hand; the rest follow the default (problems open, the rest closed). */
  private readonly opened = signal<Record<string, boolean>>({});

  constructor() {
    effect(() => {
      const stage = this.stage();
      const j = this.store.job();
      const key = j ? `${j.id}|${j.updatedAt}|${j.state}|${stage}` : '';
      untracked(() => (j && !this.store.isSample() ? void this.load(j.id, stage, key) : this.view.set(null)));
    });
  }

  private lastKey = '';
  private async load(id: string, stage: string, key: string): Promise<void> {
    if (key === this.lastKey) return;
    this.lastKey = key;
    try {
      const v = await this.api.get<StageResultsView>(`/jobs/${encodeURIComponent(id)}/results`, { stage });
      if (this.stage() === stage) this.view.set(v);
    } catch {
      /* keep what is shown */
    }
  }

  protected isOpen(g: ResultGroup): boolean {
    const o = this.opened()[g.key];
    return o ?? (g.tone === 'bad' || g.tone === 'warn');
  }
  protected toggle(key: string): void {
    const g = this.view()?.groups?.find((x) => x.key === key);
    if (g) this.opened.update((o) => ({ ...o, [key]: !this.isOpen(g) }));
  }
}
