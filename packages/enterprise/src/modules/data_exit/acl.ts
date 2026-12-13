export const features = [
  { id: 'data_exit.view', title: 'View data exit runs and estimates', module: 'data_exit' },
  {
    id: 'data_exit.export_organization',
    title: 'Export one organization',
    module: 'data_exit',
    dependsOn: ['data_exit.view'],
  },
  {
    id: 'data_exit.export_tenant',
    title: 'Export a whole tenant',
    module: 'data_exit',
    dependsOn: ['data_exit.view'],
  },
  {
    id: 'data_exit.export_plain',
    title: 'Export decrypted (plain) data',
    module: 'data_exit',
    dependsOn: ['data_exit.view'],
  },
  {
    id: 'data_exit.download',
    title: 'Download data exit archive parts',
    module: 'data_exit',
    dependsOn: ['data_exit.view'],
  },
  {
    id: 'data_exit.subject_export',
    title: 'Export the data of one data subject',
    module: 'data_exit',
    dependsOn: ['data_exit.view'],
  },
  {
    id: 'data_exit.subject_anonymize',
    title: 'Anonymize personal data of a data subject',
    module: 'data_exit',
    dependsOn: ['data_exit.view'],
  },
  {
    id: 'data_exit.subject_delete',
    title: 'Permanently hard-delete personal data of a data subject',
    module: 'data_exit',
    dependsOn: ['data_exit.view'],
  },
  {
    id: 'data_exit.subject_erasure_approve',
    title: 'Approve another administrator\'s GDPR subject erasure request',
    module: 'data_exit',
    dependsOn: ['data_exit.view'],
  },
]

export default features
