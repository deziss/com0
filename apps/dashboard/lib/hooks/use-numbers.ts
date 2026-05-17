// TanStack Query hooks for the number-manager service.
//
// The dashboard always talks to the control-plane gateway — never
// directly to number-manager — so the public path is
// `/v1/tenants/{tenantId}/projects/{projectId}/numbers/...`. The gateway
// (NestJS NumbersController) proxies to the Go number-manager service
// for everything that touches a carrier API or TCR.
//
// Mutations invalidate the matching query key so the UI refreshes
// without manual ``qc.invalidateQueries`` calls in every page.

'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';

// ---------- Shared types ---------------------------------------------------

export interface NumberRow {
  id: string;
  address: string;
  countryCode: string | null;
  displayName: string | null;
  status: 'PENDING' | 'ACTIVE' | 'SUSPENDED' | 'RETIRED' | 'REJECTED';
  capabilities: string[];
  brandId: string | null;
  campaignId: string | null;
}

export interface AvailableNumber {
  address: string;
  countryCode: string;
  capabilities: string[];
  priceMicros: number;
  providerRef: string;
}

export interface Brand {
  brandId: string;
  legalName: string;
  ein: string;
  vertical: string;
  status: 'PENDING' | 'SUBMITTED' | 'APPROVED' | 'REJECTED';
  rejectionReason?: string;
  submittedAt?: string;
}

export interface Campaign {
  campaignId: string;
  brandId: string;
  useCase: string;
  description: string;
  sampleMessages: string[];
  status: 'PENDING' | 'SUBMITTED' | 'APPROVED' | 'REJECTED';
  submittedAt?: string;
}

// ---------- Scope helper ---------------------------------------------------

interface Scope {
  tenantId: string;
  projectId: string;
}

const basePath = ({ tenantId, projectId }: Scope) =>
  `/v1/tenants/${tenantId}/projects/${projectId}/numbers`;

// ---------- Numbers --------------------------------------------------------

export function useNumbers(scope: Scope) {
  return useQuery<NumberRow[]>({
    queryKey: ['numbers', scope.tenantId, scope.projectId],
    enabled: Boolean(scope.tenantId && scope.projectId),
    queryFn: () => api<NumberRow[]>({ method: 'GET', path: basePath(scope) }),
  });
}

export interface SearchInput {
  providerName: string;
  countryCode: string;
  areaCode?: string;
  contains?: string;
  capabilities?: string[];
  limit?: number;
}

export function useSearchNumbers(scope: Scope) {
  return useMutation<{ numbers: AvailableNumber[] }, Error, SearchInput>({
    mutationFn: (input) =>
      api<{ numbers: AvailableNumber[] }>({
        method: 'POST',
        path: `${basePath(scope)}/search`,
        body: input,
      }),
  });
}

export interface PurchaseInput {
  providerName: string;
  address: string;
  providerRef?: string;
  // SMS_LONG_CODE | SMS_SHORT_CODE | SMS_TOLL_FREE
  kind?: string;
}

export function usePurchaseNumber(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<NumberRow, Error, PurchaseInput>({
    mutationFn: (input) =>
      api<NumberRow>({
        method: 'POST',
        path: `${basePath(scope)}/purchase`,
        body: input,
        // Stamp an idempotency key so a double-click doesn't double-buy.
        idempotencyKey: `purchase:${input.address}:${input.providerName}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['numbers', scope.tenantId, scope.projectId] }),
  });
}

export interface PortInInput {
  providerName: string;
  address: string;
  loaUrl: string;
  currentCarrier: string;
}

export function usePortInNumber(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<NumberRow, Error, PortInInput>({
    mutationFn: (input) =>
      api<NumberRow>({
        method: 'POST',
        path: `${basePath(scope)}/port-in`,
        body: input,
        idempotencyKey: `port-in:${input.address}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['numbers', scope.tenantId, scope.projectId] }),
  });
}

export function useSuspendNumber(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<void, Error, { id: string; reason: string }>({
    mutationFn: ({ id, reason }) =>
      api<void>({
        method: 'POST',
        path: `${basePath(scope)}/${id}/suspend`,
        body: { reason },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['numbers', scope.tenantId, scope.projectId] }),
  });
}

export function useReleaseNumber(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<void, Error, { id: string }>({
    mutationFn: ({ id }) =>
      api<void>({
        method: 'POST',
        path: `${basePath(scope)}/${id}/release`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['numbers', scope.tenantId, scope.projectId] }),
  });
}

export function useAssignCampaign(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<void, Error, { id: string; campaignId: string; brandId?: string }>({
    mutationFn: ({ id, campaignId, brandId }) =>
      api<void>({
        method: 'POST',
        path: `${basePath(scope)}/${id}/assign-campaign`,
        body: { campaignId, brandId },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['numbers', scope.tenantId, scope.projectId] }),
  });
}

// ---------- 10DLC TCR ------------------------------------------------------

export function useBrands(scope: Scope) {
  return useQuery<Brand[]>({
    queryKey: ['brands', scope.tenantId, scope.projectId],
    enabled: Boolean(scope.tenantId && scope.projectId),
    queryFn: () => api<Brand[]>({ method: 'GET', path: `${basePath(scope)}/brands` }),
  });
}

export interface RegisterBrandInput {
  displayName: string;
  legalName: string;
  ein: string;
  country?: string;
  vertical: string;
  website: string;
  email: string;
  phone: string;
}

export function useRegisterBrand(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<Brand, Error, RegisterBrandInput>({
    mutationFn: (input) =>
      api<Brand>({
        method: 'POST',
        path: `${basePath(scope)}/brands`,
        body: input,
        idempotencyKey: `brand:${input.ein}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['brands', scope.tenantId, scope.projectId] }),
  });
}

export function useCampaigns(scope: Scope) {
  return useQuery<Campaign[]>({
    queryKey: ['campaigns', scope.tenantId, scope.projectId],
    enabled: Boolean(scope.tenantId && scope.projectId),
    queryFn: () => api<Campaign[]>({ method: 'GET', path: `${basePath(scope)}/campaigns` }),
  });
}

export interface RegisterCampaignInput {
  brandId: string;
  useCase:
    | 'MARKETING'
    | 'ACCOUNT_NOTIFICATION'
    | 'TWO_FACTOR_AUTH'
    | 'CUSTOMER_CARE'
    | 'DELIVERY_NOTIFICATION'
    | 'POLLING_VOTING'
    | 'PUBLIC_SERVICE';
  description: string;
  sampleMessages: string[];
  optInWorkflow: string;
  helpMessage: string;
  optOutKeywords?: string[];
}

export function useRegisterCampaign(scope: Scope) {
  const qc = useQueryClient();
  return useMutation<Campaign, Error, RegisterCampaignInput>({
    mutationFn: (input) =>
      api<Campaign>({
        method: 'POST',
        path: `${basePath(scope)}/campaigns`,
        body: input,
        idempotencyKey: `campaign:${input.brandId}:${input.useCase}`,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['campaigns', scope.tenantId, scope.projectId] }),
  });
}
