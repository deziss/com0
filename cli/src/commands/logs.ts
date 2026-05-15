// `com0 logs` — tail the project event stream as SSE.
//
// We hit the same SSE endpoint the dashboard uses, but render each
// event as a single-line operator-friendly format. Pipe to `jq` if
// you want JSON.

import { request, requireProject } from '../http.js';
import type { Config } from '../config.js';
import type { ParsedArgs } from '../parse.js';

export async function logsCommand(cfg: Config, args: ParsedArgs): Promise<number> {
  const ctx = requireProject(cfg);
  const topic = args.flags.topic ?? 'messages';

  if (args.flags.json !== '1') {
    process.stderr.write(`Tailing ${topic}…  Ctrl-C to stop.\n`);
  }

  const res = (await request<Response>(cfg, {
    method: 'GET',
    path: `/v1/tenants/${ctx.tenantId}/projects/${ctx.projectId}/streams/sse`,
    query: { topic },
    accept: 'text/event-stream',
  })) as unknown as Response;

  if (!res.body) {
    process.stderr.write('Server did not return a streaming body.\n');
    return 1;
  }

  // Manual SSE parser — `event: …\ndata: …\n\n` framing. We don't pull
  // in eventsource-parser to keep the bundle small.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (frame.startsWith(':')) continue;                        // heartbeat
      const lines = frame.split('\n');
      const fields: Record<string, string> = {};
      for (const line of lines) {
        const colon = line.indexOf(':');
        if (colon < 0) continue;
        fields[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
      }
      if (!fields.data) continue;
      if (args.flags.json === '1') {
        process.stdout.write(fields.data + '\n');
        continue;
      }
      try {
        const ev = JSON.parse(fields.data);
        process.stdout.write(
          `${(ev.createdAt ?? '').slice(0, 19)}  ${ev.type ?? '-'}  ${(ev.id ?? '').slice(0, 8)}\n`,
        );
      } catch {
        process.stdout.write(fields.data + '\n');
      }
    }
  }
  return 0;
}
