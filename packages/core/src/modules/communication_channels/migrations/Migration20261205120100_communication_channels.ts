import { Migration } from '@mikro-orm/migrations';

export class Migration20261205120100_communication_channels extends Migration {

  override up(): void | Promise<void> {
    this.addSql(`
      update "communication_channels" as "channel"
      set "status" = 'requires_reauth',
          "is_active" = false,
          "credentials_ref" = null,
          "last_error" = 'credentials_shared_reconnect_required',
          "updated_at" = now()
      where "channel"."user_id" is not null
        and "channel"."credentials_ref" is not null
        and coalesce("channel"."last_error", '') <> 'superseded_by_reconnect'
        and exists (
          select 1
          from "communication_channels" as "other"
          where "other"."tenant_id" = "channel"."tenant_id"
            and "other"."user_id" = "channel"."user_id"
            and "other"."provider_key" = "channel"."provider_key"
            and coalesce("other"."last_error", '') <> 'superseded_by_reconnect'
            and coalesce(lower("other"."external_identifier"), "other"."id"::text)
              <> coalesce(lower("channel"."external_identifier"), "channel"."id"::text)
        );
    `);
  }

  override down(): void | Promise<void> {}

}
