// VS Code implementations of the core ports (packages/core/ports).
//
// Thin on purpose: every one of these is a shape adapter over an API the editor already
// provides. Anything with a decision in it belongs in core, not here.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConfigPort, Disposable, EditorPort, KeyValuePort, PathsPort, PromptsPort, SecretsPort } from '@mitram/core/ports';

const SECTION = 'mitram';

/**
 * `vscode.SecretStorage` is already this interface, except that it returns `Thenable` where the
 * port returns `Promise`. Wrapping with `Promise.resolve` is the whole adapter.
 */
export function createSecretsPort(secrets: vscode.SecretStorage): SecretsPort {
  return {
    get: (key) => Promise.resolve(secrets.get(key)),
    store: (key, value) => Promise.resolve(secrets.store(key, value)),
    delete: (key) => Promise.resolve(secrets.delete(key)),
  };
}

/**
 * A `Memento` over the port's `get`/`set`.
 *
 * `Memento.update(key, undefined)` is how VS Code deletes a key, which is exactly what the port
 * specifies for `set(key, undefined)`, so the two line up without special handling.
 *
 * Pass `context.workspaceState` for per-project state (command rules, MCP trust) and
 * `context.globalState` for state shared by every project (the chosen model).
 */
export function createKeyValuePort(state: vscode.Memento): KeyValuePort {
  return {
    get: <T>(key: string) => state.get<T>(key),
    set: (key, value) => Promise.resolve(state.update(key, value)),
  };
}

/**
 * Settings, read fresh on every call.
 *
 * `getConfiguration` is called per read rather than held: a cached `WorkspaceConfiguration` keeps
 * the values it was built with, and `readSettings` depends on seeing a setting changed mid-run.
 *
 * The scopes map onto VS Code's like this:
 *   `get`     — the effective value, which is what a user editing any settings file expects.
 *   `getUser` — `inspect().globalValue`, falling back to the manifest default. Deliberately
 *               ignores workspace and folder scope, so a cloned repository cannot grant itself
 *               MCP servers or switch approvals off through `.vscode/settings.json`.
 *   `update`  — always `ConfigurationTarget.Global`, so M.I.T.R.A.M never writes to a project.
 */
export function createConfigPort(): ConfigPort {
  const read = () => vscode.workspace.getConfiguration(SECTION);
  return {
    get: <T>(key: string, fallback: T) => read().get<T>(key, fallback),
    getUser: <T>(key: string, fallback: T) => {
      const scoped = read().inspect<T>(key);
      return scoped?.globalValue ?? scoped?.defaultValue ?? fallback;
    },
    update: (key, value) => Promise.resolve(read().update(key, value, vscode.ConfigurationTarget.Global)),
    onChange: (listener) =>
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration(SECTION)) listener();
      }),
  };
}

/**
 * Where chats, per-chat change backups and browser profiles live.
 *
 * `storageUri` is unique per workspace, so two windows never share chat history. With no folder
 * open there is no `storageUri`, and those chats get their own bucket under global storage.
 * This layout is what already exists on users' machines: changing it would strand their chats.
 */
export function createPathsPort(context: vscode.ExtensionContext): PathsPort {
  return {
    projectStorageDir: () => context.storageUri?.fsPath ?? path.join(context.globalStorageUri.fsPath, 'no-workspace'),
    globalStorageDir: () => context.globalStorageUri.fsPath,
    workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
  };
}

/**
 * Questions asked natively, in the editor's own UI.
 *
 * `ignoreFocusOut` is set on every input: these prompts are the only way an MCP server's API key
 * is entered, and a click on another window must not throw away a half-typed one.
 *
 * Nothing here decides anything. Which question comes next, and what counts as a valid answer,
 * belong to the flow in core; this only renders them.
 */
export function createPromptsPort(): PromptsPort {
  return {
    async pick(items, options) {
      const picked = await vscode.window.showQuickPick(
        items.map((item) => ({ label: item.label, description: item.description, detail: item.detail, item })),
        { title: options?.title, placeHolder: options?.placeholder, matchOnDetail: true, ignoreFocusOut: true },
      );
      return picked?.item;
    },

    input(options) {
      return Promise.resolve(
        vscode.window.showInputBox({
          title: options.title,
          prompt: options.prompt,
          placeHolder: options.placeholder,
          value: options.value,
          password: options.password,
          ignoreFocusOut: true,
          // The port returns undefined for "fine"; VS Code wants null. Keeping the prompt open
          // on a bad value is the behaviour both sides mean.
          validateInput: options.validate ? (text) => options.validate!(text) ?? null : undefined,
        }),
      );
    },

    async confirm(message, options) {
      const confirm = options?.confirmLabel ?? 'OK';
      // Modal: a question that guards something destructive must not be missable in a corner.
      const show = options?.destructive ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      const answer = await show(message, { modal: true, detail: options?.detail }, confirm);
      return answer === confirm;
    },

    async message(kind, text, ...actions) {
      const show =
        kind === 'error' ? vscode.window.showErrorMessage : kind === 'warn' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
      return await show(text, ...actions);
    },

    async openFiles(options) {
      const picked = await vscode.window.showOpenDialog({
        title: options?.title,
        canSelectMany: options?.many ?? false,
        canSelectFolders: options?.folders ?? false,
        canSelectFiles: !options?.folders,
      });
      return picked?.map((uri) => uri.fsPath);
    },
  };
}

/**
 * The editor itself. Only `showDiff` for now; the rest of `EditorPort` is optional by design and
 * still lives in `ChatViewProvider`.
 *
 * What to compare, and what to call it, is decided in core (`core/diff/diffView.ts`). This turns
 * each side into something VS Code can open: a snapshot becomes a document served by
 * `ProposalContentProvider`, and a live side stays the real file on disk, so the user can edit in
 * the diff and have it stick.
 */
export function createEditorPort(proposals: {
  set(key: string, relPath: string, side: string, text: string): vscode.Uri;
}): EditorPort {
  return {
    async showDiff(view) {
      const side = (which: 'left' | 'right'): vscode.Uri => {
        const value = view[which];
        // A string is held by reference, so registering a snapshot costs an entry, not a copy.
        return value.kind === 'file' ? vscode.Uri.file(value.abs) : proposals.set(view.key, view.path, which, value.text);
      };
      await vscode.commands.executeCommand('vscode.diff', side('left'), side('right'), view.title);
    },
  };
}

/** `vscode.Disposable` already matches the port's `Disposable`; named for symmetry at call sites. */
export function toDisposable(disposable: vscode.Disposable): Disposable {
  return disposable;
}
