import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import type { Response } from 'express';
import { AuditExportService } from './export.service.js';

@ApiTags('audit')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/audit/export')
export class AuditExportController {
  constructor(private readonly exporter: AuditExportService) {}

  @Get('csv')
  @ApiOperation({
    summary:
      'Stream the audit log as CSV for the given window. Each row carries its hash + the ' +
      'previous-row hash so the recipient can independently verify the chain. The trailing ' +
      'X-Manifest header carries first/last hash + a SHA-256 of the body for integrity.',
  })
  async csv(
    @Param('tenantId') tenantId: string,
    @Query('since') since: string,
    @Query('until') until: string | undefined,
    @Query('actorId') actorId: string | undefined,
    @Query('action') action: string | undefined,
    @Query('resourceType') resourceType: string | undefined,
    @Res() res: Response,
  ) {
    const { stream, manifestPromise } = await this.exporter.export({
      tenantId,
      filter: { since, until, actorId, action, resourceType },
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="audit-${tenantId}-${since}.csv"`,
    );
    // The manifest fields land in trailers because they're computed
    // mid-stream. HTTP/1.1 requires advertising them up front.
    res.setHeader('Trailer', 'X-Audit-Rows, X-Audit-First-Hash, X-Audit-Last-Hash, X-Audit-Body-Sha256');

    stream.pipe(res, { end: false });
    stream.on('end', async () => {
      try {
        const m = await manifestPromise;
        res.addTrailers({
          'X-Audit-Rows': String(m.rowsExported),
          'X-Audit-First-Hash': m.firstRowHash ?? '',
          'X-Audit-Last-Hash': m.lastRowHash ?? '',
          'X-Audit-Body-Sha256': m.csvSha256,
        });
      } finally {
        res.end();
      }
    });
    stream.on('error', (err) => {
      // We've already started writing the body, so we can't change
      // status. Best we can do is end the response and rely on the
      // missing trailers to signal a partial export.
      res.end();
      void err;
    });
  }

  @Get('manifest')
  @ApiOperation({
    summary:
      'Run the export but only return the manifest (row counts, hashes). Useful for "is the ' +
      'evidence pull worth running?" precheck and for SOC 2 evidence collectors that just ' +
      'want the summary.',
  })
  async manifest(
    @Param('tenantId') tenantId: string,
    @Query('since') since: string,
    @Query('until') until: string | undefined,
    @Query('actorId') actorId: string | undefined,
    @Query('action') action: string | undefined,
    @Query('resourceType') resourceType: string | undefined,
  ) {
    const { stream, manifestPromise } = await this.exporter.export({
      tenantId,
      filter: { since, until, actorId, action, resourceType },
    });
    // Drain the stream into oblivion — we want only the manifest.
    stream.on('data', () => {});
    return manifestPromise;
  }
}
