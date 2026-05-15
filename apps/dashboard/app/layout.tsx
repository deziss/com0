import type { Metadata } from 'next';
import { ThemeProvider } from 'next-themes';
import { Toaster } from 'sonner';
import { QueryProvider } from '@/lib/query-provider';
import { ApolloProvider } from '@/lib/apollo-provider';
import '@/styles/globals.css';

export const metadata: Metadata = {
  title: { default: 'Com0', template: '%s · Com0' },
  description: 'Universal enterprise communication platform',
  metadataBase: new URL(process.env.NEXT_PUBLIC_DASHBOARD_URL ?? 'http://localhost:3001'),
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <ThemeProvider attribute="data-theme" defaultTheme="system" enableSystem>
          <QueryProvider>
            <ApolloProvider>{children}</ApolloProvider>
          </QueryProvider>
          <Toaster richColors closeButton position="top-right" />
        </ThemeProvider>
      </body>
    </html>
  );
}
