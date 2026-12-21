// bim-read shim: turn a Qlik Sense app file (.qvf) into the folder `qlik app unbuild` writes,
// so read_qlik.mjs can read it. Reads the file only; never connects to Qlik.
//
//   node qvf_unbuild.mjs <file.qvf> <out folder>
//
// qvf.mjs and qvfdata.mjs are byte-identical copies of ATA/app/lib/qvf.mjs and qvfdata.mjs
// (the Any-to-Any Accelerator's .qvf reader). Fix them there and copy them back here.
import { qvfToUnbuild } from './qvf.mjs';

const [file, out] = process.argv.slice(2);
if (!file || !out) {
  process.stderr.write('usage: node qvf_unbuild.mjs <file.qvf> <out folder>\n');
  process.exit(2);
}
try {
  process.stdout.write(JSON.stringify(qvfToUnbuild(file, out)));
} catch (e) {
  process.stdout.write(JSON.stringify({ error: String(e && e.message ? e.message : e) }));
  process.exit(1);
}
