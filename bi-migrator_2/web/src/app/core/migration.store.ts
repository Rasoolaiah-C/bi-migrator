import { Injectable, computed, inject, signal } from '@angular/core';
import { ActivityEvent, ActivityStore, ActivityType, SAMPLE_REF } from './activity.store';
import { Api, ApiError } from './api.service';
import { Notify } from './notify.service';
import { ProjectsStore } from './projects.store';
import { CHANGES, ChangeGroup, ChangeItem, OTHER_OPEN_CHANGES, SAMPLE_MIGRATION, STAGE_DEFS, Tone } from './sample-data';
import { INITIALLY_EXCLUDED, SCOPE_CATEGORIES, SCOPE_ITEMS, ScopeCategory, ScopeItem } from './source-data';
import { ToolId } from './tools';

export type StageState = 'done' | 'gate' | 'running' | 'rejected' | 'next';
export type Phase = 'gate' | 'running' | 'rejected' | 'finished' | 'failed' | 'draft';

export interface ChatMessage {
  id: number;
  from: 'agent' | 'user';
  text: string;
  /** When it was said (live messages), to place it in the Pipeline thread. */
  at?: string;
  /** Small label above a backend message: which stage, and whether it came from a check or the system. */
  meta?: string;
  /** A planned change the agent will apply on the next re-run. */
  plan?: string;
  planState?: 'open' | 'applied' | 'discarded';
}

/** /api/jobs/{id} */
export interface ApiStageRun {
  id: number; stage: string; attempt: number; status: string; summary: string | null;
  stats: Record<string, unknown>; feedback: string | null; startedAt: string; finishedAt: string | null;
}
export interface ApiJob {
  id: string; name: string; projectId: string | null; from: ToolId; to: ToolId; sourceTool: ToolId; targetTool: ToolId;
  publishTo: 'workspace' | 'fabric' | null; runMode: 'Review each stage' | 'Automatic'; gates: Record<string, boolean>;
  state: 'draft' | 'queued' | 'running' | 'waiting' | 'rejected' | 'failed' | 'cancelled' | 'published';
  status: string; tone: Tone; stage: string; currentStage: string | null; error: string | null;
  updatedAt: string; createdAt: string; stages: ApiStageRun[];
  sourceObject?: { id: string; name: string; kind?: string | null; folder?: string | null } | null;
}
interface ApiMessage { id: number; stageRunId: number; role: 'agent' | 'user' | 'assistant' | 'system' | 'tool' | 'gate'; text: string; at: string; stage: string }

/** One line of the agent's live output (the terminal view). */
export interface LogLine { id: number; at: string; stage: string; kind: 'agent' | 'system' | 'tool' | 'gate'; text: string }

const RUN_MS = 1400;
const POLL_MS = 1000;

const PHASE: Record<ApiJob['state'], Phase> = {
  draft: 'draft', queued: 'running', running: 'running', waiting: 'gate', rejected: 'rejected',
  failed: 'failed', cancelled: 'failed', published: 'finished',
};

/**
 * State for the migration being viewed.
 *
 * With the backend running, every migration is **live**: its stages, gate decisions and agent
 * chat come from /api/jobs, and the page polls while a stage runs. Without it, only the sample
 * migration (Sales Analysis, Qlik Sense → Power BI) is available, and "running" a stage is a
 * short timer. The checklist and scope below are the sample's in both cases.
 */
@Injectable({ providedIn: 'root' })
export class MigrationStore {
  private readonly api = inject(Api);
  private readonly notify = inject(Notify);
  private readonly projects = inject(ProjectsStore);

  /* ------------------------------------------------------------ Which migration */

  readonly jobId = signal(SAMPLE_MIGRATION.id);
  /** The backend's copy; null when showing the in-browser sample. */
  readonly job = signal<ApiJob | null>(null);
  readonly live = computed(() => this.job() !== null);
  /** Only the sample has the Connect, Analysis, Scope, Report, Changes and Tests content. */
  readonly isSample = computed(() => this.jobId() === SAMPLE_MIGRATION.id);
  readonly loadState = signal<'ready' | 'loading' | 'missing' | 'offline'>('ready');
  /** True while a gate action is on its way to the backend. */
  readonly busy = signal(false);

  private poll?: ReturnType<typeof setTimeout>;
  private lastMessage = 0;
  private readonly liveChat = signal<ChatMessage[]>([]);
  /** Everything the agents and checks report as they run (the terminal view). */
  readonly log = signal<LogLine[]>([]);
  /** The stage being looked at on the Pipeline tab (null: the current one). */
  readonly viewIndex = signal<number | null>(null);
  /** True while the chat assistant is answering. */
  readonly answering = signal(false);

  /** Show migration `id`. Called by the migration page when its route changes. */
  async open(id: string): Promise<void> {
    // Already showing (or fetching) this one.
    if (id === this.jobId() && (this.job() || this.loadState() !== 'ready')) return;
    this.stopPolling();
    this.jobId.set(id);
    this.job.set(null);
    this.liveChat.set([]);
    this.log.set([]);
    this.viewIndex.set(null);
    this.answering.set(false);
    this.analysis.set(null);
    this.liveExcluded.set(new Set());
    this.lastMessage = 0;
    // Don't flash the sample while the backend is being asked.
    if (this.api.online() !== false) this.loadState.set('loading');
    const online = await this.api.whenReady();
    if (this.jobId() !== id) return;
    if (!online) {
      this.loadState.set(id === SAMPLE_MIGRATION.id ? 'ready' : 'offline');
      return;
    }
    this.loadState.set('loading');
    try {
      const j = await this.api.get<ApiJob>(`/jobs/${encodeURIComponent(id)}`);
      if (this.jobId() !== id) return;
      this.job.set(j);
      this.loadState.set('ready');
      if (id !== SAMPLE_MIGRATION.id) void this.loadAnalysis(id);
      await this.fetchMessages();
      this.schedulePoll();
    } catch (e) {
      if (this.jobId() !== id) return;
      // The sample still works in the browser if the backend doesn't have it.
      this.loadState.set(id === SAMPLE_MIGRATION.id ? 'ready' : e instanceof ApiError && e.status === 404 ? 'missing' : 'offline');
    }
  }

  private stopPolling(): void {
    clearTimeout(this.poll);
    this.poll = undefined;
  }

  /** Fetch the migration and its new messages now (after an action outside the store, e.g. answering a question). */
  async refresh(): Promise<void> {
    const id = this.jobId();
    if (!id || this.isSample()) return;
    try {
      const next = await this.api.get<ApiJob>(`/jobs/${encodeURIComponent(id)}`);
      if (this.jobId() !== id) return;
      this.job.set(next);
      await this.fetchMessages();
      this.schedulePoll();
    } catch {
      /* the next poll catches up */
    }
  }

  private schedulePoll(): void {
    this.stopPolling();
    const j = this.job();
    if (!j || (j.state !== 'queued' && j.state !== 'running')) return;
    const id = j.id;
    this.poll = setTimeout(async () => {
      try {
        const next = await this.api.get<ApiJob>(`/jobs/${encodeURIComponent(id)}`);
        if (this.jobId() !== id) return;
        const settled = next.state !== 'queued' && next.state !== 'running';
        this.job.set(next);
        await this.fetchMessages();
        if (settled) {
          // The backend logged what happened; refresh the lists that show it.
          void this.activity.reload();
          void this.projects.reload();
        }
      } catch {
        /* try again on the next tick */
      }
      if (this.jobId() === id) this.schedulePoll();
    }, POLL_MS);
  }

  private async fetchMessages(): Promise<void> {
    const id = this.jobId();
    const rows = await this.api.get<ApiMessage[]>(`/jobs/${encodeURIComponent(id)}/messages`, { after: this.lastMessage });
    if (this.jobId() !== id || !rows.length) return;
    this.lastMessage = rows[rows.length - 1].id;
    const chat = rows.filter((m) => m.role === 'user' || m.role === 'assistant');
    const log = rows.filter((m) => m.role !== 'user' && m.role !== 'assistant');
    if (chat.length) {
      this.liveChat.update((c) => [
        ...c,
        ...chat.map((m) => ({ id: m.id, from: m.role === 'user' ? ('user' as const) : ('agent' as const), text: m.text, meta: m.stage, at: m.at })),
      ]);
      if (chat.some((m) => m.role === 'assistant')) this.answering.set(false);
    }
    if (log.length) {
      this.log.update((l) => [...l, ...log.map((m) => ({ id: m.id, at: m.at, stage: m.stage, kind: m.role as LogLine['kind'], text: m.text }))]);
    }
  }

  private async act(path: string, body: unknown, failure: string): Promise<void> {
    const j = this.job();
    if (!j || this.busy()) return;
    this.busy.set(true);
    try {
      this.job.set(await this.api.post<ApiJob>(`/jobs/${encodeURIComponent(j.id)}/${path}`, body));
      await this.fetchMessages();
      void this.activity.reload();
      void this.projects.reload();
      this.schedulePoll();
    } catch (e) {
      this.notify.error(failure, e);
    } finally {
      this.busy.set(false);
    }
  }

  /* ------------------------------------------------------------ Stages */

  private readonly sampleCurrent = signal(2);
  private readonly samplePhase = signal<Phase>('gate');

  /** Index of the stage the pipeline is on (0-based). */
  readonly current = computed(() => {
    const j = this.job();
    if (!j) return this.sampleCurrent();
    const i = STAGE_DEFS.findIndex((s) => s.name === j.currentStage);
    return i < 0 ? 0 : i;
  });
  readonly phase = computed<Phase>(() => {
    const j = this.job();
    return j ? PHASE[j.state] : this.samplePhase();
  });

  /** Latest run of each stage (live only). */
  private readonly lastRuns = computed(() => {
    const m = new Map<string, ApiStageRun>();
    for (const r of this.job()?.stages ?? []) m.set(r.stage, r);
    return m;
  });
  readonly currentRun = computed(() => this.lastRuns().get(STAGE_DEFS[this.current()].name) ?? null);
  /** The latest run of a stage (live only). */
  runFor(stage: string): ApiStageRun | null {
    return this.lastRuns().get(stage) ?? null;
  }
  /** The stage shown on the Pipeline tab: the one picked in the strip, else the current one. */
  readonly viewed = computed(() => this.viewIndex() ?? this.current());

  readonly stages = computed(() =>
    STAGE_DEFS.map((s, i) => {
      const cur = this.current();
      const phase = this.phase();
      let state: StageState = i < cur ? 'done' : i > cur ? 'next' : 'gate';
      if (i === cur) {
        state = phase === 'finished' ? 'done' : phase === 'running' ? 'running' : phase === 'rejected' || phase === 'failed' ? 'rejected' : phase === 'draft' ? 'next' : 'gate';
      }
      const j = this.job();
      let note: string;
      if (j) {
        const run = this.lastRuns().get(s.name);
        const stops = j.runMode === 'Review each stage' && j.gates[s.name] && s.name !== 'BI summary';
        note = state === 'running' ? (j.state === 'queued' ? 'Queued…' : 'Running…')
          : state === 'rejected' ? (phase === 'failed' ? (j.state === 'cancelled' ? 'Stopped · re-run' : 'Failed · re-run') : 'Rejected · re-run')
          : state === 'gate' ? 'Waiting for review'
          : state === 'done' ? (run?.status === 'passed' ? 'Passed' : 'Approved')
          : stops ? 'Stops for review' : 'Runs straight on';
      } else {
        note = state === 'running' ? 'Running…' : state === 'rejected' ? 'Rejected · re-run' : state === 'done' && i > 0 ? 'Approved' : s.note;
      }
      return { ...s, index: i, state, note };
    }),
  );

  readonly currentStage = computed(() => this.stages()[this.current()]);

  readonly status = computed<{ label: string; tone: Tone }>(() => {
    const j = this.job();
    if (j) return { label: j.status, tone: j.tone };
    switch (this.phase()) {
      case 'running': return { label: 'Running', tone: 'run' };
      case 'rejected': return { label: 'Rejected', tone: 'bad' };
      case 'finished': return { label: 'Published', tone: 'ok' };
      default: return { label: 'Waiting for you', tone: 'warn' };
    }
  });

  private timer?: ReturnType<typeof setTimeout>;
  private readonly activity = inject(ActivityStore);

  private note(type: ActivityType, text: string, detail?: string, actor?: ActivityEvent['actor']): void {
    this.activity.log({ type, text, detail, actor, ...SAMPLE_REF });
  }

  start(): void {
    void this.act('start', {}, 'Couldn’t start the migration');
  }

  stop(): void {
    void this.act('cancel', {}, 'Couldn’t stop the migration');
  }

  approve(): void {
    if (this.phase() !== 'gate') return;
    if (this.live()) {
      void this.act('approve', {}, 'Couldn’t approve the gate');
      return;
    }
    const stage = STAGE_DEFS[this.current()].name;
    const next = this.current() + 1;
    if (next >= STAGE_DEFS.length) {
      this.samplePhase.set('finished');
      this.setDone('chg-6', true);
      this.note('publish', `approved the ${stage} gate; published to ${SAMPLE_MIGRATION.workspace}`);
      return;
    }
    this.note('approval', `approved the ${stage} gate`);
    this.sampleCurrent.set(next);
    this.run();
  }

  reject(reason?: string): void {
    if (this.phase() !== 'gate') return;
    if (this.live()) {
      void this.act('reject', { reason: reason?.trim() || null }, 'Couldn’t reject the gate');
      return;
    }
    this.samplePhase.set('rejected');
    this.note('approval', `rejected the ${STAGE_DEFS[this.current()].name} gate`);
  }

  rerun(reason?: string): void {
    if (this.phase() === 'running' || this.phase() === 'finished' || this.phase() === 'draft') return;
    if (this.live()) {
      void this.act('rerun', { reason: reason?.trim() || null }, 'Couldn’t re-run the stage');
      return;
    }
    this.note('run', `re-ran the ${STAGE_DEFS[this.current()].name} stage`);
    this.run();
  }

  /** Go back to a stage and run the pipeline again from there; later stages follow as usual. */
  rerunFrom(stage: string, reason?: string): void {
    if (this.live()) {
      void this.act('rerun-from', { stage, reason: reason?.trim() || null }, `Couldn’t re-run from ${stage}`).then(() => this.viewIndex.set(null));
      return;
    }
    const i = STAGE_DEFS.findIndex((s) => s.name === stage);
    this.note('run', `went back to ${stage} and re-ran from there`, reason);
    this.sampleCurrent.set(i);
    this.viewIndex.set(null);
    this.run();
  }

  private run(): void {
    this.samplePhase.set('running');
    clearTimeout(this.timer);
    const stage = STAGE_DEFS[this.current()].name;
    this.timer = setTimeout(() => {
      this.samplePhase.set('gate');
      this.note('approval', `stopped at the ${stage} gate for review`, undefined, { kind: 'system', name: 'BI Migrator' });
    }, RUN_MS);
  }

  /* ------------------------------------------------------- Agent chat */

  private nextId = 4;
  private readonly sampleChat = signal<ChatMessage[]>([
    { id: 1, from: 'agent', text: 'I repaired Avg Order Value: Qlik counts distinct orders and the first translation counted rows. It now returns 412.37, the same as the app.' },
    { id: 2, from: 'user', text: 'Cast Calendar[MonthStart] to a date and regenerate Rolling 3M Sales.' },
    { id: 3, from: 'agent', text: 'Planned change, applied when you re-run:', plan: 'Calendar[MonthStart]: Text → Date\nRolling 3M Sales: regenerate', planState: 'open' },
  ]);
  readonly chat = computed(() => (this.live() ? this.liveChat() : this.sampleChat()));

  async send(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    const j = this.job();
    if (j) {
      try {
        await this.api.post(`/jobs/${encodeURIComponent(j.id)}/ask`, { text: trimmed, stage: STAGE_DEFS[this.viewed()].name });
        this.answering.set(true);
        await this.fetchMessages();
        void this.activity.reload();
        this.waitForAnswer(j.id);
      } catch (e) {
        this.notify.error('Couldn’t send the message', e);
      }
      return;
    }
    this.sampleChat.update((c) => [
      ...c,
      { id: this.nextId++, from: 'user', text: trimmed },
      { id: this.nextId++, from: 'agent', text: 'The migration agent isn’t connected, so I can’t plan this change. Start the backend to work with a live agent.' },
    ]);
    this.note('agent', `asked the agent: “${trimmed}”`);
  }

  /** Check for the assistant's reply every 2 s (up to 4 minutes) while it answers. */
  private waitForAnswer(id: string, tries = 0): void {
    if (!this.answering() || this.jobId() !== id || tries > 120) {
      if (tries > 120) this.answering.set(false);
      return;
    }
    setTimeout(async () => {
      try { await this.fetchMessages(); } catch { /* next try */ }
      this.waitForAnswer(id, tries + 1);
    }, 2000);
  }

  resolvePlan(id: number, how: 'applied' | 'discarded'): void {
    const plan = this.sampleChat().find((m) => m.id === id)?.plan;
    this.sampleChat.update((c) => c.map((m) => (m.id === id ? { ...m, planState: how } : m)));
    this.note('agent', how === 'applied' ? 'applied the agent’s planned change' : 'discarded the agent’s planned change', plan);
    if (how === 'applied') this.rerun();
  }

  /* ------------------------------------------------- Changes required */

  readonly changes = signal<ChangeItem[]>(CHANGES.map((c) => ({ ...c })));
  readonly openChanges = computed(() => this.changes().filter((c) => !c.done).length);
  readonly doneChanges = computed(() => this.changes().filter((c) => c.done).length);
  readonly workspaceOpenChanges = computed(() => OTHER_OPEN_CHANGES + this.openChanges());

  readonly changeGroups = computed(() => {
    const order: ChangeGroup[] = ['Rebuild', 'Double-check', 'Set up'];
    return order.map((group) => {
      const items = this.changes().filter((c) => c.group === group);
      const open = items.filter((c) => !c.done).length;
      return { group, items, label: open ? `${open} open` : 'done' };
    });
  });

  toggleChange(id: string): void {
    const item = this.changes().find((c) => c.id === id);
    if (!item || item.auto) return;
    this.changes.update((list) => list.map((c) => (c.id === id ? { ...c, done: !c.done } : c)));
    this.note('change', `${item.done ? 'unticked' : 'ticked'} “${item.title}”`);
  }

  private setDone(id: string, done: boolean): void {
    this.changes.update((list) => list.map((c) => (c.id === id ? { ...c, done } : c)));
  }

  addChange(item: Omit<ChangeItem, 'id' | 'done' | 'auto'>): void {
    this.changes.update((list) => [...list, { ...item, id: `chg-${list.length + 1}`, done: false, auto: false }]);
    this.note('change', `added “${item.title}” to Changes required`, item.detail);
  }

  hasChange(title: string): boolean {
    return this.changes().some((c) => c.title === title);
  }

  /* ------------------------------------------------- Source analysis (bim-read) */

  /** GET /jobs/{id}/analysis: what bim-read found in the uploaded export, or why there's nothing. */
  readonly analysis = signal<SourceAnalysis | null>(null);
  private readonly analysisLoading = signal(false);
  readonly analysisState = computed<'sample' | 'loading' | 'unsupported' | 'no-input' | 'uploaded' | 'reading' | 'read-failed' | 'ready'>(() => {
    if (this.isSample()) return 'sample';
    if (this.analysisLoading()) return 'loading';
    const a = this.analysis();
    return !a ? 'loading' : a.available ? 'ready' : a.reason ?? 'no-input';
  });

  private wasReading = false;

  private async loadAnalysis(id: string): Promise<void> {
    this.analysisLoading.set(true);
    try {
      const [a, scope] = await Promise.all([
        this.api.get<SourceAnalysis>(`/jobs/${encodeURIComponent(id)}/analysis`),
        this.api.get<{ excluded: string[] }>(`/jobs/${encodeURIComponent(id)}/scope`),
      ]);
      if (this.jobId() !== id) return;
      this.analysis.set(a);
      this.liveExcluded.set(new Set(scope.excluded));
      // A report picked from a connection is being read: check again shortly.
      if (a.reason === 'reading') {
        setTimeout(() => { if (this.jobId() === id) void this.loadAnalysis(id); }, 2000);
      } else if (this.wasReading && a.available) {
        void this.activity.reload();
        void this.projects.reload();
      }
      this.wasReading = a.reason === 'reading';
    } catch {
      /* the tabs say there's nothing yet */
    } finally {
      if (this.jobId() === id) this.analysisLoading.set(false);
    }
  }

  /** Upload the source export (.zip); bim-read reads it straight away. */
  async uploadSource(file: File): Promise<void> {
    const j = this.job();
    if (!j) throw new Error('The backend isn’t running.');
    const a = await this.api.upload<SourceAnalysis>(`/jobs/${encodeURIComponent(j.id)}/source`, file, file.name);
    this.analysis.set(a);
    this.job.set(await this.api.get<ApiJob>(`/jobs/${encodeURIComponent(j.id)}`));
    void this.activity.reload();
    void this.projects.reload();
  }

  /** Read the source again: fetch the picked report from its connection, or re-read the uploaded export. */
  async rereadSource(): Promise<void> {
    const j = this.job();
    if (!j) throw new Error('The backend isn’t running.');
    if (j.sourceObject) {
      await this.api.post(`/jobs/${encodeURIComponent(j.id)}/source/fetch`, {});
      await this.loadAnalysis(j.id);
      return;
    }
    this.analysis.set(await this.api.post<SourceAnalysis>(`/jobs/${encodeURIComponent(j.id)}/source/read`, {}));
    void this.activity.reload();
  }

  /** Delete this migration and its run folder. */
  /** Start over: clears what the stages wrote, reads the report again and runs every stage from the BI summary. */
  async restartMigration(): Promise<void> {
    await this.act('restart', {}, 'Couldn’t restart the migration');
    this.viewIndex.set(null);
    const j = this.job();
    if (j) void this.loadAnalysis(j.id);
  }

  async deleteMigration(): Promise<void> {
    const j = this.job();
    if (!j) return;
    await this.api.delete(`/jobs/${encodeURIComponent(j.id)}`);
    void this.activity.reload();
    void this.projects.reload();
  }

  async removeSource(): Promise<void> {
    const j = this.job();
    if (!j) return;
    await this.api.delete(`/jobs/${encodeURIComponent(j.id)}/source`);
    await this.loadAnalysis(j.id);
    void this.activity.reload();
  }

  /* ------------------------------------------------------------ Scope */

  /** The sample's objects, or the uploaded app's (from bim-read). */
  readonly scopeItems = computed<ScopeItem[]>(() => (this.isSample() ? SCOPE_ITEMS : this.analysis()?.scopeItems ?? []));
  readonly scopeCategories = computed<ScopeCategory[]>(() => (this.isSample() ? SCOPE_CATEGORIES : this.analysis()?.scopeCategories ?? []));

  private readonly sampleExcluded = signal<ReadonlySet<string>>(new Set(INITIALLY_EXCLUDED));
  private readonly liveExcluded = signal<ReadonlySet<string>>(new Set());
  /** Items the user left out. A visual is also out when its sheet is out. */
  readonly excluded = computed(() => (this.isSample() ? this.sampleExcluded() : this.liveExcluded()));

  private readonly sheetIdByName = computed(() => new Map(this.scopeItems().filter((i) => i.cat === 'Sheets').map((i) => [i.name, i.id])));

  /** Why an item is out of scope, or null when it's in. */
  outReason(item: ScopeItem): 'self' | 'sheet' | null {
    const ex = this.excluded();
    if (ex.has(item.id)) return 'self';
    const sheetId = item.sheet ? this.sheetIdByName().get(item.sheet) : undefined;
    return sheetId && ex.has(sheetId) ? 'sheet' : null;
  }

  readonly inScopeCount = computed(() => this.scopeItems().filter((i) => !this.outReason(i)).length);
  readonly scopeChanged = computed(() => {
    const ex = this.excluded();
    if (!this.isSample()) return ex.size > 0;
    return ex.size !== INITIALLY_EXCLUDED.length || INITIALLY_EXCLUDED.some((id) => !ex.has(id));
  });

  private scopeSaving: Promise<unknown> = Promise.resolve();

  private setExcluded(next: ReadonlySet<string>, summary: string): void {
    if (this.isSample()) {
      this.sampleExcluded.set(next);
      this.note('change', summary);
      return;
    }
    // Live: the backend keeps the scope (and logs the change); saves go one after another.
    this.liveExcluded.set(next);
    const id = this.jobId();
    const body = { excluded: [...next] };
    this.scopeSaving = this.scopeSaving
      .then(() => this.api.put(`/jobs/${encodeURIComponent(id)}/scope`, body))
      .then(() => this.activity.reload())
      .catch((e) => this.notify.error('Couldn’t save the scope', e));
  }

  toggleScope(id: string): void {
    const wasOut = this.excluded().has(id);
    const next = new Set(this.excluded());
    if (next.has(id)) next.delete(id); else next.add(id);
    const item = this.scopeItems().find((i) => i.id === id);
    this.setExcluded(next, `${wasOut ? 'included' : 'left out'} “${item?.name}”`);
  }

  setScope(ids: string[], included: boolean): void {
    const next = new Set(this.excluded());
    ids.forEach((id) => (included ? next.delete(id) : next.add(id)));
    this.setExcluded(next, `${included ? 'included' : 'left out'} ${ids.length} objects`);
  }

  resetScope(): void {
    this.setExcluded(new Set(this.isSample() ? INITIALLY_EXCLUDED : []), 'reset the scope');
  }
}

/** /api/jobs/{id}/analysis (bim-read). Shapes match the sample constants the tabs were designed with. */
export interface SourceAnalysis {
  available: boolean;
  reason?: 'no-input' | 'unsupported' | 'uploaded' | 'reading' | 'read-failed';
  /** The files this source takes (ATA's list), for the file input. */
  accept?: string;
  help?: string | null;
  /** reason 'uploaded' (sources without a reader here): what was uploaded; the agent reads it in Pre-check. */
  upload?: string;
  files?: string[];
  fileCount?: number;
  notes?: string[];
  packagedData?: string | null;
  /** The report picked from the source connection, while it is read or if reading failed. */
  object?: { id: string; name: string; folder?: string | null } | null;
  error?: string;
  source?: string;
  input?: string;
  app: string;
  format: string;
  readAt: string;
  inventory: { l: string; n: number }[];
  complexity: { level: string; score: number; cost: number; tag: string; buckets: Record<string, number>; drivers: { l: string; pts: number; n: number; tier: string }[] };
  facts: { k: string; v: string; mono?: boolean }[];
  preChecks: { check: string; state: 'pass' | 'warn' | 'fail'; detail: string; todo: string }[];
  /** Set when the app has nothing to migrate (no load script, master items or bound visuals); Start is refused. */
  blocker?: string;
  noEquivalent: { name: string; kind: string; why: string; options: string }[];
  tables: { name: string; source: string; fields: number; rows: string }[];
  measures: ScopeItem[];
  variables: { name: string; def: string; where: string }[];
  script: string;
  scriptLines: number;
  connections: { name: string; type: string }[];
  scopeItems: ScopeItem[];
  scopeCategories: ScopeCategory[];
}
