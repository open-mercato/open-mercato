export const features = [
  { id: 'branding_profiles.view', title: 'View tenant branding settings', module: 'branding_profiles' },
  {
    id: 'branding_profiles.manage',
    title: 'Manage tenant branding settings',
    module: 'branding_profiles',
    dependsOn: ['branding_profiles.view'],
  },
]

export default features
