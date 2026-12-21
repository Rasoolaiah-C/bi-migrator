// The Qlik app's structure (tables, fields, types, associations, sources) with no target in it.
//
// ATA's QlikModel (vendor/qmodel.mjs) already does the hard Qlik work: load-script parsing,
// type inference from how fields are used, CROSSTABLE kept wide, Data Manager table names,
// association -> relationship direction, synthetic-key and circular-reference handling,
// connection mapping. It also emits DAX as it goes. This subclass keeps the Qlik half and
// switches the DAX half off: load expressions, master measures and derived calendar fields
// are only *recorded* here and lowered to neutral formulas by lower.mjs.

import { QlikModel } from './vendor/qmodel.mjs';

export class QlikStructure extends QlikModel {
  constructor(ir, opts) {
    super(ir, opts);
    this.derivedReq = [];          // derived calendar fields the app uses: { raw, table, column, base, cal, part, def }
    this.measureLabel = () => null;
  }

  // LOAD expressions -> recorded for lowering (the field still resolves to its table)
  addLoadExpressions(t) {
    const table = [...this.tables.values()].find((x) => x.qlik === t);
    if (!table) return;
    table.loadExprs = table.fields.filter((f) => f.expr);
    for (const f of table.loadExprs) this.register(f.name, table.name, f.name);
  }

  // master measures -> referable by title ([Sales] inside another expression); lowered later
  addMasterMeasure(m) { this.masterByTitle.set(String(m.title).toLowerCase(), m.title); }

  // <date>.<calendar>.<part> asked for by an expression or a chart -> a calc field to lower
  derivedColumn(raw) {
    const m = /^(.+)\.([^.]+)\.([^.]+)$/.exec(raw);
    if (!m) return false;
    const [, field, cal, part] = m;
    if ((this.derived.get(field.toUpperCase()) || '').toUpperCase() !== cal.toUpperCase()) return false;
    const base = this.registry.get(field.toUpperCase())?.[0];
    if (!base) return false;
    const table = this.tables.get(base.table);
    const column = this.uniqueCol(table, `${field} ${part.replace(/^_/, '')}`);
    table.columns.push({ name: column, derived: true }); // placeholder so names stay unique; emitted as a calc field
    this.derivedReq.push({ raw, table: table.name, column, base, cal, part: part.replace(/^_/, '').toUpperCase(), def: this.calendars.get(cal.toUpperCase())?.get(part.toUpperCase()) });
    this.register(raw, table.name, column);
    return true;
  }

  // a source column a LOAD expression reads that isn't itself a loaded field -> hidden column
  sourceColumnFor(table, physical) {
    let c = table.columns.find((x) => !x.derived && !x.calc && String(x.sourceColumn).toUpperCase() === String(physical).toUpperCase());
    if (!c) {
      c = { name: this.uniqueCol(table, `${physical} (source)`), dataType: this.typeOf(physical), sourceColumn: physical, isHidden: true, summarizeBy: 'none' };
      table.columns.push(c);
    }
    return c;
  }

  // every connection + table source, described without any target syntax
  loadRecipe(t) {
    const src = t.partitionSource || t.qlik;
    const steps = [];
    for (const s of src?.sources || []) {
      if (s.kind === 'inline') { steps.push({ kind: 'inline', data: s.data }); continue; }
      if (s.kind === 'qvd' || s.kind === 'qvx') {
        this.gaps.push({ kind: 'connection', table: t.name, detail: `${s.path}: QVD/QVX files can only be read by Qlik — land the data in a warehouse or CSV/Parquet and repoint this table` });
        steps.push({ kind: 'unreadable', path: s.path, format: s.kind });
        continue;
      }
      const { conn, rel, warehouse } = this.sourceConn(s);
      const file = s.kind === 'csv' || s.kind === 'excel';
      const unpivot = this.wide.has(s) ? null : s.unpivot || null;
      const matchNames = warehouse ? [...(s.unpivot ? [...s.unpivot.keep, ...(s.unpivot.columns || [])] : []), ...t.columns.filter((c) => !c.type && !c.derived && !c.calc).map((c) => c.sourceColumn), s.filter?.column].filter(Boolean) : null;
      steps.push({ kind: file && !warehouse ? 'file' : 'warehouse', connection: conn, relation: rel, filter: s.filter || null, unpivot, matchNames });
    }
    return steps;
  }
}
