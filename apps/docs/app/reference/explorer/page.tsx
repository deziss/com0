// Embedded API explorer — Scalar references mounts directly off the
// live OpenAPI JSON and renders a "try it" surface (request/response,
// auth header injection) without a backend round-trip. We deliberately
// pin to the CDN script tag rather than the React component so this
// page doesn't drag the entire @scalar bundle into the docs server build.

import Script from 'next/script';

export const metadata = { title: 'API explorer' };

export default function ExplorerPage() {
  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'https://api.com0.dev';
  const specUrl = `${apiBase.replace(/\/$/, '')}/openapi.json`;
  return (
    <div className="not-prose -m-12 min-h-screen">
      <Script
        id="scalar-config"
        type="application/json"
        data-scalar-config="true"
        // Render the spec URL into the inline JSON the Scalar bundle reads on init.
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            spec: { url: specUrl },
            theme: 'default',
            layout: 'modern',
            hideClientButton: false,
            authentication: {
              preferredSecurityScheme: 'bearerAuth',
              securitySchemes: {
                bearerAuth: { token: '' },
              },
            },
            metaData: {
              title: 'Com0 API explorer',
              description: 'Try every Com0 endpoint live, with your project credentials.',
            },
          }),
        }}
      />
      <div id="api-reference" />
      <Script
        src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"
        strategy="afterInteractive"
      />
      <noscript>
        <div className="p-8">
          <p>The API explorer requires JavaScript. The raw spec is at <a href={specUrl}>{specUrl}</a>.</p>
        </div>
      </noscript>
    </div>
  );
}
