import { ChangeDetectionStrategy, Component, computed, effect, inject, input, model, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api } from '../core/api.service';
import { ConnectionsStore } from '../core/connections.store';
import { PtIcon } from './icon';

/** A report in a source connection (Qlik app, Tableau workbook, Looker or Metabase dashboard). */
export interface SourceItem { id: string; name: string; kind: string; folder: string | null; updatedAt: string | null }

/**
 * Lists the reports in a saved source connection and lets the person tick the ones to migrate.
 * Each ticked report becomes its own migration.
 */
@Component({
  selector: 'pt-report-picker',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, PtIcon],
  template: `
    <div class="rp">
      <div class="rp__bar">
        <label class="sr-only" for="rp-q">Search reports</label>
        <input id="rp-q" class="rp__q" type="search" placeholder="Search by name or folder" [ngModel]="query()" (ngModelChange)="query.set($event)" [disabled]="state() !== 'ready'" />
        <button type="button" class="btn btn--sm" (click)="load()" [disabled]="state() === 'loading'" aria-label="Load the list again"><pt-icon icon="refresh" [size]="14" /></button>
      </div>
      @switch (state()) {
        @case ('loading') { <p class="fs-13 muted rp__msg" role="status">Loading the reports from {{ connectionName() || 'the connection' }}…</p> }
        @case ('error') { <p class="fs-13 rp__msg" style="color: var(--red-600)" role="alert">{{ error() }}</p> }
        @case ('idle') { <p class="fs-13 muted rp__msg">Pick a connection to see its reports.</p> }
        @default {
          <div class="rp__head fs-12">
            <label class="rp__all"><input type="checkbox" [checked]="allShownPicked()" [indeterminate]="someShownPicked()" (change)="toggleShown($any($event.target).checked)" />
              {{ shown().length === items().length ? 'All' : 'All shown' }} ({{ shown().length }})</label>
            <span class="muted">{{ selected().length }} selected{{ truncated() ? ' · first 2,000 listed' : '' }}</span>
          </div>
          <ul class="rp__list" role="list" [attr.aria-label]="'Reports in ' + connectionName()">
            @for (g of groups(); track g.folder) {
              <li class="rp__folder fs-12 semibold muted">{{ g.folder }}</li>
              @for (it of g.items; track it.id) {
                <li>
                  <label class="rp__item">
                    <input type="checkbox" [checked]="isPicked(it)" (change)="toggle(it, $any($event.target).checked)" />
                    <span class="rp__name">{{ it.name }}</span>
                    @if (it.updatedAt) { <span class="fs-12 muted">{{ it.updatedAt.slice(0, 10) }}</span> }
                  </label>
                </li>
              }
            } @empty {
              <li class="fs-13 muted rp__msg">{{ items().length ? 'Nothing matches the search.' : 'The connection has no reports the sign-in can see.' }}</li>
            }
          </ul>
        }
      }
    </div>
  `,
  styles: `
    .rp { display: flex; flex-direction: column; gap: 8px; }
    .rp__bar { display: flex; gap: 6px; }
    .rp__q { flex: 1; height: 36px; border: 1px solid var(--grey-200); border-radius: 8px; padding: 0 10px; font: inherit; font-size: 13px; min-width: 0; }
    .rp__head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .rp__all { display: inline-flex; gap: 6px; align-items: center; cursor: pointer; }
    .rp__list { list-style: none; margin: 0; padding: 0; max-height: 280px; overflow: auto; border: 1px solid var(--grey-100); border-radius: 8px; }
    .rp__folder { padding: 8px 10px 4px; position: sticky; top: 0; background: var(--grey-50, #fafafa); }
    .rp__item { display: flex; gap: 8px; align-items: center; padding: 6px 10px; cursor: pointer; font-size: 13px; }
    .rp__item:hover { background: var(--grey-50, #fafafa); }
    .rp__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .rp__msg { margin: 0; padding: 8px 2px; }
  `,
})
export class PtReportPicker {
  private readonly api = inject(Api);

  /** The saved connection to list (its id). */
  readonly connectionId = input<string | null>(null);
  readonly connectionName = input<string>('');
  /** The reports ticked so far. */
  readonly selected = model<SourceItem[]>([]);

  protected readonly state = signal<'idle' | 'loading' | 'ready' | 'error'>('idle');
  protected readonly error = signal('');
  protected readonly items = signal<SourceItem[]>([]);
  protected readonly truncated = signal(false);
  protected readonly query = signal('');

  private readonly connections = inject(ConnectionsStore);

  constructor() {
    effect(() => {
      // Only real connections can be listed (the offline sample's ids don't exist in the backend).
      const id = this.connections.fromBackend() ? this.connectionId() : null;
      untracked(() => {
        this.selected.set([]);
        this.query.set('');
        if (id) void this.load(); else { this.items.set([]); this.state.set('idle'); }
      });
    });
  }

  async load(): Promise<void> {
    const id = this.connectionId();
    if (!id || !this.connections.fromBackend()) return;
    this.state.set('loading');
    try {
      const r = await this.api.get<{ items: SourceItem[]; truncated: boolean }>(`/data-sources/${encodeURIComponent(id)}/items`);
      if (this.connectionId() !== id) return;
      this.items.set(r.items);
      this.truncated.set(r.truncated);
      this.state.set('ready');
    } catch (e) {
      this.error.set(e instanceof Error ? e.message : String(e));
      this.state.set('error');
    }
  }

  protected readonly shown = computed(() => {
    const q = this.query().trim().toLowerCase();
    return q ? this.items().filter((i) => `${i.name} ${i.folder ?? ''}`.toLowerCase().includes(q)) : this.items();
  });

  protected readonly groups = computed(() => {
    const m = new Map<string, SourceItem[]>();
    for (const it of this.shown()) {
      const k = it.folder || 'No folder';
      (m.get(k) ?? m.set(k, []).get(k)!).push(it);
    }
    return [...m.entries()].map(([folder, items]) => ({ folder, items }));
  });

  private readonly pickedIds = computed(() => new Set(this.selected().map((s) => s.id)));
  protected isPicked(it: SourceItem): boolean { return this.pickedIds().has(it.id); }
  protected readonly allShownPicked = computed(() => this.shown().length > 0 && this.shown().every((i) => this.pickedIds().has(i.id)));
  protected readonly someShownPicked = computed(() => !this.allShownPicked() && this.shown().some((i) => this.pickedIds().has(i.id)));

  protected toggle(it: SourceItem, on: boolean): void {
    this.selected.update((l) => (on ? (l.some((x) => x.id === it.id) ? l : [...l, it]) : l.filter((x) => x.id !== it.id)));
  }

  protected toggleShown(on: boolean): void {
    const shown = new Set(this.shown().map((i) => i.id));
    this.selected.update((l) => (on ? [...l.filter((x) => !shown.has(x.id)), ...this.shown()] : l.filter((x) => !shown.has(x.id))));
  }
}
