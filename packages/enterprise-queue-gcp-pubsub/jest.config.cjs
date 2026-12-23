const base = require('../../jest.config.base.cjs')

module.exports = {
  ...base,
  testEnvironment: 'node',
  rootDir: '.',
  watchman: false,
  transform: {
    '^.+\\.tsx?$': ['<rootDir>/../../scripts/jest-mikroorm-transformer.cjs', {
      tsconfig: { rootDir: '.', ignoreDeprecations: '6.0' },
    }],
  },
  moduleNameMapper: {
    '^@open-mercato/queue/(.*)$': '<rootDir>/../queue/src/$1',
    '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
  },
}
