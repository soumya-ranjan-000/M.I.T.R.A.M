import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { describeActivity } from '@mitram/core/protocol/activity';
import { isPendingApproval } from '@mitram/core/protocol/chatState';
import { SUBAGENT_TOOL, type DisplayMessage, type FileAttachment, type ImageAttachment } from '@mitram/core/protocol';
import { firstOf, foldTurns, groupSteps, type Indexed, type TranscriptItem } from '@mitram/core/protocol/steps';
import type { SlashCommand } from '@mitram/core/protocol/slashCommands';
import { Avatar, MessageHeader } from './components/Avatar';
import { BoardPanel } from './components/BoardPanel';
import { ChangedFilesPanel } from './components/ChangedFilesPanel';
import { FileStrip, ImageStrip } from './components/Attachments';
import { AgentState, Composer } from './components/Composer';
import { Header } from './components/Header';
import { Icon } from './components/Icon';
import { Markdown } from './components/Markdown';
import { DiffPanel } from './components/DiffPanel';
import { McpPanel } from './components/McpPanel';
import { PinnedRequest } from './components/PinnedRequest';
import { ProcessPanel } from './components/ProcessPanel';
import { RetrievedCard } from './components/RetrievedCard';
import { SessionRail } from './components/SessionRail';
import { TitleBar } from './components/TitleBar';
import { StatusBar } from './components/StatusBar';
import { isDesktopHost } from './host';
import { StepGroup } from './components/StepGroup';
import { WorkGroup } from './components/WorkGroup';
import { TaskList } from './components/TaskList';
import { SubagentCard } from './components/SubagentCard';
import { ThinkingBlock } from './components/ThinkingBlock';
import { OPEN_PROCESS_EVENT, ToolCard } from './components/ToolCard';
import { Usage } from './components/UsageBar';
import { WorkingStatus } from './components/WorkingStatus';
import { usePost } from './TransportContext';
import { CapabilitiesProvider } from './CapabilitiesContext';
import { useChatSession } from './useChatSession';

const CONTINUE_TEXT = 'Continue where you left off.'; // same text the extension host uses
const EXECUTE_PLAN_TEXT = 'The plan is approved. Please carry it out now, following the tasks on your board.';
// Sent by the app on the user's behalf: they carry on a request rather than make one, so they are never pinned.
const FOLLOW_UPS = new Set([CONTINUE_TEXT, EXECUTE_PLAN_TEXT]);

const messageKey = ({ message, index }: Indexed) => (message.role === 'tool' ? message.id : String(index));

const speaker = (m: DisplayMessage): 'user' | 'assistant' => (m.role === 'user' ? 'user' : 'assistant');

export function App() {
  // Everything the host drives, and the rules for it, live in core/protocol/chatState.
  const chat = useChatSession({ onLoad: () => void (stickToBottom.current = true) });
  const {
    messages,
    sessions,
    activeId,
    busy,
    busySince,
    error,
    activeFile,
    hasSelection,
    hasWorkspace,
    workspace,
    changedFiles,
    chatChanges,
    usage,
    planReady,
    model,
    board,
    budget,
    mcp,
    statusNote,
    collapseSteps,
    agenticMode,
    autoApproveAll,
    tasks,
    processes,
    processLog,
    steering,
    capabilities,
    diff,
  } = chat.state;

  // View state, which the host never sends and a reducer has no business holding: what this
  // window has open and where it is scrolled.
  const [planMode, setPlanMode] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  /** The background process shown in the terminals panel, or null while it is closed. */
  const [shownProcess, setShownProcess] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  // The user's requests on screen, by their index in `visible`, for the pinned request bar.
  const requests = useRef(new Map<number, HTMLDivElement>());
  const pinFrame = useRef(0);
  // How far down the pinned bar reaches: a request starting above that line is on screen, so the
  // bar never covers it with an older one. Measured whenever the bar is shown.
  const pinZone = useRef(84);
  const [pinned, setPinned] = useState<number | null>(null);
  const post = usePost();

  // A background command's card opens the terminals panel on its process.
  useEffect(() => {
    const open = (e: Event) => setShownProcess((e as CustomEvent<string>).detail);
    window.addEventListener(OPEN_PROCESS_EVENT, open);
    return () => window.removeEventListener(OPEN_PROCESS_EVENT, open);
  }, []);

  // Escape stops a running turn (unless a menu in the composer already used it).
  useEffect(() => {
    if (!busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) post({ type: 'stop' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy]);

  // Follow new content, but not if the person has scrolled up to read.
  useEffect(() => {
    const el = scroller.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, error, busy]);

  // The visible area also changes when bars appear above the composer or the composer grows;
  // keep the end of the conversation in view in those cases too.
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (stickToBottom.current) el.scrollTop = el.scrollHeight;
      updatePinned();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  /**
   * Pins the request that what is at the top of the view belongs to, once that request has scrolled
   * fully out of sight, so a long run of tool calls never hides what was asked. Once per frame.
   */
  const updatePinned = useCallback(() => {
    cancelAnimationFrame(pinFrame.current);
    pinFrame.current = requestAnimationFrame(() => {
      const el = scroller.current;
      if (!el) return;
      const top = el.getBoundingClientRect().top;
      let current = -1;
      for (const [i, node] of requests.current) {
        if (i > current && node.getBoundingClientRect().top < top + pinZone.current) current = i;
      }
      const node = requests.current.get(current);
      setPinned(node && node.getBoundingClientRect().bottom <= top ? current : null);
    });
  }, []);

  useEffect(updatePinned, [messages, updatePinned]);

  function onScroll() {
    const el = scroller.current;
    if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    updatePinned();
  }

  function jumpToRequest(index: number) {
    const node = requests.current.get(index);
    if (!node) return;
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    node.scrollIntoView({ block: 'start', behavior: reduceMotion ? 'auto' : 'smooth' });
    node.classList.remove('flash');
    void node.offsetWidth; // restart the animation
    node.classList.add('flash');
    node.addEventListener('animationend', () => node.classList.remove('flash'), { once: true });
  }

  const send = useCallback(
    (text: string, includeActive: boolean, mentions: string[], plan: boolean, images: ImageAttachment[] = [], files: FileAttachment[] = []) => {
      // Sending is an answer to what is on screen, so follow it down again.
      stickToBottom.current = true;
      const message: DisplayMessage = {
        role: 'user',
        text,
        ...(images.length ? { images } : {}),
        // The transcript only shows what was attached, as the host saves it.
        ...(files.length ? { files: files.map((f) => ({ ...f, data: '' })) } : {}),
      };
      chat.send(message, plan, () => post({ type: 'sendMessage', text, includeActive, mentions, plan, images, files }));
    },
    [chat, post],
  );

  /** Picks a run back up: the message, if any, is shown as though the user had typed it. */
  const resume = useCallback(
    (message: DisplayMessage | undefined, send: () => void) => {
      stickToBottom.current = true;
      chat.resume(message, send);
    },
    [chat],
  );

  function executePlan() {
    setPlanMode(false);
    send(EXECUTE_PLAN_TEXT, false, [], false);
  }

  function runSlash(command: SlashCommand) {
    switch (command.name) {
      case 'new':
        post({ type: 'newChat' });
        break;
      case 'undo':
        post({ type: 'revert' });
        break;
      case 'plan':
        setPlanMode((v) => !v);
        break;
      case 'model':
        post({ type: 'pickModel' });
        break;
      case 'permissions':
        post({ type: 'managePermissions' });
        break;
      case 'mcp':
        openMcp();
        break;
    }
  }

  /** Opens the MCP panel, asking the host for fresh server state as it opens. */
  function openMcp() {
    post({ type: 'mcpRefresh' });
    setMcpOpen(true);
  }

  function continueRun() {
    // Shown as a message of the user's own, because that is what it is: they asked for more.
    resume({ role: 'user', text: CONTINUE_TEXT }, () => post({ type: 'continueRun' }));
  }

  function retry() {
    // No message: a retry replaces the attempt that failed rather than adding to the transcript.
    resume(undefined, () => post({ type: 'retry' }));
  }

  // The plan panel shows the board, so its tool calls are not shown as cards.
  const agentState: AgentState = !busy ? 'idle' : describeActivity(messages).waitingForUser ? 'waiting' : 'working';
  const visible = messages.filter((m) => !(m.role === 'tool' && m.name === 'update_board'));
  const pinnedMessage = pinned === null ? undefined : visible[pinned];
  // Folded: each turn reads as the agent's latest message, with what came before it on one line.
  const items = collapseSteps ? foldTurns(groupSteps(visible)) : groupSteps(visible, Infinity);
  const last = messages[messages.length - 1];

  function renderMessage({ message: m, index: i }: Indexed) {
    return (
      <Fragment key={messageKey({ message: m, index: i })}>
        {m.role === 'user' && (
          <div
            className="bubble"
            ref={(node) => {
              if (node && !FOLLOW_UPS.has(m.text)) requests.current.set(i, node);
              else requests.current.delete(i);
            }}
          >
            {m.images?.length ? <ImageStrip images={m.images} /> : null}
            {m.files?.length ? <FileStrip files={m.files} /> : null}
            {m.text}
          </div>
        )}
        {m.role === 'assistant' && (
          <div className="reply">
            <Markdown text={m.text} />
          </div>
        )}
        {m.role === 'thinking' && <ThinkingBlock text={m.text} live={busy && m === last} startedAt={m.startedAt} endedAt={m.endedAt} />}
        {m.role === 'tool' && (m.name === SUBAGENT_TOOL ? <SubagentCard tool={m} /> : <ToolCard tool={m} />)}
        {m.role === 'retrieved' && <RetrievedCard files={m.files} />}
      </Fragment>
    );
  }

  /** An item inside a folded line: earlier work, so never the one in progress. */
  function renderEarlier(item: TranscriptItem) {
    if (item.kind === 'message') return renderMessage(item);
    return <StepGroup key={`steps-${item.steps[0].index}`} steps={item.steps} active={false} renderStep={renderMessage} />;
  }

  /*
   * Built once, placed in one of two spots.
   *
   * In a sidebar it belongs in the right rail with the board and the changed files. A window has
   * somewhere better: a dock across the bottom, where output can be read at the width it was
   * written for. The panel itself is identical either way — only where it hangs changes.
   */
  const processPanel = (
    <ProcessPanel
      processes={processes}
      selected={shownProcess}
      onSelect={setShownProcess}
      log={processLog.id === shownProcess ? processLog.text : ''}
      onAsk={(p) =>
        send(
          `Read the output of background process ${p.id} (\`${p.command}\`) with read_process_output and tell me whether anything is wrong.`,
          false,
          [],
          planMode,
        )
      }
    />
  );
  const desktop = isDesktopHost();

  return (
    <CapabilitiesProvider value={capabilities}>
      <div className="app">
        {/* Both render nothing in a sidebar, which has an editor around it. See SessionRail. */}
        <TitleBar workspace={workspace} />
        <SessionRail
          sessions={sessions}
          activeId={activeId}
          tasks={tasks}
          onOpenMcp={openMcp}
          mcpConnected={mcp?.servers.filter((s) => s.status === 'ready').length ?? 0}
        />
        <Header
          sessions={sessions}
          activeId={activeId}
          tasks={tasks}
          onOpenMcp={openMcp}
          mcpConnected={mcp?.servers.filter((s) => s.status === 'ready').length ?? 0}
        />
        {!hasWorkspace && (
          <div className="banner">
            No folder is open, so file and command tools are off.{' '}
            {desktop ? 'Open one from the folder menu at the top of the window' : 'Open a folder (File → Open Folder)'} to let
            M.I.T.R.A.M edit files and run commands.
          </div>
        )}

        <div className="app-body">
          <div className="messages-wrap">
            {pinnedMessage?.role === 'user' && (
              <PinnedRequest
                text={pinnedMessage.text}
                images={pinnedMessage.images?.length ?? 0}
                files={pinnedMessage.files?.length ?? 0}
                onJump={() => jumpToRequest(pinned!)}
                barRef={(node) => {
                  if (node) pinZone.current = node.offsetTop + node.offsetHeight;
                }}
              />
            )}
            <div className="messages" ref={scroller} onScroll={onScroll} role="log" aria-label="Conversation" aria-live="polite" aria-busy={busy}>
              {messages.length === 0 && !error && (
                <div className="welcome">
                  <Avatar role="assistant" size={40} />
                  <h2>How can I help?</h2>
                  <p>Ask about your code, or have me make changes. I ask before I edit files or run commands.</p>
                  <ul>
                    <li>
                      <kbd>@</kbd> attach a file
                    </li>
                    <li>
                      <kbd>+</kbd> attach images, PDFs and documents, or paste a screenshot
                    </li>
                    <li>
                      <kbd>/</kbd> commands: new, undo, plan, model
                    </li>
                    <li>
                      <kbd>Plan</kbd> investigate first, change nothing
                    </li>
                  </ul>
                </div>
              )}
              {messages.length === 0 && !error && <TaskList tasks={tasks} />}

              {items.map((item, n) => {
                const first = firstOf(item);
                const header = first.index === 0 || speaker(visible[first.index - 1]) !== speaker(first.message);
                const key = item.kind === 'work' ? `work-${first.index}` : item.kind === 'steps' ? `steps-${first.index}` : messageKey(first);
                return (
                  <Fragment key={key}>
                    {header && <MessageHeader role={speaker(first.message)} />}
                    {item.kind === 'work' ? (
                      <WorkGroup work={item} renderItem={renderEarlier} />
                    ) : item.kind === 'steps' ? (
                      <StepGroup steps={item.steps} active={busy && n === items.length - 1} renderStep={renderMessage} />
                    ) : (
                      renderMessage(item)
                    )}
                  </Fragment>
                );
              })}

              {busy && (
                <>
                  {messages.length > 0 && speaker(messages[messages.length - 1]) === 'user' && <MessageHeader role="assistant" />}
                  <WorkingStatus messages={messages} since={busySince} note={statusNote} queued={steering} />
                </>
              )}

              {error && (
                <div className="error-box" role="alert">
                  <div>{error.message}</div>
                  <div className="actions">
                    {error.needsSetup ? (
                      <>
                        <button onClick={() => post({ type: 'setApiKey' })}>
                          <Icon name="key" /> Set API key
                        </button>
                        <button onClick={() => post({ type: 'openSettings' })}>
                          <Icon name="settings" /> Settings
                        </button>
                      </>
                    ) : null}
                    <button onClick={retry}>
                      <Icon name="retry" /> Retry
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {budget && !busy && (
            <div className="notice-bar paused" role="status">
              <span>
                {budget.reason === 'steps' && `Paused after ${budget.steps} steps.`}
                {budget.reason === 'time' && 'Paused: the time limit for one run was reached.'}
                {budget.reason === 'stuck' && 'Stopped: it kept repeating the same action.'}
                {budget.reason === 'stopped' && 'Stopped. Continue picks up where it left off, or type to change course.'}
                {budget.reason === 'interrupted' && 'The window closed or reloaded while this was working.'}
              </span>
              <button className="primary" onClick={continueRun}>
                <Icon name="send" size={13} /> Continue
              </button>
            </div>
          )}
          {diff && (
            <DiffPanel
              diff={diff}
              pending={!!diff.approvalId && isPendingApproval(messages, diff.approvalId)}
              onClose={chat.closeDiff}
            />
          )}
          {mcpOpen && (
            <McpPanel
              servers={mcp?.servers ?? []}
              presets={mcp?.presets ?? []}
              problems={mcp?.problems ?? []}
              onClose={() => setMcpOpen(false)}
            />
          )}
          <div className="app-rail">
            <BoardPanel board={board} busy={busy} />
            {/* In a window this moves to the dock below, so the rail must not hold it as well. */}
            {!desktop && processPanel}
            <ChangedFilesPanel files={chatChanges} turnFiles={changedFiles} busy={busy} />
          </div>
          {planReady && !busy && (
            <div className="notice-bar plan" role="region" aria-label="Plan ready">
              <span>Plan ready. Review it above, then run it or keep refining.</span>
              <span className="bar-actions">
                <button className="primary" onClick={executePlan}>
                  <Icon name="check" /> Execute plan
                </button>
                <button onClick={chat.dismissPlan}>Keep planning</button>
              </span>
            </div>
          )}

          <Composer
            busy={busy}
            agentState={agentState}
            activeFile={activeFile}
            hasSelection={hasSelection}
            planMode={planMode}
            agenticMode={agenticMode}
            autoApproveAll={autoApproveAll}
            model={model}
            onTogglePlan={() => setPlanMode((v) => !v)}
            onSlash={runSlash}
            onSend={(text, includeActive, mentions, images, files) => send(text, includeActive, mentions, planMode, images, files)}
          />
        </div>

        {/*
          The dock: a sibling of the body, so it spans the conversation and the right rail but
          never the left one — the rail is positioned inside `.app`'s padding, which this sits
          after. It renders nothing when no process is running, exactly as the panel does in the
          sidebar, so a fresh window shows no empty strip.
        */}
        {desktop && <div className="app-dock">{processPanel}</div>}

        <StatusBar usage={usage} running={processes.filter((p) => p.status === 'running').length} />
      </div>
    </CapabilitiesProvider>
  );
}
