/**
 * What each source takes as an upload: the files ATA (the Any-to-Any Accelerator) takes for it
 * (ATA/app/lib/converters.mjs). Mirrors the backend's bim_mcp/read/uploads.py UPLOADS.
 */
export interface SourceUploadSpec {
  /** For the file input's accept attribute. */
  accept: string;
  /** What to upload, in plain words. */
  hint: string;
  /** Shown under the hint. */
  help?: string;
}

export const SOURCE_UPLOADS: Record<string, SourceUploadSpec> = {
  ql: { accept: '.qvf,.zip', hint: 'The app’s .qvf, or a .zip of a qlik app unbuild or corectl unbuild folder', help: 'A .qvf is read as it is, with the data from its last reload.' },
  tb: { accept: '.twb,.twbx,.tds,.tdsx,.zip', hint: 'A Tableau workbook: a .twb or .twbx file', help: 'A .twbx is unpacked here; the text and Excel files packaged in it are what the report reads and what the numbers are checked against. Extracts (.hyper) need to be landed in your warehouse first.' },
  pb: { accept: '.pbit,.bim,.json,.zip', hint: 'A Power BI project folder (.pbip, as a .zip), a .pbit template or a model.bim', help: 'In Power BI Desktop: File → Save as → Power BI project, or File → Export → Power BI template. A .pbix can’t be read.' },
  lk: { accept: '.lkml,.lookml,.zip', hint: 'The LookML project folder (models, views and dashboards), as a .zip' },
  ts: { accept: '.tml,.yaml,.yml,.json,.zip', hint: 'Exported TML: the model, its tables and the Liveboards' },
  om: { accept: '.view,.topic,.yaml,.yml,.json,.zip', hint: 'The Omni model files (views, topics, relationships) and the dashboard export JSON' },
  md: { accept: '.json,.csv,.zip', hint: 'The Mode report JSON, and query result CSVs if you have them' },
  hx: { accept: '.yaml,.yml,.csv,.zip', hint: 'The Hex project’s YAML export (in Hex: … → Export → YAML)' },
  mb: { accept: '.json,.zip', hint: 'Database metadata, dashboard and question JSON from the Metabase API' },
  st: { accept: '.py,.toml,.zip', hint: 'The Streamlit app folder (as a .zip) or its .py file', help: 'The Python is read, never run.' },
  do: { accept: '.json,.zip', hint: 'A Domo discovery folder (cards, pages, Beast Modes, DataSets) or raw card definitions', help: 'DataSets live inside Domo: land them in your warehouse first.' },
  qs: { accept: '.json,.zip', hint: 'describe-analysis-definition (or dashboard) JSON, plus describe-data-set JSON for each dataset' },
  ss: { accept: '.json,.dash,.smodel,.zip', hint: 'The Sisense data model export and the dashboards (with widgets)' },
  gd: { accept: '.json,.zip', hint: 'The GoodData declarative workspace layout JSON' },
  ms: { accept: '.json,.zip', hint: 'A MicroStrategy bundle.json (dossier, schema and metrics) or a data model definition' },
  sf: { accept: '.json,.zip', hint: 'The Spotfire manifest (spotfire-manifest.json) and its source map' },
  cg: { accept: '.xml,.json,.zip', hint: 'The Cognos report specification (XML), or a .zip of the export' },
};

/** True when the file name ends with one of the source's accepted extensions. */
export function acceptsFile(tool: string, name: string): boolean {
  const spec = SOURCE_UPLOADS[tool];
  const low = name.toLowerCase();
  return !!spec && spec.accept.split(',').some((ext) => low.endsWith(ext));
}
