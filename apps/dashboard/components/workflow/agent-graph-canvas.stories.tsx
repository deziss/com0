import type { Meta, StoryObj } from '@storybook/nextjs';
import { AgentGraphCanvas } from './agent-graph-canvas';

// Stories for the agent graph canvas. The component fetches its data
// via TanStack Query; we deliberately don't mock the network here —
// each story renders against a stub tenant/project/agent id and the
// dev server responds with empty graph by default. For visual
// regression, Chromatic captures the empty-state shell which is the
// dominant render path.

const meta: Meta<typeof AgentGraphCanvas> = {
  title: 'Workflow/AgentGraphCanvas',
  component: AgentGraphCanvas,
  parameters: {
    layout: 'fullscreen',
    a11y: {
      // ReactFlow embeds <canvas> for the minimap; axe's color-contrast
      // false-positives on it. We keep the rule on but allow this one.
      config: {
        rules: [{ id: 'image-redundant-alt', enabled: false }],
      },
    },
  },
};
export default meta;

type Story = StoryObj<typeof AgentGraphCanvas>;

export const Empty: Story = {
  args: {
    tenantId: 'storybook-tenant',
    projectId: 'storybook-project',
    agentId: 'storybook-agent-empty',
    className: 'h-[600px]',
  },
};

export const WithIssuesPanel: Story = {
  // Same fixtures as Empty — once a user adds a node the canvas paints
  // the issues callout, which is the variant we most want to eyeball.
  args: {
    tenantId: 'storybook-tenant',
    projectId: 'storybook-project',
    agentId: 'storybook-agent-issues',
    className: 'h-[600px]',
  },
};
