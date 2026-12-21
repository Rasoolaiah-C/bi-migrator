import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
const home = process.argv[2];
const imp = (p) => import(pathToFileURL(path.join(home, p)).href);
// reader: parse a sample .twb with the exported Tableau reader
const twb = await imp('read/read-tableau/scripts/lib/twb.mjs');
const find = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? find(path.join(d, e.name)) : e.name.endsWith('.twb') ? [path.join(d, e.name)] : []);
const sample = find(path.join(home, 'read/read-tableau/samples'))[0];
const fn = ['parseWorkbook', twb.parseWorkbook];
const ir = fn[1](fs.readFileSync(sample, 'utf8'));
console.log('reader ok:', fn[0], path.basename(sample), 'keys:', Object.keys(ir).slice(0, 8).join(','));
// writer: neutral formula from the example summary -> DAX via exported sqlexpr
const { parseSql, toDax } = await imp('write/write-powerbi/scripts/lib/powerbi/sqlexpr.mjs');
const { PbiKit } = await imp('write/write-powerbi/scripts/lib/powerbi/kit.mjs');
const summary = JSON.parse(fs.readFileSync(path.join(home, 'bi-summarizer/examples/sales-overview.bi-summary.json'), 'utf8'));
const m = summary.metrics.find((x) => x.id === 'm_margin');
const ast = parseSql(m.formula, { refs: [/^\$\{([^}]+)\}/] });
const resolve = (n) => { const [t, c] = n.name.split('.'); return { kind: 'column', table: t, column: c, type: 'num' }; };
const { dax } = toDax(ast, { mode: 'measure', home: 'Orders', dialect: 'snowflake', resolve, reaches: () => true, pickHome: (t) => t[0], warn: () => {} });
console.log('writer ok:', m.name, '=>', dax);
const kit = new PbiKit('smoke'); kit.addTable({ name: 'Orders', conn: { class: 'snowflake', server: 'x', warehouse: 'W' }, rel: { kind: 'table', database: 'ANALYTICS', schema: 'RETAIL', table: 'ORDERS' }, columns: [{ name: 'Sales', dataType: 'double', sourceColumn: 'SALES' }, { name: 'Profit', dataType: 'double', sourceColumn: 'PROFIT' }] });
kit.addMeasure('Orders', { name: m.name, dax });
console.log('pbip files:', Object.keys(kit.result('Smoke').files).length);
