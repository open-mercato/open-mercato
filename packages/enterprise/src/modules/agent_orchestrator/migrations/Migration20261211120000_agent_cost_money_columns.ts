import { Migration } from '@mikro-orm/migrations';

export class Migration20261211120000_agent_cost_money_columns extends Migration {

  override name = 'Migration20261211120000';

  override up(): void | Promise<void> {
    for (const table of ['agent_runs', 'process_instances']) {
      this.addSql(`alter table "${table}" add column if not exists "cost_amount" numeric null, add column if not exists "cost_currency_code" text null, add column if not exists "cost_currency_decimal_places" int null;`);
      this.addSql(`do $migration$ begin if exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = '${table}' and column_name = 'cost_micros') then update "${table}" set "cost_amount" = "cost_micros"::numeric / 1000000, "cost_currency_code" = 'USD', "cost_currency_decimal_places" = 2 where "cost_micros" is not null and "cost_amount" is null; end if; end $migration$;`);
      this.addSql(`alter table "${table}" drop column if exists "cost_micros";`);
    }
  }

  override down(): void | Promise<void> {
    for (const table of ['agent_runs', 'process_instances']) {
      this.addSql(`alter table "${table}" add column if not exists "cost_micros" bigint null;`);
      this.addSql(`update "${table}" set "cost_micros" = round("cost_amount" * 1000000)::bigint where "cost_amount" is not null;`);
      this.addSql(`alter table "${table}" drop column if exists "cost_amount", drop column if exists "cost_currency_code", drop column if exists "cost_currency_decimal_places";`);
    }
  }

}
