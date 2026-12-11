const base = require('../queue/jest.config.cjs')

module.exports = {
  ...base,
  transformIgnorePatterns: [
    'node_modules/(?!(sanitize-html|htmlparser2|domhandler|domutils|dom-serializer|domelementtype|entities|@mikro-orm|kysely|ai|@ai-sdk|ai-sdk-ollama|@workflow|@standard-schema|@tanstack/react-table|@tanstack/table-core|@tanstack/react-store|@tanstack/store|@platformatic|@fastify|fast-json-stringify|snappyjs|lz4js)/)',
  ],
  moduleNameMapper: {
    ...base.moduleNameMapper,
    '^@open-mercato/queue/(.*)$': '<rootDir>/../queue/src/$1',
    '^@open-mercato/enterprise-queue-kit$': '<rootDir>/../enterprise-queue-kit/src/index.ts',
    '^@open-mercato/enterprise-kafka-kit$': '<rootDir>/../enterprise-kafka-kit/src/index.ts',
  },
}
