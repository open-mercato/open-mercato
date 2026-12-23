const base = require('../../jest.config.base.cjs')

module.exports = {
  ...base,
  testEnvironment: 'jsdom',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts', '**/__tests__/**/*.test.tsx'],
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^@open-mercato/storefront-ui$': '<rootDir>/../../packages/storefront-ui/src/index.ts',
    '^@open-mercato/storefront-ui/primitives/(.*)$': '<rootDir>/../../packages/storefront-ui/src/primitives/$1',
    '^.+\\.css$': '<rootDir>/../../packages/storefront-ui/jest.css-mock.cjs',
  },
  transform: {
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: { jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', esModuleInterop: true, isolatedModules: true, types: ['jest', 'node'] }, diagnostics: false }],
  },
}
