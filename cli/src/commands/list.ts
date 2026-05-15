// `com0 list <resource>` — print a table of project resources.
//
// We support the resources operators most often need at the terminal:
// templates, webhooks, agents, suppression entries, recent messages.

import { request, requireProject } from '../http.js';
import type { Config } from '../config.js';
import type { ParsedArgs } from '../parse.js';

const RESOURCES: Record<string, { path: string; columns: { key: string; label: string }[] }> = {
  templates: {
    path: 'templates',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'slug', label: 'Slug' },
      { key: 'channel', label: 'Channel' },
      { key: 'updatedAt', label: 'Updated' },
    ],
  },
  webhooks: {
    path: 'webhooks',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'name', label: 'Name' },
      { key: 'url', label: 'URL' },
      { key: 'enabled', label: 'On' },
    ],
  },
  agents: {
    path: 'agents',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'name', label: 'Name' },
      { key: 'modelKey', label: 'Model' },
    ],
  },
  suppression: {
    path: 'suppression',
    columns: [
      { key: 'channel', label: 'Channel' },
      { key: 'identifier', label: 'Identifier' },
      { key: 'reason', label: 'Reason' },
      { key: 'createdAt', label: 'Added' },
    ],
  },
  messages: {
    path: 'messages',
    columns: [
      { key: 'id', label: 'ID' },
      { key: 'channel', label: 'Channel' },
      { key: 'status', label: 'Status' },
      { key: 'toIdentifier', label: 'To' },
      { key: 'createdAt', label: 'Created' },
    ],
  },
};

export async function listCommand(cfg: Config, args: ParsedArgs): Promise<number> {
  const which = args.subcommand;
  if (!which || !RESOURCES[which]) {
    process.stderr.write(
      `Usage: com0 list <${Object.keys(RESOURCES).join('|')}>\n`,
    );
    return 2;
  }
  const ctx = requireProject(cfg);
  const r = RESOURCES[which];
  const rows = await request<Record<string, unknown>[]>(cfg, {
    method: 'GET',
    path: `/v1/tenants/${ctx.tenantId}/projects/${ctx.projectId}/${r.path}`,
    query: { limit: args.flags.limit ?? '50' },
  });

  if (args.flags.json === '1') {
    process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
    return 0;
  }

  printTable(r.columns, rows);
  return 0;
}

function printTable(
  columns: { key: string; label: string }[],
  rows: Record<string, unknown>[],
): void {
  const widths = columns.map((c) => c.label.length);
  for (const row of rows) {
    columns.forEach((c, i) => {
      const v = formatValue(row[c.key]);
      if (v.length > widths[i]) widths[i] = Math.min(v.length, 60);
    });
  }
  const header = columns.map((c, i) => c.label.padEnd(widths[i])).join('  ');
  const sep = columns.map((_, i) => '-'.repeat(widths[i])).join('  ');
  process.stdout.write(header + '\n');
  process.stdout.write(sep + '\n');
  for (const row of rows) {
    process.stdout.write(
      columns.map((c, i) => formatValue(row[c.key]).padEnd(widths[i])).join('  ') + '\n',
    );
  }
}

function formatValue(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'on' : 'off';
  if (v instanceof Date) return v.toISOString();
  if (typeof v === 'string') {
    // Truncate timestamps to ISO seconds for compact display.
    if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return v.slice(0, 19) + 'Z';
    return v.length > 60 ? v.slice(0, 57) + '...' : v;
  }
  return String(v);
}
