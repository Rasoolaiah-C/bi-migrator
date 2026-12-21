import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { filter, map } from 'rxjs';
import { PtIcon, IconName } from './icon';
import { TestLibraryStore } from '../core/test-library.store';
import { ProjectsStore } from '../core/projects.store';
import { Api } from '../core/api.service';
import { SAMPLE_MIGRATION } from '../core/sample-data';

type RailId = 'overview' | 'assistant' | 'migrations' | 'projects' | 'tests' | 'connections' | 'customize' | 'activity' | 'settings';

interface RailItem {
  id: RailId;
  label: string;
  link: string;
  icon: IconName;
  count?: number;
  countKind?: 'n' | 'w' | 'b';
}

const M = `/migrations/${SAMPLE_MIGRATION.id}`;

@Component({
  selector: 'app-rail',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, PtIcon],
  templateUrl: './rail.html',
  styleUrl: './rail.css',
})
export class Rail {
  private readonly router = inject(Router);
  private readonly library = inject(TestLibraryStore);
  private readonly projects = inject(ProjectsStore);
  protected readonly api = inject(Api);

  private readonly url = toSignal(
    this.router.events.pipe(filter((e) => e instanceof NavigationEnd), map((e) => (e as NavigationEnd).urlAfterRedirects)),
    { initialValue: this.router.url },
  );

  protected readonly active = computed<RailId>(() => {
    const url = this.url().split(/[?#]/)[0];
    // Everything inside a migration (its own Tests tab included) belongs to Migrations.
    if (url.startsWith('/migrations')) return 'migrations';
    const first = url.split('/')[1] as RailId;
    return (['assistant', 'projects', 'tests', 'connections', 'customize', 'activity', 'settings'] as RailId[]).includes(first) ? first : 'overview';
  });

  /** Real migrations once the backend answers: the newest one opens, or New migration when there are none. */
  private readonly migrations = computed(() => {
    const jobs = this.projects.jobs();
    if (!jobs) return { link: `${M}/pipeline`, count: 24 };
    const newest = [...jobs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    return { link: newest ? `/migrations/${newest.id}/pipeline` : '/migrations/new', count: jobs.length };
  });

  protected readonly items = computed<RailItem[]>(() => [
    { id: 'overview', label: 'Overview', link: '/', icon: 'grid' },
    { id: 'assistant', label: 'Assistant', link: '/assistant', icon: 'message' },
    { id: 'migrations', label: 'Migrations', link: this.migrations().link, icon: 'migrate', count: this.migrations().count, countKind: 'n' },
    { id: 'projects', label: 'Projects', link: '/projects', icon: 'folder', count: this.projects.projects().length, countKind: 'n' },
    // Reusable test library, separate from each migration's own Tests tab.
    { id: 'tests', label: 'Tests', link: '/tests', icon: 'circle-check', count: this.library.items().length, countKind: 'n' },
    { id: 'connections', label: 'Connections', link: '/connections', icon: 'database' },
    { id: 'customize', label: 'Customize', link: '/customize', icon: 'blocks' },
    { id: 'activity', label: 'Activity log', link: '/activity', icon: 'activity' },
    { id: 'settings', label: 'Settings', link: '/settings', icon: 'sliders' },
  ]);
}
