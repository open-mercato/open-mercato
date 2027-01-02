import { asFunction, asValue } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CHANNEL_EMAIL_READER } from '@open-mercato/core/helpers/email/deliveryReaders'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { asScopedService, defineProcessDiRegistrar, registerProcessActivation } from '@open-mercato/shared/lib/di/process-registrar'
import { getRequestScopeContainer, runInRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { registerEmailTransport } from '@open-mercato/shared/lib/email/transport'
import {
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
  ChannelThreadMapping,
  MessageReaction,
} from './data/entities'
import { getChannelAdapterRegistry } from './lib/adapter-registry-singleton'
import { ensureTestSeedAdapterRegistered } from './lib/test-seed'
import { sendAsUser, validateSenderChannel } from './lib/send-as-user'
import { isSystemEmailTransportConfigured, sendSystemEmail } from './lib/system-email'
import { resolveChannelTypeSafely } from './lib/resolve-channel-type'
import { enqueueOutboundDelivery } from './lib/queue'
import { resolveChannelThreadAccessSafely } from './lib/channel-thread-access'
import { createChannelFolderCursorStore } from './lib/channel-folder-cursor-store'
import { createChannelEmailReader } from './lib/channel-email-reader'
import { buildChannelInboxPredicate } from './lib/channel-inbox-predicate'
import {
  buildInboundMessagePredicate,
  findInboundChannelMessageIds,
} from './lib/inbound-message-predicate'
import {
  createCommunicationChannelsPrivacyHandler,
  type IntegrationCredentialsDeleter,
} from './lib/privacy'
import { MESSAGES_COMPOSE_SENDER_OPTIONS_PROVIDER } from '@open-mercato/core/modules/messages/lib/composeSenderOptions'
import { createComposeSenderOptionsProvider } from './lib/compose-sender-options'

function registerLegacy(container: AppContainer) {
  // Test-only: register the network-free stub channel adapter when
  // `OM_ENABLE_TEST_CHANNEL_SEEDING` is set (no-op in production). Lets the
  // integration harness connect a channel + complete the outbound send chain.
  // See lib/test-seed.ts.
  ensureTestSeedAdapterRegistered()
  registerEmailTransport({
    id: 'communication_channels',
    send: async (payload) => {
      await sendSystemEmail(container, payload)
    },
    sendWithResult: (payload) => sendSystemEmail(container, payload),
    isConfigured: isSystemEmailTransportConfigured,
    supportsMultipleRecipients: true,
  })

  registerServices(container)
}

function registerServices(container: AppContainer) {
  container.register({
    // Entity class registrations (for EntityManager lookups by string)
    CommunicationChannel: asValue(CommunicationChannel),
    ExternalConversation: asValue(ExternalConversation),
    ExternalMessage: asValue(ExternalMessage),
    MessageChannelLink: asValue(MessageChannelLink),
    ChannelThreadMapping: asValue(ChannelThreadMapping),
    MessageReaction: asValue(MessageReaction),
    [CHANNEL_EMAIL_READER]: asScopedService((scope) =>
      createChannelEmailReader(scope.resolve<EntityManager>('em')),
    ),

    // Channel adapter registry — process-wide singleton backed by globalThis so
    // the auth-less webhook route resolves the same registry as DI consumers.
    // See lib/adapter-registry-singleton.ts.
    channelAdapterRegistry: asValue(getChannelAdapterRegistry()),
    channelFolderCursorStore: asFunction(({ em }: { em: EntityManager }) => createChannelFolderCursorStore(em)).scoped().proxy(),

    // In-process send-as-user facade. Cross-module callers (e.g. the customers
    // compose route) resolve this instead of making an HTTP self-call.
    communicationChannelsSendAsUser: asValue(sendAsUser),
    // Up-front ownership + deliverability check for a mailbox the messages
    // module will only hand a message to later (scheduled send).
    communicationChannelsValidateSenderChannel: asValue(validateSenderChannel),
    communicationChannelsSendSystemEmail: asValue(sendSystemEmail),

    // Cross-module channel-type lookup. The messages compose route resolves this
    // to decide whether an external correspondent must carry an email address
    // (#4975); absent module or failed lookup reads as "unknown", which the
    // messages validator handles fail-closed.
    communicationChannelsResolveChannelType: asValue(resolveChannelTypeSafely),

    // Cross-module channel-thread authorization. An inbound channel message has
    // no platform sender and no recipients, so the messages module's
    // sender-or-recipient reply guard denies every operator (#5535); it resolves
    // this facade to fall back on the channel's own access rule for threads this
    // module owns. Absent module or failed lookup reads as "internal thread",
    // which leaves the participant rule in force.
    communicationChannelsResolveChannelThreadAccess: asValue(resolveChannelThreadAccessSafely),
    // Inbox-list counterpart (#6106): a SQL predicate over `messages as m` selecting
    // inbound messages on unassigned conversations of channels the actor may work.
    // Same optional-module, fail-closed contract: absent module = no widening.
    communicationChannelsBuildChannelInboxPredicate: asValue(buildChannelInboxPredicate),
    // Inbound technical-sender predicates (#13873): identify messages linked as
    // inbound channel deliveries so `messages` never grants author-side rights
    // to their technical sender (including legacy rows without `cc:` keys).
    communicationChannelsBuildInboundMessagePredicate: asValue(buildInboundMessagePredicate),
    communicationChannelsIsInboundMessage: asValue(findInboundChannelMessageIds),

    // Cross-module outbound re-enqueue. The messages email retry tick resolves
    // this to recover a mailbox delivery whose queue job was lost; absent module
    // means there is no mailbox path to recover.
    communicationChannelsEnqueueOutboundDelivery: asValue(enqueueOutboundDelivery),
    communicationChannelsPrivacyHandler: asScopedService((scope) =>
      createCommunicationChannelsPrivacyHandler(
        scope.resolve<EntityManager>('em'),
        scope.resolve<IntegrationCredentialsDeleter>('integrationCredentialsService', { allowUnregistered: true }) ?? null,
      ),
    ),
    [MESSAGES_COMPOSE_SENDER_OPTIONS_PROVIDER]: asScopedService((scope) =>
      createComposeSenderOptionsProvider(scope),
    ),
  })
}


async function sendFromCurrentCaller(payload: Parameters<typeof sendSystemEmail>[1]): ReturnType<typeof sendSystemEmail> {
  const active = getRequestScopeContainer()
  if (active) return sendSystemEmail(active as AppContainer, payload)
  return runInRequestScope(async () => {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const caller = await createRequestContainer()
    try {
      return await sendSystemEmail(caller, payload)
    } finally {
      await caller.dispose()
    }
  })
}

export const register = defineProcessDiRegistrar((container: AppContainer) => {
  registerServices(container)
  registerProcessActivation(container, () => {
    ensureTestSeedAdapterRegistered()
    registerEmailTransport({
      id: 'communication_channels',
      send: async (payload) => {
        await sendFromCurrentCaller(payload)
      },
      sendWithResult: sendFromCurrentCaller,
      isConfigured: isSystemEmailTransportConfigured,
      supportsMultipleRecipients: true,
    })
  })
}, { legacy: registerLegacy })
