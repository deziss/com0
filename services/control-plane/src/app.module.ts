import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ThrottlerModule } from '@nestjs/throttler';
import { RegionRoutingMiddleware } from './common/region-routing.middleware.js';
import { GqlThrottlerGuard } from './common/gql-throttler.guard.js';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { TenantResolutionGuard } from './common/tenant-resolution.guard.js';
import { HipaaPhiInterceptor } from './common/hipaa-phi.interceptor.js';


import { PrometheusModule } from '@willsoto/nestjs-prometheus';
import { join } from 'node:path';
import { loadEnv } from './config/env.js';
import { PrismaModule } from './common/prisma.module.js';
import { HipaaModule } from './common/hipaa.module.js';
import { HealthController } from './health/health.controller.js';
import { AuthModule } from './auth/auth.module.js';
import { TenantModule } from './tenant/tenant.module.js';
import { ProjectModule } from './project/project.module.js';
import { MessagingModule } from './messaging/messaging.module.js';
import { Com0GraphQLModule } from './graphql/graphql.module.js';
import { TemplateModule } from './templates/template.module.js';
import { WebhookModule } from './webhooks/webhook.module.js';
import { ChannelsModule } from './channels/channels.module.js';
import { ContactsModule } from './contacts/contacts.module.js';
import { AgentsModule } from './agents/agents.module.js';
import { LlmCredentialsModule } from './llm-credentials/llm-credentials.module.js';
import { StreamingModule } from './streaming/streaming.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { SecretsModule } from './secrets/secrets.module.js';
import { SuppressionModule } from './suppression/suppression.module.js';
import { AuditModule } from './audit/audit.module.js';
import { BillingModule } from './billing/billing.module.js';
import { WorkflowsModule } from './workflows/workflows.module.js';
import { TeamModule } from './team/team.module.js';
import { KnowledgeModule } from './knowledge/knowledge.module.js';
import { AnalyticsModule } from './analytics/analytics.module.js';
import { InvitesModule } from './invites/invites.module.js';
import { LogsModule } from './logs/logs.module.js';
import { UploadsModule } from './uploads/uploads.module.js';
import { LimitsModule } from './limits/limits.module.js';
import { ComplianceModule } from './compliance/compliance.module.js';
import { StreamsModule } from './streams/streams.module.js';
import { VerifyModule } from './verify/verify.module.js';
import { LookupModule } from './lookup/lookup.module.js';
import { DsrModule } from './dsr/dsr.module.js';
import { PreferencesModule } from './preferences/preferences.module.js';
import { NumbersModule } from './numbers/numbers.module.js';
import { CostModule } from './cost/cost.module.js';
import { ProxyModule } from './proxy/proxy.module.js';
import { RoutingModule } from './routing/routing.module.js';
import { ConversationsModule } from './conversations/conversations.module.js';
import { EmailOnboardingModule } from './email-onboarding/email-onboarding.module.js';
import { StatusModule } from './status/status.module.js';
import { SendTimeModule } from './send-time/send-time.module.js';
import { SurveysModule } from './surveys/surveys.module.js';
import { SegmentsModule } from './segments/segments.module.js';
import { SavedRepliesModule } from './saved-replies/saved-replies.module.js';
import { SlackModule } from './slack/slack.module.js';
import { ImpersonationModule } from './impersonation/impersonation.module.js';
import { EmailTrackingModule } from './email-tracking/tracking.module.js';
import { OnboardingModule } from './onboarding/onboarding.module.js';
import { QuietHoursModule } from './quiet-hours/quiet-hours.module.js';
import { SenderHealthModule } from './sender-health/sender-health.module.js';
import { ApiKeysModule } from './api-keys/api-keys.module.js';
import { ScimModule } from './scim/scim.module.js';
import { BulkModule } from './bulk/bulk.module.js';
import { AbuseModule } from './abuse/abuse.module.js';
import { ProviderHealthModule } from './provider-health/provider-health.module.js';
import { WarmupModule } from './warmup/warmup.module.js';
import { SlaModule } from './sla/sla.module.js';
import { AgentCapacityModule } from './agent-capacity/capacity.module.js';
import { TenantExportModule } from './tenant-export/export.module.js';
import { ProviderCredentialsModule } from './provider-credentials/provider-credentials.module.js';
import { LineageModule } from './lineage/lineage.module.js';
import { BackupDrillsModule } from './backup-drills/backup-drills.module.js';
import { RoutingOptimizerModule } from './routing-optimizer/optimizer.module.js';
import { CostAnomalyModule } from './cost-anomaly/anomaly.module.js';
import { CostLogModule } from './cost-log/cost-log.module.js';
import { TenantCloneModule } from './tenant-clone/clone.module.js';
import { ResidencyModule } from './residency/residency.module.js';
import { VoiceRecordingModule } from './voice-recording/recording.module.js';
import { ConsentTimelineModule } from './consent-timeline/consent-timeline.module.js';
import { ChaosModule } from './chaos/chaos.module.js';
import { AgentBudgetsModule } from './agent-budgets/agent-budgets.module.js';
import { EmailScorerModule } from './email-scorer/email-scorer.module.js';
import { ScheduledReportsModule } from './scheduled-reports/scheduled-reports.module.js';
import { AnalyticsSnapshotsModule } from './analytics-snapshots/analytics-snapshots.module.js';
import { CompliancePostureModule } from './compliance-posture/compliance-posture.module.js';
import { ContactTagsModule } from './contact-tags/contact-tags.module.js';
import { ForecastingModule } from './forecasting/forecasting.module.js';
import { KbIngestionModule } from './kb-ingestion/kb-ingestion.module.js';
import { LinkPoliciesModule } from './link-policies/link-policies.module.js';
import { PromptLibraryModule } from './prompt-library/prompt-library.module.js';
import { TrustPortalModule } from './trust-portal/trust-portal.module.js';
import { AttestationModule } from './compliance-attestation/attestation.module.js';
import { ResourceVersioningModule } from './resource-versioning/snapshots.module.js';
import { InboundClassifierModule } from './inbound-classifier/inbound-classifier.module.js';
import { SiemExportModule } from './siem-export/siem.module.js';
import { RegionHealthModule } from './region-health/region-health.module.js';
import { OnboardingSequenceModule } from './onboarding-sequence/onboarding-sequence.module.js';
import { CsvMapperModule } from './csv-mapper/csv-mapper.module.js';
import { DeployHooksModule } from './deploy-hooks/deploy-hooks.module.js';
import { ApiKeyRotationModule } from './api-key-rotation/api-key-rotation.module.js';
import { ChurnRiskModule } from './churn-risk/churn-risk.module.js';
import { OAuthAppsModule } from './oauth-apps/oauth-apps.module.js';
import { DlrReconciliationModule } from './dlr-reconciliation/dlr-reconciliation.module.js';
import { ReplicationLagModule } from './replication-lag/replication-lag.module.js';
import { DeflectionMetricsModule } from './deflection-metrics/deflection-metrics.module.js';
import { AgentEvalsModule } from './agent-evals/agent-evals.module.js';
import { PricingSimulatorModule } from './pricing-simulator/pricing-simulator.module.js';
import { OutOfOfficeModule } from './out-of-office/out-of-office.module.js';
import { HolidayCalendarModule } from './holiday-calendar/holiday-calendar.module.js';
import { PersistedQueriesModule } from './persisted-queries/persisted-queries.module.js';
import { StepUpAuthModule } from './step-up-auth/step-up-auth.module.js';
import { GeoFenceModule } from './geo-fence/geo-fence.module.js';
import { WebhookReplayModule } from './webhook-replay/webhook-replay.module.js';
import { DlpScannerModule } from './dlp-scanner/dlp-scanner.module.js';
import { EmailHeatmapModule } from './email-heatmap/email-heatmap.module.js';
import { MultilangTemplatesModule } from './multilang-templates/multilang-templates.module.js';
import { ConversionFunnelsModule } from './conversion-funnels/conversion-funnels.module.js';
import { CsatFeedbackModule } from './csat-feedback/csat-feedback.module.js';
import { JourneyTimelineModule } from './journey-timeline/journey-timeline.module.js';
import { ScheduledImportsModule } from './scheduled-imports/scheduled-imports.module.js';
import { ConversationTransferModule } from './conversation-transfer/conversation-transfer.module.js';
import { ApiRecordingsModule } from './api-recordings/api-recordings.module.js';
import { PresenceModule } from './presence/presence.module.js';
import { TwoFactorModule } from './two-factor/two-factor.module.js';
import { MediaLibraryModule } from './media-library/media-library.module.js';
import { MediaTranscoderModule } from './media-transcoder/media-transcoder.module.js';
import { VoiceTranscriptionModule } from './voice-transcription/voice-transcription.module.js';
import { FeatureFlagsModule } from './feature-flags/feature-flags.module.js';
import { EngagementScoreModule } from './engagement-score/engagement-score.module.js';
import { TrialConversionModule } from './trial-conversion/trial-conversion.module.js';
import { AbResultsModule } from './ab-results/ab-results.module.js';
import { AgentCostAttributionModule } from './agent-cost-attribution/agent-cost-attribution.module.js';
import { SmartSegmentsModule } from './smart-segments/smart-segments.module.js';
import { BrandSafetyModule } from './brand-safety/brand-safety.module.js';
import { WebRtcSignalingModule } from './webrtc-signaling/webrtc-signaling.module.js';
import { WarmupRampModule } from './warmup-ramp/warmup-ramp.module.js';
import { ChannelQuotaModule } from './channel-quota/channel-quota.module.js';
import { InboxSnoozeModule } from './inbox-snooze/inbox-snooze.module.js';
import { BotVerificationModule } from './bot-verification/bot-verification.module.js';
import { AgentSkillsModule } from './agent-skills/agent-skills.module.js';
import { BrowserExtensionModule } from './browser-extension/browser-extension.module.js';
import { ResellerAccountsModule } from './reseller-accounts/reseller-accounts.module.js';
import { CustomFieldsModule } from './custom-fields/custom-fields.module.js';
import { PromoCodesModule } from './promo-codes/promo-codes.module.js';
import { InboundObserverModule } from './inbound-observer/inbound-observer.module.js';
import { SsoModule } from './sso/sso.module.js';
import { PreferenceCenterModule } from './preference-center/preference-center.module.js';
import { DlqModule } from './dlq/dlq.module.js';
import { UsageAlertsModule } from './usage-alerts/usage-alerts.module.js';
import { ApiChangelogModule } from './api-changelog/api-changelog.module.js';
import { TcrRegistrationsModule } from './tcr-registrations/tcr-registrations.module.js';
import { IvrFlowsModule } from './ivr-flows/ivr-flows.module.js';
import { TemplateBlocksModule } from './template-blocks/template-blocks.module.js';
import { RegionFailoverModule } from './region-failover/region-failover.module.js';
import { SmsRateCardsModule } from './sms-rate-cards/sms-rate-cards.module.js';
import { NumberPortingModule } from './number-porting/number-porting.module.js';
import { WhatsAppTemplatesModule } from './whatsapp-templates/whatsapp-templates.module.js';
import { EmailSenderAuthModule } from './email-sender-auth/email-sender-auth.module.js';
import { WebhookTransformsModule } from './webhook-transforms/webhook-transforms.module.js';
import { CarrierOutagesModule } from './carrier-outages/carrier-outages.module.js';
import { IndiaDltModule } from './india-dlt/india-dlt.module.js';
import { NumberMaskingModule } from './number-masking/number-masking.module.js';
import { EmailReputationModule } from './email-reputation/email-reputation.module.js';
import { DncRegistryModule } from './dnc-registry/dnc-registry.module.js';
import { ProviderErrorCodesModule } from './provider-error-codes/provider-error-codes.module.js';
import { AbExperimentsModule } from './ab-experiments/ab-experiments.module.js';
import { ContactDedupModule } from './contact-dedup/contact-dedup.module.js';
import { ShortLinksModule } from './short-links/short-links.module.js';
import { InboundRoutingModule } from './inbound-routing/inbound-routing.module.js';
import { DataExportsModule } from './data-exports/data-exports.module.js';
import { CampaignsModule } from './campaigns/campaigns.module.js';
import { SenderIdentitiesModule } from './sender-identities/sender-identities.module.js';
import { MessageRetryModule } from './message-retry/message-retry.module.js';
import { OptinFormsModule } from './optin-forms/optin-forms.module.js';
import { ConversationSlaModule } from './conversation-sla/conversation-sla.module.js';
import { RcsModule } from './rcs/rcs.module.js';
import { StirShakenModule } from './stir-shaken/stir-shaken.module.js';
import { PushTokensModule } from './push-tokens/push-tokens.module.js';
import { SocialDmModule } from './social-dm/social-dm.module.js';
import { NotificationCascadeModule } from './notification-cascade/notification-cascade.module.js';
import { VoiceSessionsModule } from './voice-sessions/voice-sessions.module.js';
import { EmailDomainAuthModule } from './email-domain-auth/email-domain-auth.module.js';
import { ContactTimelineModule } from './contact-timeline/contact-timeline.module.js';
import { ScheduledMessagesModule } from './scheduled-messages/scheduled-messages.module.js';
import { AgentAvailabilityModule } from './agent-availability/agent-availability.module.js';
import { BounceHandlerModule } from './bounce-handler/bounce-handler.module.js';
import { ConsentModule } from './consent/consent.module.js';
import { ProviderFailoverModule } from './provider-failover/provider-failover.module.js';
import { WebhookDeliveriesModule } from './webhook-deliveries/webhook-deliveries.module.js';
import { ContactImportsModule } from './contact-imports/contact-imports.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: (env) => loadEnv(),
    }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 600 }]),
    PrometheusModule.register({ defaultMetrics: { enabled: true } }),
    PrismaModule,
    HipaaModule,
    SecretsModule,
    AuditModule,
    AuthModule,
    TenantModule,
    ProjectModule,
    TemplateModule,
    MessagingModule,
    WebhookModule,
    ChannelsModule,
    ContactsModule,
    AgentsModule,
    LlmCredentialsModule,
    StreamingModule,
    RealtimeModule,
    SuppressionModule,
    BillingModule,
    WorkflowsModule,
    TeamModule,
    KnowledgeModule,
    AnalyticsModule,
    InvitesModule,
    LogsModule,
    UploadsModule,
    LimitsModule,
    ComplianceModule,
    StreamsModule,
    VerifyModule,
    LookupModule,
    DsrModule,
    PreferencesModule,
    NumbersModule,
    CostModule,
    ProxyModule,
    RoutingModule,
    ConversationsModule,
    EmailOnboardingModule,
    StatusModule,
    SendTimeModule,
    SurveysModule,
    SegmentsModule,
    SavedRepliesModule,
    SlackModule,
    ImpersonationModule,
    EmailTrackingModule,
    OnboardingModule,
    QuietHoursModule,
    SenderHealthModule,
    ApiKeysModule,
    ScimModule,
    BulkModule,
    AbuseModule,
    ProviderHealthModule,
    WarmupModule,
    SlaModule,
    AgentCapacityModule,
    TenantExportModule,
    ProviderCredentialsModule,
    LineageModule,
    BackupDrillsModule,
    RoutingOptimizerModule,
    CostAnomalyModule,
    CostLogModule,
    TenantCloneModule,
    ResidencyModule,
    VoiceRecordingModule,
    ConsentTimelineModule,
    ChaosModule,
    AgentBudgetsModule,
    EmailScorerModule,
    ScheduledReportsModule,
    AnalyticsSnapshotsModule,
    CompliancePostureModule,
    ContactTagsModule,
    ForecastingModule,
    KbIngestionModule,
    LinkPoliciesModule,
    PromptLibraryModule,
    TrustPortalModule,
    AttestationModule,
    ResourceVersioningModule,
    InboundClassifierModule,
    SiemExportModule,
    RegionHealthModule,
    OnboardingSequenceModule,
    CsvMapperModule,
    DeployHooksModule,
    ApiKeyRotationModule,
    ChurnRiskModule,
    OAuthAppsModule,
    DlrReconciliationModule,
    ReplicationLagModule,
    DeflectionMetricsModule,
    AgentEvalsModule,
    PricingSimulatorModule,
    OutOfOfficeModule,
    HolidayCalendarModule,
    PersistedQueriesModule,
    StepUpAuthModule,
    GeoFenceModule,
    WebhookReplayModule,
    DlpScannerModule,
    EmailHeatmapModule,
    MultilangTemplatesModule,
    ConversionFunnelsModule,
    CsatFeedbackModule,
    JourneyTimelineModule,
    ScheduledImportsModule,
    ConversationTransferModule,
    ApiRecordingsModule,
    PresenceModule,
    TwoFactorModule,
    MediaLibraryModule,
    MediaTranscoderModule,
    VoiceTranscriptionModule,
    FeatureFlagsModule,
    EngagementScoreModule,
    TrialConversionModule,
    AbResultsModule,
    AgentCostAttributionModule,
    SmartSegmentsModule,
    BrandSafetyModule,
    WebRtcSignalingModule,
    WarmupRampModule,
    ChannelQuotaModule,
    InboxSnoozeModule,
    BotVerificationModule,
    AgentSkillsModule,
    BrowserExtensionModule,
    ResellerAccountsModule,
    CustomFieldsModule,
    PromoCodesModule,
    InboundObserverModule,
    SsoModule,
    PreferenceCenterModule,
    DlqModule,
    UsageAlertsModule,
    ApiChangelogModule,
    TcrRegistrationsModule,
    IvrFlowsModule,
    TemplateBlocksModule,
    RegionFailoverModule,
    SmsRateCardsModule,
    NumberPortingModule,
    WhatsAppTemplatesModule,
    EmailSenderAuthModule,
    WebhookTransformsModule,
    CarrierOutagesModule,
    IndiaDltModule,
    NumberMaskingModule,
    EmailReputationModule,
    DncRegistryModule,
    ProviderErrorCodesModule,
    AbExperimentsModule,
    ContactDedupModule,
    ShortLinksModule,
    InboundRoutingModule,
    DataExportsModule,
    CampaignsModule,
    SenderIdentitiesModule,
    MessageRetryModule,
    OptinFormsModule,
    ConversationSlaModule,
    RcsModule,
    StirShakenModule,
    PushTokensModule,
    SocialDmModule,
    NotificationCascadeModule,
    VoiceSessionsModule,
    EmailDomainAuthModule,
    ContactTimelineModule,
    ScheduledMessagesModule,
    AgentAvailabilityModule,
    BounceHandlerModule,
    ConsentModule,
    ProviderFailoverModule,
    WebhookDeliveriesModule,
    ContactImportsModule,
    Com0GraphQLModule,
  ],
  controllers: [HealthController],
  providers: [
    { provide: APP_GUARD, useClass: TenantResolutionGuard },
    { provide: APP_GUARD, useClass: GqlThrottlerGuard },
    { provide: APP_INTERCEPTOR, useClass: HipaaPhiInterceptor },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RegionRoutingMiddleware).forRoutes('*');
  }
}
