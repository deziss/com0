// Unit tests for the HSM status panel.
//
// Three behaviors:
//
//   1. DRAFT state shows the "Submit" button; PENDING_APPROVAL shows
//      "Re-check" but no Submit; terminal states show neither.
//   2. Clicking "Re-check" re-issues the GET and updates the
//      rendered status.
//   3. The aria-live region is set so assistive tech announces state
//      flips (axe-core covers most a11y; this is the one that's
//      semantic, not structural).

import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('@/lib/api/client', () => ({
  api: vi.fn(),
  Com0Error: class extends Error {},
}));
vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { api } from '@/lib/api/client';
import { HSMStatusPanel } from '@/components/templates/hsm-status-panel';
import type { HSMState } from '@/lib/hooks/use-hsm';

const apiMock = api as unknown as ReturnType<typeof vi.fn>;

function withQuery(ui: React.ReactNode) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0, staleTime: 0 } },
  });
  return <QueryClientProvider client={qc}>{ui}</QueryClientProvider>;
}

const draft: HSMState = { status: 'DRAFT', metaTemplateId: null };
const pending: HSMState = {
  status: 'PENDING_APPROVAL',
  metaTemplateId: 'abc123',
  metaStatus: 'PENDING',
  lastPolledAt: new Date(Date.now() - 60_000).toISOString(),
};
const approved: HSMState = {
  status: 'APPROVED',
  metaTemplateId: 'abc123',
  metaStatus: 'APPROVED',
  lastPolledAt: new Date().toISOString(),
};
const rejected: HSMState = {
  status: 'REJECTED',
  metaTemplateId: 'abc123',
  metaStatus: 'REJECTED',
  rejectedReason: 'Includes promotional content in a UTILITY category',
};

describe('HSMStatusPanel', () => {
  beforeEach(() => {
    apiMock.mockReset();
  });

  it('shows Submit for DRAFT and hides Re-check', async () => {
    apiMock.mockResolvedValueOnce(draft);
    render(withQuery(<HSMStatusPanel tenantId="t" projectId="p" templateId="tpl_1" />));

    expect(await screen.findByRole('button', { name: /Submit/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Re-check/i })).not.toBeInTheDocument();
  });

  it('shows Re-check (and no Submit) for PENDING_APPROVAL', async () => {
    apiMock.mockResolvedValueOnce(pending);
    render(withQuery(<HSMStatusPanel tenantId="t" projectId="p" templateId="tpl_1" />));

    expect(await screen.findByRole('button', { name: /Re-check/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Submit/i })).not.toBeInTheDocument();
  });

  it('clicking Re-check re-fetches and rerenders', async () => {
    apiMock.mockResolvedValueOnce(pending).mockResolvedValueOnce(approved);
    render(withQuery(<HSMStatusPanel tenantId="t" projectId="p" templateId="tpl_1" />));

    expect(await screen.findByText(/Pending approval/i)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /Re-check/i }));
    await waitFor(() => expect(screen.getByText(/^Approved$/i)).toBeInTheDocument());
    // Re-check + status query both hit the GET.
    expect(apiMock).toHaveBeenCalledTimes(2);
  });

  it('renders rejection reason for REJECTED and hides Re-check', async () => {
    apiMock.mockResolvedValueOnce(rejected);
    render(withQuery(<HSMStatusPanel tenantId="t" projectId="p" templateId="tpl_1" />));

    expect(await screen.findByText(/Includes promotional content/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Re-check/i })).not.toBeInTheDocument();
  });

  it('marks the panel as aria-live=polite', async () => {
    apiMock.mockResolvedValueOnce(approved);
    const { container } = render(
      withQuery(<HSMStatusPanel tenantId="t" projectId="p" templateId="tpl_1" />),
    );
    await screen.findByText(/^Approved$/i);
    const live = container.querySelector('[aria-live="polite"]');
    expect(live).not.toBeNull();
  });
});
