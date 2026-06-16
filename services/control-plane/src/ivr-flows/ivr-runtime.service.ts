// IVR call-flow runtime — turns a published flow's node graph into TwiML, one
// call turn at a time.
//
// Inbound call lands at the Go inbound-receiver (POST /webhooks/twilio/voice),
// which proxies to the control-plane internal endpoints backed by this service:
//
//   start(to, from, callSid)  → resolve number → flow → startSession →
//                               render the segment from the flow's start node.
//   gather(callSid, digits)   → resolve the branch for the pressed digit →
//                               advance the session → render the next segment.
//
// A "segment" is the chain of non-interactive nodes (say/play/pause/noop)
// followed by exactly one stopping node — a gather (emit <Gather>, wait for the
// next turn), a transfer/dial/hangup (terminal), or an agent handoff (redirect
// to the voice-agent bridge). The session's current_node is left pointing at
// the stopping gather node so the next gather turn resolves its branches.
//
// The node-graph DSL is the same one IvrFlowsService validates:
//   { start: "greet", nodes: { greet: { type, next?, branches?, ...args } } }

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service.js';
import { IvrFlowsService } from './ivr-flows.service.js';

interface NodeDef {
  type: string;
  next?: string;
  branches?: Record<string, string> | Array<{ match: string; next: string }>;
  [k: string]: unknown;
}

@Injectable()
export class IvrRuntimeService {
  private readonly log = new Logger(IvrRuntimeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly flows: IvrFlowsService,
  ) {}

  // Public base URL of the inbound-receiver edge — gather <Gather action> URLs
  // must point back here so Twilio posts the pressed digits to the proxy.
  private voiceBaseUrl(): string {
    return (process.env.COM0_VOICE_PUBLIC_BASE_URL ?? 'http://localhost:8080').replace(/\/$/, '');
  }

  // ---------- Turn 1: inbound call ---------------------------------------

  async start(input: { to: string; from?: string; callSid: string }): Promise<string> {
    const binding = await this.resolveFlow(input.to);
    if (!binding) {
      this.log.warn(`no IVR flow bound for number ${input.to}`);
      return sayHangup('Sorry, this number is not configured. Goodbye.');
    }

    let session;
    try {
      session = await this.flows.startSession({
        tenantId: binding.tenantId,
        projectId: binding.projectId,
        flowId: binding.flowId,
        callId: input.callSid,
        fromNumber: input.from,
        toNumber: input.to,
      });
    } catch (err) {
      this.log.warn(`startSession failed for ${input.callSid}: ${(err as Error).message}`);
      return sayHangup('Sorry, we hit a problem starting this call. Goodbye.');
    }

    const { nodes } = await this.definitionFor(session.flowVersionId);
    return this.renderSegment(input.callSid, session.currentNode ?? '', nodes);
  }

  // ---------- Turn N: a Gather posted digits/speech -----------------------

  async gather(input: { callSid: string; digits?: string; speech?: string }): Promise<string> {
    let session;
    try {
      session = await this.flows.getSessionByCallId(input.callSid);
    } catch {
      return sayHangup('This call session has expired. Goodbye.');
    }
    if (session.status !== 'ACTIVE' || !session.currentNode) {
      return hangup();
    }

    const { nodes } = await this.definitionFor(session.flowVersionId);
    const here = nodes[session.currentNode];
    if (!here) {
      await this.flows.completeSession(input.callSid, 'FAILED');
      return hangup();
    }

    const next = this.resolveBranch(here, input);
    if (!next || !nodes[next]) {
      await this.flows.completeSession(input.callSid, 'COMPLETED');
      return sayHangup('Thank you. Goodbye.');
    }
    await this.setCurrentNode(input.callSid, next, input.digits ?? input.speech);
    return this.renderSegment(input.callSid, next, nodes);
  }

  // ---------- Number → flow resolution -----------------------------------

  private async resolveFlow(
    toNumber: string,
  ): Promise<{ tenantId: string; projectId: string; flowId: string } | null> {
    // Preferred: an explicit number→flow binding.
    const bound = await this.prisma
      .$queryRawUnsafe<{ flow_id: string; tenant_id: string; project_id: string }[]>(
        `SELECT b.flow_id, s.tenant_id, s.project_id
         FROM sender_identities s
         JOIN ivr_number_bindings b ON b.sender_id = s.id
         WHERE s.address = $1 AND s.channel = 'VOICE'
         LIMIT 1`,
        toNumber,
      )
      .catch(() => [] as { flow_id: string; tenant_id: string; project_id: string }[]);
    if (bound[0]) {
      return {
        tenantId: bound[0].tenant_id,
        projectId: bound[0].project_id,
        flowId: bound[0].flow_id,
      };
    }

    // Fallback: the project's default flow for the project that owns the number.
    const def = await this.prisma
      .$queryRawUnsafe<{ id: string; tenant_id: string; project_id: string }[]>(
        `SELECT f.id, f.tenant_id, f.project_id
         FROM sender_identities s
         JOIN ivr_flows f ON f.project_id = s.project_id AND f.is_default = TRUE
         WHERE s.address = $1 AND s.channel = 'VOICE'
         LIMIT 1`,
        toNumber,
      )
      .catch(() => [] as { id: string; tenant_id: string; project_id: string }[]);
    if (def[0]) {
      return { tenantId: def[0].tenant_id, projectId: def[0].project_id, flowId: def[0].id };
    }
    return null;
  }

  private async definitionFor(
    flowVersionId: string,
  ): Promise<{ nodes: Record<string, NodeDef> }> {
    const v = await this.flows.getVersion(flowVersionId);
    const nodes = ((v.definition as Record<string, unknown>).nodes ?? {}) as Record<string, NodeDef>;
    return { nodes };
  }

  // Resolve the next node from a stopping node given the caller's input.
  private resolveBranch(node: NodeDef, input: { digits?: string; speech?: string }): string | null {
    const b = node.branches;
    if (!b) return (node.next as string) ?? null;
    if (Array.isArray(b)) {
      // recognize-style: first regex match on the transcript wins.
      if (input.speech) {
        for (const branch of b) {
          try {
            if (new RegExp(branch.match, 'i').test(input.speech)) return branch.next;
          } catch {
            // ignore a malformed author regex; fall through to default
          }
        }
      }
      const dflt = b.find((x) => x.match === '_default');
      return dflt?.next ?? null;
    }
    // gather-style: digit → node, with _default fallback.
    if (input.digits != null && b[input.digits]) return b[input.digits];
    return b._default ?? null;
  }

  private async setCurrentNode(callId: string, node: string, lastInput?: string): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      `UPDATE ivr_sessions
         SET current_node = $1,
             last_step_at = now(),
             steps = steps || $2::jsonb,
             variables = variables || $3::jsonb
       WHERE call_id = $4`,
      node,
      JSON.stringify([{ at: new Date().toISOString(), to: node, input: lastInput ?? null }]),
      JSON.stringify(lastInput ? { lastInput } : {}),
      callId,
    );
  }

  // ---------- Segment rendering ------------------------------------------
  //
  // Walk the `next` chain from `startNode`, emitting TwiML, until a stopping
  // node. Persist current_node = the stopping gather node so the next gather
  // turn resolves from it; terminal nodes complete the session.

  private async renderSegment(
    callId: string,
    startNode: string,
    nodes: Record<string, NodeDef>,
  ): Promise<string> {
    const parts: string[] = [];
    let cursor: string | null = startNode;
    const guard = new Set<string>(); // cycle guard for non-interactive chains

    while (cursor) {
      const node: NodeDef | undefined = nodes[cursor];
      if (!node) break;
      if (guard.has(cursor)) {
        this.log.warn(`ivr cycle detected at node ${cursor} (call ${callId})`);
        break;
      }
      guard.add(cursor);

      switch (node.type) {
        case 'say':
          parts.push(sayVerb(node));
          cursor = (node.next as string) ?? null;
          break;
        case 'play':
          parts.push(`<Play>${xmlEscape(asString(node.url))}</Play>`);
          cursor = (node.next as string) ?? null;
          break;
        case 'pause':
        case 'noop':
          if (node.type === 'pause' && node.length != null) {
            parts.push(`<Pause length="${Number(node.length) || 1}"/>`);
          }
          cursor = (node.next as string) ?? null;
          break;
        case 'gather':
        case 'recognize': {
          // Interactive stop: emit <Gather> wrapping its prompt; wait for input.
          await this.setCurrentNode(callId, cursor);
          const input =
            node.type === 'recognize'
              ? 'speech'
              : asString(node.input) || 'dtmf';
          const action = `${this.voiceBaseUrl()}/webhooks/twilio/voice/gather`;
          let g = `<Gather input="${xmlAttr(input)}" action="${xmlAttr(action)}" method="POST"`;
          const numDigits = asString(node.numDigits);
          if (input.includes('dtmf') && numDigits) g += ` numDigits="${xmlAttr(numDigits)}"`;
          if (input.includes('speech')) g += ` speechTimeout="auto"`;
          g += '>';
          const prompt = asString(node.text) || asString(node.prompt);
          if (prompt) g += sayVerb({ type: 'say', text: prompt, voice: node.voice, language: node.language });
          g += '</Gather>';
          parts.push(g);
          // If the caller never responds, reprompt by redirecting back to start.
          parts.push(`<Redirect method="POST">${xmlEscape(action)}</Redirect>`);
          return wrap(parts);
        }
        case 'transfer':
        case 'dial': {
          const to = asString(node.to);
          const callerId = asString(node.callerId);
          let d = '<Dial';
          if (callerId) d += ` callerId="${xmlAttr(callerId)}"`;
          const timeout = asString(node.timeout);
          if (timeout) d += ` timeout="${xmlAttr(timeout)}"`;
          d += `>${xmlEscape(to)}</Dial>`;
          parts.push(d);
          await this.flows.completeSession(callId, 'TRANSFERRED');
          return wrap(parts);
        }
        case 'record': {
          const action = `${this.voiceBaseUrl()}/webhooks/twilio/voice/gather`;
          const maxLen = asString(node.maxLength) || '120';
          let rec = `<Record action="${xmlAttr(action)}" maxLength="${xmlAttr(maxLen)}"`;
          if (asString(node.transcribe) === 'true') rec += ` transcribe="true"`;
          rec += '/>';
          parts.push(rec);
          // Recording posts to the same turn endpoint; leave session active.
          await this.setCurrentNode(callId, cursor);
          return wrap(parts);
        }
        case 'agent': {
          // Hand the call to the AI voice bridge (inbound-receiver /v1/voice/agent).
          const agentId = asString(node.agentId);
          const conv = asString(node.conversationId);
          const url = `${this.voiceBaseUrl()}/v1/voice/agent?agentId=${encodeURIComponent(
            agentId,
          )}&conversationId=${encodeURIComponent(conv)}`;
          parts.push(`<Redirect method="POST">${xmlEscape(url)}</Redirect>`);
          return wrap(parts);
        }
        case 'hangup':
          parts.push('<Hangup/>');
          await this.flows.completeSession(callId, 'HANGUP');
          return wrap(parts);
        default:
          // Unknown node type — end gracefully rather than emit invalid TwiML.
          this.log.warn(`ivr unknown node type "${node.type}" (call ${callId})`);
          cursor = (node.next as string) ?? null;
          break;
      }
    }

    // Chain ran out without an interactive/terminal node — end the call.
    parts.push('<Hangup/>');
    await this.flows.completeSession(callId, 'COMPLETED').catch(() => undefined);
    return wrap(parts);
  }
}

// ---------- TwiML helpers --------------------------------------------------

function sayVerb(node: { text?: unknown; voice?: unknown; language?: unknown; [k: string]: unknown }): string {
  const text = asString(node.text);
  const voice = asString(node.voice);
  const lang = asString(node.language);
  let s = '<Say';
  if (voice) s += ` voice="${xmlAttr(voice)}"`;
  if (lang) s += ` language="${xmlAttr(lang)}"`;
  s += `>${xmlEscape(text)}</Say>`;
  return s;
}

function wrap(parts: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${parts.join('')}</Response>`;
}

function sayHangup(text: string): string {
  return wrap([`<Say>${xmlEscape(text)}</Say>`, '<Hangup/>']);
}

function hangup(): string {
  return wrap(['<Hangup/>']);
}

function asString(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  return String(v);
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function xmlAttr(s: string): string {
  return xmlEscape(s).replace(/"/g, '&quot;');
}
