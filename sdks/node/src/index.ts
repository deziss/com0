import { HttpClient } from './internal/http.js';
import { MessagesResource } from './resources/messages.js';
import { ContactsResource } from './resources/contacts.js';
import { TemplatesResource } from './resources/templates.js';
import { AgentsResource } from './resources/agents.js';

export * from './errors/index.js';
export type {
  Channel,
  MessageStatus,
  Message,
  SendMessageInput,
} from './resources/messages.js';
export type { Contact, UpsertContactInput } from './resources/contacts.js';
export type { AgentInvokeInput, AgentRunEvent } from './resources/agents.js';

export interface Com0Options {
  /** Project-scoped API key (`com0_live_...` or `com0_test_...`). */
  apiKey?: string;
  /** Override the API base URL — defaults to https://api.com0.dev */
  baseUrl?: string;
  /** Per-request timeout. Defaults to 60s. */
  timeoutMs?: number;
  /** Max retries on retryable failures. Defaults to 3. */
  maxRetries?: number;
  /** Initial backoff (ms) for exponential retry. Defaults to 200ms. */
  retryBaseDelayMs?: number;
  /** Custom fetch — useful for tests / proxies. Defaults to globalThis.fetch. */
  fetch?: typeof fetch;
  /** Override the User-Agent header. */
  userAgent?: string;
}

const VERSION = '0.1.0';

export class Com0 {
  readonly messages: MessagesResource;
  readonly contacts: ContactsResource;
  readonly templates: TemplatesResource;
  readonly agents: AgentsResource;

  constructor(opts: Com0Options = {}) {
    const apiKey = opts.apiKey ?? process.env.COM0_API_KEY;
    if (!apiKey) {
      throw new Error(
        'Com0: missing apiKey. Pass `apiKey` to the constructor or set COM0_API_KEY in your environment.',
      );
    }
    const fetchImpl = opts.fetch ?? globalThis.fetch;
    if (!fetchImpl) {
      throw new Error('Com0: global fetch unavailable. Pass a custom fetch via options.fetch.');
    }
    const http = new HttpClient({
      baseUrl: opts.baseUrl ?? process.env.COM0_BASE_URL ?? 'https://api.com0.dev',
      apiKey,
      timeoutMs: opts.timeoutMs ?? 60_000,
      maxRetries: opts.maxRetries ?? 3,
      retryBaseDelayMs: opts.retryBaseDelayMs ?? 200,
      fetchImpl,
      userAgent: opts.userAgent ?? `com0-node/${VERSION}`,
    });
    this.messages = new MessagesResource(http);
    this.contacts = new ContactsResource(http);
    this.templates = new TemplatesResource(http);
    this.agents = new AgentsResource(http);
  }
}

export default Com0;
