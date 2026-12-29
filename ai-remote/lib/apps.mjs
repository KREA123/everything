/** The apps in src/, and getting one running: its packages, then its own dev server. */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = path.join(REPO, 'src');

/** Apps that give an assistant commands: through their assistant panel, or (contacts) over MCP. */
const WITH_COMMANDS = new Set(['3d', 'building-design', 'contacts', 'parametric', 'photo-studio', 'presentation', 'spreadsheet', 'video-studio']);
export const hasCommands = (name) => WITH_COMMANDS.has(name);

const NO_SOURCE = 'Its source code is not in this repository.';
/** Whether the script the page starts is there: an app can be listed with only its cover. */
function hasSource(name) {
  const page = fs.readFileSync(path.join(SRC, name, 'index.html'), 'utf8');
  const main = /<script[^>]+type="module"[^>]+src="\.?\/([^"]+)"/.exec(page)?.[1];
  return !main || fs.existsSync(path.join(SRC, name, main));
}

let cache = null;
export function listApps() {
  if (cache) return cache;
  const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
  cache = fs.readdirSync(SRC, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(SRC, d.name, 'package.json')) && fs.existsSync(path.join(SRC, d.name, 'index.html')))
    .map(({ name }) => {
      const row = readme.split('\n').find((l) => l.startsWith('<tr>') && l.includes(`href="src/${name}/"`));
      const cells = row ? [...row.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim()) : [];
      return { app: name, title: cells[0] || name, alternative_to: cells[1] || null, ai_commands: hasCommands(name), ...(hasSource(name) ? {} : { unavailable: NO_SOURCE }) };
    });
  return cache;
}

export function appDir(name) {
  const found = listApps().find((a) => a.app === name);
  if (!found) throw new Error(`There is no app called "${name}". list_apps shows them all.`);
  if (found.unavailable) throw new Error(`${name} cannot be opened. ${found.unavailable}`);
  return path.join(SRC, name);
}

/** Runs a command to its end; its output only matters when it fails. */
function run(cmd, args, cwd) {
  return new Promise((ok, no) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
    let tail = '';
    const keep = (d) => { tail = (tail + d).slice(-3000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', no);
    child.on('close', (code) => (code === 0 ? ok() : no(new Error(`${cmd} ${args.join(' ')} failed in ${cwd}:\n${tail}`))));
  });
}

const portFree = (port) => new Promise((ok) => {
  const s = net.createServer();
  s.once('error', () => ok(false));
  s.listen(port, '127.0.0.1', () => s.close(() => ok(true)));
});

/** One at a time, or two apps opened together could be given the same port. */
let turn = Promise.resolve();
const portFor = (name, dataDir) => {
  const mine = turn.then(() => pickPort(name, dataDir));
  turn = mine.catch(() => {});
  return mine;
};

/** An app keeps its port between runs: the browser files what it remembers under the address. */
async function pickPort(name, dataDir) {
  const file = path.join(dataDir, 'ports.json');
  let ports = {};
  try { ports = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!ports[name]) {
    let p = 47100;
    while (Object.values(ports).includes(p) || !(await portFree(p))) p++;
    ports[name] = p;
    fs.writeFileSync(file, JSON.stringify(ports, null, 1));
  }
  if (!(await portFree(ports[name]))) throw new Error(`Port ${ports[name]}, which ${name} uses, is taken by another program. Close it, or the other remote that is running, and try again.`);
  return ports[name];
}

export async function startServer(name, dataDir) {
  const dir = appDir(name);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (!fs.existsSync(path.join(dir, 'node_modules', 'vite'))) {
    // Packages' own install scripts stay off; the one an app needs (its patches) is run by name.
    await run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], dir);
    if (pkg.scripts?.postinstall) await run('npm', ['run', 'postinstall'], dir);
  }
  // Its worker is built once; building it at every start would rewrite a file the repository keeps.
  if (/build:worker/.test(pkg.scripts?.dev || '') && !fs.existsSync(path.join(dir, 'public/worker'))) await run('npm', ['run', 'build:worker'], dir);
  const port = await portFor(name, dataDir);
  const child = spawn(process.execPath, [path.join(dir, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(port), '--strictPort', '--open', 'false'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  await new Promise((ok, no) => {
    const timer = setTimeout(() => { child.kill(); no(new Error(`${name} did not start in 60 s:\n${log.slice(-2000)}`)); }, 60000);
    const read = (d) => { log += d; if (/\bready in \d/.test(log)) { clearTimeout(timer); ok(); } };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('close', (code) => { clearTimeout(timer); no(new Error(`${name} stopped (${code}):\n${log.slice(-2000)}`)); });
  });
  child.stdout.removeAllListeners('data').resume();
  child.stderr.removeAllListeners('data').resume();
  return { url: `http://127.0.0.1:${port}/`, stop: () => new Promise((ok) => { if (child.exitCode !== null || child.signalCode !== null) return ok(); child.once('close', ok); child.kill(); }) };
}
