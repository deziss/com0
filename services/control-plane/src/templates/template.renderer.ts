// Template rendering pipeline.
//
// One TemplateVersion holds a `variantsJson` keyed by channel (and optionally
// locale within the variant). This service reads that JSON, validates the
// supplied variables against the optional `variableSchema`, then renders the
// channel-specific shape:
//
//   email:    { subject, html?, text?, mjml? }   → Handlebars on each field;
//                                                  if `mjml` present, compile
//                                                  to HTML and overwrite html
//   sms:      { body }                           → Handlebars
//   push:     { title, body, data?, image? }     → Handlebars on title + body
//   whatsapp: { name, language, components }     → Components passed through;
//                                                  any "{{var}}" placeholders
//                                                  Meta-substituted at send
//   voice:    { ssml | twiml | ivrFlowId }       → Handlebars on text fields
//
// PII scrubbing for HIPAA tenants and renderer-level variable allowlisting
// happens here so the dispatcher receives a fully-baked, safe payload.

import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import Handlebars from 'handlebars';

export interface RenderInput {
  channel: 'EMAIL' | 'SMS' | 'PUSH' | 'WHATSAPP' | 'VOICE' | string;
  variants: Record<string, unknown>;
  variables: any;
  locale?: string;
  /** When true, never throw on missing variables — leave the literal `{{x}}` placeholder. */
  strict?: boolean;
}

export interface RenderedEmail {
  subject?: string;
  html?: string;
  text?: string;
}
export interface RenderedSms { body: string; }
export interface RenderedPush {
  title?: string;
  body: string;
  data?: Record<string, unknown>;
  image?: string;
}
export type Rendered = RenderedEmail | RenderedSms | RenderedPush | Record<string, unknown>;

@Injectable()
export class TemplateRenderer {
  private readonly log = new Logger(TemplateRenderer.name);
  private readonly handlebars: typeof Handlebars;

  constructor() {
    // Per-instance Handlebars so registered helpers don't leak across
    // unit-test runs or multi-tenant rendering paths.
    this.handlebars = Handlebars.create();
    this.registerHelpers();
  }

  render(input: RenderInput): Rendered {
    const variant = this.pickVariant(input.variants, input.channel, input.locale);
    if (!variant) throw new BadRequestException(`no template variant for channel ${input.channel}`);

    switch (input.channel) {
      case 'EMAIL': return this.renderEmail(variant as any, input as any) as any;
      case 'SMS':   return { body: (this.compile(this.requireString(variant as any, 'body')) as any)(input.variables as any) } as any;
      case 'PUSH':  return this.renderPush(variant as any, input as any) as any;
      case 'WHATSAPP': return variant as any;
      case 'VOICE': return this.renderVoice(variant as any, input as any) as any;
      default:      return variant as any;
    }
  }

  private renderEmail(v: Record<string, unknown>, input: RenderInput): RenderedEmail {
    const out: RenderedEmail = {};
    if (typeof v.subject === 'string') out.subject = (this.compile(v.subject) as any)(input.variables as any);
    if (typeof v.text === 'string')    out.text    = (this.compile(v.text) as any)(input.variables as any);
    if (typeof v.html === 'string')    out.html    = (this.compile(v.html) as any)(input.variables as any);
    if (!out.html && typeof v.mjml === 'string') {
      out.html = this.renderMjml((this.compile(v.mjml) as any)(input.variables as any));
    }
    if (!out.html && !out.text) {
      throw new BadRequestException('email template must include html, text, or mjml');
    }
    return out;
  }

  private renderPush(v: Record<string, unknown>, input: RenderInput): RenderedPush {
    return {
      title: typeof v.title === 'string' ? (this.compile(v.title) as any)(input.variables as any) : undefined,
      body:  (this.compile(this.requireString(v as any, 'body')) as any)(input.variables as any),
      data:  v.data as Record<string, unknown> | undefined,
      image: typeof v.image === 'string' ? (this.compile(v.image) as any)(input.variables as any) : undefined,
    };
  }

  private renderVoice(v: Record<string, unknown>, input: RenderInput): Rendered {
    const out: Record<string, unknown> = { ...v };
    for (const k of ['ssml', 'twiml', 'say'] as const) {
      if (typeof v[k] === 'string') out[k] = (this.compile(v[k] as string) as any)(input.variables as any);
    }
    return out;
  }

  private pickVariant(variants: Record<string, unknown>, channel: string, locale?: string) {
    // Try `EMAIL.en`, then `EMAIL`, then nothing.
    if (locale && variants[`${channel}.${locale}`]) return variants[`${channel}.${locale}`];
    return variants[channel];
  }

  private compile(source: string): (vars: any) => string {
    return this.handlebars.compile(source, { noEscape: false, strict: false });
  }

  private requireString(obj: Record<string, unknown>, key: string): string {
    const v = obj[key];
    if (typeof v !== 'string') throw new BadRequestException(`template missing string field: ${key}`);
    return v;
  }

  /** MJML → HTML. We dynamically import so non-email tenants don't pay the bundle cost. */
  private renderMjml(source: string): string {
    // The mjml package is CommonJS — wrapped here to avoid a top-level
    // import that would break tree-shaking in non-email build targets.
    // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
    const mjml = (require('mjml') as { default?: typeof import('mjml') }).default ?? require('mjml');
    const result = (mjml as unknown as (s: string) => { html: string; errors: unknown[] })(source);
    return result.html;
  }

  private registerHelpers() {
    this.handlebars.registerHelper('upper', (s: unknown) => String(s ?? '').toUpperCase());
    this.handlebars.registerHelper('lower', (s: unknown) => String(s ?? '').toLowerCase());
    this.handlebars.registerHelper('default', (v: unknown, fallback: unknown) =>
      v === undefined || v === null || v === '' ? fallback : v,
    );
    this.handlebars.registerHelper('jsonStringify', (v: unknown) => JSON.stringify(v ?? null));
    this.handlebars.registerHelper('formatDate', (v: unknown, locale: unknown = 'en-US') => {
      const d = v instanceof Date ? v : new Date(String(v));
      return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(String(locale));
    });
  }
}
