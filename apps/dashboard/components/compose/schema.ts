import { z } from 'zod';

export const channelOptions = ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH'] as const;
export type ChannelOption = (typeof channelOptions)[number];

export const composeSchema = z
  .object({
    channel: z.enum(channelOptions),
    to: z.string().min(1, 'Recipient is required'),
    from: z.string().optional(),
    contactId: z.string().optional(),
    scheduledFor: z.string().optional(),

    email: z
      .object({
        subject: z.string().optional(),
        text: z.string().optional(),
      })
      .optional(),
    sms: z
      .object({
        text: z.string().optional(),
      })
      .optional(),
    whatsapp: z
      .object({
        templateName: z.string().optional(),
        language: z.string().optional(),
        variables: z.array(z.string()).optional(),
      })
      .optional(),
    push: z
      .object({
        title: z.string().optional(),
        body: z.string().optional(),
        image: z.string().optional(),
      })
      .optional(),
  })
  .superRefine((v, ctx) => {
    if (v.channel === 'EMAIL') {
      if (!v.email?.subject) ctx.addIssue({ code: 'custom', path: ['email', 'subject'], message: 'Subject required' });
      if (!v.email?.text) ctx.addIssue({ code: 'custom', path: ['email', 'text'], message: 'Body required' });
    }
    if (v.channel === 'SMS' && !v.sms?.text?.trim()) {
      ctx.addIssue({ code: 'custom', path: ['sms', 'text'], message: 'SMS body required' });
    }
    if (v.channel === 'WHATSAPP' && !v.whatsapp?.templateName) {
      ctx.addIssue({ code: 'custom', path: ['whatsapp', 'templateName'], message: 'Template name required' });
    }
    if (v.channel === 'PUSH' && !v.push?.body?.trim()) {
      ctx.addIssue({ code: 'custom', path: ['push', 'body'], message: 'Push body required' });
    }
  });

export type ComposeFormValues = z.infer<typeof composeSchema>;

/** Builds the API payload from form values, channel-aware. */
export function toApiPayload(v: ComposeFormValues) {
  const base = {
    channel: v.channel,
    to: v.to.trim(),
    from: v.from?.trim() || undefined,
    contactId: v.contactId?.trim() || undefined,
    scheduledFor: v.scheduledFor || undefined,
  };
  switch (v.channel) {
    case 'EMAIL':
      return { ...base, body: { subject: v.email?.subject, text: v.email?.text } };
    case 'SMS':
      return { ...base, body: { text: v.sms?.text } };
    case 'WHATSAPP':
      return {
        ...base,
        body: {
          template: {
            name: v.whatsapp?.templateName,
            language: v.whatsapp?.language ?? 'en_US',
            components: (v.whatsapp?.variables ?? []).length
              ? [
                  {
                    type: 'body',
                    parameters: (v.whatsapp?.variables ?? []).map((text) => ({ type: 'text', text })),
                  },
                ]
              : [],
          },
        },
      };
    case 'PUSH':
      return {
        ...base,
        body: { title: v.push?.title, body: v.push?.body, image: v.push?.image },
      };
  }
}
