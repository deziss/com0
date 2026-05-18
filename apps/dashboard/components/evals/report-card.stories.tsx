import type { Meta, StoryObj } from '@storybook/nextjs';
import { ReportCard } from './report-card';
import type { ReportSummary } from '@/lib/hooks/use-evals';

const meta: Meta<typeof ReportCard> = {
  title: 'Evals/ReportCard',
  component: ReportCard,
};
export default meta;

type Story = StoryObj<typeof ReportCard>;

const base: ReportSummary = {
  id: 'r1',
  dataset_id: 'smoke',
  dataset_version: 3,
  dataset_fingerprint: 'abc123def456',
  agent_fingerprint: 'agent01',
  pass_count: 12,
  fail_count: 0,
  flag_count: 1,
  pass_rate: 12 / 13,
  generated_at: new Date(Date.now() - 4 * 60_000).toISOString(),
  triggered_by: 'main@a1b2c3d',
  early_stopped: false,
};

export const AllPassing: Story = { args: { report: base } };

export const SomeFailures: Story = {
  args: {
    report: { ...base, pass_count: 8, fail_count: 4, pass_rate: 8 / 13 },
  },
};

export const Selected: Story = { args: { report: base, selected: true } };

export const EarlyStopped: Story = {
  args: { report: { ...base, early_stopped: true, pass_count: 3, fail_count: 9, pass_rate: 0.25 } },
};
