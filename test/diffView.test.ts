import { describe, expect, it } from 'vitest';
import { chatChangeView, loggedChangeView, proposedChangeView } from '@mitram/core/diff/diffView';

/**
 * What to compare, and what to call it, for each of the three diffs M.I.T.R.A.M can open.
 *
 * The rule that matters most here is which side is the *live file* and which is a *snapshot*.
 * Getting it wrong does not crash: it shows a diff that is quietly wrong, or takes away the
 * user's ability to edit in it. Both failures are easy to ship and hard to notice.
 */
describe('proposedChangeView: a change a tool is asking to make', () => {
  const change = { path: 'src/a.ts', abs: '/repo/src/a.ts', before: 'old', after: 'new' };

  it('compares the live file against the proposed text', () => {
    const view = proposedChangeView(change, 'call-1');
    // Live, so the preview keeps up with anything the user changes while they decide.
    expect(view.left).toEqual({ kind: 'file', abs: '/repo/src/a.ts' });
    expect(view.right).toEqual({ kind: 'text', text: 'new' });
  });

  it('shows an empty left side for a file that does not exist yet', () => {
    // Pointing at a path that is not there would make the editor show nothing, or complain.
    const view = proposedChangeView({ ...change, before: null }, 'call-1');
    expect(view.left).toEqual({ kind: 'text', text: '' });
  });

  it('belongs to the approval, so the preview can be dropped when it settles', () => {
    expect(proposedChangeView(change, 'call-1').key).toBe('call-1');
  });

  it('says what it is', () => {
    expect(proposedChangeView(change, 'call-1').title).toBe('src/a.ts (proposed change)');
    expect(proposedChangeView(change, 'call-1').path).toBe('src/a.ts');
  });
});

describe('loggedChangeView: what a finished call changed', () => {
  const change = { path: 'src/a.ts', abs: '/repo/src/a.ts', before: 'old', after: 'new' };

  it('compares two snapshots, so a later edit cannot change what it shows', () => {
    // Both sides are from when the call ran. A live side would make the diff drift as the file
    // is edited, and stop showing what the call actually did.
    const view = loggedChangeView(change, 'call-1');
    expect(view.left).toEqual({ kind: 'text', text: 'old' });
    expect(view.right).toEqual({ kind: 'text', text: 'new' });
  });

  it('treats a created file as having been empty', () => {
    const view = loggedChangeView({ ...change, before: null }, 'call-1');
    expect(view.left).toEqual({ kind: 'text', text: '' });
    expect(view.title).toBe('src/a.ts (new file)');
  });

  it('says who changed it when the file already existed', () => {
    expect(loggedChangeView(change, 'call-1').title).toBe('src/a.ts (changed by M.I.T.R.A.M)');
  });

  it('belongs to the call that made it', () => {
    expect(loggedChangeView(change, 'call-1').key).toBe('call-1');
  });
});

describe('chatChangeView: everything one chat changed in a file', () => {
  const base = { path: 'src/a.ts', abs: '/repo/src/a.ts', chatId: 'chat-7' };

  it('puts the live file on the right, so the user can edit in the diff', () => {
    // This is the rule the earlier two-strings port signature could not express. With both
    // sides as text the diff still looks right, but edits in it go nowhere.
    const view = chatChangeView({ ...base, original: 'before the chat', exists: true });
    expect(view.right).toEqual({ kind: 'file', abs: '/repo/src/a.ts' });
  });

  it('keeps the pre-chat content as a snapshot', () => {
    // It exists nowhere on disk any more, so a file reference would show the current content on
    // both sides and report that nothing had changed.
    const view = chatChangeView({ ...base, original: 'before the chat', exists: true });
    expect(view.left).toEqual({ kind: 'text', text: 'before the chat' });
  });

  it('shows an empty right side for a file the chat deleted', () => {
    const view = chatChangeView({ ...base, original: 'gone now', exists: false });
    expect(view.right).toEqual({ kind: 'text', text: '' });
    expect(view.title).toBe('src/a.ts (deleted in this chat)');
  });

  it('distinguishes a file the chat created from one it emptied', () => {
    // `null` means the chat created it; an empty string means it existed and was emptied. The
    // two read very differently to someone reviewing what happened.
    const created = chatChangeView({ ...base, original: null, exists: true });
    const emptied = chatChangeView({ ...base, original: '', exists: true });
    expect(created.title).toBe('src/a.ts (created in this chat)');
    expect(emptied.title).toBe('src/a.ts (changes in this chat)');
    // Both show an empty left side; only the wording tells them apart.
    expect(created.left).toEqual({ kind: 'text', text: '' });
    expect(emptied.left).toEqual({ kind: 'text', text: '' });
  });

  it('calls a created file created even if it has since been deleted', () => {
    const view = chatChangeView({ ...base, original: null, exists: false });
    expect(view.title).toBe('src/a.ts (created in this chat)');
  });

  it('belongs to the chat, not to any one call', () => {
    // These stay useful for as long as the chat does, so they outlive the calls that made them.
    expect(chatChangeView({ ...base, original: 'x', exists: true }).key).toBe('chat-chat-7');
  });
});

describe('every view', () => {
  const views = [
    proposedChangeView({ path: 'a.ts', abs: '/repo/a.ts', before: 'x', after: 'y' }, 'k'),
    loggedChangeView({ path: 'a.ts', abs: '/repo/a.ts', before: 'x', after: 'y' }, 'k'),
    chatChangeView({ path: 'a.ts', abs: '/repo/a.ts', original: 'x', exists: true, chatId: 'k' }),
  ];

  it('names the file it is about', () => {
    for (const view of views) {
      expect(view.path).toBe('a.ts');
      expect(view.title).toContain('a.ts');
    }
  });

  it('has something to show on both sides', () => {
    for (const view of views) {
      for (const side of [view.left, view.right]) {
        expect(side.kind === 'file' ? side.abs : side.text).toBeDefined();
      }
    }
  });

  it('never points a side at a file without an absolute path', () => {
    // A relative path would resolve against wherever the host happens to be running.
    for (const view of views) {
      for (const side of [view.left, view.right]) {
        if (side.kind === 'file') expect(side.abs.startsWith('/')).toBe(true);
      }
    }
  });
});
