---
pr: 12405
---

## Customer task widget values in command interceptors

When a TaskForm field widget submits values, the customer task and interaction
routes pass them to `customers.interactions.create` or
`customers.interactions.update` under the optional `input.injectedFields` record.
Read that record in `beforeExecute`. Its values are user input and extensions
are responsible for validating and persisting their own fields. Custom fields
continue to use the existing custom-field payload.

TaskForm opts into `CrudForm`'s `includeInjectedFieldsInSubmitContext` option.
For ordinary forms this exposes visible widget-only field IDs and their values
as `context.injectedFields` in `onSubmit`. Native values and schema validation
stay separate. Other forms keep their existing behavior by default.
