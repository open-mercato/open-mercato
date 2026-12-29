// Flat ESLint config for a standalone Open Mercato app.
// `next lint` was removed in Next 16, so `yarn lint` runs the ESLint CLI
// against this config instead.
import nextCoreWebVitals from 'eslint-config-next/core-web-vitals'

const ignores = [
  'node_modules/**',
  '.next/**',
  '.mercato/**',
  '.ai/framework-context/**',
  // Playwright HTML report and artifacts (see .ai/qa/tests/playwright.config.ts).
  // Flat config does not read .gitignore, so generated trace bundles must be listed here.
  '.ai/qa/test-results/**',
  'dist/**',
  'out/**',
  'build/**',
  'next-env.d.ts',
]

const ruleOverrides = {
  'react/display-name': 'off',
  'react-hooks/immutability': 'off',
  'react-hooks/preserve-manual-memoization': 'off',
  'react-hooks/purity': 'off',
  'react-hooks/refs': 'off',
  'react-hooks/set-state-in-effect': 'off',
  'react-hooks/static-components': 'off',
}

// `core-web-vitals` does not include `eslint:recommended`, so ESLint's core
// correctness rules are off by default. These catch real logic slips that
// TypeScript does not report, without clashing with it (unlike `no-undef`).
const correctnessRules = {
  'no-duplicate-case': 'error',
  'no-dupe-else-if': 'error',
  'no-self-assign': 'error',
  'no-self-compare': 'error',
  'no-unsafe-finally': 'error',
}

export default [
  ...nextCoreWebVitals,
  { ignores },
  { name: 'app/correctness-rules', rules: correctnessRules },
  { name: 'app/rule-overrides', rules: ruleOverrides },
]
