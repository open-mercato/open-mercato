const base = require('../../jest.config.base.cjs')

module.exports = {
  ...base,
  rootDir: '.',
  watchman: false,
  setupFilesAfterEnv: ['@testing-library/jest-dom'],
  transform: {
    '^.+\\.(t|j)sx?$': [
      '<rootDir>/../../scripts/jest-mikroorm-transformer.cjs',
      { tsconfig: { jsx: 'react-jsx', rootDir: '.', ignoreDeprecations: '6.0' } },
    ],
  },
  moduleNameMapper: {
    '^@open-mercato/core/(.*)$': '<rootDir>/../core/src/$1',
    '^@open-mercato/shared/(.*)$': '<rootDir>/../shared/src/$1',
    '^@open-mercato/ui/(.*)$': '<rootDir>/../ui/src/$1',
  },
}
