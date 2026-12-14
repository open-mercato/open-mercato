import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { runUpgradeActionsCli, UPGRADE_ACTIONS_CLI_HELP } from './lib/upgrade-actions-cli'

function isQuietCliOutput(): boolean {
  return process.env.OM_CLI_QUIET === '1' || process.env.MERCATO_QUIET === '1'
}

const upgradeActionsCommand: ModuleCli = {
  command: 'actions',
  help: UPGRADE_ACTIONS_CLI_HELP,
  handlesHelp: true,
  async run(rest) {
    const interactive = Boolean(process.stdout.isTTY) && !isQuietCliOutput()
    const exitCode = await runUpgradeActionsCli(rest, {
      io: {
        line: (text) => console.log(text),
        error: (text) => console.error(text),
        progress: interactive ? (text) => process.stdout.write(text) : null,
      },
      openScope: async () => {
        const container = await createRequestContainer()
        return {
          scope: { container, em: container.resolve('em') },
          close: () => container.dispose(),
        }
      },
    })
    if (exitCode !== 0) process.exitCode = exitCode
  },
}

export default [upgradeActionsCommand]
