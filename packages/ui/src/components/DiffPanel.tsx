import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { countChanges, diffLines, toHunks, toSplitRows, type DiffLine } from '@mitram/core/diff/lineDiff';
import type { DiffPanelView } from '@mitram/core/protocol';
import { useCapabilities } from '../CapabilitiesContext';
import { usePost } from '../TransportContext';
import { Icon } from './Icon';

interface Props {
  diff: DiffPanelView;
  /** Whether `diff.approvalId` is still waiting. Allow and Reject are offered only while it is. */
  pending: boolean;
  onClose: () => void;
}

type Mode = 'split' | 'unified';

/** Remembered for the session, so a reader who prefers unified is not switched back every time. */
let lastMode: Mode = 'split';

const sizeLabel = (bytes: number) => (bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.round(bytes / 1000)} KB`);

/**
 * "View diff" for a host with no diff editor: a sheet over the window, read-only.
 *
 * Designed in `designs/desktop/proposed/diff.html`. It covers the card that asked for the
 * approval, so when the diff previews a pending change, Allow and Reject are repeated in its
 * footer — the decision is made where the change is read. Both sides are snapshots taken when it
 * opened, which is the one thing VS Code's diff editor does that this cannot.
 */
export function DiffPanel({ diff, pending, onClose }: Props) {
  const post = usePost();
  const { openFile } = useCapabilities();
  const [mode, setMode] = useState<Mode>(lastMode);
  const rootRef = useRef<HTMLElement>(null);

  const lines = useMemo(() => (diff.tooLarge ? [] : diffLines(diff.before, diff.after)), [diff]);
  const hunks = useMemo(() => toHunks(lines), [lines]);
  const { added, removed } = useMemo(() => countChanges(lines), [lines]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Taken here, so the app's own Escape does not also stop the run behind the panel.
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    // Capture phase, so this runs before the app's window-level Escape handler.
    window.addEventListener('keydown', onKey, true);
    rootRef.current?.focus();
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const choose = (m: Mode) => {
    lastMode = m;
    setMode(m);
  };
  const decide = (decision: 'approve' | 'reject') => {
    if (diff.approvalId) post({ type: 'approval', id: diff.approvalId, decision });
    onClose();
  };
  // A file the change would create has nothing to open yet.
  const canOpen = openFile && !(diff.approvalId && diff.before === '');
  const firstLine = hunks[0]?.lines.find((l) => l.newNo)?.newNo ?? 1;

  return (
    <div className="diff-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="diff-panel" ref={rootRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`Diff: ${diff.path}`}>
        <header className="diff-head">
          <div className="diff-title">
            <div className="diff-path">{diff.path}</div>
            <div className="diff-what">{pending ? 'Proposed change — not applied yet' : capitalise(diff.what)}</div>
          </div>
          {!diff.tooLarge && (
            <span className="diff-stat">
              <span className="diff-add">+{added}</span> <span className="diff-del">−{removed}</span>
            </span>
          )}
          <span className="diff-spacer" />
          {!diff.tooLarge && (
            <span className="diff-seg" role="group" aria-label="Layout">
              <button className={mode === 'split' ? 'on' : ''} aria-pressed={mode === 'split'} onClick={() => choose('split')}>
                Side by side
              </button>
              <button className={mode === 'unified' ? 'on' : ''} aria-pressed={mode === 'unified'} onClick={() => choose('unified')}>
                Unified
              </button>
            </span>
          )}
          {canOpen && (
            <button className="diff-btn" onClick={() => post({ type: 'openFile', path: diff.path, line: firstLine })} title="Open the file in its default app">
              <Icon name="file" size={13} /> Open file
            </button>
          )}
          <button className="icon-btn" onClick={onClose} title="Close (Escape)" aria-label="Close">
            <Icon name="x" size={15} />
          </button>
        </header>

        <div className="diff-body">
          {diff.tooLarge ? (
            <div className="diff-empty">
              <b>This change is too large to preview</b>
              <span>
                {diff.path} is {sizeLabel(diff.tooLarge)}.{pending ? ' You can still allow or reject it.' : ''}
              </span>
            </div>
          ) : hunks.length === 0 ? (
            <div className="diff-empty">
              <b>No differences</b>
              <span>The two versions are the same.</span>
            </div>
          ) : (
            <table className={`diff-table ${mode}`}>
              {/*
                Widths are set here, not on the cells. A fixed-layout table takes its column widths
                from the first row, and that row is a hunk header spanning every column — so
                without this, six columns share the width equally and the line numbers take a
                sixth of the panel each.
              */}
              <colgroup>
                {mode === 'split' ? (
                  <>
                    <col className="diff-col-no" />
                    <col className="diff-col-sign" />
                    <col />
                    <col className="diff-col-no" />
                    <col className="diff-col-sign" />
                    <col />
                  </>
                ) : (
                  <>
                    <col className="diff-col-no" />
                    <col className="diff-col-no" />
                    <col className="diff-col-sign" />
                    <col />
                  </>
                )}
              </colgroup>
              <tbody>
                {hunks.map((hunk, h) => (
                  <Fragment key={h}>
                    <tr className="diff-hunk">
                      <td colSpan={mode === 'split' ? 6 : 4}>{hunk.header}</td>
                    </tr>
                    {mode === 'unified'
                      ? hunk.lines.map((line, i) => <UnifiedRow key={i} line={line} />)
                      : toSplitRows(hunk.lines).map((row, i) => (
                          <tr key={i}>
                            <Half line={row.left} side="old" />
                            <Half line={row.right} side="new" />
                          </tr>
                        ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <footer className="diff-foot">
          <span>{pending ? 'Read-only. To change it, reject this and tell the agent what to do differently.' : 'Read-only.'}</span>
          <span className="diff-spacer" />
          {pending && (
            <>
              <button className="diff-btn" onClick={() => decide('reject')}>
                <Icon name="x" size={13} /> Reject
              </button>
              <button className="diff-btn primary" onClick={() => decide('approve')}>
                <Icon name="check" size={13} /> Allow
              </button>
            </>
          )}
        </footer>
      </aside>
    </div>
  );
}

const SIGN: Record<DiffLine['kind'], string> = { same: ' ', removed: '−', added: '+' };

function UnifiedRow({ line }: { line: DiffLine }) {
  return (
    <tr className={line.kind}>
      <td className="diff-no">{line.oldNo ?? ''}</td>
      <td className="diff-no">{line.newNo ?? ''}</td>
      <td className="diff-sign">{SIGN[line.kind]}</td>
      <td className="diff-code">{line.text}</td>
    </tr>
  );
}

/** One side of a side-by-side row. An empty side is a gap, shaded so it reads as "nothing here". */
function Half({ line, side }: { line?: DiffLine; side: 'old' | 'new' }) {
  if (!line) {
    return (
      <>
        <td className="diff-no gap" />
        <td className="diff-sign gap" />
        <td className="diff-code gap" />
      </>
    );
  }
  return (
    <>
      <td className={`diff-no ${line.kind}`}>{side === 'old' ? line.oldNo : line.newNo}</td>
      <td className={`diff-sign ${line.kind}`}>{SIGN[line.kind]}</td>
      <td className={`diff-code ${line.kind}`}>{line.text}</td>
    </>
  );
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
