import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { MigrationStore } from '../core/migration.store';

/** "Changes required" checklist, grouped Rebuild / Double-check / Set up. Used on the Report and Changes tabs. */
@Component({
  selector: 'app-changes-list',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'card', style: 'display:flex' },
  template: `
    <div class="head">
      <div class="head__row">
        <h2 class="card__title" style="flex: 1">Changes required</h2>
        <span class="fs-13 semibold muted" aria-live="polite">{{ store.doneChanges() }} of {{ store.changes().length }} done</span>
      </div>
      <span class="fs-13 muted">What still needs a person. Tick them off as you go; some tick themselves.</span>
    </div>
    @for (g of store.changeGroups(); track g.group) {
      <div class="group" role="group" [attr.aria-labelledby]="'grp-' + $index">
        <div class="group__head"><span class="eyebrow" [id]="'grp-' + $index">{{ g.group }}</span><span class="fs-12 muted">{{ g.label }}</span></div>
        @for (c of g.items; track c.id) {
          <div class="item">
            <input type="checkbox" class="checkbox" [id]="c.id" [checked]="c.done" [disabled]="c.auto" (change)="store.toggleChange(c.id)" />
            <div class="stack" style="flex: 1; min-width: 0; gap: 4px">
              <label [for]="c.id" class="item__title" [class.item__title--done]="c.done">{{ c.title }}</label>
              <span class="fs-13 muted">{{ c.detail }}</span>
              @if (c.code) { <code class="code" style="align-self: flex-start">{{ c.code }}</code> }
            </div>
            <span class="tag" style="font-size: 11px; font-weight: 600; align-self: flex-start">{{ c.tag }}</span>
          </div>
        }
      </div>
    }
  `,
  styles: `
    .head { padding: 18px 20px; border-bottom: 1px solid var(--grey-100); display: flex; flex-direction: column; gap: 4px; }
    .head__row { display: flex; align-items: center; gap: 10px; }
    .group__head { padding: 14px 20px 6px; display: flex; align-items: center; gap: 8px; }
    .item { display: flex; gap: 12px; padding: 12px 20px; border-bottom: 1px solid var(--grey-100); }
    .group:last-child .item:last-child { border-bottom: 0; }
    .item .checkbox { margin-top: 1px; }
    .item__title { font-weight: 600; color: var(--grey-900); cursor: pointer; }
    .item__title--done { text-decoration: line-through; color: var(--grey-700); }
  `,
})
export class ChangesList {
  protected readonly store = inject(MigrationStore);
}
