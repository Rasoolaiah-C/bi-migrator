// Render check in Power BI Desktop (Windows): open a generated PBIP, refresh it, query every
// visual through Desktop's local Analysis Services engine, and flag visuals that would look
// wrong — without needing screenshots of the source report. Optional page screenshots.
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).
//
//   const exe = findDesktop();                       // null when Desktop isn't installed
//   const run = runDesktop({ exe, pbipDir, queries, screenshot, workDir });
//   const findings = assessVisuals(plan.visuals, run); // pure: heuristics only
//
// Desktop is started on a temporary copy of the project (so its cache files never land in
// the output) and every process it starts is closed again.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function findDesktop() {
  if (process.platform !== 'win32') return null;
  const cands = [
    process.env.PBI_DESKTOP_EXE,
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft Power BI Desktop', 'bin', 'PBIDesktop.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Power BI Desktop', 'bin', 'PBIDesktop.exe'),
  ].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  // Microsoft Store install
  const r = spawnSync('powershell', ['-NoProfile', '-Command', "(Get-AppxPackage -Name 'Microsoft.MicrosoftPowerBIDesktop' | Select-Object -First 1).InstallLocation"], { encoding: 'utf8' });
  const loc = (r.stdout || '').trim();
  const exe = loc && path.join(loc, 'bin', 'PBIDesktop.exe');
  return exe && fs.existsSync(exe) ? exe : null;
}

// a copy of the project with another page opened first (Desktop opens pages.json's activePageName)
function projectCopy(pbipDir, pageId) {
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'pbi-check-'));
  fs.cpSync(pbipDir, dst, { recursive: true, filter: (s) => !/[\\/]\.pbi([\\/]|$)/.test(s) });
  if (pageId) {
    for (const rep of fs.readdirSync(dst).filter((n) => n.endsWith('.Report'))) {
      const pj = path.join(dst, rep, 'definition', 'pages', 'pages.json');
      if (!fs.existsSync(pj)) continue;
      const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
      j.activePageName = pageId;
      fs.writeFileSync(pj, JSON.stringify(j, null, 2));
    }
  }
  const pbip = fs.readdirSync(dst).find((n) => n.endsWith('.pbip'));
  if (!pbip) throw new Error(`no .pbip in ${pbipDir}`);
  return { dir: dst, pbip: path.join(dst, pbip) };
}

export function pageIds(pbipDir) {
  for (const rep of fs.readdirSync(pbipDir).filter((n) => n.endsWith('.Report'))) {
    const pj = path.join(pbipDir, rep, 'definition', 'pages', 'pages.json');
    if (fs.existsSync(pj)) {
      const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
      return (j.pageOrder || []).map((id) => {
        const pg = path.join(pbipDir, rep, 'definition', 'pages', id, 'page.json');
        let name = id; try { name = JSON.parse(fs.readFileSync(pg, 'utf8')).displayName || id; } catch { /* keep id */ }
        return { id, name };
      });
    }
  }
  return [];
}

// one Desktop session: open, refresh, model health, run queries, optional screenshot, close
function session({ exe, pbip, queries = [], screenshot, timeoutSec = 240, keepOpen = false }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pbi-run-'));
  const req = path.join(tmp, 'req.json'); const out = path.join(tmp, 'res.json'); const ps = path.join(tmp, 'run.ps1');
  fs.writeFileSync(req, JSON.stringify({ exe, pbip, queries, screenshot: screenshot || '', timeoutSec, keepOpen }));
  fs.writeFileSync(ps, PS, 'utf8');
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-Req', req, '-Out', out], { encoding: 'utf8', timeout: (timeoutSec + 180) * 1000, windowsHide: true });
  let res;
  try { res = JSON.parse(fs.readFileSync(out, 'utf8').replace(/^\uFEFF/, '')); } catch { res = { ok: false, error: (r.stderr || r.stdout || r.error?.message || 'no result').trim().slice(0, 2000) }; }
  fs.rmSync(tmp, { recursive: true, force: true });
  return res;
}

// Open the project itself (not a copy) in Power BI Desktop, load its data and leave the window
// open for the person. A converted .pbip carries no data cache, so Desktop otherwise shows every
// visual as (Blank) until Refresh is clicked. -> { ok, error?, model }
export function openWithData({ exe, pbip, timeoutSec = 300 }) {
  return session({ exe, pbip, timeoutSec, keepOpen: true });
}

export function runDesktop({ exe, pbipDir, queries, screenshotDir, pages = pageIds(pbipDir), timeoutSec, log = () => {} }) {
  const shots = [];
  const first = projectCopy(pbipDir, pages[0]?.id);
  log(`opening ${path.basename(first.pbip)} in Power BI Desktop`);
  const main = session({ exe, pbip: first.pbip, queries, screenshot: screenshotDir && path.join(screenshotDir, 'page-1.png'), timeoutSec });
  fs.rmSync(first.dir, { recursive: true, force: true });
  if (screenshotDir && main.shot) shots.push({ page: pages[0]?.name || 'page 1', file: main.shot });
  if (main.ok && screenshotDir) {
    pages.slice(1).forEach((pg, i) => {
      const c = projectCopy(pbipDir, pg.id);
      log(`screenshot of page ${i + 2}: ${pg.name}`);
      const s = session({ exe, pbip: c.pbip, screenshot: path.join(screenshotDir, `page-${i + 2}.png`), timeoutSec });
      fs.rmSync(c.dir, { recursive: true, force: true });
      shots.push(s.shot ? { page: pg.name, file: s.shot } : { page: pg.name, error: s.error || 'no screenshot' });
    });
  }
  return { ...main, screenshots: shots };
}

// ------------------------------------------------------------------ heuristics

const TIMEISH = /(^|[\s_.])(date|day|month|year|week|quarter|period|time)([\s_.]|$)/i;
const DATE_TEXT = /^\s*(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})(\s|T|$)/;
const AXIS_CHARTS = new Set(['clusteredColumnChart', 'clusteredBarChart', 'columnChart', 'barChart', 'hundredPercentStackedColumnChart', 'hundredPercentStackedBarChart', 'lineChart', 'areaChart', 'stackedAreaChart', 'lineClusteredColumnComboChart', 'lineStackedColumnComboChart', 'waterfallChart', 'funnel', 'ribbonChart']);
const SLICE_CHARTS = new Set(['pieChart', 'donutChart']);
const LINE_CHARTS = new Set(['lineChart', 'areaChart', 'stackedAreaChart']);

// plan visuals (parity-plan.json "visuals") + a runDesktop result -> findings
//   { level: 'fail'|'warn', visual, page, check, detail }
export function assessVisuals(visuals, run, { crowded = 50, slices = 12, legend = 30 } = {}) {
  const out = [];
  const add = (level, v, check, detail, extra = {}) => out.push({ level, visual: v?.title || v?.visualId || '(model)', page: v?.page || '', check, detail, ...(v?.visualId ? { visualId: v.visualId } : {}), ...(v?.objectId ? { objectId: v.objectId } : {}), ...extra });
  if (!run.ok) { add('fail', null, 'open', `Power BI Desktop could not open or refresh the project: ${run.error || 'unknown error'}`); return out; }
  for (const e of run.model?.partitionErrors || []) add('fail', null, 'refresh', `table ${e.table}: ${e.error}`);
  for (const e of run.model?.columnErrors || []) add('fail', null, 'column', `${e.table}[${e.column}]: ${e.error}`);
  for (const e of run.model?.measureErrors || []) add('fail', null, 'measure', `[${e.measure}]: ${e.error}`);
  for (const t of run.model?.emptyTables || []) add('fail', null, 'refresh', `table ${t} loaded no rows`);
  // an empty result is a failure, never a pass: no tables, or pages with no visuals
  if (run.model && run.model.tableCount === 0) add('fail', null, 'no-tables', 'the model has no tables, so no visual can show data — the source load script was not converted');
  if (!(visuals || []).filter((v) => !v.kind || v.kind === 'chart').length) add('fail', null, 'no-visuals', 'the report has no visuals with data — every page is empty');

  const byId = new Map((run.results || []).map((r) => [r.id, r]));
  for (const v of visuals || []) {
    if (v.kind && v.kind !== 'chart') continue;
    const r = byId.get(v.visualId);
    if (!r) continue;
    if (r.error) { add('fail', v, 'query', `the visual's query fails: ${r.error}`); continue; }
    if (!r.rowCount) { add('fail', v, 'empty', 'the visual shows no data'); continue; }
    const cols = r.columns || [];
    const rows = r.rows || [];
    const measCols = (v.measures || []).map((m) => cols.findIndex((c) => c === `[${m.measure}]` || c === m.measure || c.endsWith(`[${m.measure}]`)));
    (v.measures || []).forEach((m, i) => {
      const k = measCols[i];
      if (k >= 0 && rows.length && rows.every((row) => row[k] === null || row[k] === '')) add('fail', v, 'blank-measure', `${m.sourceCaption || m.measure} is blank everywhere`);
    });
    const dims = v.dimensions || [];
    const colOf = (d) => cols.findIndex((c) => c.endsWith(`[${d.column}]`));
    const distinct = (d) => { const k = colOf(d); return k < 0 ? null : new Set(rows.map((row) => row[k])).size; };
    const truncated = r.rowCount > rows.length;
    const role = (name) => (v.roles?.[name] || []);
    const axisDim = dims.find((d) => role('Category').includes(d.column) || role('Group').includes(d.column) || role('Rows').includes(d.column)) || dims[0];
    const type = v.visualType || '';
    if (axisDim && (AXIS_CHARTS.has(type) || SLICE_CHARTS.has(type) || type === 'treemap')) {
      const n = truncated && role('Category').length <= 1 ? r.rowCount : distinct(axisDim);
      const timeish = axisDim.dataType === 'dateTime' || TIMEISH.test(axisDim.sourceField || '') || TIMEISH.test(axisDim.column || '');
      if (n === 1 && (timeish || LINE_CHARTS.has(type))) add('fail', v, 'single-point-axis', `the axis ${axisDim.sourceField || axisDim.column} has one value, so the ${LINE_CHARTS.has(type) ? 'line is a single point' : 'chart is a single bar'}`);
      if (n > crowded && !v.topN && AXIS_CHARTS.has(type)) add('warn', v, 'crowded-axis', `${n} categories on the axis of ${axisDim.sourceField || axisDim.column} with no Top N — the source most likely limited, scrolled or filtered it`, { count: n, field: axisDim.sourceField || axisDim.column });
      if (n > slices && SLICE_CHARTS.has(type)) add('warn', v, 'too-many-slices', `${n} slices`);
    }
    const legendDim = dims.find((d) => role('Series').includes(d.column));
    if (legendDim) { const n = distinct(legendDim); if (n > legend) add('warn', v, 'crowded-legend', `${n} entries in the legend (${legendDim.sourceField || legendDim.column})`); }
    const types = r.types || [];
    for (const d of dims) {
      const k = colOf(d);
      // real dates come back as DateTime (serialised as ISO text): only text columns are checked
      if (k < 0 || d.dataType === 'dateTime' || (types[k] && types[k] !== 'String')) continue;
      const vals = rows.map((row) => row[k]).filter((x) => typeof x === 'string' && x).slice(0, 50);
      if (vals.length >= 3 && vals.filter((x) => DATE_TEXT.test(x)).length / vals.length > 0.8) add('warn', v, 'date-as-text', `${d.sourceField || d.column} holds dates as text (e.g. "${vals[0]}") — it sorts as text and has no date hierarchy`);
    }
  }
  return out;
}

export function findingsMarkdown(findings, run, { title = 'Power BI Desktop check' } = {}) {
  const fails = findings.filter((f) => f.level === 'fail');
  const warns = findings.filter((f) => f.level === 'warn');
  const L = [`# ${title}`, '', run.ok ? `Opened and refreshed in Power BI Desktop ${run.version || ''} — ${run.results?.length || 0} visual queries run.` : 'Power BI Desktop could not open the project.', '',
    `**${fails.length} problem(s), ${warns.length} warning(s).**`, ''];
  if (findings.length) {
    L.push('| Level | Page | Visual | Check | Detail |', '|---|---|---|---|---|');
    for (const f of [...fails, ...warns]) L.push(`| ${f.level} | ${f.page} | ${String(f.visual).replace(/\|/g, '\\|')} | ${f.check} | ${String(f.detail).replace(/\|/g, '\\|').replace(/\n/g, ' ')} |`);
  }
  if (run.screenshots?.length) L.push('', '## Pages', '', ...run.screenshots.map((s) => (s.file ? `- ${s.page}: \`${s.file}\`` : `- ${s.page}: no screenshot (${s.error})`)));
  return `${L.join('\n')}\n`;
}

// ------------------------------------------------------------------ PowerShell side
const PS = String.raw`param([string]$Req, [string]$Out)
$ErrorActionPreference = 'Stop'
$r = Get-Content -Raw -Encoding UTF8 $Req | ConvertFrom-Json
$res = [ordered]@{ ok = $false; results = @(); model = [ordered]@{ partitionErrors = @(); columnErrors = @(); measureErrors = @(); emptyTables = @() } }
$started = @()
function Save { [IO.File]::WriteAllText($Out, ($res | ConvertTo-Json -Depth 8 -Compress), [Text.Encoding]::UTF8) }
try {
  $bin = Split-Path $r.exe
  $res.version = (Get-Item $r.exe).VersionInfo.ProductVersion -replace '\s.*$', ''
  Add-Type -Path (Join-Path $bin 'Microsoft.PowerBI.AdomdClient.dll')
  $before = @(Get-Process PBIDesktop -ErrorAction SilentlyContinue | ForEach-Object Id)
  Start-Process $r.exe -ArgumentList ('"' + $r.pbip + '"') | Out-Null
  $deadline = (Get-Date).AddSeconds([int]$r.timeoutSec); $port = $null; $proc = $null
  while ((Get-Date) -lt $deadline -and -not $port) {
    Start-Sleep -Seconds 3
    $new = @(Get-Process PBIDesktop -ErrorAction SilentlyContinue | Where-Object { $before -notcontains $_.Id })
    $started = @($new | ForEach-Object Id)
    foreach ($p in $new) {
      $kid = Get-CimInstance Win32_Process -Filter "Name='msmdsrv.exe' and ParentProcessId=$($p.Id)" | Select-Object -First 1
      if ($kid) {
        $l = Get-NetTCPConnection -State Listen -OwningProcess $kid.ProcessId -ErrorAction SilentlyContinue | Where-Object LocalAddress -eq '127.0.0.1' | Select-Object -First 1
        if ($l) { $port = $l.LocalPort; $proc = $p; break }
      }
    }
  }
  if (-not $port) { throw 'Power BI Desktop did not load the model in time' }
  $cn = $null
  function Rows($text, $max) {
    $cmd = $cn.CreateCommand(); $cmd.CommandText = $text; $cmd.CommandTimeout = 120
    $rd = $cmd.ExecuteReader(); $cols = @(); $types = @(); for ($i = 0; $i -lt $rd.FieldCount; $i++) { $cols += $rd.GetName($i); $types += $rd.GetFieldType($i).Name }
    $rows = New-Object System.Collections.ArrayList; $n = 0
    while ($rd.Read()) {
      $n++
      if ($n -le $max) {
        $row = @(); for ($i = 0; $i -lt $rd.FieldCount; $i++) { $v = $rd.GetValue($i); if ($v -is [DBNull]) { $v = $null } elseif ($v -is [DateTime]) { $v = $v.ToString('s') }; $row += ,$v }
        [void]$rows.Add($row)
      }
    }
    $rd.Close()
    return [ordered]@{ columns = $cols; types = $types; rows = $rows.ToArray(); rowCount = $n }
  }
  # the engine listens before Desktop has attached the project's model (longer on a busy or
  # low-memory machine): wait until it lists the model's database, up to the same deadline
  $db = $null
  while (-not $db) {
    try {
      if (-not $cn) { $cn = New-Object Microsoft.AnalysisServices.AdomdClient.AdomdConnection("Data Source=localhost:$port"); $cn.Open() }
      $cat = Rows 'SELECT [CATALOG_NAME] FROM $SYSTEM.DBSCHEMA_CATALOGS' 1
      if ($cat.rowCount -gt 0) { $db = @($cat.rows)[0][0] }
    } catch { if ($cn) { try { $cn.Close() } catch { } }; $cn = $null }
    if (-not $db) {
      if ((Get-Date) -gt $deadline) { throw 'Power BI Desktop started but did not load the model in time' }
      Start-Sleep -Seconds 3
    }
  }
  $cmd = $cn.CreateCommand(); $cmd.CommandTimeout = [int]$r.timeoutSec
  $cmd.CommandText = '{"refresh":{"type":"full","objects":[{"database":"' + $db + '"}]}}'
  try { [void]$cmd.ExecuteNonQuery() } catch { $res.model.partitionErrors += [ordered]@{ table = '(refresh)'; error = $_.Exception.Message } }
  $tables = @{}; foreach ($t in (Rows 'SELECT [ID],[Name] FROM $SYSTEM.TMSCHEMA_TABLES' 1000).rows) { $tables["$($t[0])"] = $t[1] }
  $res.model.tableCount = $tables.Count
  foreach ($p in (Rows 'SELECT [TableID],[State],[ErrorMessage] FROM $SYSTEM.TMSCHEMA_PARTITIONS' 1000).rows) { if ($p[2]) { $res.model.partitionErrors += [ordered]@{ table = $tables["$($p[0])"]; error = $p[2] } } }
  foreach ($c in (Rows 'SELECT [TableID],[ExplicitName],[ErrorMessage] FROM $SYSTEM.TMSCHEMA_COLUMNS' 5000).rows) { if ($c[2]) { $res.model.columnErrors += [ordered]@{ table = $tables["$($c[0])"]; column = $c[1]; error = $c[2] } } }
  foreach ($m in (Rows 'SELECT [Name],[ErrorMessage] FROM $SYSTEM.TMSCHEMA_MEASURES' 5000).rows) { if ($m[1]) { $res.model.measureErrors += [ordered]@{ measure = $m[0]; error = $m[1] } } }
  foreach ($t in $tables.Values) {
    try { $c = (Rows ("EVALUATE ROW(""n"", COUNTROWS('" + ($t -replace "'", "''") + "'))") 1).rows[0][0]; if (-not $c) { $res.model.emptyTables += $t } } catch { }
  }
  foreach ($q in $r.queries) {
    $one = [ordered]@{ id = $q.id }
    try { $x = Rows $q.dax 2000; $one.columns = $x.columns; $one.types = $x.types; $one.rows = $x.rows; $one.rowCount = $x.rowCount } catch { $one.error = $_.Exception.Message }
    $res.results += $one
  }
  $cn.Close()
  if ($r.screenshot) {
    Add-Type -AssemblyName System.Drawing
    Add-Type @"
using System; using System.Runtime.InteropServices;
public class PbiWin {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr dc, uint f);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public struct RECT { public int L, T, R, B; }
}
"@
    [PbiWin]::SetProcessDPIAware() | Out-Null
    Start-Sleep -Seconds 10
    $h = (Get-Process -Id $proc.Id).MainWindowHandle
    [PbiWin]::ShowWindow($h, 3) | Out-Null
    Start-Sleep -Seconds 3
    $rc = New-Object PbiWin+RECT; [PbiWin]::GetWindowRect($h, [ref]$rc) | Out-Null
    $bmp = New-Object Drawing.Bitmap ($rc.R - $rc.L), ($rc.B - $rc.T)
    $g = [Drawing.Graphics]::FromImage($bmp); $dc = $g.GetHdc(); [PbiWin]::PrintWindow($h, $dc, 2) | Out-Null; $g.ReleaseHdc($dc)
    New-Item -ItemType Directory -Force (Split-Path $r.screenshot) | Out-Null
    $bmp.Save($r.screenshot, [Drawing.Imaging.ImageFormat]::Png)
    $res.shot = $r.screenshot
  }
  $res.ok = $true
} catch {
  $res.error = $_.Exception.Message
} finally {
  # close only what this check opened: the window holding this project (by process, or by
  # the project's name in the title) — never another Desktop window the user has open
  if (-not $r.keepOpen) {
    $name = [IO.Path]::GetFileNameWithoutExtension($r.pbip)
    foreach ($id in $started) {
      $p = Get-Process -Id $id -ErrorAction SilentlyContinue
      if ($p -and (($proc -and $p.Id -eq $proc.Id) -or $p.MainWindowTitle -like "$name*")) {
        Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
        try { $p.WaitForExit(30000) | Out-Null } catch { }
      }
    }
    Start-Sleep -Seconds 2  # let its engine release the port and files before the next session
  }
  Save
}
`;
