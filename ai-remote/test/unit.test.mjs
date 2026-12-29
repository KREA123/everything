import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Disk } from '../lib/disk.mjs';
import { lastResults, listApps } from '../lib/remote.mjs';

const disk = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everything-unit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new Disk(dir);
};
const code = (c) => (e) => e.code === c;

test('a relative path is the app\'s own; ~ is shared', (t) => {
  const d = disk(t);
  assert.equal(d.write('crm', 'a/b.json', Buffer.from('1')).path, '/demo/AppData/crm/a/b.json');
  assert.equal(d.write('crm', '~/Documents/x.txt', Buffer.from('hi')).path, '/demo/Documents/x.txt');
  assert.equal(d.read('pdf', '~/Documents/x.txt').toString(), 'hi');
  assert.throws(() => d.write('crm', '~/No/x.txt', Buffer.from('')), code('dest_does_not_exist'));
  assert.throws(() => d.read('crm', '~/Documents/none'), code('subject_does_not_exist'));
});

test('no path leads out of the shared folder', (t) => {
  const d = disk(t);
  assert.equal(d.norm('crm', '../../../../etc/passwd'), '/etc/passwd');
  assert.throws(() => d.read('crm', '../../../../etc/passwd'), code('subject_does_not_exist'));
  fs.symlinkSync(os.tmpdir(), path.join(d.root, 'demo/Documents/out'));
  assert.throws(() => d.write('crm', '~/Documents/out/x', Buffer.from('')), code('forbidden'));
  assert.throws(() => d.rename('crm', '~/Documents', '../x'), code('invalid_file_name'));
  assert.throws(() => d.delete('crm', '~/Documents'), code('forbidden'));
});

test('a file keeps its id when renamed or moved, and names do not collide', (t) => {
  const d = disk(t);
  const a = d.write('x', '~/Documents/a.txt', Buffer.from('a'));
  assert.equal(d.write('x', '~/Documents/a.txt', Buffer.from('b'), { dedupeName: true }).name, 'a (1).txt');
  assert.throws(() => d.write('x', '~/Documents/a.txt', Buffer.from('b'), { overwrite: false }), code('item_with_same_name_exists'));
  d.rename('x', a, 'c.txt');
  assert.equal(d.move('x', { uid: a.uid }, '~/Desktop').path, '/demo/Desktop/c.txt');
  assert.equal(d.read('x', { uid: a.uid }).toString(), 'a');
  assert.throws(() => d.rename('x', { uid: a.uid }, 'c.txt') && d.copy('x', { uid: a.uid }, '~/Desktop'), code('source_and_dest_are_the_same'));
});

test('keys: values, counters, paths, lists and expiry, apart for each app', (t) => {
  const d = disk(t);
  const kv = (op, ...a) => d.kv('crm', op, a);
  assert.equal(kv('get', 'no'), null);
  kv('set', 'p:1', { n: 1 }); kv('set', 'p:2', 0);
  assert.equal(kv('incr', 'c', 2), 2);
  assert.equal(kv('decr', 'c'), 1);
  assert.deepEqual(kv('incr', 'p:1', { 'x.y': 3 }), { n: 1, x: { y: 3 } });
  assert.deepEqual(kv('update', 'p:1', { 'x.z': 'q' }), { n: 1, x: { y: 3, z: 'q' } });
  assert.deepEqual(kv('remove', 'p:1', 'x.y'), { n: 1, x: { z: 'q' } });
  assert.deepEqual(kv('list'), ['c', 'p:1', 'p:2']);
  assert.deepEqual(kv('list', 'p:*', true), [{ key: 'p:1', value: { n: 1, x: { z: 'q' } } }, { key: 'p:2', value: 0 }]);
  const page = kv('list', { pattern: 'p:', limit: 1 });
  assert.deepEqual(page, { items: ['p:1'], cursor: 'p:1' });
  assert.deepEqual(kv('list', { pattern: 'p:', limit: 1, cursor: page.cursor }), { items: ['p:2'] });
  kv('expire', 'c', -1);
  assert.equal(kv('get', 'c'), null);
  assert.equal(d.kv('pos', 'get', ['p:1']), null);
  assert.throws(() => kv('update', 'p:1', { '__proto__.bad': 1 }), code('invalid_path'));
  assert.equal(new Disk(d.dir).kv('crm', 'get', ['p:2']), 0);
});

test('results are the last command\'s only, in both shapes, with its picture', () => {
  const call = { role: 'assistant', content: '' };
  assert.deepEqual(lastResults([{ role: 'tool', content: 'old' }, call, { role: 'tool', content: 'new' }]), ['new']);
  assert.deepEqual(lastResults([call, { role: 'user', content: [{ type: 'tool_result', content: [{ type: 'text', text: 'new' }] }] }]), ['new']);
  assert.deepEqual(lastResults([call, { role: 'tool', content: 'taken' }, { role: 'user', content: [{ source: '[file /demo/a.jpg]' }] }]), ['taken', '[file /demo/a.jpg]']);
});

test('every app in src/ is listed, with what it replaces', () => {
  const apps = listApps();
  assert.ok(apps.length > 40);
  assert.match(apps.find((a) => a.app === 'spreadsheet').alternative_to, /Excel/);
});
