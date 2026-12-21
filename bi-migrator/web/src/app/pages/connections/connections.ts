import { ChangeDetectionStrategy, Component, OnInit, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { ConfirmationService } from 'primeng/api';
import { ConfirmDialog } from 'primeng/confirmdialog';
import { Dialog } from 'primeng/dialog';
import { InputText } from 'primeng/inputtext';
import { Password } from 'primeng/password';
import { Select } from 'primeng/select';
import { PtIcon } from '../../ui/icon';
import { PtToolTile } from '../../ui/tool-tile';
import { Notify } from '../../core/notify.service';
import { oneShotQueryParams } from '../../core/one-shot-param';
import {
  ConnKind, Connection, ConnectionsStore, DB_AUTH, DB_TYPES, DbType, NO_SECRET_AUTHS, TOOL_AUTH,
} from '../../core/connections.store';
import { TOOLS, ToolId } from '../../core/tools';

type Filter = 'all' | 'bi' | 'db' | 'fail';

/** 'Personal access token' → 'personal access token', but 'API key' stays 'API key'. */
const lowerFirst = (s: string) => (/^[A-Z]{2}/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));

interface Draft {
  id: string;
  kind: ConnKind;
  tool: ToolId;
  dbType: DbType;
  name: string;
  host: string;
  auth: string;
  secret: string;
  note: string;
}

@Component({
  selector: 'app-connections',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, ConfirmDialog, Dialog, InputText, Password, Select, PtIcon, PtToolTile],
  providers: [ConfirmationService],
  templateUrl: './connections.html',
  styleUrl: './connections.css',
})
export class Connections implements OnInit {
  protected readonly store = inject(ConnectionsStore);
  private readonly notify = inject(Notify);
  private readonly confirm = inject(ConfirmationService);
  private readonly router = inject(Router);
  private readonly clearParams = oneShotQueryParams();

  /** ?add=<tool id> opens Add connection for that tool (from New migration). */
  readonly add = input<string>();

  protected readonly tools = TOOLS;
  protected readonly toolOptions = Object.values(TOOLS).map((t) => ({ label: t.name, value: t.id }));
  protected readonly dbTypes = DB_TYPES;
  protected readonly authFor = TOOL_AUTH;

  protected readonly filter = signal<Filter>('all');
  protected readonly query = signal('');
  protected readonly selectedId = signal<string>('c1');

  protected readonly list = computed(() => {
    const q = this.query().trim().toLowerCase();
    return this.store.items().filter((c) =>
      (this.filter() === 'all' || (this.filter() === 'fail' ? c.state === 'fail' : c.kind === this.filter())) &&
      (!q || `${c.name} ${c.host} ${c.tool ? TOOLS[c.tool].name : c.dbType}`.toLowerCase().includes(q)),
    );
  });

  /** The chosen connection, else the first one shown; undefined when nothing matches the filter. */
  protected readonly selected = computed<Connection | undefined>(() => this.store.items().find((c) => c.id === this.selectedId()) ?? this.list().at(0));

  typeName(c: Connection): string {
    return c.kind === 'bi' && c.tool ? TOOLS[c.tool].name : c.dbType ?? '';
  }

  /** Two-part sign-ins are stored as one secret, first:second (split on the first colon). */
  pairHint(auth: string): string | null {
    return ({
      'Personal access token': this.draft.tool === 'tb' ? 'token-name:token-secret' : null,
      'API client ID and secret': 'client-id:client-secret', 'Client ID and secret': 'client-id:client-secret',
      'Username and password': 'username:password', 'API token and secret': 'token:secret',
      'Secret key (trusted auth)': 'username:secret-key', 'Service principal': 'client-id:client-secret',
    } as Record<string, string | null>)[auth] ?? null;
  }

  needsSecret(auth: string): boolean {
    return !NO_SECRET_AUTHS.includes(auth);
  }

  /** The connection being checked right now, if any. */
  protected readonly checking = signal<string | null>(null);

  async check(c: Connection): Promise<void> {
    if (this.checking()) return;
    this.checking.set(c.id);
    try {
      const r = await this.store.check(c.id);
      if (!r) this.notify.notConnected(`Check ${c.name}`);
      else if (r.state === 'ok') this.notify.success(`${r.name}: ${r.stateText}`, r.found ? `Found ${r.found}.` : undefined);
      else if (r.state === 'fail') this.notify.info(`${r.name}: ${r.stateText}`, r.checks.find((k) => k.state === 'fail')?.detail);
      else this.notify.info(`${r.name}: ${r.stateText}`, r.checks.at(-1)?.detail);
    } catch (e) {
      this.notify.error(`Couldn’t check ${c.name}`, e);
    } finally {
      this.checking.set(null);
    }
  }

  /* -------------------------------------------------- Add / edit */

  protected readonly open = signal(false);
  protected readonly isEdit = signal(false);
  protected readonly errors = signal<Record<string, string>>({});
  protected draft: Draft = this.blank();

  protected authOptions(): string[] {
    return this.draft.kind === 'bi' ? TOOL_AUTH[this.draft.tool].auths : DB_AUTH[this.draft.dbType];
  }

  protected hostLabel(): string {
    return this.draft.kind === 'bi' ? TOOL_AUTH[this.draft.tool].host : 'Server and database';
  }

  protected hostPlaceholder(): string {
    return this.draft.kind === 'bi' ? TOOL_AUTH[this.draft.tool].placeholder : this.draft.dbType === 'Snowflake' ? 'acme.eu-west-1 / SALES_DW' : 'sql-prod-02 / SalesDW';
  }

  private blank(tool: ToolId = 'ql'): Draft {
    return { id: '', kind: 'bi', tool, dbType: 'SQL Server', name: '', host: '', auth: TOOL_AUTH[tool].auths[0], secret: '', note: '' };
  }

  ngOnInit(): void {
    const t = this.add();
    if (t && t in TOOLS) {
      this.openAdd(t as ToolId);
      this.clearParams();
    }
  }

  openAdd(tool?: ToolId): void {
    this.draft = this.blank(tool);
    this.isEdit.set(false);
    this.errors.set({});
    this.open.set(true);
  }

  edit(c: Connection): void {
    this.draft = {
      id: c.id, kind: c.kind, tool: c.tool ?? 'ql', dbType: c.dbType ?? 'SQL Server', name: c.name, host: c.host, auth: c.auth,
      secret: '', note: c.note ?? '',
    };
    this.isEdit.set(true);
    this.errors.set({});
    this.open.set(true);
  }

  /** Closing the dialog, by any route, drops whatever secret was typed. */
  onVisible(visible: boolean): void {
    if (!visible) this.draft.secret = '';
    this.open.set(visible);
  }

  /** Keep the sign-in method valid when the type changes. */
  onTypeChange(): void {
    const opts = this.authOptions();
    if (!opts.includes(this.draft.auth)) this.draft.auth = opts[0];
  }

  async save(): Promise<void> {
    const d = this.draft;
    const prev = this.store.items().find((c) => c.id === d.id);
    const er: Record<string, string> = {};
    if (!d.name.trim()) er['name'] = 'Give the connection a name.';
    else if (this.store.items().some((c) => c.id !== d.id && c.name.toLowerCase() === d.name.trim().toLowerCase())) er['name'] = 'Another connection already has this name.';
    if (!d.host.trim()) er['host'] = `Enter the ${this.hostLabel().toLowerCase()}.`;
    const secretNeeded = this.needsSecret(d.auth);
    const keepsSecret = !!prev && prev.auth === d.auth && prev.secretSet;
    if (secretNeeded && !d.secret && !keepsSecret) er['secret'] = `Enter the ${lowerFirst(d.auth)}.`;
    this.errors.set(er);
    if (Object.keys(er).length) {
      queueMicrotask(() => document.getElementById(`cf-${Object.keys(er)[0]}`)?.focus());
      return;
    }
    const changedHow = !prev || prev.host !== d.host.trim() || prev.auth !== d.auth || !!d.secret;
    const conn: Connection = {
      id: d.id, kind: d.kind, name: d.name.trim(), host: d.host.trim(), auth: d.auth, note: d.note.trim() || undefined,
      ...(d.kind === 'bi' ? { tool: d.tool } : { dbType: d.dbType }),
      secretSet: secretNeeded && (!!d.secret || keepsSecret),
      // A new or changed sign-in has to be checked again.
      state: changedHow ? 'untested' : prev!.state,
      stateText: changedHow ? 'Not validated' : prev!.stateText,
      checks: changedHow ? [] : prev!.checks,
      checked: changedHow ? 'never' : prev!.checked,
      found: changedHow ? undefined : prev!.found,
      usedBy: prev?.usedBy ?? 0,
    };
    // The secret goes straight to the backend, which encrypts it, and is dropped from the page.
    const secret = secretNeeded ? d.secret : '';
    d.secret = '';
    try {
      const id = await this.store.save(conn, secret);
      this.selectedId.set(id);
      this.open.set(false);
      this.notify.success(this.isEdit() ? `Saved “${conn.name}”` : `Added “${conn.name}”`, 'Signing in to the tool isn’t checked yet, so it shows as not checked.');
    } catch (e) {
      this.notify.error('Couldn’t save the connection', e);
    }
  }

  remove(c: Connection): void {
    this.confirm.confirm({
      header: `Remove “${c.name}”?`,
      message: c.usedBy
        ? `${c.usedBy} migration${c.usedBy === 1 ? ' uses' : 's use'} it. They’ll need another connection before they can run again. Its saved sign-in is deleted from this computer.`
        : 'Its saved sign-in is deleted from this computer.',
      acceptLabel: 'Remove',
      rejectLabel: 'Cancel',
      acceptButtonStyleClass: 'btn btn--md btn--danger',
      rejectButtonStyleClass: 'btn btn--md',
      accept: () =>
        this.store.remove(c.id).then(
          () => {
            this.selectedId.set(this.list()[0]?.id ?? '');
            this.notify.success(`Removed “${c.name}”`);
          },
          (e) => this.notify.error('Couldn’t remove the connection', e),
        ),
    });
  }
}
