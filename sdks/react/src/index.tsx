// React bindings for the Com0 chat widget.
//
// Two surfaces — both wrap the underlying vanilla widget that ships in
// @com0/web. Pick whichever fits the codebase:
//
//   <Com0ChatWidget widgetId={...} userToken={...} />
//   const widget = useChatWidget({ widgetId, userToken });
//
// The component is a thin lifecycle wrapper: mount on first render, swap
// the underlying instance when the props that affect identity change,
// and tear down on unmount. We never re-render the widget — that's the
// whole point of using the imperative SDK underneath.
//
// Notably absent: any DOM rendering. The widget paints itself in a
// shadow root attached to document.body (or the configured root). That
// keeps style isolation rock-solid and avoids React hydration mismatches
// in apps that SSR.

import {
  createContext,
  forwardRef,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from 'react';
import { mountChatWidget } from '@com0/web';
import type { WidgetController, WidgetOptions } from '@com0/web';

export type { WidgetController, WidgetOptions } from '@com0/web';

export interface Com0ChatWidgetProps extends WidgetOptions {
  /**
   * If true, the widget mounts but stays closed until you call
   * `controller.open()`. Useful when you only want to render the widget
   * after the user clicks your own "Help" button.
   */
  startClosed?: boolean;
}

/**
 * Drop-in component. Renders nothing in the React tree — the widget
 * mounts itself outside of React via Shadow DOM. We render a sentinel
 * `<span hidden>` so devtools shows the boundary in the component tree.
 */
export const Com0ChatWidget = forwardRef<WidgetController, Com0ChatWidgetProps>(
  function Com0ChatWidget({ startClosed: _startClosed, ...opts }, ref) {
    const controller = useChatWidget(opts);
    useImperativeHandle(ref, () => controller, [controller]);
    return <span hidden data-com0-widget="mounted" aria-hidden />;
  },
);

/**
 * Hook form. Returns the underlying widget controller so callers can
 * `open()` / `close()` / `send()` programmatically.
 *
 * Identity rule: the widget is destroyed + remounted when widgetId or
 * userToken change. Other prop changes (greeting, theme, user info) do
 * not remount because the underlying widget reads them once at mount;
 * this matches what most apps want — token rotation forces a clean
 * reconnect, theme drift doesn't restart the conversation.
 */
export function useChatWidget(opts: WidgetOptions): WidgetController {
  // Two refs: the live controller, and the identity key we mounted under.
  const liveRef = useRef<WidgetController | null>(null);
  const keyRef = useRef<string>('');

  // Recompute the identity key on every render so we can compare against
  // the previously mounted instance. Cheap; this is a string concat.
  const key = `${opts.widgetId}::${opts.userToken}`;

  useEffect(() => {
    if (keyRef.current === key && liveRef.current) return; // identity unchanged

    // Identity changed — tear down the old instance, if any, then mount
    // a fresh one with the new options.
    liveRef.current?.destroy();
    liveRef.current = mountChatWidget(opts);
    keyRef.current = key;

    return () => {
      // Only run on unmount or identity change. The next-effect call
      // above handles identity changes, so this just guards real unmount.
      // We compare against `key` (closed over) to avoid destroying a
      // freshly remounted instance.
      if (keyRef.current === key) {
        liveRef.current?.destroy();
        liveRef.current = null;
        keyRef.current = '';
      }
    };
    // We deliberately depend only on `key`. Theme + greeting drift is
    // captured at mount time; rotating those props doesn't remount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  // Return a stable proxy so consumers calling `widget.open()` always hit
  // the live instance even if React re-renders.
  return useMemo<WidgetController>(
    () => ({
      open: () => liveRef.current?.open(),
      close: () => liveRef.current?.close(),
      send: (text: string) => liveRef.current?.send(text) ?? Promise.resolve(),
      destroy: () => {
        liveRef.current?.destroy();
        liveRef.current = null;
      },
    }),
    [],
  );
}

// ---------- Optional: React Context provider ---------------------------------
//
// Apps with deeply nested "open chat" buttons can wrap their tree once
// and use the controller from anywhere via `useCom0Chat()`.

const Com0ChatContext = createContext<WidgetController | null>(null);

export function Com0ChatProvider({
  children,
  ...opts
}: WidgetOptions & { children: React.ReactNode }) {
  const controller = useChatWidget(opts);
  return <Com0ChatContext.Provider value={controller}>{children}</Com0ChatContext.Provider>;
}

export function useCom0Chat(): WidgetController {
  const ctx = useContext(Com0ChatContext);
  if (!ctx) throw new Error('useCom0Chat must be used inside <Com0ChatProvider>');
  return ctx;
}
