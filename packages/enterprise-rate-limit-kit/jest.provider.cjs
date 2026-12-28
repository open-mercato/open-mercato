/**
 * Shared Jest config for @open-mercato/enterprise-rate-limit-kit and all five
 * commercial Enterprise rate-limit provider packages.
 *
 * @param {string} packageDir absolute directory of the package under test
 * @returns {import('jest').Config}
 */
module.exports = function createEnterpriseRateLimitJestConfig(packageDir) {
  const base = require('../../jest.config.base.cjs')
  return {
    ...base,
    testEnvironment: 'node',
    watchman: false,
    rootDir: packageDir,
    moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json'],
    moduleNameMapper: {
      '^@open-mercato/enterprise-rate-limit-kit$': '<rootDir>/../enterprise-rate-limit-kit/src/index.ts',
      '^@open-mercato/enterprise-rate-limit-kit/resp$': '<rootDir>/../enterprise-rate-limit-kit/src/resp.ts',
      '^@open-mercato/cache/(.*)$': '<rootDir>/../cache/src/$1',
      '^@open-mercato/cache$': '<rootDir>/../cache/src/index.ts',
      '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
    },
    transform: {
      '^.+\\.(t|j)sx?$': [
        '<rootDir>/../../scripts/jest-mikroorm-transformer.cjs',
        {
          tsconfig: {
            rootDir: '.',
            ignoreDeprecations: '6.0',
          },
        },
      ],
    },
    testMatch: ['<rootDir>/src/**/__tests__/**/*.test.ts'],
    passWithNoTests: true,
  }
}
