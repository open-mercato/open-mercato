# `@open-mercato/enterprise-kms-driver-aws`

Enterprise AWS KMS envelope driver (`open-mercato/aws-kms`) for Open Mercato tenant data encryption.

## Requirements

- Open Mercato Enterprise enabled (`OM_ENABLE_ENTERPRISE_MODULES=true`) and `encryption_keys` schema migrated.
- Pre-provisioned symmetric customer-managed AWS KMS key referenced by canonical key ARN (`arn:aws:kms:<region>:<account>:key/<id>` — aliases are rejected).
- Workload identity via AWS SDK v3 default credential chain (EKS IRSA / EKS Pod Identity, ECS Task Role, EC2 IMDSv2) — no static credentials required.

## Registration (`src/providers/kms.ts`)

```ts
import awsKmsPackageMetadata from '@open-mercato/enterprise-kms-driver-aws/package.json'
import { defineKmsDriverRegistration } from '@open-mercato/shared/lib/encryption/kms-driver'

export const kmsDrivers = [
  defineKmsDriverRegistration({
    packageMetadata: awsKmsPackageMetadata,
    load: () => import('@open-mercato/enterprise-kms-driver-aws').then(({ kmsDriver }) => kmsDriver),
    settings: () => ({
      keyArn: process.env.OM_AWS_KMS_KEY_ARN,
      region: process.env.OM_AWS_KMS_REGION,
      deploymentNamespace: process.env.OM_KMS_DEPLOYMENT_NAMESPACE,
      profileId: process.env.OM_KMS_PROFILE_ID,
      allowedHistoricalKeyArns: process.env.OM_AWS_KMS_ALLOWED_HISTORICAL_ARNS?.split(',').filter(Boolean),
    }),
  }),
]
```

Run `yarn generate`, rebuild, and configure every serving and key-consuming process (web, workers, scheduler, CLI) with `OM_KMS_DRIVER=open-mercato/aws-kms`.

## Minimal IAM Policy

Runtime serving role (web, workers, scheduler):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["kms:Encrypt", "kms:Decrypt"],
      "Resource": "arn:aws:kms:eu-central-1:111122223333:key/xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
    }
  ]
}
```

Read-only recovery identity: grant `kms:Decrypt` only on the source key ARN(s). Enable KMS deletion protection / multi-day pending deletion windows and never grant `kms:ScheduleKeyDeletion` or `kms:DisableKey` to runtime roles.
