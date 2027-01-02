---
pr: 12557
---

## The API dispatcher answers command interceptor rejections with their own status (#12557)

No database migration, no configuration change.

A command interceptor that blocks a command with an explicit status (`{ ok: false, status: 422, ... }`) surfaces as a `CommandInterceptorError`. Routes that call `commandBus.execute` outside any `catch` let that error escape the handler, and the API dispatcher (`@open-mercato/core/api/dispatcher`) answered it with a generic 500. The dispatcher now answers it with the rejection's status and body, the same way it already answers an escaped `CrudHttpError`. A rejection without a status, or with a status outside 400–599, is rethrown unchanged and still ends as a 500.

**Standalone apps** whose `src/app/api/[...slug]/route.ts` binds the packaged dispatcher (`createApiDispatcher`) get this with the `@open-mercato/core` upgrade. Apps that still own a full copy of the dispatcher keep the old behavior until they adopt the packaged one, or add the same branch next to the existing `isCrudHttpError` branch in the `catch` of their copy, using `getCommandInterceptorHttpRejection` from `@open-mercato/shared/lib/commands/errors`. Custom routes that already map the rejection in their own `catch` are unaffected.
