# @com0/react

React bindings for the Com0 chat widget. Drop-in component, hook, or context provider — all wrap the same underlying [@com0/web](../web) widget.

```bash
pnpm add @com0/react @com0/web
```

## Drop-in component

```tsx
import { Com0ChatWidget } from '@com0/react';

export function App() {
  return (
    <>
      <YourApp />
      <Com0ChatWidget
        widgetId="wgt_yourwidget"
        userToken={tokenFromYourBackend}
        greeting="Hi! Ask us anything."
      />
    </>
  );
}
```

The component renders nothing in the React tree — the widget paints itself in an isolated Shadow DOM root. That keeps style isolation rock-solid and avoids hydration mismatches in apps that SSR.

## Hook form

```tsx
import { useChatWidget } from '@com0/react';

export function HelpButton() {
  const widget = useChatWidget({
    widgetId: 'wgt_yourwidget',
    userToken,
  });
  return <button onClick={() => widget.open()}>Help</button>;
}
```

## Context provider (deep trees)

```tsx
import { Com0ChatProvider, useCom0Chat } from '@com0/react';

function Root() {
  return (
    <Com0ChatProvider widgetId="wgt_..." userToken={token}>
      <YourApp />
    </Com0ChatProvider>
  );
}

function HelpButton() {
  const widget = useCom0Chat();
  return <button onClick={() => widget.open()}>Help</button>;
}
```

## Identity + remounting

The widget remounts when `widgetId` or `userToken` change. Other props (greeting, theme, user info) are read once at mount and don't trigger a remount — this matches what most apps want: token rotation forces a clean reconnect, theme tweaks don't restart the conversation.

## License

MIT
