import { ApprovalSettings, isAutoApproved } from './approvalPolicy';
import { CommandRule, compileAnchoredPatterns } from './commandPolicy';
import type { Tool } from '../tools/Tool';
import type { MitramSettings } from '../storage/settings';

export interface AutoApprovalDeps {
  /** The settings this run started with. */
  settings: MitramSettings;
  /** The saved "Always allow" rules. Called per tool call, not once. */
  commandRules: () => CommandRule[];
  /** Full names of MCP tools whose server claims they change nothing. Called per tool call. */
  mcpReadOnlyTools: () => ReadonlySet<string> | undefined;
  /** The two settings that must be obeyed the moment they change. Called per tool call. */
  liveSettings: () => Pick<MitramSettings, 'agenticMode' | 'autoApproveAll'>;
  /** Tools the user allowed for the rest of this chat. Held by reference: it grows during the run. */
  alwaysAllowed: ReadonlySet<string>;
}

/**
 * Builds the "may this tool call run without asking?" test for one run.
 *
 * Three things here are read again on every call rather than captured when the run starts, and
 * each of them is a decision the user can make mid-run and expect to take effect at once:
 *
 *   - the saved "Always allow" rules, so approving a command applies to the rest of this run;
 *   - agentic mode and approve-everything, so turning either off stops the next call, not the
 *     next run;
 *   - which MCP tools are read-only, which changes when a server connects or drops.
 *
 * Capturing any of them would mean the user turns a safety setting off and the agent keeps going
 * as though it were on, which is the failure that matters here.
 *
 * Everything else comes from the run's own snapshot, so a setting changed mid-run cannot make one
 * run behave two different ways.
 */
export function createAutoApproval(deps: AutoApprovalDeps): (tool: Tool, input: unknown) => boolean {
  const { settings } = deps;
  // Compiled once: these patterns come from the run's snapshot, and carry no flags, so they hold
  // no match state between calls.
  const autoApproveCommands = compileAnchoredPatterns(settings.autoApproveCommands);

  return (tool: Tool, input: unknown) => {
    const live = deps.liveSettings();
    const approval: ApprovalSettings = {
      skipApprovalPrompts: settings.skipApprovalPrompts,
      autoApproveEdits: settings.autoApproveEdits,
      autoApproveSafeCommands: settings.autoApproveSafeCommands,
      autoApproveCommands,
      allowedCommands: deps.commandRules(),
      autoApproveMcpReads: settings.autoApproveMcpReads,
      mcpReadOnlyTools: deps.mcpReadOnlyTools(),
      agenticMode: live.agenticMode,
      autoApproveAll: live.autoApproveAll,
    };
    return isAutoApproved(tool.name, input, approval, deps.alwaysAllowed);
  };
}
