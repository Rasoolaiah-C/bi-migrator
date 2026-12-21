import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Select } from 'primeng/select';
import { PtIcon } from '../../ui/icon';
import { PtToolTile } from '../../ui/tool-tile';
import { Api, relativeWhen } from '../../core/api.service';
import { Notify } from '../../core/notify.service';
import { MigrationStore } from '../../core/migration.store';
import { SAMPLE_MIGRATION } from '../../core/sample-data';
import { CheckState, DATA_SOURCES, ENDPOINTS, MACHINE_CHECKS } from '../../core/source-data';
import { TOOLS, ToolId } from '../../core/tools';

const STATE_LABEL: Record<CheckState, string> = { pass: 'Passed', warn: 'Not checked', fail: 'Failed' };

interface ApiConn {
  id: string; name: string; host: string; auth: string; tool?: ToolId; secretSet: boolean;
  state: 'ok' | 'untested' | 'fail'; stateText: string; found?: string; checkedAt: string | null;
  checks: { name: string; state: 'ok' | 'untested' | 'fail'; detail: string }[];
}
interface ConnectView {
  ends: { role: 'Source' | 'Target'; tool: ToolId; connection: ApiConn | null; uploaded: boolean }[];
  dataSources: { name: string; type: string; where: string; tables: string[]; note: string | null }[];
  extracted: boolean;
  machine: { name: string; state: CheckState; detail: string }[];
  options: ApiConn[];
}
interface End {
  role: 'Source' | 'Target'; tool: ToolId; toolName: string; title: string;
  rows: { k: string; v: string; mono?: boolean }[];
  checks: { name: string; state: CheckState; detail: string }[];
  note: string; connId?: string; options: { label: string; value: string | null }[];
}
interface Src { name: string; kind: string; type: string; where: string; tables: string; state: CheckState; status: string; detail: string }

const toCheck = (s: 'ok' | 'untested' | 'fail'): CheckState => (s === 'ok' ? 'pass' : s === 'fail' ? 'fail' : 'warn');

/** Migration → Connect tab: what this migration reads from and builds for, and whether each answers. */
@Component({
  selector: 'app-connect',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, Select, PtIcon, PtToolTile],
  templateUrl: './connect.html',
  styles: `
    .ends { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(360px, 100%), 1fr)); gap: 20px; }
    .end__head { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
    .end__head > .stack { flex: 1 1 160px; }
    .end__actions { display: flex; flex-wrap: wrap; gap: 8px; }
    .end__pick { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .checks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
    .checks li { display: flex; gap: 10px; align-items: flex-start; font-size: 13px; }
    .checks .state { flex: none; width: 88px; justify-content: center; }
    .lock { display: flex; gap: 8px; font-size: 12px; color: var(--grey-700); padding-top: 12px; border-top: 1px solid var(--grey-100); }
    .src td { vertical-align: middle; }
  `,
})
export class Connect {
  protected readonly notify = inject(Notify);
  protected readonly store = inject(MigrationStore);
  private readonly api = inject(Api);
  protected readonly label = STATE_LABEL;

  private readonly live = signal<ConnectView | null>(null);
  protected readonly busy = signal<string | null>(null);
  protected readonly picking = signal<string | null>(null);
  protected pick: string | null = null;

  protected readonly isSample = this.store.isSample;

  constructor() {
    effect(() => {
      const id = this.store.jobId();
      const live = this.store.live() && !this.store.isSample();
      untracked(() => (live ? void this.load(id) : this.live.set(null)));
    });
  }

  private async load(id: string): Promise<void> {
    try {
      const v = await this.api.get<ConnectView>(`/jobs/${encodeURIComponent(id)}/connect`);
      if (this.store.jobId() === id) this.live.set(v);
    } catch (e) {
      this.notify.error('Couldn’t load the connections', e);
    }
  }

  protected readonly ends = computed<End[]>(() => {
    const v = this.live();
    if (!v) {
      return ENDPOINTS.map((e) => {
        const tool = e.role === 'Source' ? SAMPLE_MIGRATION.from : SAMPLE_MIGRATION.to;
        return { ...e, tool, toolName: TOOLS[tool].name, options: [] };
      });
    }
    return v.ends.map((e) => {
      const name = TOOLS[e.tool].name;
      const c = e.connection;
      const options = [
        { label: 'No connection', value: null },
        ...v.options.filter((o) => o.tool === e.tool || (e.tool === 'pb' && o.tool === 'fb')).map((o) => ({ label: o.name, value: o.id })),
      ];
      if (!c) {
        const uploaded = e.role === 'Source' && e.uploaded;
        return {
          role: e.role, tool: e.tool, toolName: name, options,
          title: uploaded ? 'Uploaded export' : 'No connection picked',
          rows: [{ k: 'Signs in with', v: 'Nothing yet' }],
          checks: [{ name: e.role === 'Source' ? 'Source' : 'Target', state: uploaded ? 'pass' : 'warn',
            detail: uploaded ? 'The agent reads the uploaded export. Pick a connection to let it read through the API too.'
              : e.role === 'Source' ? 'Upload an export on the Analysis tab, or pick a saved connection.'
                : 'The build is files only. Pick a connection so the agent can query the target for number checks.' }],
          note: 'Connections are added on the Connections page; their secrets are encrypted on this computer.',
        };
      }
      const so = e.role === 'Source' ? this.store.job()?.sourceObject : null;
      return {
        role: e.role, tool: e.tool, toolName: name, title: c.name, connId: c.id, options,
        rows: [
          ...(so ? [{ k: 'Report', v: `${so.name}${so.folder ? ' · ' + so.folder : ''}` }, { k: 'Report id', v: so.id, mono: true }] : []),
          { k: 'Address', v: c.host, mono: true },
          { k: 'Signs in with', v: `${c.auth}${c.secretSet ? ' (saved)' : ''}` },
          { k: 'Found', v: c.found ?? '—' },
          { k: 'Last checked', v: c.checkedAt ? relativeWhen(c.checkedAt) : 'never' },
        ],
        checks: c.checks.length ? c.checks.map((k) => ({ name: k.name, state: toCheck(k.state), detail: k.detail }))
          : [{ name: 'Sign-in', state: 'warn', detail: 'Not checked yet. Use Check again.' }],
        note: e.role === 'Source'
          ? 'The agent signs in with this connection for Pre-check. The secret is set only in its process for that run, never in the prompt or files. The source is only read.'
          : 'Used for number checks against the target. Nothing is published from BI Migrator yet.',
      };
    });
  });

  protected readonly sources = computed<Src[]>(() => {
    const v = this.live();
    if (!v) return DATA_SOURCES.map((s) => ({ ...s }));
    return v.dataSources.map((s) => {
      const inline = !s.type || s.type === 'inline or file';
      return {
        name: s.name, kind: inline ? 'In the report' : s.type === 'folder' ? 'Files' : 'Database', type: inline ? 'Inline or file' : s.type,
        where: s.where || '—', tables: s.tables.join(', ') || '—', state: 'warn' as CheckState,
        status: inline ? 'Rebuild as data' : 'Not checked',
        detail: s.note || (inline ? 'Data typed into the report or read from a file: the target gets it as entered data or needs it landed in the warehouse.'
          : 'Found in the source extract. The target queries it directly; access is checked when it is built.'),
      };
    });
  });
  protected readonly sourcesNote = computed(() => (this.live() && !this.live()!.extracted ? 'Pre-check hasn’t written the source extract yet.' : ''));

  protected readonly machine = computed(() => this.live()?.machine ?? MACHINE_CHECKS);
  protected readonly machinePassed = computed(() => this.machine().filter((c) => c.state === 'pass').length);
  protected readonly toLook = computed(() => this.sources().filter((s) => s.state !== 'pass').length);

  async checkAgain(e: End): Promise<void> {
    if (!e.connId) {
      this.notify.info(`Nothing to check for the ${e.role.toLowerCase()}`, 'Pick a saved connection first.');
      return;
    }
    this.busy.set(e.role);
    try {
      const c = await this.api.post<ApiConn>(`/data-sources/${encodeURIComponent(e.connId)}/check`, {});
      (c.state === 'ok' ? this.notify.success.bind(this.notify) : this.notify.info.bind(this.notify))(`${c.name}: ${c.stateText}`, c.found ? `Found ${c.found}.` : undefined);
      await this.load(this.store.jobId());
    } catch (err) {
      this.notify.error(`Couldn’t check ${e.title}`, err);
    } finally {
      this.busy.set(null);
    }
  }

  startChange(e: End): void {
    if (this.isSample()) {
      this.notify.info('Change ' + e.role.toLowerCase(), 'The Sales Analysis sample is fixed data.');
      return;
    }
    this.pick = e.connId ?? null;
    this.picking.set(e.role);
  }

  async saveChange(e: End): Promise<void> {
    const j = this.store.job();
    if (!j) return;
    try {
      await this.api.patch(`/jobs/${encodeURIComponent(j.id)}/connections`,
        e.role === 'Source' ? { sourceConnectionId: this.pick } : { targetConnectionId: this.pick });
      this.picking.set(null);
      await this.load(j.id);
    } catch (err) {
      this.notify.error(`Couldn’t change the ${e.role.toLowerCase()}`, err);
    }
  }

  async recheckAll(): Promise<void> {
    if (this.isSample()) {
      this.notify.info('Re-check data sources', 'The Sales Analysis sample is fixed data.');
      return;
    }
    for (const e of this.ends()) if (e.connId) await this.checkAgain(e);
    await this.load(this.store.jobId());
  }
}
