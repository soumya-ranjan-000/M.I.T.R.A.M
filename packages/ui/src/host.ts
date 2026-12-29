/**
 * Whether this UI is a window of its own rather than a panel inside an editor.
 *
 * The Electron window's `index.html` puts `host-desktop` on `<body>`; the extension builds its
 * HTML in `ChatViewProvider.getHtml()` and has no way to carry it. So the answer is false in the
 * sidebar, and false under jsdom, which keeps every existing test describing the sidebar.
 *
 * Read at render time rather than captured in a module constant: tests mount components against
 * a body they set up themselves, and a constant would freeze whichever one happened to run first.
 *
 * This answers "which host is this", which is deliberately *not* what capabilities answer. A
 * capability says what a host can do, so a feature can appear wherever it works; layout is a
 * different question, and mixing the two would blur a distinction that has stayed clear.
 */
export function isDesktopHost(): boolean {
  return document.body.classList.contains('host-desktop');
}
