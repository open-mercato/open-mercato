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
    '^@open-mercato/(?:core|inbox-ops)/modules/inbox_ops/(.*)$': '<rootDir>/../inbox-ops/src/modules/inbox_ops/$1',
    '\\.(png|svg)$': '<rootDir>/jest.mocks/image.js',
    '^#generated/entities\\.ids\\.generated$': '<rootDir>/jest.mocks/entities.ids.generated.js',
    '^#generated/(.*)$': '<rootDir>/generated/$1',
    '^@open-mercato/core/generated/entities\\.ids\\.generated$': '<rootDir>/jest.mocks/entities.ids.generated.js',
    '^@open-mercato/core/generated/(.*)$': '<rootDir>/generated/$1',
    '^@open-mercato/core/modules/(cart|promotions|ecommerce|customer_groups|availability|assisted_selling|ledger|sales_invoices_gl_posting)/i18n/(.*\\.json)$': '<rootDir>/src/compat/locales/$1/$2',
    '^@open-mercato/core/modules/(cart|promotions|ecommerce|customer_groups|availability|assisted_selling|ledger|sales_invoices_gl_posting)/migrations/(.*\\.json)$': '<rootDir>/src/compat/migration-snapshots/$1/$2',
    '^@open-mercato/core/modules/(cart|promotions|ecommerce|customer_groups|availability|assisted_selling|ledger|sales_invoices_gl_posting)(/.*)?$': '<rootDir>/src/compat/modules/$1$2',
    '^@open-mercato/core/(.*)$': '<rootDir>/src/$1',
    '^@open-mercato/(cart|promotions|ecommerce|customer-groups|availability|assisted-selling|ledger)/(.*)$': '<rootDir>/../$1/src/$2',
    '^@open-mercato/cache$': '<rootDir>/../cache/src/index.ts',
    '^@open-mercato/cache/(.*)$': '<rootDir>/../cache/src/$1',
    '^@open-mercato/queue/worker$': '<rootDir>/../queue/src/worker/runner.ts',
    '^@open-mercato/queue/(.*)$': '<rootDir>/../queue/src/$1',
    '^@open-mercato/queue$': '<rootDir>/../queue/src/index.ts',
    '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^@open-mercato/ui/(.*)$': '<rootDir>/../ui/src/$1',
    '^@open-mercato/ai-assistant/(.*)$': '<rootDir>/../ai-assistant/src/$1',
    '^@open-mercato/webhooks/modules/webhooks/migrations/(.*)$': '<rootDir>/../webhooks/src/modules/webhooks/migrations/$1',
    '^@/\\.mercato/generated/inbox-actions\\.generated$': '<rootDir>/jest.mocks/inbox-actions.generated.js',
    '^@/\\.mercato/generated/reports-datasets\\.generated$': '<rootDir>/jest.mocks/reports-datasets.generated.js',
    '^@/\\.mercato/generated/reports-embed-hosts\\.generated$': '<rootDir>/jest.mocks/reports-embed-hosts.generated.js',
    '^react-markdown$': '<rootDir>/jest.mocks/react-markdown.js',
    '^remark-gfm$': '<rootDir>/jest.mocks/remark-gfm.js',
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
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  transformIgnorePatterns: [
    'node_modules/(?!(sanitize-html|htmlparser2|domhandler|domutils|css-what|dom-serializer|domelementtype|entities|@mikro-orm|kysely|ai|@ai-sdk|ai-sdk-ollama|@workflow|@standard-schema|@tanstack/react-table|@tanstack/table-core|@tanstack/react-store|@tanstack/store|hucre)/)',
  ],
  testMatch: ['<rootDir>/src/**/__tests__/**/*.test.(ts|tsx)'],
  passWithNoTests: true,
}
