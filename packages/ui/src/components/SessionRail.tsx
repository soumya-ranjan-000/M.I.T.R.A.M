import type { SessionSummary, TaskView } from '@mitram/core/protocol';
import { usePost } from '../TransportContext';
import { isDesktopHost } from '../host';
import { Icon } from './Icon';
import { TaskStatus } from './Header';

interface Props {
  sessions: SessionSummary[];
  activeId: string | null;
  /** Other chats working, or finished, out of sight. */
  tasks: TaskView[];
  /** Opens the MCP servers panel. */
  onOpenMcp: () => void;
  /** How many MCP servers are connected, shown beside the button. */
  mcpConnected?: number;
}

const ACTIVE = new Set<TaskView['status']>(['working', 'waiting', 'queued']);

/**
 * The window's left rail: every chat, always in view.
 *
 * A sidebar has no room for this, which is why it renders nothing unless the host marked itself
 * as a window. The header's history menu stays either way — it is the only way to reach these in
 * an editor, and in a window it still holds the chats that are at work.
 *
 * What it does *not* show is deliberate. The design drew per-session diff stats, an Archive
 * count, Automations, Skills, Plugins and Instructions; a `SessionSummary` is `{ id, title,
 * updatedAt }`, and the rest name features that do not exist. Drawing a count nothing computes,
 * or a button that cannot lead anywhere, would make the window look further along than it is.
 */
export function SessionRail({ sessions, activeId, tasks, onOpenMcp, mcpConnected = 0 }: Props) {
  const post = usePost();

  // The sidebar's DOM is left byte-identical: no element, not a hidden one.
  if (!isDesktopHost()) return null;

  const taskOf = new Map(tasks.map((t) => [t.id, t]));
  // Chats at work come first, as in the history menu.
  const ordered = [...sessions].sort(
    (a, b) =>
      Number(taskOf.has(b.id) && ACTIVE.has(taskOf.get(b.id)!.status)) -
      Number(taskOf.has(a.id) && ACTIVE.has(taskOf.get(a.id)!.status)),
  );

  return (
    <nav className="session-rail" aria-label="Chats">
      <div className="session-rail-scroll">
        <button className="new-session" onClick={() => post({ type: 'newChat' })}>
          <Icon name="plus" size={14} />
          New chat
          {/* The menu owns this shortcut; the rail only says so. */}
          <span className="kbd">{isMac() ? '⌘N' : 'Ctrl N'}</span>
        </button>

        <h2 className="session-rail-heading">Chats</h2>

        {ordered.length === 0 && <p className="session-rail-empty">No saved chats yet</p>}

        <ul className="session-list">
          {ordered.map((s) => (
            <li key={s.id} className="session-row">
              <button
                className={`session${s.id === activeId ? ' active' : ''}`}
                aria-current={s.id === activeId ? 'true' : undefined}
                onClick={() => {
                  if (s.id !== activeId) post({ type: 'switchSession', id: s.id });
                }}
              >
                <span className="session-title">{s.title}</span>
                <span className="session-meta">
                  {taskOf.has(s.id) && <TaskStatus status={taskOf.get(s.id)!.status} />}
                  <span>{formatTime(s.updatedAt)}</span>
                </span>
              </button>
              {/* The header's delete button lived here in the sidebar; the window has no header. */}
              <button
                className="session-delete icon-btn"
                onClick={() => post({ type: 'deleteSession', id: s.id })}
                title="Delete this chat"
                aria-label={`Delete chat: ${s.title}`}
              >
                <Icon name="trash" size={13} />
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="session-rail-footer">
        <button className="rail-item" onClick={onOpenMcp}>
          <Icon name="plug" size={14} />
          MCP servers
          {mcpConnected > 0 && <span className="count">{mcpConnected}</span>}
        </button>
        <button className="rail-item" onClick={() => post({ type: 'openSettings' })}>
          <Icon name="settings" size={14} />
          Settings
        </button>
      </div>
    </nav>
  );
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** The menu's `CmdOrCtrl` is Command on a Mac, so the label says what the key really is. */
function isMac(): boolean {
  return /Mac/.test(navigator.platform);
}
