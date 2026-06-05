import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from './prisma.service.js';

@Injectable()
export class TenantResolutionGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() === 'http') {
      const http = context.switchToHttp();
      const req = http.getRequest();

      if (req?.params && 'tenantId' in req.params) {
        const tenantId = req.params.tenantId;
        if (typeof tenantId === 'string' && tenantId.trim() !== '') {
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId);
          if (!isUuid) {
            const [tenant] = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
              `SELECT id FROM tenants WHERE slug = $1 AND deleted_at IS NULL LIMIT 1`,
              tenantId,
            );
            if (!tenant) {
              throw new NotFoundException(`Tenant not found for slug: ${tenantId}`);
            }
            req.params.tenantId = tenant.id;
          }
        }
      }
    }
    return true;
  }
}
