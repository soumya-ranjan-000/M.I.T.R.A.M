import type { ApprovalDecision } from '../protocol';
import type { ChatRun } from '../session/runState';
import type { CommandRule } from './commandPolicy';

export interface ApprovalLedgerDeps {
  /** A request has settled: clear whatever the UI was showing for it. */
  onSettle: (id: string) => void;
  /** Remember an "always allow" command rule for this workspace. */
  rememberRule: (rule: CommandRule) => void;
}

/**
 * The tool calls waiting for the user's answer, per chat.
 *
 * A run is blocked while a call waits here, so two things have to hold whatever the user does:
 * every request settles **exactly once**, and no request is left waiting for ever. A second
 * answer must not run the tool twice, and stopping a run must answer everything it was waiting
 * on rather than leaving the run hanging.
 */
export class ApprovalLedger {
  constructor(private readonly deps: ApprovalLedgerDeps) {}

  /**
   * Waits for one tool call to be answered.
   *
   * Settles on the user's answer, or with `reject` if the run is stopped first. Whichever
   * happens, the other is a no-op: the waiter is removed from the chat before it is called.
   */
  wait(options: {
    chat: ChatRun;
    id: string;
    toolName: string;
    /** The command rule this call could be remembered as, if it is a command at all. */
    rule?: CommandRule | null;
    signal: AbortSignal;
  }): Promise<ApprovalDecision> {
    const { chat, id, toolName, rule, signal } = options;
    const settle = () => {
      chat.pendingTools.delete(id);
      this.deps.onSettle(id);
    };
    return new Promise<ApprovalDecision>((resolve) => {
      // A signal that is already aborted never fires its event, so registering a listener and
      // waiting would block for ever on an answer that cannot come.
      //
      // The agent loop checks `aborted` before each batch of calls, so there is no confirmed path
      // that reaches here with a dead signal today. This guard is here because the cost of being
      // wrong is unbounded — a run wedged with no way out — and `wait` should settle for any
      // signal it is handed, not only the ones the current caller happens to pass.
      if (signal.aborted) {
        settle();
        resolve('reject');
        return;
      }
      chat.pendingApprovals.set(id, (decision) => {
        if (decision === 'always') {
          // "Always allow" for a command is remembered as a rule for that command, never as
          // permission to run any command at all.
          if (rule) this.deps.rememberRule(rule);
          else if (toolName !== 'run_command') chat.alwaysAllowed.add(toolName);
        }
        settle();
        resolve(decision);
      });
      signal.addEventListener(
        'abort',
        () => {
          // Only if it is still waiting: an answer that arrived first has already settled it.
          if (chat.pendingApprovals.delete(id)) {
            settle();
            resolve('reject');
          }
        },
        { once: true },
      );
    });
  }

  /**
   * Answers one request. Returns false if it was not waiting, which is what makes a second
   * answer — a double click, or a stale message from the UI — harmless.
   */
  answer(chat: ChatRun, id: string, decision: ApprovalDecision): boolean {
    const waiter = chat.pendingApprovals.get(id);
    if (!waiter) return false;
    // Removed before it is called, so the call cannot be made twice even if it throws.
    chat.pendingApprovals.delete(id);
    waiter(decision);
    return true;
  }

  /** Answers everything this chat is waiting on, so a stopped run does not hang. */
  answerAll(chat: ChatRun, decision: ApprovalDecision): void {
    for (const resolve of chat.pendingApprovals.values()) resolve(decision);
    chat.pendingApprovals.clear();
  }

  /**
   * Forgets this chat's requests without answering them, for a run that has ended.
   *
   * Only safe once the run is over: anything still waiting has already settled through its abort
   * signal, so there is nothing left to hang.
   */
  forget(chat: ChatRun): void {
    chat.pendingApprovals.clear();
    chat.pendingTools.clear();
  }
}
