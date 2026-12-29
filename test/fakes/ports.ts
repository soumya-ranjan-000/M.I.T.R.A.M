// In-memory implementations of the core ports (packages/core/ports), for tests.
//
// These are the reference implementations of what a host must do: they are deliberately literal,
// so a test that passes here says something about a real host. Each exposes its backing data so
// a test can seed it or assert on what was written.
import type {
  ActiveEditorContext,
  ConfigPort,
  Disposable,
  EditorPort,
  InputOptions,
  KeyValuePort,
  PathsPort,
  PickItem,
  PromptsPort,
  SecretsPort,
  SystemPort,
} from '@mitram/core/ports';

export interface FakeSecrets extends SecretsPort {
  readonly data: Map<string, string>;
}

export function fakeSecrets(initial: Record<string, string> = {}): FakeSecrets {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: async (key) => data.get(key),
    store: async (key, value) => void data.set(key, value),
    delete: async (key) => void data.delete(key),
  };
}

export interface FakeKeyValue extends KeyValuePort {
  readonly data: Record<string, unknown>;
}

export function fakeKeyValue(initial: Record<string, unknown> = {}): FakeKeyValue {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: <T>(key: string) => data[key] as T | undefined,
    // undefined deletes, matching the port and vscode.Memento.update.
    set: async (key, value) => {
      if (value === undefined) delete data[key];
      else data[key] = value;
    },
  };
}

export interface FakeConfig extends ConfigPort {
  /** Replace a user-scope value and notify listeners, as changing a setting would. */
  setUser(key: string, value: unknown): void;
  /** Replace a project-scope value and notify listeners. */
  setProject(key: string, value: unknown): void;
  readonly written: Record<string, unknown>;
}

/**
 * Two scopes, as the real thing has. `get` resolves project over user; `getUser` ignores the
 * project scope entirely, which is the behaviour the security tests depend on.
 */
export function fakeConfig(user: Record<string, unknown> = {}, project: Record<string, unknown> = {}): FakeConfig {
  const userScope: Record<string, unknown> = { ...user };
  const projectScope: Record<string, unknown> = { ...project };
  const written: Record<string, unknown> = {};
  const listeners = new Set<() => void>();
  const fire = () => listeners.forEach((l) => l());

  return {
    written,
    get: <T>(key: string, fallback: T) => {
      if (key in projectScope) return projectScope[key] as T;
      if (key in userScope) return userScope[key] as T;
      return fallback;
    },
    getUser: <T>(key: string, fallback: T) => (key in userScope ? (userScope[key] as T) : fallback),
    update: async (key, value) => {
      userScope[key] = value;
      written[key] = value;
      fire();
    },
    onChange: (listener): Disposable => {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
    setUser: (key, value) => {
      userScope[key] = value;
      fire();
    },
    setProject: (key, value) => {
      projectScope[key] = value;
      fire();
    },
  };
}

export function fakePaths(over: Partial<Record<keyof PathsPort, string | undefined>> = {}): PathsPort {
  return {
    projectStorageDir: () => (over.projectStorageDir as string) ?? '/tmp/mitram-test/project',
    globalStorageDir: () => (over.globalStorageDir as string) ?? '/tmp/mitram-test/global',
    workspaceRoot: () => ('workspaceRoot' in over ? over.workspaceRoot : '/tmp/mitram-test/workspace'),
  };
}

export interface FakePromptsScript {
  /** Answers for `pick`, in order. A string matches a PickItem id; undefined dismisses. */
  picks?: (string | undefined)[];
  /** Answers for `input`, in order. */
  inputs?: (string | undefined)[];
  /** Answers for `confirm`, in order. Defaults to false. */
  confirms?: boolean[];
  /** Answers for `message`, in order: the action chosen, or undefined. */
  messages?: (string | undefined)[];
  /** Answers for `openFiles`, in order. */
  files?: (string[] | undefined)[];
}

export interface FakePrompts extends PromptsPort {
  /** Every call made, in order, for asserting on what the user was actually asked. */
  readonly calls: { kind: string; detail: unknown }[];
}

/**
 * Prompts driven by a script. Each call takes the next scripted answer for its kind; running out
 * means "dismissed", so a flow under test can never block or invent an answer.
 */
export function fakePrompts(script: FakePromptsScript = {}): FakePrompts {
  const picks = [...(script.picks ?? [])];
  const inputs = [...(script.inputs ?? [])];
  const confirms = [...(script.confirms ?? [])];
  const messages = [...(script.messages ?? [])];
  const files = [...(script.files ?? [])];
  const calls: { kind: string; detail: unknown }[] = [];

  return {
    calls,
    pick: async (items: PickItem[], options) => {
      calls.push({ kind: 'pick', detail: { items: items.map((i) => i.id), ...options } });
      const id = picks.shift();
      return id === undefined ? undefined : items.find((i) => i.id === id);
    },
    input: async (options: InputOptions) => {
      calls.push({ kind: 'input', detail: options });
      const value = inputs.shift();
      // Honour the flow's own validation, so a test cannot slip past a rule the UI enforces.
      if (value !== undefined && options.validate?.(value)) return undefined;
      return value;
    },
    confirm: async (message, options) => {
      calls.push({ kind: 'confirm', detail: { message, ...options } });
      return confirms.shift() ?? false;
    },
    message: async (kind, text, ...actions) => {
      calls.push({ kind: 'message', detail: { kind, text, actions } });
      return messages.shift();
    },
    openFiles: async (options) => {
      calls.push({ kind: 'openFiles', detail: options });
      return files.shift();
    },
  };
}

export interface FakeSystem extends SystemPort {
  readonly copied: string[];
  readonly opened: string[];
  readonly trashed: string[];
  focused: boolean;
  remote: boolean;
}

export function fakeSystem(over: { focused?: boolean; remote?: boolean; version?: string } = {}): FakeSystem {
  const state = {
    copied: [] as string[],
    opened: [] as string[],
    trashed: [] as string[],
    focused: over.focused ?? true,
    remote: over.remote ?? false,
  };
  return {
    ...state,
    get focused() {
      return state.focused;
    },
    set focused(value: boolean) {
      state.focused = value;
    },
    get remote() {
      return state.remote;
    },
    set remote(value: boolean) {
      state.remote = value;
    },
    copyText: async (text) => void state.copied.push(text),
    openExternal: async (url) => void state.opened.push(url),
    trash: async (abs) => void state.trashed.push(abs),
    isWindowFocused: () => state.focused,
    isRemote: () => state.remote,
    version: () => over.version ?? 'test',
  };
}

/** An editor host. Everything is optional on the port, so pass only what a test needs. */
export function fakeEditor(over: { active?: ActiveEditorContext; tabs?: string[] } = {}): EditorPort {
  const opened: { abs: string; line?: number }[] = [];
  return {
    activeContext: () => over.active,
    openTabs: () => over.tabs ?? [],
    openFile: async (abs, line) => void opened.push({ abs, line }),
  };
}
