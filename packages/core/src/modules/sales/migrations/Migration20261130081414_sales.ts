import { Migration } from '@mikro-orm/migrations'

export class Migration20261130081414_sales extends Migration {
  override name = 'Migration20261130081414'

  override up(): void | Promise<void> {
    this.addSql(`alter table "sales_document_sequences" add "uses_counter" boolean not null default false;`)
  }

  override down(): void | Promise<void> {
    this.addSql(`
      lock table "sales_document_sequences" in access exclusive mode;
      do $$
      declare
        registry record;
        sequence_name text;
      begin
        for registry in select id, current_value from sales_document_sequences where uses_counter loop
          sequence_name := 'sales_docseq_' || replace(registry.id::text, '-', '');
          execute format('create sequence %I as bigint minvalue 1 start with 1 no cycle', sequence_name);
          if registry.current_value >= 1 then
            perform setval(sequence_name::regclass, registry.current_value);
          end if;
        end loop;
      end $$;
    `)
    this.addSql(`alter table "sales_document_sequences" drop column "uses_counter";`)
  }
}
