import { isAbsolute, resolve } from 'node:path';
import { projectKey } from './ports/storage';

/**
 * The recently-opened list, and the labels the menu shows for it.
 *
 * Pure functions over an array of paths. Nothing here imports `electron`, opens a dialog or
 * touches the disk — `main.ts` does all three — which is what lets the test runner load this
 * module. The same shape as `safety.ts`, `menu.ts` and `storage.ts`, for the same reason: the
 * decisions worth checking are kept where a test can reach them.
 */

/** Where the list lives in global storage. Shared by every project on this machine. */
export const RECENTS_KEY = 'recentProjects';

/** How many to keep. Long enough to be useful, short enough to stay a menu rather than a list. */
export const MAX_RECENTS = 10;

/**
 * Validates whatever came back from storage.
 *
 * `KeyValuePort.get` returns `unknown`, and the file behind it is JSON a user can edit by hand.
 * A string where an array was expected, or a number inside the array, must not reach the menu
 * builder: `Menu.buildFromTemplate` throws on a bad label, and an exception during
 * `installMenu()` would leave the app with no menu at all — which on Linux and Windows also
 * means no clipboard accelerators. Anything unexpected is dropped rather than repaired.
 */
export function readRecents(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}

/**
 * Puts a project at the top of the list, keeping it unique and bounded.
 *
 * Identity is `projectKey`, not the string, so the same folder reached by two routes collapses
 * to one entry: a symlinked checkout, a trailing slash, or two spellings of one Windows path.
 * The path that is kept is the one just opened, because that is the spelling the user chose.
 */
export function addRecent(
  list: readonly string[],
  projectRoot: string,
  { max = MAX_RECENTS, platform = process.platform }: { max?: number; platform?: NodeJS.Platform } = {},
): string[] {
  const key = projectKey(projectRoot, platform);
  const rest = list.filter((entry) => projectKey(entry, platform) !== key);
  return [projectRoot, ...rest].slice(0, max);
}

/**
 * Drops entries whose folder is gone.
 *
 * `exists` is a parameter rather than a call to `fs` so this stays loadable and testable. The
 * list outlives the folders in it — projects get deleted, renamed, or sat on an unmounted drive
 * — and an entry that opens an empty window helps nobody.
 */
export function pruneMissing(list: readonly string[], exists: (path: string) => boolean): string[] {
  return list.filter((entry) => exists(entry));
}

/**
 * Labels for the Open Recent submenu.
 *
 * A basename alone is what anyone would reach for, and it is wrong in the one case that matters:
 * `~/work/api` and `~/side/api` would both read `api`, leaving two identical menu items that do
 * different things. Where a basename is shared, the parent folder is added to tell them apart —
 * and only there, since `work/api` is noise when there is only one `api`.
 */
/**
 * What one window calls itself.
 *
 * Disambiguated against the projects already open, for the same reason the menu labels are, and
 * found the same way: a probe of a real launch opened `~/work/api` and `~/side/api` side by side
 * and both windows came up `api — M.I.T.R.A.M`. One window per project is the whole feature, so
 * a taskbar that cannot tell two of them apart undoes it.
 *
 * `others` is the other *open* projects rather than the recents list: what matters is what is on
 * screen now, and a window should not grow a longer name because of something closed last week.
 */
export function windowTitle(projectRoot: string | undefined, others: readonly string[], appName: string): string {
  if (projectRoot === undefined) return appName;
  // The label for this project, computed with the others so a shared basename gains its parent.
  const [label] = recentLabels([projectRoot, ...others]);
  return `${label} — ${appName}`;
}

export function recentLabels(list: readonly string[]): string[] {
  const segments = list.map((entry) => entry.split(/[\\/]/).filter(Boolean));
  const counts = new Map<string, number>();
  for (const parts of segments) {
    const base = parts.at(-1) ?? '';
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }

  return segments.map((parts, index) => {
    const base = parts.at(-1) ?? '';
    // A path with no parent to show — "/" or a bare drive — has nothing to disambiguate with,
    // so it falls back to the original string rather than an empty label.
    if ((counts.get(base) ?? 0) < 2) return base || list[index];
    const parent = parts.at(-2);
    return parent ? `${parent}/${base}` : list[index];
  });
}

/**
 * The folder named on the command line, if any: `mitram ~/work/api`.
 *
 * Used for the first launch and for a second launch, which the single-instance lock turns into a
 * message to this one — so `mitram .` from a terminal opens that folder in the app that is already
 * running, instead of starting a second copy that would fight the first over storage.
 *
 * What comes before the user's own arguments differs: a packaged app is `[exe, ...args]`, a
 * development run is `[electron, appPath, ...args]`. Anything starting with `-` is a switch —
 * Chromium adds its own to a second instance's argv — and is not a folder. The last remaining
 * argument wins, as it would in a shell. Relative paths resolve against the directory the
 * command was run from, which for a second instance is *its* directory, not this process's.
 *
 * Existence is not checked here: `openProject` already says plainly when a folder is not there.
 */
export function folderFromArgv(argv: readonly string[], cwd: string, isPackaged: boolean): string | undefined {
  const args = argv.slice(isPackaged ? 1 : 2).filter((arg) => arg !== '' && !arg.startsWith('-'));
  const last = args[args.length - 1];
  if (last === undefined) return undefined;
  return isAbsolute(last) ? last : resolve(cwd, last);
}
