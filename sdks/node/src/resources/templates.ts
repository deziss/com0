import type { HttpClient } from '../internal/http.js';

export class TemplatesResource {
  constructor(private readonly http: HttpClient) {}

  async list() {
    return this.http.request<{ items: unknown[] }>({ method: 'GET', path: '/v1/templates' });
  }

  async get(id: string) {
    return this.http.request({ method: 'GET', path: `/v1/templates/${encodeURIComponent(id)}` });
  }

  async render(id: string, variables: Record<string, unknown>) {
    return this.http.request({
      method: 'POST',
      path: `/v1/templates/${encodeURIComponent(id)}/render`,
      body: { variables },
    });
  }
}
