// Smart segment endpoints — NL phrase → DSL → preview, plus a direct
// DSL compile endpoint for power users who skip the LLM.

import { Body, Controller, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsNotEmptyObject, IsObject, IsString, MaxLength } from 'class-validator';
import { SegmentsService, type Clause } from './segments.service.js';

class FromPhraseDto {
  @IsString() @MaxLength(2000) phrase!: string;
}

class CompileDto {
  @IsObject() @IsNotEmptyObject() dsl!: Clause;
}

@ApiTags('segments')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/segments')
export class SegmentsController {
  constructor(private readonly segments: SegmentsService) {}

  @Post('from-phrase')
  @ApiOperation({
    summary:
      'Translate a natural-language description into our segment DSL, then compile + count + ' +
      'sample. The LLM never emits raw SQL — it emits the DSL, which we compile through a ' +
      'whitelist. Returns the DSL for the operator to inspect + edit.',
  })
  fromPhrase(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: FromPhraseDto,
  ) {
    return this.segments.fromNaturalLanguage({ tenantId, projectId, phrase: dto.phrase });
  }

  @Post('compile')
  @ApiOperation({
    summary:
      'Compile a hand-authored DSL clause. Same shape as `from-phrase` returns; useful when ' +
      'you save a segment in the editor and want a fresh count.',
  })
  compile(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Body() dto: CompileDto,
  ) {
    return this.segments.compile({ tenantId, projectId, dsl: dto.dsl });
  }
}
