export const features = [
    { id: 'directory.tenants.view', title: 'View tenants', module: 'directory' },
    {
        id: 'directory.tenants.manage',
        title: 'Manage tenants',
        module: 'directory',
        dependsOn: ['directory.tenants.view'],
    },
    {
        id: 'directory.tenants.purge',
        title: 'Permanently purge tenants',
        module: 'directory',
        dependsOn: ['directory.tenants.manage'],
    },
    { id: 'directory.organizations.view', title: 'View organizations', module: 'directory' },
    {
        id: 'directory.organizations.manage',
        title: 'Manage organizations',
        module: 'directory',
        dependsOn: ['directory.organizations.view'],
    },
    {
        id: 'directory.legal_entity.manage',
        title: 'Manage legal entity identity',
        module: 'directory',
    },
]

export default features
