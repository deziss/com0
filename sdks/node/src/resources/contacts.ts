import type { HttpClient } from '../internal/http.js';

export interface Contact {
  id: string;
  externalId?: string;
  email?: string;
  phoneE164?: string;
  whatsappE164?: string;
  firstName?: string;
  lastName?: string;
  attributes?: Record<string, unknown>;
  consent: { email: boolean; sms: boolean; whatsapp: boolean; push: boolean; voice: boolean };
  createdAt: string;
  updatedAt: string;
}

export interface UpsertContactInput {
  externalId?: string;
  email?: string;
  phoneE164?: string;
  whatsappE164?: string;
  firstName?: string;
  lastName?: string;
  attributes?: Record<string, unknown>;
  consent?: Partial<Contact['consent']>;
}

export class ContactsResource {
  constructor(private readonly http: HttpClient) {}

  async upsert(input: UpsertContactInput): Promise<Contact> {
    return this.http.request<Contact>({ method: 'POST', path: '/v1/contacts', body: input });
  }

  async get(id: string): Promise<Contact> {
    return this.http.request<Contact>({ method: 'GET', path: `/v1/contacts/${encodeURIComponent(id)}` });
  }

  async list(query: { limit?: number; cursor?: string; email?: string; phone?: string } = {}): Promise<{
    items: Contact[];
    nextCursor?: string;
  }> {
    return this.http.request({ method: 'GET', path: '/v1/contacts', query });
  }
}
