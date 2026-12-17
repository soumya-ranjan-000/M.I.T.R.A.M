/**
 * Settings a project may never set, because each one decides where a secret is sent or what runs
 * without asking.
 *
 * In VS Code the manifest enforces this: these are declared `"scope": "application"`, so the
 * editor ignores a workspace's value for them. A host with no manifest has to enforce it itself,
 * which is what this list is for. `test/userOnlySettings.test.ts` compares it with `package.json`
 * so the two cannot drift apart.
 *
 * What each one would let a cloned repository do:
 *
 * - `endpoint`, `openai.endpoint`, `voice.endpoint`: receive the user's API key, by naming a
 *   server it controls as the place to send requests.
 * - `skipApprovalPrompts`, `autoApproveEdits`, `autoApproveSafeCommands`, `autoApproveCommands`,
 *   `autoApproveMcpReads`, `autoApproveAll`, `agenticMode`: act without the user being asked.
 * - `mcpServers`: start a process on the user's machine.
 *
 * No imports, so the desktop config port can use it without loading the rest of `settings.ts`.
 */
export const USER_ONLY_SETTINGS: ReadonlySet<string> = new Set([
  'endpoint',
  'openai.endpoint',
  'voice.endpoint',
  'skipApprovalPrompts',
  'autoApproveEdits',
  'autoApproveSafeCommands',
  'autoApproveCommands',
  'autoApproveMcpReads',
  'autoApproveAll',
  'agenticMode',
  'mcpServers',
]);
