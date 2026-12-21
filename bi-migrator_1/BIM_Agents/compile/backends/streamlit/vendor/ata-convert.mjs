// From ATA plugins/powerbi-to-streamlit/skills/powerbi-to-streamlit/scripts/lib/convert.mjs (unchanged).

// Power BI format string -> d3 format
export function d3Format(fmt) {
  if (!fmt) return undefined;
  const f = String(fmt).replace(/\\/g, '');
  const dec = (/\.(0+)/.exec(f)?.[1] || '').length;
  if (/%/.test(f)) return `.${dec}%`;
  if (/[$€£¥]/.test(f)) return `$,.${dec}f`;
  if (/#,0|#,##0/.test(f)) return `,.${dec}f`;
  if (/^0(\.0+)?$/.test(f)) return `,.${dec}f`;
  return undefined;
}
