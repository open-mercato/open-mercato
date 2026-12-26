/** @type {import('jest').Config} */
const base = require('../../jest.config.base.cjs')

module.exports = {
  ...base,
  testEnvironment: 'node',
  watchman: false,
  rootDir: '.',
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  moduleNameMapper: {
    '^@/\\.mercato/generated/(.*)$': '<rootDir>/.mercato/generated/$1',
    '^@/generated/(.*)$': '<rootDir>/.mercato/generated/$1',
    '^@/(.*)$': '<rootDir>/src/$1',
    '^#generated/(.*)$': '<rootDir>/../../packages/core/generated/$1',
    '^@open-mercato/core/generated/(.*)$': '<rootDir>/../../packages/core/generated/$1',
    '^@open-mercato/core/(.*)$': '<rootDir>/../../packages/core/src/$1',
    '^@open-mercato/inbox-ops/(.*)$': '<rootDir>/../../packages/inbox-ops/src/$1',
    '^@open-mercato/shared/(.*)$': '<rootDir>/../../packages/shared/src/$1',
    '^@open-mercato/ui/(.*)$': '<rootDir>/../../packages/ui/src/$1',
    '^@open-mercato/enterprise$': '<rootDir>/../../packages/enterprise/src/index.ts',
    '^@open-mercato/enterprise/(.*)$': '<rootDir>/../../packages/enterprise/src/$1',
    '^@open-mercato/cache$': '<rootDir>/../../packages/cache/src/index.ts',
    '^@open-mercato/cache/(.*)$': '<rootDir>/../../packages/cache/src/$1',
    '^@open-mercato/queue$': '<rootDir>/../../packages/queue/src/index.ts',
    '^@open-mercato/queue/(.*)$': '<rootDir>/../../packages/queue/src/$1',
    '^@open-mercato/search$': '<rootDir>/../../packages/search/src/index.ts',
    '^@open-mercato/search/(.*)$': '<rootDir>/../../packages/search/src/$1',
    '^@open-mercato/events/(.*)$': '<rootDir>/../../packages/events/src/$1',
    '^@open-mercato/cli/(.*)$': '<rootDir>/../../packages/cli/src/$1',
    '^@open-mercato/content/(.*)$': '<rootDir>/../../packages/content/src/$1',
  },
  transform: {
    '^.+\\.(t|j)sx?$': [
      '<rootDir>/../../scripts/jest-mikroorm-transformer.cjs',
      {
        tsconfig: {
          jsx: 'react-jsx',
          rootDir: '.',
          ignoreDeprecations: '6.0',
        },
      },
    ],
  },
  setupFiles: [
    '<rootDir>/../../jest.setup.ts',
    '<rootDir>/jest.modules.setup.ts',
  ],
  setupFilesAfterEnv: ['<rootDir>/../../jest.dom.setup.ts'],
  transformIgnorePatterns: [
    '/node_modules/(?!(sanitize-html|htmlparser2|domhandler|domutils|css-what|dom-serializer|domelementtype|entities|@mikro-orm|kysely|meilisearch|ai|@ai-sdk|ai-sdk-ollama|@workflow|@standard-schema|@tanstack/react-table|@tanstack/table-core|@tanstack/react-store|@tanstack/store)/)',
    '\\.pnp\\.[^\\/]+$',
  ],
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.(ts|tsx)'],
  passWithNoTests: true,
}
