export {
  ENTERPRISE_KAFKA_KIT_PACKAGE,
  environmentKeySchema,
  kafkaTopicNameSchema,
  kafkaGroupIdSchema,
  kafkaExpectedClusterIdSchema,
  kafkaSaslSchema,
  kafkaAuthSchema,
  requireEnterpriseKafka,
  isStrictLoopbackHost,
  parseKafkaBroker,
  parseKafkaBrokers,
  validateAuthForTls,
  extractCredentialEnvVars,
  extractRequiredAuthEnvVars,
  hasResolvableAuthEnv,
  selectAvailableAuth,
  isOperatorAuthDistinct,
  type KafkaSaslConfig,
  type KafkaAuthConfig,
  type ParsedKafkaBroker,
} from './config'

export {
  kafkaResourceIdentity,
  type KafkaResourceKind,
} from './identity'

export {
  kafkaError,
  mapKafkaError,
  withKafkaAbort,
  redactKafkaErrorSummary,
  safeReportKafkaError,
  type KafkaErrorContext,
} from './errors'

export {
  validateOidcTokenUrl,
  validateAwsRoleArn,
  createMskIamBearerToken,
  resolveKafkaConnectionAuth,
  type AwsCredentialIdentity,
  type AwsCredentialProvider,
  type MskIamTokenInput,
  type ResolvedKafkaConnectionAuth,
} from './auth'

export {
  loadKafkaSdk,
  attachClusterIdentityGuard,
  createKafkaAdmin,
  createKafkaProducer,
  createKafkaConsumer,
  createKafkaBroadcastProducer,
  createKafkaDirectFetchConsumer,
  closeKafkaClient,
  type KafkaSdkModule,
  type ClusterIdentityGuard,
  type KafkaClientBaseConfig,
  type KafkaOptionalClusterBaseConfig,
  type KafkaProducerConfig,
  type KafkaConsumerConfig,
} from './client'

export type {
  Admin,
  Base,
  Consumer,
  Producer,
  ClusterMetadata,
  Message,
  MessagesStream,
  GroupAssignment,
  ConsumerGroupJoinPayload,
} from '@platformatic/kafka'
