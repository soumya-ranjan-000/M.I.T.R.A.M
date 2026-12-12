import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { TransportProvider } from './TransportContext';
import { createWebviewTransport } from './transport';
import './styles.css';

// The one place that knows which host this is. Everything below reaches the host through the
// transport, so the same renderer runs in a VS Code webview or an Electron window.
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <TransportProvider transport={createWebviewTransport()}>
      <App />
    </TransportProvider>
  </React.StrictMode>,
);
