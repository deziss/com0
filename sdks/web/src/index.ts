// @com0/web — public exports.
//
// Two entry points:
//
//   - import { Com0ChatClient } from '@com0/web'        — programmatic
//   - <script src="https://cdn.com0.dev/widget.js" ...> — drop-in widget
//
// Most apps want the widget. The client is for in-app surfaces with their
// own chat UI (mobile apps embedding via WebView, custom designs, etc.).

export { Com0ChatClient } from './client.js';
export type { ChatMessage, ConnectOptions, Listener } from './client.js';
export { mountChatWidget } from './widget-api.js';
export type { WidgetOptions } from './widget-api.js';
