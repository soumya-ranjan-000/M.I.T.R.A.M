/**
 * The decisions that decide whether something unsafe happens, kept away from Electron.
 *
 * Nothing here imports `electron`, for two reasons. The first is testing: `require('electron')`
 * outside the Electron runtime returns the path of a binary rather than the API, so any module
 * that imports it cannot be loaded by the test runner at all. The second matters more — these
 * are the rules that decide whether a URL is handed to a browser or a file is deleted, and
 * rules worth getting right are worth testing. The Electron modules around this one are thin
 * enough to read in one sitting.
 */

/** Schemes that may be handed to the user's browser. */
const SAFE_SCHEMES = ['https:', 'http:', 'mailto:'];

/**
 * Whether a URL is safe to open outside the app.
 *
 * An allowlist rather than a denylist, because the dangerous schemes are the ones nobody thinks
 * of. `javascript:` hands execution back to whatever page supplied the link; `file:` opens
 * anything on disk, and this app renders Markdown from places we do not control — someone
 * else's README, a tool result, a model's own output. A scheme that is not named here is
 * refused rather than guessed at.
 */
export function isSafeExternal(url: string): boolean {
  try {
    return SAFE_SCHEMES.includes(new URL(url).protocol);
  } catch {
    // Not a URL at all. `new URL` throws on relative paths and on plain text.
    return false;
  }
}

/**
 * Whether a window may have a browser permission it asked for.
 *
 * Electron's default is to grant **everything** — with no handler installed, a page that calls
 * `getUserMedia` gets the microphone without a prompt, and the same goes for the camera, location
 * and notifications. This window renders Markdown from sources nobody here controls, so the
 * default is the wrong one: an XSS bug in rendered content would be a page that can listen.
 *
 * So: nothing, except the microphone — audio only, never video — and only while the host has
 * itself started a recording in that window. The UI uses no other permission; copying goes
 * through the host.
 */
export function permissionAllowed(permission: string, mediaTypes: readonly string[] | undefined, micAllowed: boolean): boolean {
  if (permission !== 'media' || !micAllowed) return false;
  // An empty list is a request that names nothing, which is not a request for audio.
  return !!mediaTypes && mediaTypes.length > 0 && mediaTypes.every((type) => type === 'audio');
}
