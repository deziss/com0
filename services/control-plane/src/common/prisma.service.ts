import { Injectable, OnModuleDestroy, OnModuleInit, Logger } from '@nestjs/common';
import { PrismaClient } from '@com0/prisma';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  async onModuleInit() {
    let retries = 10;
    while (retries > 0) {
      try {
        await this.$connect();
        this.logger.log('Prisma connected');
        return;
      } catch (err) {
        retries--;
        this.logger.warn(
          `Failed to connect to database. Retrying in 3 seconds... (${retries} retries left). Error: ${err instanceof Error ? err.message : String(err)}`
        );
        if (retries === 0) {
          this.logger.error('Could not connect to database after all retries');
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, 3000));
      }
    }
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }

  /**
   * Run `fn` with the Postgres GUC `app.current_tenant_id` set so that every
   * RLS-enabled query is scoped to this tenant. Returns the function's value.
   */
  async withTenant<T>(tenantId: string, fn: (tx: PrismaClient) => Promise<T>): Promise<T> {
    return this.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_tenant_id', $1, true)`, tenantId);
      return fn(tx as unknown as PrismaClient);
    });
  }
}
