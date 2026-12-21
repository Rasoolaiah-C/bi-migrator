import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Api } from '../../core/api.service';
import { MigrationStore } from '../../core/migration.store';
import { Notify } from '../../core/notify.service';
import { PtIcon } from '../../ui/icon';

interface Option { id: string; label: string; recommended?: boolean; action?: string; needsText?: string }
interface Question {
  id: string; question: string; blocking: boolean; kind: 'needed' | 'assumption'; options: Option[];
  optionId: string | null; answer: string | null; by: string | null; at: string | null;
}
interface QuestionsView { questions: Question[]; open: number; blockingOpen: number }

/**
 * The summary's questions as a chat: each one a message with answer options (one recommended), answered with a
 * click. "Other…" takes your own words. Options can act: "Download the files" copies the source's data files
 * to a local folder. Once every question that blocks the build is answered, a stopped run carries on by itself.
 */
@Component({
  selector: 'app-thread-questions',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, PtIcon],
  template: `
    @if (view(); as v) {
      @if (v.questions.length) {
        <div class="tq">
          <div class="msg msg--bot">
            <span class="msg__who" aria-hidden="true"><pt-icon icon="zap" [size]="14" /></span>
            <div class="msg__body">
              @if (v.open) {
                {{ v.questions.length }} question{{ v.questions.length === 1 ? '' : 's' }} before I build: {{ v.blockingOpen ? v.blockingOpen + ' needed to build, ' : '' }}the rest are assumptions to confirm. Pick an answer; the recommended one is what I'd do.
              } @else {
                All {{ v.questions.length }} question{{ v.questions.length === 1 ? '' : 's' }} answered.
              }
              @if (recommendable() && v.open) {
                <div class="opts"><button type="button" class="opt opt--ghost" [disabled]="!!busy()" (click)="useRecommended()">
                  {{ busy() === '*' ? 'Answering…' : 'Use recommended for the rest' }}</button></div>
              }
            </div>
          </div>

          @for (q of v.questions; track q.id; let i = $index) {
            <div class="msg msg--bot">
              <span class="msg__who" aria-hidden="true"><pt-icon icon="zap" [size]="14" /></span>
              <div class="msg__body">
                <span class="msg__tag" [class.msg__tag--need]="q.blocking">{{ q.blocking ? 'Needed to build' : 'Assumption to confirm' }} · {{ i + 1 }} of {{ v.questions.length }}</span>
                <span>{{ q.question }}</span>
                @if (!q.answer || editing() === q.id) {
                  <div class="opts" role="group" [attr.aria-label]="'Answers to question ' + (i + 1)">
                    @for (o of q.options; track o.id) {
                      <button type="button" class="opt" [class.opt--rec]="o.recommended" [disabled]="!!busy()" (click)="pick(q, o)">
                        {{ busy() === q.id + o.id ? (o.action === 'download_datafiles' ? 'Downloading…' : 'Saving…') : o.label }}@if (o.recommended) { <span class="opt__rec">recommended</span> }
                      </button>
                    }
                    <button type="button" class="opt opt--ghost" [disabled]="!!busy()" (click)="typing.set({ q: q.id, o: null, label: 'Your answer' })">Other…</button>
                  </div>
                  @if (typing()?.q === q.id) {
                    <form class="other" (submit)="$event.preventDefault(); sendTyped(q)">
                      <label class="sr-only" [for]="'qt-' + q.id">{{ typing()!.label }}</label>
                      <input [id]="'qt-' + q.id" type="text" [placeholder]="typing()!.label" [ngModel]="typed()" (ngModelChange)="typed.set($event)" name="typed" />
                      <button type="submit" class="btn btn--sm btn--primary" [disabled]="!typed().trim() || !!busy()">Send</button>
                      <button type="button" class="btn btn--sm" (click)="typing.set(null)">Cancel</button>
                    </form>
                  }
                }
              </div>
            </div>
            @if (q.answer && editing() !== q.id) {
              <div class="msg msg--me">
                <div class="msg__body">
                  <span>{{ short(q) }}</span>
                  @if (q.answer.length > short(q).length) { <span class="msg__detail">{{ q.answer }}</span> }
                  <button type="button" class="linkish fs-12" (click)="editing.set(q.id)">Change</button>
                </div>
              </div>
            }
          }

          @if (!v.open && store.job()?.state === 'draft') {
            <div class="msg msg--bot">
              <span class="msg__who" aria-hidden="true"><pt-icon icon="zap" [size]="14" /></span>
              <div class="msg__body">Everything I need is answered. Start, and I'll run every stage on my own.
                <div class="opts"><button type="button" class="btn btn--md btn--primary" [disabled]="store.busy()" (click)="store.start()">Start the migration</button></div>
              </div>
            </div>
          }
        </div>
      }
    }
  `,
})
export class ThreadQuestions {
  private readonly api = inject(Api);
  private readonly notify = inject(Notify);
  protected readonly store = inject(MigrationStore);

  protected readonly view = signal<QuestionsView | null>(null);
  protected readonly busy = signal<string | null>(null);
  protected readonly editing = signal<string | null>(null);
  protected readonly typing = signal<{ q: string; o: string | null; label: string } | null>(null);
  protected readonly typed = signal('');
  protected readonly recommendable = computed(() => (this.view()?.questions ?? []).some((q) => !q.answer && q.options.some((o) => o.recommended && !o.needsText)));

  constructor() {
    effect(() => {
      const j = this.store.job();
      const key = j ? `${j.id}|${j.updatedAt}|${j.state}|${j.stages.length}` : '';
      untracked(() => (j && !this.store.isSample() ? void this.load(j.id, key) : this.view.set(null)));
    });
  }

  private lastKey = '';
  private async load(id: string, key: string, force = false): Promise<void> {
    if (key === this.lastKey && !force) return;
    this.lastKey = key;
    try {
      const v = await this.api.get<QuestionsView>(`/jobs/${encodeURIComponent(id)}/questions`);
      if (this.store.jobId() === id) this.view.set(v);
    } catch {
      /* keep what is shown */
    }
  }

  /** The answer as a short reply: the option's label, without the long detail BI Migrator adds. */
  protected short(q: Question): string {
    const o = q.options.find((x) => x.id === q.optionId);
    if (!o) return q.answer ?? '';
    if (o.action === 'download_datafiles') return 'Download the files to a local folder';
    if (o.action === 'placeholder') return o.label;
    return o.needsText ? q.answer ?? o.label : o.label;
  }

  protected pick(q: Question, o: Option): void {
    if (o.needsText) {
      this.typed.set('');
      this.typing.set({ q: q.id, o: o.id, label: o.needsText });
      return;
    }
    void this.save(q, o.id, '');
  }

  protected sendTyped(q: Question): void {
    const t = this.typing();
    if (!t || !this.typed().trim()) return;
    void this.save(q, t.o, this.typed().trim());
  }

  private async save(q: Question, optionId: string | null, answer: string): Promise<void> {
    const j = this.store.job();
    if (!j) return;
    this.busy.set(q.id + (optionId ?? ''));
    try {
      await this.api.put(`/jobs/${encodeURIComponent(j.id)}/questions/${encodeURIComponent(q.id)}`, { answer, optionId });
      this.typing.set(null);
      this.editing.set(null);
      await this.load(j.id, '', true);
      void this.store.refresh();
    } catch (e) {
      this.notify.error('Couldn’t save the answer', e);
    } finally {
      this.busy.set(null);
    }
  }

  protected async useRecommended(): Promise<void> {
    const j = this.store.job();
    if (!j) return;
    this.busy.set('*');
    try {
      await this.api.post(`/jobs/${encodeURIComponent(j.id)}/questions/recommended`, {});
      await this.load(j.id, '', true);
      void this.store.refresh();
    } catch (e) {
      this.notify.error('Couldn’t answer with the recommended options', e);
    } finally {
      this.busy.set(null);
    }
  }
}
