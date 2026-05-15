export const metadata = { title: 'OpenAPI spec' };

// We render an HTML preview here pointing at the live spec. Production
// runs Scalar or Stoplight Elements as the API explorer; the scaffold
// links to the JSON + Swagger UI mounted on the control plane itself.

export default function OpenAPIPage() {
  const apiBase = process.env.NEXT_PUBLIC_API_BASE_URL ?? 'https://api.com0.dev';
  const specUrl = `${apiBase.replace(/\/$/, '')}/openapi.json`;
  const swaggerUI = `${apiBase.replace(/\/$/, '')}/docs`;
  return (
    <>
      <h1>OpenAPI spec</h1>
      <p>
        The full REST surface is described by an OpenAPI 3.1 spec emitted directly from the
        running control plane — so it's never out of date with what's deployed.
      </p>
      <h2>Live spec</h2>
      <ul>
        <li>
          JSON: <a href={specUrl}>{specUrl}</a>
        </li>
        <li>
          Swagger UI: <a href={swaggerUI}>{swaggerUI}</a>
        </li>
      </ul>
      <h2>Generating clients</h2>
      <p>
        Hand-written SDKs (Node, Python, Go) cover the highest-traffic languages with retry,
        idempotency, and streaming helpers we don't want a generator producing for us. The rest
        are produced via{' '}
        <a href="https://github.com/OpenAPITools/openapi-generator">openapi-generator</a> from
        this same spec — Java, .NET, PHP, Ruby ship in the monorepo. To regenerate locally:
      </p>
      <pre>
        <code>{`# 1. Emit the spec from a running control plane.
pnpm --filter @com0/control-plane openapi:emit

# 2. Generate the language clients.
pnpm --filter @com0/openapi-generator gen`}</code>
      </pre>
      <h2>Conventions</h2>
      <ul>
        <li>
          Every mutation accepts an <code>Idempotency-Key</code> header. Same key in 24h ⇒ same
          response, no duplicate side effect.
        </li>
        <li>
          Pagination is cursor-based. The next-page token is in <code>nextCursor</code> on every
          list response.
        </li>
        <li>Errors return a JSON body with <code>code</code>, <code>message</code>, and a stable <code>requestId</code>.</li>
        <li>
          Time fields are RFC 3339 / ISO-8601 in UTC. We never emit local time.
        </li>
      </ul>
    </>
  );
}
