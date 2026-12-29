import { Migration } from '@mikro-orm/migrations'
import { stripSalesProviderSecrets } from '../lib/providers/secretCleanup'

/**
 * Strips stored payment and shipping provider secret settings from existing
 * sales payment/shipping methods, order/quote method snapshots, provider
 * adjustment metadata, and audit logs (#13924).
 *
 * Forward-only and idempotent: removed secrets cannot and must not be restored.
 */
export class Migration20261224120000_sales_strip_provider_secrets extends Migration {
  override isTransactional(): boolean {
    return false
  }

  override async up(): Promise<void> {
    await stripSalesProviderSecrets((sql, params = []) => this.execute(sql, [...params]))
  }

  override down(): void {
    // Forward-only security cleanup: stripped provider secrets cannot be restored.
  }
}
