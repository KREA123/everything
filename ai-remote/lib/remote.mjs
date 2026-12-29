/**
 * The remote: opens the apps in one browser, lets an AI see and use them, and
 * passes on what an app asks (a question for its AI, a file to open).
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { Disk, typeOf, USER } from './disk.mjs';
import { appDir, listApps, startServer, hasCommands } from './apps.mjs';

const SHIM = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'puter-shim.js'), 'utf8');
const MAX_LOOK = 30000;
const MAX_TEXT = 6000;
/** Some apps stop their assistant after 8 rounds; a new conversation starts before that. */
const ROUNDS = 6;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cut = (s, n) => (s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);

export const defaultDataDir = () => process.env.EVERYTHING_DATA || path.join(os.homedir(), '.everything-remote');

export class Remote {
  constructor({ dataDir = defaultDataDir(), headed = process.env.EVERYTHING_HEADED === '1' } = {}) {
    this.disk = new Disk(dataDir);
    this.headed = headed;
    this.open = new Map(); // app → { page, server, asks, errors, rounds }
    this.starting = new Map();
    this.nextAsk = 1;
  }

  /* ---------- Opening and closing ---------- */

  browser() {
    this.context ??= this.launch();
    return this.context;
  }

  async launch() {
    // One profile for every app: what an app keeps in the browser itself (drafts, IndexedDB) is there next time too.
    const context = await chromium.launchPersistentContext(path.join(this.disk.dir, 'browser'), {
      headless: !this.headed, viewport: { width: 1280, height: 800 }, acceptDownloads: true, serviceWorkers: 'block',
    });
    context.on('close', () => { this.context = null; });
    await context.exposeBinding('__everythingHost', (source, msg) => this.fromPage(source, msg));
    await context.route(/^https?:\/\/js\.puter\.com\/v2\/?(\?.*)?$/, (route) => {
      const app = this.appAt(route.request().frame()?.url());
      const state = this.open.get(app);
      if (!state) return route.abort();
      const config = JSON.stringify({ app, env: state.items ? 'app' : 'web', items: state.items || [] }).replace(/</g, '\\u003c');
      return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: SHIM.replace('__CONFIG__', () => config) });
    });
    // The project's own visitor statistics: using the apps from here is not a visit.
    await context.route(/^https:\/\/plausible\.io\//, (route) => route.fulfill({ contentType: 'text/javascript', body: '' }));
    return context;
  }

  appAt(url) {
    for (const [name, s] of this.open) if (url && url.startsWith(s.url)) return name;
    return null;
  }

  state(app) {
    const s = this.open.get(app);
    if (!s?.page || s.page.isClosed()) throw new Error(`${app} is not open. Call open_app first.`);
    return s;
  }

  /** An open app that can be worked: a browser dialog holds its page still, and anything asked of it would wait. */
  ready(app) {
    const s = this.state(app);
    const d = s.asks.find((q) => q.kind === 'dialog');
    if (d) throw new Error(`${app} shows a browser dialog that needs an answer first: ${JSON.stringify(this.describe(d))}`);
    return s;
  }

  /** Waits for a job in the page, or for a dialog it opened, which holds the job until it is answered. */
  async untilDialog(s, job) {
    let done = false;
    const watched = Promise.resolve(job).finally(() => { done = true; });
    watched.catch(() => {});
    while (!done && !s.asks.some((q) => q.kind === 'dialog')) await Promise.race([watched.catch(() => {}), sleep(50)]);
    return done ? { done, value: await watched } : { done };
  }

  async openApp(app, { file, fresh = false } = {}) {
    appDir(app);
    if (this.starting.has(app)) await this.starting.get(app).catch(() => {});
    const job = this.openNow(app, { file, fresh });
    this.starting.set(app, job);
    try { return await job; } finally { this.starting.delete(app); }
  }

  async openNow(app, { file, fresh }) {
    const items = file ? [this.disk.item(this.disk.norm(app, file))] : null;
    const was = this.open.get(app);
    if (was?.page && !was.page.isClosed() && !items && !fresh) return this.look(app);
    if (was) await this.closeApp(app);
    const server = await startServer(app, this.disk.dir);
    const s = { url: server.url, server, items, asks: [], errors: [], dialogs: [], rounds: 0, page: null };
    this.open.set(app, s);
    try {
      s.page = await (await this.browser()).newPage();
      this.listen(app, s);
      await s.page.goto(s.url, { waitUntil: 'load', timeout: 60000 });
      await this.settle(s, 1200);
    } catch (e) {
      await this.closeApp(app);
      throw e;
    }
    return this.look(app);
  }

  listen(app, s) {
    // A page that loads again has forgotten what it asked, and its assistant starts over.
    s.page.on('domcontentloaded', () => { s.asks = []; s.rounds = 0; });
    s.page.on('pageerror', (e) => { s.errors.push(cut(String(e.message || e), 500)); if (s.errors.length > 20) s.errors.shift(); });
    s.page.on('dialog', (d) => this.ask(s, 'dialog', { type: d.type(), message: d.message() }, async (a) => (a.accept ? d.accept(a.text) : d.dismiss())));
    s.page.on('filechooser', (c) => this.ask(s, 'open-file', { multiple: c.isMultiple() }, async (a) => (a.files ? c.setFiles(a.files.map((p) => this.disk.real(this.disk.norm(app, p)))) : undefined)));
    s.page.on('download', async (d) => {
      try {
        const to = this.disk.free(`/${USER}/Downloads/${path.basename(d.suggestedFilename())}`);
        await d.saveAs(this.disk.real(to));
        this.disk.item(to);
        (s.saved ??= []).push(to);
      } catch (e) { s.errors.push(`A download failed: ${e.message}`); }
    });
  }

  async closeApp(app) {
    const s = this.open.get(app);
    if (!s) return `${app} was not open.`;
    this.open.delete(app);
    await s.page?.close().catch(() => {});
    await s.server.stop();
    return `${app} is closed. What it saved is kept.`;
  }

  async close() {
    for (const app of [...this.open.keys()]) await this.closeApp(app);
    await (await this.context)?.close();
  }

  /** Lets the page finish what an action began. */
  async settle(s, ms = 350) {
    await s.page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});
    await sleep(ms);
  }

  /* ---------- What a page asks of this computer ---------- */

  async fromPage(source, msg) {
    // The page says which app it is by where it is, not by what it claims.
    const app = this.appAt(source.frame.url());
    const s = app && this.open.get(app);
    if (!s || s.page !== source.page) return { error: { code: 'forbidden', message: 'Not an app of this remote' } };
    try {
      return { value: await this.serve(app, s, msg.op, msg.args || []) };
    } catch (e) {
      return { error: { code: e.code || 'error', message: e.message } };
    }
  }

  async serve(app, s, op, args) {
    const d = this.disk;
    if (op.startsWith('kv.')) return d.kv(app, op.slice(3), args);
    switch (op) {
      case 'fs.write': return d.write(app, args[0], Buffer.from(args[1], 'base64'), args[2] || {});
      case 'fs.read': return { data: d.read(app, args[0], args[1] || {}).toString('base64'), type: typeOf(d.at(app, args[0])) };
      case 'fs.readdir': return d.readdir(app, args[0]);
      case 'fs.stat': return d.item(d.at(app, args[0]));
      case 'fs.mkdir': return d.mkdir(app, args[0], args[1]);
      case 'fs.delete': return d.delete(app, args[0]);
      case 'fs.rename': return d.rename(app, args[0], args[1]);
      case 'fs.move': return d.move(app, args[0], args[1], args[2]);
      case 'fs.copy': return d.copy(app, args[0], args[1], args[2]);
      case 'ask': return this.fromApp(app, s, args[0], args[1]);
      default: throw Object.assign(new Error(`${op} is not supported here`), { code: 'not_supported' });
    }
  }

  /** Puts a question on the list and waits for its answer. */
  ask(s, kind, info, settle = null) {
    return new Promise((resolve, reject) => {
      const q = { id: `q${this.nextAsk++}`, kind, info };
      q.answer = async (a) => {
        s.asks = s.asks.filter((x) => x !== q);
        try { resolve(settle ? await settle(a) : a); } catch (e) { reject(e); throw e; }
      };
      s.asks.push(q);
    });
  }

  async fromApp(app, s, kind, info) {
    if (kind === 'ai') return this.ask(s, 'ai', this.unpack(app, info));
    if (kind === 'open-file' || kind === 'open-folder') {
      return this.ask(s, kind, info, (a) => (a.files ? a.files.map((p) => this.disk.item(this.disk.norm(app, p))) : null));
    }
    if (kind === 'choice' || kind === 'prompt') return this.ask(s, kind, info, (a) => a.text ?? null);
    throw new Error(`Unknown question: ${kind}`);
  }

  /** Files and pictures inside a question are put in the app's folder, where the AI can look at them. */
  unpack(app, x) {
    const save = (name, type, data) => {
      const ext = path.extname(name) || `.${(type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '').replace('jpeg', 'jpg')}`;
      const base = path.basename(name, path.extname(name)).replace(/[^\w.-]+/g, '-') || 'attachment';
      return this.disk.write(app, `questions/${base}${ext}`, Buffer.from(data, 'base64'), { dedupeName: true, createMissingParents: true }).path;
    };
    const walk = (v) => {
      if (typeof v === 'string') {
        const m = /^data:([\w/+.-]+);base64,([A-Za-z0-9+/=]{200,})$/.exec(v);
        return m ? `[file ${save('picture', m[1], m[2])}]` : v;
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') {
        if (v.$file) return `[file ${save(v.$file.name, v.$file.type, v.$file.data)}]`;
        if (v.type === 'base64' && typeof v.data === 'string') return `[file ${save('attachment', v.media_type || '', v.data)}]`;
        return Object.fromEntries(Object.entries(v).map(([k, y]) => [k, walk(y)]));
      }
      return v;
    };
    return walk(x);
  }

  /* ---------- Questions ---------- */

  describe(q) {
    if (q.kind !== 'ai') return { id: q.id, kind: q.kind, ...q.info };
    const { prompt, media } = q.info;
    return { id: q.id, kind: 'ai', question: cut(typeof prompt === 'string' ? prompt : JSON.stringify(prompt), 20000), ...(media?.length ? { attached: media } : {}) };
  }

  async answer(app, id, a) {
    const s = this.state(app);
    const q = s.asks.find((x) => x.id === id);
    if (!q) throw new Error(`${app} has no question ${id} waiting.`);
    const ok = { ai: a.text != null || a.cancel, dialog: a.accept != null, 'open-file': a.files || a.cancel, 'open-folder': a.files || a.cancel, choice: a.text != null || a.cancel, prompt: a.text != null || a.cancel }[q.kind];
    if (!ok) throw new Error({ ai: 'Answer with text, or cancel.', dialog: 'Answer with accept: true or false.', 'open-file': 'Answer with files (paths in the shared folder), or cancel.', 'open-folder': 'Answer with files holding the folder\'s path, or cancel.' }[q.kind] || 'Answer with text, or cancel.');
    if (a.files) for (const f of a.files) this.disk.item(this.disk.norm(app, f));
    await q.answer(q.kind === 'ai' ? (a.cancel ? { error: 'Cancelled.' } : { text: a.text }) : a.cancel ? {} : a);
    await this.settle(s, 600);
    return this.look(app);
  }

  /* ---------- Seeing and touching ---------- */

  snapshot(s) { return s.page.ariaSnapshot({ mode: 'ai', timeout: 15000 }); }

  /** `find` keeps only the lines that hold it: a full page can run to hundreds. */
  async look(app, { find } = {}) {
    const s = this.state(app);
    const parts = [];
    // A browser dialog holds the page still: asking the page anything would wait for it.
    if (!s.asks.some((q) => q.kind === 'dialog')) {
      let page = await this.snapshot(s);
      if (find) page = page.split('\n').filter((l) => l.toLowerCase().includes(String(find).toLowerCase())).map((l) => l.trim()).join('\n') || `Nothing on the page holds "${find}".`;
      parts.push(`${await s.page.title()} (${app})`, cut(page, MAX_LOOK));
    }
    // The assistant waiting for its next command is how things stand while the remote is in use, not a question.
    const idle = this.toolAsk(s);
    if (idle && !idle.told) {
      const results = lastResults(idle.info.prompt);
      if (results.length) parts.unshift(`Results of the last command:\n${cut(results.join('\n'), MAX_TEXT)}`);
      idle.told = true;
    }
    const asks = s.asks.filter((q) => !isToolAsk(q));
    if (asks.length) parts.push(`Waiting for an answer:\n${JSON.stringify(asks.map((q) => this.describe(q)), null, 1)}`);
    if (s.saved?.length) { parts.push(`Downloaded: ${s.saved.join(', ')}`); s.saved = []; }
    if (s.errors.length) { parts.push(`Errors in the page:\n${s.errors.join('\n')}`); s.errors = []; }
    return parts.join('\n\n');
  }

  async screenshot(app) {
    const s = this.ready(app);
    return s.page.screenshot({ type: 'png' });
  }

  async act(app, a) {
    const s = this.ready(app);
    const { page } = s;
    const spot = () => {
      if (!a.ref) throw new Error(`${a.action} needs ref, from look.`);
      return page.locator(`aria-ref=${String(a.ref).replace(/[^\w]/g, '')}`);
    };
    const needXY = (...names) => { for (const n of names) if (!Number.isFinite(a[n])) throw new Error(`${a.action} needs ${names.join(', ')}.`); };
    const timeout = 8000;
    const steps = {
      click: async () => {
        const o = { button: a.button || 'left', clickCount: a.double ? 2 : 1 };
        if (a.ref) return spot().click({ ...o, timeout });
        needXY('x', 'y');
        return page.mouse.click(a.x, a.y, o);
      },
      hover: async () => { if (a.ref) return spot().hover({ timeout }); needXY('x', 'y'); return page.mouse.move(a.x, a.y); },
      fill: () => spot().fill(String(a.text ?? ''), { timeout }),
      select: () => spot().selectOption(String(a.text ?? ''), { timeout }),
      type: () => page.keyboard.type(String(a.text ?? '')),
      press: () => { if (!a.key) throw new Error('press needs key.'); return page.keyboard.press(a.key); },
      drag: async () => {
        needXY('x', 'y', 'to_x', 'to_y');
        await page.mouse.move(a.x, a.y);
        await page.mouse.down();
        await page.mouse.move(a.to_x, a.to_y, { steps: 12 });
        await page.mouse.up();
      },
      scroll: async () => { needXY('x', 'y'); await page.mouse.move(a.x, a.y); return page.mouse.wheel(0, a.dy ?? 400); },
    };
    if (!Object.hasOwn(steps, a.action)) throw new Error(`There is no action "${a.action}". Use one of: ${Object.keys(steps).join(', ')}.`);
    await this.untilDialog(s, steps[a.action]());
    await this.settle(s);
    return this.look(app);
  }

  /** Runs code in the app's page. `import('/src/…')` gives the app's own modules, already loaded. */
  async runJs(app, code) {
    const s = this.ready(app);
    const { done, value } = await this.untilDialog(s, s.page.evaluate(`(async () => {\n${code}\n})()`));
    if (!done) return `The code opened a browser dialog.\n${await this.look(app)}`;
    return cut(value === undefined ? 'Done (nothing returned).' : typeof value === 'string' ? value : JSON.stringify(value, null, 1), MAX_LOOK);
  }

  /* ---------- The commands an app has for its assistant ---------- */

  toolAsk(s) { return s.asks.find(isToolAsk); }

  async waitFor(test, ms) {
    const end = Date.now() + ms;
    for (;;) {
      const got = test();
      if (got || Date.now() > end) return got;
      await sleep(60);
    }
  }

  /** Has the app's assistant ask what to do, which is when it says which commands it has. */
  async session(app) {
    const s = this.ready(app);
    const waiting = this.toolAsk(s);
    if (waiting && s.rounds < ROUNDS) return waiting;
    if (waiting) { await waiting.answer({ text: 'Done.' }); await this.settle(s, 500); }
    s.rounds = 0;
    const { page } = s;
    const box = page.locator('textarea:visible, [contenteditable="true"]:visible, input[type="text"]:visible').and(page.locator('[aria-label*="assistant" i], [placeholder*="Ask" i], [placeholder*="Describe" i], [aria-label*="Ask" i]')).last();
    if (!(await box.isVisible().catch(() => false))) {
      const button = page.getByRole('button', { name: /assistant/i }).filter({ visible: true }).first();
      if (await button.isVisible().catch(() => false)) await button.click({ timeout: 5000 });
      await box.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    }
    if (!(await box.isVisible().catch(() => false))) throw new Error(`The assistant's message box is not on screen in ${app}. Open a document and its assistant panel with act, then try again.`);
    await box.fill('Remote control session.');
    await box.press('Enter');
    const q = await this.waitFor(() => this.toolAsk(s), 15000);
    if (!q) throw new Error(`${app}'s assistant did not ask anything. Use look to see what it is waiting for.`);
    return q;
  }

  async commands(app) {
    this.ready(app);
    if (app === 'contacts') return this.runContacts('tools/list');
    if (!hasCommands(app)) throw new Error(`${app} has no commands of its own for an AI. Use look and act, or run_js.`);
    const q = await this.session(app);
    return q.info.options.tools.map((t) => { const f = t.function || t; return { name: f.name, description: f.description, input: f.parameters || f.input_schema }; });
  }

  async command(app, name, input = {}) {
    const s = this.ready(app);
    if (app === 'contacts') return this.runContacts('tools/call', { name, arguments: input });
    if (!hasCommands(app)) throw new Error(`${app} has no commands of its own for an AI. Use look and act, or run_js.`);
    const q = await this.session(app);
    const names = q.info.options.tools.map((t) => (t.function || t).name);
    if (!names.includes(name)) throw new Error(`${app} has no command "${name}". It has: ${names.join(', ')}.`);
    s.rounds++;
    await q.answer({ calls: [{ id: `call_${Date.now()}_${s.rounds}`, name, input }] });
    // An app may want a yes before it clears or replaces something. That is for whoever holds the remote to say.
    const allow = s.page.getByRole('button', { name: /^(allow|approve|run plan|run all)\b/i }).filter({ visible: true }).first();
    const end = Date.now() + 60000;
    while (Date.now() < end) {
      const next = await this.waitFor(() => this.toolAsk(s), 500);
      if (next) { next.told = true; return lastResults(next.info.prompt).join('\n') || 'Done.'; }
      if (s.asks.some((q) => q.kind === 'dialog')) break;
      if (await allow.isVisible().catch(() => false)) {
        const buttons = (await this.snapshot(s)).split('\n').filter((l) => /button "(allow|don.t allow|deny|approve|run plan|run all|cancel|discard|dismiss)/i.test(l)).map((l) => l.trim());
        const asked = await allow.locator('xpath=ancestor::*[self::section or self::dialog or @role][1]').innerText({ timeout: 2000 }).catch(() => '');
        return `The app wants permission for ${name} before it does it. Use act to click one of these; the result is then in what act shows.\n${cut(asked, 2000)}\n${buttons.join('\n')}`;
      }
    }
    return `${name} was sent, but the app has not come back with a result yet:\n\n${await this.look(app)}`;
  }

  /** Contacts speaks MCP itself. Its own module table is used as is, with every method granted: this is the owner's remote. */
  async runContacts(method, params = {}) {
    const { page } = this.state('contacts');
    const reply = await page.evaluate(async ({ method: m, params: p }) => {
      const load = (f) => import(/* @vite-ignore */ f);
      const [{ store }, { createMethods }, { createMcp }, { METHODS }] = await Promise.all(['/src/store.js', '/src/api/methods.js', '/src/api/mcp.js', '/src/api/protocol.js'].map(load));
      const mcp = createMcp({ methods: createMethods({ store }), granted: [...METHODS] });
      return mcp.handle({ jsonrpc: '2.0', id: 1, method: m, params: p });
    }, { method, params });
    if (reply.error) throw new Error(reply.error.message);
    if (method === 'tools/list') return reply.result.tools.map((t) => ({ name: t.name, description: t.description, input: t.inputSchema }));
    const text = reply.result.content.map((c) => c.text).join('\n');
    if (reply.result.isError) throw new Error(text);
    return text;
  }

  /* ---------- Files ---------- */

  files(a) {
    const d = this.disk;
    const at = (p) => { if (!p) throw new Error(`${a.action} needs path.`); return d.norm('files', p); };
    const host = () => { if (!a.computer_path) throw new Error(`${a.action} needs computer_path.`); return path.resolve(a.computer_path); };
    switch (a.action) {
      case 'list': return d.readdir('files', a.path || '~').map((i) => ({ path: i.path, folder: i.is_dir || undefined, size: i.size ?? undefined }));
      case 'read':
        if (typeOf(at(a.path)).startsWith('image/')) return { $image: d.read('files', at(a.path)), type: typeOf(at(a.path)) };
        return cut(d.read('files', at(a.path)).toString('utf8'), MAX_LOOK);
      case 'write': return d.write('files', at(a.path), Buffer.from(String(a.text ?? '')), { createMissingParents: true }).path;
      case 'import': return d.write('files', at(a.path || `~/Documents/${path.basename(host())}`), fs.readFileSync(host()), { createMissingParents: true, dedupeName: true }).path;
      case 'export': {
        const to = host();
        if (fs.existsSync(to)) throw new Error(`${to} already exists. Choose another name.`);
        fs.writeFileSync(to, d.read('files', at(a.path)));
        return `Saved to ${to}`;
      }
      default: throw new Error(`There is no files action "${a.action}". Use list, read, write, import or export.`);
    }
  }
}

const isToolAsk = (q) => q.kind === 'ai' && q.info.options?.tools?.length > 0;

/** What the commands just answered: the tool messages at the end of the conversation. */
export function lastResults(messages) {
  const out = [];
  const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => b?.text ?? (b?.content != null ? text(b.content) : JSON.stringify(b))).join('\n') : JSON.stringify(c));
  for (const m of [...(Array.isArray(messages) ? messages : [])].reverse()) {
    // A picture a command took follows its result, as a message of its own.
    if (m.role === 'user') out.unshift(...(JSON.stringify(m.content).match(/\[file [^\]"]+\]/g) || []));
    const blocks = Array.isArray(m.content) ? m.content.filter((b) => b?.type === 'tool_result') : [];
    if (m.role === 'tool') out.unshift(text(m.content));
    else if (blocks.length) out.unshift(...blocks.map((b) => text(b.content)));
    else if (m.role === 'assistant') break;
  }
  return out;
}

export { listApps };
