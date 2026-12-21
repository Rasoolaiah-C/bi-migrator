import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ConfirmationService } from 'primeng/api';
import { ConfirmDialog } from 'primeng/confirmdialog';
import { Dialog } from 'primeng/dialog';
import { InputText } from 'primeng/inputtext';
import { MultiSelect } from 'primeng/multiselect';
import { Select } from 'primeng/select';
import { Textarea } from 'primeng/textarea';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { PtIcon } from '../../ui/icon';
import { PtRoutePair } from '../../ui/tool-tile';
import { Notify } from '../../core/notify.service';
import { SettingsStore } from '../../core/settings.store';
import { LibKind, LibRuns, LibTest, MIGRATIONS, TestLibraryStore } from '../../core/test-library.store';
import { routeLabel } from '../../core/tools';

type Filter = 'all' | 'everywhere' | 'selected' | 'failing';

interface Draft {
  id: string;
  name: string;
  kind: LibKind;
  check: string;
  tolerance: string;
  scope: 'all' | 'selected';
  migrations: string[];
  runs: LibRuns;
}

@Component({
  selector: 'app-test-library',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, ConfirmDialog, Dialog, InputText, MultiSelect, Select, Textarea, ToggleSwitch, PtIcon, PtRoutePair],
  providers: [ConfirmationService],
  templateUrl: './test-library.html',
  styleUrl: './test-library.css',
})
export class TestLibrary {
  protected readonly store = inject(TestLibraryStore);
  protected readonly notify = inject(Notify);

  /** Starts the test agent on the migrations this test applies to; results show on each migration's Tests tab. */
  async runTest(t: LibTest): Promise<void> {
    try {
      const ids = await this.store.run(t.id);
      if (!ids) this.notify.notConnected('Run ' + t.name);
      else this.notify.success(`Running “${t.name}”`, `${ids.length} run(s) started. Results appear on each migration’s Tests tab and here when they finish.`);
    } catch (e) {
      this.notify.error(`Couldn’t run “${t.name}”`, e);
    }
  }
  private readonly confirm = inject(ConfirmationService);
  private readonly settings = inject(SettingsStore);

  protected readonly kinds: LibKind[] = ['Data', 'Look', 'Security', 'Behaviour'];
  protected readonly runsOptions: LibRuns[] = ['After publish', 'Nightly', 'Manually'];
  protected readonly migrationOptions = MIGRATIONS.map((m) => ({ value: m.id, label: `${m.name} · ${routeLabel(m.from, m.to)}` }));
  private readonly byId = new Map(MIGRATIONS.map((m) => [m.id, m]));

  protected readonly filter = signal<Filter>('all');
  protected readonly query = signal('');

  protected readonly rows = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.store.items()
      .filter((t) => {
        switch (this.filter()) {
          case 'everywhere': return t.appliesTo === 'all';
          case 'selected': return t.appliesTo !== 'all';
          case 'failing': return t.enabled && (t.last?.fail ?? 0) > 0;
          default: return true;
        }
      })
      .filter((t) => !q || `${t.name} ${t.check}`.toLowerCase().includes(q))
      .map((t) => ({
        ...t,
        count: this.store.appliedCount(t),
        applied: t.appliesTo === 'all' ? [] : t.appliesTo.map((id) => this.byId.get(id)!).filter(Boolean),
      }));
  });

  protected readonly counts = computed(() => {
    const all = this.store.items();
    return {
      all: all.length,
      everywhere: all.filter((t) => t.appliesTo === 'all').length,
      selected: all.filter((t) => t.appliesTo !== 'all').length,
      failing: this.store.failing(),
    };
  });

  /* ------------------------------------------------------- Add / edit */

  protected readonly open = signal(false);
  protected readonly isEdit = signal(false);
  protected readonly errors = signal<Record<string, string>>({});
  protected draft: Draft = this.blank();

  private blank(): Draft {
    return { id: '', name: '', kind: 'Data', check: '', tolerance: this.settings.settings().numberTolerance, scope: 'all', migrations: [], runs: 'After publish' };
  }

  add(): void {
    this.draft = this.blank();
    this.isEdit.set(false);
    this.errors.set({});
    this.open.set(true);
  }

  edit(t: LibTest): void {
    this.draft = {
      id: t.id, name: t.name, kind: t.kind, check: t.check, tolerance: t.tolerance, runs: t.runs,
      scope: t.appliesTo === 'all' ? 'all' : 'selected', migrations: t.appliesTo === 'all' ? [] : [...t.appliesTo],
    };
    this.isEdit.set(true);
    this.errors.set({});
    this.open.set(true);
  }

  async save(): Promise<void> {
    const d = this.draft;
    const er: Record<string, string> = {};
    if (!d.name.trim()) er['name'] = 'Give the test a name.';
    if (!d.check.trim()) er['check'] = 'Say what the test agent should check.';
    if (d.scope === 'selected' && !d.migrations.length) er['migrations'] = 'Pick at least one migration, or apply it to all.';
    this.errors.set(er);
    if (Object.keys(er).length) {
      queueMicrotask(() => document.getElementById(`lf-${Object.keys(er)[0]}`)?.focus());
      return;
    }
    const prev = this.store.items().find((t) => t.id === d.id);
    try {
      await this.store.save({
        id: d.id, name: d.name.trim(), kind: d.kind, check: d.check.trim(), tolerance: d.tolerance.trim() || 'exact',
        appliesTo: d.scope === 'all' ? 'all' : [...d.migrations], runs: d.runs,
        enabled: prev?.enabled ?? true, last: prev?.last ?? null,
      });
    } catch (e) {
      this.notify.error('Couldn’t save the test', e);
      return;
    }
    this.open.set(false);
    this.notify.success(this.isEdit() ? `Saved “${d.name.trim()}”` : `Added “${d.name.trim()}” to the library`,
      d.scope === 'all' ? 'It applies to every migration.' : `It applies to ${d.migrations.length} migration${d.migrations.length === 1 ? '' : 's'}.`);
  }

  toggle(t: LibTest, on: boolean): void {
    this.store.setEnabled(t.id, on).catch((e) => this.notify.error(`Couldn’t switch ${on ? 'on' : 'off'} “${t.name}”`, e));
  }

  remove(t: LibTest): void {
    this.confirm.confirm({
      header: `Remove “${t.name}”?`,
      message: `It stops running in the ${this.store.appliedCount(t)} migration${this.store.appliedCount(t) === 1 ? '' : 's'} it applies to. Past results are kept in each migration.`,
      acceptLabel: 'Remove',
      rejectLabel: 'Cancel',
      acceptButtonStyleClass: 'btn btn--md btn--danger',
      rejectButtonStyleClass: 'btn btn--md',
      accept: () =>
        this.store.remove(t.id).then(
          () => this.notify.success(`Removed “${t.name}”`),
          (e) => this.notify.error('Couldn’t remove the test', e),
        ),
    });
  }
}
