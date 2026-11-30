import assert from 'node:assert/strict';
import { cleanText, extractSentences, sentenceAtCursor, wordCount, planLink, nextFootnoteNumber, footnoteAppend, trailingSpace } from '../src/sentences.js';

const line = 'I fixed the mower today. Now I need to think about';
assert.equal(sentenceAtCursor(line, 5), 'I fixed the mower today.');
assert.equal(sentenceAtCursor(line, line.length), 'Now I need to think about');

assert.equal(cleanText('- [ ] Call the [[Dentist|dentist]] 📅 2026-12-01'), 'Call the dentist');
assert.equal(cleanText('> [!note] A **bold** idea &#91;1&#93;'), 'A bold idea [1]');
assert.equal(cleanText('Candidate systems: \\[\\[adobe\\]\\], rammed\\_earth, costs \\$40\\.'), 'Candidate systems: [[adobe]], rammed_earth, costs $40.');
assert.equal(cleanText('Real [[Link]] and \\*not emphasis\\*'), 'Real Link and *not emphasis*');
assert.equal(wordCount("It's a short-ish one"), 4);

const note = [
  '---', 'tags: [x]', '---',
  '# Heading here is fine',
  'First sentence is here. Second one follows it.',
  '```', 'code should not count at all', '```',
  '| table | row is skipped too |',
  'status:: In Progress',
].join('\n');
assert.deepEqual(extractSentences(note, 3), [
  { t: 'Heading here is fine', l: 3 },
  { t: 'First sentence is here.', l: 4 },
  { t: 'Second one follows it.', l: 4 },
]);

assert.equal(planLink('').mode, 'cursor');
assert.deepEqual(planLink(' five words I just wrote '), { mode: 'wrap', alias: 'five words I just wrote', before: ' ', after: ' ' });
assert.equal(planLink('line one\nline two').mode, 'footnote');
assert.equal(planLink('already [[linked]] text').mode, 'footnote');
assert.equal(nextFootnoteNumber('a [^1] b [^3] c [^note]'), 4);
assert.equal(nextFootnoteNumber('none here'), 1);
assert.deepEqual(footnoteAppend('Para one.\n\n', '[^1]: [[X]]'), { from: 9, to: 11, text: '\n\n[^1]: [[X]]\n' });
assert.deepEqual(footnoteAppend('Text [^1]\n\n[^1]: [[A]]\n', '[^2]: [[B]]'), { from: 22, to: 23, text: '\n[^2]: [[B]]\n' });
assert.equal(trailingSpace('para\n\n'), 2);

console.log('sentences: all tests passed');
