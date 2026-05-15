# @com0/web

Web SDK for [Com0](https://com0.dev) — embeddable chat widget + in-app messaging client.

```bash
pnpm add @com0/web
```

## Drop-in widget (no build step)

```html
<script
  src="https://cdn.com0.dev/widget.js"
  defer
  data-widget-id="wgt_yourwidget"
  data-user-token="<short-lived JWT minted by your backend>"
></script>
```

That's it. The widget mounts a Shadow-DOM-isolated chat panel in the corner; styles can't bleed in from your page or out to it.

## Programmatic mount

```ts
import { mountChatWidget } from '@com0/web';

const widget = mountChatWidget({
  widgetId: 'wgt_yourwidget',
  userToken: token, // mint per-session on your backend
  greeting: "Hi! What can we help with?",
  user: { name: 'Alex', email: 'alex@example.com' },
});

// Open it from your own button:
document.querySelector('#help')?.addEventListener('click', () => widget.open());
```

## Custom UI

If the widget UI doesn't fit your product, use the underlying client and bring your own:

```ts
import { Com0ChatClient } from '@com0/web';

const client = new Com0ChatClient({ widgetId, userToken });
client.on('message', (m) => renderInYourUI(m));
client.connect();
await client.send('Hi, I have a question');
```

## Security

- The widget never holds your platform API key. Your backend mints a short-lived JWT (15 min works) with `sub = <contactId>`.
- The realtime hub validates the JWT on connect and pins every message to that contact.
- Customer page CSS cannot reach into the widget, and the widget cannot read the surrounding DOM.

## License

MIT
