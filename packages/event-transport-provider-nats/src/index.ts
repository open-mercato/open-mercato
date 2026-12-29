export {
  DEFAULT_NATS_CONNECT_TIMEOUT_MS,
  DEFAULT_NATS_MAX_PENDING_BYTES,
  DEFAULT_NATS_MAX_PING_OUT,
  DEFAULT_NATS_MAX_RECONNECT_ATTEMPTS,
  DEFAULT_NATS_PING_INTERVAL_MS,
  DEFAULT_NATS_PUBLISH_TIMEOUT_MS,
  DEFAULT_NATS_RECONNECT_TIME_WAIT_MS,
  DEFAULT_NATS_SUBJECT_PREFIX,
  NATS_EVENT_TRANSPORT_ID,
  NATS_EVENT_TRANSPORT_PACKAGE_NAME,
  natsEventTransportNamespaceSchema,
  natsEventTransportSettingsSchema,
  natsEventTransportSubjectPrefixSchema,
  parseNatsEventTransportSettings,
  resolveNatsEventTransportSettingsFromEnv,
  type NatsEventTransportRawSettings,
  type ResolvedNatsEventTransportSettings,
  type ResolvedNatsTlsSettings,
} from './settings'

export {
  createNatsEventTransport,
  eventTransport,
  natsEventTransport,
  type NatsConnectorLike,
} from './transport'

export { default } from './transport'
