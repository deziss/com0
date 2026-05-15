import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Com0 Status',
  description: 'Real-time platform status for Com0 — universal communication platform.',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
