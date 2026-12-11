import { describe, expect, it } from 'vitest';
import { createAutoApproval, type AutoApprovalDeps } from '@mitram/core/safety/autoApproval';
import { readSettings } from '@mitram/core/storage/settings';
import type { CommandRule } from '@mitram/core/safety/commandPolicy';
import type { Tool } from '@mitram/core/tools/Tool';
import { fakeConfig } from './fakes/ports';

/**
 * Builds the "may this run without asking?" test for one run.
 *
 * The decisions themselves belong to `isAutoApproved`, which has its own tests. What is checked
 * here is the wiring: which inputs are captured when the run starts, and which are read again on
 * every call. Getting that wrong means a user turns a safety setting off and the agent keeps
 * going as though it were on.
 */
const tool = (name: string): Tool =>
  ({ name, description: '', inputSchema: { type: 'object' }, requiresApproval: true }) as unknown as Tool;

const EDIT = tool('edit_file');
const RUN = tool('run_command');
const MCP = tool('mcp__server__do_thing');

/** Real settings, built the way the app builds them, so these cannot drift from the real shape. */
const settings = (over: Record<string, unknown> = {}) => readSettings(fakeConfig(over));

function build(over: Partial<AutoApprovalDeps> = {}) {
  return createAutoApproval({
    settings: settings(),
    commandRules: () => [],
    mcpReadOnlyTools: () => undefined,
    liveSettings: () => ({ agenticMode: false, autoApproveAll: false }),
    alwaysAllowed: new Set<string>(),
    ...over,
  });
}

describe('createAutoApproval: what is read again on every call', () => {
  it('picks up a command rule saved during the run', () => {
    // "Always allow" must apply to the rest of this run, not only the next one.
    let rules: CommandRule[] = [];
    const approve = build({ commandRules: () => rules });

    expect(approve(RUN, { command: 'npm test' })).toBe(false);
    rules = [{ command: 'npm test', anyArgs: false }];
    expect(approve(RUN, { command: 'npm test' })).toBe(true);
  });

  it('stops approving the moment agentic mode is turned off', () => {
    // The failure that matters: the user switches it off and the agent carries on regardless.
    let live = { agenticMode: true, autoApproveAll: false };
    const approve = build({ liveSettings: () => live, mcpReadOnlyTools: () => new Set<string>() });

    expect(approve(MCP, {})).toBe(true);
    live = { agenticMode: false, autoApproveAll: false };
    expect(approve(MCP, {})).toBe(false);
  });

  it('stops approving the moment approve-everything is turned off', () => {
    let live = { agenticMode: false, autoApproveAll: true };
    const approve = build({ liveSettings: () => live });

    expect(approve(EDIT, { path: 'a.ts' })).toBe(true);
    live = { agenticMode: false, autoApproveAll: false };
    expect(approve(EDIT, { path: 'a.ts' })).toBe(false);
  });

  it('notices an MCP server connecting mid-run', () => {
    // Which tools are read-only changes when a server connects or drops.
    let readOnly = new Set<string>();
    const approve = build({
      settings: settings({ autoApproveMcpReads: true }),
      mcpReadOnlyTools: () => readOnly,
    });

    expect(approve(MCP, {})).toBe(false);
    readOnly = new Set(['mcp__server__do_thing']);
    expect(approve(MCP, {})).toBe(true);
  });

  it('picks up a tool the user allowed for the rest of the chat', () => {
    // Held by reference: the run adds to this set as the user answers prompts.
    const alwaysAllowed = new Set<string>();
    const approve = build({ alwaysAllowed });

    expect(approve(EDIT, { path: 'a.ts' })).toBe(false);
    alwaysAllowed.add('edit_file');
    expect(approve(EDIT, { path: 'a.ts' })).toBe(true);
  });
});

describe('createAutoApproval: what the run keeps from when it started', () => {
  it('uses the settings the run began with', () => {
    // One run must not behave two ways because a setting changed halfway through.
    const approve = build({ settings: settings({ autoApproveEdits: true }) });
    expect(approve(EDIT, { path: 'a.ts' })).toBe(true);
  });

  it('compiles the approved-command patterns once, and they keep matching', () => {
    // Compiled outside the per-call closure: a pattern with state would match only every other call.
    const approve = build({ settings: settings({ autoApproveCommands: ['npm (test|run build)'] }) });
    for (let i = 0; i < 5; i++) {
      expect(approve(RUN, { command: 'npm test' })).toBe(true);
      expect(approve(RUN, { command: 'npm run build' })).toBe(true);
    }
  });

  it('keeps patterns anchored to the whole command', () => {
    // Approving "npm test" must approve that command and nothing it is merely part of.
    const approve = build({ settings: settings({ autoApproveCommands: ['npm test'] }) });
    expect(approve(RUN, { command: 'npm test' })).toBe(true);
    // Neither of these contains shell syntax, so they reach the patterns: an unanchored pattern
    // would approve both, and the first is a way to run something as root without being asked.
    expect(approve(RUN, { command: 'sudo npm test' })).toBe(false);
    expect(approve(RUN, { command: 'npm test --coverage' })).toBe(false);
  });

  it('refuses anything with shell syntax before the patterns are even tried', () => {
    // Defence in depth: this is caught earlier than anchoring, by the shell-syntax check.
    const approve = build({ settings: settings({ autoApproveCommands: ['npm test'] }) });
    expect(approve(RUN, { command: 'npm test && rm -rf /' })).toBe(false);
  });
});

describe('createAutoApproval: the decision still belongs to the policy', () => {
  it('passes the tool name and input through unchanged', () => {
    const approve = build({ settings: settings({ autoApproveSafeCommands: true }) });
    expect(approve(RUN, { command: 'git status' })).toBe(true);
    expect(approve(RUN, { command: 'rm -rf /' })).toBe(false);
    // A command that is only whitespace has nothing to approve.
    expect(approve(RUN, { command: '   ' })).toBe(false);
  });

  it('does not extend the blanket skip-prompts setting to MCP tools', () => {
    // An MCP tool runs inside software that cannot be inspected, so it needs its own opt-in.
    const approve = build({ settings: settings({ skipApprovalPrompts: true }) });
    expect(approve(EDIT, { path: 'a.ts' })).toBe(true);
    expect(approve(MCP, {})).toBe(false);
  });

  it('still asks for a destructive MCP call in agentic mode', () => {
    const approve = build({
      liveSettings: () => ({ agenticMode: true, autoApproveAll: false }),
      mcpReadOnlyTools: () => new Set<string>(),
    });
    expect(approve(tool('mcp__files__delete_everything'), { confirm: true })).toBe(false);
  });
});
