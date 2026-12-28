const { resolve } = require('node:path')
const root = require('../../jest.config.cjs')

module.exports = {
  ...root,
  rootDir: '../..',
  testMatch: ['<rootDir>/packages/enterprise-search-gcp-vertex-ai-search/src/__tests__/*.test.ts'],
  moduleNameMapper: {
    ...root.moduleNameMapper,
    '^@open-mercato/enterprise-search-kit$': '<rootDir>/packages/enterprise-search-kit/src/index.ts',
  },
  transform: {
    '^.+\\.(t|j)sx?$': [
      '<rootDir>/scripts/jest-mikroorm-transformer.cjs',
      { tsconfig: { rootDir: resolve(__dirname, '../..') } },
    ],
  },
  setupFiles: [],
  setupFilesAfterEnv: [],
}
