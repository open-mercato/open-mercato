import { DEV_SERVER_CHILD_ENV } from '@open-mercato/shared/lib/encryption/keyRequirement'

export function buildServerProcessEnvironment(
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const runtimeEnv = { ...environment }
  runtimeEnv.NODE_ENV = 'production'
  runtimeEnv.OM_ALLOW_PUBLISHED_DEV_KEY = '0'
  delete runtimeEnv[DEV_SERVER_CHILD_ENV]
  return runtimeEnv
}
