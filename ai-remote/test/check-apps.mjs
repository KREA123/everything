/**
 * Opens every app (or the ones named) and says which come up working:
 *   node test/check-apps.mjs [--shots <folder>] [app…]
 * An app passes when it shows something to use, does not say it cannot reach
 * its account, and throws no error while starting. Uses a data folder of its own.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Remote, listApps } from '../lib/remote.mjs';

const args = process.argv.slice(2);
const at = args.indexOf('--shots');
const shots = at >= 0 ? args.splice(at, 2)[1] : null;
if (shots) fs.mkdirSync(shots, { recursive: true });
const names = args.length ? args : listApps().filter((a) => !a.unavailable).map((a) => a.app);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everything-check-'));
const remote = new Remote({ dataDir });
const failed = [];
for (const a of listApps()) if (a.unavailable && !args.length) console.log(`skip  ${a.app}: ${a.unavailable}`);
const queue = [...names];

async function check(app) {
  const seen = await remote.openApp(app);
  if (shots) fs.writeFileSync(path.join(shots, `${app}.png`), await remote.screenshot(app));
  const refs = (seen.match(/\[ref=/g) || []).length;
  const errors = seen.split('Errors in the page:\n')[1];
  const blocked = /(could not|couldn.t|can.t|cannot|unable to) (reach|load|connect to) puter|connection problem|sign in to (continue|start)/i.exec(seen);
  await remote.closeApp(app);
  if (errors) throw new Error(`error in the page: ${errors.slice(0, 300)}`);
  if (blocked) throw new Error(`says "${blocked[0]}"`);
  if (refs < 5) throw new Error(`shows almost nothing:\n${seen.slice(0, 300)}`);
  return refs;
}

await Promise.all(Array.from({ length: 4 }, async () => {
  for (let app; (app = queue.shift());) {
    try { console.log(`ok    ${app} (${await check(app)} things on the page)`); } catch (e) { failed.push(app); console.log(`FAIL  ${app}: ${e.message}`); }
  }
}));
await remote.close();
fs.rmSync(dataDir, { recursive: true, force: true });
console.log(`\n${names.length - failed.length} of ${names.length} apps came up${failed.length ? `; not: ${failed.join(', ')}` : ''}`);
process.exitCode = failed.length ? 1 : 0;
