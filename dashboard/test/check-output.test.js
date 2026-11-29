// The names of what failed in a command's output (lib/check-output.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { failuresOf } from '../lib/check-output.js';

test('vitest and jest: the FAIL lines, each once, without times, colours or the project\'s name', () => {
  assert.deepEqual(failuresOf('npm run check', `
 \u001b[41m FAIL \u001b[49m src/a.test.ts > adds > two numbers
AssertionError: expected 3 to be 4
 FAIL  |unit| src/b.test.tsx > shows it
 FAIL  src/c.test.ts [ src/c.test.ts ]
 FAIL  src/a.test.ts > adds > two numbers 12ms
FAIL src/d.test.js (5.1 s)
 Test Files  3 failed | 2 passed (5)
`), ['src/a.test.ts > adds > two numbers', 'src/b.test.tsx > shows it', 'src/c.test.ts', 'src/d.test.js']);
});

test('tsc: the file and the code, no line, plain or pretty', () => {
  assert.deepEqual(failuresOf('tsc', `src/a.ts(3,5): error TS2322: Type 'x' is not assignable.
src/a.ts(90,5): error TS2322: another one
src/app/(main)/page.tsx(1,1): error TS2304: Cannot find name 'q'.
\u001b[96msrc/b.ts\u001b[0m:\u001b[93m4\u001b[0m:\u001b[93m9\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS7006: \u001b[0mParameter 'x'.
Found 4 errors.`), ['src/a.ts TS2322', 'src/app/(main)/page.tsx TS2304', 'src/b.ts TS7006']);
});

test('eslint: the file and the rule of each error, warnings are none', () => {
  assert.deepEqual(failuresOf('npm run lint', `
/w/t/app/src/a.ts
  10:5  error    'x' is assigned a value but never used  @typescript-eslint/no-unused-vars
  11:5  warning  Unexpected any                          @typescript-eslint/no-explicit-any
  12:1  error    Parsing error: ';' expected

/w/t/app/src/b.tsx
  1:1  error  Missing key  react/jsx-key

3 problems`, { root: '/w/t/app' }), ['src/a.ts @typescript-eslint/no-unused-vars', 'src/a.ts parsing error', 'src/b.tsx react/jsx-key']);
});

test('next build: the file and what is wrong with it', () => {
  assert.deepEqual(failuresOf('npm run build', `Failed to compile.

./src/app/page.tsx:12:3
Type error: Property 'x' does not exist on type 'Y'.

./src/lib/a.ts
Module not found: Can't resolve 'left-pad'

Error occurred prerendering page "/tickets". Read more: https://nextjs.org/docs
`), ["src/app/page.tsx: Type error Property 'x' does not exist on type 'Y'.", "src/lib/a.ts: Module not found Can't resolve 'left-pad'", 'next build: prerendering /tickets']);
});

test('nothing found: the command\'s own name; what is found is one line each, cut, and never without end', () => {
  assert.deepEqual(failuresOf('npm run check', 'killed\n'), ['npm run check']);
  assert.deepEqual(failuresOf('npm run check', null), ['npm run check']);
  assert.equal(failuresOf('x', `FAIL  ${'a'.repeat(900)}`)[0].length, 200);
  assert.equal(failuresOf('x', Array.from({ length: 3000 }, (_, k) => `FAIL  t${k}.test.ts`).join('\n')).length, 500);
  assert.ok(!failuresOf('x', ' FAIL  a\u0007b\u0000.test.ts > x')[0].match(/[\u0000-\u001f]/)); // eslint-disable-line no-control-regex
});

test('a name that comes twice counts twice; the totals the tools print', async () => {
  const { countsOf, totalsOf } = await import('../lib/check-output.js');
  assert.deepEqual([...countsOf('tsc', 'a.ts(1,1): error TS2322: x\na.ts(9,1): error TS2322: y\nb.ts(1,1): error TS1: z')], [['a.ts TS2322', 2], ['b.ts TS1', 1]]);
  assert.deepEqual([...countsOf('npm run check', 'nothing')], [['npm run check', 1]]);
  assert.deepEqual(totalsOf('Found 3 errors in 2 files.\n Test Files  2 failed | 1 passed (3)\n      Tests  4 failed | 9 passed (13)\n⎯⎯ Unhandled Errors ⎯⎯\n✖ 5 problems (3 errors, 2 warnings)\nFailed to compile.'), { 'tsc errors': 3, 'failed tests': 4, 'failed test files': 2, 'eslint errors': 3, 'unhandled errors': 1, 'compile failures': 1 });
  assert.deepEqual(totalsOf('all fine'), {});
});
