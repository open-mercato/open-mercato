import path from 'node:path'
import { defineCommercialPackagingSuite } from '@open-mercato/enterprise-cache-provider-managed-kit/testing/packaging'

defineCommercialPackagingSuite({
  packageDir: path.resolve(__dirname, '../..'),
  allowedRuntimeDependencies: ['@open-mercato/enterprise-cache-provider-managed-kit', '@open-mercato/cache-redis-protocol', 'zod', 'google-auth-library'],
  requiredFiles: ['RUNBOOK.md'],
})
