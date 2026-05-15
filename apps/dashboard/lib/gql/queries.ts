// Hand-written GraphQL operations. `pnpm gql:codegen` will replace these with
// fully typed documents once the control-plane is running.

import { gql } from '@apollo/client';

export const PROJECT_OVERVIEW = gql`
  query ProjectOverview($projectId: String!) {
    overviewMetrics(projectId: $projectId) {
      sent24h
      delivered24h
      failed24h
      inbound24h
      deliveryRatePct
      spendUsd24h
    }
    messages(projectId: $projectId, limit: 20) {
      items {
        id
        channel
        status
        toIdentifier
        subject
        createdAt
      }
      pageInfo { hasMore nextCursor }
    }
  }
`;

export const MESSAGE_UPDATED = gql`
  subscription MessageUpdated($projectId: String!) {
    messageUpdated(projectId: $projectId) {
      id
      channel
      status
      toIdentifier
      subject
      createdAt
    }
  }
`;

export const PROJECT_BY_SLUG = gql`
  query ProjectBySlug($tenantId: String!, $slug: String!) {
    project(tenantId: $tenantId, slug: $slug) {
      id
      slug
      name
      env
    }
  }
`;
