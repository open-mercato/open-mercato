# Raport z researchu: Opcjonalny moduł Enterprise APM w Open Mercato

**Data:** 2026-12-08 *(Rewizja v2: 2026-12-10 — włączono zweryfikowane poprawki z zewnętrznego Architecture Review `R-01`–`R-16` oraz pogłębiony audyt kodu; Rewizja v3: 2026-12-10 — zsynchronizowano z `origin/main` `d4dbfe88f6` po zmergowaniu 10 przygotowawczych PR-ów `#12104`–`#12123` dla `#12089`–`#12098` oraz podlinkowano 4 otwarte issues `#12099`–`#12102`)*  
**Zakres:** Audyt kodu i PR-ów `open-mercato` (`f0bc7d59e7` → `67ebabbc` → `origin/main` `d4dbfe88f6`), audyt `open-mercato/performance-testing@perf` (`7e5456a5`), analiza standardów APM i strategii baseline'u, model **Application & Tenant Performance Monitoring**, projekt Monitorowania Kluczowych Kwerend oraz Publicznego Developer API, architektura wymiennych sterowników magazynu poza główną bazą aplikacji, niezależny przegląd **Challenger Gate (Red-Team)**, weryfikacja zewnętrznego **Architecture Review (`R-01`–`R-16`)** oraz plan wdrożenia **Krok 0 (PoC) → MVP v1.0 → MVP v1.1 → Faza 2**.  
**Status repozytorium:** Read-only research (dokument analityczny przed `om-spec-writing`).

> **Konwencja epistemologiczna:** W całym raporcie wyraźnie rozdzielono **Zweryfikowane fakty** (poparte bezpośrednim odczytem plików, numerami linii, symbolami, SHA commitów oraz numerami PR/Issue z GitHuba), **Hipotezy / założenia** (w tym niezweryfikowane jeszcze szacunki wydajnościowe i parametry statystyczne do potwierdzenia w PoC/backtestingu) oraz **Rekomendacje** (po niezależnym Challenger Gate i zewnętrznym Architecture Review).

---

## 1. Executive Summary (TL;DR — odpowiedzi na 7 celów researchu)

1. **Czy moduł APM już istnieje i jakie mechanizmy mamy dzisiaj?**
   - **Zweryfikowany fakt:** W repozytorium `open-mercato` (`packages/enterprise/src/modules/`, `packages/core/src/modules/`, `packages/telemetry/`) oraz w otwartych PR-ach **nie istnieje żaden wbudowany moduł APM**.
   - Istnieją natomiast 4 powiązane tory + 1 draft specyfikacji: (1) serwerowy OTel + sampler saturacji runtime/puli PG (`@open-mercato/telemetry`, wyrównany do interwału eksportu OTLP w PR `#12107`, z działającą propagacją W3C `traceparent` w `queue-provider-kit/src/tracing.ts` i PG `events/src/bridge.ts` [PR `#12108`] gdy OTLP jest aktywne), (2) opt-in Browser RUM OTel (`@open-mercato/telemetry/browser`, przy czym Issue `#5440` jest już **CLOSED** przez PR `#11953`), (3) `Settings → System → Module Telemetry` (`#3760`, **autorstwa `@patzick`**, nie `@andrzejewsky`, już chronione przez `isLiveInstallationSuperAdmin` po PR `#12121`, ale nadal na lokalnych plikach PID JSON i bez `tenantId` — Issue `#12101`), (4) `requestCost.ts` (`#11449`, `@andrzejewsky`, tylko przy `OM_INTEGRATION_TEST=true`) oraz (5) niezaimplementowana specyfikacja *Phone Home* (`#2501` / Issue `#2502`). Dodatkowo `database_usage` jest wyłącznie globalny (bez rozbicia per tenant, ale już audytowany w `accessLogService` po PR `#12123`), a `CommandBus` (464 zarejestrowane komendy domenowe) nie ma dziś żadnej instrumentacji czasu.
   - **Krytyczna luka i bloker:** W `@open-mercato/cache` (`packages/cache/src/service.ts`) nie ma żadnych liczników `hit`/`miss`/latencji/invalidacji (a DI w `bootstrap.ts` używa `createCacheService()`, nie `new CacheService()`), zaś `packages/shared/src/lib/telemetry/runtime.ts` — mimo naprawienia `errorReporters` na `Set` w PR `#12106` — nadal ma pojedynczy slot `active` (`TelemetryRuntime`), przez co APM w obecnej architekturze kolidowałby z eksportem OTLP i planowanym **Issue `#9347`** (*Enterprise Observability Grafana Bundle*).
2. **Co można reużyć z repozytorium i `open-mercato/performance-testing@perf`, a czego brakuje?**
   - Z `open-mercato`: centralny dispatcher HTTP `apps/mercato/src/app/api/[...slug]/route.ts` (po PR `#12109` rejestruje już wczesne zwroty `401`/`403`/`429`/`503`), sampler saturacji `runtime-metrics.ts` (PR `#12107`), kolektor puli PG `mikro.ts` (`om.db.pool.*`), zoptymalizowany liniowy tokenizer `sanitize-sql.ts` (PR `#12105` — ma już sticky `/y`, `U&'...'` i opcję `collapseInLists`), propagacja W3C `traceparent` z `queue-provider-kit/src/tracing.ts` i `events/src/bridge.ts` (PR `#12108`), licznik `om.queue.job.stalled` (PR `#12104`), rozdzielone `agedWaiting`/`agedDelayed` (PR `#12111`), `requestScopeSlots` na `globalThis` (PR `#12122`), `CommandBus` i UMES `enricher-runner.ts` (`om.enricher.duration`), model bezpieczeństwa i audytu `database_usage` (PR `#12123`) oraz 4-warstwowy wzorzec pluggable driverów (`kms-driver.ts`, `queue/driver.ts`, `cache/provider.ts`).
   - Z `performance-testing@perf`: **nie jest kolektorem produkcyjnym** (`traces`/`logs` idą do `nop`, `redis_keyspace_hits_total` jest zanieczyszczone przez BullMQ, używa niebezpiecznych w produkcji `pg_stat_statements_reset()`, `auto_explain.log_analyze=on` bez samplingu i `log_temp_files=0`). Warto przejąć **logikę domenową**: minimalne bramki wyświetlania próbek (`p95 >= 20`, `p99 >= 100`, ale z jawnym oznaczeniem *low confidence*), rozdzielenie konfliktów od `5xx`, listę `lowSampleSlowTags`, podłogę szumu `max(abs, rel * val)` oraz użyć dwu-VPS-owego harnessu jako **bramki PoC dla wielowymiarowego budżetu narzutu** (CPU, `p95`/`p99`, throughput, RAM, 4 tryby pracy).
3. **Jak podejść do wyznaczania Dynamicznego Baseline'u (bez porównań między wersjami)?**
   - **Rekomendacja (skorygowana po `R-11` i `R-15`):** Podejście dwuetapowe, gdzie **progi SLO (z error budgetem) uzupełniają baseline, a nie są przez niego zastępowane**:
     - **MVP v1.0:** **Progi SLO (konfigurowalne per klasa operacji/trasa) + prosty rolling median / pasmo odchyleń + jawne stany baseline'u (`learning`, `insufficient_data`, `stable`, `degraded`) + ręczna rekalibracja** + okno 1h/24h i `lowSampleSlowTags` dla rzadkich tras B2B.
     - **MVP v1.1 (po backtestingu parametrów na danych z v1.0):** **Sezonowy Double-MAD** na `apm_buckets_1h` (168 slotów `dow × hour ± 1h` w strefie `OM_APM_TIMEZONE`), podłoga szumu $\sigma_{\text{eff},\pm} = \max(\hat{\sigma}_\pm, \alpha|M|, \delta_{\min})$, bramka trwałości ($K = 2\text{–}3$), ochrona przed zatruciem (`Q98` Winsorization + wykluczenie okien `maintenance` i incydentów z możliwością rekalibracji przy zmianie profilu biznesowego) oraz **90-dniowa kotwica dryfu** przeciw efektowi „gotującej się żaby”.
4. **Jak monitorować Kluczowe Kwerendy i jak udostępnić Dev Measurement Points API?**
   - **Kluczowe Kwerendy (skorygowane po `R-02` i §8.1):** Centralny `attachPoolQueryObserver` na `pg.Pool` w `mikro.ts` (zainstalowany **przed** Enterprise RLS `configureDatabasePool`, wspierający `Promise`/`callback`/`Submittable` i wykluczający `set_config` RLS) + zoptymalizowany liniowy tokenizer `sanitizeSqlStatement()` (zwijający `IN (?)` w jednym przebiegu). **Rozdział *Query Metrics* od *Slow Samples***: w PoC weryfikujemy koszt **100% fingerprintingu** (eliminującego błąd próbkowania w rankingu *Total DB Time*); jeśli sampling `< 50 ms` okaże się konieczny, ranking musi stosować estymator ważony (`1/p`) i być jawnie oznaczony jako *estymowany*. W **v1.1**: detektor ***Potential N+1 / Repeated Queries*** oraz opcjonalny, fail-soft poller `pg_stat_statements` (delty z obsługą `stats_reset` i deallokacji `queryid`, nigdy `reset()`). W **Fazie 2**: bezpieczny On-Demand `EXPLAIN` (dedykowana rola DB, tylko zapisane szablony `SELECT`, bez `ANALYZE`, `READ ONLY`, z kontrolą RLS).
   - **Publiczne Dev API (skorygowane po `R-06`, `R-08`):** `@open-mercato/shared/lib/telemetry/checkpoints` (z re-exportem w `@open-mercato/telemetry`), zgodne z `BACKWARD_COMPATIBILITY.md`. Główne API **minimal-allocation fast path** to callbackowe `measureCheckpoint(id, fn, opts?)` (*zero-alloc* w ścieżce NOOP przy wyłączonym APM/OTel), wsparte przez `defineCheckpoint`, `startPerfSpan`, `incrementCheckpointCounter`, `recordCheckpointGauge`. **Domyślnie zamknięta allowlista (`allowedTags` / `allowedValues`) obowiązuje zarówno dla metryk, jak i dla `spanAttributes` w próbkach slow** (budżet łącznych kombinacji: v1.0 max 1 tag × 16 wartości, sufit 24 kombinacje → `__other__`). Auto-discovery `checkpoints.ts` w `yarn generate` odraczamy do **Fazy 2**.
5. **Który wariant architektury i jak przechować dane POZA główną bazą danych?**
   - **Rekomendacja (skorygowana po `R-04`, `R-05`, `R-08`, `R-13`):** **Wariant D (Hybrydowy o jednej semantyce OTel)** — **jeden** wielo-obserwatorowy most `TelemetryRuntime` (te same nazwy metryk OTel SemConv i jeden format W3C `traceId`/`spanId` współdzielony z `queue-provider-kit/src/tracing.ts` i OTLP, bez wymuszania ciężkiego `@opentelemetry/sdk-node` `#10038`) + izolowany `ApmRequestTraceContext` (ALS na `globalThis`) + double-buffered pre-agregator w RAM procesu (zero I/O w hot path, fail-open circuit breaker, jawne metryki **telemetry completeness / dropped data**) + kontrakt **`ApmStorageDriver`** (`ApmSink` + `ApmQueryStore`) + opcjonalny OTLP fan-out (`suppressTracing()`).
   - **Zewnętrzny storage (wymóg CTO):** W **MVP v1.0** 1 dojrzały driver produkcyjny: **`@open-mercato/enterprise-apm-driver-postgres`** (`OM_APM_DATABASE_URL`, natywne partycje dzienne PG 15+, 3 warstwy `1m [24–48h, 1 INSERT/min] → 5m [14–30d, klastrowe] → 1h [60–90d, klastrowe]`, z pełnym kontraktem idempotencji `ON CONFLICT DO NOTHING` dla `1m`, `pg_try_advisory_lock` + opóźnionym watermarkiem i pełnym przeliczeniem okna dla `5m`/`1h`) oraz dwupoziomowym guardem: Poziom 1 `same_as_app_database` (twardy blok) + Poziom 2 `same_pg_cluster` (*best-effort defense-in-depth*, blok w prod z opt-in `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`). W **v1.1**: auto-TimescaleDB + dev-SQLite; w **Fazie 2**: ClickHouse i Prometheus/VictoriaMetrics + Tempo (`#9347`).
6. **Jak zapewnić opcjonalność, bezpieczeństwo, izolację i obsługę Superadmin vs Tenant?**
   - **Opcjonalność:** flagi `OM_ENABLE_ENTERPRISE_MODULES_APM=false` i `OM_APM_ENABLED`, dynamiczny loader w 3 punktach startu (`instrumentation.ts` + `create-app/template`, `worker/runner.ts`, `cli/bin.ts`) bez ciężkiego importu `@opentelemetry/*` (`#10038`) i bez sieciowego `probe()` w `register()`.
   - **Superadmin UI + 4-poziomowy model Multi-Tenant (skorygowane po `R-03`, `R-06`):** Dostęp do panelu w MVP **wyłącznie dla superadmina** (`isLiveInstallationSuperAdmin` + `apm.view`/`apm.manage`, audyt odczytu próbek i EXPLAIN przez `accessLogService`, `deleteTenantSamples(tenantId)` w driverze). Zamiast fałszywej dychotomii „global-only vs pełny iloczyn `tenant × endpoint × SQL`”, wprowadzamy osobną, lekką rodzinę metryk **`apm_tenant_health`** (`O(T)` zamiast `O(T × E × Q)`: requests, `5xx`, `409`, histogram latencji, DB time, query count, queue jobs — bez wymiaru endpoint/SQL, sterowaną flagą `OM_APM_TENANT_ATTRIBUTION = off | samples | health` oraz propagacją `tenantId` w `QueuedJob.metadata`). Zero styku z *Phone Home* (`#2502`).
7. **Jaki jest zalecany zakres MVP (oraz pozycjonowanie vs Browser RUM i `#9347`)?**
   - **Pozycjonowanie produktowe (skorygowane po `R-16`):** **Built-in / Self-contained Enterprise Application & Tenant Performance Monitoring** (*No external observability stack required* — nie nazywamy go „Zero-Infra”, skoro produkcja wymaga osobnej instancji PG) pod wspólnym parasolem *Enterprise Observability* z zewnętrznym Grafana Bundle (`#9347`), zasilanych tym samym `TelemetryRuntime`.
   - **Pozycjonowanie względem RUM (`rum-telemetry-research-report.md`):** **MVP = Backend-first APM + haki korelacyjne** (`traceId` + opt-in `Server-Timing` poza auth/public); **Faza 2 = Full-Stack APM** przez wpięcie Browser RUM Lane 1 do tego samego zewnętrznego drivera APM.
   - **Odchudzone i poprawne MVP v1.0 (po `R-01`, `R-02`, `R-03`, `R-07`, `R-11`, `R-12`, `R-14`, `R-15`):** 4 zakładki UI w `Settings → System → Performance Monitoring`, 1 driver (`postgres`), **poprawny Time Breakdown** (Wall-Clock vs Cumulative / interval union — bez `max(0, total - sum)`), HTTP (rozdzielone `409 lock` vs `409 business/constraint`, konfigurowalne SLO/Apdex; wczesne zwroty `401/403/429/503` są już na `main` po PR `#12109`), **lekkie `Tenant Health`**, `CommandBus` duration (464 komendy), Shared App Cache (`hit ratio` + latencja/błędy/invalidacje/`fallback_active`), Key Queries (kompletne lub `1/p`-ważone, na bazie zoptymalizowanego `sanitize-sql.ts` z PR `#12105`) + Slow Samples, Runtime/PG Pool (surowe `eventloop.delay` + pochodne `excess_delay`) + Queue Workers (`waiting` ≠ `delayed` już na `main` w PR `#12111` i `om.queue.job.stalled` w PR `#12104`, dołożenie `retry`/`wait_time`/`duration` do strumienia APM), allowlistowane `Checkpoints API`, **proste SLO + rolling median + stany baseline'u** (Double-MAD przesunięte do v1.1) oraz **telemetry completeness**, poprzedzone **bramką PoC (`Krok 0`)**.

---

## 2. Audyt istniejących mechanizmów w Open Mercato

### 2.1 Zweryfikowane fakty w kodzie i na GitHubie

#### Brak modułu APM
- Przeszukanie całego drzewa plików (`git ls-files`) oraz katalogów `packages/` i `apps/` pod kątem `apm` i `newrelic` potwierdziło **brak jakiegokolwiek modułu APM**.
- W `packages/enterprise/src/modules/` istnieje **11 modułów**: `agent_orchestrator`, `backups`, `data_exit`, `database_usage`, `encryption_keys`, `maintenance`, `record_locks`, `security`, `sso`, `system_status_overlays`, `tenant_boundaries`.
- W otwartych PR-ach brak prac nad modułem APM; najbliższe tematycznie wątki to: **Issue `#9347`** (`@pkarw`, OPEN — *Enterprise Observability bundle: Grafana stack, alerts, runbooks & error-reporting adapters*), **Issue `#2502`** (`@pkarw`, OPEN — *Usage Telemetry & Phone Home*), **PR `#11937`** (`@pkarw`, OPEN — wzorzec Enterprise cloud KMS drivers) oraz **PR `#3766`** (`@haxiorz`, OPEN — analityka biznesowa *Dashboard v2*).

#### Istniejące tory telemetrii i korekta autorstwa z briefu CTO
| Tor / Element | Zweryfikowana lokalizacja i stan | Fakty techniczne istotne dla APM |
|---|---|---|
| **1. Server OTel & Runtime Saturation** | `packages/shared/src/lib/telemetry/runtime.ts`, `packages/telemetry/src/init.ts`, `provider/otlp-provider.ts`, `runtime-metrics.ts`, `facade/report-error.ts` | `packages/shared/package.json` ma **0 zależności `@opentelemetry/*`**; wszystkie 19 pakietów OTel są wyłącznie `optionalDependencies` w `packages/telemetry/package.json:51-71` (ładowane dynamicznie w `loadOtlpProvider`, `init.ts:116-124`). Sampler `runtime-metrics.ts` emituje `nodejs.eventloop.utilization`, `nodejs.eventloop.delay.p50/p90/p99` (`resolution: 20 ms`), `process.memory.usage`, `v8js.memory.heap.used` oraz `collectTelemetryMetrics()` (`om.db.pool.*`). **Zaktualizowane na `main`:** PR `#11975` podpiął `OTEL_METRIC_EXPORT_INTERVAL` do `PeriodicExportingMetricReader`, a **PR `#12107` (`#12092`)** wyrównał interwał samplera `runtime-metrics.ts` do `env.metricExportIntervalMs` (domyślnie `60 s` w OTLP, `10 s` w Console) i zaktualizował `README.md`. |
| **2. Redakcja PII i SQL** | `packages/telemetry/src/provider/sanitize-sql.ts`, `redacting-span-processor.ts`, `facade/redact.ts`, `shared/lib/telemetry/error-code.ts` | `PG_INSTRUMENTATION_OPTIONS` (`otlp-provider.ts:243-250`) ma `enhancedDatabaseReporting: false` i `sanitizeSqlStatement`. **Zaktualizowane na `main` (PR `#12105` / `#12093`):** `sanitize-sql.ts` został już przepisany na **liniowe skanowanie ze sticky `/y` regexami** (zero `text.slice` w pętli), obsługuje `U&'...'` (+ `UESCAPE`), `'...'`, `E'...'`, `$$...$$`, `$tag$...$tag$`, zagnieżdżone komentarze `/* /* */ */`, JSON/tablice, fail-closed (`undefined` → `'[redacted]'`) oraz **opcjonalne `SanitizeSqlOptions.collapseInLists`** (`IN (?, ?, ?)` → `IN (?)`). `redact.ts:92-114` nadal opiera się wyłącznie o **denylistę** (`SECRET_KEY_RE` + regex email/token) i przepuszcza wartości nie-stringowe oraz dowolne nazwy biznesowe (`customerName`, `invoiceNumber`). |
| **3. Browser RUM (OTel Web)** | `packages/telemetry/src/browser/*`, `POST /api/telemetry/browser-traces` | Proxy OTLP z budżetem `400 req/60s` per user (`204` przy przekroczeniu). **Korekta względem wcześniejszego raportu RUM:** Issue **`#5440`** (`clearTimingResources`) jest już **CLOSED** (2026-12-08, PR `#11953`, `BrowserTelemetry.tsx:140-148`). |
| **4. System Settings → Module Telemetry** | `packages/core/src/modules/configs/backend/config/module-telemetry/*`, `packages/shared/src/lib/modules/resource-usage.ts` (1249 linii), **PR `#3760`**, **PR `#12121`** | **Korekta autorstwa:** Autorem PR `#3760` jest **Patryk Tomczyk (`@patzick`)**, a nie Patryk Andrzejewski. **Zaktualizowane na `main`:** PR `#12121` (`#12089`) dodał już ochronę `isLiveInstallationSuperAdmin` i `Cache-Control: private, no-store`. Pozostają ograniczenia architektury (otwarte **Issue `#12101`**): lokalne pliki JSON per PID (`.mercato/module-resource-usage/process-<pid>.json`), brak `tenantId`, 128 próbek na operację, błędne scalanie `p95` między procesami przez `Math.max(p95)` oraz skażenie `cpuUsage()`/`memoryUsage()` przy współbieżności (`concurrentCalls`). |
| **5. Prace Patryka Andrzejewskiego (`@andrzejewsky`)** | Brak otwartych PR-ów; zmergowane `#11449`, `#11560`, `#10675`, `#11557`, `#10479`, `#10233` | **PR `#11449`** wprowadził `packages/shared/src/lib/db/requestCost.ts` (`countPoolStatementsPerRequest` z `pool.on('connect')` i `AsyncLocalStorage`, ale aktywne wyłącznie dla `OM_INTEGRATION_TEST=true`). **Issue `#10038`** (OPEN): timeout cold-importu `@opentelemetry/*` w CI (podniesiono limit testu do 120 s w `pg-instrumentation.test.ts:23`). |
| **6. Anonymous Usage Telemetry („Phone Home”)** | `.ai/specs/enterprise/2026-06-04-usage-telemetry-phone-home.md` (Draft), PR `#2501`, Issue `#2502` (OPEN) | Brak kodu `packages/telemetry-client` w repo. Specyfikacja ogranicza `TelemetryReport` do `installId`, `instance`, `health`, 6 `COUNT(*)` oraz `enabledModules: string[]`. Jedynym stykiem z modułem APM byłoby pojawienie się `'apm'` na liście `enabledModules[]`. |
| **7. Pokrewne moduły operacyjne, Kolejki, Audyt i RODO** | `enterprise/database_usage`, `enterprise/data_exit`, `enterprise/agent_orchestrator`, `configs/queues-status` (PR `#7545`, `#12111`), `queue-provider-kit/src/tracing.ts`, `events/src/bridge.ts` (`#12108`), `audit_logs` | `database_usage` (`AGENTS.md:3`, spec `2026-11-30:102,114`) jest **ściśle globalny** (brak rozbicia per-tenant), ustanawia wzorzec `isLiveInstallationSuperAdmin` i **po PR `#12123` (`#12098`) audytuje już odczyty w `accessLogService`** (spójnie z `agent_orchestrator/lib/trace/contentArtifactAccess.ts:83-110` i `configs/lib/queue-job-inspector.ts:187-208`). `actionLogRedaction.ts:65-89` działa fail-closed. `data_exit` to wyłącznie eksport (RODO Art. 20), a `data_erasure` (Art. 17) jest spec-only. Propagacja W3C `traceparent` działa już zarówno w `queue-provider-kit/src/tracing.ts:16-58`, jak i w PG `events/src/bridge.ts` (**PR `#12108` / `#12097`**) przy aktywnym OTLP. |

#### Zweryfikowane punkty zaczepienia i ukryte kolizje w kodzie
1. **Single-slot `active` w `runtime.ts` i `registry.ts`:** Po **PR `#12106` (`#12091`)** `packages/shared/src/lib/telemetry/runtime.ts` trzyma już `errorReporters` jako `Set` i zawsze wywołuje je równolegle z `active.reportError` (z izolacją `try/catch`). Nadal jednak pojedynczy slot `active` (`TelemetryRuntime`) oraz `packages/telemetry/src/provider/registry.ts:17-48` dopuszczają tylko jednego aktywnego `TelemetryProvider` — to pozostaje do rozszerzenia na tryb multi-observer pod APM.
2. **Dispatcher HTTP (`apps/mercato/src/app/api/[...slug]/route.ts`) oraz semantyka HTTP `409` (`R-07`):**
   - Mierzy `startedAt` i wywołuje `recordHttpDuration(method, routeLabel, status, startedAt)` — **po PR `#12109` (`#12096`)** obejmuje już także wczesne zwroty `admitRequest`, `authError` (`401`/`403`/`429`/`503`) i `rateLimitError` (`429`), zsynchronizowane z `packages/create-app/template`.
   - **Krytyczna korekta z kodu (`R-07`):** Status **`409` w Open Mercato NIE oznacza wyłącznie optimistic lockingu!** Poza `optimistic_lock_conflict` (`optimistic-lock-headers.ts:17-19`) i `record_lock_conflict` (`optimistic-lock-command.ts:386,410`), kod zwraca `409` dla: PG `FOREIGN_KEY_VIOLATION` (`23503`) i `UNIQUE_VIOLATION` (`23505`) w `packages/shared/src/lib/crud/factory.ts:791-851`, `extension_policy_mismatch` (`factory.ts:4012`, `command-bus.ts:429,770`) oraz konfliktów domenowych/magazynowych (`wmsReservationService.ts:301,496` `balance_integrity_violation`/`insufficient_stock`, `putaway.ts:46-80`, `currencies`, `ledger`, `customers/commands/pipelines.ts`).
3. **Powszechna równoległość wewnątrz requestów HTTP (`R-01`):**
   - Choć sam `route.ts` uruchamia auth/RBAC/handler sekwencyjnie, wewnątrz tras i komend powszechne są `Promise.all` i `mapWithConcurrency`: `customers/api/deals/[id]/route.ts:668-682` (6-krotny `Promise.all` z zagnieżdżonymi `Promise.all`), `companies/[id]/route.ts:586-630+` (6-krotny `Promise.all` zapytań DB), `people/[id]/route.ts:645-665` (5-krotny), `interactions/route.ts:760-791`, `sales/commands/documents.ts:5761-5782` (5 kwerend DB w transakcji), `enricher-scope.ts:9,114-118` (`ORGANIZATION_ENRICHER_CONCURRENCY = 4`), `customers/data/enrichers.ts:195-199` (3 kwerendy DB naraz), `factory.ts:2180-2189` i `query_index/lib/engine.ts:1932+`. Dlatego proste odejmowanie `T_total - T_db - T_pool - T_cache` jest matematycznie błędne.
4. **`pg.Pool`, Enterprise RLS i pozostałe pule PG:**
   - W `packages/shared/src/lib/db/mikro.ts:531-550` kolejność to: `attachPoolErrorHandlers` → `attachPrimaryPoolClientRecovery` → `instrumentPrimaryPool(pool)` → `countPoolStatementsPerRequest(pool)` (`requestCost.ts`) → `configureDatabasePool(pool)` (przy `OM_TENANT_RLS=on` instaluje `installTenantPoolBoundary` w `packages/enterprise/src/lib/rls/runtime/pool.ts:57-244`).
   - **Krytyczne kolizje RLS:** `pool.ts:152,195` zwraca `Object.freeze(facade)`, `pool.ts:135-138` **odrzuca zapytania strumieniowe/kursorowe (`'submit' in query`)**, przy każdym `pool.connect()` wykonuje `select set_config('app.current_tenant_id', $1, false)` (`pool.ts:38,97-98`), a `OM_TENANT_RLS_POOL_MODE` dopuszcza wyłącznie `direct` lub `session` (nie transaction-pooling PgBouncer). Dodatkowo istnieje 7 innych pul/klientów PG (`search/di.ts:94`, `pgvector/index.ts:101`, `events/bridge.ts:88-95`, `cli/maintenance-client.ts`, `scheduler-supervisor.ts`, `rls/migrations.ts`, `backups/postgres.ts`).
5. **`AsyncLocalStorage`, `CommandBus`, Kolejki i Event Bus (`C-2`, `R-03`, `R-12`, `R-14`):**
   - OM ma **3 osobne ALS** (`request-scope.ts`, `cache/src/tenantContext.ts`, `shared/lib/db/runtime.ts`); **po PR `#12122` (`#12090`) `requestScopeSlots` jest już bezpiecznie na `globalThis`**, nadal jednak `getRequestScopeSlot()` zwraca `null` dla `runInRequestScope` bez `Owned`, a strumienie `Response` utrzymują ownership do końca strumienia.
   - `CommandBus` (`packages/shared/src/lib/commands/command-bus.ts:396-743`) obsługuje **464** zarejestrowane komendy o stabilnych `commandId` (np. `sales.orders.create`), lecz obecnie **nie ma żadnej instrumentacji czasu/spanów**. Jednocześnie `237` z `376` customowych mutujących route'ów i część `makeCrudRoute` (`opts.create`/`update`/`del`) omija `CommandBus`.
   - `packages/events/src/bus.ts:582-601` (`dispatchQueued`) nadal uruchamia subskrybentów równolegle przez `Promise.allSettled` w **jednym współdzielonym kontenerze DI i jednym spanie `queue.events`** ze zbiorczym retry (otwarte **Issue `#12100`**). Natomiast PG `events/src/bridge.ts` (`LISTEN`/`NOTIFY`) **propaguje już W3C `traceparent` po PR `#12108` (`#12097`)**.
   - **Kolejki (`@open-mercato/queue` / `configs`):** `enqueue()` **nie przechwytuje automatycznie `tenantId` z ALS** (producenci wpisują `tenantId` w `payload`). **Zaktualizowane na `main`:** PR `#12111` (`#12094`) rozdzielił już `agedWaiting` od `agedDelayed` w `configs/lib/queue-status.ts`, a PR `#12104` (`#12095`) emituje już licznik `om.queue.job.stalled` + `queue.job_stalled_warning` z `bullWorker.on('stalled')`. Nadal brakuje ciągłych metryk `wait_time`/`job.duration`/`retry_rate` i osobnej DLQ w BullMQ (`removeOnFail: 1000`).
6. **`CacheService` (`packages/cache/src/service.ts`):**
   - **Krytyczny punkt zaczepienia:** `packages/core/src/bootstrap.ts:116,120,176,180` tworzy DI cache przez **`createCacheService()`**, nie `new CacheService()` — instrumentacja musi być wewnątrz `createTenantAwareWrapper()` / `createConfiguredTenantAwareStrategy()`.
   - **Wykryte niuanse (`H-5`, §13):** (a) 5 gorących lokalnych cache'y omija `CacheService` (`rbacDefaultCache.ts`, `RbacService.globalSuperAdminCache`, `createBoundedTtlMemo` w `query_index`/`data/engine`/`kms.ts:353` `derivedTenantKeys`, `policyMemo.ts`, `COLUMN_CACHE`), (b) w `layout.kind === 'split'` (`redis`, `sqlite`, `jsonfile`) zapisane `null` jest nierozróżnialne od `miss` (otwarte **Issue `#12099`**), (c) `withDependencyFallback` (`service.ts:740-800`) łapie **wyłącznie** `CacheDependencyUnavailableError` (np. brak `ioredis`) i **raz na zawsze przełącza** instancję na `memory` (błędy sieciowe Redisa lecą dalej) — jest to więc **stan binarny (`fallback_active: 0|1`)**, a nie per-call „fallback rate”, (d) `healthz` wywołuje `cache.has()` (nie mieszać z `get()`).
7. **`findWithDecryption` (`packages/shared/src/lib/encryption/find.ts`):** Wywołuje `em.find()` (z hookami MikroORM `onLoad` w `subscriber.ts:47-61`) oraz `decryptEntitiesWithFallbackScope` — owinięcie całej funkcji jako `decryption` policzyłoby czas SQL jako deszyfrowanie!
8. **Dojrzały 4-warstwowy wzorzec Pluggable Provider / Driver:** `*-kit` / kontrakt w `@open-mercato/shared` → dedykowane pakiety `packages/*-driver-*` z metadanymi `package.json: openMercato.*` (`contractVersion`, `edition: 'oss' | 'enterprise'`) → statyczna rejestracja z lazy `load()` w `apps/mercato/src/providers/*.ts` (zsynchronizowana z `packages/create-app/template/src/providers/`) → generator CLI (`.mercato/generated/*.generated.ts`) i loader w `bootstrap-common.ts`.
9. **Legacy zależność `newrelic@^14.3.9`:** Nadal obecna jako twarda zależność produkcyjna w `package.json:172`, `apps/mercato/package.json:91` i `packages/create-app/template/package.json.template:124` (plus flaga `-r newrelic` w `packages/cli/src/mercato.ts:520-528`) — otwarte **Issue `#12102`**.

### 2.2 Hipotezy i rekomendacje
- **Rekomendacja 1 (`R-04`):** Rozszerzyć `@open-mercato/shared/lib/telemetry/runtime.ts` o bezpieczny tryb **multi-observer** dla `active` (`Set` obserwatorów + atomowa flaga szybkiej ścieżki; `errorReporters` jest już `Set` po PR `#12106`) z **jedną semantyką OTel SemConv i jednym formatem W3C `traceId`/`spanId`**, zachowując pełną kompatybilność wsteczną (`BACKWARD_COMPATIBILITY.md`), brak zależności `@opentelemetry/*` w `shared` i pełną równoległość z OTLP (`#9347`).
- **Rekomendacja 2 (`H-5`, §13):** Dodać w `@open-mercato/cache` (`createTenantAwareWrapper` + `withDependencyFallback`) liczniki i latencję `get` (`hit`/`miss`/`error`), liczniki invalidacji (`set`/`delete`/`deleteByTags`) oraz binarny gauge `cache_fallback_active` (`0/1`), wykluczając `has()` i unikając podwójnego liczenia. W UI nazwać metrykę precyzyjnie: **„Shared App Cache (`@open-mercato/cache`)”**.
- **Rekomendacja 3 (`C-2`, `R-03`, `R-14`):** Na bazie `requestScopeSlots` (już na `globalThis` po PR `#12122`) utworzyć izolowany `ApmRequestTraceContext` (zamykany przed streamem oraz osobny per job/subscriber/tick schedulera), dopisać opcjonalną propagację `tenantId` w `QueuedJob.metadata` przy `enqueue()`, zasilić istniejące `queue-provider-kit/src/tracing.ts` i `events/src/bridge.ts` (PR `#12108`) także w trybie APM-only oraz dodać lekką instrumentację czasu w `CommandBus.execute()`.
- **Rekomendacja 4:** Domknąć decyzję wydaniową i wycofanie `newrelic@^14.3.9` w ramach **Issue `#12102`**.

---

## 3. Audyt `open-mercato/performance-testing@perf` (commit `7e5456a5`)

**Zweryfikowany fakt:** Branch `perf` (`7e5456a5a56070e35bbbff4865fbef774b312eda`, `2026-12-07`) to syntetyczny harness A/B oparty o `k6/browser`, Caddy, Prometheus/Grafana i offline'owe skrypty Node.js (`perf/scripts/**`). Poza katalogiem `perf/` wnosi jedynie seeder `seed-perf` (`customers`) i deterministyczne sortowanie w `search-indexer.ts:959`. OTel Collector (`perf/monitoring/otel-collector.yml:30-37`) kieruje `traces` i `logs` do `nop`.

### Tabela klasyfikacji komponentów pod kątem Enterprise APM

| Klasyfikacja | Komponenty i odniesienia na branchu `perf` | Jak wykorzystać / dlaczego odrzucić |
|---|---|---|
| **Do bezpośredniego reużycia** | • `SAMPLE_RULES`, `hasEnoughSamples`, `gatedQuantile` (`perf/scripts/lib/stats.mjs:11-16,42-48`)<br>• Filtr logów JSON Caddy bez PII (`perf/sut/caddy/Caddyfile.{internal,domain}`)<br>• Zapytania PromQL dla metryk runtime OM (`perf/scripts/build-dashboards.mjs:125,157-163`, `prom.mjs:17-27`)<br>• Bezpieczny podzbiór flag PG (`perf/sut/compose.perf.yml:204-208,222-230`: `pg_stat_statements.max=10000`, `track=top`, `track_io_timing=on`, `log_parameter_max_length*=0`, `log_lock_waits=on`) | Minimalne progi wyświetlania (`p95 >= 20`, `p99 >= 100` — z dodatkowym wskaźnikiem wiarygodności w UI), wytyczne higieny proxy/PG dla dokumentacji klientów oraz wzorce PromQL dla integracji z Prometheusem. |
| **Do adaptacji wzorca/logiki** | • Separacja `ok` (2xx/3xx) vs `409` vs `failed` (`http.js:11-24`, `k6csv.mjs:77-86,161-170`)<br>• `worstEndpoints` + `lowSampleSlowTags` (`analysis.mjs:33-57`)<br>• Próg odchyleń `max(abs, rel * val)` (`stats.mjs:28-40`)<br>• `redactEnv`/`notableEnv`/`envHash` (`env.mjs:5-91`) + `dbPoolPlan` (`replicas.mjs:28-45`) + `watchdog` quality flags (`watchdog.mjs:72-97`)<br>• Kolumny `pg_stat_statements` + `EXPLAIN (generic_plan)` (`pg-snapshot.mjs:12-51`)<br>• Progi SLO (`workload.json:81`) | Adaptować koncepcyjnie: rozdzielić `409` lock-conflict od `409` biznesowego/constraintowego; `lowSampleSlowTags` wyławia rzadkie ciężkie operacje; `pg_stat_statements` używać wyłącznie przez **delty z obsługą `stats_reset` i deallokacji `queryid`** (v1.1) bez `reset()`; `EXPLAIN` wyłącznie on-demand w transakcji `READ ONLY` na dedykowanej roli DB. |
| **Nieprzydatne / niebezpieczne produkcyjnie** | • `pg_stat_statements_reset()` (`pg-snapshot.mjs:23-25`, `run.mjs:169,216`)<br>• `auto_explain.log_analyze=on` bez `sample_rate`, `log_temp_files=0`, `RATE_LIMIT_LOGIN_IP_POINTS=10000`, `SMTP_ALLOW_INSECURE` (`compose.perf.yml`)<br>• `redis_keyspace_hits_total` jako miara cache (`om-perf-redis.json`)<br>• `cadvisor privileged: true`, `postgres-exporter` jako superuser bez TLS, otwarte porty Prometheus/Grafana/Caddy `admin 0.0.0.0:2019`<br>• `docker compose logs` (`pglog.mjs`, `access-log.mjs`)<br>• `compare.mjs`/`guard.mjs`/`baseline.js` (A/B dwóch runów k6) i `browser-pages.js` (6 regexów CRM) | **Zakazane w produkcji:** `reset()` niszczy statystyki DBA; `auto_explain` i `log_temp_files=0` grożą degradacją CPU/dysku i wyciekiem PII do logów PG; keyspace Redisa mierzy głównie polling BullMQ, nie `@open-mercato/cache`; `docker compose logs` nie działa na RDS/Neon/K8s; testy A/B nie rozwiązują rolling baseline'u. |

> **Znalezisko operacyjne z `perf/scripts/report.mjs:24` (częściowo rozwiązane w PR `#11975` i `#12107`, nadal istotne dla APM):**  
> PR `#11975` podpiął `OTEL_METRIC_EXPORT_INTERVAL` do `PeriodicExportingMetricReader`, a **PR `#12107` (`#12092`)** zrównał interwał samplera `runtime-metrics.ts` z interwałem eksportu OTLP (eliminując nadpisywanie 5 z 6 okien `monitorEventLoopDelay`). Ponieważ jednak domyślny interwał eksportu OTLP to nadal `60 s`, punktowe gauge'e `om_db_pool_connections` i `om_db_pool_pending_requests` wciąż mogą przeoczyć kilkusekundowe piki saturacji między tyknięciami. Moduł APM powinien agregować je lokalnie w krótkich oknach (10 s próbek w pamięci → zapis `max` i `avg` w kubełku) oraz mierzyć histogram `om.db.pool.wait_time`.

---

## 4. Katalog sygnałów APM oraz rekomendacja: Backend-first vs Full-Stack (RUM)

### 4.1 Benchmark rynkowy i wyróżniki Open Mercato
Analiza New Relic APM, Datadog APM, Sentry Performance, OTel SemConv, `pganalyze` oraz wbudowanych APM (*Laravel Pulse*, *Scout APM*, *Skylight*) pokazuje, że **najwyższy stosunek wartości operacyjnej do kosztu** daje skupienie się na rzetelnych sygnałach świadomych domeny Open Mercato:

- **RED + SLO/Apdex na dopasowanych kubełkach histogramowych (`R-09`, `R-10`):**
  - Granice kubełków rozszerzone względem `SECONDS_HISTOGRAM_BUCKETS` z `otlp-provider.ts:259-261` tak, aby **pokrywały typowe progi SLO** (`[0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.75, 1, 2, 3, 5, 10, 30, 60]` s; w kolejnych wersjach rozważyć *exponential histograms*).
  - **Precyzja matematyczna (`R-09`):** Bezstratne jest **sumowanie liczników kubełków** między wieloma podami; same percentyle `p50`/`p95`/`p99` wyliczane z histogramu są zawsze **estymacją interpolowaną** zależną od szerokości kubełka. Dlatego obok histogramów przechowujemy **osobne dokładne liczniki spełnienia SLO** (dające *error budget* i *burn rate*) oraz Apdex (`satisfied`/`tolerating`/`frustrated`).
  - **Wiarygodność próbek (`R-10`):** Prezentujemy `p50`, `p95`, `p99` obok `avg`, ale **zawsze wraz z `sample_count`**. Progi `p95 >= 20` i `p99 >= 100` służą wyłącznie jako minimalna bramka wyświetlania (dla rzadkich tras B2B), natomiast poniżej `n = 100` (`p95`) i `n = 500` (`p99`) UI wyświetla wyraźne oznaczenie **`low confidence`** (w ogonie `p95` przy `n = 20` siedzi tylko 1 próbka!) i preferuje szersze okna `1h`/`24h`.
- **Kreatywne wyróżniki specyficzne dla Open Mercato (po korektach `R-01`, `R-07`, `R-12`, `R-14`):**
  1. **Precyzyjna klasyfikacja `409 Conflict` i konfigurowalne SLO/Apdex (`R-07`):**
     - Ponieważ w OM `409` obejmuje nie tylko optimistic locking, rozdzielamy trzy klasy wyników: **`5xx`** (awaria techniczna), **`409` Lock Conflict** (wyłącznie jawny `code === 'optimistic_lock_conflict' | 'record_lock_conflict'`) oraz **`409` Business/Constraint Conflict** (`FOREIGN_KEY_VIOLATION`, `UNIQUE_VIOLATION`, `extension_policy_mismatch`, `insufficient_stock`, `balance_integrity_violation` itd.). Konflikty locków są prezentowane osobno (nie psują `5xx`, ale ich gwałtowny wzrost u użytkownika/tenanta pozostaje widoczny jako problem UX), natomiast biznesowe `409` nie są ukrywane pod etykietą „nieszkodliwego locka”.
     - Domyślne progi Apdex (`T = 300 ms` dla `GET`, `500 ms` dla zapisów) stanowią wyłącznie **fallback** — kontrakt wspiera **klasy operacji / nadpisania per trasa** (np. autocomplete `150 ms`, formularze `500–1000 ms`, przeliczenia/raporty `3–10 s`).
     - Zbieramy **dwa histogramy latencji**: dla **wszystkich requestów** oraz osobno dla **sukcesów (`2xx/3xx`)**, aby długie 30-sekundowe błędy `500/504` nie znikały z głównego wykresu latencji.
  2. **Poprawny Open Mercato-Aware Time Breakdown (`R-01`):**
     - **Odrzucamy wzór `T_app = max(0, T_total - T_db - T_pool - T_cache)`** — w Open Mercato równoległe `Promise.all` (5–6 kwerend w `customers/api/*`, równoległe enrichery per org w `enricher-scope.ts`) sprawiają, że suma czasów podoperacji regularnie przekracza `T_total`, co zerowałoby `T_app`.
     - **Poprawny model pomiaru:**
       - Zawsze rozróżniamy: **(a) Wall-Clock Time** (rzeczywisty czas trwania requestu), **(b) Cumulative Operation Time** (niezależne sumy czasu `db_sql`, `db_pool_wait`, `cache`, a w v1.1 `decryption`, `umes_enrichers`, `external_http`, `queue` — mogą przekraczać `Wall-Clock` przy współbieżności) oraz **(c) Unattributed / Exclusive Wall Time** (wyłącznie jeśli w PoC walidacja potwierdzi niski koszt prostego **interval union** na tablicy przedziałów `[start, end]` w `ApmRequestTraceContext`; przy czym *unattributed time* ≠ *CPU time*, bo obejmuje również GC, event loop i nieinstrumentowane I/O). Jeśli interval union okaże się zbyt kosztowny, UI pokazuje niezależne czasy operacji obok `Wall-Clock` zamiast zakłamanego wykresu 100%-stacked.
  3. **Zachowanie semantyki Event Loop Delay (§13):**
     - Przechowujemy **surową** metrykę `nodejs.eventloop.delay.p50/p90/p99` z `runtime-metrics.ts` (`resolution: 20 ms`) bez cichego odejmowania, zachowując 100% zgodność z OTel i Grafaną (`#9347`). Wartość skorygowaną prezentujemy jako osobną metrykę pochodną **`om.nodejs.eventloop.excess_delay`** (`max(0, raw - 20 ms)`).
  4. **Rozszerzone metryki Shared App Cache (§13):**
     - Obok **Shared App Cache Hit Ratio (`@open-mercato/cache`)** mierzymy w `createTenantAwareWrapper` / `withDependencyFallback`: **latencję `get` (hit vs miss)**, **liczbę błędów**, **invalidation rate (`set`/`delete`/`deleteByTags`)** oraz **binarny stan `cache_fallback_active` (`0|1`)** (gdy `withDependencyFallback` zatrzasnął instancję na `memory`).
  5. **Pełna semantyka Queue Lag & Worker Health (`R-12`):**
     - Ściśle rozdzielamy **`waiting`** (wiek najstarszego gotowego joba — realny sygnał przeciążenia) od **`delayed`** (celowo odroczone zadania — naprawione już w `configs/lib/queue-status.ts` przez **PR `#12111` / `#12094`**).
     - Zbieramy: `om.queue.wait_time` (`startedAt - availableAt`), `om.queue.job.duration`, `om.queue.end_to_end_duration` (z uwzględnieniem ponowień), **`retry_rate`**, **`failed` / `exhausted`**, **`om.queue.job.stalled`** (już emitowane z `bullWorker.on('stalled')` po **PR `#12104` / `#12095`**) oraz rozmiar zestawu `failed` / DLQ (w zewnętrznych driverach).
  6. **Domena biznesowa (`R-14`) — `CommandBus` i metadane diagnostyczne:**
     - W **MVP v1.0** instrumentujemy `CommandBus.execute()` (464 zarejestrowane komendy domenowe typu `sales.orders.create` niskim kosztem jednego punktu zaczepienia; pamiętając, że `237/376` customowych mutujących route'ów go omija, więc jest to warstwa uzupełniająca HTTP/Workers).
     - Zapisujemy wersję aplikacji / hash konfiguracji wyłącznie jako **adnotacje diagnostyczne na osi czasu** (ułatwia identyfikację korelacji incydentu z deploymentem — **bez** budowania funkcji porównywania wydajności między wersjami, zgodnie z wymogiem CTO).

### 4.2 Backend-only APM vs Full-Stack APM (relacja do wcześniejszego raportu RUM)

| Wymiar | Wariant A: Backend-first APM (MVP) | Wariant B: Full-Stack APM (Backend + Browser RUM) |
|---|---|---|
| **Wartość natychmiastowa** | Rozwiązuje 80%+ problemów ERP/API: wolne SQL, N+1, brak cache, wysycenie puli PG, wycieki heap, zalegające workery, degradacje per-tenant. | Pełen obraz aż do kliknięcia w przeglądarce (`INP`, `LCP`, `TTFB`, `CLS`, błędy JS), kluczowe przy optymalizacji Storefrontu/Portalu. |
| **Ryzyko i koszt wdrożenia** | Niskie — 0 KB dla przeglądarki, zero ekspozycji publicznego endpointu ingestowego i ochrony anty-floodingowej dla anonimów. | Średnie — wymaga osobnego lekkiego kolektora (~3–5 KB gz), normalizacji tras Next.js App Router i ochrony przed DoS z publicznego internetu. |
| **Zależność od storage** | 1 wspólny zewnętrzny `ApmStorageDriver`. | **Korekta względem wcześniejszego raportu RUM (`rum-telemetry-research-report.md`):** tamten raport proponował tabele RUM w głównym Postgresie aplikacji — po decyzji CTO **Browser RUM musi zapisywać do tego samego zewnętrznego `ApmStorageDriver`**! |

**Rekomendacja:** Wdrożenie dwuetapowe:
- **MVP (Etap 1): Backend-first APM + lekkie haki korelacyjne** (W3C `traceId` w próbkach slow oraz opcjonalny, domyślnie wyłączony nagłówek W3C `Server-Timing: total;dur=..., db;dur=..., cache;dur=...` z **twardym zakazem emisji na `/api/auth/*` i trasach publicznych** przeciw atakom *timing side-channel*).
- **Faza 2: Full-Stack APM** — wpięcie lekkiego kolektora Browser RUM (Lane 1 z wcześniejszego raportu) pod ten sam kontrakt `ApmSink` / `ApmStorageDriver` i dołożenie zakładki *Frontend / Browser RUM* w panelu APM (bloker `#5440` oraz single-slot `errorReporter` w `runtime.ts` [PR `#12106`] są już zamknięte).

---

## 5. Strategia Dynamicznego Baseline'u i SLO (bez porównań między wersjami)

**Cel biznesowy:** Wyznaczać typowe zachowanie systemu w normalnych warunkach, aby wykrywać odchylenia bieżącej wydajności — **bez** porównywania wersji aplikacji między wydaniami — przy jednoczesnym zachowaniu przewidywalnych progów SLO.

### 5.1 Etapowanie algorytmu (skorygowane po `R-11` i `R-15`)

Dynamiczny baseline **uzupełnia SLO, a nie je zastępuje**. Ponadto w 28 dniach historii slot tygodniowy `dow × hour` ma jedynie **4 obserwacje** (maks. 12 przy oknie `±1h`, często skorelowanych i dalej redukowanych przez okna maintenance/incydenty), a konkretne współczynniki Double-MAD (`1.4826`, `2.5/3.5/5.0`, `Q98`, podłogi szumu) to **hipotezy startowe wymagające backtestingu na realnych danych**, a nie gotowe standardy produkcyjne.

#### Etap 1 — MVP v1.0: Proste SLO + Rolling Median + Jawne Stany Baseline'u
1. **Progi SLO (z error budgetem i burn rate):** np. *99% poprawnych operacji interaktywnych `< 500 ms` w oknie 30 dni* (konfigurowalne per klasa operacji/trasa). Natychmiast dają wartość od pierwszego dnia działania instancji — zanim zbierze się historia.
2. **Prosty Rolling Baseline na `apm_buckets_1h` (7–14 dni):**
   - Krocząca **mediana** $M$ + proste asymetryczne lub symetryczne pasmo odchyleń z podłogą szumu $\max(\text{IQR/MAD}, \alpha|M|, \delta_{\min})$ oraz minimalnym `sample_count`.
   - **Jawne stany baseline'u (obowiązkowe w UI i API):** `insufficient_data` | `learning` | `stable` | `degraded`.
   - **Ręczna rekalibracja (przycisk/akcja `apm.manage`):** pozwala operatorowi świadomie zresetować/przeliczyć normę po uruchomieniu nowego procesu biznesowego u klienta (chroni przed sytuacją, w której wykluczanie anomalii blokuje nauczenie się nowej, legalnej charakterystyki obciążenia).
   - **Rzadkie trasy B2B:** ocena na oknie `1h / 24h` + dedykowana lista **`lowSampleSlowTags`** (pojedyncze ciężkie skoki przy `n < 20`).

#### Etap 2 — MVP v1.1 (po backtestingu na danych zebranych przez v1.0): Sezonowy Double-MAD
1. **Dane źródłowe i siatka sezonowa:** Scalone **1-godzinne histogramy** (`apm_buckets_1h`, okno kroczące 14–28 dni) z 4-poziomowym fallbackiem cold-start (`dow × hour ± 1h` [168 slotów] → `is_weekend × hour ± 1h` [48 slotów] → `hour ± 1h` → `global`), mapowane ze znaczników UTC na skonfigurowaną strefę biznesową **`OM_APM_TIMEZONE`** (ochrona przed DST) lub tryb `multi_region_flat`.
2. **Odporna estymacja (Double-MAD — parametry startowe do kalibracji backtestingiem):**
   - Mediana historyczna: $M = \text{median}(X)$; osobne rozproszenie w dół/górę $\hat{\sigma}_{\pm} = 1.4826 \cdot \text{median}(\{|x_i - M|\})$ z podłogą szumu $\sigma_{\text{eff},\pm} = \max(\hat{\sigma}_\pm, \alpha|M|, \delta_{\min})$ (startowo: latencje $\alpha = 0.15, \delta_{\min} = 15\text{ ms}$; `cache_hit_ratio` $\delta_{\min} = 0.03$; `5xx` $\delta_{\min} = 0.005$; `apdex` $\delta_{\min} = 0.04$).
   - Bramka trwałości $K = 2\text{–}3$ kolejne buckety (`elevated`/`warning`/`critical` po progach kalibrowanych w backtestingu).
3. **Zabezpieczenia produkcyjne dla ERP (`H-4`):**
   - **Baseline Pollution Guard:** Integracja z modułem **`maintenance` w `@open-mercato/enterprise`** (okna prac serwisowych nie psują normy) + `Q98` Winsorization (z zachowaniem min. 75% próbek i możliwością świadomej rekalibracji).
   - **Ochrona przed „gotującą się żabą” (*Slow Creep*):** twardy sufit SLO (aktywny już od v1.0) + **90-dniowa kotwica dryfu** (`current_7d_median vs 90d_p25/median`) sygnalizująca pełzający rozrost tabel/indeksów bez porównywania wersji kodu.
   - **W przyszłości (Faza 2):** opcjonalne kalendarze biznesowe (zamknięcia miesiąca/kwartału, masowe fakturowanie, harmonogramy integracji).

---

## 6. Monitorowanie kluczowych kwerend (Key Queries)

### 6.1 Zweryfikowana specyfika stosu DB i wybór strategii
W Open Mercato cały ruch MikroORM v7 (`em.find*`), Kysely (`em.getKysely()`) i `HybridQueryEngine` przechodzi przez `pg.Pool` z `packages/shared/src/lib/db/mikro.ts:531-550`, przy czym **MikroORM v7 inlinuje literały bezpośrednio w SQL** (`sanitize-sql.ts:3-5`), co grozi wyciekiem PII.

**Werdykt (skorygowany po `R-02` i §8.1):**
- **MVP v1.0 (bez wymagań DBA):** Lekki hook aplikacji na `pg.Pool` (działa na każdym managed PG jak Railway/RDS/Neon i daje atrybucję do trasy/modułu/tenanta) z **ścisłym rozdziałem *Query Metrics* od *Slow Samples*** (brak zniekształcania *Total DB Time* przez asymetryczny sampling).
- **MVP v1.1:** Opcjonalny, fail-soft poller **`pg_stat_statements`** (dostarcza metryki server-side: `shared_blks_hit/read`, planning/execution time, I/O, komplementarne do czasu widzianego przez klienta) oraz detektor ***Potential N+1 / Repeated Queries***.
- **Faza 2:** Bezpieczny **On-Demand `EXPLAIN`** na dedykowanej roli DB.

### 6.2 Krytyczne poprawki bezpieczeństwa, wydajności i poprawności statystycznej (`C-1`, `H-1`, `R-02`)

1. **Jedna bezpieczna instalacja na `pg.Pool` (`attachPoolQueryObserver`):**
   - Instalowana w `mikro.ts:531-550` **przed** `configureDatabasePool` (Enterprise RLS `installTenantPoolBoundary` w `packages/enterprise/src/lib/rls/runtime/pool.ts:152` robi `Object.freeze(facade)`, a w L135-138 odrzuca też obiekty strumieniowe `'submit' in query`).
   - Wrapper `client.query` obsługuje wszystkie tryby `pg` (`Promise`, `callback`, `Submittable` poza RLS) bez ingerencji w obiekty przekazywane dalej.
   - Jawne wykluczenie z *Key Queries* i *Potential N+1* zapytań sterujących transakcją (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`) oraz **zapytań sesyjnych RLS** (`select set_config('app.current_tenant_id', ...)` z `pool.ts:38`).
   - W **v1.1** podpięcie także osobnych pul `search/di.ts:94` i `pgvector/index.ts:101` (z pominięciem `events/bridge.ts:88-95` `LISTEN/NOTIFY`).
   - Wszystkie zapytania samego APM do `OM_APM_DATABASE_URL` uruchamiane w `suppressTracing()` (`OTel`), aby wyeliminować rekurencyjną samo-instrumentację.
2. **Zoptymalizowany tokenizer `sanitizeSqlStatement()` i pozostałe wymagania APM (`H-1`, §8.3):**
   - **Zweryfikowany fakt (zaktualizowany po PR `#12105` / `#12093`):** Główny bloker wydajnościowy został już rozwiązany na `main`! `packages/telemetry/src/provider/sanitize-sql.ts` korzysta teraz z **liniowych sticky `/y` regexów** (zero `text.slice` w pętli), obsługuje `U&'...'` + `UESCAPE`, `'...'`, `E'...'`, `$$...$$`, `$tag$...$tag$`, zagnieżdżone komentarze `/* /* */ */`, JSON/tablice, fail-closed (`undefined` → `'[redacted]'`) oraz opcję **`collapseInLists: true`** (`IN (?, ?, ...)` → `IN (?)` w jednym przebiegu).
   - **Co nadal pozostaje na Krok 0 (PoC) dla APM:** (a) przeniesienie/udostępnienie funkcji w `@open-mercato/shared/lib/db/sql-sanitize.ts` (z re-exportem w `@open-mercato/telemetry`), aby APM działał bez ładowania pakietu telemetry, (b) dołożenie zwijania `ANY(ARRAY[?])` / `VALUES (?)` oraz twardego limitu skanowania `64 KB` z bezpiecznym cięciem **między tokenami** (preview `1024 B` obcinany dopiero **po** kanonizacji), (c) testy fuzzingowe i benchmark PoC pod kątem 100% fingerprintingu.
   - **Brak bezużytecznego LRU po `rawSqlPrefix`:** skoro MikroORM v7 wstawia UUID w prefiksie SQL, LRU po surowym SQL ma ~0% trafień; cache LRU ma sens wyłącznie dla sparametryzowanych zapytań Kysely (`$1`).
3. **Eliminacja błędu próbkowania *Total DB Time* (`R-02`):**
   - **Poprzedni projekt był błędny statystycznie:** 100% kanonizacji dla `>= 50 ms` + `10%` dla reszty zaniżało w rankingu *Total DB Time* częste, szybkie zapytania (`10 000 × 10 ms = 100 s` wyglądało jak `~10 s`, identycznie do `100 × 100 ms = 10 s`).
   - **Nowa polityka (walidowana w Kroku 0 PoC):**
     1. **Rozdział 4 strumieni:** *Query Metrics* (liczniki, histogramy, fingerprinty) ≠ *Query Samples* (próbki diagnostyczne) ≠ *Slow Query Events* (`>= 50 ms`) ≠ *DB Server Stats* (`pg_stat_statements` w v1.1).
     2. **Preferowane (sprawdzane w PoC):** **100% fingerprinting** zoptymalizowanym skanerem liniowym (z limitem 64 KB i bezpiecznym obcięciem) — całkowicie eliminuje błąd estymacji!
     3. **Fallback (tylko jeśli PoC wykaże przekroczenie budżetu CPU na 100%):** estymator ważony Horvitza–Thompsona — kwerendy `< 50 ms` próbkowane z prawdopodobieństwem `p` (np. `10%`) wliczane z wagą **`1/p` (`10×`)** do estymacji *Total DB Time* i *Call Count*, kwerendy `>= 50 ms` z wagą `1×`, a kolumna w UI jawnie oznaczona jako **„Estymowany Total DB Time (próbkowany)”**.
4. **MVP v1.1 — *Potential N+1 / Repeated Queries* i opcjonalny `pg_stat_statements`:**
   - **Detektor *Potential N+1 / Repeated Queries*:** zlicza powtórzenia `fingerprint` w pojedynczym `ApmRequestTraceContext` (`repeatCount >= 5` i `>= 20 ms`, lub `>= 15`; osobna klasa `batch_opportunity` dla `INSERT`/`UPDATE`). W UI nazywamy go ostrożnie ***Potential N+1 / Repeated Queries*** (nie kategorycznym błędem — importy i przetwarzanie wsadowe mogą legalnie powtarzać zapytania).
   - **Opcjonalny poller `pg_stat_statements` (przesunięty z Fazy 2 do v1.1):** wyłącznie fail-soft, **nigdy `pg_stat_statements_reset()`**. Ponieważ w PostgreSQL `queryid` może zostać zdeallokowany po przekroczeniu `pg_stat_statements.max`, a liczniki zerują się po restarcie/resecie, poller śledzi `pg_stat_statements_info.stats_reset` oraz wykrywa spadki liczników (`curr < prev` → traktuj jako reset/nowy wpis, nigdy ujemna delta!).
5. **Faza 2 — Bezpieczny On-Demand `EXPLAIN` (§12.3):**
   - Ręczna akcja `apm.explain` (audytowana w `accessLogService`) — **nigdy `auto_explain`**, wyłącznie na **zapisanych i zwalidowanych szablonach `SELECT`** (nigdy dowolny SQL wpisany z panelu!), **bez `ANALYZE`** (`EXPLAIN (FORMAT JSON, COSTS true, VERBOSE false)`), wykonywana przez **dedykowaną rolę DB o minimalnych uprawnieniach** w `BEGIN READ ONLY` z `statement_timeout = '2000ms'`, `lock_timeout = '500ms'` oraz jawną kontrolą kontekstu `OM_TENANT_RLS`.

---

## 7. Publiczne Developer Measurement Points API (`@open-mercato/shared/lib/telemetry/checkpoints`)

API musi służyć zarówno developerom **Core/Enterprise**, jak i developerom klientów/agencji w **standalone apps**, przy zachowaniu `BACKWARD_COMPATIBILITY.md` (czysto addytywne w OSS, zero zależności OSS → Enterprise).

### 7.1 Kontrakt i ergonomia (`H-3`, `H-6`, `R-08`)

- **Kanoniczny import:** `@open-mercato/shared/lib/telemetry/checkpoints` (plus re-export w `@open-mercato/telemetry`).
- **Główne API — *minimal-allocation fast path*:** **`measureCheckpoint(checkpoint, fn, options?)`** (obsługuje funkcje sync bez opakowywania w `Promise`; jest *zero-alloc* wyłącznie w ścieżce NOOP przy wyłączonym APM/OTel, bez tworzenia closure/opcji inline; w trybie aktywnym koszt alokacji mierzony empirycznie w PoC).
- **Ostrzeżenie o `using` / `[Symbol.dispose]` (`H-6`):** `scripts/build-package.mjs:104` kompiluje pakiety przez `esbuild` z **`target: 'node18'`**, co zamienia `using span = startPerfSpan(...)` w helper `__using` + alokację `_stack = []` + `try/catch/finally` na każdym wywołaniu! Dlatego `startPerfSpan()` ma być API drugorzędnym (`try/finally`), a `measureCheckpoint()` jest głównym zalecanym API.
- **Zestaw funkcji:** `defineCheckpoint(...)`, `registerCheckpointDefinitions(...)`, `measureCheckpoint(...)`, `startPerfSpan(...)`, `incrementCheckpointCounter(...)`, `recordCheckpointGauge(...)`.
- **Odroczenie `checkpoints.ts` w `yarn generate` do Fazy 2 (`H-6`):** W `BACKWARD_COMPATIBILITY.md` §1 pliki auto-discovery są `FROZEN` od momentu publikacji. W **MVP v1.0** definicje rejestrujemy programowo (w `di.ts` lub bezpośrednio), aby przetestować ergonomię zanim zamrozimy nowy plik konwencyjny `checkpoints.ts`.

### 7.2 Strażniki kardynalności, polityka allowlist PII i brak podwójnego zliczania (`H-3`, `R-06`)

1. **Budżet łącznych kombinacji per `CheckpointId` (nie per pojedynczy tag!):**
   - **MVP v1.0:** maks. **1 tag × 16 wartości** (twardy sufit **24 kombinacje** na `CheckpointId`; nadmiar → `__other__`).
   - **MVP v1.1:** maks. 2 tagi w ramach wspólnego sufitu **32 kombinacje** na `CheckpointId`.
2. **Domyślnie zamknięta allowlista PII (zarówno dla metryk, JAK I `spanAttributes` — `R-06`):**
   - W dużym CRM/ERP czarna lista (`SECRET_KEY_RE` + regex UUID/email) nie wyłapie nazw klientów, numerów faktur, nazw projektów czy kwot kontraktów.
   - Dlatego **domyślnie obowiązują zamknięte listy dozwolonych kluczy (`allowedTags`) i — gdzie możliwe — zamknięte listy dozwolonych wartości (`allowedValues` / enum / boolean / predefiniowany bucket liczbowy)** zarówno dla metryk, **jak i dla `spanAttributes` w próbkach slow**.
   - Niezadeklarowane klucze tagów/atrybutów są **domyślnie odrzucane** (z inkrementacją licznika diagnostycznego `dropped_attributes`), a czarna lista `SECRET_KEY_RE` i filtr regex (UUID/email/tokeny → `__redacted__`) działają wyłącznie jako **druga warstwa *defense-in-depth***.
3. **Walidacja `O(1)` w hot path:** Zwalidowane `CheckpointId` (`^[a-z][a-z0-9_]{1,31}(\.[a-z][a-z0-9_]{1,47}){1,3}$`, maks. 500 ID per proces) keszowane w `Set<string>`, by unikać regexów na gorącej ścieżce.
4. **Jedna bramka bez double-counting:** Wywołanie `measureCheckpoint()` emituje raz przez wspólny `TelemetryRuntime` (który przekazuje zdarzenie do `ApmSink` i — jeśli aktywne — do `OtlpProvider` bez wtórnego fan-outu). Checkpointy są prezentowane w dedykowanej sekcji *Dev Checkpoints* jako czasy inkluzywne.

---

## 8. Architektura systemu, Pluggable Storage Drivers (POZA główną bazą) i niski narzut

### 8.1 Porównanie wariantów architektury ingestion (z korektą `R-04` i `R-08`)

> **Uwaga epistemologiczna (`R-08`):** Wartości „Szacowany narzut CPU” w poniższej tabeli są **hipotezami projektowymi do weryfikacji w Kroku 0 (PoC)**, a nie zmierzonymi faktami — nie mogą same przesądzać o wyborze bez testu A/B (w 4 trybach: `off`, `OTel-only`, `APM-only`, `OTel+APM`).

| Wariant | Zasada działania | Hipoteza narzutu CPU (do PoC) | Zewnętrzne zależności | Wybór |
|---|---|---|---|---|
| **A: Sam in-process pre-agregator + driver** | Agregacja w RAM + async flush do `ApmSink`, osobny model kontekstu. | Bardzo niski (~0.3–0.8%?) | Brak (tylko cel storage) | Odrzucony — rozjeżdża semantykę z OTel / `#9347` (`R-04`) |
| **B: Pełny `NodeSDK` OTel z lokalnym procesorem** | Zawsze uruchamia `@opentelemetry/sdk-node`. | Wyższy (~2–5%+?) | Ciężki graf 19 pakietów `@opentelemetry/*` (`#10038`) | Zbyt ciężki jako wymóg dla wbudowanego APM |
| **C: Sidecar OTel Collector + UI jako Query Proxy** | Aplikacja wysyła OTLP do sidecara, UI odpytuje TSDB. | Średni (~1.5–3%?) | Wymusza zewnętrzny stack (Collector + TSDB) | Wysoki próg wejścia dla klientów |
| **D (Rekomendowany): Hybrydowy o jednej semantyce OTel** | **Jeden** wielo-obserwatorowy `TelemetryRuntime` (wspólne nazwy OTel SemConv i W3C `traceId`/`spanId`, bez wymuszania `@opentelemetry/sdk-node`) + lekki pre-agregator w RAM → wymienny `ApmStorageDriver` + opcjonalny równoległy fan-out OTLP. | **Niski (cel PoC: ≤ +2% CPU i ≤ +2% p95)** | **Brak zewnętrznego stacka observability** w trybie domyślnym; pełna spójność z `#9347` gdy włączony OTLP | **WYBRANY** |

```mermaid
flowchart LR
    subgraph App["Proces Open Mercato (Web Pod / Worker / CLI)"]
        direction TB
        HP["Jedna warstwa instrumentacji: route.ts / CommandBus / CacheService / attachPoolQueryObserver / Queue / measureCheckpoint"]
        RT["Multi-Observer TelemetryRuntime + ApmRequestTraceContext (ALS na globalThis, jeden W3C traceId/spanId)"]
        AGG["Double-Buffered Pre-Aggregator w RAM (1m okna, Uint32Array, limit <= 16-32 MB): Installation + Tenant Health + App Diagnostics"]
        TAIL["Tail Sampler (slow / 5xx) + Completeness Counters (dropped / overflow)"]
        CB["Fail-Open Circuit Breaker + Flusher 1x/min (graceful SIGTERM flush)"]
        OTEL["Opcjonalnie: OTLP Fan-Out (gdy TELEMETRY_BACKEND=otlp, ten sam W3C traceId)"]

        HP -->|O(1) zero await| RT
        RT --> AGG
        RT --> TAIL
        RT -.->|ten sam event| OTEL
        AGG -->|swap 1x/min| CB
        TAIL --> CB
    end

    subgraph External["Zewnętrzny Magazyn APM (POZA główną bazą aplikacji)"]
        PG[("MVP v1.0: Dedykowany Postgres<br/>OM_APM_DATABASE_URL<br/>(Guard L1 hard + L2 defense-in-depth)<br/>1m -> 5m -> 1h (advisory lock + watermark)")]
        EXT[("v1.1 / Faza 2: TimescaleDB / dev-SQLite /<br/>ClickHouse / Prometheus + Tempo (#9347)")]
    end

    subgraph Admin["Panel Admina (Superadmin only + accessLogService audit)"]
        UI["Settings -> System -> Performance Monitoring<br/>(/api/apm/* -> ApmQueryStore)"]
    end

    CB -->|suppressTracing() + batch INSERT, timeout 3s| PG
    CB -.->|pluggable ApmStorageDriver| EXT
    OTEL -.->|OTLP| EXT
    UI -->|agregacja histogramów + Tenant Health + completeness| PG
    UI -.-> EXT
```

### 8.2 Porównanie wymiennych sterowników magazynu (`ApmStorageDriver` — wszystkie poza główną DB)

| Backend (poza główną bazą aplikacji) | Zapis wielopodowy & Percentyle | Baseline, Tenant Health & Key Queries | Próg operacyjny i gotowość K8s | Decyzja etapowania |
|---|---|---|---|---|
| **1. Dedykowany PostgreSQL (natywne partycje dzienne PG 15+)** | Pełne — addytywne wektory histogramów `int4[]` sumowane w SQL. | **Tak** — 1m/5m/1h rollupy + `apm_tenant_health` + znormalizowane SQL + *slow samples*; retencja via `DROP TABLE` partycji. | **Najniższy próg wejścia** dla klientów Enterprise; pełne K8s/multi-pod (znana technologia, bez zewnętrznego stacka observability). | **MVP v1.0 (Jedyny driver produkcyjny)** |
| **2. TimescaleDB** *(rozszerzenie na dedykowanym PG)* | Jak wyżej, z szybszą kompresją i `add_retention_policy`. | Jak wyżej, mniejszy narzut utrzymania partycji. | Wymaga obrazu/usługi z TimescaleDB. | **MVP v1.1** (auto-detekcja w driverze `postgres`) |
| **3. Embedded SQLite / DuckDB** | **Nie** — rozproszenie danych między replikami, lock/korupcja na NFS. | Tylko lokalny single-node. | Zerowy próg dla dev/demo; **zakaz w multi-pod prod**. | **MVP v1.1 (DEV / Eval ONLY)** |
| **4. ClickHouse** | Znakomite (`AggregatingMergeTree` / TDigest). | Idealne dla ogromnego ruchu, wysokiej kardynalności i długiej retencji. | Osobny klaster ClickHouse (wyższy koszt utrzymania). | **Faza 2 (High-Scale)** |
| **5. Prometheus / VictoriaMetrics (+ Tempo)** | Znakomite (`histogram_quantile`). | Dobre do metryk, **brak tekstów SQL/śladów bez Tempo**. | Świetna synergia z Issue **`#9347` (Grafana Bundle)**. | **Faza 2 (Observability Bundle `#9347`)** |
| **6. Redis / Valkey Ring-Buffer** | Ograniczone. | **Nie** — zbyt drogi RAM na 14–90 dni historii baseline. | Tylko jako bufor przejściowy, nie magazyn główny. | **Odrzucony jako magazyn główny** |

### 8.3 Skorygowany 3-warstwowy model zapisu PG, spójne szacunki storage i kontrakt idempotencji (`C-3`, `R-05`, `R-08`)

Challenger Gate (`C-3`) wykazał, że pierwotna propozycja zapisu 1-minutowych bucketów per `instance_id` z flushem co 15 s i retencją 14 dni przy 20 podach (500 tras + 500 SQL) wygenerowałaby **28,8 mln wierszy/dobę, 86,4 mln martwych krotek/dobę i ~181 GB w 14 dni**. Oszczędność w modelu 3-warstwowym wynika z **trzech rozdzielonych czynników** (`R-08`): (1) **4× mniej operacji zapisu** przez przejście z flusha co 15 s na 1 czysty `INSERT` zamkniętej minuty (eliminacja MVCC bloat z `ON CONFLICT DO UPDATE`), (2) **7× krótsza retencja** tabeli per-pod `1m` (48h zamiast 14d), oraz (3) **usunięcie wymiaru `instance_id`** w klastrowych tabelach `5m` i `1h`:

1. **Warstwa `apm_buckets_1m` (per `instance_id`, retencja 24–48h):** Pody agregują ruch przez **pełną minutę** w podwójnym buforze RAM i wykonują **jeden czysty `INSERT`** zamkniętego 1-minutowego bucketu (przy 20 podach @30% aktywnych wymiarów to `~7,8 GB` za 48h).
2. **Warstwa `apm_buckets_5m` (klastrowa, BEZ `instance_id`, retencja 14–30 dni):** Cykliczny rollup sumuje wektory histogramów i liczniki SLO/Apdex ze wszystkich podów do **`~288 tys. wierszy/dobę`** (`~4,03 mln` wierszy / `~1,8 GB` za 14 dni przy `~446 B/wiersz` z indeksami, niezależnie od liczby podów).
3. **Warstwa `apm_buckets_1h` (klastrowa, retencja 60–90 dni):** Maks. **`~24 tys. wierszy/dobę`** (`~2,16 mln` wierszy za 90 dni). **Korekta rachunkowa (`R-08`):** przy tym samym wektorze `int4[]` i narzucie krotki/indeksów PG (`~350–450 B/wiersz`), realny rozmiar 90 dni `1h` to **`~0,75–1,0 GB`** (nie pierwotnie szacowane `0,3 GB`).
4. **Warstwa `apm_tenant_health_5m` / `1h` (`R-03`):** Osobna lekka tabela bez wymiarów endpoint/SQL: dla 1000 aktywnych tenantów to maks. `~288 tys.` wierszy/dobę w `5m` (`~1,2–1,5 GB` za 14 dni) — dla typowej instalacji Enterprise (5–50 tenantów) to **poniżej `80 MB` za 14 dni**.
- *(Osobny, maleńki strumień co 10 s obsługuje bieżące próbki saturacji oraz tail-sampled incydenty).*

#### Kontrakt idempotencji, late-arriving data i kompletności danych (`R-05` — obowiązkowy przed implementacją)
- **Idempotencja zapisu `1m`:** Unikalny klucz `(bucket_ts, instance_id, series_id)` + **`INSERT ... ON CONFLICT DO NOTHING`** dla zamkniętego bucketu (powtórka po timeoutcie sieciowym nigdy nie podwoi liczników).
- **Graceful shutdown (`SIGTERM`/`SIGINT`):** Przy zamykaniu poda/workera flusher zapisuje bieżącą częściową minutę pod kluczem `(bucket_ts, instance_id, series_id)` ze znacznikiem `partial = true` (a po starcie nowego poda `instance_id` jest nowe, więc brak kolizji klucza).
- **Współbieżność rollupu `5m`/`1h` i late-arriving data / clock skew:**
  - Zadanie rollupu bierze **`pg_try_advisory_lock`** (wielokrotne workery nigdy nie ścigają się na tym samym oknie).
  - Rollup stosuje **opóźniony watermark** (`now - 90..120 s`), aby dać czas podom z poślizgiem sieciowym lub clock skew na dosłanie zamkniętej minuty.
  - Zamiast przyrostowego dodawania (`+=`), rollup wykonuje **idempotentne pełne przeliczenie okna** (`INSERT ... ON CONFLICT DO UPDATE SET` sumujące wszystkie wiersze `1m` z przesuwnego okna `[now - 15m, now - 2m]`) — spóźniony pod po prostu koryguje wynik w kolejnym przebiegu bez duplikacji!
- **Telemetry Completeness (P0):** Każdy proces zapisuje liczniki **`apm_dropped_events`**, **`apm_flush_failures`**, **`apm_circuit_breaker_open_seconds`** i **`apm_cardinality_overflow_hits`**. UI wyświetla jawny status kompletności danych na wykresach, dzięki czemu operator odróżnia *„brak ruchu”* od *„utraty telemetrii”*.

### 8.4 Dwupoziomowy guard przeciwko „Same-DB” (`C-4`, `R-13`)

`@open-mercato/enterprise-apm-driver-postgres` wdraża **dwupoziomowy guard bez wymagania uprawnień superusera**:
1. **Poziom 1 — Ta sama baza logiczna (`same_as_app_database` → TWARDY BLOK bez obejścia):** porównanie krotki `(current_database(), oid z pg_database)` + weryfikacja braku tabel rdzenia aplikacji (`mikro_orm_migrations`, `tenants`, `users`) oraz opcjonalny test sesji — deterministycznie blokuje zapis do głównej bazy danych.
2. **Poziom 2 — Osobna baza logiczna na tym samym klastrze PG (`same_pg_cluster_shared_resources` — *best-effort defense-in-depth*, `R-13`):** porównanie `pg_postmaster_start_time()`, `version()` oraz `inet_server_addr`/`port`. **Zastrzeżenie (`R-13`):** w środowiskach z PgBouncerem (zalecanym w `production-readiness.mdx:93,159` i `agent-orchestration-scaling.mdx:70,108`), failoverem HA, read-replikami lub zarządzanym PG (Railway/RDS/Cloud SQL) sygnał ten nie stanowi absolutnego dowodu fizycznej izolacji sprzętowej i pełni rolę **dodatkowego zabezpieczenia (*defense-in-depth*)**. W `dev` emituje ostrzeżenie i żółty banner; w **`NODE_ENV === 'production'` domyślnie blokuje start** z jawnym opt-in `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`.

### 8.5 Wielowymiarowy budżet narzutu (kryteria PoC) i odporność (`R-08`)

Sam limit `< 1–2% CPU` nie wystarcza. **Krok 0 (PoC)** na harnessie `performance-testing` musi przejść pełną macierz akceptacji (proponowane budżety inżynierskie dla OM) przy porównaniu **4 konfiguracji** (`APM off + OTel off` | `OTel-only` | `APM-only` | `OTel + APM`):

| Kryterium akceptacji PoC | Cel inżynierski |
|---|---|
| **Dodatkowe CPU na operację** | `<= +2%` |
| **HTTP `p95` latency delta** | `<= +2%` |
| **HTTP `p99` latency delta** | `<= +5%` |
| **Throughput przy stałych zasobach** | `>= 98%` baseline'u |
| **Dodatkowy RAM procesu** | `<= +32 MB` (twardy limit bufora: `500` tras + `500` SQL + `200` checkpointów + `500–1000` aktywnych tenantów → `__overflow__`) |
| **Błędy HTTP wywołane przez APM** | `0` |
| **Awaria / niedostępność storage APM** | `Fail-open` (circuit breaker: 3 błędy/timeouty `3000 ms` → open `30–300 s`, zwalnianie buforów bez OOM i bez HTTP 500) |
| **APM wyłączone (`OM_APM_ENABLED=false`)** | Pomijalny narzut (zero alokacji na NOOP) |

Dodatkowo PoC musi przetestować **obciążenia brzegowe**: masowe importy, tysiące szybkich zapytań SQL (test 100% vs `1/p`-ważonego fingerprintingu), duże `IN (5000)`, wysoką współbieżność (test kosztu interval union dla `R-01`), burst błędów oraz kilkugodzinny soak test z symulowaną awarią bazy APM.

---

## 9. Opcjonalność, granica OSS ↔ Enterprise, bezpieczeństwo i Multi-Tenancy

### 9.1 Podział pakietów i bramki opcjonalności
- **OSS (`@open-mercato/shared`, `@open-mercato/cache`, `@open-mercato/queue-provider-kit`, `@open-mercato/telemetry`, `@open-mercato/cli`):**
  - Addytywny multi-observer `TelemetryRuntime` (ze wspólnym W3C `traceId`), izolowany `ApmRequestTraceContext` (ALS na `globalThis`), zoptymalizowany `sanitizeSqlStatement()` w `shared`, `checkpoints.ts` (Dev API z allowlistą), kontrakt `lib/apm/driver.ts` (wzorzec `kms-driver.ts`), liczniki/latencja/fallback w `createTenantAwareWrapper()`, lekka instrumentacja `CommandBus.execute()`, opcjonalne `tenantId` w `QueuedJob.metadata`, generator CLI `apm-drivers.ts`. **Zero zależności od `@open-mercato/enterprise` i zero zależności `@opentelemetry/*` w `shared`.**
- **Enterprise (`@open-mercato/enterprise/modules/apm`, `@open-mercato/enterprise-apm-kit`, `@open-mercato/enterprise-apm-driver-postgres`):**
  - Cały silnik pre-agregacji, obliczanie SLO/baseline'u, API `/api/apm/*`, panel UI, zero encji w głównej bazie (`brak katalogu data/`).
- **Włączanie i 3 punkty bootstrapu (`H-2`):**
  - Bramka modułu `OM_ENABLE_ENTERPRISE_MODULES_APM=false` (opt-in w `apps/mercato/src/modules.ts` nawet przy `OM_ENABLE_ENTERPRISE_MODULES=true`) + kill switch `OM_APM_ENABLED=false` + przełącznik `pauseCollection` w panelu.
  - Lekki bootstrap w **3 miejscach** (`apps/mercato/src/instrumentation.ts` + `packages/create-app/template`, `packages/queue/src/worker/runner.ts` z flush przed `SIGTERM`, `packages/cli/src/bin.ts`) — **niezależnie** od `TELEMETRY_BACKEND`, bez ładowania ciężkiego `@opentelemetry/*` (`#10038`) w trybie APM-only i bez blokowania `register()` przez synchroniczny `await probe()`.

### 9.2 Bezpieczeństwo, RBAC, Audyt, RODO i izolacja od Phone-Home (`R-06`, §12.2)
- **RBAC (wzorzec `database_usage`):** `apm.view`, `apm.manage` (`dependsOn: ['apm.view']`), weryfikowane przez `isLiveInstallationSuperAdmin(em, auth)` (nigdy `requireRoles`, odrzucenie tokenów delegowanych), nagłówek `Cache-Control: private, no-store`, `404` gdy wyłączone. Poświadczenia `OM_APM_DATABASE_URL` wyłącznie w env/sekretach, maskowane przez `redactSettings()`, połączenie do bazy APM wymagające TLS w produkcji oraz rozdzielone minimalne role DB (writer / reader / osobna rola `explain` w Fazie 2).
- **Audyt dostępu do próbek diagnostycznych (`R-06`):** Zgodnie z już jednolitym wzorcem OM (`database_usage` po **PR `#12123` / `#12098`**, `agent_orchestrator/lib/trace/contentArtifactAccess.ts:83-110` oraz `configs/lib/queue-job-inspector.ts:187-208`), każdy odczyt próbek *slow/error* z `tenantId` oraz każde uruchomienie `EXPLAIN` musi zapisywać wpis w **`accessLogService`**.
- **Polityka danych i retencja RODO:** UUID `tenantId` jest daną pseudonimizowaną (nie anonimową). Stosujemy zróżnicowaną retencję zależną od klasy sygnału (krótka retencja próbek diagnostycznych: **7–14 dni**; zagregowane metryki 14–90 dni) oraz wymagamy metody **`deleteTenantSamples(tenantId)`** w kontrakcie `ApmStorageDriver` (istotne, bo `data_exit` realizuje wyłącznie eksport Art. 20, a `data_erasure` Art. 17 jest wciąż spec-only).
- **Izolacja od Phone-Home (`#2501`/`#2502`):** Żadne dane APM, SQL, trasy ani statystyki nie trafiają do przyszłego `@open-mercato/telemetry-client`. Jedynym śladem może być obecność `'apm'` w `enabledModules[]`.

### 9.3 Czteropoziomowy model Multi-Tenancy: Superadmin UI + Tenant Health (`M-1`, `R-03`)

Poprzednia wersja raportu stawiała fałszywą dychotomię między pełnym iloczynem `tenant × endpoint × SQL` (`~4 mln serii`) a całkowitym brakiem metryk czasowych per tenant (co przy 500 tenantach czyniłoby 8-sekundową degradację jednego klienta z 1% ruchu całkowicie niewidoczną w globalnym `p95 = 200 ms`, a dziś w OM ani `database_usage`, ani `module-telemetry` nie dają widoku per-tenant).

**Przyjęty 4-poziomowy model obserwowalności (dostarczający Tenant Health przy `333×` mniejszej kardynalności niż pełny iloczyn):**

| Poziom | Zakres metryk | Wymiary / Kardynalność | Retencja & Dostęp |
|---|---|---|---|
| **1. Installation Health** | CPU, RAM, event loop, DB pool, globalne RED/SLO, kolejki, completeness | Bez `tenantId` (pełna agregacja) | `1m` (48h) / `5m` (14–30d) / `1h` (60–90d) · Superadmin |
| **2. Tenant Health (`apm_tenant_health`)** | `request_count`, `5xx_count`, `409_lock/biz`, histogram latencji HTTP, `db_time`, `query_count`, `queue_jobs`, `queue_duration` | **`tenantId` BEZ endpointu i BEZ SQL** — `O(T)` (limit bufora np. `500–1000` aktywnych tenantów → `__other__`; np. 1000 tenantów = `~1000` wierszy/bucket zamiast `4 mln`) | `5m` (14d) / `1h` (60d) · Superadmin; sterowane `OM_APM_TENANT_ATTRIBUTION` |
| **3. Application Diagnostics** | Endpointy, `CommandBus` commands, moduły, SQL fingerprints, checkpoints | Bez `tenantId` (kontrolowana kardynalność) | `1m` / `5m` / `1h` · Superadmin |
| **4. Deep Diagnostics** | Slow queries, error samples, waterfall (v1.1), opcjonalny UUID `tenantId` | Próbkowane · audyt odczytu w `accessLogService` | Krótka retencja (`7–14d`) + `deleteTenantSamples(tenantId)` · Superadmin |

- **Kontrola prywatności i instalacji 1-tenantowych:** Flaga **`OM_APM_TENANT_ATTRIBUTION = off | samples | health`** (w instalacjach multi-tenant domyślnie `health`, w instalacjach ściśle regulowanych łatwy opt-out `off`; dla instalacji 1-tenantowych sekcja `Tenant Health` ukrywa się automatycznie w UI).
- **Ważny wymóg implementacyjny w OM (kolejki):** Ponieważ `enqueue()` w `@open-mercato/queue` nie przechwytuje dziś `tenantId` z ALS, atrybucja zadań w kolejce do *Tenant Health* wymaga dopisania opcjonalnego przechwytywania `tenantId` do `QueuedJob.metadata` (z fallbackiem do istniejącego ekstraktora z payloadu w `queue-provider-kit/src/introspection.ts:104-122` lub kategorii `__system__`).
- **Etapowanie:**
  - **MVP v1.0:** Panel wyłącznie dla **superadmina** + lekka rodzina **`Tenant Health`** (tabela/ranking najgorszych tenantów wg `p95`, `5xx %`, `DB time`, `queue jobs` i progów SLO — **bez** liczenia osobnego baseline'u Double-MAD na małych tenantach).
  - **MVP v1.1:** **Dwa niezależne szkice *Space-Saving Top-K (K=20)*** dla szybkiego wykrywania *Noisy Neighbors* (osobno wg `API/DB Time` i wg `5xx Errors`) oraz korelacja z próbkami slow.
  - **Faza 2:** Opcjonalne przypięcie VIP tenantów (`APM_PINNED_TENANT_IDS`) oraz ewentualny kontrolowany podgląd dla administratorów tenantów (po decyzji produktowej).

---

## 10. Koncepcja UX Panelu Administracyjnego (`Settings → System → Performance Monitoring`)

Zgodnie z `.ai/ui-backend-components.md` i `.ai/ds-rules.md` panel powstaje w dziale `Settings → System` na gotowych komponentach `@open-mercato/ui` (`Page`, `KpiCard`, `LineChart`, `BarChart`, `Sparkline`, `TopNTable`, `DataTable`, `DetailFieldsSection`, `CrudForm`, tokeny `CHART_COLORS`, brak surowych kolorów statusów, pełne i18n).

- **Korekta z Challenger Gate (`M-3`):** Ponieważ `packages/ui/src/backend/charts/LineChartImpl.tsx:56-126` nie wspiera jeszcze wykresów pasmowych `[Band_low, Band_high]` ani skumulowanego `AreaChart`, w **MVP v1.0** pasmo normy/SLO rysujemy na istniejącym `LineChart` jako **linie odniesienia** (`p95`, `rolling_median`, `slo_ceiling`), a zestawienie **Wall-Clock vs Cumulative Operation Times** (nie fałszywe 100%-stacked `T_app`) za pomocą `BarChart` — bez blokowania startu na refaktor `@open-mercato/ui`.
- **Odchudzona architektura zakładek:**
  - **MVP v1.0 (4 zakładki):**
    1. **Overview & Tenant Health:** Banner **kompletności telemetrii** (jeśli wystąpiły dropy lub otwarty circuit breaker), `KpiCard` (SLO / Error Budget, Apdex, API `p50`/`p95`/`p99`/`avg` z `sample_count` i *low confidence*, `5xx %`, osobno `409 lock %` i `409 biz %`, **Shared App Cache** hit ratio + latencja/błędy/`fallback_active`), wykres latencji (wszystkie vs `2xx/3xx`) z linią SLO, rolling median i statusem `learning`/`stable` (+ przycisk rekalibracji), wykres **Wall-Clock vs Cumulative Operation Times**, karty `Runtime & PG Pool` (`eventloop` raw + `excess_delay`) oraz sekcja **Tenant Health** (dla instalacji > 1 tenanta).
    2. **Endpoints, Commands & Workers:** `SegmentedControl` (`HTTP API` | `Commands (CommandBus)` | `Queue Workers` — z osobnym `waiting` vs `delayed`, `retry`, `stalled`, `failed`), tabela z sortowaniem po *Total Time Impact*, `p50`/`p95`/`p99`/`avg` + `sample_count`, `409 lock`/`biz`, `5xx %`, SLO/Apdex + widok szczegółowy z `lowSampleSlowTags`.
    3. **Key Queries & Slow Samples:** Wyraźny rozdział na tabelę **Query Metrics** (odciski SQL bez PII wg *Total DB Time* — kompletne lub oznaczone jako estymowane `1/p`) oraz **Slow & Error Samples** (z opcjonalnym UUID tenanta, odczyt audytowany przez `accessLogService`).
    4. **Dev Checkpoints & Driver Health:** Auto-lista metryk z allowlistowanego `defineCheckpoint()` + status sterownika `probe()`, stan *circuit breakera*, metryki kompletności (`dropped_events`, `overflow`), test połączenia oraz konfiguracja progów SLO/Apdex i retencji.
  - **MVP v1.1 (6 zakładek):** Sezonowy **Double-MAD** (168 slotów + 90d kotwica dryfu + `maintenance`), osobny widok **Cache & Saturation** (8 warstw + KMS DEK cache + `pg_stat_statements`), **Slow Traces (Waterfall)**, **Noisy Neighbors (Top-K)**, odznaki ***Potential N+1 / Repeated Queries*** oraz **podstawowe alertowanie** (notyfikacje in-app + webhooks OM).
  - **Faza 2:** Zakładka **Frontend / Browser RUM**, On-Demand `EXPLAIN` (dedykowana rola DB + RLS) oraz głębokie linki `Open trace` do zewnętrznego Tempo/Grafany (`#9347`).

---

## 11. Podsumowanie Przeglądów: Challenger Gate i Zewnętrzne Architecture Review

### 11.1 Wewnętrzny Challenger Gate (`05-challenger-gate.md`, 16 znalezisk)

| Kategoria | Kluczowe ustalenia Challenger Gate włączone do niniejszego raportu |
|---|---|
| **CRITICAL (`C-1..C-5`)** | • `C-1`: Kolizja z zamrożonym `Object.freeze(facade)` Enterprise RLS (plus odrzucanie `'submit' in query` w `pool.ts:135-138`), fałszywe N+1 z `set_config`, rekurencyjna samo-instrumentacja OTLP (`suppressTracing()`), pominięte pule `search`/`pgvector`.<br>• `C-2`: `requestScopeSlots` przeniesione już na `globalThis` (**PR `#12122`**); pozostają: równoległe `Promise.allSettled` w `events/src/bus.ts:582` (**Issue `#12100`**), wyścig przy streamach `Response` i podwójne zliczanie `em.find()` wewnątrz `findWithDecryption`.<br>• `C-3`: Zapis 1m z flushem co 15s dałby przy 20 podach 181 GB w 14 dni i 19× MVCC bloat → przejście na **1 czysty `INSERT` zamkniętej minuty (24–48h) → 5m rollup klastrowy (14–30d) → 1h rollup (60–90d)**.<br>• `C-4`: Uodpornienie guarda `same_as_app_database` + detekcja współdzielonego klastra bez superusera.<br>• `C-5`: Etapowanie na realne **PoC → MVP v1.0 → v1.1 → Faza 2** + uzgodnienie sprzeczności między raportami cząstkowymi. |
| **HIGH (`H-1..H-6`)** | • `H-1`: `text.slice` i `collapseInLists` w `sanitize-sql.ts` już rozwiązane (**PR `#12105`**); pozostaje przeniesienie do `shared` + limit `64 KB` / cięcie między tokenami + brak LRU po `rawSqlPrefix`.<br>• `H-2`: Bootstrap w 3 miejscach (`instrumentation.ts`, `worker/runner.ts`, `cli/bin.ts`) niezależnie od `TELEMETRY_BACKEND`, bez ciężkiego `@opentelemetry/*` (`#10038`) i bez `await probe()` w `register()`.<br>• `H-3`: Eksplozja $32^3$ w Checkpoints API → budżet łącznych kombinacji na ID; brak podwójnego emitowania.<br>• `H-4`: 4 tryby awarii Double-MAD (DST, miesiąc ERP/święta, „Boiling Frog” +3%/tyg., rzadkie trasy B2B) i ich mitigacje.<br>• `H-5`: 5 lokalnych cache'y omijających `CacheService`, `null` w `split` (**Issue `#12099`**), `withDependencyFallback`, wykluczenie `has()`.<br>• `H-6`: `esbuild` w `build-package.mjs:104` kompiluje do `target: 'node18'` (koszt `[Symbol.dispose]`) + ryzyko wczesnego zamrożenia `checkpoints.ts` w `BACKWARD_COMPATIBILITY.md`. |
| **MEDIUM (`M-1..M-3`)** | • `M-1`: Dwa osobne szkice Space-Saving Top-K + opt-out `OM_APM_TENANT_ATTRIBUTION=off`.<br>• `M-2`: Rejestracja `401/403/429/503` w `route.ts` już wdrożona (**PR `#12109`**); pozostaje dodanie klas `409` do kontraktu bucketu APM.<br>• `M-3`: Ograniczenie `LineChartImpl.tsx` w `@open-mercato/ui` — obejście na `LineChart` + `BarChart` w MVP v1.0. |
| **STRATEGIC (`S-1..S-2`)** | • `S-1`: Spójne pozycjonowanie z Issue `#9347` i przyszłe wycofanie `newrelic@^14.3.9` (**Issue `#12102`**).<br>• `S-2`: **Obowiązkowa bramka PoC** na harnessie `performance-testing` przed pełną implementacją. |

### 11.2 Zewnętrzne Architecture Review (`R-01`–`R-16`) — wyniki weryfikacji w kodzie Open Mercato

| Kategoria | Zweryfikowane poprawki włączone w Rewizji v2 | Kluczowe adaptacje do realiów kodu Open Mercato |
|---|---|---|
| **CRITICAL (`R-01..R-02`)** | • **`R-01` (100% potwierdzone w kodzie OM):** usunięto błędny wzór `T_app = max(0, total - sum)` (w OM powszechne 5–6× `Promise.all` i `ORGANIZATION_ENRICHER_CONCURRENCY = 4`) → rozdział `Wall-Clock` vs `Cumulative` + test *interval union* w PoC.<br>• **`R-02` (100% potwierdzone):** rozdzielono *Query Metrics* od *Slow Samples*; test 100% fingerprintingu w PoC lub estymator ważony `1/p`. | PR **`#12105`** zoptymalizował już `sanitize-sql.ts` (sticky `/y`, `U&'...'`, `collapseInLists: true`) — w PoC pozostaje udostępnienie go w `shared`, limit `64 KB` z cięciem między tokenami i benchmark 100% fingerprintingu. |
| **HIGH (`R-03..R-08`)** | • **`R-03`:** dodano lekką rodzinę **`Tenant Health`** (`O(T)`, bez iloczynu z endpointem/SQL) + propagację `tenantId` w `QueuedJob.metadata`.<br>• **`R-04`:** ujednolicono semantykę OTel SemConv i jeden W3C `traceId` w `TelemetryRuntime`.<br>• **`R-05`:** dopisano pełny kontrakt idempotencji `1m`, `pg_try_advisory_lock`, opóźnionego watermarku, przeliczania okna `5m`/`1h` i **telemetry completeness**.<br>• **`R-06`:** allowlisty PII również dla `spanAttributes` + audyt odczytu przez `accessLogService` + `deleteTenantSamples(tenantId)`.<br>• **`R-07` (kod OM obalił założenie v1):** rozdzielono `409` na lock-conflict vs business/constraint (`factory.ts`, `wms`, `command-bus`) + konfigurowalne SLO/Apdex + oba histogramy (`all` i `2xx/3xx`).<br>• **`R-08`:** szacunki CPU oznaczone jako hipotezy, rozszerzona macierz PoC (4 tryby), korekta `1h` storage (`0,75–1,0 GB` zamiast `0,3 GB`), rozbicie redukcji zapisu, termin *minimal-allocation fast path*. | • **`R-04`:** Nie wymuszamy `@opentelemetry/sdk-node` (`shared` ma 0 deps OTel; 19 pakietów w `optionalDependencies` `telemetry` + `#10038`), lecz współdzielimy jeden `TelemetryRuntime` i W3C `traceId` z już działającymi `queue-provider-kit/src/tracing.ts` i `events/src/bridge.ts` (**PR `#12108`**).<br>• **`R-03`:** `enqueue()` nie propaguje dziś `tenantId` z ALS — wymaga rozszerzenia `QueuedJob.metadata`.<br>• **Cache (§13):** DI używa `createCacheService()`, a `withDependencyFallback` to binarny zatrzask (`0/1`), nie dynamiczny rate (`split` `null` vs `miss` → **Issue `#12099`**). |
| **MEDIUM (`R-09..R-14`)** | • **`R-09`:** kubełki dopasowane do SLO + osobne liczniki SLO + precyzyjny opis interpolacji percentyli.<br>• **`R-10`:** `sample_count` + *low confidence* w UI.<br>• **`R-11`:** w MVP v1.0 proste SLO + rolling median + stany baseline'u i rekalibracja; Double-MAD do v1.1 po backtestingu.<br>• **`R-12`:** rozdzielenie `waiting` od `delayed` (**PR `#12111`**) i licznik `om.queue.job.stalled` (**PR `#12104`**) są już na `main`; w APM dochodzą ciągłe metryki `wait_time`/`duration`/`retry_rate`/`exhausted`.<br>• **`R-13`:** Poziom 2 guarda PG oznaczony jako *best-effort defense-in-depth*.<br>• **`R-14`:** lekka instrumentacja `CommandBus.execute()` (464 komendy) + adnotacje wersji/konfiguracji (bez porównywania wydań). | • **`§8.1` / `§14`:** Opcjonalne `pg_stat_statements` (z obsługą `stats_reset`) i proste alerty (przez istniejące notyfikacje/webhooki OM) przesunięto z Fazy 2 do **v1.1** (nie do v1.0, by chronić `R-15`).<br>• **Event loop (§13):** surowe `nodejs.eventloop.delay.*` + osobne `om.nodejs.eventloop.excess_delay`. |
| **STRATEGIC (`R-15..R-16`)** | • **`R-15`:** odchudzono MVP v1.0 (wycięto Double-MAD do v1.1; priorytet: wiarygodność danych i fundamenty).<br>• **`R-16`:** zastąpiono mylące „Zero-Infra” pozycjonowaniem **Built-in / Self-contained APM** (*No external observability stack required*). | Realistyczny horyzont MVP v1.0 weryfikowany po Kroku 0 (PoC). |

### 11.3 Przygotowawcze poprawki zmergowane na `main` przed specyfikacją (2026-12-10)

W wyniku audytu kodu założono 14 issues (`#12089`–`#12102`), z czego **wszystkie 10 szybkich poprawek (`#12089`–`#12098`) zostało już wdrożonych na `main` (`d4dbfe88f6`)**, redukując zakres prac przed PoC/MVP:
- **Zmergowane (10/10):** `#12089` → PR `#12121` (`isLiveInstallationSuperAdmin` w `module-telemetry`), `#12090` → PR `#12122` (`requestScopeSlots` na `globalThis`), `#12091` → PR `#12106` (`errorReporters` jako `Set`), `#12092` → PR `#12107` (wyrównanie `runtime-metrics` do OTLP + `README.md`), `#12093` → PR `#12105` (liniowy `sanitizeSqlStatement` + `U&'...'` + `collapseInLists`), `#12094` → PR `#12111` (`agedWaiting` ≠ `agedDelayed`), `#12095` → PR `#12104` (`om.queue.job.stalled`), `#12096` → PR `#12109` (wczesne zwroty `401/403/429/503` w `route.ts`), `#12097` → PR `#12108` (W3C `traceparent` w `events/src/bridge.ts`), `#12098` → PR `#12123` (audyt `database_usage` w `accessLogService`).
- **Pozostałe otwarte decyzje (4 issues):** `#12099` (`cache` `'split'` `null` vs `miss`), `#12100` (izolacja i retry per subskrybent w `events/src/bus.ts`), `#12101` (kierunek dla `module-telemetry` `Math.max(p95)` / PID JSON), `#12102` (harmonogram deprecacji `newrelic@^14.3.9`).

---

## 12. Rekomendowana Mapa Drogowa i Otwarte Decyzje przed `om-spec-writing`

### 12.1 Mapa drogowa (Krok 0 PoC → MVP v1.0 → MVP v1.1 → Faza 2 → Out-of-Scope)

| Obszar | **Krok 0: PoC Architektury i Wydajności (5–10 dni)** | **MVP v1.0 (Fundamenty: Application & Tenant Health)** | **MVP v1.1 (Zaawansowana diagnostyka i alerty)** | **Faza 2 (Skala, `#9347`, RUM, Business Tx)** |
|---|---|---|---|---|
| **Fundament i izolacja** | Przeniesienie zoptymalizowanego `sanitizeSqlStatement` (`#12105`) do `shared` + limit `64 KB` (test 100% vs `1/p`), `attachPoolQueryObserver`, interval union vs cumulative breakdown, `createTenantAwareWrapper` counter, 1m bufor do osobnego PG; benchmark 4 trybów (`off`/`OTel`/`APM`/`both`) + soak test awarii. | Multi-observer `TelemetryRuntime` (`active`; `errorReporters` już gotowe po `#12106`) + `ApmRequestTraceContext` + bootstrap (`instrumentation.ts`, `worker/runner.ts`, `cli/bin.ts`, `create-app`), RBAC superadmina (`apm.view`, `apm.manage`), audyt próbek w `accessLogService`, **telemetry completeness**. | — | Pełna synergia z `#9347` (*Grafana Bundle*), per-subscriber spans w `events/bus.ts` (`#12100`; `events/bridge.ts` już gotowe po `#12108`), `apm.automation` (API/MCP). |
| **Storage poza główną DB** | Weryfikacja zapisu `1m`, ruchu WAL, idempotencji i rozmiaru wierszy na oddzielnej instancji PG. | **1 driver:** `@open-mercato/enterprise-apm-driver-postgres` (natywne partycje dzienne PG 15+), **1m → 5m → 1h** (`ON CONFLICT DO NOTHING`, `pg_try_advisory_lock`, opóźniony watermark + pełne przeliczanie okna), `deleteTenantSamples(tenantId)`, guard L1 (hard) + L2 (*defense-in-depth*). | Auto-detekcja **TimescaleDB** + opcjonalny **dev-only SQLite** (twardo single-node). | Drivery **ClickHouse** oraz **Prometheus / VictoriaMetrics + Tempo** (`#9347`). |
| **Instrumentacja i Kwerendy** | Empiryczny profil CPU, `p95`/`p99`, throughput, RAM (`<=32 MB`) przy dużych `IN(5000)`, wysokim `Promise.all` i burstach błędów. | HTTP (`409 lock` vs `409 biz`, oba histogramy `all`/`2xx`, konfigurowalne SLO; `401/403/429/503` już na `main` po `#12109`), **Wall-Clock vs Cumulative** (lub interval union), **`CommandBus`** (464 komendy), Shared App Cache (hit/latencja/błędy/invalidacje/`fallback_active`), `pg.Pool` Key Queries (100% lub `1/p`-ważone) + Slow Samples, Runtime/PG Pool (raw + `excess_delay`), Queue Workers (wykorzystanie `om.queue.job.stalled` `#12104` + rozdzielonego `waiting`/`delayed` `#12111` + dodanie `wait_time`/`duration`/`retry`). | 8 warstw breakdownu (`decryption`, `umes_enrichers`, `external_http`, `queue`), pule `search`/`pgvector`, ***Potential N+1 / Repeated Queries***, opcjonalny fail-soft poller **`pg_stat_statements`** (z obsługą `stats_reset`), KMS DEK cache metrics. | On-Demand `EXPLAIN` (dedykowana rola DB, zapisane szablony `SELECT`, `READ ONLY`, RLS), **Browser RUM Lane 1** na tym samym driverze, pełne Business Transaction Monitoring. |
| **Baseline, Tenanci, Dev API & Alerty** | Walidacja kosztu allowlisty w `measureCheckpoint()` i propagacji `tenantId` w `QueuedJob.metadata`. | **Progi SLO (error budget) + rolling median + stany (`learning`/`stable`) + rekalibracja** + `lowSampleSlowTags`; lekkie **`Tenant Health`** (`O(T)`, `OM_APM_TENANT_ATTRIBUTION`); `measureCheckpoint()` z **allowlistą PII** (metryki + `spanAttributes`, 1 tag × 16 wart.); adnotacje wersji/konfiguracji (diagnostycznie). | **Sezonowy Double-MAD** (168 slotów po backtestingu, `OM_APM_TIMEZONE`, okna `maintenance`, **90d kotwica dryfu**); 2 tagi (32 komb.); **2 szkice Space-Saving Top-K (K=20)**; **podstawowe alerty** (notyfikacje in-app + webhooks OM). | Auto-discovery `checkpoints.ts` w `yarn generate`, kalendarze biznesowe ERP, `APM_PINNED_TENANT_IDS` (VIP), ewentualny kontrolowany podgląd dla tenant-adminów. |
| **UI (`Settings → System`)** | — | **4 zakładki** na istniejącym `LineChart`/`BarChart`/`DataTable`/`KpiCard` (w tym `Tenant Health`, `sample_count`/`low confidence` i status kompletności). | **6 zakładek** (+ *Cache & Saturation*, *Slow Traces Waterfall*, *Noisy Neighbors*, alerty). | Zakładka *Frontend / Browser RUM*, eksport raportów, linki Tempo/Grafana. |

**Świadomie poza zakresem (Out-of-Scope):** porównywanie wydajności między wersjami aplikacji i raporty regresji wydań (zgodnie z wymaganiem CTO; dopuszczalne wyłącznie metadane deploymentu/konfiguracji jako kontekst incydentu), składowanie metryk APM w głównej bazie aplikacji, ciągłe profilowanie CPU (flamegraphs eBPF) i agregacja logów (Loki — domena `#9347`), udostępnianie panelu APM zwykłym administratorom tenantów w MVP, wysyłanie danych APM do anonimowej telemetrii *phone-home*.

### 12.2 Otwarte decyzje przed przejściem do `om-spec-writing`

1. **Akceptacja Bramki PoC (`Krok 0`) i odchudzonego MVP v1.0 (`R-11`, `R-15`):** Czy uruchamiamy najpierw PoC z pełną macierzą kryteriów (`CPU <= +2%`, `p95 <= +2%`, `RAM <= 32 MB`, 4 tryby `off/OTel/APM/both`, test 100% fingerprintingu SQL i interval union) oraz przenosimy sezonowy Double-MAD do v1.1 na rzecz prostych SLO + rolling median + lekkiego `Tenant Health` w v1.0? *(Rekomendacja: Tak — daje wiarygodne dane i realny zakres wdrożenia).*
2. **Polityka dla osobnej bazy na tym samym serwerze PG (`same_pg_cluster`, `R-13`):** Czy w `NODE_ENV=production` osobna baza logiczna wykryta przez guard *defense-in-depth* ma być **domyślnie blokowana** z flagą `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`, czy wystarczy ostrzeżenie? *(Rekomendacja: Domyślna blokada z jawnym opt-in i udokumentowaniem ograniczeń za PgBouncerem/HA).*
3. **Domyślna wartość `OM_APM_TENANT_ATTRIBUTION` (`R-03`, `R-06`):** Czy w MVP v1.0 domyślnym trybem ma być `health` (lekkie zagregowane `apm_tenant_health` + UUID w próbkach slow), `samples` (tylko próbki), czy `off` (opt-in)? *(Rekomendacja: `health` domyślnie w instalacjach multi-tenant, z natychmiastowym `off` dla środowisk ściśle regulowanych i audytem odczytu próbek w `accessLogService`).*
4. **Korelacja z Browser RUM (Faza 2) i `Server-Timing`:** Czy potwierdzamy przeniesienie storage z wcześniejszego raportu RUM z głównego Postgresa na wspólny zewnętrzny `ApmStorageDriver` w Fazie 2? *(Rekomendacja: Tak — pełna spójność z wymogiem CTO).*
5. **Kierunek wobec 4 otwartych issues z audytu (`#12099`–`#12102`):** Rozstrzygnięcie decyzji blokujących w `#12099` (`cache` `'split'` `null` vs `miss`), `#12100` (izolacja i retry w `events/src/bus.ts`), `#12101` (przyszłość `module-telemetry`) oraz `#12102` (harmonogram deprecacji `newrelic@^14.3.9` zgodnie z `BACKWARD_COMPATIBILITY.md`).
6. **Krótka synchronizacja w zespole przed specyfikacją:**
   - **Patryk Tomczyk (`@patzick`):** wnioski z `module-telemetry` (`#3760`) i status prac nad agregacją metryk/błędów,
   - **Patryk Andrzejewski (`@andrzejewsky`):** wykorzystanie wzorca `requestCost.ts` (`#11449`) i cold-importu `#10038`,
   - **Piotr Karwatka (`@pkarw`):** granica produktowa między wbudowanym **Built-in / Self-contained APM** a pakietem Grafana Bundle (`#9347`) oraz potwierdzenie braku styku z `#2502`,
   - **Jakub Tomaszewski (`@jtomaszewski`):** potwierdzenie zamknięcia `#5440` i spójności w `BrowserTelemetry.tsx` pod Fazę 2.
