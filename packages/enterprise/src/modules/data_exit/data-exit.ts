import type { DataExitModuleDeclaration } from '@open-mercato/shared/modules/data-exit'

export const dataExit: DataExitModuleDeclaration = {
  exclude: {
    'data_exit:data_exit_run': { reason: 'Internal request and execution ledger. Subject evidence is returned by the privacy handler.' },
    'data_exit:data_exit_run_item': { reason: 'Internal per-handler execution checkpoints.' },
    'data_exit:data_exit_part': { reason: 'Private archive storage locations and transfer metadata.' },
    'data_exit:data_exit_part_file': { reason: 'Internal attachment deduplication index.' },
  },
}

export default dataExit
