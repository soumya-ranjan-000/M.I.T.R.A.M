import React, { createContext, useContext, useEffect, useRef } from 'react';
import type { HostToWebview, WebviewToHost } from '@mitram/core/protocol';
import type { Transport } from './transport';

const TransportContext = createContext<Transport | null>(null);

export function TransportProvider({ transport, children }: { transport: Transport; children: React.ReactNode }) {
  return <TransportContext.Provider value={transport}>{children}</TransportContext.Provider>;
}

function useTransport(): Transport {
  const transport = useContext(TransportContext);
  // Failing loudly beats a component that silently sends nothing: without a provider every
  // button in the UI would be dead, with no clue why.
  if (!transport) throw new Error('No transport: wrap the app in <TransportProvider>.');
  return transport;
}

/** Sends a message to the host. Stable, so it is safe in a dependency list. */
export function usePost(): (message: WebviewToHost) => void {
  return useTransport().post;
}

/**
 * Listens for messages from the host for as long as the component is mounted.
 *
 * The handler is held in a ref and read on each message, so a handler that closes over changing
 * state stays current without the subscription being torn down and rebuilt on every render.
 */
export function useHostMessage(handler: (message: HostToWebview) => void): void {
  const transport = useTransport();
  const latest = useRef(handler);
  latest.current = handler;

  useEffect(() => transport.subscribe((message) => latest.current(message)), [transport]);
}
