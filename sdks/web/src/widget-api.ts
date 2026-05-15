// Programmatic widget API. Used by both the standalone widget bundle (which
// exposes `com0Chat.init({...})` on the window) and by apps that import the
// widget directly into their own bundle.
//
// Why split this from widget.ts: the IIFE bundle (widget.ts) is a tiny
// shim that calls into this same code, but it auto-reads its config from
// data-* attributes on the script tag. That keeps the "paste this script"
// integration path < 30 lines while reusing the real implementation.

import { Com0ChatClient } from './client.js';
import { renderWidget, type WidgetHandle, type WidgetTheme } from './widget-ui.js';

export interface WidgetOptions {
  widgetId: string;
  /** JWT for the end user — minted by *your* server. */
  userToken: string;
  /** Override for self-host. */
  realtimeUrl?: string;
  apiBase?: string;
  /** Preferred locale. Defaults to navigator.language. */
  locale?: string;
  /** Greeting shown on first open. */
  greeting?: string;
  /** Pre-fill known user info — saves a round trip. */
  user?: {
    name?: string;
    email?: string;
    avatarUrl?: string;
  };
  /** Tenant brand override. Falls back to defaults shipped in widget-ui. */
  theme?: Partial<WidgetTheme>;
  /** Where to attach. Defaults to document.body. */
  root?: HTMLElement;
}

export interface WidgetController {
  open(): void;
  close(): void;
  send(text: string): Promise<void>;
  destroy(): void;
}

/**
 * Mount the chat widget. Returns a controller for programmatic open/close
 * (e.g. opening it from a "Help" button in the customer's own app).
 */
export function mountChatWidget(opts: WidgetOptions): WidgetController {
  if (!opts.widgetId) throw new Error('com0: widgetId required');
  if (!opts.userToken) throw new Error('com0: userToken required');

  const client = new Com0ChatClient({
    widgetId: opts.widgetId,
    userToken: opts.userToken,
    realtimeUrl: opts.realtimeUrl,
    apiBase: opts.apiBase,
  });

  const handle: WidgetHandle = renderWidget({
    root: opts.root ?? document.body,
    greeting: opts.greeting,
    user: opts.user,
    theme: opts.theme,
    onSend: async (text) => {
      await client.send(text);
    },
  });

  const offMessage = client.on('message', (m) => {
    handle.appendMessage(m);
  });
  const offOpen = client.on('open', () => {
    void client.history({ limit: 50 }).then((items) => handle.replaceHistory(items));
  });
  const offError = client.on('error', (err) => {
    handle.showSystemMessage(err.message);
  });

  client.connect();

  return {
    open: () => handle.open(),
    close: () => handle.close(),
    send: (text) => client.send(text).then(() => undefined),
    destroy: () => {
      offMessage();
      offOpen();
      offError();
      client.disconnect();
      handle.destroy();
    },
  };
}
