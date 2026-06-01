const fs = require('fs');
const path = require('path');

const legacyPath = path.join(__dirname, '../packages/prisma/modules/99_legacy.prisma');
let legacyContent = fs.readFileSync(legacyPath, 'utf-8');

// Find all models and enums with their preceding comments
const blockRegex = /(?:^\/\/\/.*(?:\n\/\/\/.*)*\n)?^(?:model|enum)\s+([a-zA-Z0-9_]+)\s*\{[\s\S]*?^\}/gm;

const blocks = [];
let match;
while ((match = blockRegex.exec(legacyContent)) !== null) {
  blocks.push({
    name: match[1],
    content: match[0],
    startIndex: match.index,
    endIndex: match.index + match[0].length
  });
}

// Define the routing mapping
const rules = [
  { prefix: 'ab_', file: '14_experiments.prisma' },
  { prefix: 'agent_', file: '12_agent.prisma' },
  { prefix: 'api_', file: '10_webhook.prisma' },
  { prefix: 'apikey_', file: '02_auth.prisma' },
  { prefix: 'audit_', file: '11_audit.prisma' },
  { prefix: 'backup_', file: '16_infrastructure.prisma' },
  { prefix: 'billing_', file: '09_billing.prisma' },
  { prefix: 'bot_', file: '16_infrastructure.prisma' },
  { prefix: 'brand_', file: '17_trust_safety.prisma' },
  { prefix: 'browser_', file: '18_extensions.prisma' },
  { prefix: 'bulk_', file: '07_message.prisma' },
  { prefix: 'campaign', file: '19_campaigns.prisma' },
  { prefix: 'carrier_', file: '04_channel.prisma' },
  { prefix: 'cascade_', file: '13_workflow.prisma' },
  { prefix: 'channel_', file: '04_channel.prisma' },
  { prefix: 'consent_', file: '06_contact.prisma' },
  { prefix: 'contact_', file: '06_contact.prisma' },
  { prefix: 'conversation_', file: '08_conversation.prisma' },
  { prefix: 'csat_', file: '08_conversation.prisma' },
  { prefix: 'deflection_', file: '08_conversation.prisma' },
  { prefix: 'email_', file: '04_channel.prisma' },
  { prefix: 'facebook_', file: '04_channel.prisma' },
  { prefix: 'google_', file: '04_channel.prisma' },
  { prefix: 'inbound_', file: '07_message.prisma' },
  { prefix: 'instagram_', file: '04_channel.prisma' },
  { prefix: 'integration_', file: '21_integrations.prisma' },
  { prefix: 'knowledge_', file: '22_knowledge_base.prisma' },
  { prefix: 'linear_', file: '21_integrations.prisma' },
  { prefix: 'message_', file: '07_message.prisma' },
  { prefix: 'outbox_', file: '07_message.prisma' },
  { prefix: 'project_', file: '03_project.prisma' },
  { prefix: 'prompt_', file: '23_prompts.prisma' },
  { prefix: 'push_', file: '04_channel.prisma' },
  { prefix: 'razorpay_', file: '09_billing.prisma' },
  { prefix: 'rcs_', file: '04_channel.prisma' },
  { prefix: 'salesforce_', file: '21_integrations.prisma' },
  { prefix: 'segment_', file: '24_segments.prisma' },
  { prefix: 'sender_', file: '04_channel.prisma' },
  { prefix: 'slack_', file: '04_channel.prisma' },
  { prefix: 'sms_', file: '04_channel.prisma' },
  { prefix: 'social_', file: '04_channel.prisma' },
  { prefix: 'sso_', file: '02_auth.prisma' },
  { prefix: 'stripe_', file: '09_billing.prisma' },
  { prefix: 'subscription_', file: '09_billing.prisma' },
  { prefix: 'suppression_', file: '04_channel.prisma' },
  { prefix: 'sync_', file: '16_infrastructure.prisma' },
  { prefix: 'template_', file: '05_template.prisma' },
  { prefix: 'tenant_', file: '01_tenant.prisma' },
  { prefix: 'twilio_', file: '04_channel.prisma' },
  { prefix: 'twitter_', file: '04_channel.prisma' },
  { prefix: 'usage_', file: '09_billing.prisma' },
  { prefix: 'user_', file: '02_auth.prisma' },
  { prefix: 'voice_', file: '04_channel.prisma' },
  { prefix: 'webhook_', file: '10_webhook.prisma' },
  { prefix: 'whatsapp_', file: '04_channel.prisma' },
  { prefix: 'workflow_', file: '13_workflow.prisma' },
  { prefix: 'system_', file: '16_infrastructure.prisma' },
  { prefix: 'feature_', file: '16_infrastructure.prisma' },
  { prefix: 'rate_limit', file: '16_infrastructure.prisma' },
  { prefix: 'api_key', file: '02_auth.prisma' }
];

const fileAppends = {};
const defaultFile = '25_misc.prisma';

const getFileForModel = (name) => {
  for (const rule of rules) {
    if (name.toLowerCase().startsWith(rule.prefix)) {
      return rule.file;
    }
  }
  return defaultFile;
};

for (let i = blocks.length - 1; i >= 0; i--) {
  const block = blocks[i];
  const file = getFileForModel(block.name);
  
  if (!fileAppends[file]) {
    fileAppends[file] = [];
  }
  fileAppends[file].push(block.content);
  
  legacyContent = legacyContent.substring(0, block.startIndex) + legacyContent.substring(block.endIndex);
}

legacyContent = legacyContent.replace(/\n\s*\n/g, '\n\n');

const modulesDir = path.join(__dirname, '../packages/prisma/modules');

for (const [file, contents] of Object.entries(fileAppends)) {
  const filePath = path.join(modulesDir, file);
  contents.reverse();
  const appendStr = '\n\n' + contents.join('\n\n') + '\n';
  
  if (fs.existsSync(filePath)) {
    fs.appendFileSync(filePath, appendStr);
  } else {
    fs.writeFileSync(filePath, appendStr);
  }
}

if (legacyContent.trim().length === 0) {
  fs.unlinkSync(legacyPath);
} else {
  fs.writeFileSync(legacyPath, legacyContent);
}

console.log('Modularization complete!');
