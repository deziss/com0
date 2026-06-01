const fs = require('fs');
const path = require('path');

const PRISMA_DIR = path.join(__dirname, '../packages/prisma/modules');
const MISC_FILE = path.join(PRISMA_DIR, '25_misc.prisma');

const rules = [
  { prefix: 'channels', file: '04_channel.prisma' },
  { prefix: 'chaos_', file: '16_infrastructure.prisma' },
  { prefix: 'churn_', file: '20_campaigns.prisma' },
  { prefix: 'cnam_', file: '04_channel.prisma' },
  { prefix: 'conversion_', file: '14_experiments.prisma' },
  { prefix: 'cost_', file: '09_billing.prisma' },
  { prefix: 'csv_', file: '06_contact.prisma' },
  { prefix: 'custom_field_', file: '03_project.prisma' },
  { prefix: 'custom_role_', file: '02_auth.prisma' },
  { prefix: 'data_export_', file: '16_infrastructure.prisma' },
  { prefix: 'deploy_hook_', file: '10_webhook.prisma' },
  { prefix: 'dlp_', file: '17_trust_safety.prisma' },
  { prefix: 'dlq_', file: '16_infrastructure.prisma' },
  { prefix: 'dlr_', file: '04_channel.prisma' },
  { prefix: 'dnc_', file: '17_trust_safety.prisma' },
  { prefix: 'dsr_', file: '17_trust_safety.prisma' },
  { prefix: 'dunning_', file: '09_billing.prisma' },
  { prefix: 'geo_fence_', file: '17_trust_safety.prisma' },
  { prefix: 'holiday_calendar_', file: '03_project.prisma' },
  { prefix: 'impersonation_', file: '02_auth.prisma' },
  { prefix: 'india_dlt_', file: '04_channel.prisma' },
  { prefix: 'invite_', file: '02_auth.prisma' },
  { prefix: 'ivr_', file: '04_channel.prisma' },
  { prefix: 'journey_', file: '06_contact.prisma' },
  { prefix: 'kb_', file: '22_knowledge_base.prisma' },
  { prefix: 'llm_', file: '23_prompts.prisma' },
  { prefix: 'lookup_', file: '16_infrastructure.prisma' },
  { prefix: 'media_', file: '16_infrastructure.prisma' },
  { prefix: 'number_port_', file: '04_channel.prisma' },
  { prefix: 'oauth_', file: '02_auth.prisma' },
  { prefix: 'onboarding_', file: '20_campaigns.prisma' },
  { prefix: 'optin_', file: '06_contact.prisma' },
  { prefix: 'out_of_office_', file: '08_conversation.prisma' },
  { prefix: 'password_', file: '02_auth.prisma' },
  { prefix: 'persisted_', file: '16_infrastructure.prisma' },
  { prefix: 'preference_', file: '06_contact.prisma' },
  { prefix: 'presence_', file: '08_conversation.prisma' },
  { prefix: 'pricing_', file: '09_billing.prisma' },
  { prefix: 'push_', file: '04_channel.prisma' },
  { prefix: 'queue_', file: '16_infrastructure.prisma' },
  { prefix: 'rate_limit_', file: '16_infrastructure.prisma' },
  { prefix: 'report_', file: '16_infrastructure.prisma' },
  { prefix: 'role_', file: '02_auth.prisma' },
  { prefix: 'routing_', file: '04_channel.prisma' },
  { prefix: 'sandbox_', file: '03_project.prisma' },
  { prefix: 'scheduled_', file: '20_campaigns.prisma' },
  { prefix: 'script_', file: '23_prompts.prisma' },
  { prefix: 'segment_', file: '06_contact.prisma' },
  { prefix: 'session_', file: '02_auth.prisma' },
  { prefix: 'short_link_', file: '14_experiments.prisma' },
  { prefix: 'sms_', file: '04_channel.prisma' },
  { prefix: 'social_', file: '04_channel.prisma' },
  { prefix: 'spam_', file: '17_trust_safety.prisma' },
  { prefix: 'stripe_', file: '09_billing.prisma' },
  { prefix: 'subscription_', file: '09_billing.prisma' },
  { prefix: 'support_', file: '08_conversation.prisma' },
  { prefix: 'tag_', file: '06_contact.prisma' },
  { prefix: 'task_', file: '12_agent.prisma' },
  { prefix: 'tax_', file: '09_billing.prisma' },
  { prefix: 'template_', file: '05_template.prisma' },
  { prefix: 'tenant_', file: '01_core.prisma' },
  { prefix: 'test_', file: '14_experiments.prisma' },
  { prefix: 'ticket_', file: '08_conversation.prisma' },
  { prefix: 'time_', file: '16_infrastructure.prisma' },
  { prefix: 'translation_', file: '05_template.prisma' },
  { prefix: 'trigger_', file: '20_campaigns.prisma' },
  { prefix: 'trust_', file: '17_trust_safety.prisma' },
  { prefix: 'two_factor_', file: '02_auth.prisma' },
  { prefix: 'usage_', file: '09_billing.prisma' },
  { prefix: 'user_', file: '02_auth.prisma' },
  { prefix: 'voice_', file: '04_channel.prisma' },
  { prefix: 'webhook_', file: '10_webhook.prisma' },
  { prefix: 'whatsapp_', file: '04_channel.prisma' },
  { prefix: 'workflow_', file: '20_campaigns.prisma' },
  { prefix: 'workspace_', file: '01_core.prisma' }
];

async function main() {
  if (!fs.existsSync(MISC_FILE)) {
    console.log('25_misc.prisma not found. Exiting.');
    return;
  }

  const content = fs.readFileSync(MISC_FILE, 'utf-8');
  
  // Split into models/enums (naive parser)
  const blocks = content.split(/\n(?=model |enum |generator |datasource )/g);
  
  const headerBlocks = [];
  const unmatchedBlocks = [];
  
  const fileUpdates = {}; // { 'filename': [blocks...] }
  
  let matchCount = 0;
  let unmatchCount = 0;

  for (const block of blocks) {
    if (block.trim().startsWith('generator') || block.trim().startsWith('datasource')) {
      headerBlocks.push(block);
      continue;
    }
    
    let matched = false;
    for (const rule of rules) {
      if (block.trim().startsWith(`model ${rule.prefix}`) || block.trim().startsWith(`enum ${rule.prefix}`)) {
        if (!fileUpdates[rule.file]) {
          fileUpdates[rule.file] = [];
        }
        fileUpdates[rule.file].push(block);
        matched = true;
        matchCount++;
        break;
      }
    }
    
    if (!matched) {
      if (block.trim().startsWith('model ') || block.trim().startsWith('enum ')) {
        unmatchedBlocks.push(block);
        unmatchCount++;
      } else {
        headerBlocks.push(block); // Keep comments/imports if any at top
      }
    }
  }

  // Write matched blocks to respective files
  for (const [file, blocks] of Object.entries(fileUpdates)) {
    const targetPath = path.join(PRISMA_DIR, file);
    let targetContent = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf-8') : '';
    
    targetContent += '\n\n' + blocks.join('\n\n');
    fs.writeFileSync(targetPath, targetContent.trim() + '\n');
    console.log(`Appended ${blocks.length} blocks to ${file}`);
  }

  // Rewrite 25_misc.prisma with unmatched
  const newMiscContent = headerBlocks.join('\n') + '\n\n' + unmatchedBlocks.join('\n\n');
  fs.writeFileSync(MISC_FILE, newMiscContent.trim() + '\n');
  
  console.log(`\nMigration complete!`);
  console.log(`Matched and moved: ${matchCount} models/enums`);
  console.log(`Unmatched (left in 25_misc.prisma): ${unmatchCount} models/enums`);
}

main().catch(console.error);
