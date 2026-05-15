// CLI entrypoint. Top-level dispatch + global error formatting.

import { loadConfig } from './config.js';
import { parseArgs } from './parse.js';
import { HttpError } from './http.js';
import { sendCommand } from './commands/send.js';
import { listCommand } from './commands/list.js';
import { logsCommand } from './commands/logs.js';
import { loginCommand, useCommand, whoamiCommand } from './commands/login.js';

const HELP = `
com0 — command-line for Com0.

Usage: com0 <command> [...args]

Auth
  com0 login <COM0_API_KEY> [--base-url <url>]   Save credentials in ~/.com0/config.json
  com0 use <tenantId> <projectId>                Set the default tenant + project
  com0 whoami                                    Show the current config + identity

Send
  com0 send sms      --to +1...   --text "Hello"
  com0 send email    --to a@b.com --subject "Hi" --html "<p>Hi</p>"
  com0 send whatsapp --to +1...   --text "Hi"
  com0 send push     --to <token> --title "..." --body "..."

Inspect
  com0 list <templates|webhooks|agents|suppression|messages>  [--limit 50] [--json]
  com0 logs                                      Tail SSE event stream (--topic messages|audit|agent-runs)

Globals
  --tenant <id>     Override saved tenant
  --project <id>    Override saved project
  --api-key <key>   Override saved key
  --base-url <url>  Override the API host
  --json            Emit JSON instead of tables (where applicable)
`;

async function main(): Promise<number> {
  const args = parseArgs(process.argv);
  if (args.flags.help === '1' || args.flags.h === '1' || args.command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  // Auth-shaped commands don't need a fully-loaded config, but it's
  // cheap to load and we just ignore missing fields where they matter.
  const cfg = loadConfig(args.flags);

  switch (args.command) {
    case 'login':
      return loginCommand(cfg, args);
    case 'use':
      return useCommand(cfg, args);
    case 'whoami':
      return whoamiCommand(cfg, args);
    case 'send':
      return sendCommand(cfg, args);
    case 'list':
      return listCommand(cfg, args);
    case 'logs':
      return logsCommand(cfg, args);
    default:
      process.stderr.write(`Unknown command: ${args.command}\n${HELP}`);
      return 2;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    if (err instanceof HttpError) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(err.status >= 500 ? 1 : 2);
    }
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
