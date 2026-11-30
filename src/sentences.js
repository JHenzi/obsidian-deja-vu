// Turn a markdown note into a list of plain-text sentences with line numbers.
// Pure functions so they can be tested outside Obsidian.

const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

const TASK_META = /[📅⏳🛫✅🔁⏫🔼🔽➕❌]️?\s*(\d{4}-\d{2}-\d{2}|every [\w ]+)?/gu;

export function cleanText(raw) {
  // Markdown backslash escapes (\[ \_ \$ ...) mean "this character, literally".
  // Park each escaped character as a private-use stand-in so the link and
  // emphasis rules below can't treat it as syntax; it comes back at the end.
  let s = raw.replace(/\\([!-\/:-@\[-`{-~])/g, (m, c) => String.fromCharCode(0xE000 + c.charCodeAt(0)));
  s = s.replace(/^\s*>+\s?(\[![\w-]+\][+-]?\s*)?/, ''); // blockquote / callout
  s = s.replace(/^\s*(?:[-*+]|\d+[.)])\s+(\[.\]\s+)?/, ''); // list + checkbox
  s = s.replace(/^#{1,6}\s+/, ''); // heading
  s = s.replace(/!\[\[[^\]]*\]\]/g, ''); // embeds
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ''); // images
  s = s.replace(/\[\[([^\]|#]*)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]/g, (m, a, b) => b || a);
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // md links
  s = s.replace(/https?:\/\/\S+/g, '');
  s = s.replace(/[[(][\w -]+::[^\])]*[\])]/g, ''); // inline fields
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (m, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[n]);
  s = s.replace(/%%.*?%%/g, '');
  s = s.replace(TASK_META, '');
  s = s.replace(/\s\^[\w-]+\s*$/, ''); // block id
  s = s.replace(/(\*\*|__|~~|==|`)/g, '');
  s = s.replace(/(^|\s)[*_](\S)/g, '$1$2').replace(/(\S)[*_](\s|$)/g, '$1$2');
  s = s.replace(/[\uE000-\uE07F]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xE000));
  return s.replace(/\s+/g, ' ').trim();
}

export function wordCount(s) {
  const m = s.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
  return m ? m.length : 0;
}

export function splitSentences(text) {
  const out = [];
  for (const seg of segmenter.segment(text)) {
    const t = seg.segment.trim();
    if (t) out.push({ text: t, index: seg.index });
  }
  return out;
}

// Returns [{ t: text, l: lineNumber }]
export function extractSentences(content, minWords) {
  const lines = content.split('\n');
  const out = [];
  let i = 0;
  if (lines[0] && lines[0].trim() === '---') {
    for (i = 1; i < lines.length; i++) {
      if (lines[i].trim() === '---') { i++; break; }
    }
  }
  let fence = null;
  for (; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const f = trimmed.match(/^(```|~~~)/);
    if (f) {
      if (!fence) fence = f[1];
      else if (trimmed.startsWith(fence)) fence = null;
      continue;
    }
    if (fence || !trimmed) continue;
    if (trimmed.startsWith('|')) continue; // tables
    if (/^[\w -]+::/.test(trimmed)) continue; // dataview field lines
    const clean = cleanText(raw);
    if (!clean) continue;
    for (const s of splitSentences(clean)) {
      if (wordCount(s.text) >= minWords) out.push({ t: s.text.slice(0, 1000), l: i });
    }
  }
  return out;
}

// Sentence under the cursor on one editor line.
export function sentenceAtCursor(lineText, ch) {
  const segs = splitSentences(lineText);
  if (!segs.length) return '';
  let pick = segs[0];
  for (const s of segs) {
    if (s.index <= ch) pick = s;
  }
  // If the cursor sits right after a finished sentence, prefer that one.
  return cleanText(pick.text);
}

// How "Insert link" should treat the current selection.
//   { mode: 'cursor' }                      nothing selected: plain link at the cursor
//   { mode: 'wrap', alias, before, after }  a few words: they become the link text,
//                                           surrounding spaces stay outside it
//   { mode: 'footnote' }                    lines, paragraphs, or text that already has
//                                           links: a footnote marker after the selection,
//                                           with the link at the bottom of the note
export function planLink(selection) {
  const sel = selection || '';
  if (!sel.trim()) return { mode: 'cursor', alias: '', before: '', after: '' };
  if (/[\n\[\]|]/.test(sel)) return { mode: 'footnote' };
  const m = sel.match(/^(\s*)([\s\S]*?)(\s*)$/);
  return { mode: 'wrap', alias: m[2], before: m[1], after: m[3] };
}

// Next free numbered footnote in a note: [^1], [^2] ... (named ones are ignored).
export function nextFootnoteNumber(doc) {
  let max = 0;
  for (const m of doc.matchAll(/\[\^(\d+)\]/g)) max = Math.max(max, Number(m[1]));
  return max + 1;
}

// Where and what to write so a footnote definition lands at the end of the note,
// directly under any footnotes already there. Offsets are into `doc`.
export function footnoteAppend(doc, definition) {
  const trimmed = doc.replace(/\s+$/, '');
  const last = trimmed.split('\n').pop() || '';
  const sep = !trimmed ? '' : /^\[\^[^\]]+\]:/.test(last) ? '\n' : '\n\n';
  return { from: trimmed.length, to: doc.length, text: `${sep}${definition}\n` };
}

// Length of trailing whitespace, so the marker sits right after the last word.
export function trailingSpace(s) {
  return s.length - s.replace(/\s+$/, '').length;
}
