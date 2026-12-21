import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { InputText } from 'primeng/inputtext';
import { Textarea } from 'primeng/textarea';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { PtIcon } from '../../ui/icon';
import { PtToolTile } from '../../ui/tool-tile';
import { MigrationStore } from '../../core/migration.store';
import { Notify, downloadText } from '../../core/notify.service';
import {
  ASSERTIONS, ItemType, PAIRED_ITEMS, RUN_EXPLANATION, RUN_ROWS, SAMPLE_MIGRATION, SCRIPT_FILES,
  SOURCE_ASK, SOURCE_STEPS, TARGET_ASK, TARGET_STEPS, TEST_SUITE,
} from '../../core/sample-data';
import { TOOLS } from '../../core/tools';
import { TestsLive } from './tests-live';

type TypeFilter = 'all' | ItemType;

const CHANGE_TITLE = 'November totals differ: Order Date time zone';

@Component({
  selector: 'app-tests',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, RouterLink, InputText, Textarea, ToggleSwitch, PtIcon, PtToolTile, TestsLive],
  templateUrl: './tests.html',
  styleUrl: './tests.css',
})
export class Tests {
  private readonly store = inject(MigrationStore);
  /** A real migration gets the live Tests tab; the sample keeps its designed walkthrough. */
  protected readonly liveMode = computed(() => this.store.live() && !this.store.isSample());
  protected readonly notify = inject(Notify);

  protected readonly m = SAMPLE_MIGRATION;
  protected readonly fromName = TOOLS[SAMPLE_MIGRATION.from].name;
  protected readonly toName = TOOLS[SAMPLE_MIGRATION.to].name;

  /* ---- Suite (left column) */
  protected readonly suite = TEST_SUITE;
  protected readonly selected = signal('t1');
  protected readonly selectedTest = computed(() => TEST_SUITE.find((t) => t.id === this.selected())!);
  /** Only the first test has full sample detail in the design. */
  protected readonly hasDetail = computed(() => this.selected() === 't1');
  protected testName = TEST_SUITE[0].name;

  /* ---- 1. Pick items */
  protected readonly type = signal<TypeFilter>('all');
  protected readonly types: { id: TypeFilter; label: string }[] = [
    { id: 'all', label: `All ${PAIRED_ITEMS.length}` },
    { id: 'Filter', label: 'Filters' }, { id: 'Parameter', label: 'Parameters' }, { id: 'Bookmark', label: 'Bookmarks' },
    { id: 'Visual', label: 'Visuals' }, { id: 'Page', label: 'Pages' }, { id: 'State', label: 'Alternate states' },
  ];
  protected readonly sel = signal<Record<string, boolean>>({ i1: true, i2: true, i5: true });
  protected readonly selCount = computed(() => Object.values(this.sel()).filter(Boolean).length);
  protected readonly items = computed(() => PAIRED_ITEMS.filter((i) => this.type() === 'all' || i.type === this.type()));

  toggleItem(id: string): void {
    this.sel.update((s) => ({ ...s, [id]: !s[id] }));
  }

  /* ---- 2. Steps on each side */
  protected readonly mirror = signal(true);
  protected srcAsk = SOURCE_ASK;
  protected dstAsk = TARGET_ASK;
  protected readonly sourceSteps = SOURCE_STEPS;
  protected readonly targetSteps = TARGET_STEPS;

  /* ---- 3. Assertions */
  protected readonly asserts = ASSERTIONS;

  /* ---- 4. Script */
  protected readonly files = SCRIPT_FILES;
  protected readonly file = signal(0);

  downloadScript(): void {
    const f = SCRIPT_FILES[this.file()];
    downloadText(f.name, f.code, 'text/typescript');
  }

  /* ---- 5. Last run */
  protected readonly rows = RUN_ROWS;
  protected readonly explanation = RUN_EXPLANATION;
  protected readonly shots = [
    { caption: `${TOOLS[SAMPLE_MIGRATION.from].name} · after step 6`, aria: 'Source chart screenshot, six monthly bars', bars: [42, 55, 48, 63, 70, 81], diff: -1 },
    { caption: `${TOOLS[SAMPLE_MIGRATION.to].name} · after step 6 · November highlighted`, aria: 'Target chart screenshot, November bar shorter', bars: [42, 55, 48, 63, 70, 76], diff: 5 },
  ];
  protected readonly added = computed(() => this.store.hasChange(CHANGE_TITLE));

  addToChanges(): void {
    if (this.added()) return;
    this.store.addChange({ group: 'Double-check', title: CHANGE_TITLE, detail: RUN_EXPLANATION, tag: 'Test' });
    this.notify.success('Added to Changes required', CHANGE_TITLE);
  }
}
