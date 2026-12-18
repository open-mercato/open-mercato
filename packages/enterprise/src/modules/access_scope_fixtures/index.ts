import type { ModuleInfo } from '@open-mercato/shared/modules/registry'

export const ACCESS_SCOPE_FIXTURES_ENV = 'OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE'

export const metadata: ModuleInfo = {
  name: 'access_scope_fixtures',
  title: 'Access Scope Fixtures',
  version: '0.1.0',
  description: 'Test-only extension module for the access scopes integration suite: binds catalog products to a supplier dimension. Enabled only when OM_ENABLE_TEST_ACCESS_SCOPES_FIXTURE is set.',
  author: 'Open Mercato Team',
  license: 'Proprietary',
  requires: ['access_scopes', 'catalog'],
}
