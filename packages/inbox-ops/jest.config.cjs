/** @type {import('jest').Config} */
const base = require('../../jest.config.base.cjs')

module.exports = {
  ...base,
  testEnvironment: 'node',
  testTimeout: 30000,
  watchman: false,
  rootDir: '.',
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
  moduleNameMapper: {
    '\\.(png|svg)$': '<rootDir>/../core/jest.mocks/image.js',
    '^#generated/entities\\.ids\\.generated$': '<rootDir>/../core/jest.mocks/entities.ids.generated.js',
    '^#generated/(.*)$': [
      '<rootDir>/generated/$1',
      '<rootDir>/../core/generated/$1',
    ],
    '^@open-mercato/core/generated/entities\\.ids\\.generated$': '<rootDir>/../core/jest.mocks/entities.ids.generated.js',
    '^@open-mercato/core/generated/(.*)$': '<rootDir>/../core/generated/$1',
    '^@open-mercato/inbox-ops/(.*)$': '<rootDir>/src/$1',
    '^@open-mercato/availability/(.*)$': '<rootDir>/../availability/src/$1',
    '^@open-mercato/ecommerce/(.*)$': '<rootDir>/../ecommerce/src/$1',
    '^@open-mercato/promotions/(.*)$': '<rootDir>/../promotions/src/$1',
    '^@open-mercato/customer-groups/(.*)$': '<rootDir>/../customer-groups/src/$1',
    '^@open-mercato/core/(.*)$': '<rootDir>/../core/src/$1',
    '^@open-mercato/cache$': '<rootDir>/../cache/src/index.ts',
    '^@open-mercato/cache/(.*)$': '<rootDir>/../cache/src/$1',
    '^@open-mercato/queue/worker$': '<rootDir>/../queue/src/worker/runner.ts',
    '^@open-mercato/queue/(.*)$': '<rootDir>/../queue/src/$1',
    '^@open-mercato/queue$': '<rootDir>/../queue/src/index.ts',
    '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^@open-mercato/ui/(.*)$': '<rootDir>/../ui/src/$1',
    '^@open-mercato/ai-assistant/(.*)$': '<rootDir>/../ai-assistant/src/$1',
    '^@/\\.mercato/generated/inbox-actions\\.generated$': '<rootDir>/../core/jest.mocks/inbox-actions.generated.js',
    '^react-markdown$': '<rootDir>/../core/jest.mocks/react-markdown.js',
    '^remark-gfm$': '<rootDir>/../core/jest.mocks/remark-gfm.js',
  },
  transform: {
    '^.+\\.(t|j)sx?$|^.+\\.mjs$': [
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
  setupFilesAfterEnv: ['<rootDir>/../core/jest.setup.ts'],
  transformIgnorePatterns: [
    'node_modules/(?!(sanitize-html|htmlparser2|domhandler|domutils|css-what|dom-serializer|domelementtype|entities|@mikro-orm|kysely|ai|@ai-sdk|ai-sdk-ollama|@workflow|@standard-schema|@tanstack/react-table|@tanstack/table-core|@tanstack/react-store|@tanstack/store|hucre)/)',
  ],
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.(ts|tsx)'],
  passWithNoTests: true,
}
