// Operator notes endpoints.

import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '@nestjs/passport';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { ConversationNotesService } from './notes.service.js';

class CreateNoteDto {
  @IsString() @MaxLength(8192) body!: string;
}

class EditNoteDto {
  @IsString() @MaxLength(8192) body!: string;
}

class PinNoteDto {
  @IsBoolean() pinned!: boolean;
}

@ApiTags('conversations')
@ApiBearerAuth('jwt')
@UseGuards(AuthGuard('jwt'))
@Controller('tenants/:tenantId/projects/:projectId/conversations/:conversationId/notes')
export class ConversationNotesController {
  constructor(private readonly notes: ConversationNotesService) {}

  @Get()
  @ApiOperation({
    summary:
      'List internal notes on a conversation. Visible to project members only — never to the ' +
      'customer. Pinned notes float to the top.',
  })
  list(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
  ) {
    return this.notes.list(tenantId, projectId, conversationId);
  }

  @Post()
  @ApiOperation({
    summary:
      'Add a note. `@handle` mentions are extracted and resolved to project members; the ' +
      'realtime hub fans out a push to each mentioned user.',
  })
  create(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('conversationId') conversationId: string,
    @Body() dto: CreateNoteDto,
  ) {
    const user = req.user as { id: string };
    return this.notes.create({ tenantId, projectId, conversationId, authorId: user.id, body: dto.body });
  }

  @Patch(':noteId')
  @ApiOperation({ summary: 'Edit a note. Only the original author can edit; sets `editedAt`.' })
  edit(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Body() dto: EditNoteDto,
  ) {
    const user = req.user as { id: string };
    return this.notes.edit(tenantId, projectId, noteId, { authorId: user.id, body: dto.body });
  }

  @Patch(':noteId/pin')
  @ApiOperation({ summary: 'Pin / unpin a note so it floats to the top of the pane.' })
  pin(
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
    @Body() dto: PinNoteDto,
  ) {
    return this.notes.pin(tenantId, projectId, noteId, dto.pinned);
  }

  @Delete(':noteId')
  @HttpCode(204)
  @ApiOperation({ summary: 'Soft-delete a note. Only the author can delete.' })
  async remove(
    @Req() req: Request,
    @Param('tenantId') tenantId: string,
    @Param('projectId') projectId: string,
    @Param('noteId') noteId: string,
  ) {
    const user = req.user as { id: string };
    await this.notes.remove(tenantId, projectId, noteId, user.id);
  }
}
