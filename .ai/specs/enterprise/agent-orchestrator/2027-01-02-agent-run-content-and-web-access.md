# Agent run content and web access

**Status**: Implementation under review

**Date**: 2027-01-02

## TLDR

One rule decides who reads the content of an agent run, and one rule decides what a run may do on the web after it read workspace data. Agent tokens work only while the agent and its user are active. This is the Enterprise part of [Record access and authority boundaries](../../2027-01-02-record-access-and-authority-boundaries.md).

## Overview and problem

An agent works with the rights of the caller who started it, so its input, output and tool data can hold records that the reader of a run may not open. The same data can reach the web through a search query. Both decisions were made per route and per tool, and not all of them asked the same question.

## Proposed solution

| Area | Server rule |
| --- | --- |
| Run content | The input, output, tool payloads, errors and files of a run are shown to the caller who started it and to holders of `agent_orchestrator.trace.view_content`. Others see metadata. |
| Proposals | Holders of `agent_orchestrator.proposals.dispose` also see the proposal they decide on and the short case reference of its run. |
| Web access of a run | After a run read workspace data, it can no longer search the web, and it can fetch only links from its earlier searches or hosts on the allowed domains list. A run whose input was not posted by a signed-in person starts with that fetch limit. |
| Web tools outside a run | `web_search` is refused. `web_fetch` reaches hosts on the allowed domains list. |
| Agent tokens | They work only while the agent is enabled and not deleted, and while its user exists, is not deleted and is of kind `agent`. |
| Browser events | Every event of the module that reaches the browser names its fields in `clientPayloadFields`: identifiers and metadata, no run content. |

`searchAfterPrivateData` in the guardrails of a tenant, or `OM_WEB_SEARCH_AFTER_PRIVATE_DATA=true`, allows searches after workspace data was read. It does not change the fetch limit.

## Architecture and data models

- `lib/access/runContentAccess.ts` decides, and `lib/access/runContentRedaction.ts` blanks the fields. The columns come from the encryption map, so a newly encrypted column is hidden as well. The titles and facets that name a case in execution lists stay visible.
- `lib/runtime/runWebAccess.ts` holds one state for the whole run tree, including parallel calls and sub-agents. `lib/runtime/toolDataFlow.ts` treats every tool as reading workspace data unless it is listed.
- `hasLiveAgentUser` is checked when a token is minted, when it is verified and when a signed assertion is accepted.
- `buildEvalReport` requires a `viewer`. Only the command line passes `'operator'`, which reads everything.
- No table or column changes.

## API contracts

| Route | Change |
| --- | --- |
| Agent run, proposal, evaluation, context bundle, guardrail check and execution routes | Content fields can be `null` with `contentRedacted: true`. Downloads, re-runs, evaluation cases drafted from a run and exports return `403` with `run_content_forbidden`. |
| `GET /api/agent_orchestrator/proposals` | Rows carry `subjectRef`, the short case reference, or `null` when the content is hidden or the input names none. |
| Token, signed assertion and MCP requests of an agent | Refused when the agent or its user is not active. |

## Migration & Backward Compatibility

The module is Pre-GA. The [upgrade note](../../../../upgrade-notes/unreleased/2027-01-02-record-access-and-authority-boundaries.md) lists what operators and agent authors have to change. `mintAgentTokenForGrant` is asynchronous and takes the entity manager first.

## Risks & Impact Review

| Risk | Severity | Affected area | Mitigation | Residual risk |
| --- | --- | --- | --- | --- |
| A caseload operator without `trace.view_content` cannot see the facts of a case | Medium | Caseload | The pages show a notice, and the operator still sees the proposal to decide on | Administrators have to grant the permission |
| An agent that reads records first can no longer search | Medium | Agents with web tools | The refusal code `private_data_web_access`, authoring guidance and the opt-in | Agents written the other way round need a change |
| The input of a run appears in a search query | Medium | Web search | The documentation asks authors to put only shareable data into the input, and the company research example follows it | The author of a workflow or page decides what it passes |
| A result returned to a workflow becomes data of that run | Low | Workflow runs | Documented: it follows `workflows.instances.view` | Workflow viewers can read that result |

Integration coverage: `TC-AGENT-TRACE-012` (content of a run and its file list, by viewer) and the identity specs that mint tokens through `agentIdentityFixtures`.

## Final Compliance Report

Every query is scoped by tenant and organization. No ACL feature, event ID, table or column is added. User-facing texts exist in all five locales. Guard tests enumerate the agent run routes, the content columns of every record kind and the browser fields of every broadcast event.

## Changelog

- 2027-01-02: Initial implementation.
