import Link from 'next/link';

export default function HomePage() {
  return (
    <>
      <h1>Com0</h1>
      <p>
        One API for every customer-engagement channel — email, SMS, WhatsApp, RCS, voice/IVR,
        push, in-app chat, and social DMs — with native AI agents on top.
      </p>
      <p>
        Send your first message in five minutes via the{' '}
        <Link href="/quickstart">Quickstart</Link>, or browse the{' '}
        <Link href="/reference/messages">REST reference</Link> if you already know what you want.
      </p>
      <h2>What's in here</h2>
      <ul>
        <li>
          <strong>Quickstart</strong> — sign up, mint an API key, send a message.
        </li>
        <li>
          <strong>SDKs</strong> — hand-tuned clients for Node, Python, Go, plus generated clients
          for Java, .NET, PHP, Ruby. The web SDK includes the embeddable chat widget.
        </li>
        <li>
          <strong>Reference</strong> — every endpoint, schema, and webhook event. Generated from
          the live OpenAPI spec, so it's always in sync with what's deployed.
        </li>
        <li>
          <strong>Concepts</strong> — how the platform is laid out, what's in scope for each
          piece, and the security + billing models.
        </li>
      </ul>

      <h2>Three things that make Com0 different</h2>
      <ol>
        <li>
          <strong>One API, every channel.</strong> Same shape for SMS, email, WhatsApp, voice,
          push, social. Switch channels in one field.
        </li>
        <li>
          <strong>AI agents are first-class.</strong> Not a bolt-on. Customer-defined tools, RAG
          over knowledge bases, conversational IVR — all under the same auth, billing, and
          observability surface as everything else.
        </li>
        <li>
          <strong>Self-host or SaaS, same code.</strong> Helm chart for the self-host path; same
          binary images run our managed cloud.
        </li>
      </ol>

      <h2>Need help?</h2>
      <p>
        File an issue on{' '}
        <a href="https://github.com/com0/com0">GitHub</a>, or page us on the customer{' '}
        <code>support@com0.dev</code> address.
      </p>
    </>
  );
}
