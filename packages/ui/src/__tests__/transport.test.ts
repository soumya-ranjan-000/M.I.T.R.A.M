import { describe, expect, it } from 'vitest';
import type { HostToWebview, WebviewToHost } from '@mitram/core/protocol';
import { createElectronTransport, createHostTransport, createTransport, type Bridge, type ElectronBridge } from '../transport';

/** A bridge that records what was sent and can push messages back. */
function fakeBridge() {
  const sent: WebviewToHost[] = [];
  const handlers = new Set<(message: HostToWebview) => void>();

  const bridge: Bridge = {
    post: (message) => void sent.push(message),
    listen(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };

  return {
    bridge,
    sent,
    get listeners() {
      return handlers.size;
    },
    emit(message: HostToWebview) {
      for (const handler of [...handlers]) handler(message);
    },
  };
}

describe('createTransport', () => {
  it('sends what it is given, unchanged', () => {
    const host = fakeBridge();
    createTransport(host.bridge).post({ type: 'ready' });
    expect(host.sent).toEqual([{ type: 'ready' }]);
  });

  it('delivers host messages to a subscriber', () => {
    const host = fakeBridge();
    const seen: HostToWebview[] = [];
    createTransport(host.bridge).subscribe((message) => void seen.push(message));

    host.emit({ type: 'statusNote', text: 'thinking' });
    expect(seen).toEqual([{ type: 'statusNote', text: 'thinking' }]);
  });

  it('stops delivering once unsubscribed', () => {
    // The UI subscribes per mount. A subscription that outlived its component would set state
    // on something no longer on screen, and would stack up on every reload.
    const host = fakeBridge();
    const seen: HostToWebview[] = [];
    const off = createTransport(host.bridge).subscribe((message) => void seen.push(message));

    off();
    host.emit({ type: 'statusNote', text: 'late' });
    expect(seen).toEqual([]);
    expect(host.listeners).toBe(0);
  });

  it('gives each subscriber its own messages and its own unsubscribe', () => {
    const host = fakeBridge();
    const transport = createTransport(host.bridge);
    const first: HostToWebview[] = [];
    const second: HostToWebview[] = [];
    const offFirst = transport.subscribe((m) => void first.push(m));
    transport.subscribe((m) => void second.push(m));

    offFirst();
    host.emit({ type: 'planReady' });
    expect(first).toEqual([]);
    expect(second).toEqual([{ type: 'planReady' }]);
  });
});

describe('createElectronTransport', () => {
  function fakeElectron() {
    const sent: WebviewToHost[] = [];
    const handlers = new Set<(message: HostToWebview) => void>();
    const bridge: ElectronBridge = {
      send: (message) => void sent.push(message),
      receive(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    };
    return { bridge, sent, handlers };
  }

  it('sends through the preload bridge', () => {
    const electron = fakeElectron();
    createElectronTransport(electron.bridge).post({ type: 'stop' });
    expect(electron.sent).toEqual([{ type: 'stop' }]);
  });

  it('receives through the preload bridge, and unsubscribes', () => {
    const electron = fakeElectron();
    const seen: HostToWebview[] = [];
    const off = createElectronTransport(electron.bridge).subscribe((m) => void seen.push(m));

    for (const handler of electron.handlers) handler({ type: 'planReady' });
    off();
    for (const handler of electron.handlers) handler({ type: 'streamEnd' });
    expect(seen).toEqual([{ type: 'planReady' }]);
  });

  it('throws when the preload did not run', () => {
    // Better than a transport that silently drops everything: that is a window where no button
    // does anything and nothing says why.
    expect(() => createElectronTransport(undefined)).toThrow(/preload/i);
  });
});

describe('createHostTransport', () => {
  it('uses the preload bridge when there is one', () => {
    // One bundle ships to both hosts, so the choice is made at runtime by asking what is there.
    const sent: WebviewToHost[] = [];
    const bridge: ElectronBridge = { send: (m) => void sent.push(m), receive: () => () => {} };

    createHostTransport(bridge).post({ type: 'ready' });
    expect(sent).toEqual([{ type: 'ready' }]);
  });

  it('falls back to the webview when there is no bridge', () => {
    // Without a bridge this must reach for `acquireVsCodeApi`, which does not exist under the
    // test runner. The throw is the proof it took the webview path rather than the Electron one,
    // which would have failed with a message about the preload instead.
    expect(() => createHostTransport(undefined)).toThrow(/acquireVsCodeApi/);
  });
});
