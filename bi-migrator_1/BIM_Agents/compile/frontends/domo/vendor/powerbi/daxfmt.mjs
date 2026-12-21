// DAX identifier / literal quoting + the shared "no faithful translation" error.
// Canonical copy: shared/lib/powerbi/ (vendored into every *-to-powerbi plugin).

export const daxTable = (t) => `'${String(t).replace(/'/g, "''")}'`;
export const daxCol = (t, c) => `${daxTable(t)}[${String(c).replace(/]/g, ']]')}]`;
export const daxMeasure = (m) => `[${String(m).replace(/]/g, ']]')}]`;
export const daxStr = (s) => `"${String(s).replace(/"/g, '""')}"`;

// Thrown when a source expression has no faithful DAX equivalent. Callers turn it
// into a reported gap + BLANK() placeholder — never a silent approximation.
export class TranslationGap extends Error {}
