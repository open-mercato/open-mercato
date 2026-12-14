const rootConfig = require('../../jest.config.cjs')

module.exports = {
  ...rootConfig,
  rootDir: '../..',
  roots: ['<rootDir>/packages/enterprise-search-azure-ai-search'],
  moduleNameMapper: {
    ...rootConfig.moduleNameMapper,
    '^@open-mercato/enterprise-search-kit$': '<rootDir>/packages/enterprise-search-kit/src/index.ts',
    '^@open-mercato/fulltext-meilisearch/package.json$': '<rootDir>/packages/fulltext-meilisearch/package.json',
  },
  transform: {
    '^.+\\.(t|j)sx?$': [
      '<rootDir>/scripts/jest-mikroorm-transformer.cjs',
      { tsconfig: { jsx: 'react-jsx', rootDir: '../..' } },
    ],
  },
}
