import { ChangeDetectionStrategy, ChangeDetectorRef, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { ConfirmationService } from 'primeng/api';
import { ConfirmDialog } from 'primeng/confirmdialog';
import { Dialog } from 'primeng/dialog';
import { InputText } from 'primeng/inputtext';
import { Select } from 'primeng/select';
import { Textarea } from 'primeng/textarea';
import { ToggleSwitch } from 'primeng/toggleswitch';
import { PtIcon } from '../../ui/icon';
import { Notify } from '../../core/notify.service';
import { Api } from '../../core/api.service';
import {
  AGENTS, Agent, CustomizeStore, Ecosystem, ExtKind, Extension, KIND_META, McpTransport, ROUTE_SCOPES, STAGES,
} from '../../core/customize.store';

type Source = 'all' | 'builtin' | 'yours';

interface Draft {
  id: string;
  kind: ExtKind;
  name: string;
  description: string;
  usedBy: Record<Agent, boolean>;
  routes: string;
  instructions: string;
  transport: McpTransport;
  endpoint: string;
  secrets: string;
  ecosystem: Ecosystem;
  version: string;
  when: 'Before' | 'After';
  stage: string;
  command: string;
  blocking: boolean;
}

@Component({
  selector: 'app-customize',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, ConfirmDialog, Dialog, InputText, Select, Textarea, ToggleSwitch, PtIcon],
  providers: [ConfirmationService],
  templateUrl: './customize.html',
  styleUrl: './customize.css',
})
export class Customize {
  protected readonly store = inject(CustomizeStore);
  private readonly notify = inject(Notify);
  private readonly confirm = inject(ConfirmationService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly api = inject(Api);

  protected readonly kinds: ExtKind[] = ['skill', 'mcp', 'package', 'utility'];
  protected readonly meta = KIND_META;
  /** The Assistant (the chat in the menu) uses MCP servers only. */
  protected agentsFor(kind: ExtKind): Agent[] {
    return kind === 'mcp' ? AGENTS : AGENTS.filter((a) => a !== 'Assistant');
  }
  protected readonly stages = STAGES;
  protected readonly routeScopes = ROUTE_SCOPES;
  protected readonly transports: McpTransport[] = ['Local command', 'Remote URL'];
  protected readonly ecosystems: Ecosystem[] = ['Python', 'npm', 'gem', 'NuGet'];
  protected readonly whens = ['Before', 'After'];

  /** ?kind=mcp opens a tab directly (the Assistant links to MCP servers). */
  protected readonly kind = signal<ExtKind>(
    ((k) => (['skill', 'mcp', 'package', 'utility'] as string[]).includes(k ?? '') ? (k as ExtKind) : 'skill')(inject(ActivatedRoute).snapshot.queryParamMap.get('kind')),
  );
  protected readonly source = signal<Source>('all');
  protected readonly query = signal('');

  protected readonly list = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.store.items().filter((i) =>
      i.kind === this.kind() &&
      (this.source() === 'all' || (this.source() === 'builtin') === i.builtIn) &&
      (!q || `${i.name} ${i.description} ${i.endpoint ?? ''} ${i.command ?? ''}`.toLowerCase().includes(q)),
    );
  });

  protected readonly sourceCounts = computed(() => {
    const all = this.store.items().filter((i) => i.kind === this.kind());
    return { all: all.length, builtin: all.filter((i) => i.builtIn).length, yours: all.filter((i) => !i.builtIn).length };
  });

  /* ------------------------------------------------------------ Tabs */

  /** Arrow keys, Home and End move between tabs (WAI-ARIA tabs pattern). */
  onTabKey(e: KeyboardEvent): void {
    const n = this.kinds.length;
    const i = this.kinds.indexOf(this.kind());
    const moves: Record<string, number> = { ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n, Home: 0, End: n - 1 };
    if (!(e.key in moves)) return;
    e.preventDefault();
    const k = this.kinds[moves[e.key]];
    this.kind.set(k);
    document.getElementById(`ktab-${k}`)?.focus();
  }

  /* ------------------------------------------------------------ Add / edit */

  protected readonly open = signal(false);
  protected readonly errors = signal<Record<string, string>>({});
  protected draft: Draft = this.blank('skill');

  protected readonly isEdit = signal(false);
  protected readonly dialogTitle = computed(() => this.isEdit() ? `Edit ${KIND_META[this.kind()].label}` : `Add ${KIND_META[this.kind()].a} ${KIND_META[this.kind()].label}`);

  private blank(kind: ExtKind): Draft {
    return {
      id: '', kind, name: '', description: '', usedBy: { 'Migration agent': true, 'Test agent': false, Assistant: kind === 'mcp' },
      routes: 'All routes', instructions: '', transport: 'Local command', endpoint: '', secrets: '',
      ecosystem: 'Python', version: '', when: 'After', stage: 'Semantic model', command: '', blocking: false,
    };
  }

  add(): void {
    this.draft = this.blank(this.kind());
    this.isEdit.set(false);
    this.errors.set({});
    this.open.set(true);
  }

  edit(x: Extension): void {
    this.draft = {
      ...this.blank(x.kind),
      ...x,
      usedBy: { 'Migration agent': x.usedBy.includes('Migration agent'), 'Test agent': x.usedBy.includes('Test agent'), Assistant: x.usedBy.includes('Assistant') },
      // Secret values are never read back; only their names are kept.
      secrets: '',
      instructions: x.instructions ?? '', endpoint: x.endpoint ?? '', version: x.version ?? '', command: x.command ?? '',
    } as Draft;
    this.isEdit.set(true);
    this.errors.set({});
    this.open.set(true);
  }

  onSkillFile(e: Event): void {
    const file = (e.target as HTMLInputElement).files?.[0];
    if (!file) return;
    file.text().then((text) => {
      this.draft = { ...this.draft, instructions: text, name: this.draft.name || file.name.replace(/\.md$/i, '') };
      this.errors.update((er) => ({ ...er, instructions: '' }));
      this.cdr.markForCheck();
    });
  }

  private validate(d: Draft): Record<string, string> {
    const er: Record<string, string> = {};
    if (!d.name.trim()) er['name'] = d.kind === 'package' ? 'Enter the package name.' : 'Give it a name.';
    if (d.kind !== 'package' && !this.agentsFor(d.kind).some((a) => d.usedBy[a])) er['usedBy'] = 'Pick at least one agent.';
    if (d.kind === 'skill' && !d.instructions.trim() && !d.description.trim()) er['instructions'] = 'Write the instructions, or upload a SKILL.md.';
    if (d.kind === 'mcp') {
      if (!d.endpoint.trim()) er['endpoint'] = d.transport === 'Remote URL' ? 'Enter the server URL.' : 'Enter the command that starts the server.';
      else if (d.transport === 'Remote URL' && !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(d.endpoint.trim())) er['endpoint'] = 'Use an https:// URL (http:// only for localhost).';
    }
    if (d.kind === 'package' && d.name.trim() && !/^[@a-zA-Z0-9][\w.\-/@]*$/.test(d.name.trim())) er['name'] = 'Package names use letters, numbers, dots, dashes, slashes and @.';
    if (d.kind === 'utility' && !d.command.trim()) er['command'] = 'Enter the command to run.';
    return er;
  }

  async save(): Promise<void> {
    const d = this.draft;
    const er = this.validate(d);
    this.errors.set(er);
    if (Object.keys(er).length) {
      queueMicrotask(() => document.getElementById(`f-${Object.keys(er)[0]}`)?.focus());
      return;
    }
    const prev = this.store.items().find((i) => i.id === d.id);
    const secretNames = d.secrets.split('\n').map((l) => l.split('=')[0].trim()).filter(Boolean).join(', ');
    const ext: Extension = {
      id: d.id, kind: d.kind, name: d.name.trim(), description: d.description.trim(), builtIn: false, enabled: prev?.enabled ?? true,
      usedBy: this.agentsFor(d.kind).filter((a) => d.usedBy[a]),
      ...(d.kind === 'skill' && { routes: d.routes, instructions: d.instructions }),
      ...(d.kind === 'mcp' && { transport: d.transport, endpoint: d.endpoint.trim(), secrets: secretNames || prev?.secrets, status: 'Not checked yet' as const }),
      ...(d.kind === 'package' && { ecosystem: d.ecosystem, version: d.version.trim() || 'latest', usedBy: AGENTS.filter((a) => d.usedBy[a]).length ? AGENTS.filter((a) => d.usedBy[a]) : ['Migration agent' as Agent] }),
      ...(d.kind === 'utility' && { when: d.when, stage: d.stage, command: d.command.trim(), blocking: d.blocking }),
    };
    // Secret values go to the backend encrypted and are dropped from the page.
    const secretLines = d.kind === 'mcp' ? d.secrets : '';
    d.secrets = '';
    try {
      await this.store.save(ext, secretLines);
      this.open.set(false);
      this.notify.success(this.isEdit() ? `Saved “${ext.name}”` : `Added “${ext.name}”`,
        this.api.online() ? 'The agents can use it from the next stage they run.' : 'Kept for this session; the backend isn’t running.');
    } catch (e) {
      this.notify.error('Couldn’t save it', e);
    }
  }

  toggle(x: Extension, on: boolean): void {
    this.store.setEnabled(x.id, on).catch((e) => this.notify.error(`Couldn’t switch ${on ? 'on' : 'off'} “${x.name}”`, e));
  }

  /** The Power BI Modeling MCP's licence: it refuses every tool until a person accepts it. */
  protected readonly pbiEula = signal<{ required: boolean; url?: string; accepted?: { by: string; at: string } | null } | null>(null);
  private readonly eulaLoad = this.api.whenReady().then(async (on) => {
    if (on) this.pbiEula.set(await this.api.get('/extensions/mv1/eula').catch(() => null) as never);
  });

  protected async acceptPbiEula(): Promise<void> {
    try {
      this.pbiEula.set(await this.api.post('/extensions/mv1/eula', {}));
      this.notify.success('Licence accepted', 'BI Migrator can now run the Power BI Modeling MCP for the build agent.');
    } catch (e) {
      this.notify.error('Couldn’t record the acceptance', e);
    }
  }

  protected readonly testing = signal(false);

  /** Starts the saved server (or connects to it), initializes it and lists its tools. */
  async testConnection(): Promise<void> {
    if (!this.isEdit()) {
      this.notify.info('Add it first', 'Save the server, then open it again to test it.');
      return;
    }
    this.testing.set(true);
    try {
      const r = await this.store.check(this.draft.id);
      if (!r) this.notify.notConnected('Test the MCP server');
      else if (r.status === 'Ready') this.notify.success(`${this.draft.name}: Ready`, r.checkDetail);
      else this.notify.info(`${this.draft.name}: ${r.status}`, r.checkDetail);
    } catch (e) {
      this.notify.error('Couldn’t test the server', e);
    } finally {
      this.testing.set(false);
    }
  }

  remove(x: Extension): void {
    this.confirm.confirm({
      header: `Remove “${x.name}”?`,
      message: `The agents stop using this ${KIND_META[x.kind].label}. You can add it again later.`,
      acceptLabel: 'Remove',
      rejectLabel: 'Cancel',
      acceptButtonStyleClass: 'btn btn--md btn--danger',
      rejectButtonStyleClass: 'btn btn--md',
      accept: () =>
        this.store.remove(x.id).then(
          () => this.notify.success(`Removed “${x.name}”`),
          (e) => this.notify.error('Couldn’t remove it', e),
        ),
    });
  }
}
