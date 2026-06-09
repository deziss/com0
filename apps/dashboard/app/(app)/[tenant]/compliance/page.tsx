import type { Metadata } from 'next';
import { ShieldCheck, FileText, Globe, CheckCircle2, Info, ExternalLink } from 'lucide-react';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'Compliance Vault' };

interface TenantInfo {
  hipaaEnabled: boolean;
  dataResidency: string;
  name: string;
}

async function getTenant(tenantId: string): Promise<TenantInfo | null> {
  const baseUrl = process.env.INTERNAL_API_URL ?? process.env.API_BASE_URL ?? 'http://localhost:3000';
  try {
    const res = await fetch(`${baseUrl}/v1/tenants/${tenantId}`, {
      headers: { 'x-internal-service': 'dashboard' },
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    return res.json() as Promise<TenantInfo>;
  } catch {
    return null;
  }
}

const REGION_LABELS: Record<string, string> = {
  us: 'United States (us-east-1 / us-west-2)',
  eu: 'European Union (eu-west-1)',
  in: 'India (ap-south-1)',
  ap: 'Asia-Pacific (ap-southeast-1)',
};

interface Doc {
  title: string;
  description: string;
  href: string | null;
  label: string;
  hipaaOnly?: boolean;
}

function docs(tenantId: string, apiBase: string): Doc[] {
  return [
    {
      title: 'Data Processing Agreement (DPA)',
      description: 'GDPR-compliant DPA covering Com0 as a data processor on your behalf.',
      href: `${apiBase}/v1/tenants/${tenantId}/compliance/dpa`,
      label: 'Download PDF',
    },
    {
      title: 'Business Associate Agreement (BAA)',
      description: 'HIPAA BAA — required before storing or transmitting PHI through Com0.',
      href: `${apiBase}/v1/tenants/${tenantId}/compliance/baa`,
      label: 'Download PDF',
      hipaaOnly: true,
    },
    {
      title: 'SOC 2 Type II Report',
      description: 'Annual third-party audit of security, availability, and confidentiality controls.',
      href: null,
      label: 'Available upon request',
    },
    {
      title: 'Sub-processor List',
      description: 'Current list of third-party processors that may handle your data.',
      href: `${apiBase}/v1/tenants/${tenantId}/compliance/sub-processors`,
      label: 'View list',
    },
    {
      title: 'Penetration Test Summary',
      description: 'Annual external pentest summary report (HackerOne + independent 3PAO).',
      href: null,
      label: 'Available upon request',
    },
    {
      title: 'Privacy Policy',
      description: "Com0's platform-wide privacy policy and cookie notice.",
      href: 'https://com0.dev/legal/privacy',
      label: 'View',
    },
  ];
}

export default async function CompliancePage({
  params,
}: {
  params: Promise<{ tenant: string }>;
}) {
  const { tenant: tenantId } = await params;
  const tenantInfo = await getTenant(tenantId);
  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'https://api.com0.dev';

  const docList = docs(tenantId, apiBase).filter(
    (d) => !d.hipaaOnly || tenantInfo?.hipaaEnabled,
  );

  const complianceItems = [
    { label: 'GDPR', status: 'active' as const },
    { label: 'SOC 2 Type II', status: 'active' as const },
    ...(tenantInfo?.hipaaEnabled ? [{ label: 'HIPAA', status: 'active' as const }] : []),
    { label: 'PCI DSS', status: 'info' as const, note: '(out of scope — card data never touches Com0)' },
    { label: '10DLC', status: 'info' as const, note: '(US SMS only)' },
  ];

  return (
    <div className="p-4 md:p-8 max-w-5xl mx-auto space-y-8 animate-in fade-in duration-200">
      <div className="space-y-1.5 pb-6 border-b border-(--color-border)">
        <h1 className="text-3xl font-extrabold tracking-tight bg-gradient-to-r from-(--color-brand-600) to-(--color-brand-400) bg-clip-text text-transparent flex items-center gap-2.5">
          <ShieldCheck className="size-8 text-(--color-brand-600) shrink-0" />
          Compliance Vault
        </h1>
        <p className="text-sm text-(--color-fg-muted)">
          Download agreements, certifications, and compliance reports for your records.
        </p>
      </div>

      <section className="space-y-4">
        <h2 className="text-sm font-bold uppercase tracking-wider text-(--color-fg-muted)">Documents</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
          {docList.map((doc) => (
            <div 
              key={doc.title} 
              className="group relative flex flex-col justify-between rounded-xl border border-(--color-border) bg-(--color-bg-elevated)/40 backdrop-blur-md p-5 shadow-sm hover:shadow-md hover:border-(--color-brand-500)/30 hover:scale-[1.01] transition-all duration-300"
            >
              <div className="space-y-3">
                <div className="flex items-center gap-3">
                  <div className="size-9 rounded-lg bg-(--color-brand-500)/10 grid place-items-center text-(--color-brand-600) shrink-0 group-hover:scale-105 transition-transform duration-300">
                    <FileText className="size-5" />
                  </div>
                  <h3 className="text-sm font-semibold text-(--color-fg) tracking-tight">{doc.title}</h3>
                </div>
                <p className="text-xs text-(--color-fg-muted) leading-relaxed">{doc.description}</p>
              </div>
              <div className="pt-4 mt-auto">
                {doc.href ? (
                  <a
                    href={doc.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-(--color-brand-600) hover:text-(--color-brand-700) hover:underline transition-colors"
                  >
                    {doc.label}
                    <ExternalLink className="size-3" />
                  </a>
                ) : (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-(--color-fg-muted)/70 bg-(--color-bg-muted) rounded-md px-2.5 py-0.5 border border-(--color-border)/40">
                    {doc.label}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-sm font-bold uppercase tracking-wider text-(--color-fg-muted)">Data Residency</h2>
        <div className="flex items-center gap-4 p-5 rounded-xl border border-(--color-border) bg-(--color-bg-elevated)/40 backdrop-blur-md shadow-sm">
          <div className="size-10 rounded-lg bg-(--color-brand-500)/10 grid place-items-center text-(--color-brand-600) shrink-0">
            <Globe className="size-5" />
          </div>
          <div>
            <p className="text-sm font-semibold text-(--color-fg)">
              {REGION_LABELS[tenantInfo?.dataResidency ?? 'us'] ?? tenantInfo?.dataResidency ?? 'US'}
            </p>
            <p className="text-xs text-(--color-fg-muted)">Your tenant data is stored and processed securely in this region.</p>
          </div>
        </div>
      </section>

      <section className="space-y-4">
        <h2 className="text-sm font-bold uppercase tracking-wider text-(--color-fg-muted)">Compliance Status</h2>
        <div className="rounded-xl border border-(--color-border) bg-(--color-bg-elevated)/40 backdrop-blur-md p-5 shadow-sm">
          <ul className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {complianceItems.map((item) => (
              <li key={item.label} className="flex items-start gap-3 p-3 rounded-lg hover:bg-(--color-bg-muted)/40 transition-colors">
                {item.status === 'active' ? (
                  <div className="size-5 rounded-full bg-emerald-500/10 grid place-items-center text-emerald-600 shrink-0">
                    <CheckCircle2 className="size-4" />
                  </div>
                ) : (
                  <div className="size-5 rounded-full bg-blue-500/10 grid place-items-center text-blue-600 shrink-0">
                    <Info className="size-4" />
                  </div>
                )}
                <div>
                  <p className={cn("text-sm font-medium", item.status === 'active' ? 'text-(--color-fg)' : 'text-(--color-fg-muted)')}>
                    {item.label}
                  </p>
                  {'note' in item && (
                    <p className="text-[11px] text-(--color-fg-muted) leading-tight mt-0.5">
                      {(item as { note: string }).note}
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </div>
  );
}
