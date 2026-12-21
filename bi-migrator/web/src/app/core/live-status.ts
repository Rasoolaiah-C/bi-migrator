import type { LogLine } from './migration.store';

/**
 * A 1–5 word summary of what the agent is doing right now, from its latest activity line
 * ("Used Bash: node scripts/qlik-discover.py …" → "Discovering the app").
 */
export function liveStatus(line: LogLine | undefined, stage: string): string {
  if (!line) return `Starting ${stage}`;
  const t = line.text;
  if (line.kind === 'gate') return 'Running checks';
  if (line.kind === 'system') {
    if (/^Started Claude Code/.test(t)) return 'Starting the agent';
    if (/ready to download/.test(t)) return 'Packaging the files';
    return 'Working';
  }
  if (line.kind === 'agent') return 'Thinking';
  const m = /^Used ([\w-]+)(?::\s*(.*))?$/s.exec(t);
  const tool = m?.[1] ?? '';
  const detail = (m?.[2] ?? '').toLowerCase();
  if (tool.startsWith('mcp__')) return mcpPhrase(tool);
  switch (tool) {
    case 'Read': return readPhrase(detail);
    case 'Write':
    case 'Edit': return writePhrase(detail, tool === 'Edit');
    case 'Grep':
    case 'Glob': return 'Searching files';
    case 'Skill': return 'Opening a skill';
    case 'ToolSearch': return 'Loading tools';
    case 'TodoWrite': return 'Planning next steps';
    case 'Bash': return bashPhrase(detail);
    default: return 'Working';
  }
}

function readPhrase(d: string): string {
  if (d.endsWith('skill.md')) return 'Reading the skill';
  if (/[\\/]agents[\\/]/.test(d)) return 'Reading its instructions';
  if (/[\\/]contracts[\\/]/.test(d)) return 'Reading the contract';
  if (/source-extract/.test(d)) return 'Reading the source extract';
  if (/bi-summary/.test(d)) return 'Reading the BI summary';
  if (/build-plan/.test(d)) return 'Reading the build plan';
  if (/write-report/.test(d)) return 'Reading the write report';
  if (/script\.qvs|load.?script/.test(d)) return 'Reading the load script';
  if (/[\\/]objects[\\/]|sheet/.test(d)) return 'Reading the sheets';
  if (/measures|dimensions|variables/.test(d)) return 'Reading master items';
  if (/[\\/]scripts[\\/]/.test(d)) return 'Reading the skill’s scripts';
  if (/01-read[\\/]raw|[\\/]input[\\/]/.test(d)) return 'Reading source files';
  return 'Reading files';
}

function writePhrase(d: string, edit: boolean): string {
  if (/source-extract/.test(d)) return 'Writing the source extract';
  if (/read-notes/.test(d)) return 'Writing read notes';
  if (/bi-summary\.json/.test(d)) return 'Writing the BI summary';
  if (/bi-summary\.md/.test(d)) return 'Writing the summary for people';
  if (/review\.md/.test(d)) return 'Noting open questions';
  if (/build-plan/.test(d)) return 'Planning the build';
  if (/[\\/]build[\\/]/.test(d)) return 'Building the target';
  if (/write-report/.test(d)) return 'Writing the report';
  if (/[\\/]parity[\\/]/.test(d)) return 'Saving number checks';
  if (/stage-result/.test(d)) return 'Wrapping up';
  if (/[\\/]scratch[\\/]/.test(d)) return edit ? 'Fixing a helper script' : 'Writing a helper script';
  return edit ? 'Editing files' : 'Writing files';
}

function bashPhrase(d: string): string {
  if (/jsonschema|schema\.json/.test(d)) return 'Validating against the contract';
  if (/parity/.test(d)) return 'Checking the numbers';
  if (/discover|inventory|unbuild/.test(d)) return 'Discovering the app';
  if (/engine|qlik-engine|websocket/.test(d)) return 'Querying the source';
  if (/connections/.test(d)) return 'Reading data connections';
  if (/load_script|load-script|qvs/.test(d)) return 'Parsing the load script';
  if (/pbikit|pbip|tmdl|pbir/.test(d)) return 'Building the Power BI project';
  if (/qskit|qsdeploy/.test(d)) return 'Building QuickSight';
  if (/appgen|streamlit/.test(d)) return 'Building the Streamlit app';
  if (/twb|xmlw|tableau/.test(d)) return 'Building the Tableau workbook';
  if (/sigma/.test(d)) return 'Building in Sigma';
  if (/doctor|--version|which /.test(d)) return 'Checking the tools';
  if (/\b(node|python3?|py|ruby)\b/.test(d)) return 'Running a script';
  if (/^\s*(cd|ls|cat|head|tail|find|wc|sed|grep)\b|&&\s*(ls|cat|head)\b/.test(d)) return 'Looking around';
  if (/\b(mkdir|cp)\b/.test(d)) return 'Organising files';
  return 'Running a command';
}

function mcpPhrase(tool: string): string {
  const name = tool.split('__').pop() ?? '';
  const map: Record<string, string> = {
    check_extract: 'Checking the extract', check_summary: 'Checking the summary', check_plan: 'Checking the build plan',
    check_report: 'Checking the write report', check_parity: 'Checking the numbers', summary_approved: 'Checking the approval',
    list_gaps: 'Listing the gaps', list_parity_results: 'Reading number checks', read_report: 'Reading a report',
    qlik_assess: 'Assessing the app', qlik_inventory: 'Taking inventory', qlik_load_script: 'Reading the load script',
    qlik_extract: 'Extracting the app', list_readers: 'Listing readers',
  };
  return map[name] ?? `Using ${name.replace(/_/g, ' ')}`.slice(0, 40);
}

/** "1m 05s" */
export function elapsed(fromIso: string | null | undefined, now: number): string {
  if (!fromIso) return '';
  const s = Math.max(0, Math.round((now - new Date(fromIso).getTime()) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
