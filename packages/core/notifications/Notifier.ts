import { execFile } from 'node:child_process';
import { NotifyKind, NotifyMode, chooseChannel } from './policy';
import { notifyOs } from './osNotify';

export interface NotifierDeps {
  mode: () => NotifyMode;
  /** The chat view is on screen. */
  viewVisible: () => boolean;
  openChat: () => void;
  log: (message: string) => void;
  /** The app window has focus, so the user is already looking at it. */
  windowFocused: () => boolean;
  /** Working against a remote machine (SSH, container, WSL), where a desktop notification would fire on the wrong one. */
  remote: () => boolean;
  /**
   * Show a message inside the app, with one action, and run `open` if the user takes it.
   * The host decides what that looks like; it must not block.
   */
  showInApp: (kind: NotifyKind, text: string, action: string, open: () => void) => void;
}

/** The same message within this window is shown once (several sub-agents can ask at the same moment). */
const DEDUPE_MS = 3_000;

/** Tells the user what the agent needs or has done, on the desktop when they are away from VS Code. */
export class Notifier {
  private last = { key: '', at: 0 };
  private osFailureLogged = false;

  constructor(private readonly deps: NotifierDeps) {}

  /**
   * `chat` describes the chat this is about: whether it is the one on screen (a visible view showing
   * another chat does not count as seeing it), and how to open it.
   */
  async notify(kind: NotifyKind, title: string, body: string, runMs = 0, chat?: { onScreen: boolean; open: () => void }): Promise<void> {
    const viewVisible = this.deps.viewVisible() && (chat?.onScreen ?? true);
    const channel = chooseChannel(
      this.deps.mode(),
      kind,
      { windowFocused: this.deps.windowFocused(), viewVisible, remote: this.deps.remote() },
      runMs,
    );
    if (channel === 'none') return;

    const key = `${kind}|${title}|${body}`;
    const now = Date.now();
    if (key === this.last.key && now - this.last.at < DEDUPE_MS) return;
    this.last = { key, at: now };

    if (channel === 'os' && (await notifyOs(process.platform, title, body, run))) return;
    if (channel === 'os' && !this.osFailureLogged) {
      this.osFailureLogged = true;
      this.deps.log(
        `notifications: no desktop notification could be raised on ${process.platform}${process.platform === 'linux' ? ' (is notify-send installed?)' : ''}; showing it in the app instead`,
      );
    }
    this.deps.showInApp(kind, body ? `${title}: ${body}` : title, 'Open chat', chat?.open ?? this.deps.openChat);
  }
}

function run(command: string, args: string[], options: { env?: Record<string, string>; timeout: number }): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: options.timeout, windowsHide: true, env: { ...process.env, ...options.env } },
      (error) => (error ? reject(error) : resolve()),
    );
  });
}
