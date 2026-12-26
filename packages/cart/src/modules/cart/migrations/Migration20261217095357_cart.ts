import { Migration } from '@mikro-orm/migrations';

export class Migration20261217095357_cart extends Migration {

  override name = 'Migration20261217095357';

  override up(): void | Promise<void> {
    this.addSql(`alter table "carts" add "checkout_attempt" int null, add "converted_checkout_attempt" int null, add "converted_document_id" uuid null, add "converted_document_kind" text null;`);
    this.addSql(`alter table "carts" add constraint "carts_converted_document_check" check (("converted_document_id" is null and "converted_document_kind" is null) or ("converted_document_id" is not null and "converted_document_kind" is not null and "converted_document_kind" in ('order', 'quote')));`);
  }

  override down(): void | Promise<void> {
    this.addSql(`alter table "carts" drop constraint if exists "carts_converted_document_check";`);
    this.addSql(`alter table "carts" drop column "checkout_attempt", drop column "converted_checkout_attempt", drop column "converted_document_id", drop column "converted_document_kind";`);
  }

}
