import type { Meta, StoryObj } from '@storybook/nextjs';
import { ByokPanel } from './byok-panel';

const meta: Meta<typeof ByokPanel> = {
  title: 'Settings/BYOK',
  component: ByokPanel,
  parameters: { layout: 'padded' },
};
export default meta;

type Story = StoryObj<typeof ByokPanel>;

export const Empty: Story = {
  args: { tenantId: 'storybook-tenant' },
};
