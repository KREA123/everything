/**
 * Stands in for https://js.puter.com/v2/ in the pages the remote opens, so an
 * app runs with no Puter account and keeps its data on this computer.
 *
 * What the apps ask the AI is not answered here: the question waits until
 * whoever holds the remote answers it (remote.mjs). That is also how the
 * remote reaches the commands an app offers its own assistant.
 *
 * Nothing leaves the computer: sending email, publishing pages and calling
 * other people are refused, so no app can say it did them.
 *
 * The settings below, { app, env, items }, are filled in when the file is served.
 */
(() => {
  if (window.puter?.__remote) return;
  const config = __CONFIG__;
  const host = async (op, ...args) => {
    const r = await window.__everythingHost({ app: config.app, op, args });
    if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code });
    return r.value;
  };

  const toB64 = (buffer) => {
    const bytes = new Uint8Array(buffer);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const asBlob = (data) => (data instanceof Blob ? data
    : new Blob([data == null ? '' : typeof data === 'string' || data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? data : JSON.stringify(data)]));
  const plainRef = (r) => (r && typeof r === 'object' ? { uid: r.uid ?? r.id, path: r.path } : r);

  /** A file as the SDK hands it over: its facts, and methods of its own. */
  const wrap = (it) => it && Object.defineProperties({ ...it }, Object.fromEntries(Object.entries({
    read: () => fs.read(it),
    write: (data) => fs.write(it.path, data, { overwrite: true }),
    readdir: () => fs.readdir(it.path),
    rename: (name) => fs.rename(it, name),
    delete: () => fs.delete(it),
    isDirectory: { get: () => it.is_dir },
  }).map(([k, v]) => [k, v.get ? { get: v.get } : { value: v }])));

  const spread = (first, key, rest) => (first && typeof first === 'object' && !(first instanceof Blob) && key in first && rest.length === 0 ? first : null);

  const fs = {
    async write(p, data, opts) {
      if (p instanceof File && data === undefined) { data = p; p = p.name; }
      const o = opts || {};
      return wrap(await host('fs.write', plainRef(p), toB64(await asBlob(data).arrayBuffer()), { overwrite: o.overwrite, dedupeName: o.dedupeName, createMissingParents: o.createMissingParents ?? o.createMissingAncestors }));
    },
    async read(p, opts) {
      const o = spread(p, 'path', opts ? [opts] : []) && !p.uid ? p : opts || {};
      const r = await host('fs.read', plainRef(p), { offset: o.offset, byte_count: o.byte_count });
      return new Blob([fromB64(r.data)], { type: r.type });
    },
    async readdir(p) { return (await host('fs.readdir', plainRef(p?.path && !p.uid ? p.path : p ?? '~'))).map(wrap); },
    async stat(p) { return wrap(await host('fs.stat', plainRef(p))); },
    async mkdir(p, o = {}) { return wrap(await host('fs.mkdir', plainRef(p), { dedupeName: o?.dedupeName })); },
    async delete(p) { return host('fs.delete', Array.isArray(p) ? p.map(plainRef) : plainRef(p?.paths ?? p)); },
    async rename(p, name) { return p && name === undefined ? wrap(await host('fs.rename', plainRef(p), p.newName)) : wrap(await host('fs.rename', plainRef(p), name)); },
    async move(p, to, o) { return wrap(await host('fs.move', plainRef(p), plainRef(to), o || {})); },
    async copy(p, to, o) { const it = wrap(await host('fs.copy', plainRef(p), plainRef(to), o || {})); return [it]; },
    async upload(items, dir = '~/Desktop', o = {}) {
      const list = items instanceof Blob ? [items] : [...items];
      const out = [];
      for (const f of list) out.push(await fs.write(`${typeof dir === 'object' ? dir.path : dir}/${f.name || 'file'}`, f, { dedupeName: true, ...o }));
      return out.length === 1 ? out[0] : out;
    },
    async getReadURL(p) { return URL.createObjectURL(await fs.read(p)); },
    async space() { return { capacity: 1e11, used: 0 }; },
    async listShared() { return { items: [] }; },
    async getShares() { return []; },
  };

  const kv = { MAX_KEY_SIZE: 1024, MAX_VALUE_SIZE: 400 * 1024 };
  for (const op of ['get', 'set', 'del', 'incr', 'decr', 'add', 'update', 'remove', 'list', 'flush', 'expire', 'expireAt']) {
    kv[op] = (...args) => host(`kv.${op}`, ...args.map((a) => (a === undefined ? null : a)));
  }

  /* ---------- AI: the question goes to whoever holds the remote ---------- */

  const refuse = (what) => async () => { throw Object.assign(new Error(`${what} is not available through the remote.`), { code: 'not_supported' }); };

  /** Questions may carry pictures and files; the host gets them as data it can put in a file. */
  async function portable(x, depth = 0) {
    if (x instanceof Blob) return { $file: { name: x.name || 'attachment', type: x.type, data: toB64(await x.arrayBuffer()) } };
    if (depth > 12 || typeof x === 'function' || x instanceof AbortSignal) return undefined;
    if (Array.isArray(x)) return Promise.all(x.map((v) => portable(v, depth + 1)));
    if (x && typeof x === 'object') return Object.fromEntries(await Promise.all(Object.entries(x).map(async ([k, v]) => [k, await portable(v, depth + 1)])));
    return x;
  }

  async function chat(prompt, ...rest) {
    const options = rest.find((a) => a && typeof a === 'object' && !Array.isArray(a) && !(a instanceof Blob)) || (prompt && !Array.isArray(prompt) && typeof prompt === 'object' ? prompt : {});
    const media = rest.filter((a) => a instanceof Blob || typeof a === 'string' || Array.isArray(a));
    const { signal, ...plain } = options;
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
    const asked = host('ask', 'ai', await portable({ prompt, media, options: plain }));
    const answer = await (signal
      ? Promise.race([asked, new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason ?? new DOMException('Aborted', 'AbortError')), { once: true }))])
      : asked);
    if (answer.error) throw Object.assign(new Error(answer.error), { code: 'canceled' });
    const text = answer.text || '';
    const calls = answer.calls || [];
    if (options.stream) {
      return (async function* parts() {
        if (text) yield { type: 'text', text };
        for (const c of calls) yield { type: 'tool_use', id: c.id, name: c.name, input: c.input };
      })();
    }
    return {
      index: 0,
      finish_reason: calls.length ? 'tool_calls' : 'stop',
      message: { role: 'assistant', content: text, ...(calls.length ? { tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}) },
      text,
      toString: () => text,
      valueOf: () => text,
    };
  }

  /* ---------- Windows and pickers ---------- */

  const launched = (config.items || []).map(wrap);
  const ui = {
    setWindowTitle(t) { document.title = t; },
    onLaunchedWithItems(fn) { if (launched.length) setTimeout(() => fn(launched), 0); },
    onItemsOpened() {}, onWindowClose() {}, hideWindow() {}, showWindow() {},
    setMenubar() {}, hideSpinner() {}, showSpinner() {}, setWindowSize() {}, setWindowWidth() {}, setWindowHeight() {}, setWindowPosition() {},
    disableMenubar() {}, wasLaunchedWithItems: () => launched.length > 0,
    parentApp: () => null,
    async alert(message, buttons) { return host('ask', 'choice', { message: String(message), buttons }); },
    async prompt(message, placeholder) { return host('ask', 'prompt', { message: String(message), placeholder }); },
    async showOpenFilePicker(o) {
      const r = await host('ask', 'open-file', { multiple: !!o?.multiple, accept: o?.accept });
      if (r === null) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
      return o?.multiple ? r.map(wrap) : wrap(r[0]);
    },
    async showDirectoryPicker(o) {
      const r = await host('ask', 'open-folder', {});
      if (r === null) throw Object.assign(new Error('cancelled'), { code: 'cancelled' });
      return o?.multiple ? r.map(wrap) : wrap(r[0]);
    },
    async showSaveFilePicker(data, name) {
      return fs.write(`~/Documents/${String(name || 'Untitled').replace(/[/\\]/g, '-')}`, data, { dedupeName: true });
    },
    async showFontPicker() { return null; },
    async launchApp(name) { throw Object.assign(new Error(`Open ${name} from the remote instead.`), { code: 'not_supported' }); },
  };

  /* ---------- Account ---------- */

  const user = { username: 'demo', uuid: '00000000-0000-4000-8000-000000000001', email: 'demo@example.com', email_confirmed: 1, is_temp: false };
  let signedIn = true;
  const auth = {
    isSignedIn: () => signedIn,
    async signIn() { signedIn = true; return { success: true, token: 'local', username: user.username }; },
    signOut() { signedIn = false; },
    async getUser() { if (!signedIn) throw Object.assign(new Error('Not signed in'), { code: 'token_missing' }); return { ...user }; },
    whoami: () => auth.getUser(),
    async getProfilePicture() { return null; },
  };

  const ready = {
    __remote: true,
    env: config.env,
    appID: config.app, appName: config.app, args: {},
    appDataPath: `/demo/AppData/${config.app}`,
    APIOrigin: 'https://api.puter.com', authToken: null,
    fs, kv, auth, ui,
    getUser: () => auth.getUser(),
    ai: { chat, txt2img: refuse('Making pictures'), txt2vid: refuse('Making video'), txt2speech: refuse('Reading aloud'), img2txt: refuse('Reading pictures'), speech2txt: refuse('Transcribing'), async listModels() { return []; } },
    email: { send: refuse('Sending email'), sendTransactional: refuse('Sending email'), async list() { return []; } },
    workers: { create: refuse('Publishing a worker'), exec: refuse('Calling a worker'), delete: refuse('Deleting a worker'), async list() { return []; }, async get() { return null; } },
    hosting: { create: refuse('Publishing a site'), delete: refuse('Deleting a site'), async list() { return []; }, async get() { return null; } },
    // The shared folder is the apps' to use; anything else a permission could cover is not there.
    perms: { request: async (p) => typeof p === 'string' && p.startsWith('fs:'), check: async (p) => typeof p === 'string' && p.startsWith('fs:') },
    net: { fetch: refuse('Fetching from the web') },
    randName: () => `file-${Math.random().toString(36).slice(2, 8)}`,
    print: (...a) => console.log(...a),
    exit() {},
  };
  window.puter = ready;
})();
