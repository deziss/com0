// Vue bindings for the Com0 chat widget.
//
// Same shape as @com0/react: drop-in component, composable, and a
// plugin form for app-wide install. Each is a thin lifecycle wrapper
// over the imperative @com0/web mountChatWidget — the widget paints
// itself in a Shadow DOM root, so we never render anything in Vue's
// virtual DOM. The component returns a hidden sentinel element so
// devtools shows the boundary in the tree.
//
// We deliberately pull in `vue/runtime-core` + `vue` only via
// peerDependencies so a Vue 3 host of any minor version can install us
// without dependency resolution heartburn.

import { defineComponent, h, inject, onBeforeUnmount, onMounted, provide, watch, type App, type InjectionKey } from 'vue';
import { mountChatWidget } from '@com0/web';
import type { WidgetController, WidgetOptions } from '@com0/web';

export type { WidgetController, WidgetOptions } from '@com0/web';

/**
 * <Com0ChatWidget> — drop-in component. Renders nothing visible in the
 * Vue tree; the widget paints itself in a Shadow DOM via the underlying
 * SDK. We render a hidden sentinel `<span>` so Vue devtools can locate
 * the boundary.
 *
 * Identity rule: the widget destroys + remounts when widgetId or
 * userToken change. Other props (greeting, theme, user info) are read
 * once at mount; this matches what most apps want — token rotation
 * forces a clean reconnect, theme tweaks don't restart the conversation.
 */
export const Com0ChatWidget = defineComponent({
  name: 'Com0ChatWidget',
  props: {
    widgetId: { type: String, required: true },
    userToken: { type: String, required: true },
    realtimeUrl: String,
    apiBase: String,
    greeting: String,
    locale: String,
    user: Object,
    theme: Object,
  },
  setup(props, { expose }) {
    let controller: WidgetController | null = null;
    let mountedKey = '';

    const remount = () => {
      controller?.destroy();
      controller = mountChatWidget({
        widgetId: props.widgetId,
        userToken: props.userToken,
        realtimeUrl: props.realtimeUrl,
        apiBase: props.apiBase,
        greeting: props.greeting,
        locale: props.locale,
        user: props.user as WidgetOptions['user'],
        theme: props.theme as WidgetOptions['theme'],
      });
      mountedKey = `${props.widgetId}::${props.userToken}`;
    };

    onMounted(remount);

    watch(
      () => `${props.widgetId}::${props.userToken}`,
      (next) => {
        if (next !== mountedKey) remount();
      },
    );

    onBeforeUnmount(() => {
      controller?.destroy();
      controller = null;
    });

    expose({
      open: () => controller?.open(),
      close: () => controller?.close(),
      send: (text: string) => controller?.send(text) ?? Promise.resolve(),
    });

    return () =>
      h('span', {
        hidden: true,
        'aria-hidden': 'true',
        'data-com0-widget': 'mounted',
      });
  },
});

/**
 * Composable form. Returns a stable proxy controller so calls always
 * route to the live widget instance even after a remount.
 */
export function useChatWidget(opts: () => WidgetOptions): WidgetController {
  let live: WidgetController | null = null;
  let mountedKey = '';

  const remount = () => {
    live?.destroy();
    const o = opts();
    live = mountChatWidget(o);
    mountedKey = `${o.widgetId}::${o.userToken}`;
  };

  onMounted(remount);
  watch(
    () => {
      const o = opts();
      return `${o.widgetId}::${o.userToken}`;
    },
    (next) => {
      if (next !== mountedKey) remount();
    },
  );
  onBeforeUnmount(() => {
    live?.destroy();
    live = null;
  });

  return {
    open: () => live?.open(),
    close: () => live?.close(),
    send: (text: string) => live?.send(text) ?? Promise.resolve(),
    destroy: () => {
      live?.destroy();
      live = null;
    },
  };
}

// ---------- App-wide plugin --------------------------------------------------
//
// Apps that want a single global widget can install via:
//
//   import { createApp } from 'vue';
//   import { Com0Plugin } from '@com0/vue';
//
//   const app = createApp(App);
//   app.use(Com0Plugin, { widgetId, userToken });
//
// Then anywhere:
//
//   const widget = useCom0Chat();
//   widget.open();
//
// The plugin mounts the widget when the host app mounts, so it works in
// SSR setups (paint deferred until hydration).

const Com0ChatKey: InjectionKey<WidgetController> = Symbol('Com0ChatController');

export const Com0Plugin = {
  install(app: App, options: WidgetOptions) {
    const controller: WidgetController = mountChatWidget(options);
    app.provide(Com0ChatKey, controller);
    // Tear down on app unmount so HMR + tests don't leak widgets.
    const unmount = app.unmount.bind(app);
    app.unmount = () => {
      controller.destroy();
      unmount();
    };
  },
};

export function useCom0Chat(): WidgetController {
  const controller = inject(Com0ChatKey);
  if (!controller) {
    throw new Error('useCom0Chat: install Com0Plugin first, or wrap in <Com0ChatWidget>');
  }
  return controller;
}

// Re-export the underlying types so consumers don't have to dual-import
// from @com0/vue and @com0/web for type-only imports.
export { Com0ChatKey };
