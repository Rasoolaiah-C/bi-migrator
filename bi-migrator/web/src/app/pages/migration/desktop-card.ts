import { ChangeDetectionStrategy, Component, effect, inject, signal, untracked } from '@angular/core';
import { Api, relativeWhen } from '../../core/api.service';
import { ApiJob, MigrationStore } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';

interface Source { id?: string; type?: string; host?: string; port?: string | number; database?: string; schema?: string; warehouse?: string; path?: string; auth?: string; note?: string }
interface DesktopView {
  applies: boolean; pbip?: string | null; pbipName?: string | null; sources?: Source[];
  connected?: { by: string; at: string; pbip: string } | null; built?: boolean; stage?: string; state?: string;
}

/**
 * Power BI only: between building the project and modeling it. The reviewer opens the project in
 * Power BI Desktop, signs in to the actual source with Desktop's own sign-in, refreshes, and confirms.
 * Then the Power BI Modeling MCP builds relationships, measures and the rest in the open model.
 */
@Component({
  selector: 'app-desktop-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (view(); as v) {
      @if (v.applies && v.built) {
        <section class="card dk" [class.dk--todo]="!v.connected" aria-labelledby="dk-h">
          <div class="card__head">
            <div class="stack" style="flex: 1 1 260px; gap: 2px">
              <h2 class="card__title" id="dk-h">Connect in Power BI Desktop</h2>
              <span class="fs-13 muted">Semantic model built the model offline, pointing at your actual source. Sign in once in Power BI Desktop; then the Power BI Modeling MCP finishes the model in it (relationships, measures, security). BI Migrator never sees your password or your data.</span>
            </div>
            <span class="pill" [class.tone-ok]="!!v.connected" [class.tone-warn]="!v.connected">{{ v.connected ? 'Connected' : 'Your turn' }}</span>
          </div>
          <ol class="steps">
            <li>
              <div class="semibold">Open the project in Power BI Desktop</div>
              <div class="fs-12 muted mono">{{ v.pbipName }}</div>
              <button type="button" class="btn btn--sm" [disabled]="opening()" (click)="open()">{{ opening() ? 'Opening…' : 'Open in Power BI Desktop' }}</button>
            </li>
            <li>
              <div class="semibold">Sign in to the source when Power BI asks</div>
              @for (s of v.sources ?? []; track $index) {
                <div class="src">
                  <span class="semibold fs-13">{{ s.type || 'Source' }}</span>
                  <span class="fs-13 mono">{{ where(s) }}</span>
                  @if (s.auth) { <span class="fs-12 muted">sign in with: {{ s.auth }}</span> }
                  @if (s.note) { <span class="fs-12 muted">{{ s.note }}</span> }
                </div>
              } @empty {
                <div class="fs-13 muted">The summary lists no data sources; Power BI asks for whatever the queries use.</div>
              }
              <div class="fs-12 muted">In Power BI Desktop: Home → Refresh. When the credentials window opens, pick the sign-in method shown above and sign in (or Transform data → Data source settings → Edit permissions).</div>
            </li>
            <li>
              <div class="semibold">Refresh until the tables load, then confirm</div>
              @if (v.connected) {
                <div class="fs-13">Confirmed by {{ v.connected.by }} {{ when(v.connected.at) }}.</div>
              } @else {
                <button type="button" class="btn btn--md btn--primary" [disabled]="confirming() || running()" (click)="confirm()">{{ confirming() ? 'Starting…' : 'I’m connected: finish the model' }}</button>
              }
            </li>
            @if (v.connected) {
              <li>
                <div class="semibold">The model is finished in the open file</div>
                @if (v.stage === 'Semantic model' && (v.state === 'running' || v.state === 'queued')) {
                  <div class="fs-13 muted">The Power BI Modeling MCP is adding the relationships, measures and the rest…</div>
                } @else {
                  <div class="fs-13">BI Migrator copies the finished model into the project, so there's nothing to save: <strong>close Power BI Desktop without saving</strong>, and open the project again once the pages are built.</div>
                }
              </li>
            }
          </ol>
        </section>
      }
    }
  `,
  styles: `
    .dk--todo { border: 2px solid var(--yellow-500, #eab308); }
    .steps { margin: 0; padding: 4px 20px 16px 40px; display: flex; flex-direction: column; gap: 14px; }
    .steps li { display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
    .src { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; padding: 6px 10px; border-radius: 8px; background: var(--grey-50, #f8fafc); border: 1px solid var(--grey-100); }
  `,
})
export class DesktopCard {
  private readonly api = inject(Api);
  private readonly notify = inject(Notify);
  private readonly store = inject(MigrationStore);

  protected readonly view = signal<DesktopView | null>(null);
  protected readonly opening = signal(false);
  protected readonly confirming = signal(false);
  protected readonly running = () => this.store.phase() === 'running';

  constructor() {
    effect(() => {
      const j = this.store.job();
      const key = j ? `${j.id}|${j.updatedAt}|${j.state}|${j.currentStage}` : '';
      untracked(() => (j && !this.store.isSample() && (j.to === 'pb' || j.to === 'fb') ? void this.load(j.id, key) : this.view.set(null)));
    });
  }

  private lastKey = '';
  private async load(id: string, key: string): Promise<void> {
    if (key === this.lastKey) return;
    this.lastKey = key;
    try {
      const v = await this.api.get<DesktopView>(`/jobs/${encodeURIComponent(id)}/desktop`);
      if (this.store.jobId() === id) this.view.set(v);
    } catch {
      /* keep what is shown */
    }
  }

  protected where(s: Source): string {
    return [s.host && (s.port ? `${s.host}:${s.port}` : s.host), s.warehouse && `warehouse ${s.warehouse}`, s.database, s.schema, s.path]
      .filter(Boolean).join(' · ') || 'location not known yet (see Questions for you)';
  }
  protected when(iso: string): string { return relativeWhen(iso); }

  async open(): Promise<void> {
    const j = this.store.job();
    if (!j) return;
    this.opening.set(true);
    try {
      await this.api.post(`/jobs/${encodeURIComponent(j.id)}/desktop/open`, {});
      this.notify.info('Opening Power BI Desktop', 'It can take a minute. Then refresh and sign in to the source when asked.');
    } catch (e) {
      this.notify.error('Couldn’t open Power BI Desktop', e);
    } finally {
      this.opening.set(false);
    }
  }

  async confirm(): Promise<void> {
    const j = this.store.job();
    if (!j) return;
    this.confirming.set(true);
    try {
      const next = await this.api.post<ApiJob>(`/jobs/${encodeURIComponent(j.id)}/desktop/connected`, {});
      this.store.job.set(next);
      void this.store.open(j.id);
      this.notify.success('Connected', next.state === 'queued' || next.state === 'running'
        ? 'The Power BI Modeling MCP is now finishing the model in the open project.' : 'Recorded. Re-run Semantic model to finish the model.');
    } catch (e) {
      this.notify.error('Couldn’t record the connection', e);
    } finally {
      this.confirming.set(false);
    }
  }
}
