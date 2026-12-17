# v0.9 CrudForm guarded success redirects

`CrudForm` on v0.9 now supports the existing main submit-result redirect pattern. An `onSubmit` handler may return `{ resourceId }`, and `successRedirect` may be a function receiving the submitted values and that result. Existing string redirects and void handlers remain supported.

After an accepted success redirect, the form stays pending and ignores further submits until the route unmounts. Failed saves, redirects declined by injection widgets, and redirect functions returning no destination release the lock for retry. Existing optimistic request headers and save/navigation widget ordering are preserved.

This adapts the main behavior from #9922 for #10633 without importing authentication changes. Release compatibility acceptance and release browser QA remain required before merging the backport.
