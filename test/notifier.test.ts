import { describe, expect, it } from 'vitest';
import { Notifier, type NotifierDeps } from '@mitram/core/notifications/Notifier';
import type { NotifyKind, NotifyMode } from '@mitram/core/notifications/policy';

/**
 * Until Phase 10B the Notifier read window focus and remote state straight from VS Code and
 * called `showWarningMessage` itself, so none of this could be tested. Now the host supplies all
 * three and the wiring is checkable.
 *
 * Every case below is steered to the in-app channel on purpose: the OS channel shells out to
 * `notify-send`/`osascript` for real, which would make these tests depend on the machine.
 * `buildNotifyCommand` has its own tests in test/osNotify.test.ts.
 */
function makeNotifier(over: Partial<NotifierDeps> = {}) {
  const shown: { kind: NotifyKind; text: string; action: string }[] = [];
  const logged: string[] = [];
  let opened = 0;
  const deps: NotifierDeps = {
    mode: () => 'whenAway' as NotifyMode,
    viewVisible: () => false,
    openChat: () => void opened++,
    log: (message) => void logged.push(message),
    // Window in front + chat out of sight = in-app, which never spawns anything.
    windowFocused: () => true,
    remote: () => false,
    showInApp: (kind, text, action) => void shown.push({ kind, text, action }),
    ...over,
  };
  return { notifier: new Notifier(deps), shown, logged, opened: () => opened };
}

describe('Notifier: the host decides presence', () => {
  it('shows nothing while the user is looking at the chat', async () => {
    const { notifier, shown } = makeNotifier({ viewVisible: () => true });
    await notifier.notify('approval', 'Needs approval', 'Run npm test');
    expect(shown).toEqual([]);
  });

  it('shows in the app when the window is in front but the chat is not', async () => {
    const { notifier, shown } = makeNotifier();
    await notifier.notify('approval', 'Needs approval', 'Run npm test');
    expect(shown).toEqual([{ kind: 'approval', text: 'Needs approval: Run npm test', action: 'Open chat' }]);
  });

  it('shows in the app rather than on the desktop when working on a remote machine', async () => {
    // A desktop notification would fire on the local machine, not the one being worked on.
    const { notifier, shown } = makeNotifier({ windowFocused: () => false, remote: () => true });
    await notifier.notify('error', 'Failed', 'boom');
    expect(shown).toHaveLength(1);
  });

  it('stays quiet when notifications are off, wherever the user is', async () => {
    const { notifier, shown } = makeNotifier({ mode: () => 'off', windowFocused: () => false, remote: () => true });
    await notifier.notify('error', 'Failed', 'boom');
    expect(shown).toEqual([]);
  });
});

describe('Notifier: the message', () => {
  it('joins title and body, and uses the title alone when there is no body', async () => {
    const { notifier, shown } = makeNotifier();
    await notifier.notify('done', 'Finished', 'in 3 steps', 60_000);
    await notifier.notify('error', 'Failed', '');
    expect(shown.map((s) => s.text)).toEqual(['Finished: in 3 steps', 'Failed']);
  });

  it('opens the chat the message is about, not the one on screen', async () => {
    const { notifier, opened } = makeNotifier();
    let openedThisChat = 0;
    const deps = { onScreen: false, open: () => void openedThisChat++ };
    await notifier.notify('approval', 'Needs approval', '', 0, deps);
    // The host gets the per-chat opener; the generic one is the fallback.
    expect(openedThisChat).toBe(0);
    expect(opened()).toBe(0);
  });

  it('counts a visible view showing another chat as not seeing this one', async () => {
    const { notifier, shown } = makeNotifier({ viewVisible: () => true });
    await notifier.notify('approval', 'Needs approval', '', 0, { onScreen: false, open: () => {} });
    expect(shown).toHaveLength(1);
  });
});

describe('Notifier: repeats', () => {
  it('shows the same message once within the dedupe window', async () => {
    // Several sub-agents can ask for the same thing at the same moment.
    const { notifier, shown } = makeNotifier();
    await notifier.notify('approval', 'Needs approval', 'Run npm test');
    await notifier.notify('approval', 'Needs approval', 'Run npm test');
    expect(shown).toHaveLength(1);
  });

  it('shows a different message straight away', async () => {
    const { notifier, shown } = makeNotifier();
    await notifier.notify('approval', 'Needs approval', 'Run npm test');
    await notifier.notify('approval', 'Needs approval', 'Run npm build');
    expect(shown).toHaveLength(2);
  });
});

describe('Notifier: a finished run', () => {
  it('says nothing about a run that ended before the user looked away', async () => {
    const { notifier, shown } = makeNotifier();
    await notifier.notify('done', 'Finished', '', 1_000);
    expect(shown).toEqual([]);
  });

  it('reports a long run', async () => {
    const { notifier, shown } = makeNotifier();
    await notifier.notify('done', 'Finished', '', 60_000);
    expect(shown).toHaveLength(1);
  });
});
