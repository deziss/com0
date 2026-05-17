// Unit tests for the message-cost drill-in.
//
// We mock `lib/api/client` so the hook runs against a fake fetch
// implementation. Three flows worth covering:
//
//   1. Render the input, type a message id, submit, and assert the
//      stacked bar shows up with the right legend totals.
//   2. When the recomputed cost differs >1% from the stored cost, the
//      amber drift callout appears with the correct percentage.
//   3. When the API errors, the error message renders and the bar
//      is not in the DOM.
//
// These three together hit the primary render + interaction + error
// paths the skill checklist requires.

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/lib/api/client', () => ({
  api: vi.fn(),
  Com0Error: class extends Error {},
}));

import { api } from '@/lib/api/client';
import { MessageCostDrilldown } from '@/components/cost/message-cost-drilldown';
import type { MessageCostBreakdown } from '@/lib/hooks/use-cost-log';

const apiMock = api as unknown as ReturnType<typeof vi.fn>;

function withQuery(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } },
  });
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>;
}

const sample: MessageCostBreakdown = {
  messageId: 'msg_abc',
  channel: 'SMS',
  provider: 'twilio',
  to: '+15551234567',
  unitCount: 1,
  unit: 'segment',
  providerCostMicros: 7500,
  marginMicros: 2500,
  subtotalMicros: 10_000,
  taxMicros: 1_000,
  taxLabel: 'CA sales',
  totalMicros: 11_000,
  storedCostMicros: 10_900,
  ratecardDriftMicros: 100,
  finalisedAt: new Date().toISOString(),
  createdAt: new Date().toISOString(),
};

describe('MessageCostDrilldown', () => {
  beforeEach(() => {
    apiMock.mockReset();
  });

  it('renders the lookup form on first paint', () => {
    render(withQuery(<MessageCostDrilldown tenantId="t" projectId="p" />));
    expect(screen.getByLabelText(/Message ID/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Look up/i })).toBeInTheDocument();
    // Breakdown is hidden until a lookup happens.
    expect(screen.queryByRole('img', { name: /Cost composition/i })).not.toBeInTheDocument();
  });

  it('fetches and renders a breakdown after submit', async () => {
    apiMock.mockResolvedValueOnce(sample);
    render(withQuery(<MessageCostDrilldown tenantId="t" projectId="p" />));

    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Message ID/i), 'msg_abc');
    await user.click(screen.getByRole('button', { name: /Look up/i }));

    // The component renders the breakdown — stacked bar + total row.
    expect(await screen.findByRole('img', { name: /Cost composition/i })).toBeInTheDocument();
    expect(screen.getByText('twilio')).toBeInTheDocument();
    // Total = $0.0110 formatted with 4 fractional digits.
    expect(screen.getByText(/\$0\.0110/)).toBeInTheDocument();

    expect(apiMock).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        path: '/v1/tenants/t/projects/p/cost-log/messages/msg_abc',
      }),
    );
  });

  it('highlights drift over 1%', async () => {
    apiMock.mockResolvedValueOnce({
      ...sample,
      storedCostMicros: 9_000,         // 22% lower than recomputed total
      ratecardDriftMicros: 2_000,
    });
    render(withQuery(<MessageCostDrilldown tenantId="t" projectId="p" />));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Message ID/i), 'msg_abc');
    await user.click(screen.getByRole('button', { name: /Look up/i }));

    const callout = await screen.findByText(/Ratecard drift/i);
    expect(callout).toBeInTheDocument();
    // Drift percentage is computed against storedCostMicros, so 2000 / 9000 = 22.22%
    expect(callout.textContent).toMatch(/22\.22%/);
  });

  it('shows an error when the lookup fails', async () => {
    apiMock.mockRejectedValueOnce(new Error('not found'));
    render(withQuery(<MessageCostDrilldown tenantId="t" projectId="p" />));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText(/Message ID/i), 'msg_xxx');
    await user.click(screen.getByRole('button', { name: /Look up/i }));

    expect(await screen.findByText(/not found/i)).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: /Cost composition/i })).not.toBeInTheDocument();
  });
});
