import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { PtIcon } from '../../ui/icon';
import { MigrationStore } from '../../core/migration.store';
import { ScopeCategory, ScopeItem } from '../../core/source-data';
import { SourceUpload } from './source-upload';
import { SAMPLE_MIGRATION } from '../../core/sample-data';
import { TOOLS } from '../../core/tools';

interface Row extends ScopeItem {
  out: 'self' | 'sheet' | null;
}

/** Migration → Scope tab: untick anything the migration should skip. */
@Component({
  selector: 'app-scope',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PtIcon, SourceUpload],
  templateUrl: './scope.html',
  styleUrl: './scope.css',
})
export class Scope {
  protected readonly store = inject(MigrationStore);
  protected readonly toName = computed(() => TOOLS[this.store.job()?.to ?? SAMPLE_MIGRATION.to].name);
  protected readonly total = computed(() => this.store.scopeItems().length);

  private readonly picked = signal<ScopeCategory>('Master measures');
  /** The picked category, or the first one this app has. */
  protected readonly cat = computed<ScopeCategory>(() => {
    const cats = this.store.scopeCategories();
    return cats.includes(this.picked()) ? this.picked() : cats[0] ?? 'Master measures';
  });
  protected readonly manualOnly = signal(false);

  private readonly rows = computed<Row[]>(() => this.store.scopeItems().map((i) => ({ ...i, out: this.store.outReason(i) })));

  protected readonly cats = computed(() =>
    this.store.scopeCategories().map((c) => {
      const items = this.rows().filter((r) => r.cat === c);
      return { id: c, total: items.length, in: items.filter((r) => !r.out).length, manual: items.filter((r) => r.manual && !r.out).length };
    }),
  );

  protected readonly manualCount = computed(() => this.rows().filter((r) => r.manual && !r.out).length);
  protected readonly outCount = computed(() => this.total() - this.store.inScopeCount());

  /** Items of the chosen category, grouped by sheet for visuals. */
  protected readonly groups = computed(() => {
    let items = this.rows().filter((r) => r.cat === this.cat());
    if (this.manualOnly()) items = items.filter((r) => r.manual);
    const bySheet = new Map<string, Row[]>();
    for (const r of items) {
      const key = r.sheet ?? '';
      bySheet.set(key, [...(bySheet.get(key) ?? []), r]);
    }
    return [...bySheet.entries()].map(([sheet, list]) => ({ sheet, list, sheetOut: list.every((r) => r.out === 'sheet') }));
  });

  protected readonly visibleIds = computed(() => this.groups().flatMap((g) => g.list.filter((r) => r.out !== 'sheet').map((r) => r.id)));

  showManual(): void {
    this.manualOnly.set(true);
    const first = this.cats().find((c) => c.manual > 0);
    if (first) this.picked.set(first.id);
  }

  pick(c: ScopeCategory): void {
    this.picked.set(c);
  }
}
