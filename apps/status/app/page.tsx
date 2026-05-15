import { revalidatePath } from 'next/cache';
import { SubscribeForm } from './SubscribeForm';

interface ComponentStatus {
  name: string;
  status: 'OPERATIONAL' | 'DEGRADED' | 'DOWN';
  latencyMs?: number;
  error?: string;
}

interface StatusResponse {
  overall: 'OPERATIONAL' | 'DEGRADED' | 'DOWN';
  components: ComponentStatus[];
  observedAt: string;
}

interface IncidentUpdate {
  id: string;
  status: string;
  body: string;
  createdAt: string;
}

interface Incident {
  id: string;
  title: string;
  summary: string | null;
  severity: 'MINOR' | 'MAJOR' | 'CRITICAL' | 'MAINTENANCE';
  status: string;
  affectedComponents: string[];
  startedAt: string;
  resolvedAt: string | null;
  updates: IncidentUpdate[];
}

interface IncidentsResponse {
  open: Incident[];
  recent: Incident[];
}

// Server-rendered with a 30s cache. Public uptime monitors hammer this; we
// don't want to fan out N probes per request when one stale-by-seconds
// snapshot is plenty.
export const revalidate = 30;

async function loadStatus(): Promise<StatusResponse | null> {
  const url = process.env.NEXT_PUBLIC_STATUS_URL ?? 'http://localhost:3000/health/status';
  try {
    const res = await fetch(url, { next: { revalidate: 30 } });
    if (!res.ok) return null;
    return (await res.json()) as StatusResponse;
  } catch {
    return null;
  }
}

async function loadIncidents(): Promise<IncidentsResponse> {
  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'http://localhost:3000';
  const url = `${apiBase.replace(/\/$/, '')}/v1/status/incidents`;
  try {
    const res = await fetch(url, { next: { revalidate: 30 } });
    if (!res.ok) return { open: [], recent: [] };
    return (await res.json()) as IncidentsResponse;
  } catch {
    return { open: [], recent: [] };
  }
}

const SEVERITY_TONE: Record<Incident['severity'], string> = {
  MINOR: 'bg-(--color-warning)/15',
  MAJOR: 'bg-(--color-warning)/30 text-(--color-warning)',
  CRITICAL: 'bg-(--color-danger)/15 text-(--color-danger)',
  MAINTENANCE: 'bg-(--color-bg-muted)',
};

const PILL_TONE: Record<ComponentStatus['status'], string> = {
  OPERATIONAL: 'bg-(--color-success)/15 text-(--color-success)',
  DEGRADED: 'bg-(--color-warning)/15',
  DOWN: 'bg-(--color-danger)/15 text-(--color-danger)',
};

const OVERALL_TONE: Record<StatusResponse['overall'], { label: string; cls: string }> = {
  OPERATIONAL: { label: 'All systems operational', cls: 'text-(--color-success)' },
  DEGRADED: { label: 'Partial outage', cls: 'text-(--color-warning)' },
  DOWN: { label: 'Major outage', cls: 'text-(--color-danger)' },
};

export default async function StatusPage() {
  const [data, incidents] = await Promise.all([loadStatus(), loadIncidents()]);

  return (
    <main className="min-h-screen px-6 py-12">
      <div className="max-w-3xl mx-auto space-y-8">
        <header className="text-center">
          <p className="text-xs uppercase tracking-wider text-(--color-fg-muted)">Com0 Status</p>
          <h1 className={`mt-2 text-4xl font-semibold ${data ? OVERALL_TONE[data.overall].cls : 'text-(--color-danger)'}`}>
            {data ? OVERALL_TONE[data.overall].label : 'Unable to reach API'}
          </h1>
          <p className="mt-2 text-sm text-(--color-fg-muted)">
            {data ? `Observed ${new Date(data.observedAt).toLocaleString()}` : 'Retry shortly.'}
          </p>
        </header>

        {data ? (
          <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) divide-y divide-(--color-border)">
            {data.components.map((c) => (
              <article key={c.name} className="px-5 py-4 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium font-mono">{c.name}</p>
                  {c.error ? (
                    <p className="text-xs text-(--color-danger) mt-0.5">{c.error}</p>
                  ) : c.latencyMs !== undefined ? (
                    <p className="text-xs text-(--color-fg-muted) mt-0.5">{c.latencyMs} ms</p>
                  ) : null}
                </div>
                <span
                  className={`rounded-full px-3 py-1 text-xs font-medium ${PILL_TONE[c.status]}`}
                >
                  {c.status}
                </span>
              </article>
            ))}
          </section>
        ) : null}

        {incidents.open.length > 0 ? (
          <section className="space-y-3">
            <h2 className="text-lg font-semibold">Active incidents</h2>
            {incidents.open.map((i) => (
              <IncidentCard key={i.id} incident={i} />
            ))}
          </section>
        ) : null}

        {incidents.recent.length > 0 ? (
          <section className="space-y-3">
            <h2 className="text-lg font-semibold">Past 90 days</h2>
            <ul className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) divide-y divide-(--color-border)">
              {incidents.recent.map((i) => (
                <li key={i.id} className="px-5 py-3 flex items-center gap-3">
                  <span
                    className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${SEVERITY_TONE[i.severity]}`}
                  >
                    {i.severity}
                  </span>
                  <p className="flex-1 text-sm">{i.title}</p>
                  <p className="text-xs text-(--color-fg-muted) tabular-nums">
                    {new Date(i.startedAt).toLocaleDateString()}
                  </p>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <section className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5">
          <h2 className="text-base font-semibold">Get incident notifications</h2>
          <p className="text-xs text-(--color-fg-muted) mt-1 mb-3">
            We'll email you when an incident opens or its status changes. One-click unsubscribe in
            every email.
          </p>
          <SubscribeForm />
        </section>

        <footer className="text-center text-xs text-(--color-fg-muted)">
          <p>This page auto-refreshes every 30 seconds.</p>
        </footer>
      </div>
    </main>
  );
}

function IncidentCard({ incident }: { incident: Incident }) {
  return (
    <article className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated) p-5 space-y-3">
      <header className="flex items-baseline justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2">
            <span
              className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${SEVERITY_TONE[incident.severity]}`}
            >
              {incident.severity}
            </span>
            <span className="rounded-full bg-(--color-bg-muted) px-2 py-0.5 text-[11px] uppercase tracking-wider">
              {incident.status}
            </span>
          </div>
          <h3 className="mt-1.5 font-semibold">{incident.title}</h3>
        </div>
        <p className="text-xs text-(--color-fg-muted) tabular-nums">
          Started {new Date(incident.startedAt).toLocaleString()}
        </p>
      </header>
      {incident.summary ? (
        <p className="text-sm text-(--color-fg-muted)">{incident.summary}</p>
      ) : null}
      {incident.affectedComponents.length > 0 ? (
        <p className="text-[11px] text-(--color-fg-muted)">
          Affected: {incident.affectedComponents.join(', ')}
        </p>
      ) : null}
      <ol className="space-y-2 border-l border-(--color-border) pl-4">
        {incident.updates
          .slice()
          .reverse()
          .map((u) => (
            <li key={u.id} className="text-sm">
              <p className="text-[11px] uppercase tracking-wider text-(--color-fg-muted)">
                {u.status} · {new Date(u.createdAt).toLocaleString()}
              </p>
              <p className="mt-0.5">{u.body}</p>
            </li>
          ))}
      </ol>
    </article>
  );
}

// Keep the Next dev server happy with the unused import.
void revalidatePath;
