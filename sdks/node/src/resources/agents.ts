import type { HttpClient } from '../internal/http.js';

export interface AgentInvokeInput {
  agentId: string;
  conversationId?: string;
  input: Record<string, unknown>;
  triggerSource?: string;
}

export interface AgentRunEvent {
  runId: string;
  kind: 'USER_INPUT' | 'MODEL_TOKEN' | 'TOOL_CALL' | 'TOOL_RESULT' | 'FINAL';
  payload: unknown;
  occurredAt: string;
}

export class AgentsResource {
  constructor(private readonly http: HttpClient) {}

  async invoke(input: AgentInvokeInput): Promise<{ runId: string }> {
    return this.http.request({ method: 'POST', path: '/v1/agents/invoke', body: input });
  }

  async getRun(runId: string) {
    return this.http.request({ method: 'GET', path: `/v1/agents/runs/${encodeURIComponent(runId)}` });
  }

  /** Subscribe to a run via Server-Sent Events. Returns an async iterable of events. */
  async *streamRun(runId: string, signal?: AbortSignal): AsyncGenerator<AgentRunEvent> {
    // Note: this method bypasses the structured HttpClient because SSE streams
    // are best read directly off the response body.
    const url = `${(this.http as unknown as { cfg: { baseUrl: string } }).cfg.baseUrl.replace(/\/$/, '')}/v1/agents/runs/${encodeURIComponent(runId)}/events`;
    const apiKey = (this.http as unknown as { cfg: { apiKey: string } }).cfg.apiKey;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'text/event-stream' },
      signal,
    });
    if (!res.body) throw new Error('streamRun: no response body');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (!dataLine) continue;
        try {
          yield JSON.parse(dataLine.slice('data:'.length).trim()) as AgentRunEvent;
        } catch {
          // ignore malformed event
        }
      }
    }
  }
}
