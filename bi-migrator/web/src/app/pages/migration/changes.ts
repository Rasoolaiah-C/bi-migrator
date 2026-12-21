import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { ChangesList } from '../../ui/changes-list';
import { MigrationStore } from '../../core/migration.store';
import { GapReview } from './gap-review';

/** The sample's checklist, or, for a live migration, the gaps and parity differences to sign off. */
@Component({
  selector: 'app-changes',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ChangesList, GapReview],
  template: `
    @if (store.isSample()) {
      <div class="page page--wide" style="max-width: 960px"><app-changes-list /></div>
    } @else {
      <app-gap-review />
    }
  `,
})
export class Changes {
  protected readonly store = inject(MigrationStore);
}
