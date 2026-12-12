import type { Usage } from './UsageBar';
import { UsageBar } from './UsageBar';

interface Props {
  usage: Usage | null;
  /** How many background processes are still running. */
  running: number;
}

/**
 * The strip along the bottom of the window: what this run is costing, and what is still going.
 *
 * Usage lived inside the composer until now, in a slot shared with the keyboard hint — and it
 * won that slot permanently, because the hint was the fallback shown only while `usage` was
 * null. The first reply of every session took "Enter to send · Shift+Enter for a new line" away
 * and never gave it back. Moving usage out here means both can be true at once.
 *
 * Renders nothing at all when there is nothing to say, rather than an empty 24px strip: a fresh
 * session has no usage and no processes, and a permanently blank bar is worse than a bar that
 * appears when it has something to report.
 */
export function StatusBar({ usage, running }: Props) {
  if (!usage && running === 0) return null;

  return (
    <footer className="statusbar" aria-label="Status">
      {running > 0 && (
        <span className="status-item" role="status">
          <span className="status-dot running" aria-hidden="true" />
          {running} running
        </span>
      )}
      <span className="status-spacer" />
      {usage && <UsageBar usage={usage} />}
    </footer>
  );
}
