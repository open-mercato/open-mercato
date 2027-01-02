export type AttachmentPartitionSeed = {
  code: string
  title: string
  description?: string | null
  isPublic?: boolean
}

export const DEFAULT_ATTACHMENT_PARTITIONS: AttachmentPartitionSeed[] = [
  {
    code: 'productsMedia',
    title: 'Products media',
    description: 'Public media uploaded for catalog products.',
    isPublic: true,
  },
  {
    code: 'privateAttachments',
    title: 'Private attachments',
    description: 'Internal attachments scoped to tenants and organizations.',
    isPublic: false,
  },
]
