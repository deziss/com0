// Angular bindings for the Com0 chat widget.
//
// Three surfaces, mirroring the React package:
//
//   • <com0-chat-widget [widgetId] [userToken]>    — declarative component
//   • Com0ChatService                              — programmatic open/close/send
//   • provideCom0Chat({ widgetId })                — root-provider helper
//
// The widget paints itself in a Shadow DOM root attached to document.body,
// so Angular's view encapsulation never sees it. We render a hidden
// sentinel element so devtools shows the boundary, and we manage the
// lifecycle via an effect-style identity key (widgetId + userToken).

import {
  Component,
  Inject,
  Injectable,
  InjectionToken,
  Input,
  NgModule,
  OnChanges,
  OnDestroy,
  Optional,
  SimpleChanges,
  inject,
  type Provider,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { mountChatWidget } from '@com0/web';
import type { WidgetController, WidgetOptions } from '@com0/web';

export type { WidgetController, WidgetOptions } from '@com0/web';

// ---------- Provider helper ---------------------------------------------------

export const COM0_CHAT_DEFAULTS = new InjectionToken<Partial<WidgetOptions>>('COM0_CHAT_DEFAULTS');

export function provideCom0Chat(defaults: Partial<WidgetOptions>): Provider[] {
  return [{ provide: COM0_CHAT_DEFAULTS, useValue: defaults }];
}

// ---------- Service: imperative API ------------------------------------------

@Injectable({ providedIn: 'root' })
export class Com0ChatService implements OnDestroy {
  private liveController: WidgetController | null = null;
  private mountedKey: string | null = null;

  constructor(
    @Optional() @Inject(COM0_CHAT_DEFAULTS) private readonly defaults: Partial<WidgetOptions> | null,
  ) {}

  /**
   * Mount (or remount, if widgetId/userToken changed) the chat widget.
   * Subsequent calls with identical identity are no-ops, so it's safe
   * to invoke from `ngOnChanges`.
   */
  mount(opts: WidgetOptions): WidgetController {
    const merged: WidgetOptions = { ...this.defaults, ...opts } as WidgetOptions;
    const key = `${merged.widgetId}::${merged.userToken ?? ''}`;
    if (this.mountedKey === key && this.liveController) return this.proxy();

    this.liveController?.destroy();
    this.liveController = mountChatWidget(merged);
    this.mountedKey = key;
    return this.proxy();
  }

  open() {
    this.liveController?.open();
  }
  close() {
    this.liveController?.close();
  }
  send(text: string): Promise<void> {
    return this.liveController?.send(text) ?? Promise.resolve();
  }
  destroy() {
    this.liveController?.destroy();
    this.liveController = null;
    this.mountedKey = null;
  }
  ngOnDestroy(): void {
    this.destroy();
  }

  private proxy(): WidgetController {
    return {
      open: () => this.open(),
      close: () => this.close(),
      send: (text) => this.send(text),
      destroy: () => this.destroy(),
    };
  }
}

// ---------- Component: declarative API ---------------------------------------

@Component({
  selector: 'com0-chat-widget',
  standalone: true,
  imports: [CommonModule],
  template: '<span hidden aria-hidden="true" data-com0-widget="mounted"></span>',
})
export class Com0ChatWidgetComponent implements OnChanges, OnDestroy {
  @Input({ required: true }) widgetId!: string;
  @Input() userToken?: string;
  @Input() greeting?: string;
  @Input() theme?: WidgetOptions['theme'];
  @Input() user?: WidgetOptions['user'];
  @Input() startClosed = false;

  private readonly chat = inject(Com0ChatService);

  ngOnChanges(changes: SimpleChanges): void {
    // Only remount when an identity-changing input changes. Theme + greeting
    // drift would otherwise restart the conversation, which is rarely what
    // anyone wants.
    if (
      !changes['widgetId']?.firstChange &&
      !changes['widgetId'] &&
      !changes['userToken']
    ) {
      return;
    }
    this.chat.mount({
      widgetId: this.widgetId,
      userToken: this.userToken,
      greeting: this.greeting,
      theme: this.theme,
      user: this.user,
    });
    if (this.startClosed) this.chat.close();
    else this.chat.open();
  }

  ngOnDestroy(): void {
    // Service is provided in root, so it persists across components that
    // share a widget. We don't tear down here; callers who want a clean
    // slate can inject the service and call destroy() explicitly.
  }
}

// ---------- NgModule for non-standalone consumers ----------------------------

@NgModule({
  imports: [Com0ChatWidgetComponent],
  exports: [Com0ChatWidgetComponent],
})
export class Com0ChatModule {}
