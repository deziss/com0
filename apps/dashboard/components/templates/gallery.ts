// Template gallery — curated starters keyed by use case + channel.
//
// Each entry returns the same {variants} JSON the New Template editor
// accepts, so picking from the gallery just pre-fills the form. Variables
// are inline ({{firstName}}, {{code}}, …) and the variableSchema is left
// to the editor — the gallery aims to be familiar, not exhaustive.

export interface GalleryTemplate {
  /** Stable id — survives renames so we can track adoption. */
  id: string;
  name: string;
  category: 'utility' | 'auth' | 'marketing' | 'lifecycle';
  description: string;
  channels: string[];
  variants: Record<string, unknown>;
}

export const GALLERY: GalleryTemplate[] = [
  // -------------------- AUTH --------------------
  {
    id: 'verify-otp',
    name: 'Verification code (OTP)',
    category: 'auth',
    description: 'Six-digit code via SMS or WhatsApp. Auth-category WhatsApp template.',
    channels: ['SMS', 'WHATSAPP'],
    variants: {
      SMS: { body: 'Your {{appName}} code is {{code}}. Expires in 10 min.' },
      WHATSAPP: {
        template: {
          name: 'verify_otp',
          language: 'en_US',
          components: [
            { type: 'body', parameters: [{ type: 'text', text: '{{code}}' }] },
            {
              type: 'button',
              subType: 'url',
              index: 0,
              parameters: [{ type: 'text', text: '{{code}}' }],
            },
          ],
        },
      },
    },
  },
  {
    id: 'magic-link',
    name: 'Magic-link login',
    category: 'auth',
    description: 'One-click sign-in. Email channel only — phone reuses OTP.',
    channels: ['EMAIL'],
    variants: {
      EMAIL: {
        subject: 'Sign in to {{appName}}',
        text: 'Hi {{firstName}}, click here to sign in: {{magicLink}}\n\nThis link expires in 15 minutes.',
        html:
          '<h2>Sign in to {{appName}}</h2>' +
          '<p>Hi {{firstName}}, click below to sign in:</p>' +
          '<p><a href="{{magicLink}}">Sign in</a></p>' +
          '<p style="color:#666">This link expires in 15 minutes.</p>',
      },
    },
  },
  {
    id: 'password-reset',
    name: 'Password reset',
    category: 'auth',
    description: 'Reset link with the user\'s first name + a 30-min TTL hint.',
    channels: ['EMAIL'],
    variants: {
      EMAIL: {
        subject: 'Reset your {{appName}} password',
        text:
          'Hi {{firstName}}, we got a request to reset your password.\n\n' +
          'Reset it: {{resetLink}}\n\n' +
          "If you didn't ask for this, ignore this email.",
        html:
          '<h2>Reset your password</h2>' +
          '<p>Hi {{firstName}}, we got a request to reset your password.</p>' +
          '<p><a href="{{resetLink}}">Reset password</a></p>' +
          "<p style=\"color:#666\">If you didn't ask for this, ignore this email.</p>",
      },
    },
  },

  // -------------------- UTILITY --------------------
  {
    id: 'order-shipped',
    name: 'Order shipped',
    category: 'utility',
    description: 'Cross-channel ship confirmation with tracking link.',
    channels: ['EMAIL', 'SMS', 'WHATSAPP', 'PUSH'],
    variants: {
      EMAIL: {
        subject: 'Your {{appName}} order is on the way',
        text:
          'Hi {{firstName}}, order #{{orderId}} just shipped.\n\n' +
          'Track it: {{trackingUrl}}\n\nETA: {{eta}}',
        html:
          '<h2>Your order is on the way</h2>' +
          '<p>Hi {{firstName}}, order <strong>#{{orderId}}</strong> just shipped.</p>' +
          '<p><a href="{{trackingUrl}}">Track shipment</a></p>' +
          '<p>ETA: {{eta}}</p>',
      },
      SMS: { body: '{{appName}}: order #{{orderId}} shipped. Track: {{trackingUrl}}' },
      WHATSAPP: {
        template: {
          name: 'order_shipped',
          language: 'en_US',
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: '{{firstName}}' },
                { type: 'text', text: '{{orderId}}' },
                { type: 'text', text: '{{eta}}' },
              ],
            },
          ],
        },
      },
      PUSH: {
        title: 'Order shipped',
        body: '#{{orderId}} is on its way. ETA {{eta}}.',
      },
    },
  },
  {
    id: 'appointment-reminder',
    name: 'Appointment reminder',
    category: 'utility',
    description: '24-hour reminder. Workflow scheduler usually paired with this.',
    channels: ['SMS', 'WHATSAPP', 'EMAIL'],
    variants: {
      SMS: {
        body: 'Reminder: {{appName}} appointment tomorrow at {{time}}. Reply STOP to cancel.',
      },
      WHATSAPP: {
        template: {
          name: 'appointment_reminder',
          language: 'en_US',
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: '{{firstName}}' },
                { type: 'text', text: '{{date}}' },
                { type: 'text', text: '{{time}}' },
              ],
            },
          ],
        },
      },
      EMAIL: {
        subject: 'Reminder: appointment on {{date}}',
        text: 'Hi {{firstName}}, just a quick note that your appointment is on {{date}} at {{time}}.',
      },
    },
  },
  {
    id: 'payment-receipt',
    name: 'Payment receipt',
    category: 'utility',
    description: 'Receipt-of-payment with a downloadable PDF link.',
    channels: ['EMAIL'],
    variants: {
      EMAIL: {
        subject: 'Receipt for {{amount}} — order #{{orderId}}',
        text:
          'Thanks {{firstName}}, we received {{amount}}.\n\n' +
          'Receipt PDF: {{receiptUrl}}\n\n' +
          'Order #{{orderId}}',
        html:
          '<h2>Payment received</h2>' +
          '<p>Thanks {{firstName}}, we received <strong>{{amount}}</strong>.</p>' +
          '<p>Order <strong>#{{orderId}}</strong> · <a href="{{receiptUrl}}">Receipt PDF</a></p>',
      },
    },
  },

  // -------------------- LIFECYCLE --------------------
  {
    id: 'welcome',
    name: 'Welcome / onboarding',
    category: 'lifecycle',
    description: 'First-touch welcome with a CTA to the next onboarding step.',
    channels: ['EMAIL', 'PUSH'],
    variants: {
      EMAIL: {
        subject: 'Welcome to {{appName}}, {{firstName}}',
        text:
          'Hi {{firstName}}! Glad you\'re here.\n\n' +
          'Set up your first project: {{onboardUrl}}\n\n' +
          "Reply with any questions — we read every email.",
        html:
          '<h2>Welcome to {{appName}}</h2>' +
          '<p>Hi {{firstName}}, glad you\'re here.</p>' +
          '<p><a href="{{onboardUrl}}">Set up your first project</a></p>' +
          "<p style=\"color:#666\">Reply with any questions — we read every email.</p>",
      },
      PUSH: { title: 'Welcome to {{appName}}', body: 'Tap to finish setting up.' },
    },
  },
  {
    id: 'churn-winback',
    name: 'Churn win-back',
    category: 'lifecycle',
    description: '30-day inactive trigger. Pair with a workflow on a `last_seen` query.',
    channels: ['EMAIL'],
    variants: {
      EMAIL: {
        subject: 'We miss you at {{appName}}',
        text:
          "Hi {{firstName}}, we noticed you haven't been around. " +
          "Here's what's new: {{whatsNewUrl}}\n\n" +
          'Use code {{couponCode}} for {{discountPct}}% off.',
      },
    },
  },

  // -------------------- MARKETING --------------------
  {
    id: 'product-announcement',
    name: 'Product announcement',
    category: 'marketing',
    description: 'Neutral announcement template — opt-in audience required.',
    channels: ['EMAIL', 'PUSH'],
    variants: {
      EMAIL: {
        subject: '{{headline}}',
        text:
          'Hi {{firstName}},\n\n' +
          '{{body}}\n\n' +
          'Read more: {{ctaUrl}}',
      },
      PUSH: { title: '{{headline}}', body: '{{summary}}' },
    },
  },
];

export function filterGallery(
  category: GalleryTemplate['category'] | 'all',
  search: string,
): GalleryTemplate[] {
  const q = search.trim().toLowerCase();
  return GALLERY.filter((t) => {
    if (category !== 'all' && t.category !== category) return false;
    if (!q) return true;
    return `${t.name} ${t.description} ${t.channels.join(' ')}`.toLowerCase().includes(q);
  });
}
