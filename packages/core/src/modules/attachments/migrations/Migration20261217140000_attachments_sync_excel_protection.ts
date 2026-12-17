import { Migration } from '@mikro-orm/migrations'

export class Migration20261217140000_attachments_sync_excel_protection extends Migration {
  override up(): void {
    this.addSql(`
      update attachment_partitions as partition
      set access_resolver_requirements = coalesce(partition.access_resolver_requirements, '[]'::jsonb)
        || '[{"resolverId":"sync_excel.upload-attachments","targetEntity":"sync_excel:upload"}]'::jsonb,
        updated_at = now()
      where (partition.access_resolver_requirements is null or jsonb_typeof(partition.access_resolver_requirements) = 'array')
        and not coalesce(partition.access_resolver_requirements, '[]'::jsonb)
          @> '[{"resolverId":"sync_excel.upload-attachments","targetEntity":"sync_excel:upload"}]'::jsonb
        and exists (
          select 1 from attachments as attachment
          where attachment.partition_code = partition.code
            and (
              (partition.tenant_id is null and partition.organization_id is null)
              or (partition.tenant_id = attachment.tenant_id
                and (partition.organization_id is null or partition.organization_id = attachment.organization_id))
            )
            and (
              btrim(attachment.entity_id) = 'sync_excel:upload'
              or exists (
                select 1
                from jsonb_array_elements(
                  case jsonb_typeof(attachment.storage_metadata->'assignments')
                    when 'array' then attachment.storage_metadata->'assignments'
                    when 'object' then jsonb_build_array(attachment.storage_metadata->'assignments')
                    else '[]'::jsonb
                  end
                ) as assignment
                where jsonb_typeof(assignment) = 'object'
                  and btrim(assignment->>'type') = 'sync_excel:upload'
              )
            )
        );
    `)
  }
}
