import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { FileAttachment, HostToWebview, ImageAttachment, MAX_UPLOAD_BYTES } from '@mitram/core/protocol';
import {
  TOO_LARGE,
  acceptFiles,
  firstProblem,
  imageFits,
  imageRoom,
  insertMention,
  mentionQuery,
  nextIndex,
  planSend,
  startMentionText,
  withImages,
} from '@mitram/core/protocol/composerInput';
import { SlashCommand, suggestSlash } from '@mitram/core/protocol/slashCommands';
import { ImageSource, fileUris, rawToSource, toAttachment, toBase64, transferFiles } from '../images';
import { useHostMessage, usePost } from '../TransportContext';
import { startRecording, type Recording } from '../voiceRecorder';
import { toBase64 as bytesToBase64 } from '@mitram/core/voice/wav';
import { FileChip, ImageChip } from './Attachments';
import { Icon } from './Icon';

/** What the agent is up to: drives the glow around the input box. */
export type AgentState = 'idle' | 'working' | 'waiting';

interface Props {
  busy: boolean;
  agentState: AgentState;
  activeFile: string | null;
  hasSelection: boolean;
  planMode: boolean;
  /** MCP tools run without asking unless a call looks destructive. */
  agenticMode: boolean;
  /** No tool call asks for approval. */
  autoApproveAll: boolean;
  model: string;
  onTogglePlan: () => void;
  onSlash: (command: SlashCommand) => void;
  onSend: (text: string, includeActive: boolean, mentions: string[], images: ImageAttachment[], files: FileAttachment[]) => void;
}

interface MenuItem {
  key: string;
  label: string;
  hint?: string;
}

const MAX_HEIGHT = 200;
const HINT_MS = 6000;

const ATTACH_ITEMS: MenuItem[] = [
  { key: 'files', label: 'Attach files…', hint: 'images, PDF, Word, Excel, text…' },
  { key: 'mention', label: 'Add a workspace file', hint: '@' },
];

export function Composer({ busy, agentState, activeFile, hasSelection, planMode, agenticMode, autoApproveAll, model, onTogglePlan, onSlash, onSend }: Props) {
  const [text, setText] = useState('');
  const [includeActive, setIncludeActive] = useState(true);
  const [mentions, setMentions] = useState<string[]>([]);
  const [results, setResults] = useState<string[]>([]);
  const [index, setIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [images, setImagesState] = useState<ImageAttachment[]>([]);
  const [files, setFilesState] = useState<FileAttachment[]>([]);
  const [hint, setHint] = useState<string | null>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  // The host listens through the browser (a webview has no microphone) and tells us what happens.
  const [listening, setListening] = useState(false);
  /**
   * Set while this window is recording itself, which only happens when the host asked with
   * `voiceRecord`. Otherwise listening means a page in the browser is doing it.
   */
  const recordingRef = useRef<Recording | null>(null);
  const [recordingHere, setRecordingHere] = useState(false);
  // Kept in refs too, so attachments added by overlapping pastes or host replies count each other.
  const imagesRef = useRef<ImageAttachment[]>([]);
  const filesRef = useRef<FileAttachment[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const queryRef = useRef<string | null>(null);
  const listId = useId();
  const post = usePost();

  useHostMessage((msg: HostToWebview) => {
    if (msg.type === 'fileResults' && msg.query === queryRef.current) {
      setResults(msg.files);
      setIndex(0);
    } else if (msg.type === 'attachmentsPicked') {
      addFiles(msg.files);
      void addImages(msg.images.map(rawToSource));
    } else if (msg.type === 'voiceState') {
      setListening(msg.state === 'listening');
      // The host has stopped listening — a cancel, or a result arrived — so a recording still
      // going here belongs to nothing.
      if (msg.state === 'idle') stopRecordingHere(false);
    } else if (msg.type === 'voiceRecord') {
      void recordHere(msg.maxSeconds);
    } else if (msg.type === 'voiceResult') {
      // Added to what is already typed, never sent: the person reviews it first.
      setText((prev) => (prev && !/\s$/.test(prev) ? `${prev} ` : prev) + msg.text);
      setListening(false);
      textareaRef.current?.focus();
    } else if (msg.type === 'voiceError') {
      stopRecordingHere(false);
      setListening(false);
      setHint(msg.message);
    }
  });

  /** Records in this window and sends the audio to the host, which transcribes it. */
  async function recordHere(maxSeconds: number) {
    recordingRef.current?.cancel();
    setRecordingHere(true);
    const recording = await startRecording({
      maxSeconds,
      onDone: (result) => {
        recordingRef.current = null;
        setRecordingHere(false);
        if ('wav' in result) {
          post({ type: 'voiceAudio', data: bytesToBase64(result.wav) });
        } else {
          // Told to the host, so it stops waiting and lets the microphone go.
          post({ type: 'voiceCancel' });
          setListening(false);
          setHint(result.error);
        }
      },
    });
    recordingRef.current = recording;
  }

  function stopRecordingHere(deliver: boolean) {
    const recording = recordingRef.current;
    if (!recording) return;
    recordingRef.current = null;
    setRecordingHere(false);
    if (deliver) recording.stop();
    else recording.cancel();
  }

  // A recording must not outlive the composer: the microphone would stay open with nothing to stop it.
  useEffect(() => () => recordingRef.current?.cancel(), []);

  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(null), HINT_MS);
    return () => clearTimeout(timer);
  }, [hint]);

  // Grow with the text, up to a limit.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`;
  }, [text]);

  const slash = results.length === 0 && !slashDismissed ? suggestSlash(text) : [];
  const items: MenuItem[] =
    results.length > 0
      ? results.map((f) => ({ key: f, label: f }))
      : slash.length > 0
        ? slash.map((c) => ({ key: c.name, label: `/${c.name}`, hint: c.description }))
        : attachOpen
          ? ATTACH_ITEMS
          : [];
  const menuOpen = items.length > 0;
  const optionId = (i: number) => `${listId}-opt-${i}`;

  function updateMention(value: string, caret: number) {
    const query = mentionQuery(value, caret);
    if (query !== null) {
      queryRef.current = query;
      post({ type: 'searchFiles', query });
    } else {
      queryRef.current = null;
      setResults([]);
    }
  }

  function pickFile(file: string) {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? text.length;
    setText(insertMention(text, caret, file));
    setMentions((prev) => (prev.includes(file) ? prev : [...prev, file]));
    queryRef.current = null;
    setResults([]);
    el?.focus();
  }

  function runSlash(command: SlashCommand) {
    setText('');
    setResults([]);
    onSlash(command);
  }

  function chooseItem(i: number) {
    if (results.length > 0) pickFile(results[i]);
    else if (slash.length > 0) runSlash(slash[i]);
    else chooseAttach(ATTACH_ITEMS[i].key);
  }

  function setImages(next: ImageAttachment[]) {
    imagesRef.current = next;
    setImagesState(next);
  }

  function setFiles(next: FileAttachment[]) {
    filesRef.current = next;
    setFilesState(next);
  }

  /** Adds files the host has read, up to the limits, and says why any were left out. */
  function addFiles(incoming: FileAttachment[]) {
    // The refs, not the state: overlapping pastes and host replies have to count each other.
    const { files: next, problem } = acceptFiles(filesRef.current, incoming, imagesRef.current);
    if (next.length !== filesRef.current.length) setFiles(next);
    if (problem) setHint(problem);
  }

  function removeFile(id: string) {
    setFiles(filesRef.current.filter((file) => file.id !== id));
    setHint(null);
    textareaRef.current?.focus();
  }

  /** Resizes and adds images, up to the limit, and says why any were left out. */
  async function addImages(sources: ImageSource[]) {
    if (sources.length === 0) return;
    // The refs again: a resize awaits, so another batch may have landed meanwhile.
    const { room, problem } = imageRoom(imagesRef.current, sources.length);
    const problems: string[] = problem ? [problem] : [];
    const added: ImageAttachment[] = [];
    for (const source of sources.slice(0, room)) {
      try {
        const image = await toAttachment(source);
        if (imageFits(image, imagesRef.current, added, filesRef.current)) added.push(image);
        else problems.push(TOO_LARGE);
      } catch (error) {
        problems.push((error as Error).message);
      }
    }
    if (added.length) setImages(withImages(imagesRef.current, added));
    const hintText = firstProblem(problems);
    if (hintText) setHint(hintText);
  }

  function removeImage(id: string) {
    setImages(imagesRef.current.filter((image) => image.id !== id));
    setHint(null);
    textareaRef.current?.focus();
  }

  /**
   * Attaches the files in a paste or drop: images are resized here, other files go to the host to
   * read, and file paths from a file manager are read by the host. Returns false if there were none.
   * Runs synchronously up to that answer: the data is gone once the event returns.
   */
  function attachTransfer(data: DataTransfer, preferText: boolean): boolean {
    const { images: pictures, others } = transferFiles(data, preferText);
    const uris = pictures.length || others.length ? [] : fileUris(data);
    if (!pictures.length && !others.length && !uris.length) return false;
    void addImages(pictures);
    for (const file of others) void sendFileData(file);
    if (uris.length) post({ type: 'readFiles', uris });
    return true;
  }

  async function sendFileData(file: File) {
    if (file.size > MAX_UPLOAD_BYTES) return setHint(`${file.name} is larger than ${MAX_UPLOAD_BYTES / 1_000_000} MB.`);
    post({ type: 'attachFileData', name: file.name || 'pasted file', data: await toBase64(file) });
  }

  function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    // A plain text paste is untouched.
    if (attachTransfer(e.clipboardData, true)) e.preventDefault();
  }

  function onDragOver(e: React.DragEvent) {
    const types = Array.from(e.dataTransfer.types);
    if (types.includes('Files') || types.includes('text/uri-list')) e.preventDefault();
  }

  function onDrop(e: React.DragEvent) {
    if (attachTransfer(e.dataTransfer, false)) e.preventDefault();
  }

  function chooseAttach(key: string) {
    setAttachOpen(false);
    if (key === 'files') post({ type: 'pickFiles' });
    else startMention();
  }

  function onAttachKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (!attachOpen) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setIndex((i) => nextIndex(i, e.key === 'ArrowDown' ? 1 : -1, ATTACH_ITEMS.length));
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      chooseAttach(ATTACH_ITEMS[index].key);
    } else if (e.key === 'Escape') {
      e.preventDefault(); // not "stop the agent"
      setAttachOpen(false);
    }
  }

  /** The "@" button: insert an @ so the file picker opens. */
  function startMention() {
    setText(startMentionText(text));
    queryRef.current = '';
    post({ type: 'searchFiles', query: '' });
    textareaRef.current?.focus();
  }

  function send() {
    // Sent while the agent works, a message goes to it and is read after its current step.
    const plan = planSend(text, mentions, images.length + files.length);
    if (plan.kind === 'none') return;
    if (plan.kind === 'command') return runSlash(plan.command);
    onSend(plan.text, includeActive, plan.mentions, images, files);
    setText('');
    setMentions([]);
    setResults([]);
    setImages([]);
    setFiles([]);
    setHint(null);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (menuOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setIndex((i) => nextIndex(i, step, items.length));
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        chooseItem(index);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault(); // also tells the app not to treat this Escape as "stop"
        if (results.length > 0) setResults([]);
        else setSlashDismissed(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  }

  const fileName = activeFile ? activeFile.slice(activeFile.lastIndexOf('/') + 1) : '';
  const hasContent = !!text.trim() || images.length > 0 || files.length > 0;

  return (
    <div className="composer">
      <div className="composer-wrap" data-agent-state={agentState}>
        {menuOpen && (
          <ul
            className="mentions"
            role="listbox"
            id={listId}
            aria-label={results.length > 0 ? 'Files' : slash.length > 0 ? 'Commands' : 'Attach'}
          >
            {items.map((item, i) => (
              <li
                key={item.key}
                id={optionId(i)}
                role="option"
                aria-selected={i === index}
                className={i === index ? 'active' : ''}
                onMouseDown={(e) => {
                  e.preventDefault();
                  chooseItem(i);
                }}
              >
                <span className="menu-label">{item.label}</span>
                {item.hint && <span className="menu-hint">{item.hint}</span>}
              </li>
            ))}
          </ul>
        )}

        <div className={`composer-card${planMode ? ' plan' : ''}`} onDragOver={onDragOver} onDrop={onDrop}>
          {(activeFile || images.length > 0 || files.length > 0 || hint) && (
            <div className="attachments">
              {activeFile && (
                <button
                  className={`pill ${includeActive ? 'on' : 'off'}`}
                  aria-pressed={includeActive}
                  onClick={() => setIncludeActive((v) => !v)}
                  title={
                    includeActive
                      ? `${activeFile}${hasSelection ? ' (selection)' : ''}: attached. Click to leave it out.`
                      : `Click to attach ${activeFile}`
                  }
                >
                  <Icon name={includeActive ? 'file' : 'plus'} size={12} />
                  <span>
                    {fileName}
                    {hasSelection ? ' · selection' : ''}
                  </span>
                  {includeActive && <Icon name="x" size={11} />}
                </button>
              )}
              {images.map((image) => (
                <ImageChip key={image.id} image={image} onRemove={() => removeImage(image.id)} />
              ))}
              {files.map((file) => (
                <FileChip key={file.id} file={file} onRemove={() => removeFile(file.id)} />
              ))}
              {hint && (
                <span className="attach-hint" role="status">
                  {hint}
                </span>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={text}
            aria-label="Message M.I.T.R.A.M"
            aria-controls={menuOpen ? listId : undefined}
            aria-activedescendant={menuOpen ? optionId(index) : undefined}
            placeholder={
              busy
                ? 'Add to the task. The agent reads it after its current step'
                : planMode
                  ? 'Describe what to plan. Nothing will be changed.'
                  : 'Ask anything. Use @ to add files and / for commands'
            }
            rows={1}
            onChange={(e) => {
              setText(e.target.value);
              setIndex(0);
              setSlashDismissed(false);
              updateMention(e.target.value, e.target.selectionStart);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
          />

          <div className="composer-bar">
            <button
              className={`tool-btn icon${attachOpen ? ' on' : ''}`}
              onClick={() => {
                setAttachOpen((v) => !v);
                setIndex(0);
              }}
              onKeyDown={onAttachKeyDown}
              onBlur={() => setAttachOpen(false)}
              title="Attach images, PDFs, documents, spreadsheets or text files"
              aria-label="Attach"
              aria-haspopup="listbox"
              aria-expanded={attachOpen}
              aria-controls={attachOpen ? listId : undefined}
              aria-activedescendant={attachOpen ? optionId(index) : undefined}
            >
              <Icon name="plus" size={14} />
            </button>
            <button className="tool-btn icon" onClick={startMention} title="Attach a file (@)" aria-label="Attach a file">
              <Icon name="at" size={14} />
            </button>
            <button
              className={`tool-btn mode${planMode ? ' on' : ''}`}
              aria-pressed={planMode}
              aria-label="Plan mode"
              onClick={onTogglePlan}
              title="Plan mode: investigate and propose a plan before changing anything (/plan)"
            >
              <Icon name="plan" size={14} />
              <span>Plan</span>
            </button>
            <button
              className={`tool-btn mode agentic${agenticMode ? ' on' : ''}`}
              aria-pressed={agenticMode}
              aria-label="Agentic mode: run MCP tools without asking unless destructive"
              onClick={() => post({ type: 'setAgenticMode', enabled: !agenticMode })}
              title={
                agenticMode
                  ? 'Agentic mode is on: MCP tools run without asking, except calls that look destructive (deleting, publishing, paying, running code). Click to turn it off.'
                  : 'Agentic mode: run MCP tools without asking for approval, except calls that look destructive. Click to turn it on.'
              }
            >
              <Icon name="bolt" size={14} />
              <span>Agentic</span>
            </button>
            <button
              className={`tool-btn mode approve-all${autoApproveAll ? ' on' : ''}`}
              aria-pressed={autoApproveAll}
              aria-label="Auto-approve all tool calls"
              onClick={() => post({ type: 'setAutoApproveAll', enabled: !autoApproveAll })}
              title={
                autoApproveAll
                  ? 'Auto-approve is on: edits, commands and MCP tools run without asking. Blocked commands and tools stay blocked. Click to turn it off.'
                  : 'Auto-approve: never ask before a tool call (edits, commands, MCP tools). Blocked commands and tools stay blocked. Click to turn it on.'
              }
            >
              <Icon name="shield" size={14} />
              <span>Auto</span>
            </button>
            <button className="tool-btn model" onClick={() => post({ type: 'pickModel' })} title={`Model: ${model} (click to change, or /model)`}>
              <Icon name="chip" size={14} />
              <span>{model || 'model'}</span>
            </button>
            <span className="spacer" />
            <button
              className={`tool-btn icon mic${listening ? ' on listening' : ''}`}
              onClick={() => {
                // Recording here, the button is how you say you have finished, so it sends;
                // listening in a browser page, the page has its own buttons and this cancels.
                if (recordingHere) stopRecordingHere(true);
                else post({ type: listening ? 'voiceCancel' : 'voiceStart' });
              }}
              aria-pressed={listening}
              title={
                recordingHere
                  ? 'Listening. Click to stop and transcribe, or just pause.'
                  : listening
                    ? 'Listening in your browser. Click to cancel.'
                    : 'Speak your prompt.'
              }
              aria-label={recordingHere ? 'Stop and transcribe' : listening ? 'Cancel voice input' : 'Voice input'}
            >
              <Icon name="mic" size={14} />
            </button>
            {busy && !hasContent ? (
              <button className="send-btn stop" onClick={() => post({ type: 'stop' })} title="Stop (Esc)" aria-label="Stop">
                <Icon name="stop" size={14} />
              </button>
            ) : (
              <button
                className="send-btn"
                onClick={send}
                disabled={!hasContent}
                title={busy ? 'Send to the agent: it reads this after its current step (Enter). Esc stops it.' : 'Send (Enter)'}
                aria-label="Send"
              >
                <Icon name="send" size={16} />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="composer-foot">
        {listening ? (
          <span className="hint listening-hint" role="status">
            {recordingHere ? 'Listening… speak, then pause or click the microphone' : 'Listening in your browser… speak, then return here'}
          </span>
        ) : (
          <span className="hint">Enter to send · Shift+Enter for a new line</span>
        )}
      </div>
    </div>
  );
}
