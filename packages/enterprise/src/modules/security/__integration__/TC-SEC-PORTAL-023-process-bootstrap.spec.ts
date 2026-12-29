import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { test } from '@playwright/test'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'

export const integrationMeta = { dependsOnModules: ['security'] }

const execFileAsync = promisify(execFile)

for (const withPortal of [false, true]) {
  test(`Security process bootstrap ${withPortal ? 'with' : 'without'} the portal modules`, async () => {
    await execFileAsync(process.execPath, ['--input-type=module', '--eval', `
      import assert from 'node:assert/strict'
      import { asValue, createContainer, InjectionMode } from 'awilix'
      import { createBootstrap, waitForAsyncRegistration } from '@open-mercato/shared/lib/bootstrap/factory'
      import { getProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
      import { metadata } from '@open-mercato/enterprise/modules/security'
      import { register } from '@open-mercato/enterprise/modules/security/di'
      import { CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'

      const modules = [{ id: 'security', info: metadata }]
      if (${withPortal}) modules.push({ id: 'portal' }, { id: 'customer_accounts' })
      createBootstrap({
        modules, diRegistrars: [register], entities: [], entityIds: {},
        dashboardWidgetEntries: [], injectionWidgetEntries: [], injectionTables: [], searchModuleConfigs: [],
      })()
      await waitForAsyncRegistration()

      const container = createContainer({ injectionMode: InjectionMode.CLASSIC })
      container.register({ em: asValue({}) })
      const processRegistrar = getProcessDiRegistrar(register)
      assert.ok(processRegistrar)
      processRegistrar(container)
      assert.ok(container.resolve('mfaService'))
      assert.equal(container.hasRegistration(CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY), ${withPortal})
    `], { cwd: resolveAppRoot(), timeout: 7_000 })
  })
}
