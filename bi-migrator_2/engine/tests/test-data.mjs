// Where the tests' example exports live: <project>/test-data/<tool>/<set>/<case>.
//   converter  example exports of each tool (copied with ATA's converters); every reader and writer test uses them
//   direct     extra cases written for the direct readers (read/<tool>/direct/)
//   samples    example exports that used to ship with the read skills (Qlik's are the Qlik reader's test inputs)
//   backend    inputs for one writer's own tests (streamlit: a Power BI project over SQLite)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TEST_DATA = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'test-data');
export const testData = (tool, set, ...p) => path.join(TEST_DATA, tool, set, ...p);
/** Tools that have a converter set, in name order. */
export const converterTools = () => fs.readdirSync(TEST_DATA).filter((t) => fs.existsSync(path.join(TEST_DATA, t, 'converter'))).sort();
