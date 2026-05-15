// Tiny argv parser — no commander/yargs dep on purpose. The CLI ships
// to environments where pulling 200 KB of yargs is wasteful.
//
// Grammar:
//   com0 <command> [<subcommand>] [--flag] [--key value] [positionals...]
//
// We treat `--flag` (no value) as `flag = "1"`, and `--key=value` is
// allowed as well as `--key value`.

export interface ParsedArgs {
  command: string;
  subcommand: string | null;
  positional: string[];
  flags: Record<string, string>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2);
  const command = args.shift() ?? 'help';
  let subcommand: string | null = null;
  if (args[0] && !args[0].startsWith('-')) {
    subcommand = args.shift() ?? null;
  }

  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const next = args[i + 1];
        if (next && !next.startsWith('-')) {
          flags[a.slice(2)] = next;
          i++;
        } else {
          flags[a.slice(2)] = '1';
        }
      }
      continue;
    }
    if (a.startsWith('-') && a.length === 2) {
      // Short flag: -h, -v ...
      flags[a.slice(1)] = '1';
      continue;
    }
    positional.push(a);
  }

  return { command, subcommand, positional, flags };
}
