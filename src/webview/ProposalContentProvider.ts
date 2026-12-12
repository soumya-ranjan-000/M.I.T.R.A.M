import * as vscode from 'vscode';

/**
 * Serves one side of a diff whose text is a snapshot rather than a file on disk: a change not yet
 * applied, a file as it was before an edit, or a file since deleted.
 *
 * Which snapshots a diff needs is decided in core (`core/diff/diffView.ts`); this only holds them
 * for as long as the editor might ask for them.
 */
export class ProposalContentProvider implements vscode.TextDocumentContentProvider {
  static readonly scheme = 'mitram-proposed';

  private readonly contents = new Map<string, string>();
  private readonly byKey = new Map<string, string[]>();

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? '';
  }

  /**
   * Stores one side's text and returns the URI to diff against.
   *
   * `key` is what the snapshot belongs to — an approval, a tool call, a chat — so {@link clear}
   * can drop it again when that is over. Storing a string costs a reference, not a copy.
   */
  set(key: string, relPath: string, side: string, text: string): vscode.Uri {
    const uri = vscode.Uri.from({
      scheme: ProposalContentProvider.scheme,
      path: `/${relPath}`,
      query: `${key}-${side}`,
    });
    this.contents.set(uri.toString(), text);
    this.byKey.set(key, [...(this.byKey.get(key) ?? []), uri.toString()]);
    return uri;
  }

  clear(key: string): void {
    for (const uri of this.byKey.get(key) ?? []) this.contents.delete(uri);
    this.byKey.delete(key);
  }
}
