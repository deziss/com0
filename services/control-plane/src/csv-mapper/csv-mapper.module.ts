import { Module } from '@nestjs/common';
import { CsvMapperService } from './csv-mapper.service.js';
import { CsvMapperController } from './csv-mapper.controller.js';

@Module({
  controllers: [CsvMapperController],
  providers: [CsvMapperService],
  exports: [CsvMapperService],
})
export class CsvMapperModule {}
