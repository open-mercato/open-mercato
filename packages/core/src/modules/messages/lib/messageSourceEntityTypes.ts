/**
 * `Message.sourceEntityType` sentinels written by `communication_channels` for
 * messages it composes on the platform's behalf. Re-exported here for existing
 * `messages` and `communication_channels` callers while keeping the canonical
 * constant in `@open-mercato/shared/modules/messages/compose-payload` so
 * optional consumers (such as `customers`) can check it without coupling to
 * `messages`.
 */
export { SEND_AS_USER_SOURCE_ENTITY_TYPE } from '@open-mercato/shared/modules/messages/compose-payload'
export { EXTERNAL_CONVERSATION_SOURCE_ENTITY_TYPE } from './composeSourceChannelType'
