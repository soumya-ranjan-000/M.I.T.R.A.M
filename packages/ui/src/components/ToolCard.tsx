import { memo, useState } from 'react';
import type { ToolCall } from '@mitram/core/protocol';
import { commandExit } from '@mitram/core/protocol/steps';
import { useCapabilities } from '../CapabilitiesContext';
import { usePost } from '../TransportContext';
import { Icon, IconName } from './Icon';
import { LiveLog, lastLines } from './LiveLog';

const TOOL_ICONS: Record<string, IconName> = {
  read_file: 'file',
  list_dir: 'folder',
  search_files: 'search',
  find_files: 'search',
  get_diagnostics: 'alert',
  edit_file: 'edit',
  create_file: 'filePlus',
  run_command: 'terminal',
};

const STATUS_LABEL: Record<ToolCall['status'], string> = {
  pending: 'Waiting for your approval',
  running: 'Running',
  ok: 'Done',
  error: 'Failed',
  rejected: 'Rejected',
};

/** Lines of a failed command's output left showing once it has finished. */
const FAILED_LINES = 12;

/** Opens the terminals panel on a background process. The app listens for this. */
export const OPEN_PROCESS_EVENT = 'mitram:open-process';

export function StatusIndicator({ status }: { status: ToolCall['status'] }) {
  const label = STATUS_LABEL[status];
  switch (status) {
    case 'running':
      return <span className="spinner" role="img" aria-label={label} title={label} />;
    case 'ok':
      return <span className="status ok" role="img" aria-label={label} title={label}><Icon name="check" size={13} /></span>;
    case 'error':
      return <span className="status error" role="img" aria-label={label} title={label}><Icon name="alert" size={13} /></span>;
    case 'rejected':
      return <span className="status rejected" role="img" aria-label={label} title={label}><Icon name="x" size={13} /></span>;
    default:
      return <span className="status pending" role="img" aria-label={label} title={label}>?</span>;
  }
}

export const ToolCard = memo(function ToolCard({ tool }: { tool: ToolCall }) {
  const post = usePost();
  // A host without a diff viewer gets no "View diff" button, rather than one that does nothing.
  const { showDiff } = useCapabilities();
  const decide = (decision: 'approve' | 'reject' | 'always') =>
    post({ type: 'approval', id: tool.id, decision });
  const pending = tool.status === 'pending';
  // Tools from an MCP server reach outside the workspace, so they are marked as such.
  const isMcp = tool.name.startsWith('mcp__');
  const hasBody = !!tool.detail || !!tool.output;
  const [open, setOpen] = useState(false);
  const expandable = !pending && hasBody;
  // A finished edit opens as a diff when its card is clicked — on a host that can show one.
  // Without the capability the card behaves like any other, rather than offering a dead link.
  const changed = !!showDiff && tool.status === 'ok' && (tool.name === 'edit_file' || tool.name === 'create_file');
  const viewChange = () => post({ type: 'viewChange', id: tool.id });
  const exit = commandExit(tool);
  // A command left running in the background: its card links to its log.
  const processId = tool.name === 'run_command' ? /^Started background process (p\d+)/.exec(tool.output ?? '')?.[1] : undefined;

  const head = (
    <>
      <Icon name={isMcp ? 'plug' : (TOOL_ICONS[tool.name] ?? 'terminal')} size={14} />
      <span className="toolcard-summary" title={tool.summary}>
        {tool.summary}
      </span>
      {tool.badge && <span className="toolcard-badge">{tool.badge}</span>}
      {exit !== null && (
        <span className={`toolcard-exit${exit === 0 ? '' : ' failed'}`} title={`Exited with code ${exit}`}>
          exit {exit}
        </span>
      )}
      <StatusIndicator status={tool.status} />
      {expandable && !changed && (
        <span className={`chevron${open ? ' open' : ''}`}>
          <Icon name="chevron" size={12} />
        </span>
      )}
    </>
  );

  return (
    <div className={`toolcard ${tool.status}`} role="group" aria-label={`${tool.summary}: ${STATUS_LABEL[tool.status]}`}>
      {changed ? (
        <div className="toolcard-head split">
          <button className="toolcard-main" onClick={viewChange} title="Open the diff of this change" aria-label={`${tool.summary}: view diff`}>
            {head}
            <span className="toolcard-diff-hint">
              <Icon name="diff" size={13} /> View diff
            </span>
          </button>
          {expandable && (
            <button
              className="icon-btn small"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              aria-label={open ? 'Hide details' : 'Show details'}
              title={open ? 'Hide details' : 'Show details'}
            >
              <span className={`chevron${open ? ' open' : ''}`}>
                <Icon name="chevron" size={12} />
              </span>
            </button>
          )}
        </div>
      ) : expandable ? (
        <button className="toolcard-head clickable" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          {head}
        </button>
      ) : (
        <div className="toolcard-head">{head}</div>
      )}

      {pending && tool.detail && <pre className="toolcard-body">{tool.detail}</pre>}
      {pending && tool.warning && (
        <p className="toolcard-warning">
          <Icon name="alert" size={13} />
          <span>{tool.warning}</span>
        </p>
      )}
      {pending && tool.allowRule?.usesShell && (
        <p className="toolcard-warning">
          <Icon name="alert" size={13} />
          <span>
            This command uses pipes, chaining, redirects or wildcards, so it can do several things at once. Always allow
            covers only this exact command, so read all of it first.
          </span>
        </p>
      )}
      {pending && (
        <div className="actions">
          {showDiff && (tool.name === 'edit_file' || tool.name === 'create_file') && (
            <button onClick={() => post({ type: 'viewDiff', id: tool.id })} title="Open the proposed change in the diff editor">
              <Icon name="diff" /> View diff
            </button>
          )}
          <button className="primary" onClick={() => decide('approve')}>
            <Icon name="check" /> Allow
          </button>
          {tool.name !== 'run_command' && (
            <button onClick={() => decide('always')} title="Allow this kind of action for the rest of this chat">
              Always allow in this chat
            </button>
          )}
          {tool.allowRule &&
            (tool.allowRule.usesShell ? (
              <button
                onClick={() => decide('always')}
                title="Run exactly this command without asking in this workspace. Any change to it, even one character, asks again. Review saved commands with /permissions."
              >
                Always allow this exact command
              </button>
            ) : (
              <button
                className="always-rule"
                onClick={() => decide('always')}
                title={`Run commands matching "${tool.allowRule.label}" without asking in this workspace (* means any further arguments). Review them with /permissions.`}
              >
                Always allow <code>{tool.allowRule.label}</code>
              </button>
            ))}
          <button onClick={() => decide('reject')}>
            <Icon name="x" /> Reject
          </button>
        </div>
      )}

      {expandable && open && tool.detail && <pre className="toolcard-body">{tool.detail}</pre>}
      {tool.status === 'running' && tool.output && <LiveLog text={tool.output} />}
      {expandable && open && tool.status !== 'running' && tool.output && <pre className="toolcard-body">{tool.output}</pre>}
      {!open && exit !== null && exit !== 0 && tool.output && <pre className="toolcard-body">{lastLines(tool.output, FAILED_LINES)}</pre>}
      {processId && (
        <div className="actions">
          <button onClick={() => window.dispatchEvent(new CustomEvent(OPEN_PROCESS_EVENT, { detail: processId }))} title="Show its live output, with buttons to stop or restart it">
            <Icon name="terminal" size={13} /> Show {processId} in the terminals panel
          </button>
        </div>
      )}
    </div>
  );
});
