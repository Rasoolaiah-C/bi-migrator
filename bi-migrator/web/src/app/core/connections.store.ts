import { Injectable, computed, inject, signal } from '@angular/core';
import { ActivityStore } from './activity.store';
import { Api, relativeWhen } from './api.service';
import { ToolId } from './tools';

/**
 * Connections: the BI tools and databases this computer can sign in to.
 * Secrets never reach the front end in a real build — the backend encrypts them on this
 * computer and only says whether one is set. This sample keeps no secret values at all.
 */

export type ConnKind = 'bi' | 'db';
export type DbType = 'SQL Server' | 'Snowflake' | 'PostgreSQL' | 'Oracle' | 'Databricks';
export type ConnState = 'ok' | 'untested' | 'fail';

export const DB_TYPES: DbType[] = ['SQL Server', 'Snowflake', 'PostgreSQL', 'Oracle', 'Databricks'];

/** How each tool signs in, and what its address is called. */
export const TOOL_AUTH: Record<ToolId, { host: string; placeholder: string; auths: string[]; items: string }> = {
  ql: { host: 'Tenant host', placeholder: 'acme.eu.qlikcloud.com', auths: ['API key'], items: 'apps' },
  tb: { host: 'Site URL', placeholder: 'https://prod-uk-a.online.tableau.com/#/site/acme', auths: ['Personal access token'], items: 'workbooks' },
  pb: { host: 'Workspace', placeholder: 'Finance (Prod)', auths: ['Microsoft sign-in', 'Service principal'], items: 'reports' },
  fb: { host: 'Workspace', placeholder: 'Finance (Prod)', auths: ['Microsoft sign-in', 'Service principal'], items: 'items' },
  lk: { host: 'Instance URL', placeholder: 'https://acme.cloud.looker.com', auths: ['API client ID and secret'], items: 'dashboards' },
  ts: { host: 'Cluster URL', placeholder: 'https://acme.thoughtspot.cloud', auths: ['Secret key (trusted auth)', 'Username and password'], items: 'Liveboards' },
  do: { host: 'Instance', placeholder: 'acme.domo.com', auths: ['API client ID and secret'], items: 'cards' },
  om: { host: 'Instance URL', placeholder: 'https://acme.omniapp.co', auths: ['API key'], items: 'dashboards' },
  sg: { host: 'Organisation URL', placeholder: 'https://app.sigmacomputing.com/acme', auths: ['API client ID and secret'], items: 'workbooks' },
  qs: { host: 'AWS account and region', placeholder: '123456789012 · eu-west-1', auths: ['AWS profile', 'Access key'], items: 'dashboards' },
  st: { host: 'Deploy folder or Community Cloud URL', placeholder: '~/apps or https://share.streamlit.io/acme', auths: ['None (local folder)', 'GitHub token'], items: 'apps' },
  cg: { host: 'Cognos URL', placeholder: 'https://cognos.acme.com/ibmcognos', auths: ['API key', 'Username and password'], items: 'reports' },
  gd: { host: 'Organisation URL', placeholder: 'https://acme.cloud.gooddata.com', auths: ['API token'], items: 'dashboards' },
  hx: { host: 'Workspace URL', placeholder: 'https://app.hex.tech/acme', auths: ['API token', 'Project export file (none)'], items: 'projects' },
  mb: { host: 'Instance URL', placeholder: 'https://metabase.acme.com', auths: ['API key'], items: 'dashboards' },
  ms: { host: 'Library URL', placeholder: 'https://acme.cloud.strategy.com/MicroStrategyLibrary', auths: ['Username and password', 'Identity token'], items: 'dossiers' },
  md: { host: 'Workspace', placeholder: 'acme', auths: ['API token and secret'], items: 'reports' },
  ss: { host: 'Instance URL', placeholder: 'https://acme.sisense.com', auths: ['API token'], items: 'dashboards' },
  sf: { host: 'Spotfire Server URL', placeholder: 'https://spotfire.acme.com', auths: ['Client ID and secret', 'Analysis files (none)'], items: 'analyses' },
};

export const DB_AUTH: Record<DbType, string[]> = {
  'SQL Server': ['Windows sign-in', 'SQL login'],
  Snowflake: ['Key pair', 'Username and password', 'SSO (browser)'],
  PostgreSQL: ['Username and password'],
  Oracle: ['Username and password'],
  Databricks: ['Personal access token', 'OAuth (browser)'],
};

/** Sign-in methods with no secret to type here (a browser or the OS handles it). */
export const NO_SECRET_AUTHS = ['Microsoft sign-in', 'Windows sign-in', 'SSO (browser)', 'OAuth (browser)', 'AWS profile', 'None (local folder)', 'Project export file (none)', 'Analysis files (none)'];

export interface Connection {
  id: string;
  kind: ConnKind;
  tool?: ToolId;
  dbType?: DbType;
  name: string;
  host: string;
  auth: string;
  secretSet: boolean;
  state: ConnState;
  stateText: string;
  checks: { name: string; state: ConnState; detail: string }[];
  found?: string;
  usedBy: number;
  checked: string;
  note?: string;
}

const pass = (name: string, detail: string) => ({ name, state: 'ok' as const, detail });
const fail = (name: string, detail: string) => ({ name, state: 'fail' as const, detail });

const INITIAL: Connection[] = [
  { id: 'c1', kind: 'bi', tool: 'ql', name: 'Acme Qlik Cloud (EU)', host: 'acme.eu.qlikcloud.com', auth: 'API key', secretSet: true, state: 'ok', stateText: 'Validated', found: '42 apps', usedBy: 9, checked: '2h ago', note: 'Analytics team’s production tenant',
    checks: [pass('Qlik Cloud sign-in', 'Signed in as svc-bi-migrator.'), pass('Engine reachable', 'Engine 12.2155.0 answered from this computer.')] },
  { id: 'c2', kind: 'bi', tool: 'ql', name: 'Northwind Sandbox', host: 'northwind-dev.eu.qlikcloud.com', auth: 'API key', secretSet: true, state: 'fail', stateText: 'Will not sign in', found: '12 apps', usedBy: 0, checked: 'yesterday',
    checks: [fail('Qlik Cloud sign-in', 'The tenant returned 401: the API key has expired or was revoked. Generate a new key under Profile settings → API keys and paste it here.')] },
  { id: 'c3', kind: 'bi', tool: 'tb', name: 'acme · Tableau Cloud', host: 'https://prod-uk-a.online.tableau.com/#/site/acme', auth: 'Personal access token', secretSet: true, state: 'ok', stateText: 'Validated', found: '128 workbooks', usedBy: 6, checked: '1h ago',
    checks: [pass('Tableau sign-in', 'Signed in with token “bi-migrator”; it expires in 11 days.'), pass('Can publish', 'Creator role on project “Migrated”.')] },
  { id: 'c4', kind: 'bi', tool: 'pb', name: 'Finance (Prod)', host: 'Finance (Prod)', auth: 'Microsoft sign-in', secretSet: false, state: 'ok', stateText: 'Validated', found: '64 reports', usedBy: 11, checked: 'Today 08:39',
    checks: [pass('Microsoft sign-in', 'Token valid for 54 more minutes; it refreshes on its own.'), pass('Workspace role', 'Contributor: can create semantic models and reports.')] },
  { id: 'c5', kind: 'bi', tool: 'pb', name: 'Sales (Dev)', host: 'Sales (Dev)', auth: 'Microsoft sign-in', secretSet: false, state: 'untested', stateText: 'Not validated', usedBy: 1, checked: 'never', checks: [] },
  { id: 'c6', kind: 'bi', tool: 'lk', name: 'Acme Looker', host: 'https://acme.cloud.looker.com', auth: 'API client ID and secret', secretSet: true, state: 'ok', stateText: 'Validated', found: '57 dashboards', usedBy: 3, checked: '3h ago',
    checks: [pass('Looker API', 'API 4.0 answered; the client can read LookML projects.')] },
  { id: 'c7', kind: 'bi', tool: 'ts', name: 'Acme ThoughtSpot', host: 'https://acme.thoughtspot.cloud', auth: 'Secret key (trusted auth)', secretSet: true, state: 'ok', stateText: 'Validated', found: '23 Liveboards', usedBy: 2, checked: '2h ago',
    checks: [pass('ThoughtSpot sign-in', 'Trusted auth token issued for svc-bi-migrator.')] },
  { id: 'c8', kind: 'bi', tool: 'do', name: 'Acme Domo', host: 'acme.domo.com', auth: 'API client ID and secret', secretSet: true, state: 'fail', stateText: 'Will not sign in', usedBy: 4, checked: '3h ago',
    checks: [fail('Domo API', 'Returned 401. The client is missing the “data” scope. Add it in Domo under Admin → Authentication → Client, then check again.')] },
  { id: 'c9', kind: 'bi', tool: 'sg', name: 'Acme Sigma', host: 'https://app.sigmacomputing.com/acme', auth: 'API client ID and secret', secretSet: true, state: 'ok', stateText: 'Validated', found: '31 workbooks', usedBy: 3, checked: '18m ago',
    checks: [pass('Sigma API', 'Signed in; the client can create workbooks in “Migrated”.')] },
  { id: 'c10', kind: 'bi', tool: 'om', name: 'Acme Omni', host: 'https://acme.omniapp.co', auth: 'API key', secretSet: true, state: 'ok', stateText: 'Validated', found: '19 dashboards', usedBy: 2, checked: 'yesterday',
    checks: [pass('Omni API', 'Signed in; can push to model branches.')] },
  { id: 'd1', kind: 'db', dbType: 'SQL Server', name: 'SalesDW', host: 'sql-prod-02 / SalesDW', auth: 'SQL login', secretSet: true, state: 'ok', stateText: 'Reachable', usedBy: 7, checked: '3h ago',
    checks: [pass('Server reachable', 'Answered on port 1433.'), pass('Can read', 'SELECT on dbo.FactSales and dbo.DimCustomer.')] },
  { id: 'd2', kind: 'db', dbType: 'Snowflake', name: 'Snowflake_DW', host: 'acme.eu-west-1 / SALES_DW', auth: 'Key pair', secretSet: true, state: 'ok', stateText: 'Reachable', usedBy: 5, checked: '3h ago',
    checks: [pass('Account reachable', 'Warehouse BI_WH resumed and answered.'), pass('Role can read', 'BI_READER sees SALES_DW.PUBLIC (RETURNS has no rows).')] },
  { id: 'd3', kind: 'db', dbType: 'SQL Server', name: 'SQL_CRM', host: 'crm-sql01.corp.local / CRM', auth: 'Windows sign-in', secretSet: false, state: 'fail', stateText: 'Not reachable', usedBy: 1, checked: 'yesterday',
    checks: [fail('Server reachable', 'Did not answer on port 1433 within 10 seconds. Check the server name, or that this computer is on the corporate network or VPN.')] },
];

@Injectable({ providedIn: 'root' })
export class ConnectionsStore {
  private readonly api = inject(Api);
  readonly items = signal<Connection[]>(INITIAL);
  private seq = 100;

  constructor() {
    this.api.whenReady().then((on) => { if (on) void this.reload(); });
  }

  /** True once the list comes from the backend (until then it is the offline sample). */
  readonly fromBackend = signal(false);

  async reload(): Promise<void> {
    try {
      this.items.set((await this.api.get<ApiConnection[]>('/data-sources')).map(fromApi));
      this.fromBackend.set(true);
    } catch {
      /* keep what is shown */
    }
  }

  readonly counts = computed(() => {
    const l = this.items();
    return { bi: l.filter((c) => c.kind === 'bi').length, db: l.filter((c) => c.kind === 'db').length, fail: l.filter((c) => c.state === 'fail').length };
  });

  forTool(tool: ToolId): Connection[] {
    // Power BI and Fabric share workspaces.
    const same = (t?: ToolId) => t === tool || (['pb', 'fb'].includes(tool) && ['pb', 'fb'].includes(t ?? ''));
    return this.items().filter((c) => c.kind === 'bi' && same(c.tool));
  }

  /**
   * Add or edit. `secret` goes straight to the backend, which encrypts it; it is never kept here.
   * Leave it empty on edit to keep the stored one.
   */
  async save(c: Connection, secret = ''): Promise<string> {
    const isEdit = this.items().some((x) => x.id === c.id);
    if (this.api.online()) {
      const body = { name: c.name, host: c.host, auth: c.auth, note: c.note ?? null, ...(secret ? { secret } : {}) };
      const saved = fromApi(isEdit
        ? await this.api.patch<ApiConnection>(`/data-sources/${encodeURIComponent(c.id)}`, body)
        : await this.api.post<ApiConnection>('/data-sources', { ...body, kind: c.kind, ...(c.kind === 'bi' ? { tool: c.tool } : { dbType: c.dbType }) }));
      this.items.update((l) => (isEdit ? l.map((x) => (x.id === c.id ? saved : x)) : [...l, saved]));
      this.activity.reload();
      return saved.id;
    }
    if (isEdit) {
      this.items.update((l) => l.map((x) => (x.id === c.id ? c : x)));
      this.activity.log({ type: 'setup', text: `edited the connection “${c.name}”` });
      return c.id;
    }
    const id = `c${this.seq++}`;
    this.items.update((l) => [...l, { ...c, id }]);
    this.activity.log({ type: 'setup', text: `added the connection “${c.name}”`, detail: `${c.host} · ${c.auth}` });
    return id;
  }

  /** Signs in to the tool from the backend (Qlik Cloud API keys today) and stores what it found. */
  async check(id: string): Promise<Connection | null> {
    if (!this.api.online()) return null;
    const c = fromApi(await this.api.post<ApiConnection>(`/data-sources/${encodeURIComponent(id)}/check`, {}));
    this.items.update((l) => l.map((x) => (x.id === id ? c : x)));
    this.activity.reload();
    return c;
  }

  async remove(id: string): Promise<void> {
    const c = this.items().find((x) => x.id === id);
    if (this.api.online()) {
      await this.api.delete(`/data-sources/${encodeURIComponent(id)}`);
      this.items.update((l) => l.filter((x) => x.id !== id));
      this.activity.reload();
      return;
    }
    this.items.update((l) => l.filter((x) => x.id !== id));
    if (c) this.activity.log({ type: 'setup', text: `removed the connection “${c.name}” and its saved sign-in` });
  }

  private readonly activity = inject(ActivityStore);
}

type ApiConnection = Omit<Connection, 'checked'> & { checkedAt: string | null };

function fromApi({ checkedAt, ...c }: ApiConnection): Connection {
  return { ...c, checked: checkedAt ? relativeWhen(checkedAt) : 'never' };
}