import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EDITOR_PRESETS, editorArgv, editorCommandProblem, splitCommand, startDetached } from '../packages/desktop/src/editorCommand';
import { noticeText, shouldNotify } from '../packages/desktop/src/notify';
import { notificationsWrite, readRequest, ruleScope, SECTIONS } from '../packages/desktop/src/settingsSpec';
import { USER_ONLY_SETTINGS } from '../packages/core/storage/userOnlySettings';
import { MIN_DONE_MS } from '../packages/core/notifications/policy';

/**
 * The settings window's other screens (Approvals, Editor, Notifications) and what is behind
 * them: the editor command the app runs, and system notifications.
 *
 * The pure modules are run. Files that import `electron` are checked over their source.
 */
const DESKTOP = join(__dirname, '..', 'packages', 'desktop', 'src');

function source(...parts: string[]): string {
  return readFileSync(join(DESKTOP, ...parts), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

describe('the editor command template', () => {
  it('splits on spaces, with quotes keeping a part together', () => {
    expect(splitCommand('code -g {path}:{line}')).toEqual(['code', '-g', '{path}:{line}']);
    expect(splitCommand('"/Applications/My Editor.app/bin/ed" --line {line} {path}')).toEqual([
      '/Applications/My Editor.app/bin/ed',
      '--line',
      '{line}',
      '{path}',
    ]);
    expect(splitCommand("subl  '{path}'")).toEqual(['subl', '{path}']);
    expect(splitCommand('ed ""')).toEqual(['ed', '']);
    expect(splitCommand('   ')).toEqual([]);
  });

  it('refuses a quote left open rather than guessing where it ends', () => {
    expect(splitCommand('code "{path}')).toBeUndefined();
    expect(editorCommandProblem('code "{path}')).toMatch(/quote/);
  });

  it('needs a program first and {path} somewhere', () => {
    expect(editorCommandProblem('')).toBeNull();
    expect(editorCommandProblem('code -g {path}:{line}')).toBeNull();
    expect(editorCommandProblem('code -g')).toMatch(/\{path\}/);
    expect(editorCommandProblem('{path}')).toMatch(/program/);
    expect(editorCommandProblem('code\n{path}')).toMatch(/single line/);
  });

  it('puts the path in as one argument, whatever it contains', () => {
    const hostile = '/work/a b/"; rm -rf ~; echo "/$(id)`x`.ts';
    expect(editorArgv('code -g {path}:{line}', hostile, 48)).toEqual({ command: 'code', args: ['-g', `${hostile}:48`] });
    expect(editorArgv('idea --line {line} {path}', hostile, 3)).toEqual({ command: 'idea', args: ['--line', '3', hostile] });
  });

  it('does not substitute inside what it has already put in', () => {
    expect(editorArgv('ed {path} {line}', '/w/{line}.ts', 7)?.args).toEqual(['/w/{line}.ts', '7']);
  });

  it('uses line 1 when there is none worth using', () => {
    expect(editorArgv('ed {path}:{line}', '/w/a.ts', 0)?.args).toEqual(['/w/a.ts:1']);
    expect(editorArgv('ed {path}:{line}', '/w/a.ts', Number.NaN)?.args).toEqual(['/w/a.ts:1']);
  });

  it('gives nothing to run for an empty or broken template, so the default app is used', () => {
    expect(editorArgv('', '/w/a.ts', 1)).toBeUndefined();
    expect(editorArgv('code -g', '/w/a.ts', 1)).toBeUndefined();
  });

  it('offers presets that are all valid', () => {
    for (const preset of EDITOR_PRESETS) expect(editorCommandProblem(preset)).toBeNull();
  });
});

describe('starting the editor', () => {
  it('resolves once a real program has started', async () => {
    await expect(startDetached({ command: process.execPath, args: ['-e', ''] })).resolves.toBeUndefined();
  });

  it('rejects when the program does not exist, so the failure can be reported', async () => {
    await expect(startDetached({ command: 'mitram-no-such-editor-xyz', args: [] })).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never goes through a shell', () => {
    const text = source('editorCommand.ts');
    expect(text).toMatch(/shell: false/);
    expect(text).not.toMatch(/shell: true|exec\(|execSync|spawnSync/);
  });

  it('is read from the user settings only, in main and in the enforced list', () => {
    expect(USER_ONLY_SETTINGS.has('editorCommand')).toBe(true);
    const main = source('main.ts');
    expect(main).toMatch(/getUser<string>\('editorCommand'/);
    expect(main).not.toMatch(/\.get<string>\('editorCommand'/);
  });

  it('reports a command that would not start instead of quietly using the default app', () => {
    const main = source('main.ts');
    const fn = main.slice(main.indexOf('async function openInEditor('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toMatch(/startDetached\(argv/);
    expect(body).toMatch(/catch \(error\)[\s\S]*showMessageBox[\s\S]*Open with Default App/);
  });

  it('is given the line the card asked for, and only a path confined to the project', () => {
    const agent = source('agent.ts');
    expect(agent).toMatch(/this\.openFile\(message\.path, message\.line\)/);
    const fn = agent.slice(agent.indexOf('private async openFile('));
    const body = fn.slice(0, fn.indexOf('\n  }\n'));
    expect(body.indexOf('resolveInWorkspace')).toBeLessThan(body.indexOf('this.deps.openFile'));
  });
});

describe('requests from the other screens', () => {
  it('accepts the three switches, and only as booleans', () => {
    expect(readRequest({ type: 'setToggle', key: 'agenticMode', value: true })).toEqual({
      ok: true,
      request: { type: 'setToggle', key: 'agenticMode', value: true },
    });
    expect(readRequest({ type: 'setToggle', key: 'autoApproveAll', value: false }).ok).toBe(true);
    expect(readRequest({ type: 'setToggle', key: 'notifications', value: true }).ok).toBe(true);
    expect(readRequest({ type: 'setToggle', key: 'agenticMode', value: 'true' }).ok).toBe(false);
  });

  it('refuses any other setting through a switch', () => {
    for (const key of ['endpoint', 'mcpServers', 'skipApprovalPrompts', 'editorCommand', '__proto__']) {
      expect(readRequest({ type: 'setToggle', key, value: true }).ok).toBe(false);
    }
  });

  it('removes a rule by its text, which must be one line', () => {
    expect(readRequest({ type: 'removeRule', rule: { command: 'npm test', anyArgs: true } })).toEqual({
      ok: true,
      request: { type: 'removeRule', rule: { command: 'npm test', anyArgs: true } },
    });
    expect(readRequest({ type: 'removeRule', rule: { command: 'npm\ntest', anyArgs: true } }).ok).toBe(false);
    expect(readRequest({ type: 'removeRule', rule: { command: 'npm test' } }).ok).toBe(false);
    expect(readRequest({ type: 'removeRule', rule: null }).ok).toBe(false);
    expect(readRequest({ type: 'removeRule', index: 0 }).ok).toBe(false);
  });

  it('saves an editor command only when it can be used, and says why on the Editor screen', () => {
    expect(readRequest({ type: 'saveEditor', command: ' code -g {path}:{line} ' })).toEqual({
      ok: true,
      request: { type: 'saveEditor', command: 'code -g {path}:{line}' },
    });
    expect(readRequest({ type: 'saveEditor', command: '' }).ok).toBe(true);
    expect(readRequest({ type: 'saveEditor', command: 'code -g' })).toMatchObject({ ok: false, section: 'editor' });
    expect(readRequest({ type: 'saveEditor', command: 'code {path}\n' })).toMatchObject({ ok: false, section: 'editor' });
    expect(readRequest({ type: 'saveEditor', command: 42 }).ok).toBe(false);
  });

  it('turns notifications off, and back on to what was chosen before', () => {
    expect(notificationsWrite(false, 'whenAway')).toBe('off');
    expect(notificationsWrite(false, 'always')).toBe('off');
    expect(notificationsWrite(true, 'off')).toBeUndefined();
    expect(notificationsWrite(true, 'always')).toBe('always');
  });

  it('labels rules as the design does', () => {
    expect(ruleScope({ command: 'npm run lint', anyArgs: true })).toBe('exact prefix');
    expect(ruleScope({ command: 'git status', anyArgs: false })).toBe('exact');
  });
});

describe('the settings window', () => {
  const html = readFileSync(join(DESKTOP, 'renderer', 'settings.html'), 'utf8');
  const js = readFileSync(join(DESKTOP, 'renderer', 'settings.js'), 'utf8');

  it('has a screen and a nav entry for every section', () => {
    for (const id of SECTIONS) {
      expect(html).toContain(`<section data-section="${id}"`);
      expect(html).toContain(`class="nav-item${id === 'providers' ? ' on' : ''}" data-section="${id}"`);
    }
  });

  it('offers the same editor presets as the code', () => {
    for (const preset of EDITOR_PRESETS) expect(js).toContain(`'${preset}'`);
  });

  it('draws rules as text, never as HTML', () => {
    expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/);
  });

  it('removes a rule by naming it, and main matches it against the project\u2019s own list', () => {
    const window = source('settingsWindow.ts');
    expect(window).toMatch(/case 'removeRule':[\s\S]*project\.remove\(request\.rule\)/);
  });

  it('writes the other screens only over a settings file it can read back', () => {
    const window = source('settingsWindow.ts');
    const fn = window.slice(window.indexOf('async function writeOther('));
    const body = fn.slice(0, fn.indexOf('\n  }\n'));
    expect(body.indexOf('fileProblem()')).toBeLessThan(body.indexOf('deps.config.update'));
  });
});

describe('the approval switches', () => {
  it('are handled by the desktop agent, writing the user settings', () => {
    const agent = source('agent.ts');
    expect(agent).toMatch(/case 'setAgenticMode':\s*case 'setAutoApproveAll':[\s\S]*?this\.deps\.config\.update\(/);
    expect(agent).toMatch(/case 'managePermissions':\s*this\.deps\.openApprovals/);
  });

  it('approve prompts already waiting, in every chat, once everything is approved', () => {
    const agent = source('agent.ts');
    const fn = agent.slice(agent.indexOf('settingsChanged(): void'));
    const body = fn.slice(0, fn.indexOf('\n  }\n'));
    expect(body).toMatch(/autoApproveAll\)[\s\S]*sessions\.runs\.values\(\)[\s\S]*answerAll\(chat, 'approve'\)/);
  });
});

describe('notifications', () => {
  const base = { kind: 'approval' as const, mode: 'whenAway', windowFocused: false, onScreen: true, runMs: 0 };

  it('are shown when the window is not in front', () => {
    expect(shouldNotify(base)).toBe(true);
  });

  it('stay quiet while the user is looking at the window, whichever chat it shows', () => {
    expect(shouldNotify({ ...base, windowFocused: true })).toBe(false);
    expect(shouldNotify({ ...base, windowFocused: true, onScreen: false })).toBe(false);
  });

  it('are always shown in always mode, and never when off', () => {
    expect(shouldNotify({ ...base, mode: 'always', windowFocused: true })).toBe(true);
    expect(shouldNotify({ ...base, mode: 'off' })).toBe(false);
  });

  it('skip a run that finished quickly', () => {
    expect(shouldNotify({ ...base, kind: 'done', runMs: MIN_DONE_MS - 1 })).toBe(false);
    expect(shouldNotify({ ...base, kind: 'done', runMs: MIN_DONE_MS })).toBe(true);
  });

  it('treat an unknown setting as the default', () => {
    expect(shouldNotify({ ...base, mode: 'loud' })).toBe(true);
    expect(shouldNotify({ ...base, mode: undefined, windowFocused: true })).toBe(false);
  });

  it('escape markup in the body on Linux, where the notification server would draw it', () => {
    expect(noticeText('Fix <a href="x">it</a> & go', 'body', 'linux')).toBe('Fix &lt;a href="x"&gt;it&lt;/a&gt; &amp; go');
    expect(noticeText('Fix <b>it</b>', 'body', 'darwin')).toBe('Fix <b>it</b>');
  });

  it('are one line, and short', () => {
    expect(noticeText('a\nb\tc', 'body', 'win32')).toBe('a b c');
    const long = noticeText('x'.repeat(500), 'body', 'win32');
    expect(long.length).toBe(200);
    expect(long.endsWith('…')).toBe(true);
    expect(noticeText('y'.repeat(500), 'title', 'linux').length).toBe(80);
  });

  it('are wired for approvals, finished runs, pauses and errors', () => {
    const agent = source('agent.ts');
    for (const kind of ['approval', 'done', 'paused', 'error']) expect(agent).toContain(`'${kind}', 'M.I.T.R.A.M`);
  });

  it('are kept referenced until closed, and bring the window to the chat when clicked', () => {
    const main = source('main.ts');
    const fn = main.slice(main.indexOf('function showNotice('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toMatch(/shownNotices\.add\(shown\)/);
    expect(body).toMatch(/noticeText\(notice\.body, 'body', process\.platform\)/);
    expect(body).toMatch(/'click'[\s\S]*window\.focus\(\)[\s\S]*switchSession/);
    expect(body).toMatch(/getUser<string>\('notifications'/);
  });
});
