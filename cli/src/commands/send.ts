// `com0 send <channel>` — send a one-off message.

import { request, requireProject } from '../http.js';
import type { Config } from '../config.js';
import type { ParsedArgs } from '../parse.js';

export async function sendCommand(cfg: Config, args: ParsedArgs): Promise<number> {
  const channel = (args.subcommand ?? '').toUpperCase();
  if (!['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'].includes(channel)) {
    process.stderr.write('Usage: com0 send <email|sms|whatsapp|push|voice> --to <id> [...flags]\n');
    return 2;
  }
  const ctx = requireProject(cfg);

  const to = args.flags.to ?? args.positional[0];
  if (!to) {
    process.stderr.write('Missing --to <recipient>\n');
    return 2;
  }

  // Channel-specific body. Keep this tiny — power users use the SDK.
  const body: Record<string, unknown> = {
    channel,
    to,
    from: args.flags.from,
    scheduledFor: args.flags['schedule-for'],
    idempotencyKey: args.flags['idempotency-key'],
  };
  if (channel === 'EMAIL') {
    body.subject = args.flags.subject;
    body.html = args.flags.html;
    body.text = args.flags.text ?? args.flags.body;
  } else if (channel === 'PUSH') {
    body.title = args.flags.title;
    body.body = args.flags.body;
  } else {
    body.text = args.flags.text ?? args.flags.body;
  }

  type Response = { id: string; status: string };
  const out = await request<Response>(cfg, {
    method: 'POST',
    path: `/v1/tenants/${ctx.tenantId}/projects/${ctx.projectId}/messages`,
    body,
  });
  process.stdout.write(`${out.id}\t${out.status}\n`);
  return 0;
}
