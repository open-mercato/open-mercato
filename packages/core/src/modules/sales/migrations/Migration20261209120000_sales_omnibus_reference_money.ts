import { Migration } from '@mikro-orm/migrations'
import { declareQueryIndexReindex } from '@open-mercato/shared/lib/query/migration-reindex'

export const queryIndexReindexEntityTypes = declareQueryIndexReindex(['sales:sales_order_line', 'sales:sales_quote_line'])

const lineTables = ['sales_order_lines', 'sales_quote_lines']

export class Migration20261209120000_sales_omnibus_reference_money extends Migration {
  override up(): void {
    for (const table of lineTables) {
      for (const side of ['net', 'gross']) {
        const prefix = `omnibus_reference_${side}`
        this.addSql(`alter table "${table}" rename column "${prefix}" to "${prefix}_amount";`)
        this.addSql(`alter table "${table}" add column "${prefix}_currency_code" text, add column "${prefix}_currency_decimal_places" integer;`)
      }

      this.addSql(`
        do $$ begin
          if exists (select 1 from "${table}" where omnibus_reference_net_amount is not null or omnibus_reference_gross_amount is not null) then
            update "${table}" as line set
              omnibus_reference_net_currency_code = case when omnibus_reference_net_amount is not null then currency.code end,
              omnibus_reference_net_currency_decimal_places = case when omnibus_reference_net_amount is not null then currency.decimal_places end,
              omnibus_reference_gross_currency_code = case when omnibus_reference_gross_amount is not null then currency.code end,
              omnibus_reference_gross_currency_decimal_places = case when omnibus_reference_gross_amount is not null then currency.decimal_places end
            from currencies as currency
            where currency.tenant_id = line.tenant_id
              and currency.organization_id = line.organization_id
              and currency.code = upper(trim(line.currency_code))
              and (omnibus_reference_net_amount is not null or omnibus_reference_gross_amount is not null);
            if exists (select 1 from "${table}" where
              (omnibus_reference_net_amount is not null and omnibus_reference_net_currency_decimal_places is null) or
              (omnibus_reference_gross_amount is not null and omnibus_reference_gross_currency_decimal_places is null)
            ) then
              raise exception 'Missing scoped currency for an Omnibus reference in ${table}';
            end if;
          end if;
        end $$;
      `)
    }
  }

  override down(): void {
    for (const table of lineTables) {
      for (const side of ['net', 'gross']) {
        const prefix = `omnibus_reference_${side}`
        this.addSql(`alter table "${table}" rename column "${prefix}_amount" to "${prefix}";`)
        this.addSql(`alter table "${table}" drop column "${prefix}_currency_code", drop column "${prefix}_currency_decimal_places";`)
      }
    }
  }
}
