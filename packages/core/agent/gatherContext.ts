import * as fs from 'node:fs/promises';
import { resolveInWorkspace } from '../safety/workspaceGuard';
import { ContextPart, truncate } from './ContextBuilder';
import type { ActiveEditorContext } from '../ports';

const MAX_FILE_CHARS = 60_000;

/**
 * The file parts of a message: what the user is looking at, plus anything they @-mentioned.
 *
 * `active` is what the host says is in front of the user, already resolved to a
 * workspace-relative path; a host with no editor passes undefined and only mentions are read.
 */
export async function gatherContext(options: {
  includeActive: boolean;
  active: ActiveEditorContext | undefined;
  mentions: string[];
  root: string | undefined;
}): Promise<ContextPart[]> {
  const parts: ContextPart[] = [];
  const seen = new Set<string>();
  const { root, active } = options;

  if (options.includeActive && active) {
    const relPath = active.path;
    if (active.selection) {
      parts.push({
        kind: 'selection',
        path: relPath,
        startLine: active.selection.startLine,
        endLine: active.selection.endLine,
        text: active.selection.text,
      });
    } else {
      const { text, truncated } = truncate(active.text, MAX_FILE_CHARS);
      parts.push({ kind: 'file', path: relPath, text, truncated });
    }
    seen.add(relPath);
  }

  if (root) {
    for (const mention of options.mentions) {
      if (seen.has(mention)) continue;
      const abs = await resolveInWorkspace(root, mention);
      if (!abs) continue;
      try {
        const { text, truncated } = truncate(await fs.readFile(abs, 'utf8'), MAX_FILE_CHARS);
        parts.push({ kind: 'file', path: mention, text, truncated });
        seen.add(mention);
      } catch {
        // Unreadable or missing file: skip silently, the model just won't see it.
      }
    }
  }
  return parts;
}
