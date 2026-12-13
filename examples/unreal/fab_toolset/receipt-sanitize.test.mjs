// node --test examples/unreal/fab_toolset/receipt-sanitize.test.mjs  (no Unreal, no dependencies)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ascii, machineTermsIn, sanitize } from './receipt-sanitize.mjs';

test('sanitize replaces given paths in both slash styles and any remaining home folder', () => {
  const line = 'C:\\Users\\<user>\\AppData\\Local\\Temp\\fab-build-matrix-a-1\\FabMatrix.uproject and c:/users/<user>/appdata/local/temp/x and C:\\Program Files\\Epic Games\\UE_5.8\\Engine';
  const out = sanitize(line, [['C:\\Users\\<user>\\AppData\\Local\\Temp\\fab-build-matrix-a-1', '<project>'], ['C:/Program Files/Epic Games/UE_5.8', '<engine>'],
    ['C:\\Users\\<user>\\AppData\\Local\\Temp\\', '<tmp>']]);
  assert.equal(out, '<project>\\FabMatrix.uproject and <tmp>/x and <engine>\\Engine');
  assert.equal(sanitize('Log file: C:\\Users\\<user>\\AppData\\Local\\UnrealBuildTool\\Log.txt'), 'Log file: <home>\\AppData\\Local\\UnrealBuildTool\\Log.txt');
  assert.equal(sanitize('D:/Users/<user> y'), '<home> y');
  assert.equal(sanitize(undefined), '');
});

test('ascii keeps printable ASCII and marks everything else', () => {
  assert.equal(ascii('plain text ~'), 'plain text ~');
  assert.equal(ascii('caf\u00e9\nline'), 'caf??line');
});

test('machineTermsIn finds each term in either slash form, ignores case, and ignores short or missing terms', () => {
  const home = ['C:', 'Users', 'someone'].join('\\');
  assert.deepEqual(machineTermsIn('{"a":"<home>\\\\x"}', [home, 'someone', 'HOST-1']), []);
  assert.deepEqual(machineTermsIn('path c:/users/someone/x', [home]), [home]);
  assert.deepEqual(machineTermsIn(JSON.stringify({ p: `${home}\\x` }), [home]), [home], 'JSON-escaped backslashes');
  assert.deepEqual(machineTermsIn('built on host-1', [home, 'someone', 'HOST-1']), ['HOST-1']);
  assert.deepEqual(machineTermsIn('ab cd', ['ab', '', null, undefined]), []);
  assert.deepEqual(machineTermsIn(undefined, ['someone']), []);
});
