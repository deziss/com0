// In-app chat client. Wraps the Socket.IO connection to the realtime hub
// and a small REST surface for history pagination. Framework-agnostic —
// the widget builds on top of this; React/Vue/Angular wrappers reuse it.

export interface ConnectOptions {
  /** Public widget id (issued from the dashboard's Channels → IN_APP page). */
  widgetId: string;
  /**
   * Short-lived JWT minted by *your* server for this end user. The widget
   * never sees long-lived API keys. The token's `sub` is the contact id
   * we'll create the conversation under.
   */
  userToken: string;
  /** Override for self-host — defaults to https://realtime.com0.dev */
  realtimeUrl?: string;
  /** Override for self-host — defaults to https://api.com0.dev */
  apiBase?: string;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  direction: 'INBOUND' | 'OUTBOUND';
  body: string;
  createdAt: string;
  senderName?: string | null;
  senderAvatar?: string | null;
  attachments?: Array<{ url: string; contentType: string }>;
}

export type Listener<T> = (payload: T) => void;

interface QueuedMessage {
  text: string;
  attachments?: Array<{ url: string; contentType: string }>;
  resolve: (m: ChatMessage) => void;
  reject: (e: Error) => void;
}

const DEFAULT_REALTIME = 'https://realtime.com0.dev';
const DEFAULT_API = 'https://api.com0.dev';

export class Com0ChatClient {
  private socket?: WebSocket;
  private opts: ConnectOptions;
  private connected = false;
  private reconnectAttempts = 0;
  private outbox: QueuedMessage[] = [];
  private listeners = {
    message: new Set<Listener<ChatMessage>>(),
    typing: new Set<Listener<{ from: string }>>(),
    presence: new Set<Listener<{ userIds: string[] }>>(),
    open: new Set<Listener<void>>(),
    close: new Set<Listener<void>>(),
    error: new Set<Listener<Error>>(),
  };

  constructor(opts: ConnectOptions) {
    this.opts = opts;
  }

  connect(): void {
    if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    const base = (this.opts.realtimeUrl ?? DEFAULT_REALTIME)
      .replace(/^http/, 'ws')
      .replace(/\/$/, '');
    const url = `${base}/ws?token=${encodeURIComponent(this.opts.userToken)}&widgetId=${encodeURIComponent(this.opts.widgetId)}`;
    const ws = new WebSocket(url);
    this.socket = ws;

    ws.addEventListener('open', () => {
      this.connected = true;
      this.reconnectAttempts = 0;
      this.flushOutbox();
      this.emit('open');
    });
    ws.addEventListener('message', (e) => this.onWire(e.data));
    ws.addEventListener('close', () => {
      this.connected = false;
      this.emit('close');
      this.scheduleReconnect();
    });
    ws.addEventListener('error', (e) => {
      this.emit('error', new Error('websocket error'));
      // Some browsers fire `error` immediately before `close`; reconnect is
      // handled by the close listener.
      void e;
    });
  }

  disconnect(): void {
    this.socket?.close();
    this.socket = undefined;
  }

  send(text: string, attachments?: ChatMessage['attachments']): Promise<ChatMessage> {
    return new Promise((resolve, reject) => {
      this.outbox.push({ text, attachments, resolve, reject });
      this.flushOutbox();
    });
  }

  /** Pull the existing message history. Useful on widget open to backfill. */
  async history(opts: { limit?: number; before?: string } = {}): Promise<ChatMessage[]> {
    const apiBase = this.opts.apiBase ?? DEFAULT_API;
    const url = new URL(`${apiBase.replace(/\/$/, '')}/v1/chat/history`);
    if (opts.limit) url.searchParams.set('limit', String(opts.limit));
    if (opts.before) url.searchParams.set('before', opts.before);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${this.opts.userToken}` },
    });
    if (!res.ok) throw new Error(`history fetch failed (${res.status})`);
    const json = (await res.json()) as { items: ChatMessage[] };
    return json.items;
  }

  on<K extends keyof Com0ChatClient['listeners']>(
    event: K,
    listener: Com0ChatClient['listeners'][K] extends Set<infer L> ? L : never,
  ): () => void {
    this.listeners[event].add(listener as never);
    return () => this.listeners[event].delete(listener as never);
  }

  // ------------------------------------------------------------------ private

  private emit<K extends keyof Com0ChatClient['listeners']>(
    event: K,
    payload?: Com0ChatClient['listeners'][K] extends Set<Listener<infer T>> ? T : never,
  ): void {
    const set = this.listeners[event] as Set<Listener<unknown>>;
    for (const l of set) {
      try {
        l(payload as unknown);
      } catch (e) {
        // Listener errors should not break the dispatcher.
        // eslint-disable-next-line no-console
        console.error('com0 listener error', e);
      }
    }
  }

  private flushOutbox(): void {
    if (!this.connected || !this.socket) return;
    for (const m of this.outbox.splice(0)) {
      const id = `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      this.socket.send(
        JSON.stringify({
          type: 'message.send',
          id,
          body: m.text,
          attachments: m.attachments ?? [],
        }),
      );
      // We resolve optimistically with a synthetic local row — the server
      // echoes back a canonical row with the real id, which the dispatcher
      // routes through onWire and emits as a fresh `message` event. Apps
      // de-dupe by client-id when building their UI list.
      m.resolve({
        id,
        conversationId: 'pending',
        direction: 'OUTBOUND',
        body: m.text,
        createdAt: new Date().toISOString(),
        attachments: m.attachments,
      });
    }
  }

  private onWire(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let env: { topic?: string; payload?: unknown };
    try {
      env = JSON.parse(raw) as { topic?: string; payload?: unknown };
    } catch {
      return;
    }
    switch (env.topic) {
      case 'chat.message':
        this.emit('message', env.payload as ChatMessage);
        break;
      case 'chat.typing':
        this.emit('typing', env.payload as { from: string });
        break;
      case 'presence.update':
        this.emit('presence', env.payload as { userIds: string[] });
        break;
    }
  }

  private scheduleReconnect(): void {
    this.reconnectAttempts += 1;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(6, this.reconnectAttempts));
    setTimeout(() => this.connect(), delay + Math.floor(Math.random() * 250));
  }
}
