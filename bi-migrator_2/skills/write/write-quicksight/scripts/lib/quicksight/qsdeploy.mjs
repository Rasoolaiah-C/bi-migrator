// Deploy a converter's quicksight/ output to Amazon Quick Sight through the AWS CLI.
// Canonical copy: shared/lib/quicksight/ (vendored into every *-to-quicksight plugin).
//
// Uses your AWS CLI sign-in (profile, SSO or environment keys); nothing is printed or stored.
// Idempotent: each dataset / the analysis / the dashboard is created when missing and updated
// when it already exists (same ids on every run), then shared with --owner. The dashboard's
// new version is published. Creation errors from Quick Sight are reported verbatim.
//
//   deploy({ work, account, region, profile, owner, run })   run: injectable for tests

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ACCOUNT, REGION, DS_PLACEHOLDER } from './qskit.mjs';

export const ACTIONS = {
  dataset: ['quicksight:DescribeDataSet', 'quicksight:DescribeDataSetPermissions', 'quicksight:PassDataSet', 'quicksight:DescribeIngestion', 'quicksight:ListIngestions', 'quicksight:UpdateDataSet', 'quicksight:DeleteDataSet', 'quicksight:CreateIngestion', 'quicksight:CancelIngestion', 'quicksight:UpdateDataSetPermissions'],
  analysis: ['quicksight:RestoreAnalysis', 'quicksight:UpdateAnalysisPermissions', 'quicksight:DeleteAnalysis', 'quicksight:DescribeAnalysisPermissions', 'quicksight:QueryAnalysis', 'quicksight:DescribeAnalysis', 'quicksight:UpdateAnalysis'],
  dashboard: ['quicksight:DescribeDashboard', 'quicksight:ListDashboardVersions', 'quicksight:UpdateDashboardPermissions', 'quicksight:QueryDashboard', 'quicksight:UpdateDashboard', 'quicksight:DeleteDashboard', 'quicksight:DescribeDashboardPermissions', 'quicksight:UpdateDashboardPublishedVersion'],
};

export class AwsError extends Error {
  constructor(msg, code) { super(msg); this.code = code; }
}

// default runner: `aws <service> <command> --cli-input-json file://… --output json`
export function awsCli({ profile, region, tmpDir }) {
  let n = 0;
  return (service, command, input) => {
    const args = [service, command, '--output', 'json'];
    if (region) args.push('--region', region);
    if (profile) args.push('--profile', profile);
    if (input) {
      fs.mkdirSync(tmpDir, { recursive: true });
      const f = path.join(tmpDir, `${String(++n).padStart(3, '0')}-${command}.json`);
      fs.writeFileSync(f, JSON.stringify(input));
      args.push('--cli-input-json', `file://${f}`);
    }
    let r = spawnSync('aws', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (r.error && r.error.code === 'ENOENT' && process.platform === 'win32') {
      r = spawnSync('aws', args.map((x) => (/[\s&|<>^"]/.test(x) ? `"${x.replace(/"/g, '\\"')}"` : x)), { encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024 });
    }
    if (r.error) throw new AwsError(r.error.code === 'ENOENT' ? 'the AWS CLI (aws) is not installed or not on PATH — https://aws.amazon.com/cli/' : r.error.message, 'NoCli');
    if (r.status !== 0) {
      const err = String(r.stderr || '').trim();
      const code = /\(([A-Za-z]+Exception)\)/.exec(err)?.[1] || /\(([A-Za-z]+)\)/.exec(err)?.[1] || 'Error';
      throw new AwsError(err.slice(0, 2000) || `aws ${service} ${command} exited ${r.status}`, code);
    }
    return r.stdout.trim() ? JSON.parse(r.stdout) : {};
  };
}

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const fill = (o, account, region) => JSON.parse(JSON.stringify(o).replaceAll(ACCOUNT, account).replaceAll(REGION, region));

// "alice" -> user ARN in the identity region; "group/analysts" -> group ARN; full ARNs pass through
export function principalArn(owner, { account, region, namespace = 'default' }) {
  if (!owner) return null;
  if (/^arn:/.test(owner)) return owner;
  const m = /^(user|group)\/(.+)$/.exec(owner);
  const [kind, rest] = m ? [m[1], m[2]] : ['user', owner];
  return `arn:aws:quicksight:${region}:${account}:${kind}/${rest.includes('/') ? rest : `${namespace}/${rest}`}`;
}

export function loadOutput(work) {
  const dir = path.join(work, 'quicksight');
  if (!fs.existsSync(path.join(dir, 'analysis.json'))) throw new Error(`${dir}/analysis.json missing — run migrate.mjs first`);
  const rd = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
  const datasets = fs.readdirSync(path.join(dir, 'datasets')).filter((f) => f.endsWith('.json')).sort().map((f) => rd(path.join(dir, 'datasets', f)));
  const validation = fs.existsSync(path.join(work, 'validation.json')) ? rd(path.join(work, 'validation.json')) : { errors: [] };
  return { datasets, analysis: rd(path.join(dir, 'analysis.json')), dashboard: rd(path.join(dir, 'dashboard.json')), validation };
}

export function resolveIdentity({ account, region, run }) {
  let acct = account || process.env.AWS_ACCOUNT_ID;
  let reg = region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (!acct) acct = run('sts', 'get-caller-identity').Account;
  if (!reg) throw new Error('no AWS region: pass --region (or set AWS_REGION) — the region where Amazon Quick Sight is enabled');
  return { account: acct, region: reg };
}

// polls a describe call until the status settles
async function settle(run, describe, input, statusOf, { tries = 60, delay = 3000 } = {}) {
  for (let i = 0; i < tries; i++) {
    const r = run('quicksight', describe, input);
    const { status, errors } = statusOf(r);
    if (/_SUCCESSFUL$/.test(status)) return { status, errors };
    if (/_FAILED$/.test(status)) return { status, errors };
    await sleep(delay);
  }
  return { status: 'TIMEOUT', errors: [] };
}

function exists(run, describe, input) {
  try { return run('quicksight', describe, input); } catch (e) {
    if (e.code === 'ResourceNotFoundException') return null;
    throw e;
  }
}

// identityRegion: where the Quick Sight users live (often us-east-1); defaults to region
export async function deploy({ work, account, region, identityRegion, profile, owner, namespace, run, dashboard = true, log = () => {}, pollDelay }) {
  const out = loadOutput(work);
  if (out.validation.errors?.length) throw new Error(`validation.json lists ${out.validation.errors.length} error(s) — fix them (re-run migrate.mjs) before deploying`);
  const runner = run || awsCli({ profile, region, tmpDir: path.join(work, 'quicksight', '.deploy') });
  const id = resolveIdentity({ account, region, run: runner });
  const ownerArn = principalArn(owner, { account: id.account, region: identityRegion || id.region, namespace });
  if (!ownerArn) throw new Error('--owner is required: the Quick Sight user or group (name, user/<name>, group/<name> or ARN) who will see the datasets, analysis and dashboard in the console');
  const datasets = out.datasets.map((d) => fill(d, id.account, id.region));
  for (const d of datasets) {
    for (const p of Object.values(d.PhysicalTableMap)) {
      if (String((p.RelationalTable || p.CustomSql).DataSourceArn).includes(DS_PLACEHOLDER)) throw new Error(`dataset '${d.Name}' has no data source — map its connection in sources.json and re-run migrate.mjs`);
    }
  }
  const result = { account: id.account, region: id.region, owner: ownerArn, datasets: [], at: new Date().toISOString() };
  const acct = { AwsAccountId: id.account };

  for (const d of datasets) {
    const key = { ...acct, DataSetId: d.DataSetId };
    const had = exists(runner, 'describe-data-set', key);
    if (had) {
      runner('quicksight', 'update-data-set', d);
      runner('quicksight', 'update-data-set-permissions', { ...key, GrantPermissions: [{ Principal: ownerArn, Actions: ACTIONS.dataset }] });
    } else runner('quicksight', 'create-data-set', { ...d, Permissions: [{ Principal: ownerArn, Actions: ACTIONS.dataset }] });
    log(`dataset ${d.Name}: ${had ? 'updated' : 'created'}`);
    result.datasets.push({ id: d.DataSetId, name: d.Name, action: had ? 'updated' : 'created', arn: `arn:aws:quicksight:${id.region}:${id.account}:dataset/${d.DataSetId}` });
  }

  const an = fill(out.analysis, id.account, id.region);
  const aKey = { ...acct, AnalysisId: an.AnalysisId };
  const hadA = exists(runner, 'describe-analysis', aKey);
  if (hadA) {
    runner('quicksight', 'update-analysis', an);
    runner('quicksight', 'update-analysis-permissions', { ...aKey, GrantPermissions: [{ Principal: ownerArn, Actions: ACTIONS.analysis }] });
  } else runner('quicksight', 'create-analysis', { ...an, Permissions: [{ Principal: ownerArn, Actions: ACTIONS.analysis }] });
  const aStat = await settle(runner, 'describe-analysis', aKey, (r) => ({ status: r.Analysis?.Status, errors: r.Analysis?.Errors || [] }), pollDelay !== undefined ? { delay: pollDelay } : {});
  result.analysis = { id: an.AnalysisId, action: hadA ? 'updated' : 'created', status: aStat.status, errors: aStat.errors, url: `https://${id.region}.quicksight.aws.amazon.com/sn/analyses/${an.AnalysisId}` };
  log(`analysis ${an.Name}: ${result.analysis.action} — ${aStat.status}`);

  if (dashboard && /_SUCCESSFUL$/.test(aStat.status)) {
    const db = fill(out.dashboard, id.account, id.region);
    const dKey = { ...acct, DashboardId: db.DashboardId };
    const hadD = exists(runner, 'describe-dashboard', dKey);
    let r;
    if (hadD) {
      r = runner('quicksight', 'update-dashboard', db);
      runner('quicksight', 'update-dashboard-permissions', { ...dKey, GrantPermissions: [{ Principal: ownerArn, Actions: ACTIONS.dashboard }] });
    } else r = runner('quicksight', 'create-dashboard', { ...db, Permissions: [{ Principal: ownerArn, Actions: ACTIONS.dashboard }] });
    const version = Number(String(r.VersionArn || '').split('/').pop()) || undefined;
    const dStat = await settle(runner, 'describe-dashboard', { ...dKey, ...(version ? { VersionNumber: version } : {}) }, (x) => ({ status: x.Dashboard?.Version?.Status, errors: x.Dashboard?.Version?.Errors || [] }), pollDelay !== undefined ? { delay: pollDelay } : {});
    if (hadD && version && /_SUCCESSFUL$/.test(dStat.status)) runner('quicksight', 'update-dashboard-published-version', { ...dKey, VersionNumber: version });
    result.dashboard = { id: db.DashboardId, action: hadD ? 'updated' : 'created', version, status: dStat.status, errors: dStat.errors, url: `https://${id.region}.quicksight.aws.amazon.com/sn/dashboards/${db.DashboardId}` };
    log(`dashboard ${db.Name}: ${result.dashboard.action} — ${dStat.status}`);
  } else if (dashboard) result.dashboard = { skipped: `analysis status ${aStat.status} — fix the errors above, then deploy again` };

  fs.writeFileSync(path.join(work, 'deploy.json'), JSON.stringify(result, null, 2) + '\n');
  return result;
}
