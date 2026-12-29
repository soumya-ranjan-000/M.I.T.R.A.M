import React, { createContext, useContext } from 'react';
import type { Capabilities } from '@mitram/core/protocol';

/**
 * What the host can do, for the components that offer it.
 *
 * Context rather than props because the components that need this are deep in the tree —
 * `Markdown` renders a code block inside a message inside the transcript — and threading a flag
 * through every layer between would mean touching components that have no interest in it.
 *
 * The default is an empty object, not a throw. A missing provider is a real case here: it means
 * no host has said what it can do yet, and "offer nothing editor-specific" is exactly right for
 * that. `usePost` throws instead, and the difference is deliberate — without a transport every
 * button in the UI is dead and the user has no clue why, which is worth failing loudly for.
 */
const CapabilitiesContext = createContext<Capabilities>({});

export function CapabilitiesProvider({ value, children }: { value: Capabilities; children: React.ReactNode }) {
  return <CapabilitiesContext.Provider value={value}>{children}</CapabilitiesContext.Provider>;
}

/** What this host can do. Absent flags mean no. */
export function useCapabilities(): Capabilities {
  return useContext(CapabilitiesContext);
}
