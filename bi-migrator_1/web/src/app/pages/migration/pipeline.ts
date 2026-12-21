import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, signal, viewChild } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Textarea } from 'primeng/textarea';
import { PtIcon } from '../../ui/icon';
import { ApiStageRun, ChatMessage, MigrationStore } from '../../core/migration.store';
import { FORMULAS, GATE_STATS, REJECTED, SAMPLE_MIGRATION, STAGE_DEFS } from '../../core/sample-data';
import { TOOLS } from '../../core/tools';
import { StageChecks } from './stage-checks';
import { StageResults } from './stage-results';
import { QuestionsCard } from './questions-card';
import { DesktopCard } from './desktop-card';
import { ThreadQuestions } from './thread-questions';
import { elapsed, liveStatus } from '../../core/live-status';

/** "complexity_score" / "masterMeasures" → "Complexity score" / "Master measures". */
function label(key: string): string {
  const words = key.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

@Component({
  selector: 'app-pipeline',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, NgTemplateOutlet, RouterLink, Textarea, PtIcon, StageChecks, StageResults, QuestionsCard, DesktopCard, ThreadQuestions],
  templateUrl: './pipeline.html',
  styleUrl: './pipeline.css',
})
export class Pipeline {
  protected readonly store = inject(MigrationStore);
  protected readonly stats = GATE_STATS;
  protected readonly rejected = REJECTED;
  protected readonly formulas = FORMULAS;
  protected readonly total = STAGE_DEFS.length;

  protected readonly fromName = computed(() => TOOLS[this.store.job()?.sourceTool ?? SAMPLE_MIGRATION.from].name);
  protected readonly toName = computed(() => TOOLS[this.store.job()?.to ?? SAMPLE_MIGRATION.to].name);

  protected readonly draft = signal('');

  /** Stopped at Validation because the writer couldn't run the parity checks (nothing it could query). */
  protected readonly parityNotRun = computed(() => {
    const e = this.store.job()?.error ?? '';
    return e.startsWith('Parity gate failed') && /NOT RUN|no parity results|no results/.test(e);
  });

  /** Stopped by a bim-verify gate that waits for a person's sign-off (gaps or parity). */
  protected readonly gateBlocked = computed(() => {
    const e = this.store.job()?.error ?? '';
    return /^(Parity gate|Gaps reviewed gate) failed/.test(e) && /signed off|sign-off/.test(e);
  });

  /** The sample results exist only for the Sales Analysis Semantic model gate (stage 2). */
  protected readonly isModelStage = computed(() => this.store.isSample() && this.store.current() === 2 && this.store.phase() !== 'finished');

  /* -------------------------------------------- Which stage is shown */

  /** Looking at a stage other than the one the pipeline is on. */
  protected readonly pastView = computed(() => this.store.viewIndex() !== null && this.store.viewIndex() !== this.store.current());
  protected readonly viewedStage = computed(() => this.store.stages()[this.store.viewed()]);
  protected readonly viewedRun = computed(() => (this.store.live() ? this.store.runFor(this.viewedStage().name) : null));
  /** Stages that have run (or the current one) can be opened and re-run from. */
  protected canOpen(i: number): boolean {
    return i === this.store.current() || (this.store.live() ? !!this.store.runFor(STAGE_DEFS[i].name) : i < this.store.current());
  }
  protected open(i: number): void {
    if (this.canOpen(i)) this.store.viewIndex.set(i === this.store.current() ? null : i);
  }
  protected readonly canRerunFrom = computed(() => this.store.phase() !== 'running' && this.store.phase() !== 'draft' && !this.store.busy());
  protected readonly rerunNote = signal('');
  protected readonly askingNote = signal(false);
  protected rerunFrom(): void {
    this.store.rerunFrom(this.viewedStage().name, this.rerunNote());
    this.rerunNote.set('');
    this.askingNote.set(false);
  }

  /* -------------------------------------------- The thread (live migrations) */

  /** Live migrations show the Pipeline as one conversation; the designed sample keeps its panels. */
  protected readonly threadMode = computed(() => this.store.live() && !this.store.isSample());
  private readonly threadBox = viewChild<ElementRef<HTMLElement>>('threadBox');

  /** The opening line: what the read found. */
  protected readonly intro = computed(() => {
    const a = this.store.analysis();
    if (!a?.available) return null;
    const inv = (a.inventory ?? []).filter((i) => i.n).slice(0, 5).map((i) => `${i.n} ${i.l.toLowerCase()}`).join(', ');
    return `Read “${a.app}” from ${this.fromName()}${inv ? `: ${inv}` : ''}.`;
  });

  /** Stage runs, the questions, the Desktop step and the chat, in the order they happened. */
  protected readonly items = computed(() => {
    const j = this.store.job();
    if (!j) return [] as ThreadItem[];
    const runs = [...j.stages].sort((a, b) => a.id - b.id);
    const latest = new Map(runs.map((r) => [r.stage, r.id] as const));
    const out: ThreadItem[] = runs.map((r) => ({ kind: 'stage', key: `r${r.id}`, at: r.startedAt, run: r, latest: latest.get(r.stage) === r.id }));
    const summary = runs.filter((r) => r.stage === 'BI summary').pop();
    if (summary) out.push({ kind: 'questions', key: 'questions', at: `${summary.finishedAt ?? summary.startedAt}~` });
    const model = runs.filter((r) => r.stage === 'Semantic model')[0];
    if (model && (j.to === 'pb' || j.to === 'fb')) out.push({ kind: 'desktop', key: 'desktop', at: `${model.finishedAt ?? model.startedAt}~` });
    for (const m of this.store.chat()) out.push({ kind: 'chat', key: `c${m.id}`, at: m.at ?? '9999', msg: m });
    return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  });

  protected readonly details = signal<Set<string>>(new Set());
  protected toggleDetails(stage: string): void {
    this.details.update((d) => { const n = new Set(d); if (n.has(stage)) n.delete(stage); else n.add(stage); return n; });
  }
  protected statusLabel(s: string): string {
    return ({ passed: 'Done', approved: 'Approved', waiting: 'Waiting for you', rejected: 'Rejected', failed: 'Stopped', cancelled: 'Stopped',
      superseded: 'Replaced by a later run', interrupted: 'Interrupted', running: 'Working' } as Record<string, string>)[s] ?? s;
  }
  protected runMeta(r: ApiStageRun): string {
    const st = r.stats ?? {};
    const n = (k: string) => (typeof st[k] === 'number' ? (st[k] as number) : null);
    const parts = [n('seconds') !== null && `${Math.round(n('seconds')!)} s`, n('costUsd') && `$${n('costUsd')!.toFixed(2)}`].filter(Boolean);
    return parts.length ? ` · ${parts.join(' · ')}` : '';
  }

  /* -------------------------------------------- Chat and terminal */

  protected readonly chatOpen = signal(false);
  protected readonly logOpen = signal(readPref('bim.pipeline.log', true));
  protected readonly logAll = signal(readPref('bim.pipeline.logAll', true));
  private readonly logBox = viewChild<ElementRef<HTMLElement>>('logBox');
  protected readonly logLines = computed(() => {
    const name = this.viewedStage().name;
    return this.logAll() ? this.store.log() : this.store.log().filter((l) => l.stage === name);
  });
  private readonly seenChat = signal(0);
  protected readonly unread = computed(() => (this.chatOpen() ? 0 : Math.max(0, this.store.chat().length - this.seenChat())));

  constructor() {
    // Keep the terminal scrolled to the newest line, unless the reader scrolled up.
    effect(() => {
      this.logLines();
      const el = this.logBox()?.nativeElement;
      if (!el) return;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      if (nearBottom) queueMicrotask(() => (el.scrollTop = el.scrollHeight));
    });
    effect(() => { if (this.chatOpen()) this.seenChat.set(this.store.chat().length); });
    // Keep the thread at its newest message, unless the reader scrolled up.
    effect(() => {
      this.items();
      this.store.phase();
      const el = this.threadBox()?.nativeElement;
      if (!el) return;
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
      if (nearBottom) queueMicrotask(() => (el.scrollTop = el.scrollHeight));
    });
  }

  /* -------------------------------------------- Live status line */

  /** Ticks every second while a stage runs, for the elapsed time. */
  private readonly now = signal(Date.now());
  private clock?: ReturnType<typeof setInterval>;
  private readonly runningWatch = effect(() => {
    const running = this.store.phase() === 'running';
    clearInterval(this.clock);
    if (running) this.clock = setInterval(() => this.now.set(Date.now()), 1000);
  });

  /** "Reading the skill" — what the agent is doing right now, in a few words. */
  protected readonly liveText = computed(() => {
    if (this.store.phase() !== 'running') return '';
    if (this.store.job()?.state === 'queued') return 'Waiting in the queue';
    const stage = this.store.currentStage().name;
    const lines = this.store.log();
    let last: (typeof lines)[number] | undefined;
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i].stage === stage) { last = lines[i]; break; }
    // Only lines from this attempt count (an earlier attempt's last line would be stale).
    const started = this.store.currentRun()?.startedAt;
    if (last && started && new Date(last.at).getTime() < new Date(started).getTime() - 2000) last = undefined;
    return liveStatus(last, stage);
  });
  protected readonly liveElapsed = computed(() => (this.store.phase() === 'running' ? elapsed(this.store.currentRun()?.startedAt, this.now()) : ''));

  protected toggleLog(): void {
    this.logOpen.update((v) => !v);
    writePref('bim.pipeline.log', this.logOpen());
  }
  protected toggleLogAll(): void {
    this.logAll.update((v) => !v);
    writePref('bim.pipeline.logAll', this.logAll());
  }
  protected time(iso: string): string {
    const d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  /** The latest run of the stage being shown, for a live migration other than the sample. */
  protected readonly result = computed(() => {
    const run = this.viewedRun();
    if (!this.store.live() || !run || this.isModelStage()) return null;
    // Headline figures only: short values, readable labels. How the run went goes in the footer.
    const own = ['issues', 'dryRun', 'turns', 'costUsd', 'seconds'];
    const stats = Object.entries(run.stats ?? {})
      .filter(([k, v]) => !own.includes(k) && (typeof v === 'number' || (typeof v === 'string' && v.length <= 24)))
      .slice(0, 8)
      .map(([k, v]) => ({ l: label(k), v: String(v) }));
    const issues = Array.isArray(run.stats?.['issues']) ? (run.stats['issues'] as { item?: string; problem?: string }[]) : [];
    const n = (k: string) => (typeof run.stats?.[k] === 'number' ? (run.stats[k] as number) : null);
    const how = [
      n('turns') !== null && `${n('turns')} agent steps`,
      n('seconds') !== null && `${Math.round(n('seconds')!)} s`,
      n('costUsd') !== null && `$${n('costUsd')!.toFixed(2)}`,
    ].filter(Boolean).join(' · ');
    return { run, stats, issues, how, dryRun: !!run.stats?.['dryRun'] };
  });

  protected readonly gate = computed(() => {
    if (this.pastView()) {
      const v = this.viewedStage();
      const r = this.viewedRun();
      const status = r ? ({ passed: 'Passed', approved: 'Approved', waiting: 'Waiting for review', rejected: 'Rejected', failed: 'Failed',
        cancelled: 'Stopped', superseded: 'Replaced by a later run', interrupted: 'Interrupted', running: 'Running' } as Record<string, string>)[r.status] ?? r.status : 'Done';
      return {
        eyebrow: `Stage ${v.index + 1} of ${this.total} · ${status}${r ? ` · attempt ${r.attempt}` : ''}`,
        title: v.name,
        sub: r?.summary ?? 'Finished earlier. Re-run from here to run it again; the stages after it follow as usual.',
      };
    }
    const s = this.store.currentStage();
    const n = s.index + 1;
    const j = this.store.job();
    const run = this.store.currentRun();
    switch (this.store.phase()) {
      case 'draft':
        return { eyebrow: 'Not started', title: 'Ready to start', sub: `Starts with ${STAGE_DEFS[0].name}. ${j?.runMode === 'Automatic' ? 'It runs through every stage.' : 'It stops at the gates you chose for your review.'}` };
      case 'running':
        return {
          eyebrow: `Stage ${n} of ${this.total} · ${j?.state === 'queued' ? 'Queued' : 'Running'}`,
          title: `${s.name} is ${j?.state === 'queued' ? 'queued' : 'running'}`,
          sub: j && !(j.runMode === 'Review each stage' && j.gates[s.name]) ? 'It carries on to the next stage when it finishes.' : 'The gate opens for your review when it finishes.',
        };
      case 'rejected':
        return { eyebrow: `Stage ${n} of ${this.total} · Rejected`, title: `You rejected ${s.name}`, sub: 'Tell the agent what to change, then re-run the stage.' };
      case 'failed':
        return j?.state === 'cancelled'
          ? { eyebrow: `Stage ${n} of ${this.total} · Stopped`, title: `${s.name} was stopped`, sub: 'Re-run the stage to carry on.' }
          : this.parityNotRun()
            ? { eyebrow: `Stage ${n} of ${this.total} · Numbers not checked`, title: 'The target is built; its numbers can’t be checked yet',
                sub: 'The writer had nothing it could query to compare numbers (the build isn’t published). Sign off each check that didn’t run in Changes required with the reason, or switch the Parity gate off in Customize for a files-only run; the numbers then stay unchecked.' }
          : this.gateBlocked()
            ? { eyebrow: `Stage ${n} of ${this.total} · Waiting for sign-off`, title: `${s.name} needs your sign-off`,
                sub: (j?.error ?? '').startsWith('Parity gate')
                  ? 'Some number checks don’t match the source. Accept or explain each one in Changes required, then re-run the stage.'
                  : 'Some things didn’t convert and nobody has signed them off yet. Review each one in Changes required, then re-run the stage.' }
            : { eyebrow: `Stage ${n} of ${this.total} · Failed`, title: `${s.name} didn’t finish`,
                sub: !j?.error || /^(exit code \d+|Failed)$/i.test(j.error.trim())
                  ? 'The agent didn’t finish. Checks below says why, and which checks passed, failed or didn’t run.'
                  : j.error };
      case 'finished':
        return j
          ? { eyebrow: `All ${this.total} stages done`, title: 'Published', sub: j.runMode === 'Automatic' ? 'Every stage ran through.' : 'Approved at every gate.' }
          : { eyebrow: `All ${this.total} stages approved`, title: `Published to ${SAMPLE_MIGRATION.workspace}`, sub: 'See what made it across, and what still needs a person, in the report.' };
      default:
        return {
          eyebrow: `Stage ${n} of ${this.total} · Gate`,
          title: `${s.name} is waiting for your review`,
          sub: this.isModelStage()
            ? 'Built in 94.6 s. 3 issues found. Fix them and re-run, or approve to continue with them.'
            : run?.summary ?? 'Finished. Detailed results for this stage aren’t in the sample data yet.',
        };
    }
  });

  /** Reject and Re-run pass on the note typed under the gate (chat requests go along too, from the backend). */
  protected readonly note = signal('');

  reject(): void {
    this.store.reject(this.note());
    this.note.set('');
  }

  rerun(): void {
    this.store.rerun(this.note());
    this.note.set('');
  }

  send(): void {
    void this.store.send(this.draft());
    this.draft.set('');
  }

  onKey(e: KeyboardEvent): void {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      this.send();
    }
  }
}

interface ThreadItem { kind: 'stage' | 'questions' | 'desktop' | 'chat'; key: string; at: string; run?: ApiStageRun; latest?: boolean; msg?: ChatMessage }

function readPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function writePref(key: string, on: boolean): void {
  try {
    localStorage.setItem(key, on ? '1' : '0');
  } catch {
    /* private window: not remembered */
  }
}
