import { describe, expect, it } from 'vitest';
import { mcpDestructiveReason } from '@mitram/core/safety/mcpDestructive';

const pw = (tool: string) => `mcp__playwright__${tool}`;

describe('mcpDestructiveReason', () => {
  it('lets ordinary browser actions through, though Playwright marks them destructive', () => {
    for (const tool of ['browser_navigate', 'browser_click', 'browser_type', 'browser_hover', 'browser_snapshot', 'browser_fill_form', 'browser_press_key', 'browser_drop', 'browser_close', 'browser_tabs']) {
      expect(mcpDestructiveReason(pw(tool), { element: 'Add to cart button', url: 'https://shop.example' }), tool).toBeNull();
    }
  });

  it('asks before running code it is handed', () => {
    expect(mcpDestructiveReason(pw('browser_evaluate'), { function: '() => 1' })).toMatch(/runs code/);
    expect(mcpDestructiveReason(pw('browser_run_code_unsafe'), {})).toMatch(/runs code/);
  });

  it('asks before clicking something that deletes, pays or places an order', () => {
    expect(mcpDestructiveReason(pw('browser_click'), { element: 'Delete account button', ref: 'e12' })).toMatch(/Delete account/);
    expect(mcpDestructiveReason(pw('browser_click'), { element: 'Place order' })).toMatch(/Place order/);
    expect(mcpDestructiveReason(pw('browser_click'), { element: 'Pay now' })).not.toBeNull();
    // Typing those words is not clicking them.
    expect(mcpDestructiveReason(pw('browser_type'), { element: 'Search box', text: 'delete account' })).toBeNull();
  });

  it('asks when the tool name says it deletes, publishes, merges, sends or uploads', () => {
    expect(mcpDestructiveReason('mcp__github__delete_file', {})).toMatch(/"delete"/);
    expect(mcpDestructiveReason('mcp__github__merge_pull_request', {})).toMatch(/"merge"/);
    expect(mcpDestructiveReason('mcp__github__push_files', {})).toMatch(/"push"/);
    expect(mcpDestructiveReason('mcp__atlassian__deleteJiraIssue', {})).toMatch(/"delete"/);
    expect(mcpDestructiveReason('mcp__mail__sendEmail', {})).toMatch(/"send"/);
    expect(mcpDestructiveReason(pw('browser_file_upload'), { paths: ['/home/me/id.pdf'] })).toMatch(/"upload"/);
  });

  it('lets creating and editing through: those can be undone', () => {
    expect(mcpDestructiveReason('mcp__github__create_issue', { title: 'Remove the old flag' })).toBeNull();
    expect(mcpDestructiveReason('mcp__atlassian__editJiraIssue', { summary: 'x' })).toBeNull();
    expect(mcpDestructiveReason('mcp__github__search_code', { q: 'delete' })).toBeNull();
  });

  it('judges a query tool by its SQL', () => {
    expect(mcpDestructiveReason('mcp__postgres__query', { sql: 'SELECT * FROM users WHERE deleted_at IS NULL' })).toBeNull();
    expect(mcpDestructiveReason('mcp__postgres__query', { sql: 'drop table users' })).toMatch(/DROP/);
    expect(mcpDestructiveReason('mcp__db__execute_sql', { statement: "UPDATE users SET admin = true" })).toMatch(/UPDATE/);
  });

  it('never counts a tool the server marks read-only', () => {
    expect(mcpDestructiveReason('mcp__x__delete_preview', {}, new Set(['mcp__x__delete_preview']))).toBeNull();
  });

  it('reads only the tool part of the name, not the server id', () => {
    expect(mcpDestructiveReason('mcp__cleanup-delete__list_items', {})).toBeNull();
  });
});
