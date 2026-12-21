// Connection + table -> Power Query (M) partition expression.
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).
//
// conn:  { class, server, port, dbname, schema, warehouse, filename, httpPath, project }
//        `class` uses Tableau's connection-class names (snowflake, sqlserver, postgres,
//        redshift, bigquery, databricks, oracle, mysql, teradata, excel-direct, textscan);
//        other source tools map their connection types onto these.
// table: { kind: 'table'|'sql', database, schema, table, sql, objectKind?: 'Table'|'View' (Snowflake) }

const mStr = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;

export const SUPPORTED_CLASSES = [
  'snowflake', 'sqlserver', 'azure_sql_dw', 'azure_sqldb', 'postgres', 'redshift', 'bigquery', 'databricks',
  'oracle', 'mysql', 'teradata', 'excel-direct', 'textscan',
];

function navigate(conn, t) {
  const db = t.database || conn.dbname;
  const schema = t.schema || conn.schema;
  switch (conn.class) {
    case 'snowflake':
      return [
        `Source = Snowflake.Databases(${mStr(conn.server)}, ${mStr(conn.warehouse || '<WAREHOUSE>')})`,
        `Db = Source{[Name = ${mStr(db)}, Kind = "Database"]}[Data]`,
        `Sch = Db{[Name = ${mStr(schema)}, Kind = "Schema"]}[Data]`,
        `Data = Sch{[Name = ${mStr(t.table)}, Kind = ${mStr(t.objectKind === 'View' ? 'View' : 'Table')}]}[Data]`,
      ];
    case 'sqlserver': case 'azure_sqldb': case 'azure_sql_dw':
      return [
        `Source = Sql.Database(${mStr(conn.server + (conn.port ? ',' + conn.port : ''))}, ${mStr(db)})`,
        `Data = Source{[Schema = ${mStr(schema || 'dbo')}, Item = ${mStr(t.table)}]}[Data]`,
      ];
    case 'postgres':
      return [
        `Source = PostgreSQL.Database(${mStr(conn.server + (conn.port ? ':' + conn.port : ''))}, ${mStr(db)})`,
        `Data = Source{[Schema = ${mStr(schema || 'public')}, Item = ${mStr(t.table)}]}[Data]`,
      ];
    case 'mysql':
      return [
        `Source = MySQL.Database(${mStr(conn.server + (conn.port ? ':' + conn.port : ''))}, ${mStr(db)})`,
        `Data = Source{[Schema = ${mStr(db)}, Item = ${mStr(t.table)}]}[Data]`,
      ];
    case 'oracle':
      return [
        `Source = Oracle.Database(${mStr(conn.server)})`,
        `Data = Source{[Schema = ${mStr(schema)}, Item = ${mStr(t.table)}]}[Data]`,
      ];
    case 'teradata':
      return [
        `Source = Teradata.Database(${mStr(conn.server)})`,
        `Data = Source{[Schema = ${mStr(schema || db)}, Item = ${mStr(t.table)}]}[Data]`,
      ];
    case 'redshift':
      return [
        `Source = AmazonRedshift.Database(${mStr(conn.server + (conn.port ? ':' + conn.port : ''))}, ${mStr(db)})`,
        `Sch = Source{[Name = ${mStr(schema || 'public')}]}[Data]`,
        `Data = Sch{[Name = ${mStr(t.table)}]}[Data]`,
      ];
    case 'bigquery':
      return [
        'Source = GoogleBigQuery.Database()',
        `Proj = Source{[Name = ${mStr(conn.project || db)}]}[Data]`,
        `Ds = Proj{[Name = ${mStr(schema)}, Kind = "Schema"]}[Data]`,
        `Data = Ds{[Name = ${mStr(t.table)}, Kind = "Table"]}[Data]`,
      ];
    case 'databricks':
      return [
        `Source = Databricks.Catalogs(${mStr(conn.server)}, ${mStr(conn.httpPath || '<HTTP_PATH>')}, [Catalog = null, Database = null, EnableAutomaticProxyDiscovery = null])`,
        `Cat = Source{[Name = ${mStr(db || 'hive_metastore')}, Kind = "Database"]}[Data]`,
        `Sch = Cat{[Name = ${mStr(schema || 'default')}, Kind = "Schema"]}[Data]`,
        `Data = Sch{[Name = ${mStr(t.table)}, Kind = "Table"]}[Data]`,
      ];
    case 'excel-direct':
      return [
        `Source = Excel.Workbook(File.Contents(${mStr(conn.filename)}), null, true)`,
        `Sheet = Source{[Item = ${mStr(String(t.table).replace(/\$$/, ''))}, Kind = "Sheet"]}[Data]`,
        'Data = Table.PromoteHeaders(Sheet, [PromoteAllScalars = true])',
      ];
    case 'textscan':
      return [
        // delimiter / encoding (Windows code page) / quoting come from the source when it says
        `Source = Csv.Document(File.Contents(${mStr((conn.filename || '').replace(/[\\/]+$/, '') + '/' + String(t.table).replace(/#csv$/i, '.csv'))}), [Delimiter = ${conn.delimiter === '\t' ? '"#(tab)"' : mStr(conn.delimiter || ',')}, Encoding = ${Number(conn.encoding) || 65001}, QuoteStyle = ${conn.quoted === false ? 'QuoteStyle.None' : 'QuoteStyle.Csv'}])`,
        'Data = Table.PromoteHeaders(Source, [PromoteAllScalars = true])',
      ];
    default:
      return null;
  }
}

function nativeQuery(conn, sql) {
  const db = conn.dbname;
  switch (conn.class) {
    case 'snowflake':
      return [
        `Source = Snowflake.Databases(${mStr(conn.server)}, ${mStr(conn.warehouse || '<WAREHOUSE>')})`,
        `Db = Source{[Name = ${mStr(db)}, Kind = "Database"]}[Data]`,
        `Data = Value.NativeQuery(Db, ${mStr(sql)}, null, [EnableFolding = true])`,
      ];
    case 'sqlserver': case 'azure_sqldb': case 'azure_sql_dw':
      return [`Data = Sql.Database(${mStr(conn.server)}, ${mStr(db)}, [Query = ${mStr(sql)}])`];
    case 'postgres':
      return [
        `Source = PostgreSQL.Database(${mStr(conn.server)}, ${mStr(db)})`,
        `Data = Value.NativeQuery(Source, ${mStr(sql)}, null, [EnableFolding = true])`,
      ];
    case 'redshift':
      return [
        `Source = AmazonRedshift.Database(${mStr(conn.server)}, ${mStr(db)})`,
        `Data = Value.NativeQuery(Source, ${mStr(sql)}, null, [EnableFolding = true])`,
      ];
    case 'oracle':
      return [`Data = Oracle.Database(${mStr(conn.server)}, [Query = ${mStr(sql)}])`];
    case 'mysql':
      return [`Data = MySQL.Database(${mStr(conn.server)}, ${mStr(db)}, [Query = ${mStr(sql)}])`];
    case 'bigquery':
      return [
        'Source = GoogleBigQuery.Database()',
        `Data = Value.NativeQuery(Source{[Name = ${mStr(conn.project || db)}]}[Data], ${mStr(sql)}, null, [EnableFolding = true])`,
      ];
    default:
      return null;
  }
}

// Returns { expression: string[], ok: boolean, note? }
// shape (optional), applied before typing, in this order:
//   filter:  { column, values, exclude }   keep (or drop) rows whose column is in values
//   unpivot: { keep, attr, value }          Unpivot Other Columns: keep these, the rest -> attr/value
// and first of all:
//   matchNames: [name]   rename the source's columns to these names when they match ignoring
//                        case, spaces and punctuation (a file's "Main Speciality" landed in a
//                        warehouse as MAIN_SPECIALITY), resolved at refresh time
export function partitionM(conn, t, renames, mTypes, shape = {}) {
  let steps = null;
  let note;
  if (!conn) note = 'no connection found for this table';
  else if (['hyper', 'dataengine', 'sqlproxy'].includes(conn.class)) {
    note = conn.class === 'sqlproxy'
      ? 'published Tableau datasource (sqlproxy): repoint at the warehouse tables behind it (the tableau-to-sigma plugin\'s tableau-vds-to-cdw skill can land it)'
      : 'Tableau extract (.hyper): land the data in a warehouse first (tableau-vds-to-cdw), then repoint this query';
  } else steps = t.kind === 'sql' ? nativeQuery(conn, t.sql) : navigate(conn, t);
  if (!steps) {
    note ||= `connection class '${conn.class}' has no Power Query template`;
    return {
      ok: false,
      note,
      expression: ['let', `    Data = error ${mStr('tableau-to-powerbi: ' + note)}`, 'in', '    Data'],
    };
  }
  const extra = [];
  const ren = Object.entries(renames || {}).filter(([a, b]) => a !== b);
  let prev = 'Data';
  if (shape.matchNames?.length) {
    const want = `{${[...new Set(shape.matchNames)].map((c) => mStr(c)).join(', ')}}`;
    extra.push('Key = (s as text) as text => Text.Select(Text.Upper(s), {"A".."Z", "0".."9"})');
    extra.push(`Named = Table.RenameColumns(${prev}, List.Select(List.Transform(Table.ColumnNames(${prev}), (c) => {c, List.First(List.Select(${want}, (w) => Key(w) = Key(c)), c)}), each _{0} <> _{1}))`);
    prev = 'Named';
  }
  if (shape.filter?.column && shape.filter.values?.length) {
    const list = `{${shape.filter.values.map((v) => mStr(v)).join(', ')}}`;
    extra.push(`Filtered = Table.SelectRows(${prev}, each ${shape.filter.exclude ? 'not ' : ''}List.Contains(${list}, Text.From(Record.Field(_, ${mStr(shape.filter.column)}))))`);
    prev = 'Filtered';
  }
  if (shape.unpivot?.keep?.length) {
    const u = shape.unpivot;
    extra.push(`Unpivoted = Table.UnpivotOtherColumns(${prev}, {${u.keep.map((c) => mStr(c)).join(', ')}}, ${mStr(u.attr)}, ${mStr(u.value)})`);
    prev = 'Unpivoted';
  }
  if (mTypes && mTypes.length) {
    extra.push(`Typed = Table.TransformColumnTypes(${prev}, {${mTypes.map(([c, ty]) => `{${mStr(c)}, ${ty}}`).join(', ')}}, "en-US")`);
    prev = 'Typed';
  }
  const last = prev;
  if (ren.length) extra.push(`Renamed = Table.RenameColumns(${last}, {${ren.map(([a, b]) => `{${mStr(a)}, ${mStr(b)}}`).join(', ')}}, MissingField.Error)`);
  const all = [...steps, ...extra];
  const final = ren.length ? 'Renamed' : last;
  return {
    ok: true,
    expression: ['let', ...all.map((s, k) => `    ${s}${k < all.length - 1 ? ',' : ''}`), 'in', `    ${final}`],
  };
}

export const M_TYPE = { string: 'type text', int64: 'Int64.Type', double: 'type number', dateTime: 'type datetime', boolean: 'type logical', decimal: 'Currency.Type' };
