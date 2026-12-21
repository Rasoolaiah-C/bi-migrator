import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ActivityFeed } from '../../ui/activity-feed';
import { MigrationStore } from '../../core/migration.store';

/** Left menu → Activity log: everything that happened in the workspace. */
@Component({
  selector: 'app-activity-log',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ActivityFeed],
  template: `
    <header class="topbar"><div class="crumbs">Workspace / <span class="here">Activity log</span></div></header>
    <div class="page" style="max-width: 1040px">
      <div class="stack" style="gap: 6px">
        <h1 class="page-title">Activity log</h1>
        <p class="page-lede">Who did what, across every migration: gate decisions, agent changes, runs, tests and setup. Kept on this computer.</p>
      </div>
      <app-activity-feed />
    </div>
  `,
})
export class ActivityLog {}

/** Migration → Activity tab: the same feed, for one migration. */
@Component({
  selector: 'app-migration-activity',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ActivityFeed],
  template: `<div class="page page--wide" style="max-width: 1040px"><app-activity-feed [job]="store.jobId()" /></div>`,
})
export class MigrationActivity {
  protected readonly store = inject(MigrationStore);
}
