#!/usr/bin/env node
/**
 * The remote from a terminal. The first call starts it in the background, so
 * apps stay open between calls:
 *   node ai-remote/cli.mjs open_app '{"app":"spreadsheet"}'
 *   node ai-remote/cli.mjs stop
 * With no tool named, it lists them. A picture is saved to a file, whose path is printed.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Remote, defaultDataDir } from './lib/remote.mjs';
import { TOOLS, callTool } from './lib/tools.mjs';

const dataDir = path.resolve(defaultDataDir());
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
// Windows has named pipes where others have socket files; a socket file's path must be short.
const id = createHash('sha256').update(dataDir).digest('hex').slice(0, 16);
const address = process.platform === 'win32' ? `\\\\.\\pipe\\everything-remote-${id}` : path.join(os.tmpdir(), `everything-remote-${id}.sock`);
const [name, input] = process.argv.slice(2);

function request(body) {
  return new Promise((ok, no) => {
    const req = http.request({ socketPath: address, method: 'POST', path: '/' }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (d) => { text += d; }).on('end', () => ok(JSON.parse(text)));
    });
    req.on('error', no);
    req.end(JSON.stringify(body));
  });
}
const notRunning = (e) => ['ENOENT', 'ECONNREFUSED'].includes(e.code);

async function serve() {
  const remote = new Remote({ dataDir });
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const d of req) body += d;
    const { tool, args } = JSON.parse(body);
    let reply;
    try {
      if (tool === 'stop') { await remote.close(); reply = { value: 'Stopped.' }; } else {
        const r = await callTool(remote, tool, args);
        reply = r?.$image ? { image: r.$image.toString('base64'), type: r.type } : { value: r };
      }
    } catch (e) { reply = { error: e.message }; }
    res.end(JSON.stringify(reply), () => { if (tool === 'stop') process.exit(0); });
  });
  if (process.platform !== 'win32') fs.rmSync(address, { force: true });
  server.listen(address, () => { if (process.platform !== 'win32') fs.chmodSync(address, 0o600); });
}

if (name === '--serve') await serve();
else if (!name) for (const t of TOOLS) console.log(`${t.name}: ${t.description}\n  takes ${JSON.stringify(t.inputSchema.properties)}\n`);
else {
  const body = { tool: name, args: input ? JSON.parse(input) : {} };
  let reply;
  try { reply = await request(body); } catch (e) {
    if (!notRunning(e)) throw e;
    if (name === 'stop') { console.log('It was not running.'); process.exit(0); }
    const log = fs.openSync(path.join(dataDir, 'remote.log'), 'a');
    spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve'], { detached: true, stdio: ['ignore', log, log], env: { ...process.env, EVERYTHING_DATA: dataDir } }).unref();
    for (let i = 0; !reply; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try { reply = await request(body); } catch (again) { if (!notRunning(again) || i > 100) throw again; }
    }
  }
  if (reply.error) { console.error(reply.error); process.exitCode = 1; } else if (reply.image) {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'everything-')), `picture.${reply.type.split('/')[1].replace(/\W.*/, '')}`);
    fs.writeFileSync(file, Buffer.from(reply.image, 'base64'));
    console.log(file);
  } else console.log(typeof reply.value === 'string' ? reply.value : JSON.stringify(reply.value, null, 1));
}
