import { Migration } from '@mikro-orm/migrations';

export class Migration20261205120100_communication_channels extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`
      update "communication_channels"
      set "status" = 'requires_reauth',
          "is_active" = false,
          "credentials_ref" = null,
          "last_error" = 'credentials_shared_reconnect_required',
          "updated_at" = now()
      where "user_id" is not null
        and coalesce("last_error", '') <> 'superseded_by_reconnect'
        and "credentials_ref" in (
          select "credentials_ref"
          from "communication_channels"
          where "user_id" is not null
            and "credentials_ref" is not null
            and coalesce("last_error", '') <> 'superseded_by_reconnect'
          group by "credentials_ref"
          having count(distinct coalesce(lower("external_identifier"), "id"::text)) > 1
        );
    `);
  }

  override down(): void | Promise<void> {}

}
