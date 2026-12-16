import { defineProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { registerBaseCurrencyChangeGuard } from '@open-mercato/core/modules/currencies/lib/baseCurrencyFence'
import { ledgerPostingsBaseCurrencyGuard } from './lib/baseCurrencyFence'

// The ledger depends on currencies (not the other way round): it plugs its
// "postings exist" check into the currencies module's base-currency fence.
// Registration is idempotent (keyed by guard id), so running it on every
// container build is harmless.
export function register(_container: AppContainer) {
  registerBaseCurrencyChangeGuard(ledgerPostingsBaseCurrencyGuard)
}

defineProcessDiRegistrar(register)
