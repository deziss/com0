const fs = require('fs');
const path = require('path');

const PRISMA_DIR = path.join(__dirname, '../packages/prisma/modules');
const MISC_FILE = path.join(PRISMA_DIR, '25_misc.prisma');

const prefixToModule = {
  data_exports: '16_infrastructure.prisma',
  data_export_files: '16_infrastructure.prisma',
  deploy_hooks: '10_webhook.prisma',
  geo_fences: '17_trust_safety.prisma',
  promo_: '09_billing.prisma',
  provider_: '04_channel.prisma', 
  proxy_: '04_channel.prisma',
  public_holiday_catalog: '03_project.prisma',
  region_: '16_infrastructure.prisma',
  replication_: '16_infrastructure.prisma',
  reseller_: '09_billing.prisma',
  residency_migrations: '16_infrastructure.prisma',
  resource_snapshots: '16_infrastructure.prisma',
  robocall_: '17_trust_safety.prisma',
  saved_replies: '05_template.prisma',
  short_links: '14_experiments.prisma',
  siem_forwarders: '16_infrastructure.prisma',
  sla_policies: '08_conversation.prisma',
  smart_segment: '06_contact.prisma',
  status_incident: '16_infrastructure.prisma',
  status_subscribers: '16_infrastructure.prisma',
  step_up_: '02_auth.prisma',
  stir_shaken_: '17_trust_safety.prisma',
  stream_: '16_infrastructure.prisma',
  survey_: '20_campaigns.prisma',
  tcr_: '17_trust_safety.prisma',
  trial_: '09_billing.prisma',
  verifications: '02_auth.prisma',
  verify_totp_enrollments: '02_auth.prisma',
  warmup_: '20_campaigns.prisma',
  webrtc_: '08_conversation.prisma',
  fx_rates: '09_billing.prisma',
  invoice_lines: '09_billing.prisma',
  link_policies: '17_trust_safety.prisma',
  plan_features: '09_billing.prisma',
  saml_: '02_auth.prisma',
};

async function main() {
  if (!fs.existsSync(MISC_FILE)) {
    console.log('25_misc.prisma not found. Exiting.');
    return;
  }

  const content = fs.readFileSync(MISC_FILE, 'utf-8');
  const blocks = content.split(/\n(?=model |enum |generator |datasource )/g);
  
  const fileUpdates = {}; // { 'filename': [blocks...] }
  let matchCount = 0;
  let unmatchCount = 0;

  for (const block of blocks) {
    if (block.trim().startsWith('generator') || block.trim().startsWith('datasource')) {
      continue;
    }
    
    let matched = false;
    for (const [prefix, file] of Object.entries(prefixToModule)) {
      if (block.trim().startsWith(`model ${prefix}`) || block.trim().startsWith(`enum ${prefix}`)) {
        if (!fileUpdates[file]) fileUpdates[file] = [];
        fileUpdates[file].push(block);
        matched = true;
        matchCount++;
        break;
      }
    }
    
    // Explicit override for some provider things that belong to infrastructure
    if (block.trim().startsWith('model provider_health') || block.trim().startsWith('model provider_switch_events')) {
       // already matched to 04_channel, move it
       fileUpdates['04_channel.prisma'].pop();
       if (!fileUpdates['16_infrastructure.prisma']) fileUpdates['16_infrastructure.prisma'] = [];
       fileUpdates['16_infrastructure.prisma'].push(block);
    }
    
    if (!matched) {
      if (block.trim().startsWith('model ') || block.trim().startsWith('enum ')) {
        console.log('UNMATCHED:', block.substring(0, block.indexOf('{')).trim());
        unmatchCount++;
      }
    }
  }

  // Write matched blocks to respective files
  for (const [file, blockArray] of Object.entries(fileUpdates)) {
    const targetPath = path.join(PRISMA_DIR, file);
    let targetContent = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf-8') : '';
    targetContent += '\n\n' + blockArray.join('\n\n');
    fs.writeFileSync(targetPath, targetContent.trim() + '\n');
    console.log(`Appended ${blockArray.length} blocks to ${file}`);
  }

  if (unmatchCount === 0) {
    fs.unlinkSync(MISC_FILE);
    console.log(`\nAll models matched! Deleted 25_misc.prisma`);
  } else {
    console.log(`\nWarning: ${unmatchCount} models left unmatched.`);
  }
}

main().catch(console.error);
