import { Migration } from '@mikro-orm/migrations'
import { stripCredentialHistory } from '../lib/credentialHistoryCleanup'

export class Migration20261217120000_audit_logs_credential_cleanup extends Migration {
  override name = 'Migration20261217120000'

  override isTransactional(): boolean {
    return false
  }

  override async up(): Promise<void> {
    await stripCredentialHistory((sql, params = []) => this.execute(sql, [...params]))
  }

  override down(): void {
    // Removed credential history cannot be restored.
  }
}
