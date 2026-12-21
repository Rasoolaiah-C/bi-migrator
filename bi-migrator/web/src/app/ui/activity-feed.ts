import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PtIcon, IconName } from './icon';
import { ActivityEvent, ActivityStore, ActivityType, ActorKind, TYPE_LABEL } from '../core/activity.store';
import { downloadText } from '../core/notify.service';
import { SAMPLE_MIGRATION } from '../core/sample-data';
import { Api } from '../core/api.service';
import { SettingsStore } from '../core/settings.store';

const TYPE_ICON: Record<ActivityType, IconName> = {
  approval: 'list-checks', agent: 'message', run: 'refresh', publish: 'upload', test: 'circle-check', change: 'pencil', setup: 'sliders',
};

/** Local calendar date as YYYY-MM-DD. */
const isoDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Spreadsheet apps run cells that start with these as formulas; prefix them so they stay text. */
const csvCell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;

/**
 * Activity feed, grouped by day. With `job` set it shows one migration (its Activity tab);
 * without, the whole workspace (Activity log page).
 */
@Component({
  selector: 'app-activity-feed',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, PtIcon],
  templateUrl: './activity-feed.html',
  styleUrl: './activity-feed.css',
})
export class ActivityFeed {
  private readonly store = inject(ActivityStore);
  /** With the backend, every migration has a page; without it, only the sample. */
  protected readonly api = inject(Api);
  private readonly settings = inject(SettingsStore);

  /** Limit to one migration. */
  readonly job = input<string>();

  protected readonly sampleJob = SAMPLE_MIGRATION.id;
  protected readonly typeLabel = TYPE_LABEL;
  protected readonly typeIcon = TYPE_ICON;

  protected readonly query = signal('');
  protected readonly type = signal<ActivityType | 'all'>('all');
  protected readonly actor = signal<ActorKind | 'all'>('all');

  /** Ticks every 30 s so "4m ago" stays true. */
  private readonly now = signal(Date.now());

  constructor() {
    const t = setInterval(() => this.now.set(Date.now()), 30_000);
    inject(DestroyRef).onDestroy(() => clearInterval(t));
  }

  private readonly scoped = computed(() => this.store.events().filter((e) => !this.job() || e.job === this.job()));

  protected readonly types = computed(() => {
    const present = new Set(this.scoped().map((e) => e.type));
    return (Object.keys(TYPE_LABEL) as ActivityType[]).filter((t) => present.has(t)).map((t) => ({ id: t, label: TYPE_LABEL[t], n: this.scoped().filter((e) => e.type === t).length }));
  });

  protected readonly filtered = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.scoped().filter((e) =>
      (this.type() === 'all' || e.type === this.type()) &&
      (this.actor() === 'all' || e.actor.kind === this.actor()) &&
      (!q || `${e.actor.name} ${e.text} ${e.migration ?? ''} ${e.detail ?? ''}`.toLowerCase().includes(q)),
    );
  });

  protected readonly groups = computed(() => {
    const now = new Date(this.now());
    const dayKey = (d: Date) => d.toDateString();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    const out: { label: string; events: (ActivityEvent & { when: string; iso: string })[] }[] = [];
    for (const e of this.filtered()) {
      const label = dayKey(e.at) === dayKey(now) ? 'Today' : dayKey(e.at) === dayKey(yesterday) ? 'Yesterday'
        : this.settings.settings().dateFormat === 'iso' ? isoDate(e.at)
        : e.at.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
      let g = out.find((x) => x.label === label);
      if (!g) out.push((g = { label, events: [] }));
      g.events.push({ ...e, when: this.when(e.at, now), iso: e.at.toISOString() });
    }
    return out;
  });

  private when(at: Date, now: Date): string {
    const min = Math.round((now.getTime() - at.getTime()) / 60_000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min}m ago`;
    return at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }

  exportCsv(): void {
    const rows = [['Time', 'Who', 'Kind', 'Type', 'Migration', 'What', 'Detail']];
    for (const e of this.filtered()) {
      rows.push([e.at.toISOString(), e.actor.name, e.actor.kind, TYPE_LABEL[e.type], e.migration ?? '', e.text, e.detail ?? '']);
    }
    const name = this.job() ? `activity-${this.job()}.csv` : 'activity-log.csv';
    downloadText(name, rows.map((r) => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
  }
}
