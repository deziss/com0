// Suppression list CSV import + export.
//
// CSV shape (compatible with both directions; export header matches import):
//
//   channel,identifier,reason,note
//   EMAIL,alice@example.com,BOUNCE,
//   SMS,+15551234567,OPT_OUT,replied STOP on 2026-04-12
//
// Import is idempotent on (project, channel, identifier) — re-importing the
// same file is a no-op for unchanged rows. Errors return per-row diagnostics
// instead of failing the whole upload, because customers paste these from
// spreadsheets and one bad row shouldn't reject 50k good ones.

import { Body, Controller, Get, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { PrismaService } from '../common/prisma.service.js';
import type { ChannelKind as PrismaChannelKind } from '@com0/prisma';
import { Audit } from '../audit/audit.interceptor.js';

const CHANNELS = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH', 'VOICE'] as const;
const REASONS = ['MANUAL', 'OPT_OUT', 'BOUNCE', 'COMPLAINT', 'INVALID', 'COMPLIANCE'] as const;

class CsvImportDto {
  @IsString() @MaxLength(20_000_000) csv!: string;          // 20 MB hard limit; use chunked upload above that
  @IsOptional() @IsString() defaultReason?: string;          // applied when row omits one
}

interface RowDiagnostic {
  line: number;
  identifier: string;
  status: 'INSERTED' | 'UPDATED' | 'SKIPPED';
  message?: string;
}

@ApiTags('suppression')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/suppression')
export class SuppressionCsvController {
  constructor(private readonly prisma: PrismaService) {}

  @Post('import')
  @Audit('suppression.bulk_import', { resourceType: 'SuppressionEntry' })
  @ApiOperation({
    summary:
      'Bulk import a CSV of suppression entries. Idempotent per (channel, identifier); ' +
      'returns per-row diagnostics so a single bad row does not reject the upload.',
  })
  @ApiBody({ schema: { type: 'object', properties: { csv: { type: 'string' } }, required: ['csv'] } })
  async import(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CsvImportDto,
  ): Promise<{ inserted: number; updated: number; skipped: number; diagnostics: RowDiagnostic[] }> {
    const rows = parseCsv(dto.csv);
    const defaultReason =
      dto.defaultReason && (REASONS as readonly string[]).includes(dto.defaultReason)
        ? dto.defaultReason
        : 'MANUAL';

    let inserted = 0;
    let updated = 0;
    let skipped = 0;
    const diagnostics: RowDiagnostic[] = [];

    for (const r of rows) {
      const channelRaw = (r.channel ?? '').toUpperCase();
      const reasonRaw = (r.reason ?? defaultReason).toUpperCase();
      const identifier = (r.identifier ?? '').trim();
      if (!identifier) {
        skipped++;
        diagnostics.push({ line: r.line, identifier: '', status: 'SKIPPED', message: 'missing identifier' });
        continue;
      }
      if (!(CHANNELS as readonly string[]).includes(channelRaw)) {
        skipped++;
        diagnostics.push({ line: r.line, identifier, status: 'SKIPPED', message: `unknown channel: ${channelRaw}` });
        continue;
      }
      if (!(REASONS as readonly string[]).includes(reasonRaw)) {
        skipped++;
        diagnostics.push({ line: r.line, identifier, status: 'SKIPPED', message: `unknown reason: ${reasonRaw}` });
        continue;
      }

      const existing = await this.prisma.suppressionEntry.findUnique({
        where: {
          projectId_channel_identifier: {
            projectId,
            channel: channelRaw as PrismaChannelKind,
            identifier,
          },
        },
        select: { id: true },
      });

      await this.prisma.suppressionEntry.upsert({
        where: {
          projectId_channel_identifier: {
            projectId,
            channel: channelRaw as PrismaChannelKind,
            identifier,
          },
        },
        create: {
          tenantId,
          projectId,
          channel: channelRaw as PrismaChannelKind,
          identifier,
          reason: reasonRaw,
          metadataJson: r.note ? { note: r.note, importedAt: new Date().toISOString() } : { importedAt: new Date().toISOString() },
        },
        update: {
          reason: reasonRaw,
          metadataJson: r.note ? { note: r.note, importedAt: new Date().toISOString() } : undefined,
        },
      });

      if (existing) {
        updated++;
        diagnostics.push({ line: r.line, identifier, status: 'UPDATED' });
      } else {
        inserted++;
        diagnostics.push({ line: r.line, identifier, status: 'INSERTED' });
      }
    }

    return { inserted, updated, skipped, diagnostics: diagnostics.slice(0, 1000) };
  }

  @Get('export')
  @ApiOperation({
    summary:
      'Stream the project suppression list as CSV. Header matches the import format so the ' +
      'output round-trips back through /import without modification.',
  })
  async export(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Query('channel') channel: string | undefined,
    @Res() res: Response,
  ) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="com0-suppression-${projectId}-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    res.write('channel,identifier,reason,note\n');

    const where = {
      tenantId,
      projectId,
      ...(channel && (CHANNELS as readonly string[]).includes(channel.toUpperCase())
        ? { channel: channel.toUpperCase() as PrismaChannelKind }
        : {}),
    };

    // Stream in chunks so we don't allocate a giant array for tenants with
    // hundreds of thousands of opt-outs.
    const PAGE = 1000;
    let cursor: string | null = null;
    while (true) {
      const batch: any = await this.prisma.suppressionEntry.findMany({
        where,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        orderBy: { id: 'asc' },
        take: PAGE,
        select: {
          id: true,
          channel: true,
          identifier: true,
          reason: true,
          metadataJson: true,
        },
      });
      if (batch.length === 0) break;
      for (const e of batch) {
        const note =
          e.metadataJson && typeof e.metadataJson === 'object' && 'note' in (e.metadataJson as Record<string, unknown>)
            ? String((e.metadataJson as Record<string, unknown>).note ?? '')
            : '';
        res.write(`${e.channel},${csvEscape(e.identifier)},${e.reason},${csvEscape(note)}\n`);
      }
      if (batch.length < PAGE) break;
      cursor = batch[batch.length - 1].id;
    }
    res.end();
  }
}

// ---------- CSV helpers (small + spec-correct enough for our shape) ----------

interface ParsedRow {
  line: number;
  channel?: string;
  identifier?: string;
  reason?: string;
  note?: string;
}

function parseCsv(input: string): ParsedRow[] {
  const lines = splitCsvLines(input);
  if (lines.length === 0) return [];
  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase().trim());
  const idx = {
    channel: header.indexOf('channel'),
    identifier: header.indexOf('identifier'),
    reason: header.indexOf('reason'),
    note: header.indexOf('note'),
  };

  const rows: ParsedRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    const cols = parseCsvLine(raw);
    rows.push({
      line: i + 1,
      channel: idx.channel >= 0 ? cols[idx.channel] : undefined,
      identifier: idx.identifier >= 0 ? cols[idx.identifier] : undefined,
      reason: idx.reason >= 0 ? cols[idx.reason] : undefined,
      note: idx.note >= 0 ? cols[idx.note] : undefined,
    });
  }
  return rows;
}

function splitCsvLines(input: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inQuotes = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      if (inQuotes && input[i + 1] === '"') {
        buf += '""';
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      buf += ch;
      continue;
    }
    if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (buf.length > 0 || out.length > 0) out.push(buf);
      buf = '';
      // collapse \r\n
      if (ch === '\r' && input[i + 1] === '\n') i++;
      continue;
    }
    buf += ch;
  }
  if (buf.length > 0) out.push(buf);
  return out;
}

function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        buf += '"';
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === ',' && !inQuotes) {
      out.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  out.push(buf);
  return out.map((c) => c.trim());
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}
