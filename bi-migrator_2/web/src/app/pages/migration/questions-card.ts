import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Textarea } from 'primeng/textarea';
import { Api } from '../../core/api.service';
import { MigrationStore } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';

interface Question { id: string; question: string; blocking: boolean; answer: string | null; by: string | null; at: string | null; answeredIn: 'app' | 'summary' | null }
interface QuestionsView { questions: Question[]; open: number; blockingOpen: number; placeholderAnswer: string }

/**
 * The BI summary's open questions, answered here. Answers are kept with the migration and given to
 * every later stage's agent, so re-running the stage that stopped is enough.
 */
@Component({
  selector: 'app-questions-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, Textarea],
  template: `
    @if (view(); as v) {
      @if (v.questions.length) {
        <section class="card qs" [class.qs--blocking]="v.blockingOpen" aria-labelledby="qs-h">
          <div class="card__head">
            <div class="stack" style="flex: 1 1 260px; gap: 2px">
              <h2 class="card__title" id="qs-h">Questions for you</h2>
              <span class="fs-13 muted">From the BI summary. Your answers go to the agent on the next run, so re-running the stage that stopped is enough.</span>
            </div>
            @if (v.blockingOpen) { <span class="pill tone-bad">{{ v.blockingOpen }} blocking</span> }
            <span class="pill" [class.tone-warn]="v.open" [class.tone-ok]="!v.open">{{ v.open ? v.open + ' to answer' : 'All answered' }}</span>
          </div>

          @for (q of v.questions; track q.id; let i = $index) {
            <div class="q" [class.q--done]="!!q.answer">
              <div class="q__top">
                <span class="q__n">{{ i + 1 }}</span>
                <span class="q__text">{{ q.question }}</span>
                @if (q.blocking && !q.answer) { <span class="pill tone-bad">blocks the build</span> }
                @if (q.answer) { <span class="pill tone-ok">answered</span> }
              </div>
              <label class="sr-only" [for]="'qa-' + q.id">Your answer</label>
              <textarea pTextarea [id]="'qa-' + q.id" rows="2" [ngModel]="drafts()[q.id] ?? q.answer ?? ''" (ngModelChange)="setDraft(q.id, $event)"
                [placeholder]="q.blocking ? 'Your answer (or use a placeholder for now)' : 'Your answer'"></textarea>
              <div class="q__actions">
                @if (q.answer && q.by) { <span class="fs-12 muted" style="flex: 1">Answered by {{ q.by }}{{ q.answeredIn === 'summary' ? ' (in the summary)' : '' }}</span> } @else { <span style="flex: 1"></span> }
                @if (q.blocking && !q.answer) {
                  <button type="button" class="btn btn--sm" [disabled]="saving() === q.id" (click)="save(q, v.placeholderAnswer)">Not decided: use a placeholder</button>
                }
                <button type="button" class="btn btn--sm btn--primary" [disabled]="saving() === q.id || !changed(q)" (click)="save(q)">{{ saving() === q.id ? 'Saving…' : q.answer ? 'Update answer' : 'Save answer' }}</button>
              </div>
            </div>
          }

          <div class="qs__run">
            <span class="fs-13" style="flex: 1 1 240px">{{ v.open ? 'Answer what you can; unanswered blocking questions still stop the build.' : 'Ready: run again so the agent uses your answers.' }}</span>
            <button type="button" class="btn btn--md" [disabled]="!canRun()" (click)="rerunSummary()">Update the summary (re-run BI summary)</button>
            <button type="button" class="btn btn--md btn--primary" [disabled]="!canRun()" (click)="rerunCurrent()">Re-run {{ store.currentStage().name }} with these answers</button>
          </div>
        </section>
      }
    }
  `,
  styles: `
    .qs--blocking { border: 2px solid var(--red-300, #fca5a5); }
    .q { display: flex; flex-direction: column; gap: 8px; padding: 14px 20px; border-top: 1px solid var(--grey-100); }
    .q--done { background: var(--grey-50, #f8fafc); }
    .q__top { display: flex; gap: 10px; align-items: flex-start; flex-wrap: wrap; }
    .q__n { width: 24px; height: 24px; flex: none; border-radius: 8px; background: var(--blue-100); color: var(--blue-800); font-weight: 700; font-size: 12px;
      display: inline-flex; align-items: center; justify-content: center; }
    .q__text { flex: 1 1 300px; font-size: 14px; font-weight: 600; }
    .q textarea { width: 100%; resize: vertical; }
    .q__actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
    .qs__run { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 14px 20px; border-top: 1px solid var(--grey-100); background: var(--blue-50); }
  `,
})
export class QuestionsCard {
  private readonly api = inject(Api);
  private readonly notify = inject(Notify);
  protected readonly store = inject(MigrationStore);

  protected readonly view = signal<QuestionsView | null>(null);
  protected readonly drafts = signal<Record<string, string>>({});
  protected readonly saving = signal<string | null>(null);

  constructor() {
    effect(() => {
      const j = this.store.job();
      const key = j ? `${j.id}|${j.updatedAt}|${j.state}` : '';
      untracked(() => (j && !this.store.isSample() ? void this.load(j.id, key) : this.view.set(null)));
    });
  }

  private lastKey = '';
  private async load(id: string, key: string): Promise<void> {
    if (key === this.lastKey) return;
    this.lastKey = key;
    try {
      const v = await this.api.get<QuestionsView>(`/jobs/${encodeURIComponent(id)}/questions`);
      if (this.store.jobId() === id) this.view.set(v);
    } catch {
      /* keep what is shown */
    }
  }

  protected setDraft(id: string, text: string): void {
    this.drafts.update((d) => ({ ...d, [id]: text }));
  }
  protected changed(q: Question): boolean {
    const d = this.drafts()[q.id];
    return d !== undefined && d.trim() !== (q.answer ?? '').trim();
  }

  async save(q: Question, text?: string): Promise<void> {
    const j = this.store.job();
    if (!j) return;
    const answer = (text ?? this.drafts()[q.id] ?? '').trim();
    this.saving.set(q.id);
    try {
      const saved = await this.api.put<Question>(`/jobs/${encodeURIComponent(j.id)}/questions/${encodeURIComponent(q.id)}`, { answer });
      this.view.update((v) => v && {
        ...v,
        questions: v.questions.map((x) => (x.id === q.id ? saved : x)),
        open: v.questions.filter((x) => !(x.id === q.id ? saved.answer : x.answer)).length,
        blockingOpen: v.questions.filter((x) => x.blocking && !(x.id === q.id ? saved.answer : x.answer)).length,
      });
      this.drafts.update((d) => { const n = { ...d }; delete n[q.id]; return n; });
    } catch (e) {
      this.notify.error('Couldn’t save the answer', e);
    } finally {
      this.saving.set(null);
    }
  }

  protected readonly canRun = computed(() => {
    const p = this.store.phase();
    return !this.store.busy() && p !== 'running' && p !== 'draft';
  });

  protected rerunCurrent(): void {
    this.store.rerun('Use the answers to the open questions given in BI Migrator.');
  }
  protected rerunSummary(): void {
    this.store.rerunFrom('BI summary', 'Record the reviewer’s answers to the open questions in the summary and apply them.');
  }
}
