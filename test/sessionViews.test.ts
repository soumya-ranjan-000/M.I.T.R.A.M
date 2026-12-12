import { describe, expect, it } from 'vitest';
import { SLOT_NOTE, buildTaskList } from '@mitram/core/session/taskList';
import { buildProcessList } from '@mitram/core/session/processList';
import { modelOptions, modelToStore } from '@mitram/core/session/modelChoice';
import { MAX_MENTION_RESULTS, rankFileMatches } from '@mitram/core/session/fileSearch';
import { splitAttachments } from '@mitram/core/agent/fileReaders';
import { newChatRun, type ChatRun } from '@mitram/core/session/runState';
import { newSession } from '@mitram/core/storage/sessions';
import { readSettings } from '@mitram/core/storage/settings';
import type { DisplayMessage } from '@mitram/core/protocol';
import type { ProcessInfo } from '@mitram/core/tools/processes';
import { fakeConfig } from './fakes/ports';

/** A chat run in whatever state the test needs. */
function run(over: Partial<ChatRun> & { title?: string } = {}): ChatRun {
  const session = newSession();
  session.title = over.title ?? 'Some chat';
  return { ...newChatRun(session), ...over, session: over.session ?? session };
}

/** A tool call still waiting for the user, which is what makes a run "waiting". */
const pendingTool: DisplayMessage = { role: 'tool', id: 't1', name: 'edit_file', summary: 'Edit a.ts', status: 'pending' };
const runningTool: DisplayMessage = { role: 'tool', id: 't1', name: 'read_file', summary: 'Read a.ts', status: 'running' };

describe('buildTaskList: which chats to show', () => {
  it('leaves out the chat already on screen', () => {
    // It is in front of the user; listing it as well reads as a second, parallel run.
    const current = run({ abort: new AbortController() });
    expect(buildTaskList([current], current.session)).toEqual([]);
  });

  it('leaves out a deleted chat even while its run winds down', () => {
    const chat = run({ abort: new AbortController(), deleted: true });
    expect(buildTaskList([chat], newSession())).toEqual([]);
  });

  it('shows another chat that is working', () => {
    const chat = run({ title: 'Other', abort: new AbortController(), startedAt: 1234 });
    chat.session.display = [runningTool];
    const [task] = buildTaskList([chat], newSession());

    expect(task.status).toBe('working');
    expect(task.title).toBe('Other');
    expect(task.since).toBe(1234);
    expect(task.id).toBe(chat.session.id);
  });

  it('says a chat is waiting when it is blocked on the user', () => {
    // A blocked run must not show a "working" animation: nothing moves until the user answers.
    const chat = run({ abort: new AbortController() });
    chat.session.display = [pendingTool];
    expect(buildTaskList([chat], newSession())[0].status).toBe('waiting');
  });

  it('says why a run has not started yet', () => {
    const chat = run({ abort: new AbortController(), queuedForSlot: true });
    chat.session.display = [runningTool];
    const [task] = buildTaskList([chat], newSession());

    expect(task.status).toBe('queued');
    expect(task.label).toBe(SLOT_NOTE);
  });

  it('reports a live run from what it is doing, not from how the last one ended', () => {
    // `ended` describes the previous run. Preferring it would show "Finished" for a chat that
    // is working again right now.
    const chat = run({ abort: new AbortController(), unread: true, ended: { kind: 'done' } });
    chat.session.display = [runningTool];
    expect(buildTaskList([chat], newSession())[0].status).toBe('working');
  });
});

describe('buildTaskList: how a finished chat is reported', () => {
  const finished = (ended: ChatRun['ended'], over: Partial<ChatRun> = {}) => run({ unread: true, ended, ...over });

  it('shows what went wrong', () => {
    const [task] = buildTaskList([finished({ kind: 'error', message: 'No API key set.', needsSetup: true })], newSession());
    expect(task.status).toBe('error');
    expect(task.label).toBe('No API key set.');
  });

  it('says a paused chat needs opening', () => {
    const [task] = buildTaskList([finished({ kind: 'paused', reason: 'steps', steps: 30 })], newSession());
    expect(task.status).toBe('paused');
    expect(task.label).toContain('open the chat');
  });

  it('tells a finished plan from finished work', () => {
    expect(buildTaskList([finished({ kind: 'done' }, { plan: true })], newSession())[0].label).toBe('Plan ready');
    expect(buildTaskList([finished({ kind: 'done' })], newSession())[0].label).toBe('Finished');
  });

  it('drops a result once it has been read', () => {
    // This is what makes the list drain as the user looks at each one, rather than growing for
    // the rest of the session.
    const read = run({ unread: false, ended: { kind: 'done' } });
    expect(buildTaskList([read], newSession())).toEqual([]);
  });

  it('shows nothing for a chat that has neither run nor finished', () => {
    expect(buildTaskList([run()], newSession())).toEqual([]);
  });
});

describe('buildProcessList', () => {
  const proc = (over: Partial<ProcessInfo> = {}): ProcessInfo => ({
    id: 'p1',
    command: 'npm test',
    cwd: '/repo',
    owner: 'chat-1',
    status: 'running',
    exitCode: null,
    startedAt: 10,
    ...over,
  });

  it('marks the processes this chat started', () => {
    // Stopping another chat's process is not the harmless act it looks like, so say whose it is.
    const list = buildProcessList([proc({ owner: 'chat-1' }), proc({ id: 'p2', owner: 'chat-2' })], { id: 'chat-1', title: 'Mine' }, () => 'Other');
    expect(list.map((p) => p.mine)).toEqual([true, false]);
  });

  it('names the chat that started each one', () => {
    const list = buildProcessList([proc({ owner: 'chat-2' })], { id: 'chat-1', title: 'Mine' }, (owner) => (owner === 'chat-2' ? 'Their chat' : undefined));
    expect(list[0].chat).toBe('Their chat');
  });

  it('falls back to the open chat\u2019s own title when it is not saved yet', () => {
    // A new chat has a title on screen but no entry in the store, and must not read as deleted.
    const list = buildProcessList([proc({ owner: 'chat-1' })], { id: 'chat-1', title: 'Untitled work' }, () => undefined);
    expect(list[0].chat).toBe('Untitled work');
  });

  it('says so when the chat that started it is gone', () => {
    const list = buildProcessList([proc({ owner: 'chat-9' })], { id: 'chat-1', title: 'Mine' }, () => undefined);
    expect(list[0].chat).toBe('a deleted chat');
  });

  it('carries through what the panel needs to show', () => {
    const list = buildProcessList([proc({ status: 'exited', exitCode: 1, endedAt: 99 })], { id: 'chat-1', title: 'Mine' }, () => 'c');
    expect(list[0]).toMatchObject({ id: 'p1', command: 'npm test', status: 'exited', exitCode: 1, startedAt: 10, endedAt: 99 });
  });
});

describe('modelOptions', () => {
  const settings = (over: Record<string, unknown> = {}) => readSettings(fakeConfig(over));

  it('offers the model in use first', () => {
    // It is often not the settings one, and would otherwise be buried among similar names.
    const options = modelOptions(settings({ model: 'from-settings', models: ['a', 'b'] }), 'in-use');
    expect(options[0].name).toBe('in-use');
    expect(options[1].name).toBe('from-settings');
  });

  it('offers each name once', () => {
    // The same name in both lists would otherwise look like two different models.
    const options = modelOptions(settings({ model: 'gpt-4o', models: ['gpt-4o'], 'openai.models': ['gpt-4o'] }), 'gpt-4o');
    expect(options.map((o) => o.name)).toEqual(['gpt-4o']);
  });

  it('leaves out names that are not set', () => {
    const options = modelOptions(settings({ model: '', models: [] }), 'only-one');
    expect(options.map((o) => o.name)).toEqual(['only-one']);
  });

  it('says why each one is in the list', () => {
    const options = modelOptions(settings({ model: 'settings-model', models: ['extra'] }), 'current-model');
    expect(options.find((o) => o.name === 'current-model')?.note).toBe('current');
    expect(options.find((o) => o.name === 'settings-model')?.note).toBe('from settings');
    expect(options.find((o) => o.name === 'extra')?.note).toBe('');
  });

  it('says which models talk to the OpenAI endpoint', () => {
    const config = settings({ endpoint: 'https://azure.example.com', 'openai.endpoint': 'https://api.openai.com', 'openai.models': ['gpt-4o'], models: ['claude'] });
    const options = modelOptions(config, 'claude');
    expect(options.find((o) => o.name === 'gpt-4o')?.note).toBe('OpenAI endpoint');
    expect(options.find((o) => o.name === 'claude')?.note).toBe('current');
  });
});

describe('modelToStore', () => {
  it('stores nothing when the choice matches the setting', () => {
    // Storing it would pin this window to today's value, so a later change to the setting would
    // silently stop taking effect.
    expect(modelToStore(readSettings(fakeConfig({ model: 'a' })), 'a')).toBeUndefined();
  });

  it('stores a choice that differs from the setting', () => {
    expect(modelToStore(readSettings(fakeConfig({ model: 'a' })), 'b')).toBe('b');
  });
});

describe('rankFileMatches', () => {
  it('prefers a match in the name over one in the folder', () => {
    // People type the file's name, not its folder.
    //
    // The folder match is deliberately the *shorter* path here. With a shorter name-match the
    // length tie-break would pick the right file on its own, and this would pass even if the
    // ranking ignored the distinction entirely.
    const ranked = rankFileMatches(['src/index/a.ts', 'lib/my-index-file.ts'], 'index');
    expect(ranked[0]).toBe('lib/my-index-file.ts');
  });

  it('prefers a name that starts with what was typed', () => {
    // Again the weaker match is the shorter path, so only the ranking can put these in order.
    const ranked = rankFileMatches(['src/my-app.ts', 'src/app-component.ts'], 'app');
    expect(ranked[0]).toBe('src/app-component.ts');
  });

  it('prefers the nearer file when matches are equally good', () => {
    const ranked = rankFileMatches(['src/vendor/generated/app.ts', 'src/app.ts'], 'app.ts');
    expect(ranked[0]).toBe('src/app.ts');
  });

  it('ignores case on both sides', () => {
    expect(rankFileMatches(['src/README.md'], 'readme')).toEqual(['src/README.md']);
    expect(rankFileMatches(['src/readme.md'], 'README')).toEqual(['src/readme.md']);
  });

  it('leaves out files that do not match at all', () => {
    expect(rankFileMatches(['src/a.ts', 'src/b.ts'], 'zzz')).toEqual([]);
  });

  it('offers no more than a menu\u2019s worth', () => {
    const many = Array.from({ length: 50 }, (_, i) => `src/app${i}.ts`);
    expect(rankFileMatches(many, 'app')).toHaveLength(MAX_MENTION_RESULTS);
  });

  it('matches everything when nothing has been typed yet', () => {
    expect(rankFileMatches(['src/a.ts', 'src/b.ts'], '')).toEqual(['src/a.ts', 'src/b.ts']);
  });
});

describe('splitAttachments', () => {
  const image = { name: 'a.png', mediaType: 'image/png' as const, data: 'xxx' };
  const file = { id: '1', name: 'a.txt', kind: 'text' as const, data: 'hello', bytes: 5, detail: '1 line', truncated: false };

  it('keeps the three kinds apart', () => {
    const split = splitAttachments([
      { kind: 'image', image },
      { kind: 'file', file },
      { kind: 'error', reason: 'b.bin could not be read' },
    ]);
    expect(split.images).toEqual([image]);
    expect(split.files).toEqual([file]);
    expect(split.skipped).toEqual(['b.bin could not be read']);
  });

  it('reports what was left out even when the rest worked', () => {
    // A file the user picked and did not get is worth a word.
    const split = splitAttachments([
      { kind: 'file', file },
      { kind: 'error', reason: 'big.zip is larger than 50 MB' },
    ]);
    expect(split.files).toHaveLength(1);
    expect(split.skipped).toEqual(['big.zip is larger than 50 MB']);
  });

  it('keeps the order things were read in', () => {
    const second = { ...file, id: '2', name: 'b.txt' };
    const split = splitAttachments([
      { kind: 'file', file },
      { kind: 'file', file: second },
    ]);
    expect(split.files.map((f) => f.name)).toEqual(['a.txt', 'b.txt']);
  });

  it('gives empty lists for nothing at all', () => {
    expect(splitAttachments([])).toEqual({ images: [], files: [], skipped: [] });
  });
});
