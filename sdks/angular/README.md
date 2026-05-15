# @com0/angular

Angular bindings for the Com0 chat widget.

## Install

```bash
pnpm add @com0/angular @com0/web
```

## Quick start (standalone)

```ts
import { Component } from '@angular/core';
import { Com0ChatWidgetComponent } from '@com0/angular';

@Component({
  standalone: true,
  imports: [Com0ChatWidgetComponent],
  template: `<com0-chat-widget [widgetId]="'pub_abc123'" [userToken]="token"></com0-chat-widget>`,
})
export class AppComponent {
  token = '...';
}
```

## Imperative

```ts
import { Component, inject } from '@angular/core';
import { Com0ChatService } from '@com0/angular';

@Component({
  standalone: true,
  template: `<button (click)="open()">Help</button>`,
})
export class HelpButton {
  private chat = inject(Com0ChatService);
  ngOnInit() {
    this.chat.mount({ widgetId: 'pub_abc123' });
  }
  open() {
    this.chat.open();
  }
}
```

## Tenant defaults

```ts
import { provideCom0Chat } from '@com0/angular';

bootstrapApplication(AppComponent, {
  providers: [provideCom0Chat({ widgetId: 'pub_abc123', theme: 'auto' })],
});
```
