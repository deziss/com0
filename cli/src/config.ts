// CLI config — resolves from (in order):
//
//   1. Flags on the invocation: --api-key, --base-url, --tenant, --project
//   2. Environment variables: COM0_API_KEY, COM0_BASE_URL, COM0_TENANT, COM0_PROJECT
//   3. ~/.com0/config.json — written by `com0 login`
//
// We deliberately don't ship a "global" install path for credentials —
// each user has their own ~/.com0/. The config file is mode 0600 so a
// shared host doesn't leak keys.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface Config {
  apiKey?: string;
  baseUrl: string;
  tenantId?: string;
  projectId?: string;
}

const CONFIG_DIR = path.join(os.homedir(), '.com0');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

const DEFAULT_BASE_URL = 'https://api.com0.dev';

export function loadConfig(flags: Record<string, string | undefined>): Config {
  let fromFile: Partial<Config> = {};
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    fromFile = JSON.parse(raw);
  } catch {
    /* missing or unreadable — that's fine */
  }
  return {
    apiKey: flags['api-key'] ?? process.env.COM0_API_KEY ?? fromFile.apiKey,
    baseUrl: flags['base-url'] ?? process.env.COM0_BASE_URL ?? fromFile.baseUrl ?? DEFAULT_BASE_URL,
    tenantId: flags.tenant ?? process.env.COM0_TENANT ?? fromFile.tenantId,
    projectId: flags.project ?? process.env.COM0_PROJECT ?? fromFile.projectId,
  };
}

export function saveConfig(next: Partial<Config>): void {
  let current: Partial<Config> = {};
  try {
    current = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch {
    /* fresh */
  }
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ ...current, ...next }, null, 2), {
    mode: 0o600,
  });
}

export function configPath(): string {
  return CONFIG_FILE;
}
