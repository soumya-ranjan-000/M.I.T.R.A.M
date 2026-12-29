import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildSubagentPrompt, buildSystemPrompt } from '@mitram/core/agent/SystemPrompt';
import { isWebviewToHost } from '@mitram/core/protocol';
import { buildWorkspaceMenuTemplate } from '../packages/desktop/src/menu';

/**
 * The desktop window's own shell: a title bar drawn by the page in place of the OS frame, with the
 * folder pill and its menu, and no second header under it. Plus the one thing the model says about
 * itself that depends on the host.
 *
 * The menu builder and the prompt are run. The components and `main.ts` are checked over their
 * source, comments stripped, as in the other desktop suites.
 */
const ROOT = join(__dirname, '..', 'packages');

function source(...parts: string[]): string {
  return readFileSync(join(ROOT, ...parts), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

describe('the folder menu under the pill', () => {
  const onOpen = vi.fn();
  const onOpenFolder = vi.fn();
  const menu = buildWorkspaceMenuTemplate({
    open: [
      { label: 'api', path: '/work/api', current: false },
      { label: 'web', path: '/work/web', current: true },
    ],
    recents: [
      { label: 'web', path: '/work/web' },
      { label: 'dotfiles', path: '/home/me/dotfiles' },
      { label: 'api', path: '/work/api' },
    ],
    onOpen,
    onOpenFolder,
  });
  const labels = menu.map((item) => item.label ?? `(${item.type})`);

  it('lists this window first, named rather than ticked, and does not offer to open it again', () => {
    expect(labels.slice(0, 3)).toEqual(['Open folders', 'web — this window', 'api']);
    expect(menu[1].enabled).toBe(false);
    expect(menu.some((item) => item.type === 'checkbox' || item.checked)).toBe(false);
  });

  it('lists only the recents that are not already open', () => {
    expect(labels).toEqual(['Open folders', 'web — this window', 'api', '(separator)', 'Recent', 'dotfiles', '(separator)', 'Open Folder…']);
  });

  it('opens the folder chosen, never re-pointing this window', () => {
    menu.find((item) => item.label === 'dotfiles')!.click!({} as never, undefined, {} as never);
    expect(onOpen).toHaveBeenCalledWith('/home/me/dotfiles');
    menu.at(-1)!.click!({} as never, undefined, {} as never);
    expect(onOpenFolder).toHaveBeenCalled();
  });

  it('is just Open Folder… when nothing is open or recent, and does not claim Ctrl+O twice', () => {
    const bare = buildWorkspaceMenuTemplate({ open: [], recents: [], onOpen, onOpenFolder });
    expect(bare.map((item) => item.label)).toEqual(['Open Folder…']);
    expect(bare[0].registerAccelerator).toBe(false);
  });
});

describe('the messages the title bar sends', () => {
  it('accepts a position for each menu, and nothing else', () => {
    expect(isWebviewToHost({ type: 'showAppMenu', x: 12, y: 30 })).toBe(true);
    expect(isWebviewToHost({ type: 'showWorkspaceMenu', x: 600, y: 30 })).toBe(true);
    expect(isWebviewToHost({ type: 'showAppMenu', x: '12', y: 30 })).toBe(false);
    expect(isWebviewToHost({ type: 'showWorkspaceMenu', x: Number.NaN, y: 30 })).toBe(false);
    expect(isWebviewToHost({ type: 'showWorkspaceMenu', x: -5, y: 30 })).toBe(false);
    expect(isWebviewToHost({ type: 'showAppMenu' })).toBe(false);
  });
});

describe('where the model says it is running', () => {
  const env = { root: '/work/api', platform: 'linux', date: '2026-12-20' };

  it('does not tell a desktop user it is inside VS Code, in the agent or a sub-agent', () => {
    const desktop = buildSystemPrompt({ ...env, host: 'desktop' });
    expect(desktop).not.toMatch(/Visual Studio Code|VS Code|editor context/);
    expect(desktop).toContain('desktop app');
    expect(buildSubagentPrompt({ ...env, host: 'desktop', readOnly: false })).not.toMatch(/Visual Studio Code/);
  });

  it('leaves the extension\u2019s prompt as it was', () => {
    expect(buildSystemPrompt(env)).toContain('running inside Visual Studio Code');
    expect(buildSystemPrompt({ ...env, host: 'vscode' })).toBe(buildSystemPrompt(env));
  });

  it('is told by the desktop agent', () => {
    expect(source('desktop', 'src', 'agent.ts')).toMatch(/buildSystemPrompt\(\{[\s\S]{0,600}host: 'desktop'/);
  });
});

describe('the window draws its own title bar', () => {
  const main = source('desktop', 'src', 'main.ts');
  const titleBar = source('ui', 'src', 'components', 'TitleBar.tsx');
  const header = source('ui', 'src', 'components', 'Header.tsx');
  const rail = source('ui', 'src', 'components', 'SessionRail.tsx');
  const agent = source('desktop', 'src', 'agent.ts');

  it('has no OS frame, and keeps the platform\u2019s own window controls', () => {
    expect(main).toMatch(/titleBarStyle: 'hidden'/);
    expect(main).toMatch(/titleBarOverlay: titleBarOverlay\(\)/);
    expect(main).toContain('...titleBarOptions()');
    // Recoloured when the OS theme changes, since the page follows it and the overlay does not.
    expect(main).toMatch(/nativeTheme\.on\('updated'[\s\S]{0,200}setTitleBarOverlay/);
  });

  it('keeps the application menu, for its shortcuts, and opens it from the app name', () => {
    expect(main).toContain('Menu.setApplicationMenu(Menu.buildFromTemplate(template))');
    expect(main).toMatch(/case 'showAppMenu':[\s\S]{0,200}Menu\.getApplicationMenu\(\)\?\.popup\(/);
    expect(main).toMatch(/case 'showWorkspaceMenu':[\s\S]{0,200}showWorkspaceMenu\(/);
  });

  it('is drawn only in a window, and is a drag region whose buttons are not', () => {
    expect(titleBar).toMatch(/if \(!isDesktopHost\(\)\) return null;/);
    const styles = readFileSync(join(ROOT, 'ui', 'src', 'styles.css'), 'utf8');
    expect(styles).toMatch(/\.titlebar \{[^}]*-webkit-app-region: drag/);
    expect(styles).toMatch(/\.titlebar button \{[^}]*-webkit-app-region: no-drag/);
  });

  it('replaces the header in a window, and leaves the sidebar\u2019s header alone', () => {
    expect(header).toMatch(/if \(isDesktopHost\(\)\) return null;/);
    expect(header).toContain('className="header"');
  });

  it('moves the folder pill out of the rail, and puts delete on each chat instead', () => {
    expect(rail).not.toContain('workspace-pill');
    expect(rail).toMatch(/type: 'deleteSession', id: s\.id/);
    // One click on a row's trash would otherwise delete a chat and stop what it is running.
    expect(agent).toMatch(/case 'deleteSession':[\s\S]{0,600}prompts\.confirm\(/);
  });
});
