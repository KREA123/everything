/** The remote on real apps, in a real browser, over MCP as an AI client uses it. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everything-test-'));
const client = new Client({ name: 'test', version: '1' });
const raw = (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
const call = async (name, args = {}) => {
  const r = await raw(name, args);
  if (r.isError) throw new Error(r.content[0].text);
  return r.content[0].text;
};
const refOf = (text) => /\[ref=(\w+)\]/.exec(text)[1];
const questionId = (text) => /"id": "(q\d+)"/.exec(text)[1];

test.before(async () => {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL('../mcp.mjs', import.meta.url))], env: { ...process.env, EVERYTHING_DATA: dir } }));
  await Promise.all(['spreadsheet', 'contacts', 'invoicing'].map((app) => call('open_app', { app })));
});
test.after(async () => { await client.close(); await new Promise((r) => setTimeout(r, 1500)); fs.rmSync(dir, { recursive: true, force: true }); });

test('spreadsheet commands work past one conversation, and clearing waits for a yes', async () => {
  for (let i = 1; i <= 8; i++) await call('command', { app: 'spreadsheet', name: 'write_cells', input: { start_cell: `A${i}`, values: [[i]] } });
  assert.match(await call('command', { app: 'spreadsheet', name: 'calculate', input: { formula: '=SUM(A1:A8)' } }), /"value":36/);
  assert.match(await call('command', { app: 'spreadsheet', name: 'clear_range', input: { range: 'A8' } }), /wants permission/);
  const ref = refOf(await call('look', { app: 'spreadsheet', find: 'button "Allow' }));
  assert.match(await call('act', { app: 'spreadsheet', action: 'click', ref }), /Results of the last command/);
  assert.match(await call('command', { app: 'spreadsheet', name: 'calculate', input: { formula: '=SUM(A1:A8)' } }), /"value":28/);
  await assert.rejects(call('command', { app: 'spreadsheet', name: 'nope' }), /no command "nope"/);
});

test('commands still work after the page has reloaded itself', async () => {
  await call('run_js', { app: 'spreadsheet', code: 'setTimeout(() => location.reload(), 0)' });
  await new Promise((r) => setTimeout(r, 500));
  // The app asks before it lets unsaved work go; until that is answered, nothing hangs on it.
  await assert.rejects(call('command', { app: 'spreadsheet', name: 'calculate', input: { formula: '=1+1' } }), /beforeunload/);
  await call('answer', { app: 'spreadsheet', id: questionId(await call('look', { app: 'spreadsheet' })), accept: true });
  await new Promise((r) => setTimeout(r, 3000));
  assert.match(await call('command', { app: 'spreadsheet', name: 'calculate', input: { formula: '=1+1' } }), /"value":2/);
});

test('contacts are kept after the app is closed', async () => {
  await call('command', { app: 'contacts', name: 'create_contact', input: { firstName: 'Ana', lastName: 'Pop' } });
  await call('close_app', { app: 'contacts' });
  await call('open_app', { app: 'contacts' });
  assert.match(await call('command', { app: 'contacts', name: 'search_contacts', input: { query: 'Ana' } }), /Ana Pop/);
});

test('an app\'s questions wait for an answer: AI, a file, a browser dialog', async () => {
  const app = 'invoicing';
  const js = (code) => call('run_js', { app, code });
  await js('window.got = {}; puter.ai.chat("2+2?").then((r) => { got.ai = r.message.content; });');
  const asked = await call('look', { app });
  assert.match(asked, /2\+2\?/);
  await call('answer', { app, id: questionId(asked), text: '4' });
  await call('files', { action: 'write', path: '~/Documents/a.txt', text: 'salut' });
  await js('puter.ui.showOpenFilePicker().then(async (f) => { got.file = await (await f.read()).text(); });');
  await call('answer', { app, id: questionId(await call('look', { app })), files: ['~/Documents/a.txt'] });
  const dialog = await js('got.yes = confirm("Sure?");');
  assert.match(dialog, /Sure\?/);
  await call('answer', { app, id: questionId(dialog), accept: true });
  assert.deepEqual(JSON.parse(await js('return got')), { ai: '4', file: 'salut', yes: true });
});

test('nothing is said to be sent, and a page cannot leave its own folder', async () => {
  await assert.rejects(call('run_js', { app: 'invoicing', code: 'await puter.email.send({ to: "x@example.com" })' }), /not available/);
  await assert.rejects(call('run_js', { app: 'invoicing', code: 'await puter.fs.read("../../../../../etc/passwd")' }), /does not exist/);
});

test('a screenshot is a picture', async () => {
  const r = await raw('screenshot', { app: 'spreadsheet' });
  assert.equal(r.content[0].mimeType, 'image/png');
});
