/**
 * What the apps keep, on this computer's disk: a home folder every app shares
 * (so a file made in one opens in another) and one key-value file per app.
 * This is the storage half of the stand-in for the Puter SDK (puter-shim.js).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const USER = 'demo';
const fail = (code, message) => Object.assign(new Error(message), { code });
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const TYPES = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf', json: 'application/json', csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', html: 'text/html',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
};
export const typeOf = (name) => TYPES[path.extname(name).slice(1).toLowerCase()] || 'application/octet-stream';

/** A whole file or the old one, never half of either. */
function writeJSON(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}
function readJSON(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  return JSON.parse(text);
}

export class Disk {
  constructor(dir) {
    this.dir = path.resolve(dir);
    this.root = path.join(this.dir, 'files');
    for (const d of ['Desktop', 'Documents', 'Downloads', 'Pictures', 'AppData', '.mail/objects']) fs.mkdirSync(path.join(this.root, USER, d), { recursive: true });
    this.realRoot = fs.realpathSync(this.root);
    this.idsFile = path.join(this.dir, 'file-ids.json');
    this.ids = readJSON(this.idsFile, {});
  }

  /** The path as Puter writes it: absolute, /demo/…; a relative one is inside the app's own data folder. */
  norm(app, p) {
    let s = String(p ?? '');
    if (s.includes('\0')) throw fail('invalid_path', 'Invalid path');
    if (s === '~' || s.startsWith('~/')) s = `/${USER}${s.slice(1)}`;
    else if (!s.startsWith('/')) s = `/${USER}/AppData/${app}/${s}`;
    s = path.posix.normalize(s);
    return s.length > 1 ? s.replace(/\/+$/, '') : s;
  }

  /** Where that is on this disk. A link that leads out of the home folder is refused. */
  real(p) {
    const file = path.join(this.root, p);
    let at = file;
    while (!fs.existsSync(at)) at = path.dirname(at);
    const real = fs.realpathSync(at);
    if (real !== this.realRoot && !real.startsWith(this.realRoot + path.sep)) throw fail('forbidden', `${p} is outside the shared folder`);
    return file;
  }

  /** A path from what the SDK accepts: text, or an item (by its id first, so a renamed file is still found). */
  at(app, ref) {
    if (ref && typeof ref === 'object') {
      const id = ref.uid ?? ref.id;
      const found = id && Object.keys(this.ids).find((k) => this.ids[k] === id);
      if (found) return found;
      if (ref.path) return this.norm(app, ref.path);
      throw fail('subject_does_not_exist', 'No such file');
    }
    return this.norm(app, ref);
  }

  item(p) {
    let st;
    try { st = fs.statSync(this.real(p)); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw fail('subject_does_not_exist', `${p} does not exist`);
      throw e;
    }
    if (!this.ids[p]) { this.ids[p] = randomUUID(); writeJSON(this.idsFile, this.ids); }
    const name = path.posix.basename(p);
    return {
      id: this.ids[p], uid: this.ids[p], path: p, name, is_dir: st.isDirectory(), size: st.isDirectory() ? null : st.size,
      type: st.isDirectory() ? null : typeOf(name), modified: Math.floor(st.mtimeMs / 1000), created: Math.floor(st.birthtimeMs / 1000),
      parent: path.posix.dirname(p), dirname: path.posix.dirname(p), writable: true,
    };
  }

  free(p) {
    if (!fs.existsSync(this.real(p))) return p;
    const ext = path.posix.extname(p);
    const stem = p.slice(0, p.length - ext.length);
    for (let n = 1; ; n++) if (!fs.existsSync(this.real(`${stem} (${n})${ext}`))) return `${stem} (${n})${ext}`;
  }

  /** Ids follow their files: `to` null forgets them. */
  moveIds(from, to) {
    for (const k of Object.keys(this.ids)) {
      if (k !== from && !k.startsWith(`${from}/`)) continue;
      if (to) this.ids[to + k.slice(from.length)] = this.ids[k];
      delete this.ids[k];
    }
    writeJSON(this.idsFile, this.ids);
  }

  write(app, ref, bytes, opts = {}) {
    let p = this.at(app, ref);
    const parent = path.posix.dirname(p);
    if (!fs.existsSync(this.real(parent))) {
      const ownData = p.startsWith(`/${USER}/AppData/`);
      if (!opts.createMissingParents && !opts.createMissingAncestors && !ownData) throw fail('dest_does_not_exist', `${parent} does not exist`);
      fs.mkdirSync(this.real(parent), { recursive: true });
    }
    if (fs.existsSync(this.real(p))) {
      if (fs.statSync(this.real(p)).isDirectory()) throw fail('item_with_same_name_exists', `${p} is a folder`);
      if (opts.dedupeName) p = this.free(p);
      else if (opts.overwrite === false) throw fail('item_with_same_name_exists', `${p} already exists`);
    }
    const file = this.real(p);
    const tmp = `${file}.${process.pid}.part`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, file);
    return this.item(p);
  }

  read(app, ref, opts = {}) {
    const p = this.at(app, ref);
    if (this.item(p).is_dir) throw fail('cannot_read_a_directory', `${p} is a folder`);
    const all = fs.readFileSync(this.real(p));
    if (opts.offset == null && opts.byte_count == null) return all;
    const from = Number(opts.offset) || 0;
    return all.subarray(from, opts.byte_count == null ? undefined : from + Number(opts.byte_count));
  }

  readdir(app, ref) {
    const p = this.at(app, ref);
    if (!this.item(p).is_dir) throw fail('readdir_of_non_directory', `${p} is not a folder`);
    return fs.readdirSync(this.real(p)).filter((n) => !n.endsWith('.part')).map((n) => this.item(path.posix.join(p, n)));
  }

  mkdir(app, ref, opts = {}) {
    let p = this.at(app, ref);
    if (fs.existsSync(this.real(p))) {
      if (opts.dedupeName) p = this.free(p);
      else throw fail('item_with_same_name_exists', `${p} already exists`);
    }
    fs.mkdirSync(this.real(p), { recursive: true });
    return this.item(p);
  }

  delete(app, refs) {
    for (const ref of Array.isArray(refs) ? refs : [refs]) {
      const p = this.at(app, ref);
      this.item(p);
      if (p.split('/').length <= 3) throw fail('forbidden', `${p} cannot be deleted`);
      fs.rmSync(this.real(p), { recursive: true });
      this.moveIds(p, null);
    }
    return true;
  }

  rename(app, ref, name) {
    if (!name || /[/\0]/.test(name) || name === '.' || name === '..') throw fail('invalid_file_name', 'Invalid name');
    const p = this.at(app, ref);
    return this.relocate(p, path.posix.join(path.posix.dirname(p), name), {});
  }

  /** Into a folder that exists, or to a new path. */
  target(from, to, opts) {
    const real = this.real(to);
    if (fs.existsSync(real) && fs.statSync(real).isDirectory()) return path.posix.join(to, opts.newName || path.posix.basename(from));
    return to;
  }

  relocate(from, to, opts) {
    this.item(from);
    if (from === to) return this.item(from);
    if (to.startsWith(`${from}/`)) throw fail('cannot_move_item_into_itself', 'A folder cannot go into itself');
    let dest = to;
    if (fs.existsSync(this.real(dest))) {
      if (opts.dedupeName) dest = this.free(dest);
      else if (!opts.overwrite) throw fail('item_with_same_name_exists', `${dest} already exists`);
      else { fs.rmSync(this.real(dest), { recursive: true }); this.moveIds(dest, null); }
    }
    if (opts.createMissingParents) fs.mkdirSync(this.real(path.posix.dirname(dest)), { recursive: true });
    fs.renameSync(this.real(from), this.real(dest));
    this.moveIds(from, dest);
    return this.item(dest);
  }

  move(app, ref, to, opts = {}) {
    const from = this.at(app, ref);
    return this.relocate(from, this.target(from, this.at(app, to), opts), opts);
  }

  copy(app, ref, to, opts = {}) {
    const from = this.at(app, ref);
    this.item(from);
    let dest = this.target(from, this.at(app, to), opts);
    if (dest === from || dest.startsWith(`${from}/`)) {
      if (dest === from && opts.dedupeName) dest = this.free(dest);
      else throw fail('source_and_dest_are_the_same', 'The copy would land on the original');
    } else if (fs.existsSync(this.real(dest))) {
      if (opts.dedupeName) dest = this.free(dest);
      else if (!opts.overwrite) throw fail('item_with_same_name_exists', `${dest} already exists`);
    }
    if (opts.createMissingParents) fs.mkdirSync(this.real(path.posix.dirname(dest)), { recursive: true });
    fs.cpSync(this.real(from), this.real(dest), { recursive: true });
    return this.item(dest);
  }

  /* ---------- Key-value store ---------- */

  kvFile(app) { return path.join(this.dir, 'kv', `${app}.json`); }

  /** Runs one change over an app's keys. Everything here is synchronous, so two callers never interleave. */
  kv(app, op, args) {
    const file = this.kvFile(app);
    const all = new Map(Object.entries(readJSON(file, {})));
    const now = Date.now();
    for (const [k, e] of all) if (e.exp && e.exp <= now) all.delete(k);
    const save = () => writeJSON(file, Object.fromEntries(all));
    const get = (k) => (all.has(String(k)) ? all.get(String(k)).v : null);
    const put = (k, v) => { all.set(String(k), { ...(all.get(String(k)) || {}), v }); };
    const [key, a, b] = args;
    switch (op) {
      case 'get': return Array.isArray(key) ? key.map(get) : get(key);
      case 'set': {
        const pairs = Array.isArray(key) ? key.map((e) => [e.key, e.value]) : key && typeof key === 'object' ? Object.entries(key) : [[key, a]];
        for (const [k, v] of pairs) all.set(String(k), { v: v ?? null, ...(!Array.isArray(key) && b ? { exp: Number(b) * 1000 } : {}) });
        save();
        return true;
      }
      case 'del': all.delete(String(key)); save(); return true;
      case 'flush': all.clear(); save(); return true;
      case 'expire': case 'expireAt': {
        const e = all.get(String(key));
        if (!e) return false;
        e.exp = op === 'expire' ? now + Number(a) * 1000 : Number(a) * 1000;
        save();
        return true;
      }
      case 'incr': case 'decr': {
        const sign = op === 'incr' ? 1 : -1;
        let v = get(key);
        if (a && typeof a === 'object') {
          v = v && typeof v === 'object' ? v : {};
          for (const [p, n] of Object.entries(a)) setPath(v, p, (Number(getPath(v, p)) || 0) + sign * Number(n));
        } else v = (Number(v) || 0) + sign * (a === undefined ? 1 : Number(a));
        put(key, v); save();
        return v;
      }
      case 'add': {
        let v = get(key);
        if (a && typeof a === 'object' && !Array.isArray(a)) {
          v = v && typeof v === 'object' ? v : {};
          for (const [p, add] of Object.entries(a)) setPath(v, p, [...(getPath(v, p) || []), ...(Array.isArray(add) ? add : [add])]);
        } else v = [...(Array.isArray(v) ? v : []), ...(Array.isArray(a) ? a : [a])];
        put(key, v); save();
        return v;
      }
      case 'update': {
        const v = get(key) && typeof get(key) === 'object' ? get(key) : {};
        for (const [p, x] of Object.entries(a || {})) setPath(v, p, x);
        put(key, v);
        if (b) all.get(String(key)).exp = now + Number(b) * 1000;
        save();
        return v;
      }
      case 'remove': {
        const v = get(key);
        for (const p of args.slice(1).flat()) dropPath(v, p);
        put(key, v); save();
        return v;
      }
      case 'list': {
        const o = key && typeof key === 'object' ? key : { pattern: typeof key === 'string' ? key : undefined, returnValues: key === true || a === true };
        const prefix = String(o.pattern ?? '').replace(/\*$/, '');
        const names = [...all.keys()].filter((k) => k.startsWith(prefix)).sort();
        const row = (k) => (o.returnValues ? { key: k, value: get(k) } : k);
        if (o.limit == null && o.cursor == null) return names.map(row);
        const from = o.cursor ? names.findIndex((k) => k > o.cursor) : 0;
        const page = from < 0 ? [] : names.slice(from, from + (Number(o.limit) || 1000));
        const more = page.length && page.at(-1) !== names.at(-1);
        return { items: page.map(row), ...(more ? { cursor: page.at(-1) } : {}) };
      }
      default: throw fail('not_supported', `kv.${op} is not supported here`);
    }
  }
}

const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const steps = (p) => {
  const s = String(p).split('.');
  if (s.some((k) => UNSAFE.has(k))) throw fail('invalid_path', 'Invalid path');
  return s;
};
const getPath = (o, p) => steps(p).reduce((x, k) => (x && typeof x === 'object' && own(x, k) ? x[k] : undefined), o);
function setPath(o, p, v) {
  const s = steps(p);
  let at = o;
  for (const k of s.slice(0, -1)) at = at[k] && typeof at[k] === 'object' ? at[k] : (at[k] = {});
  at[s.at(-1)] = v;
}
function dropPath(o, p) {
  const s = steps(p);
  const at = s.length > 1 ? getPath(o, s.slice(0, -1).join('.')) : o;
  if (Array.isArray(at)) at.splice(Number(s.at(-1)), 1);
  else if (at && typeof at === 'object') delete at[s.at(-1)];
}
