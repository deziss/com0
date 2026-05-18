import type { Meta, StoryObj } from '@storybook/nextjs';
import { EvalSuitePanel } from './eval-suite-panel';

// EvalSuitePanel renders the dataset selector + Run button + report
// history split-pane. It pulls from TanStack queries, so this story
// targets the empty + loading states which is the dominant visual
// surface area for snapshot regression.

const meta: Meta<typeof EvalSuitePanel> = {
  title: 'Evals/EvalSuitePanel',
  component: EvalSuitePanel,
  parameters: { layout: 'padded' },
};
export default meta;

type Story = StoryObj<typeof EvalSuitePanel>;

export const NoDatasets: Story = {
  args: {
    tenantId: 'storybook-tenant',
    projectId: 'storybook-project',
    agentId: 'agent-no-datasets',
  },
};

export const NoRunsYet: Story = {
  args: {
    tenantId: 'storybook-tenant',
    projectId: 'storybook-project',
    agentId: 'agent-no-runs',
  },
};
