// VS Code implementations of the core ports (packages/core/ports).
//
// Thin on purpose: every one of these is a shape adapter over an API the editor already
// provides. Anything with a decision in it belongs in core, not here.
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { ConfigPort, Disposable, KeyValuePort, PathsPort, SecretsPort } from '@mitram/core/ports';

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

/** `vscode.Disposable` already matches the port's `Disposable`; named for symmetry at call sites. */
export function toDisposable(disposable: vscode.Disposable): Disposable {
  return disposable;
}
