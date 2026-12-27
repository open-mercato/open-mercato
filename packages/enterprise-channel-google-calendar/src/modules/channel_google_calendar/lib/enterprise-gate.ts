export function isEnterpriseModulesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.OM_ENABLE_ENTERPRISE_MODULES ?? '').trim().toLowerCase() === 'true'
}

export function assertEnterpriseModulesEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isEnterpriseModulesEnabled(env)) {
    throw new Error(
      '[enterprise] @open-mercato/enterprise-channel-google-calendar requires OM_ENABLE_ENTERPRISE_MODULES=true in a licensed Enterprise deployment.',
    )
  }
}
