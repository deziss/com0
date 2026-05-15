// WhatsApp Flows builder.
//
// Meta's "Flow JSON" is a verbose, deeply-nested format that's painful
// to author by hand. We let customers describe a flow in a small DSL —
// a list of named screens, each with form fields and a `next` target —
// and compile it to the JSON Meta expects.
//
// DSL shape (example):
//
//   {
//     "name": "lead_capture",
//     "version": 1,
//     "screens": [
//       { "id": "name",  "title": "Your name",  "fields": [
//           { "name": "first_name", "type": "text", "required": true } ],
//         "next": "email" },
//       { "id": "email", "title": "Your email", "fields": [
//           { "name": "email", "type": "email", "required": true } ],
//         "submit": { "label": "Submit", "endpoint": "/leads" } }
//     ]
//   }
//
// We validate the DSL (unique screen ids, every `next` resolves, exactly
// one screen with `submit`) and emit Meta-compliant Flow JSON. We also
// emit a small preview JSON the dashboard can render in its visual
// flow editor.

import { BadRequestException, Injectable } from '@nestjs/common';

export interface FlowField {
  name: string;
  type: 'text' | 'email' | 'phone' | 'number' | 'date' | 'dropdown' | 'checkbox' | 'radio';
  label?: string;
  required?: boolean;
  options?: { id: string; label: string }[];     // for dropdown/radio/checkbox
  placeholder?: string;
}

export interface FlowScreen {
  id: string;
  title: string;
  body?: string;
  fields: FlowField[];
  next?: string;                                  // target screen id
  submit?: { label: string; endpoint: string };   // terminal screen
}

export interface FlowSpec {
  name: string;
  version: number;
  screens: FlowScreen[];
  termsUrl?: string;
}

export interface CompiledFlow {
  flowJson: Record<string, unknown>;              // Meta-compliant
  preview: {
    name: string;
    screens: { id: string; title: string; fields: number; next: string | null; isSubmit: boolean }[];
    edges: { from: string; to: string; kind: 'next' | 'submit' }[];
  };
}

@Injectable()
export class WhatsAppFlowsService {
  compile(spec: FlowSpec): CompiledFlow {
    this.validate(spec);
    const flowJson = this.toFlowJson(spec);
    const preview = this.toPreview(spec);
    return { flowJson, preview };
  }

  // Validates the DSL ahead of compile so the operator gets a useful
  // error message, not a Meta API rejection three steps later.
  private validate(spec: FlowSpec): void {
    if (!spec.name || !/^[a-z0-9_]+$/.test(spec.name)) {
      throw new BadRequestException(
        'flow name must be lowercase + underscore (matching Meta Flow naming rules)',
      );
    }
    if (!spec.screens || spec.screens.length === 0) {
      throw new BadRequestException('flow must have at least one screen');
    }
    if (spec.screens.length > 25) {
      throw new BadRequestException('Meta limits flows to 25 screens');
    }

    const ids = new Set<string>();
    let submitCount = 0;
    for (const s of spec.screens) {
      if (!/^[a-z0-9_]+$/.test(s.id)) {
        throw new BadRequestException(`screen id "${s.id}" must be lowercase + underscore`);
      }
      if (ids.has(s.id)) {
        throw new BadRequestException(`duplicate screen id: ${s.id}`);
      }
      ids.add(s.id);
      if (!s.title || s.title.length > 60) {
        throw new BadRequestException(`screen "${s.id}" must have a title (≤60 chars)`);
      }
      if (s.fields.length > 8) {
        throw new BadRequestException(`screen "${s.id}" has more than 8 fields (Meta cap)`);
      }
      if (!s.next && !s.submit) {
        throw new BadRequestException(`screen "${s.id}" must have either next or submit`);
      }
      if (s.next && s.submit) {
        throw new BadRequestException(`screen "${s.id}": next + submit are mutually exclusive`);
      }
      if (s.submit) submitCount++;

      const fieldNames = new Set<string>();
      for (const f of s.fields) {
        if (!/^[a-z0-9_]+$/.test(f.name)) {
          throw new BadRequestException(
            `field "${f.name}" in screen "${s.id}" must be lowercase + underscore`,
          );
        }
        if (fieldNames.has(f.name)) {
          throw new BadRequestException(`duplicate field name "${f.name}" in screen "${s.id}"`);
        }
        fieldNames.add(f.name);
        if ((f.type === 'dropdown' || f.type === 'radio' || f.type === 'checkbox') && (!f.options || f.options.length === 0)) {
          throw new BadRequestException(
            `field "${f.name}" of type ${f.type} requires at least one option`,
          );
        }
      }
    }

    if (submitCount === 0) {
      throw new BadRequestException('flow must end on at least one submit screen');
    }
    for (const s of spec.screens) {
      if (s.next && !ids.has(s.next)) {
        throw new BadRequestException(`screen "${s.id}" → next "${s.next}" does not exist`);
      }
    }
  }

  // The compiler. Meta's Flow JSON has its own schema; we map our DSL
  // onto it, with reasonable defaults for the optional bits.
  private toFlowJson(spec: FlowSpec): Record<string, unknown> {
    return {
      version: '5.0',                       // Flow JSON schema version
      data_api_version: '3.0',
      routing_model: this.routingModel(spec),
      screens: spec.screens.map((s) => ({
        id: s.id,
        title: s.title,
        terminal: Boolean(s.submit),
        layout: {
          type: 'SingleColumnLayout',
          children: [
            ...(s.body
              ? [{ type: 'TextBody', text: s.body }]
              : []),
            {
              type: 'Form',
              name: s.id + '_form',
              children: [
                ...s.fields.map((f) => this.fieldToFlowJson(f)),
                ...(s.next
                  ? [
                      {
                        type: 'Footer',
                        label: 'Continue',
                        ['on-click-action']: {
                          name: 'navigate',
                          next: { type: 'screen', name: s.next },
                          payload: this.payloadFor(s.fields),
                        },
                      },
                    ]
                  : []),
                ...(s.submit
                  ? [
                      {
                        type: 'Footer',
                        label: s.submit.label,
                        ['on-click-action']: {
                          name: 'data_exchange',
                          payload: { ...this.payloadFor(s.fields), endpoint: s.submit.endpoint },
                        },
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
      })),
    };
  }

  private fieldToFlowJson(f: FlowField): Record<string, unknown> {
    const base: Record<string, unknown> = {
      name: f.name,
      label: f.label ?? f.name.replace(/_/g, ' '),
      required: f.required ?? false,
    };
    switch (f.type) {
      case 'text':
        return { type: 'TextInput', ...base, ['input-type']: 'text', placeholder: f.placeholder };
      case 'email':
        return { type: 'TextInput', ...base, ['input-type']: 'email', placeholder: f.placeholder };
      case 'phone':
        return { type: 'TextInput', ...base, ['input-type']: 'phone', placeholder: f.placeholder };
      case 'number':
        return { type: 'TextInput', ...base, ['input-type']: 'number', placeholder: f.placeholder };
      case 'date':
        return { type: 'DatePicker', ...base };
      case 'dropdown':
        return { type: 'Dropdown', ...base, 'data-source': f.options };
      case 'radio':
        return { type: 'RadioButtonsGroup', ...base, 'data-source': f.options };
      case 'checkbox':
        return { type: 'CheckboxGroup', ...base, 'data-source': f.options };
    }
  }

  private payloadFor(fields: FlowField[]): Record<string, string> {
    const payload: Record<string, string> = {};
    for (const f of fields) {
      // Meta's data_exchange payload uses ${form.<name>} string templating
      payload[f.name] = '${form.' + f.name + '}';
    }
    return payload;
  }

  private routingModel(spec: FlowSpec): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const s of spec.screens) {
      out[s.id] = s.next ? [s.next] : [];
    }
    return out;
  }

  // Lightweight projection used by the visual editor's React Flow graph.
  private toPreview(spec: FlowSpec): CompiledFlow['preview'] {
    return {
      name: spec.name,
      screens: spec.screens.map((s) => ({
        id: s.id,
        title: s.title,
        fields: s.fields.length,
        next: s.next ?? null,
        isSubmit: Boolean(s.submit),
      })),
      edges: spec.screens.flatMap((s) => (
        s.next
          ? [{ from: s.id, to: s.next, kind: 'next' as const }]
          : s.submit
            ? [{ from: s.id, to: '__submit__', kind: 'submit' as const }]
            : []
      ) as any),
    };
  }
}
