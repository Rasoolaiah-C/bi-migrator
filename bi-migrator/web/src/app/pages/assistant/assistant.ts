import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, computed, effect, inject, signal, untracked, viewChild } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { ConfirmationService } from 'primeng/api';
import { ConfirmDialog } from 'primeng/confirmdialog';
import { Api, relativeWhen } from '../../core/api.service';
import { Notify } from '../../core/notify.service';
import { PtIcon } from '../../ui/icon';
import { renderMarkdown } from '../../ui/markdown';

interface Tool { id: string; name: string; vendor: string; enabled: boolean; usable: boolean; status: string; detail: string; builtIn: boolean }
interface ChatRow { id: string; title: string; jobId: string | null; costUsd: number; createdAt: string; updatedAt: string; busy: boolean; waiting?: boolean }
interface Approval { id: string; title: string; server: string; tool: string; fields: { name: string; value: string }[]; state: string }
interface Step { server: string; tool: string; detail: string; warn?: boolean; approval?: 'approved' | 'rejected' }
interface Message { id: number; role: 'user' | 'assistant' | 'error'; text: string; at: string; data: { steps?: Step[]; seconds?: number; costUsd?: number } }
interface Chat extends ChatRow { messages: Message[]; live: { steps: Step[]; text: string; seconds: number; approvals: Approval[] } | null }
interface Overview { chats: ChatRow[]; tools: Tool[]; ready: boolean; agent: string }

const SUGGESTIONS = [
  { icon: 'activity', text: 'Where does each of my migrations stand, and what is waiting on me?' },
  { icon: 'list-checks', text: 'Plan the Asset Management migration as epics and stories, then draft them for Jira.' },
  { icon: 'book', text: 'Find our Confluence pages about Power BI standards and summarise the rules that matter for a migration.' },
  { icon: 'terminal', text: 'What changed in my repository this week? Summarise the commits and what is not committed yet.' },
  { icon: 'info', text: 'How do I connect a new Tableau server and start a migration from it?' },
  { icon: 'zap', text: 'Explain the difference between a Qlik set expression and a DAX CALCULATE filter, with an example.' },
] as const;

/**
 * The Assistant: a chat about anything in BI Migrator and the BI work around it. It knows the app's live state,
 * reads the migrations' files and the docs, and uses the MCP servers given to it in Customize (Jira and Confluence,
 * Git, anything you add). It asks before it changes anything outside the chat.
 */
@Component({
  selector: 'app-assistant',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, RouterLink, PtIcon, ConfirmDialog],
  providers: [ConfirmationService],
  templateUrl: './assistant.html',
  styleUrl: './assistant.css',
})
export class Assistant {
  private readonly api = inject(Api);
  private readonly notify = inject(Notify);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly confirm = inject(ConfirmationService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly suggestions = SUGGESTIONS;
  protected readonly when = relativeWhen;
  protected readonly md = renderMarkdown;

  private readonly params = toSignal(this.route.paramMap, { requireSync: true });
  private readonly query = toSignal(this.route.queryParamMap, { requireSync: true });
  protected readonly chatId = computed(() => this.params().get('id'));
  /** Opened from a migration (?job=…): a new chat starts about it. */
  protected readonly jobId = computed(() => this.query().get('job'));

  protected readonly overview = signal<Overview | null>(null);
  protected readonly chat = signal<Chat | null>(null);
  protected readonly offline = signal(false);
  protected readonly draft = signal('');
  protected readonly sending = signal(false);
  protected readonly openSteps = signal<Set<number>>(new Set());
  protected readonly filter = signal('');
  protected readonly deciding = signal<string | null>(null);
  protected readonly notes = signal<Record<string, string | undefined>>({});
  protected readonly openFields = signal<Set<string>>(new Set());

  protected readonly tools = computed(() => this.overview()?.tools ?? []);
  protected readonly readyTools = computed(() => this.tools().filter((t) => t.usable && t.status === 'Ready'));
  protected readonly chats = computed(() => {
    const q = this.filter().trim().toLowerCase();
    return (this.overview()?.chats ?? []).filter((c) => !q || c.title.toLowerCase().includes(q));
  });
  protected readonly busy = computed(() => !!this.chat()?.busy || this.sending());

  private readonly log = viewChild<ElementRef<HTMLElement>>('log');
  private readonly box = viewChild<ElementRef<HTMLTextAreaElement>>('box');
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    void this.loadOverview();
    effect(() => {
      const id = this.chatId();
      untracked(() => {
        this.chat.set(null);
        this.openSteps.set(new Set());
        if (id) void this.loadChat(id);
        queueMicrotask(() => this.box()?.nativeElement.focus());
      });
    });
    effect(() => {
      const q = this.query().get('q');
      if (q) untracked(() => this.draft.set(q));
    });
    this.destroyRef.onDestroy(() => this.timer && clearTimeout(this.timer));
  }

  private async loadOverview(): Promise<void> {
    try {
      this.overview.set(await this.api.get<Overview>('/assistant'));
      this.offline.set(false);
    } catch {
      this.offline.set(true);
    }
  }

  private async loadChat(id: string): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    try {
      const c = await this.api.get<Chat>(`/assistant/chats/${encodeURIComponent(id)}`);
      if (this.chatId() !== id) return;
      const wasBusy = this.chat()?.busy;
      const grew = (c.messages.length !== (this.chat()?.messages.length ?? -1)) || (c.live?.steps.length ?? 0) !== (this.chat()?.live?.steps.length ?? 0);
      this.chat.set(c);
      if (grew) this.scrollDown();
      if (c.busy) this.timer = setTimeout(() => void this.loadChat(id), 1500);
      else if (wasBusy) void this.loadOverview();
    } catch (e) {
      if (this.chatId() === id) {
        this.notify.error('Couldn’t open the chat', e);
        void this.router.navigate(['/assistant']);
      }
    }
  }

  private scrollDown(): void {
    requestAnimationFrame(() => {
      const el = this.log()?.nativeElement;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }

  protected use(text: string): void {
    this.draft.set(text);
    this.box()?.nativeElement.focus();
  }

  protected onKey(e: KeyboardEvent): void {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void this.send();
    }
  }

  protected async send(): Promise<void> {
    const text = this.draft().trim();
    if (!text || this.busy()) return;
    this.sending.set(true);
    try {
      const id = this.chatId();
      if (id) {
        const c = await this.api.post<Chat>(`/assistant/chats/${encodeURIComponent(id)}/messages`, { text });
        this.draft.set('');
        this.chat.set(c);
        this.scrollDown();
        this.timer = setTimeout(() => void this.loadChat(id), 1200);
      } else {
        const c = await this.api.post<Chat>('/assistant/chats', { text, jobId: this.jobId() });
        this.draft.set('');
        void this.loadOverview();
        await this.router.navigate(['/assistant', c.id]);
      }
    } catch (e) {
      this.notify.error('Couldn’t send the message', e);
    } finally {
      this.sending.set(false);
    }
  }

  protected async stop(): Promise<void> {
    const id = this.chatId();
    if (!id) return;
    try {
      await this.api.post(`/assistant/chats/${encodeURIComponent(id)}/stop`);
    } catch (e) {
      this.notify.error('Couldn’t stop it', e);
    }
  }

  protected remove(c: ChatRow, ev?: Event): void {
    ev?.stopPropagation();
    ev?.preventDefault();
    this.confirm.confirm({
      header: `Delete “${c.title}”?`,
      message: 'This removes the conversation. Anything it already did in Jira, Confluence or git stays as it is.',
      acceptLabel: 'Delete', rejectLabel: 'Keep it', acceptButtonStyleClass: 'btn btn--danger', rejectButtonStyleClass: 'btn',
      accept: async () => {
        try {
          await this.api.delete(`/assistant/chats/${encodeURIComponent(c.id)}`);
          await this.loadOverview();
          if (this.chatId() === c.id) void this.router.navigate(['/assistant']);
        } catch (e) {
          this.notify.error('Couldn’t delete the chat', e);
        }
      },
    });
  }

  /** The person's answer on an approval card. */
  protected async decide(a: Approval, decision: 'approve' | 'approve_all' | 'reject'): Promise<void> {
    const id = this.chatId();
    if (!id) return;
    this.deciding.set(a.id + decision);
    try {
      const c = await this.api.post<Chat>(`/assistant/chats/${encodeURIComponent(id)}/approvals/${a.id}/decide`,
        { decision, note: this.notes()[a.id] ?? '' });
      this.chat.set(c);
    } catch (e) {
      this.notify.error('Couldn’t send your answer', e);
    } finally {
      this.deciding.set(null);
    }
  }

  protected setNote(id: string, v: string): void {
    this.notes.update((n) => ({ ...n, [id]: v }));
  }

  protected toggleFields(id: string): void {
    this.openFields.update((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  protected toggleSteps(id: number): void {
    this.openSteps.update((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  protected stepLabel(s: Step): string {
    const what = s.server ? `${s.server}: ${s.tool}` : s.tool;
    return s.detail ? `${what} · ${s.detail}` : what;
  }

  protected meta(m: Message): string {
    const n = m.data?.steps?.filter((s) => !s.warn).length ?? 0;
    const parts = [n ? `${n} step${n === 1 ? '' : 's'}` : '', m.data?.seconds ? `${Math.round(m.data.seconds)} s` : '',
      m.data?.costUsd ? `$${m.data.costUsd.toFixed(2)}` : ''];
    return parts.filter(Boolean).join(' · ');
  }

  protected toolState(t: Tool): 'ok' | 'warn' | 'off' {
    if (!t.enabled || !t.usable) return 'off';
    return t.status === 'Ready' ? 'ok' : 'warn';
  }
}
