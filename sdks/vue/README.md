# @com0/vue

Vue 3 bindings for the Com0 chat widget. Drop-in component, composable, or app-wide plugin.

```bash
pnpm add @com0/vue @com0/web
```

## Drop-in component

```vue
<script setup lang="ts">
import { Com0ChatWidget } from '@com0/vue';
</script>

<template>
  <YourApp />
  <Com0ChatWidget
    widget-id="wgt_yourwidget"
    :user-token="tokenFromYourBackend"
    greeting="Hi! Ask us anything."
  />
</template>
```

The component renders a hidden sentinel — the widget itself paints in a Shadow DOM root attached to `document.body`. That keeps style isolation rock-solid and avoids hydration mismatches in SSR setups.

## Composable

```ts
import { useChatWidget } from '@com0/vue';

const widget = useChatWidget(() => ({
  widgetId: 'wgt_yourwidget',
  userToken: token.value,
}));

function openHelp() {
  widget.open();
}
```

## App-wide plugin

```ts
import { createApp } from 'vue';
import { Com0Plugin } from '@com0/vue';

const app = createApp(App);
app.use(Com0Plugin, { widgetId: 'wgt_...', userToken: '...' });
```

Then anywhere in your tree:

```ts
import { useCom0Chat } from '@com0/vue';

const widget = useCom0Chat();
widget.open();
```

## License

MIT
