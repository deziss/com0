// `com0 login` / `com0 use` / `com0 whoami` — credential setup.

import { request } from '../http.js';
import { configPath, loadConfig, saveConfig } from '../config.js';
import type { Config } from '../config.js';
import type { ParsedArgs } from '../parse.js';

export async function loginCommand(_cfg: Config, args: ParsedArgs): Promise<number> {
  const apiKey = args.flags['api-key'] ?? args.positional[0];
  const baseUrl = args.flags['base-url'];
  if (!apiKey) {
    process.stderr.write(
      'Usage: com0 login <COM0_API_KEY> [--base-url https://api.com0.dev]\n' +
        'Or: COM0_API_KEY=… com0 login\n',
    );
    return 2;
  }
  saveConfig({ apiKey, ...(baseUrl ? { baseUrl } : {}) });
  process.stderr.write(`Saved credentials to ${configPath()}\n`);
  return 0;
}

export async function useCommand(_cfg: Config, args: ParsedArgs): Promise<number> {
  const tenantId = args.flags.tenant ?? args.positional[0];
  const projectId = args.flags.project ?? args.positional[1];
  if (!tenantId || !projectId) {
    process.stderr.write('Usage: com0 use <tenantId> <projectId>\n');
    return 2;
  }
  saveConfig({ tenantId, projectId });
  process.stderr.write(`Active project: ${tenantId} / ${projectId}\n`);
  return 0;
}

export async function whoamiCommand(_cfg: Config, _args: ParsedArgs): Promise<number> {
  const cfg = loadConfig({});
  if (!cfg.apiKey) {
    process.stderr.write('Not logged in. Run `com0 login`.\n');
    return 1;
  }
  type Me = { id: string; email?: string; tenants?: { id: string; name: string }[] };
  const me = await request<Me>(cfg, { method: 'GET', path: '/v1/me' }).catch(() => null);
  process.stdout.write(
    JSON.stringify(
      {
        baseUrl: cfg.baseUrl,
        tenantId: cfg.tenantId ?? null,
        projectId: cfg.projectId ?? null,
        me,
      },
      null,
      2,
    ) + '\n',
  );
  return 0;
}
