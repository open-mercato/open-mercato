const base = require('../events/jest.config.cjs')

module.exports = {
  ...base,
  transformIgnorePatterns: [
    'node_modules/(?!(sanitize-html|htmlparser2|domhandler|domutils|css-what|dom-serializer|domelementtype|entities|@mikro-orm|kysely|ai|@ai-sdk|ai-sdk-ollama|@workflow|@standard-schema|@tanstack/react-table|@tanstack/table-core|@tanstack/react-store|@tanstack/store|@platformatic|@fastify|fast-json-stringify|snappyjs|lz4js)/)',
  ],
  moduleNameMapper: {
    ...base.moduleNameMapper,
    '^@open-mercato/events/(.*)$': '<rootDir>/../events/src/$1',
    '^@open-mercato/enterprise-kafka-kit$': '<rootDir>/../enterprise-kafka-kit/src/index.ts',
  },
}
