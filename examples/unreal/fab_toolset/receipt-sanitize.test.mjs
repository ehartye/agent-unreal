// node --test examples/unreal/fab_toolset/receipt-sanitize.test.mjs  (no Unreal, no dependencies)
// Home-directory fixtures are assembled from parts, so this file itself names no home path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ascii, machineTermsIn, presence, sanitize, scrub } from './receipt-sanitize.mjs';

const B = '\\';
const win = (drive, ...parts) => [`${drive}:`, ...parts].join(B);
const posix = (...parts) => `/${parts.join('/')}`;

test('sanitize replaces given paths in both slash styles and any remaining home folder', () => {
  const line = 'C:\\Users\\<user>\\AppData\\Local\\Temp\\fab-build-matrix-a-1\\FabMatrix.uproject and c:/users/<user>/appdata/local/temp/x and C:\\Program Files\\Epic Games\\UE_5.8\\Engine';
  const out = sanitize(line, [['C:\\Users\\<user>\\AppData\\Local\\Temp\\fab-build-matrix-a-1', '<project>'], ['C:/Program Files/Epic Games/UE_5.8', '<engine>'],
    ['C:\\Users\\<user>\\AppData\\Local\\Temp\\', '<tmp>']]);
  assert.equal(out, '<project>\\FabMatrix.uproject and <tmp>/x and <engine>\\Engine');
  assert.equal(sanitize(`Log file: ${win('C', 'Users', 'someone', 'AppData', 'Local', 'UnrealBuildTool', 'Log.txt')}`), 'Log file: <home>\\AppData\\Local\\UnrealBuildTool\\Log.txt');
  // The name is the whole segment, up to the next separator or quote: a space does not end it, so a word after it goes too.
  assert.equal(sanitize(`${['D:', 'Users', 'someone'].join('/')} y`), '<home>');
  assert.equal(sanitize(`"${['D:', 'Users', 'someone'].join('/')}" y`), '"<home>" y');
  assert.equal(sanitize(undefined), '');
});

test('sanitize catches every home-path form: any case, mixed or JSON-escaped slashes, percent-encoded, glued to the drive letter, POSIX homes', () => {
  const home = win('C', 'Users', 'victim');
  // A replacement path matches whatever separators the text uses.
  for (const [text, want] of [
    [`x ${home}${B}a`, 'x <home>\\a'],
    [`x ${['C:', 'Users', 'victim', 'a'].join('/')}`, 'x <home>/a'],
    [`x ${['C:', 'Users', 'victim', 'a'].join(B + B)}`, `x <home>${B + B}a`],
    [`x c:${B}users/victim${B}a`, `x <home>${B}a`],
    [`x C:${B}Users/victim${B}a`, `x <home>${B}a`],
  ]) assert.equal(sanitize(text, [[home, '<home>']]), want, text);
  // With no replacement given, the fallback still finds the home folder of any user.
  for (const [text, want] of [
    [win('c', 'users', 'other', 'x'), '<home>\\x'],
    [win('C', 'USERS', 'other'), '<home>'],
    [['C:', 'Users', 'other', 'x'].join(B + B), `<home>${B + B}x`],
    [`C:/Users${B}other/x`, '<home>/x'],
    [`x${win('C', 'Users', 'other')}`, 'x<home>'],
    [`_${win('C', 'Users', 'other')}`, '_<home>'],
    ['C%3A%5CUsers%5Cother%5Cx', '<home>%5Cx'],
    [`${posix('home', 'other', 'x')}`, '<home>/x'],
    [`see ${posix('Users', 'other', 'x')}`, 'see <home>/x'],
    [`file://${posix('home', 'other')}`, 'file:<home>'],
  ]) assert.equal(sanitize(text), want, text);
  // Not a home folder: a "home" or "Users" folder deeper in some other path (JSON-escaped too), and placeholders on a second pass.
  assert.equal(sanitize('C:/Engine/home/x and Content/Users/y'), 'C:/Engine/home/x and Content/Users/y');
  for (const text of [['C:', 'Engine', 'Users', 'y'].join(B + B), ['a', 'Users', 'b'].join(B + B), 'x/home/y', 'Content%2FUsers%2Fy']) assert.equal(sanitize(text), text, text);
  assert.equal(sanitize(sanitize(`${home}${B}a`)), '<home>\\a');
});

test('sanitize finds other users\' home folders behind mounts, UNC shares, names with spaces, escaped slashes, double encoding and the old Windows folder', () => {
  const name = 'bob';
  for (const [text, want] of [
    // Git Bash, WSL and Cygwin drive mounts.
    [posix('c', 'Users', name, 'x'), '<home>/x'],
    [posix('mnt', 'c', 'Users', name, 'x'), '<home>/x'],
    [posix('cygdrive', 'C', 'Users', name), '<home>'],
    // UNC shares, either slash, with or without a share folder before the home parent; an admin share.
    [`${B + B}server${B}Users${B}${name}${B}x`, `<home>${B}x`],
    [`//server/Users/${name}/x`, '<home>/x'],
    [`//server/share/home/${name}`, '<home>'],
    [`${B + B}server${B}C$${B}Users${B}${name}${B}x`, `${B + B}server${B}<home>${B}x`],
    // A name with a space: the whole segment goes, up to the next separator or quote.
    [`${win('C', 'Users', 'Bob Smith', 'x')}`, `<home>${B}x`],
    [`"${win('C', 'Users', 'Bob Smith')}"`, '"<home>"'],
    [`${posix('home', 'Bob Smith', 'x')}`, '<home>/x'],
    [`${win('C', 'Users', 'Bob%20Smith', 'x')}`, `<home>${B}x`],
    // JSON-escaped forward slashes.
    [`${B}/Users${B}/${name}${B}/x`, `<home>${B}/x`],
    [`C:${B}/Users${B}/${name}`, '<home>'],
    // Percent-encoded twice (and three times).
    [`C%253A%255CUsers%255C${name}%255Cx`, '<home>%255Cx'],
    [`C%25253A%25252FUsers%25252F${name}`, '<home>'],
    [`%252Fhome%252F${name}%252Fx`, '<home>%252Fx'],
    // The pre-Vista home parent, spelled out or encoded.
    [win('C', 'Documents and Settings', name, 'x'), `<home>${B}x`],
    [`C:/Documents%20and%20Settings/${name}/x`, '<home>/x'],
  ]) {
    assert.equal(sanitize(text), want, text);
    assert.deepEqual(machineTermsIn(sanitize(text), [name, 'Smith']), [], `${text}: no name left`);
  }
});

test('ascii keeps printable ASCII and marks everything else', () => {
  assert.equal(ascii('plain text ~'), 'plain text ~');
  assert.equal(ascii('caf\u00e9\nline'), 'caf??line');
});

test('scrub sanitises and ASCII-fies every string and key in a receipt, and keeps numbers, booleans and null', () => {
  const home = win('C', 'Users', 'someone');
  const out = scrub({ a: `${home}${B}x`, list: ['na\u00efve', 1, true, null, undefined], nested: { [`t\u00ffpe`]: 2, p: { e: `no .uproject at ${home}${B}P.uproject` } } });
  assert.deepEqual(out, { a: '<home>\\x', list: ['na?ve', 1, true, null, null], nested: { 't?pe': 2, p: { e: 'no .uproject at <home>\\P.uproject' } } });
});

test('presence reduces a value to whether it was there and its length', () => {
  assert.deepEqual(presence('abc'), { present: true, length: 3 });
  for (const v of ['', null, undefined, 5]) assert.deepEqual(presence(v), { present: false });
});

test('machineTermsIn finds each term in any slash form, ignores case, and ignores short or missing terms', () => {
  const home = win('C', 'Users', 'someone');
  assert.deepEqual(machineTermsIn('{"a":"<home>\\\\x"}', [home, 'someone', 'HOST-1']), []);
  assert.deepEqual(machineTermsIn('path c:/users/someone/x', [home]), [home]);
  assert.deepEqual(machineTermsIn(JSON.stringify({ p: `${home}\\x` }), [home]), [home], 'JSON-escaped backslashes');
  for (const mixed of [`C:${B}Users/someone`, `C:/Users${B}someone`, `C:${B + B}Users/someone`]) assert.deepEqual(machineTermsIn(mixed, [home]), [home], mixed);
  assert.deepEqual(machineTermsIn('built on host-1', [home, 'someone', 'HOST-1']), ['HOST-1']);
  assert.deepEqual(machineTermsIn('ab cd', ['ab', '', null, undefined]), []);
  assert.deepEqual(machineTermsIn(undefined, ['someone']), []);
});
