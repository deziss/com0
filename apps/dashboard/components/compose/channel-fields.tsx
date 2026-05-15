// Channel-aware form fragments. Each render returns the channel-specific
// inputs that map to the Message body the API expects.

import { Input, Label, Textarea } from '@/components/ui/input';
import type { Control, UseFormRegister } from 'react-hook-form';
import { Controller, type FieldErrors } from 'react-hook-form';
import type { ComposeFormValues } from './schema';

type Props = {
  register: UseFormRegister<ComposeFormValues>;
  control: Control<ComposeFormValues>;
  errors: FieldErrors<ComposeFormValues>;
};

export function EmailFields({ register, errors }: Props) {
  return (
    <div className="space-y-4">
      <div>
        <Label htmlFor="subject">Subject</Label>
        <Input id="subject" placeholder="Your subject line" {...register('email.subject')} />
        {errors.email?.subject ? <p className="text-xs text-(--color-danger) mt-1">{errors.email.subject.message}</p> : null}
      </div>
      <div>
        <Label htmlFor="emailBody" hint="Plain-text fallback. HTML / MJML can be added once templates land.">
          Body
        </Label>
        <Textarea id="emailBody" rows={8} placeholder="Type your message…" {...register('email.text')} />
      </div>
    </div>
  );
}

export function SmsFields({ register, errors }: Props) {
  return (
    <div>
      <Label htmlFor="smsBody" hint="GSM-7 fits 160 chars per segment; UCS-2 fits 70.">
        SMS body
      </Label>
      <Textarea id="smsBody" rows={4} maxLength={1530} {...register('sms.text')} />
      {errors.sms?.text ? <p className="text-xs text-(--color-danger) mt-1">{errors.sms.text.message}</p> : null}
    </div>
  );
}

export function WhatsAppFields({ register, control, errors }: Props) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-[1fr_140px] gap-3">
        <div>
          <Label htmlFor="waTemplate" hint="Approved HSM template name.">Template</Label>
          <Input id="waTemplate" placeholder="order_shipped" {...register('whatsapp.templateName')} />
        </div>
        <div>
          <Label htmlFor="waLang">Language</Label>
          <Input id="waLang" defaultValue="en_US" {...register('whatsapp.language')} />
        </div>
      </div>
      <div>
        <Label htmlFor="waBody" hint="Variables substituted into the template body, in order.">
          Variables (comma-separated)
        </Label>
        <Controller
          control={control}
          name="whatsapp.variables"
          render={({ field }) => (
            <Input
              id="waBody"
              placeholder="alex, ORD-1024, 2 days"
              value={(field.value ?? []).join(', ')}
              onChange={(e) => field.onChange(e.target.value.split(',').map((s) => s.trim()).filter(Boolean))}
            />
          )}
        />
      </div>
      {errors.whatsapp?.templateName ? (
        <p className="text-xs text-(--color-danger)">{errors.whatsapp.templateName.message}</p>
      ) : null}
    </div>
  );
}

export function PushFields({ register }: Props) {
  return (
    <div className="space-y-4">
      <div>
        <Label htmlFor="pushTitle">Title</Label>
        <Input id="pushTitle" {...register('push.title')} />
      </div>
      <div>
        <Label htmlFor="pushBody">Body</Label>
        <Textarea id="pushBody" rows={3} {...register('push.body')} />
      </div>
      <div>
        <Label htmlFor="pushImage" hint="Optional hero image URL.">Image URL</Label>
        <Input id="pushImage" placeholder="https://…" {...register('push.image')} />
      </div>
    </div>
  );
}
