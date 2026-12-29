/** The remote as tools: the same list for MCP (mcp.mjs) and the command line (cli.mjs). */
import { listApps } from './apps.mjs';

const app = { type: 'string', description: 'The app, as list_apps names it, e.g. "spreadsheet".' };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const s = (description, more) => ({ type: 'string', description, ...more });
const n = (description) => ({ type: 'number', description });
const b = (description) => ({ type: 'boolean', description });

export const TOOLS = [
  { name: 'list_apps', description: 'The apps there are, what each replaces, and whether it has commands made for an AI (ai_commands).', inputSchema: obj({}), run: () => listApps() },
  { name: 'open_app', description: 'Open an app and see its page. The first time, its packages are installed, which can take a minute. Files and data are kept between runs.', inputSchema: obj({ app, file: s('Open this file from the shared folder with it, e.g. "~/Documents/offer.xlsx".'), fresh: b('Reload the app if it is already open.') }, ['app']), run: (r, a) => r.openApp(a.app, a) },
  { name: 'close_app', description: 'Close an app. What it saved is kept.', inputSchema: obj({ app }, ['app']), run: (r, a) => r.closeApp(a.app) },
  { name: 'commands', description: 'The commands an app has for an AI, with what each takes. Only apps with ai_commands. Prefer these to clicking.', inputSchema: obj({ app, name: s('Show this command alone, in full. Without it, names and short descriptions.') }, ['app']),
    run: async (r, a) => {
      const all = await r.commands(a.app);
      if (!a.name) return all.map((c) => `${c.name}: ${String(c.description || '').split(/(?<=\.)\s/)[0].slice(0, 200)}`).join('\n');
      const one = all.find((c) => c.name === a.name);
      if (!one) throw new Error(`${a.app} has no command "${a.name}".`);
      return one;
    } },
  { name: 'command', description: 'Run one of an app\'s commands and get its result.', inputSchema: obj({ app, name: s('The command\'s name.'), input: { type: 'object', description: 'What the command takes, as commands describes it.' } }, ['app', 'name']), run: (r, a) => r.command(a.app, a.name, a.input) },
  { name: 'look', description: 'See an open app\'s page as text: what is on it, with a ref for each thing act can use, and questions the app is waiting on.', inputSchema: obj({ app, find: s('Only the lines that hold this text, e.g. "Save". Use it on pages with a lot on them.') }, ['app']), run: (r, a) => r.look(a.app, a) },
  { name: 'screenshot', description: 'A picture of an open app, 1280 by 800. For canvases and charts, which look cannot describe.', inputSchema: obj({ app }, ['app']), run: async (r, a) => ({ $image: await r.screenshot(a.app), type: 'image/png' }) },
  { name: 'act', description: 'Use the page as a person would, then see it again. click and hover take a ref from look, or x and y; fill and select take a ref and text; type writes where the cursor is; press takes a key such as "Enter" or "Control+S"; drag goes from x, y to to_x, to_y.', inputSchema: obj({ app, action: s('What to do.', { enum: ['click', 'hover', 'fill', 'select', 'type', 'press', 'drag', 'scroll'] }), ref: s('From look, e.g. "e12".'), text: s('Text to put in, or the option to select.'), key: s('For press.'), x: n('Pixels from the left.'), y: n('Pixels from the top.'), to_x: n('For drag.'), to_y: n('For drag.'), dy: n('For scroll: pixels down.'), button: s('For click.', { enum: ['left', 'right', 'middle'] }), double: b('Double-click.') }, ['app', 'action']), run: (r, a) => r.act(a.app, a) },
  { name: 'answer', description: 'Answer a question an app is waiting on (look lists them): text for an AI question or a prompt, files for one that opens files, accept for a browser dialog, or cancel.', inputSchema: obj({ app, id: s('The question\'s id.'), text: s('The answer.'), files: { type: 'array', items: { type: 'string' }, description: 'Paths in the shared folder.' }, accept: b('For a browser dialog.'), cancel: b('Give no answer.') }, ['app', 'id']), run: (r, a) => r.answer(a.app, a.id, a) },
  { name: 'files', description: 'The folder all the apps share: ~/Documents, ~/Desktop, ~/Downloads, ~/Pictures. list, read (text or a picture), write (text), import a file from this computer, or export one to it.', inputSchema: obj({ action: s('What to do.', { enum: ['list', 'read', 'write', 'import', 'export'] }), path: s('Path in the shared folder, e.g. "~/Documents/offer.xlsx".'), text: s('For write.'), computer_path: s('For import and export: the file\'s path on this computer.') }, ['action']), run: (r, a) => r.files(a) },
  { name: 'run_js', description: 'Run JavaScript in an app\'s page and get what it returns. import("/src/…") gives the app\'s own modules, so an app without commands can still be worked directly (e.g. invoicing\'s store). Read the app\'s source first.', inputSchema: obj({ app, code: s('The body of an async function.') }, ['app', 'code']), run: (r, a) => r.runJs(a.app, a.code) },
];

export async function callTool(remote, name, args = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`There is no tool "${name}".`);
  for (const k of tool.inputSchema.required) if (args[k] == null) throw new Error(`${name} needs ${k}.`);
  return tool.run(remote, args);
}
