const base = require('../queue/jest.config.cjs')

module.exports = {
  ...base,
  moduleNameMapper: {
    ...base.moduleNameMapper,
    '^@open-mercato/queue/(.*)$': '<rootDir>/../queue/src/$1',
    '^@open-mercato/enterprise-queue-encryption$': '<rootDir>/src/index.ts',
  },
}
