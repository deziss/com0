// Vanilla DOM chat widget. Lives inside a Shadow DOM root so customer page
// CSS can't bleed in (and our styles can't leak out either). No framework
// dependency — that keeps the IIFE bundle small.
//
// We keep the surface deliberately tiny: a launcher button, a panel with
// header + scrollable thread + composer. The panel uses a simple state
// machine (closed | minimised | open) and emits events the public API
// translates into chat operations.

import type { ChatMessage } from './client.js';

export interface WidgetTheme {
  primary: string;
  primaryFg: string;
  bg: string;
  bgElevated: string;
  fg: string;
  fgMuted: string;
  border: string;
  radius: string;
}

export interface WidgetHandle {
  open(): void;
  close(): void;
  appendMessage(m: ChatMessage): void;
  replaceHistory(messages: ChatMessage[]): void;
  showSystemMessage(text: string): void;
  destroy(): void;
}

interface RenderOpts {
  root: HTMLElement;
  greeting?: string;
  user?: { name?: string; email?: string; avatarUrl?: string };
  theme?: Partial<WidgetTheme>;
  onSend: (text: string) => Promise<void> | void;
}

const DEFAULT_THEME: WidgetTheme = {
  primary: 'oklch(54% 0.22 270)',
  primaryFg: '#ffffff',
  bg: 'oklch(99% 0.005 250)',
  bgElevated: '#ffffff',
  fg: 'oklch(15% 0.02 250)',
  fgMuted: 'oklch(45% 0.02 250)',
  border: 'oklch(90% 0.01 250)',
  radius: '12px',
};

export function renderWidget(opts: RenderOpts): WidgetHandle {
  const theme = { ...DEFAULT_THEME, ...opts.theme };
  const host = document.createElement('div');
  host.dataset.com0Widget = 'true';
  Object.assign(host.style, {
    position: 'fixed',
    right: '20px',
    bottom: '20px',
    zIndex: '2147483640', // just below the absolute max so banners can still go above
    fontFamily:
      'InterVariable, Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  });
  opts.root.appendChild(host);

  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = TEMPLATE.replace('{{STYLE}}', styleSheet(theme));

  const launcher = shadow.querySelector<HTMLButtonElement>('.launcher')!;
  const panel = shadow.querySelector<HTMLDivElement>('.panel')!;
  const closeBtn = shadow.querySelector<HTMLButtonElement>('.close')!;
  const thread = shadow.querySelector<HTMLDivElement>('.thread')!;
  const form = shadow.querySelector<HTMLFormElement>('.composer')!;
  const input = shadow.querySelector<HTMLTextAreaElement>('.composer-input')!;
  const sendBtn = shadow.querySelector<HTMLButtonElement>('.composer-send')!;

  let isOpen = false;
  function setOpen(open: boolean) {
    isOpen = open;
    panel.classList.toggle('open', open);
    launcher.classList.toggle('hidden', open);
    if (open) {
      input.focus();
      thread.scrollTop = thread.scrollHeight;
    }
  }

  if (opts.greeting && thread.childElementCount === 0) {
    appendBubble(thread, theme, {
      direction: 'INBOUND',
      body: opts.greeting,
      senderName: 'Support',
      id: 'greeting',
      conversationId: 'greeting',
      createdAt: new Date().toISOString(),
    });
  }

  launcher.addEventListener('click', () => setOpen(true));
  closeBtn.addEventListener('click', () => setOpen(false));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    autosize(input);
    appendBubble(thread, theme, {
      id: `local_${Date.now()}`,
      conversationId: 'local',
      direction: 'OUTBOUND',
      body: text,
      createdAt: new Date().toISOString(),
      senderName: opts.user?.name ?? 'You',
    });
    sendBtn.disabled = true;
    try {
      await opts.onSend(text);
    } catch {
      appendSystemBubble(thread, theme, "Couldn't send. Check your connection.");
    } finally {
      sendBtn.disabled = false;
    }
  });

  input.addEventListener('input', () => autosize(input));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      form.requestSubmit();
    }
  });

  return {
    open: () => setOpen(true),
    close: () => setOpen(false),
    appendMessage(m: ChatMessage) {
      appendBubble(thread, theme, m);
      if (isOpen) thread.scrollTop = thread.scrollHeight;
    },
    replaceHistory(messages: ChatMessage[]) {
      thread.innerHTML = '';
      if (opts.greeting) {
        appendBubble(thread, theme, {
          direction: 'INBOUND',
          body: opts.greeting,
          senderName: 'Support',
          id: 'greeting',
          conversationId: 'greeting',
          createdAt: new Date().toISOString(),
        });
      }
      for (const m of messages) appendBubble(thread, theme, m);
      thread.scrollTop = thread.scrollHeight;
    },
    showSystemMessage(text: string) {
      appendSystemBubble(thread, theme, text);
    },
    destroy() {
      host.remove();
    },
  };
}

// ---------- DOM helpers ------------------------------------------------------

function appendBubble(thread: HTMLDivElement, theme: WidgetTheme, m: ChatMessage) {
  const wrap = document.createElement('div');
  wrap.className = `msg ${m.direction === 'INBOUND' ? 'in' : 'out'}`;
  const bubble = document.createElement('div');
  bubble.className = 'bubble';
  bubble.textContent = m.body;
  wrap.appendChild(bubble);
  if (m.senderName) {
    const name = document.createElement('span');
    name.className = 'sender';
    name.textContent = m.senderName;
    wrap.appendChild(name);
  }
  thread.appendChild(wrap);
  void theme;
}

function appendSystemBubble(thread: HTMLDivElement, theme: WidgetTheme, text: string) {
  const wrap = document.createElement('div');
  wrap.className = 'msg system';
  wrap.textContent = text;
  thread.appendChild(wrap);
  void theme;
}

function autosize(t: HTMLTextAreaElement) {
  t.style.height = 'auto';
  t.style.height = Math.min(160, t.scrollHeight) + 'px';
}

// ---------- Template ---------------------------------------------------------

const TEMPLATE = `
<style>{{STYLE}}</style>
<button class="launcher" aria-label="Open chat" type="button">
  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
  </svg>
</button>
<div class="panel" role="dialog" aria-label="Chat">
  <header class="header">
    <span class="title">Chat with us</span>
    <button class="close" aria-label="Close chat" type="button">×</button>
  </header>
  <div class="thread" aria-live="polite"></div>
  <form class="composer">
    <textarea class="composer-input" rows="1" placeholder="Type a message…" aria-label="Message"></textarea>
    <button class="composer-send" type="submit" aria-label="Send">
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <line x1="22" y1="2" x2="11" y2="13"/>
        <polygon points="22 2 15 22 11 13 2 9 22 2"/>
      </svg>
    </button>
  </form>
</div>
`;

function styleSheet(t: WidgetTheme): string {
  return `
:host { all: initial; font-family: inherit; }
* { box-sizing: border-box; }
.launcher {
  width: 56px; height: 56px; border-radius: 50%;
  border: 0; cursor: pointer;
  background: ${t.primary}; color: ${t.primaryFg};
  display: grid; place-items: center;
  box-shadow: 0 6px 20px rgba(0,0,0,.18);
  transition: transform .12s ease, opacity .15s ease;
}
.launcher:hover { transform: translateY(-1px); }
.launcher.hidden { opacity: 0; pointer-events: none; transform: scale(.8); }
.panel {
  position: absolute; right: 0; bottom: 0;
  width: 360px; height: 540px; max-height: calc(100vh - 80px);
  background: ${t.bgElevated}; color: ${t.fg};
  border: 1px solid ${t.border}; border-radius: ${t.radius};
  box-shadow: 0 12px 32px rgba(0,0,0,.20);
  display: flex; flex-direction: column;
  overflow: hidden;
  opacity: 0; transform: translateY(8px) scale(.98); pointer-events: none;
  transition: opacity .14s ease, transform .14s ease;
}
.panel.open { opacity: 1; transform: none; pointer-events: auto; }
.header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 14px; background: ${t.primary}; color: ${t.primaryFg};
  font-weight: 600;
}
.title { font-size: 14px; }
.close {
  background: transparent; border: 0; color: inherit; cursor: pointer;
  font-size: 22px; line-height: 1; padding: 0 4px; opacity: .85;
}
.close:hover { opacity: 1; }
.thread {
  flex: 1; overflow-y: auto; padding: 14px;
  background: ${t.bg};
  display: flex; flex-direction: column; gap: 8px;
}
.msg { display: flex; flex-direction: column; gap: 2px; max-width: 85%; }
.msg.in  { align-self: flex-start; }
.msg.out { align-self: flex-end; }
.msg.system {
  align-self: center; font-size: 11px; color: ${t.fgMuted};
  background: ${t.bg}; border: 1px dashed ${t.border};
  padding: 4px 8px; border-radius: 999px; max-width: 90%;
}
.bubble {
  padding: 9px 12px; border-radius: 14px; font-size: 14px; line-height: 1.45;
  white-space: pre-wrap; word-break: break-word;
}
.msg.in .bubble {
  background: ${t.bgElevated}; border: 1px solid ${t.border};
  border-bottom-left-radius: 4px;
}
.msg.out .bubble {
  background: ${t.primary}; color: ${t.primaryFg};
  border-bottom-right-radius: 4px;
}
.sender {
  font-size: 11px; color: ${t.fgMuted}; padding: 0 4px;
}
.composer {
  display: grid; grid-template-columns: 1fr auto;
  gap: 8px; padding: 10px; border-top: 1px solid ${t.border};
  background: ${t.bgElevated};
}
.composer-input {
  resize: none; padding: 9px 12px;
  border: 1px solid ${t.border}; border-radius: 10px;
  background: ${t.bg}; color: ${t.fg};
  font: inherit; font-size: 14px; min-height: 38px; max-height: 160px;
}
.composer-input:focus {
  outline: none; border-color: ${t.primary};
  box-shadow: 0 0 0 3px ${t.primary}33;
}
.composer-send {
  width: 38px; height: 38px; border-radius: 50%;
  border: 0; cursor: pointer;
  background: ${t.primary}; color: ${t.primaryFg};
  display: grid; place-items: center; align-self: end;
}
.composer-send:disabled { opacity: .5; cursor: default; }
@media (max-width: 480px) {
  .panel { width: calc(100vw - 24px); right: 12px; bottom: 12px; height: 75vh; }
}
`;
}
