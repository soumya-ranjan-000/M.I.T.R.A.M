import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { describeActivity } from '@mitram/core/protocol/activity';
import { MAX_LIVE_OUTPUT_CHARS, applyHostEvent } from '@mitram/core/protocol/displayReducer';
import {
  SUBAGENT_TOOL,
  type Board,
  type ChangedFileView,
  type DisplayMessage,
  type HostToWebview,
  type FileAttachment,
  type ImageAttachment,
  type McpPresetView,
  type McpServerView,
  type PauseReason,
  type ProcessView,
  type SessionSummary,
  type TaskView,
} from '@mitram/core/protocol';
import { firstOf, foldTurns, groupSteps, type Indexed, type TranscriptItem } from '@mitram/core/protocol/steps';
import { emptyBoard } from '@mitram/core/agent/board';
import type { SlashCommand } from '@mitram/core/protocol/slashCommands';
import { Avatar, MessageHeader } from './components/Avatar';
import { BoardPanel } from './components/BoardPanel';
import { ChangedFilesPanel } from './components/ChangedFilesPanel';
import { FileStrip, ImageStrip } from './components/Attachments';
import { AgentState, Composer } from './components/Composer';
import { Header } from './components/Header';
import { Icon } from './components/Icon';
import { Markdown } from './components/Markdown';
import { McpPanel } from './components/McpPanel';
import { PinnedRequest } from './components/PinnedRequest';
import { ProcessPanel } from './components/ProcessPanel';
import { RetrievedCard } from './components/RetrievedCard';
import { StepGroup } from './components/StepGroup';
import { WorkGroup } from './components/WorkGroup';
import { TaskList } from './components/TaskList';
import { SubagentCard } from './components/SubagentCard';
import { ThinkingBlock } from './components/ThinkingBlock';
import { OPEN_PROCESS_EVENT, ToolCard } from './components/ToolCard';
import { Usage } from './components/UsageBar';
import { WorkingStatus } from './components/WorkingStatus';
import { onHostMessage, postToHost } from './vscode';

interface ErrorState {
  message: string;
  needsSetup: boolean;
}

const CONTINUE_TEXT = 'Continue where you left off.'; // same text the extension host uses
const EXECUTE_PLAN_TEXT = 'The plan is approved. Please carry it out now, following the tasks on your board.';
// Sent by the app on the user's behalf: they carry on a request rather than make one, so they are never pinned.
const FOLLOW_UPS = new Set([CONTINUE_TEXT, EXECUTE_PLAN_TEXT]);

interface Budget {
  reason: PauseReason;
  steps: number;
}

/** The MCP panel's data, as last sent by the host. */
interface McpState {
  servers: McpServerView[];
  presets: McpPresetView[];
  problems: string[];
}

const messageKey = ({ message, index }: Indexed) => (message.role === 'tool' ? message.id : String(index));

const speaker = (m: DisplayMessage): 'user' | 'assistant' => (m.role === 'user' ? 'user' : 'assistant');

export function App() {
  const [messages, setMessages] = useState<DisplayMessage[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busySince, setBusySince] = useState(0);
  const [error, setError] = useState<ErrorState | null>(null);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [hasSelection, setHasSelection] = useState(false);
  const [hasWorkspace, setHasWorkspace] = useState(true);
  const [changedFiles, setChangedFiles] = useState<string[]>([]);
  const [chatChanges, setChatChanges] = useState<ChangedFileView[]>([]);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [planMode, setPlanMode] = useState(false);
  const [planReady, setPlanReady] = useState(false);
  const [model, setModel] = useState('');
  const [board, setBoard] = useState<Board>(emptyBoard());
  const [budget, setBudget] = useState<Budget | null>(null);
  const [mcp, setMcp] = useState<McpState | null>(null);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [statusNote, setStatusNote] = useState('');
  const [collapseSteps, setCollapseSteps] = useState(true);
  const [agenticMode, setAgenticMode] = useState(false);
  const [autoApproveAll, setAutoApproveAll] = useState(false);
  /** Other chats working, or finished, out of sight. */
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [processes, setProcesses] = useState<ProcessView[]>([]);
  /** The background process shown in the terminals panel, or null while it is closed. */
  const [shownProcess, setShownProcess] = useState<string | null>(null);
  const [processLog, setProcessLog] = useState({ id: '', text: '' });
  /** Messages sent mid-run that the agent has not read yet. */
  const [steering, setSteering] = useState(0);
  const busyRef = useRef(false);
  busyRef.current = busy;
  const planTurn = useRef(false);
  const scroller = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  // The user's requests on screen, by their index in `visible`, for the pinned request bar.
  const requests = useRef(new Map<number, HTMLDivElement>());
  const pinFrame = useRef(0);
  // How far down the pinned bar reaches: a request starting above that line is on screen, so the
  // bar never covers it with an older one. Measured whenever the bar is shown.
  const pinZone = useRef(84);
  const [pinned, setPinned] = useState<number | null>(null);

  useEffect(() => {
    // Transcript events are applied once per frame, in order, instead of once each: a fast stream
    // or a burst of tool updates then costs one render, not dozens.
    let queue: HostToWebview[] = [];
    let frame = 0;
    const flush = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      const batch = queue;
      queue = [];
      if (batch.length) setMessages((prev) => batch.reduce((messages, event) => applyHostEvent(messages, event), prev));
    };
    const enqueue = (event: HostToWebview) => {
      queue.push(event);
      frame ||= requestAnimationFrame(flush);
    };

    const off = onHostMessage((msg) => {
      switch (msg.type) {
        case 'statusNote':
          setStatusNote(msg.text);
          break;
        case 'steering':
          setSteering(msg.count);
          break;
        case 'streamDelta':
        case 'thinkingDelta':
        case 'toolStart':
        case 'toolUpdate':
        case 'toolAllowRule':
        case 'toolNote':
        case 'notice':
          // Real output has begun, so a passing status no longer applies.
          if (msg.type !== 'notice') setStatusNote('');
          enqueue(msg);
          break;
        case 'streamEnd':
          flush();
          setStatusNote('');
          setSteering(0);
          setBusy(false);
          if (planTurn.current) setPlanReady(true);
          break;
        case 'board':
          setBoard(msg.board);
          break;
        case 'runInProgress':
          // The view was reopened while the agent kept working: pick the run back up.
          planTurn.current = msg.plan;
          setBusySince(msg.since);
          setBusy(true);
          break;
        case 'budgetReached':
          setBudget({ reason: msg.reason, steps: msg.steps });
          break;
        case 'modelInfo':
          setModel(msg.model);
          break;
        case 'displaySettings':
          setCollapseSteps(msg.collapseToolCalls);
          setAgenticMode(msg.agenticMode);
          setAutoApproveAll(msg.autoApproveAll);
          break;
        case 'tasks':
          setTasks(msg.tasks);
          break;
        case 'processes':
          setProcesses(msg.list);
          break;
        case 'processOutput': {
          const { id, text, reset } = msg;
          setProcessLog((prev) =>
            reset || prev.id !== id ? { id, text } : { id, text: (prev.text + text).slice(-MAX_LIVE_OUTPUT_CHARS) },
          );
          break;
        }
        case 'planReady':
          setPlanReady(true);
          break;
        case 'error':
          flush();
          setStatusNote('');
          setError({ message: msg.message, needsSetup: !!msg.needsSetup });
          setSteering(0);
          setBusy(false);
          setPlanReady(false);
          break;
        case 'loadMessages':
          // A different transcript: events still waiting belong to the old one.
          queue = [];
          if (frame) cancelAnimationFrame(frame);
          frame = 0;
          setMessages(msg.messages);
          setStatusNote('');
          setUsage(null);
          setPlanReady(false);
          setBudget(null);
          setSteering(0);
          setBusy(false);
          setError(null);
          stickToBottom.current = true;
          break;
        case 'usage':
          setUsage(msg);
          break;
        case 'checkpoint':
          setChangedFiles(msg.files);
          break;
        case 'chatChanges':
          setChatChanges(msg.files);
          break;
        case 'sessions':
          setSessions(msg.list);
          setActiveId(msg.activeId);
          break;
        case 'contextInfo':
          setActiveFile(msg.file);
          setHasSelection(msg.hasSelection);
          setHasWorkspace(msg.hasWorkspace);
          break;
        case 'mcpStatus':
          setMcp({ servers: msg.servers, presets: msg.presets, problems: msg.problems });
          break;
      }
    });
    postToHost({ type: 'ready' });
    return () => {
      off();
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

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
      if (e.key === 'Escape' && !e.defaultPrevented) postToHost({ type: 'stop' });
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

  const startWorking = useCallback(() => {
    stickToBottom.current = true;
    setBudget(null);
    // A message sent mid-run joins that run, so its clock keeps going.
    if (!busyRef.current) setBusySince(Date.now());
    setBusy(true);
  }, []);

  const send = useCallback(
    (text: string, includeActive: boolean, mentions: string[], plan: boolean, images: ImageAttachment[] = [], files: FileAttachment[] = []) => {
      planTurn.current = plan;
      setPlanReady(false);
      setMessages((prev) => [
        ...prev,
        {
          role: 'user',
          text,
          ...(images.length ? { images } : {}),
          // The transcript only shows what was attached, as the host saves it.
          ...(files.length ? { files: files.map((f) => ({ ...f, data: '' })) } : {}),
        },
      ]);
      setError(null);
      startWorking();
      postToHost({ type: 'sendMessage', text, includeActive, mentions, plan, images, files });
    },
    [startWorking],
  );

  function executePlan() {
    setPlanMode(false);
    send(EXECUTE_PLAN_TEXT, false, [], false);
  }

  function runSlash(command: SlashCommand) {
    switch (command.name) {
      case 'new':
        postToHost({ type: 'newChat' });
        break;
      case 'undo':
        postToHost({ type: 'revert' });
        break;
      case 'plan':
        setPlanMode((v) => !v);
        break;
      case 'model':
        postToHost({ type: 'pickModel' });
        break;
      case 'permissions':
        postToHost({ type: 'managePermissions' });
        break;
      case 'mcp':
        openMcp();
        break;
    }
  }

  /** Opens the MCP panel, asking the host for fresh server state as it opens. */
  function openMcp() {
    postToHost({ type: 'mcpRefresh' });
    setMcpOpen(true);
  }

  function continueRun() {
    setMessages((prev) => [...prev, { role: 'user', text: CONTINUE_TEXT }]);
    setError(null);
    startWorking();
    postToHost({ type: 'continueRun' });
  }

  function retry() {
    setError(null);
    startWorking();
    postToHost({ type: 'retry' });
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

  return (
    <div className="app">
      <Header
        sessions={sessions}
        activeId={activeId}
        tasks={tasks}
        onOpenMcp={openMcp}
        mcpConnected={mcp?.servers.filter((s) => s.status === 'ready').length ?? 0}
      />
      {!hasWorkspace && (
        <div className="banner">
          No folder is open, so file and command tools are off. Open a folder (File → Open Folder) to let M.I.T.R.A.M edit
          files and run commands.
        </div>
      )}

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
                    <button onClick={() => postToHost({ type: 'setApiKey' })}>
                      <Icon name="key" /> Set API key
                    </button>
                    <button onClick={() => postToHost({ type: 'openSettings' })}>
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
      {mcpOpen && (
        <McpPanel
          servers={mcp?.servers ?? []}
          presets={mcp?.presets ?? []}
          problems={mcp?.problems ?? []}
          onClose={() => setMcpOpen(false)}
        />
      )}
      <BoardPanel board={board} busy={busy} />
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
      <ChangedFilesPanel files={chatChanges} turnFiles={changedFiles} busy={busy} />
      {planReady && !busy && (
        <div className="notice-bar plan" role="region" aria-label="Plan ready">
          <span>Plan ready. Review it above, then run it or keep refining.</span>
          <span className="bar-actions">
            <button className="primary" onClick={executePlan}>
              <Icon name="check" /> Execute plan
            </button>
            <button onClick={() => setPlanReady(false)}>Keep planning</button>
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
        usage={usage}
        onTogglePlan={() => setPlanMode((v) => !v)}
        onSlash={runSlash}
        onSend={(text, includeActive, mentions, images, files) => send(text, includeActive, mentions, planMode, images, files)}
      />
    </div>
  );
}
