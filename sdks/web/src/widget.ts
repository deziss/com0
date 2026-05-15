// IIFE bundle entry. Customers paste this into their HTML:
//
//   <script src="https://cdn.com0.dev/widget.js" defer
//           data-widget-id="wgt_..."
//           data-user-token="<short-lived JWT from your server>"></script>
//
// We auto-init from the script tag's data-* attributes. The bundle exposes
// `window.com0Chat = { init, mount }` for apps that prefer to control
// timing manually (e.g. only mount after the user logs in).

import { mountChatWidget, type WidgetController, type WidgetOptions } from './widget-api.js';

interface BootData {
  widgetId: string;
  userToken: string;
  apiBase?: string;
  realtimeUrl?: string;
  greeting?: string;
}

let active: WidgetController | null = null;

function init(opts: BootData): WidgetController {
  if (active) return active;
  const merged: WidgetOptions = {
    widgetId: opts.widgetId,
    userToken: opts.userToken,
    apiBase: opts.apiBase,
    realtimeUrl: opts.realtimeUrl,
    greeting: opts.greeting,
  };
  active = mountChatWidget(merged);
  return active;
}

function destroy(): void {
  active?.destroy();
  active = null;
}

// Auto-init from the script tag we were loaded by.
function autoBoot() {
  if (typeof document === 'undefined') return;
  const scripts = document.querySelectorAll<HTMLScriptElement>('script[data-widget-id]');
  if (scripts.length === 0) return;
  const last = scripts[scripts.length - 1];
  const widgetId = last?.dataset.widgetId;
  const userToken = last?.dataset.userToken;
  if (!widgetId || !userToken) return;
  init({
    widgetId,
    userToken,
    apiBase: last?.dataset.apiBase,
    realtimeUrl: last?.dataset.realtimeUrl,
    greeting: last?.dataset.greeting,
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', autoBoot, { once: true });
} else {
  autoBoot();
}

// Public surface — typed enough for IDE autocomplete via the package's
// declaration files; the IIFE format strips types from the runtime bundle.
const com0Chat = { init, destroy };
export default com0Chat;
export { init, destroy };
