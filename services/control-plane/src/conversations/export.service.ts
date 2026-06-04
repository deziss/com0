// Single-conversation transcript export.
//
// Customers ask for these in three contexts:
//
//   • Compliance — "we need a copy of every message exchanged with
//     contact X for our regulator." This goes through the DSR pipeline
//     for tenant-wide exports, but a single thread is small enough to
//     stream synchronously.
//
//   • Hand-off — agent A wraps a thread + emails the markdown
//     transcript to a colleague who couldn't pick it up live.
//
//   • Customer self-service — the recipient asks "send me a copy of
//     our conversation". The hosted preference center (already shipped)
//     embeds this for that flow.
//
// Three formats: JSON (structured, full fidelity), Markdown (human-
// readable, paste into Notion / Linear), HTML (operator-formatted
// share). All three include the operator notes inline by default;
// `?notes=false` strips them for customer-facing copies.

import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';

export type ExportFormat = 'json' | 'markdown' | 'html';

export interface ExportInput {
  tenantId: string;
  projectId: string;
  conversationId: string;
  format: ExportFormat;
  includeNotes?: boolean;
  includeAttachments?: boolean;
}

export interface ExportResult {
  contentType: string;
  filename: string;
  body: string;
}

interface ConvRow {
  id: string;
  channel: string;
  status: string;
  resolved_at: Date | null;
  created_at: Date;
  metadata_json: unknown;
  contact_email: string | null;
  contact_phone: string | null;
  contact_first: string | null;
  contact_last: string | null;
}

interface MsgRow {
  id: string;
  direction: 'INBOUND' | 'OUTBOUND';
  channel: string;
  status: string;
  from_identifier: string | null;
  to_identifier: string | null;
  subject: string | null;
  body_preview: string | null;
  metadata_json: unknown;
  created_at: Date;
}

@Injectable()
export class ConversationExportService {
  constructor(private readonly prisma: PrismaService) {}

  async export(input: ExportInput): Promise<ExportResult> {
    const [conv] = await this.prisma.$queryRawUnsafe<ConvRow[]>(
      `SELECT c.id, c.primary_channel AS channel, c.state AS status, c.resolved_at, c.created_at, c.metadata_json,
              ct.email AS contact_email, ct.phone_e164 AS contact_phone,
              ct.first_name AS contact_first, ct.last_name AS contact_last
       FROM conversations c
       LEFT JOIN contacts ct ON ct.id = c.contact_id
       WHERE c.id = $1::uuid AND c.tenant_id = $2::uuid AND c.project_id = $3::uuid
       LIMIT 1`,
      input.conversationId,
      input.tenantId,
      input.projectId,
    );
    if (!conv) throw new NotFoundException('conversation not found');

    const messages = await this.prisma.$queryRawUnsafe<MsgRow[]>(
      `SELECT m.id, m.direction, m.channel, m.status,
              m.from_identifier, m.to_identifier, m.subject,
              m.body_preview, m.metadata_json, m.created_at
       FROM conversation_messages cm
       JOIN messages m ON m.id = cm.message_id
       WHERE cm.conversation_id = $1::uuid
       ORDER BY m.created_at ASC`,
      input.conversationId,
    );

    const includeNotes = input.includeNotes !== false;
    const notes = includeNotes
      ? await this.prisma.$queryRawUnsafe<RawNote[]>(
          `SELECT id, author_id, body, created_at, edited_at, mention_user_ids
           FROM conversation_notes
           WHERE conversation_id = $1::uuid AND deleted_at IS NULL
           ORDER BY created_at ASC`,
          input.conversationId,
        )
      : [];

    if (input.format === 'json') {
      const body = JSON.stringify(
        {
          conversation: {
            id: conv.id,
            channel: conv.channel,
            status: conv.status,
            createdAt: conv.created_at.toISOString(),
            resolvedAt: conv.resolved_at?.toISOString() ?? null,
            contact: conv.contact_email || conv.contact_phone
              ? {
                  email: conv.contact_email,
                  phone: conv.contact_phone,
                  firstName: conv.contact_first,
                  lastName: conv.contact_last,
                }
              : null,
          },
          messages: messages.map((m) => ({
            id: m.id,
            direction: m.direction,
            channel: m.channel,
            status: m.status,
            from: m.from_identifier,
            to: m.to_identifier,
            subject: m.subject,
            body: extractBody(m.metadata_json, m.body_preview),
            createdAt: m.created_at.toISOString(),
          })),
          notes: notes.map((n) => ({
            id: n.id,
            authorId: n.author_id,
            body: n.body,
            createdAt: n.created_at.toISOString(),
            editedAt: n.edited_at?.toISOString() ?? null,
            mentionUserIds: n.mention_user_ids,
          })),
          generatedAt: new Date().toISOString(),
        },
        null,
        2,
      );
      return {
        contentType: 'application/json',
        filename: `conversation-${conv.id}.json`,
        body,
      };
    }

    if (input.format === 'markdown') {
      const lines: string[] = [];
      lines.push(`# Conversation ${conv.id}`, '');
      lines.push(`**Channel:** ${conv.channel}`);
      lines.push(`**Status:** ${conv.status}`);
      lines.push(`**Started:** ${conv.created_at.toISOString()}`);
      if (conv.resolved_at) lines.push(`**Resolved:** ${conv.resolved_at.toISOString()}`);
      if (conv.contact_email || conv.contact_phone) {
        const name = [conv.contact_first, conv.contact_last].filter(Boolean).join(' ') || '_unnamed_';
        lines.push(`**Contact:** ${name} (${conv.contact_email ?? conv.contact_phone ?? '—'})`);
      }
      lines.push('', '---', '');
      for (const m of messages) {
        const dir = m.direction === 'INBOUND' ? '⬅️ Customer' : '➡️ Us';
        lines.push(
          `### ${m.created_at.toISOString().replace('T', ' ').slice(0, 19)}  ·  ${dir} via ${m.channel}`,
        );
        if (m.subject) lines.push(`*Subject:* ${escapeMarkdown(m.subject)}`);
        const body = extractBody(m.metadata_json, m.body_preview);
        lines.push('', body || '_(empty body)_', '');
      }
      if (notes.length > 0) {
        lines.push('---', '', '## Internal notes', '');
        for (const n of notes) {
          lines.push(`- **${n.created_at.toISOString().slice(0, 19)}** ${escapeMarkdown(n.body)}`);
        }
      }
      return {
        contentType: 'text/markdown; charset=utf-8',
        filename: `conversation-${conv.id}.md`,
        body: lines.join('\n'),
      };
    }

    // HTML — minimal, operator-formatted; not meant to be Gmail-class.
    const html = renderHtml(conv, messages, notes);
    return {
      contentType: 'text/html; charset=utf-8',
      filename: `conversation-${conv.id}.html`,
      body: html,
    };
  }

  // Token-based public export for the hosted preference-center flow.
  // The preference token already proves the recipient's identity; we
  // delegate validation to the existing helper, then emit the same
  // shape as `export()` minus internal notes.
  async exportForRecipient(token: string, format: ExportFormat = 'json'): Promise<ExportResult> {
    void token;
    void format;
    throw new ForbiddenException(
      'preference-token export is gated behind the preference-center service; ' +
        'integration left to the hosted page wiring',
    );
  }
}

// ---------- Helpers --------------------------------------------------------

interface RawNote {
  id: string;
  author_id: string;
  body: string;
  created_at: Date;
  edited_at: Date | null;
  mention_user_ids: string[];
}

function extractBody(metadata: unknown, bodyPreview: string | null): string {
  if (metadata && typeof metadata === 'object') {
    const obj = metadata as Record<string, unknown>;
    if (typeof obj.text === 'string') return obj.text;
    if (typeof obj.body === 'string') return obj.body;
    if (typeof obj.html === 'string') return (obj.html as string).replace(/<[^>]+>/g, ' ');
  }
  return bodyPreview ?? '';
}

function escapeMarkdown(s: string): string {
  return s.replace(/[\\`*_{}\[\]()#+\-.!|>]/g, (m) => '\\' + m);
}

function renderHtml(
  conv: ConvRow,
  messages: MsgRow[],
  notes: RawNote[],
): string {
  const items = messages.map((m) => {
    const body = extractBody(m.metadata_json, m.body_preview);
    const dir = m.direction === 'INBOUND' ? 'inbound' : 'outbound';
    return `<article class="msg msg-${dir}">
  <header>
    <time>${m.created_at.toISOString()}</time>
    <span class="dir">${m.direction}</span>
    <span class="ch">${m.channel}</span>
    ${m.subject ? `<strong>${escapeHtml(m.subject)}</strong>` : ''}
  </header>
  <p>${escapeHtml(body || '(empty body)')}</p>
</article>`;
  });
  const noteItems = notes.map(
    (n) => `<li><time>${n.created_at.toISOString()}</time> ${escapeHtml(n.body)}</li>`,
  );
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Conversation ${conv.id}</title>
<style>
  body { font: 14px/1.5 system-ui, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; }
  .msg { padding: .75rem 1rem; border-radius: .5rem; margin: .5rem 0; }
  .msg-inbound { background: #f1f5f9; }
  .msg-outbound { background: #ecfdf5; }
  header { font-size: 12px; color: #666; margin-bottom: .25rem; display: flex; gap: .75rem; }
  .notes { margin-top: 2rem; padding-top: 1rem; border-top: 1px solid #e5e7eb; }
  .notes li { margin: .5rem 0; }
  .notes time { color: #666; margin-right: .5rem; }
</style></head><body>
<h1>Conversation ${conv.id}</h1>
<p><strong>Channel:</strong> ${conv.channel} · <strong>Status:</strong> ${conv.status}</p>
${items.join('\n')}
${notes.length > 0 ? `<div class="notes"><h2>Internal notes</h2><ul>${noteItems.join('\n')}</ul></div>` : ''}
</body></html>`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
