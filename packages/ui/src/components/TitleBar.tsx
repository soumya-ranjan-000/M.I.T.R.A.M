import { usePost } from '../TransportContext';
import { isDesktopHost } from '../host';
import { Icon } from './Icon';

interface Props {
  workspace: { name: string | null; branch: string | null };
}

/**
 * The title bar the desktop window draws itself, in place of the OS frame and its menu bar.
 *
 * App name on the left, a pill naming the folder and branch in the centre, and the window controls
 * on the right, which Electron draws (`titleBarOverlay`) so they behave as the platform's own. A
 * window has to say which project it is on, because several can be open at once; in the extension
 * the editor answers that.
 *
 * Both menus are native and built by the main process, so this sends where to open them and
 * nothing else: the app's menu from its name, since the menu bar is gone with the frame, and the
 * folder menu from the pill. Everything else in the bar is a drag region.
 *
 * Renders nothing in the sidebar, like `SessionRail`.
 */
export function TitleBar({ workspace }: Props) {
  const post = usePost();
  if (!isDesktopHost()) return null;

  /** Opens a menu under the element that was clicked, at its left edge. */
  const below = (event: React.MouseEvent<HTMLElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: Math.round(box.left), y: Math.round(box.bottom + 2) };
  };

  const label = workspace.name === null ? 'No folder open' : workspace.name;
  const title =
    workspace.name === null ? 'Open a folder' : workspace.branch ? `${workspace.name} on ${workspace.branch}` : workspace.name;

  return (
    // macOS keeps its traffic lights on the left of the bar (`hiddenInset`), so the app name moves over.
    <header className={`titlebar${/Mac/.test(navigator.platform) ? ' mac' : ''}`}>
      <button className="titlebar-app" onClick={(e) => post({ type: 'showAppMenu', ...below(e) })} title="Menu" aria-haspopup="menu">
        M.I.T.R.A.M
      </button>
      <button
        className="titlebar-pill"
        onClick={(e) => post({ type: 'showWorkspaceMenu', ...below(e) })}
        title={title}
        aria-haspopup="menu"
        aria-label={`${title}. Open folders and recent projects`}
      >
        <Icon name="folder" size={13} />
        <span className="titlebar-folder">{label}</span>
        {workspace.branch !== null && (
          <>
            <span className="titlebar-sep">/</span>
            <span className="titlebar-branch">
              <Icon name="diff" size={12} />
              {workspace.branch}
            </span>
          </>
        )}
        <Icon name="chevron" size={12} />
      </button>
    </header>
  );
}
