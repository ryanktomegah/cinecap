// OWNER: Speech team. Small text helpers shared by grouping and emphasis. Pure.

/** Lower-case word without surrounding punctuation; curly apostrophes become "'". "Know," → "know". */
export function coreOf(text: string): string {
  return text
    .replace(/[’ʼ]/g, "'")
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}$€£']+/u, '')
    .replace(/[^\p{L}\p{N}%']+$/u, '')
    .replace(/^'+|'+$/g, '');
}

const ABBREV = new Set(['mr.', 'mrs.', 'ms.', 'dr.', 'st.', 'vs.', 'etc.', 'e.g.', 'i.e.', 'm.', 'mme.', 'mlle.', 'p.', 'n°.', 'no.', 'jr.', 'sr.']);

/** Ends a sentence: . ! ? … (optionally followed by closing quotes/brackets), not an abbreviation. */
export function endsSentence(text: string): boolean {
  if (ABBREV.has(text.toLowerCase())) return false;
  return /[.!?…]["'»”’)\]]*$/.test(text);
}

/** Ends a clause: comma, semicolon, colon or dash. */
export function endsClause(text: string): boolean {
  return /[,;:—–]["'»”’)\]]*$/.test(text);
}

export function hasDigit(text: string): boolean {
  return /\p{N}/u.test(text);
}

/** Capitalised like a name: first letter upper-case and not all-caps single letter. */
export function isCapitalised(text: string): boolean {
  const m = /\p{L}/u.exec(text);
  return !!m && m[0] !== m[0].toLowerCase();
}
