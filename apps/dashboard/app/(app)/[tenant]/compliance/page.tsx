import type { Metadata } from 'next';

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
    <div className="p-8 max-w-4xl mx-auto space-y-10">
      <div>
        <h1 className="text-2xl font-semibold">Compliance Vault</h1>
        <p className="mt-1 text-sm text-gray-500">
          Download agreements, certifications, and compliance reports for your records.
        </p>
      </div>

      <section>
        <h2 className="text-base font-semibold mb-4">Documents</h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {docList.map((doc) => (
            <div key={doc.title} className="border rounded-lg p-4 space-y-2">
              <div className="flex items-start gap-3">
                <svg className="w-5 h-5 text-gray-400 mt-0.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19.5 14.25v-2.625a3.375 3.375 0 00-3.375-3.375h-1.5A1.125 1.125 0 0113.5 7.125v-1.5a3.375 3.375 0 00-3.375-3.375H8.25m0 12.75h7.5m-7.5 3H12M10.5 2.25H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 00-9-9z" />
                </svg>
                <div>
                  <p className="text-sm font-medium">{doc.title}</p>
                  <p className="text-xs text-gray-500 mt-0.5">{doc.description}</p>
                </div>
              </div>
              {doc.href ? (
                <a
                  href={doc.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline"
                >
                  {doc.label}
                  <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4.5 19.5l15-15m0 0H8.25m11.25 0v11.25" /></svg>
                </a>
              ) : (
                <span className="text-xs text-gray-400">{doc.label}</span>
              )}
            </div>
          ))}
        </div>
      </section>

      <section>
        <h2 className="text-base font-semibold mb-3">Data Residency</h2>
        <div className="flex items-center gap-3 p-4 border rounded-lg">
          <svg className="w-5 h-5 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" d="M12 21a9.004 9.004 0 008.716-6.747M12 21a9.004 9.004 0 01-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 017.843 4.582M12 3a8.997 8.997 0 00-7.843 4.582m15.686 0A11.953 11.953 0 0112 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0121 12c0 .778-.099 1.533-.284 2.253m0 0A17.919 17.919 0 0112 16.5" /></svg>
          <div>
            <p className="text-sm font-medium">
              {REGION_LABELS[tenantInfo?.dataResidency ?? 'us'] ?? tenantInfo?.dataResidency ?? 'US'}
            </p>
            <p className="text-xs text-gray-500">Your data is stored and processed in this region.</p>
          </div>
        </div>
      </section>

      <section>
        <h2 className="text-base font-semibold mb-3">Compliance Status</h2>
        <ul className="space-y-2">
          {complianceItems.map((item) => (
            <li key={item.label} className="flex items-center gap-2 text-sm">
              {item.status === 'active' ? (
                <svg className="w-4 h-4 text-green-500" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.857-9.809a.75.75 0 00-1.214-.882l-3.483 4.79-1.88-1.88a.75.75 0 10-1.06 1.061l2.5 2.5a.75.75 0 001.137-.089l4-5.5z" clipRule="evenodd" /></svg>
              ) : (
                <svg className="w-4 h-4 text-gray-400" fill="currentColor" viewBox="0 0 20 20"><path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a.75.75 0 000 1.5h.253a.25.25 0 01.244.304l-.459 2.066A1.75 1.75 0 0010.747 15H11a.75.75 0 000-1.5h-.253a.25.25 0 01-.244-.304l.459-2.066A1.75 1.75 0 009.253 9H9z" clipRule="evenodd" /></svg>
              )}
              <span className={item.status === 'active' ? 'font-medium' : 'text-gray-500'}>
                {item.label}
              </span>
              {'note' in item && <span className="text-gray-400">{(item as { note: string }).note}</span>}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
