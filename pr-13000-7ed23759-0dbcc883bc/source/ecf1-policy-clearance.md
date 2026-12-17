# Source policy clearance at ecf1

The three substantive whole-basket source reviews at25bb apply to ecf1b6f0b6710231b8533873aebe10939c5bf8d2 with one reviewed policy correction: remove only the inherited proposal test.slow() line. The entire tree otherwise matches25bb. Root independently verified that exact one-line diff and cleared Medium finding M3.

Three fresh actual managed native proposal executions each passed with timeout20000ms, one attempt,0skipped/flaky. Their raw reports accompany each QA round. The older25bb proposal60s results remain historical only. Root explicitly authorized carrying the other six unchanged native cases and21/23 real-PG tests per round from25bb; their source/build heads remain25bb. This is not a new-head execution claim for those cases.

The WMS UI case uses an unchanged main-baseline spec with its existing60s budget; this basket does not modify that spec. Other five carried native cases use20s. Production, other native cases, helper, lock and config blobs are unchanged.

No GitHub approving review, human QA sign-off, full-CI success or merge authorization is supplied by these source reports.
