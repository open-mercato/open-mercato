# Raport z researchu: Opcjonalny moduł Enterprise APM w Open Mercato

**Data:** 2026-12-08  
**Zakres:** Audyt kodu i PR-ów `open-mercato` (worktree `f0bc7d59e7`), audyt `open-mercato/performance-testing@perf` (`7e5456a5`), analiza standardów APM i strategii baseline'u, projekt Monitorowania Kluczowych Kwerend oraz Publicznego Developer API, architektura wymiennych sterowników magazynu poza główną bazą aplikacji, niezależny przegląd **Challenger Gate (Red-Team)** oraz plan wdrożenia **MVP v1.0 → v1.1 → Faza 2**.  
**Status repozytorium:** Read-only research (zero modyfikacji w drzewie roboczym git).

> **Konwencja epistemologiczna:** W całym raporcie wyraźnie rozdzielono **Zweryfikowane fakty** (poparte bezpośrednim odczytem plików, numerami linii, symbolami, SHA commitów oraz numerami PR/Issue z GitHuba), **Hipotezy / założenia** oraz **Rekomendacje** (w tym rozstrzygnięcia po niezależnym Challenger Gate).

---

## 1. Executive Summary (TL;DR — odpowiedzi na 7 celów researchu)

1. **Czy moduł APM już istnieje i jakie mechanizmy mamy dzisiaj?**
   - **Zweryfikowany fakt:** W repozytorium `open-mercato` (`packages/enterprise/src/modules/`, `packages/core/src/modules/`, `packages/telemetry/`) oraz w otwartych PR-ach **nie istnieje żaden wbudowany moduł APM**.
   - Istnieją natomiast 4 powiązane tory + 1 draft specyfikacji: (1) serwerowy OTel + 10s sampler saturacji runtime/puli PG (`@open-mercato/telemetry`), (2) opt-in Browser RUM OTel (`@open-mercato/telemetry/browser`, przy czym Issue `#5440` jest już **CLOSED** przez PR `#11953`), (3) `Settings → System → Module Telemetry` (`#3760`, **autorstwa `@patzick`**, nie `@andrzejewsky`, zapis w lokalnych plikach PID JSON), (4) `requestCost.ts` (`#11449`, `@andrzejewsky`, tylko przy `OM_INTEGRATION_TEST=true`) oraz (5) niezaimplementowana specyfikacja *Phone Home* (`#2501` / Issue `#2502`).
   - **Krytyczna luka i bloker:** W `@open-mercato/cache` (`packages/cache/src/service.ts`) nie ma żadnych liczników `hit`/`miss`, a `packages/shared/src/lib/telemetry/runtime.ts` ma pojedyncze sloty (`active` i `errorReporter`), przez co APM w obecnej architekturze kolidowałby z eksportem OTLP i planowanym **Issue `#9347`** (*Enterprise Observability Grafana Bundle*).
2. **Co można reużyć z repozytorium i `open-mercato/performance-testing@perf`, a czego brakuje?**
   - Z `open-mercato`: centralny dispatcher HTTP `apps/mercato/src/app/api/[...slug]/route.ts`, sampler saturacji `runtime-metrics.ts`, kolektor puli PG `mikro.ts` (`om.db.pool.*`), redakcja `redact.ts` i `sanitize-sql.ts` (po optymalizacji wydajnościowej), model bezpieczeństwa `database_usage` oraz 4-warstwowy wzorzec pluggable driverów (`kms-driver.ts`, `queue/driver.ts`, `cache/provider.ts`).
   - Z `performance-testing@perf`: **nie jest kolektorem produkcyjnym** (`traces`/`logs` idą do `nop`, `redis_keyspace_hits_total` jest zanieczyszczone przez BullMQ, używa niebezpiecznych w produkcji `pg_stat_statements_reset()`, `auto_explain.log_analyze=on` bez samplingu i `log_temp_files=0`). Warto przejąć **logikę domenową**: bramkowanie próbek (`p95 >= 20`, `p99 >= 100`), separację `409` od `5xx` (percentyle tylko z `2xx/3xx`), listę `lowSampleSlowTags`, podłogę szumu `max(abs, rel * val)` oraz użyć jego dwu-VPS-owego harnessu jako **bramki PoC dla limitu narzutu `< 1–2% CPU`**.
3. **Jak podejść do wyznaczania Dynamicznego Baseline'u (bez porównań między wersjami)?**
   - **Rekomendacja:** **Sezonowy Double-MAD** liczony na scalonych **1-godzinnych histogramach** (`apm_buckets_1h`) z 14–28-dniowego okna kroczącego, podłogą szumu $\sigma_{\text{eff},\pm} = \max(1.4826 \cdot \text{MAD}_\pm, \alpha|M|, \delta_{\min})$, bramkowaniem próbek (`p95 >= 20`), bramką trwałości ($K = 2\text{–}3$ buckety) i ochroną przed zatruciem (`Q98` Winsorization + wykluczenie incydentów `critical` i okien `maintenance`).
   - **Korekta z Challenger Gate (`H-4`):** Zapisy zawsze w UTC z mapowaniem strefy `OM_APM_TIMEZONE` (ochrona przed DST), podwójne zabezpieczenie przed efektem „gotującej się żaby” (**twardy sufit SLO + 90-dniowa kotwica dryfu**) oraz okno 1h/24h + `lowSampleSlowTags` dla rzadkich tras B2B. W **MVP v1.0** start od uproszczonego profilu `is_weekend × hour`, w **v1.1** pełne 168 slotów `dow × hour ± 1h`.
4. **Jak monitorować Kluczowe Kwerendy i jak udostępnić Dev Measurement Points API?**
   - **Kluczowe Kwerendy:** Hybryda bez wymagań DBA w MVP — centralny `attachPoolQueryObserver` na `pg.Pool` w `mikro.ts` (zainstalowany **przed** Enterprise RLS `configureDatabasePool`, wspierający `Promise`/`callback`/`Submittable` i wykluczający `set_config` RLS) + liniowy `sanitizeSqlStatement()` (sticky regex `/y` i zwijanie `IN (?)` w jednym przebiegu) + tail-sampling slow queries. W **v1.1** detektor N+1; w **Fazie 2** opcjonalne delty `pg_stat_statements` (nigdy `reset()`) oraz bezpieczny On-Demand `EXPLAIN` (tylko `SELECT`, bez `ANALYZE`, `READ ONLY`).
   - **Publiczne Dev API:** `@open-mercato/shared/lib/telemetry/checkpoints` (z re-exportem w `@open-mercato/telemetry`), zgodne z `BACKWARD_COMPATIBILITY.md`. Główne zero-alokacyjne API to callbackowe `measureCheckpoint(id, fn, opts?)` (wsparte przez `defineCheckpoint`, `startPerfSpan`, `incrementCheckpointCounter`, `recordCheckpointGauge`). Ścisłe strażniki kardynalności na **budżet łącznych kombinacji per `CheckpointId`** (v1.0: max 1 tag × 16 wartości, sufit 24 kombinacje → `__other__`). Konwencję auto-discovery `checkpoints.ts` w `yarn generate` odraczamy do **Fazy 2**, by nie zamrozić przedwcześnie `FROZEN` kontraktu.
5. **Który wariant architektury i jak przechować dane POZA główną bazą danych?**
   - **Rekomendacja:** **Wariant D (Hybrydowy)** — wielo-obserwatorowy most `TelemetryRuntime` + izolowany `ApmRequestTraceContext` (ALS na `globalThis`) + double-buffered pre-agregator w RAM procesu (zero I/O w hot path, fail-open circuit breaker) + kontrakt **`ApmStorageDriver`** (`ApmSink` + `ApmQueryStore`) wzorowany na `kms-driver.ts`/`queue/driver.ts` + opcjonalny OTLP fan-out (z `suppressTracing()` przeciw samo-instrumentacji).
   - **Zewnętrzny storage (wymóg CTO):** W **MVP v1.0** dostarczamy 1 dojrzały driver produkcyjny: **`@open-mercato/enterprise-apm-driver-postgres`** (`OM_APM_DATABASE_URL`, natywne partycje dzienne PG 15+, **zapis 1m raz na zamknięciu minuty zamiast nadpisywania co 15s** → eliminuje 40× eksplozję zapisu i MVCC bloat wykrytą w `C-3`, dalej rollup klastrowy 5m i 1h) z **dwupoziomowym guardem** `same_as_app_database` (twardy blok) + `same_pg_cluster` (blok w prod z opt-in `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`). W **v1.1**: auto-TimescaleDB + dev-SQLite; w **Fazie 2**: ClickHouse i Prometheus/VictoriaMetrics + Tempo (spójne z `#9347`).
6. **Jak zapewnić opcjonalność, bezpieczeństwo, izolację i obsługę Superadmin vs Tenant?**
   - **Opcjonalność:** flagi `OM_ENABLE_ENTERPRISE_MODULES_APM=false` i `OM_APM_ENABLED`, dynamiczny loader w 3 punktach startu (`instrumentation.ts` + `create-app/template`, `worker/runner.ts`, `cli/bin.ts`) bez ciężkiego importu `@opentelemetry/*` (`#10038`) i bez sieciowego `probe()` w `register()`.
   - **Superadmin vs Per-Tenant:** **Superadmin-only** (`isLiveInstallationSuperAdmin` + `apm.view`/`apm.manage`, wzorzec `database_usage`). Metryki czasowe w 100% **bez `tenantId`** (stała kardynalność ~2–3 tys. serii zamiast 1–4 mln i wiarygodny baseline). W v1.0 opcjonalny UUID `tenantId` tylko na próbkach slow/error (`OM_APM_TENANT_ATTRIBUTION=off|samples`); w v1.1 dwa niezależne szkice *Space-Saving Top-K (K=20)* do wykrywania „hałaśliwych sąsiadów”. Zero styku z *Phone Home* (`#2502`).
7. **Jaki jest zalecany zakres MVP (oraz pozycjonowanie vs Browser RUM i `#9347`)?**
   - **Pozycjonowanie względem RUM (`rum-telemetry-research-report.md`):** **MVP = Backend-first APM + haki korelacyjne** (`traceId` + opt-in `Server-Timing` poza auth/public); **Faza 2 = Full-Stack APM** przez wpięcie lekkiego Browser RUM Lane 1 do **tego samego zewnętrznego drivera APM** (korekta względem raportu RUM, który zakładał tabele w głównym Postgresie).
   - **Pozycjonowanie względem `#9347`:** Jeden parasol *Enterprise Observability*: tryb Zero-Infra wbudowany w panel OM (niniejszy moduł) + zewnętrzny Grafana Bundle (`#9347`) zasilane przez ten sam wielo-obserwatorowy `TelemetryRuntime`.
   - **MVP v1.0 (po cięciu Challenger Gate):** 4 zakładki UI w `Settings → System → Performance Monitoring`, 1 driver (`postgres` na natywnych partycjach), 4 warstwy Time Breakdown (`app`, `db_sql`, `db_pool_wait`, `cache`), HTTP (z `409` osobno i wczesnymi zwrotami `401/403/429/503`), Shared App Cache Hit Ratio, Key Queries + Slow Samples, Runtime/PG Pool + Queue Workers, Checkpoints API, uproszczony baseline + `lowSampleSlowTags`, poprzedzone **5-dniowym PoC benchmarku `< 1–2% CPU`**.

---

## 2. Audyt istniejących mechanizmów w Open Mercato

### 2.1 Zweryfikowane fakty w kodzie i na GitHubie

#### Brak modułu APM
- Przeszukanie całego drzewa plików (`git ls-files`) oraz katalogów `packages/` (57 pakietów) i `apps/` pod kątem `apm` i `newrelic` potwierdziło **brak jakiegokolwiek modułu APM**.
- W `packages/enterprise/src/modules/` istnieje 10 modułów: `agent_orchestrator`, `backups`, `data_exit`, `database_usage`, `maintenance`, `record_locks`, `security`, `sso`, `system_status_overlays`, `tenant_boundaries`.
- W otwartych PR-ach brak prac nad modułem APM; najbliższe tematycznie wątki to: **Issue `#9347`** (`@pkarw`, OPEN — *Enterprise Observability bundle: Grafana stack, alerts, runbooks & error-reporting adapters*), **Issue `#2502`** (`@pkarw`, OPEN — *Usage Telemetry & Phone Home*), **PR `#11937`** (`@pkarw`, OPEN — wzorzec Enterprise cloud KMS drivers) oraz **PR `#3766`** (`@haxiorz`, OPEN — analityka biznesowa *Dashboard v2*).

#### Istniejące tory telemetrii i korekta autorstwa z briefu CTO
| Tor / Element | Zweryfikowana lokalizacja i stan | Fakty techniczne istotne dla APM |
|---|---|---|
| **1. Server OTel & Runtime Saturation** | `packages/shared/src/lib/telemetry/runtime.ts`, `packages/telemetry/src/init.ts`, `provider/otlp-provider.ts`, `runtime-metrics.ts`, `facade/report-error.ts` | Aktywowany tylko dla `TELEMETRY_BACKEND` ∈ `{console, signoz, newrelic, otlp}`. Zbiera co 10 s `nodejs.eventloop.utilization`, `nodejs.eventloop.delay.p50/p90/p99` (`resolution: 20 ms`, więc idle = ~20 ms wg `packages/telemetry/README.md:327-331`), `process.memory.usage`, `v8js.memory.heap.used` oraz `collectTelemetryMetrics()` (`om.db.pool.*`). `otlp-provider.ts:299` tworzy `PeriodicExportingMetricReader` **bez jawnego interwału** (domyślne 60 s OTel!). |
| **2. Redakcja PII i SQL** | `packages/telemetry/src/provider/sanitize-sql.ts`, `redacting-span-processor.ts`, `facade/redact.ts`, `shared/lib/telemetry/error-code.ts` | `PG_INSTRUMENTATION_OPTIONS` ma `enhancedDatabaseReporting: false` i `sanitizeSqlStatement` (MikroORM v7 wstawia literały bezpośrednio w tekst SQL; fail-closed → `'[redacted]'`). Commit `2da84acec5` (PR `#10874`) dodał też redakcję błędów PG (`redactPostgresException` w `redacting-span-processor.ts:10-27`; dokumentacja w `README.md:415-416` jest nieaktualna). |
| **3. Browser RUM (OTel Web)** | `packages/telemetry/src/browser/*`, `POST /api/telemetry/browser-traces` | Proxy OTLP z budżetem `400 req/60s` per user (`204` przy przekroczeniu). **Korekta względem wcześniejszego raportu RUM:** Issue **`#5440`** (`clearTimingResources`) jest już **CLOSED** (2026-12-08, PR `#11953`, `BrowserTelemetry.tsx:140-148`). |
| **4. System Settings → Module Telemetry** | `packages/core/src/modules/configs/backend/config/module-telemetry/*`, `packages/shared/src/lib/modules/resource-usage.ts` (1249 linii), **PR `#3760`** | **Korekta autorstwa:** Autorem PR `#3760` jest **Patryk Tomczyk (`@patzick`)**, a nie Patryk Andrzejewski. Włączone domyślnie (`OM_MODULE_RESOURCE_USAGE=true`), agreguje 5-min buckety (24h) w pamięci + **lokalne pliki JSON per PID** (`.mercato/module-resource-usage/process-<pid>.json`), trzyma tylko 128 próbek na operację i scala `p95` między procesami przez `Math.max(p95)`. W samym kodzie (`ActiveCallToken`, L158-161) zaznaczono skażenie `cpuUsage()`/`memoryUsage()` przy współbieżności (`concurrentCalls`). Brak ochrony `isLiveInstallationSuperAdmin`. |
| **5. Prace Patryka Andrzejewskiego (`@andrzejewsky`)** | Brak otwartych PR-ów; zmergowane `#11449`, `#11560`, `#10675`, `#11557`, `#10479`, `#10233` | **PR `#11449`** wprowadził `packages/shared/src/lib/db/requestCost.ts` (`countPoolStatementsPerRequest` z `pool.on('connect')` i `AsyncLocalStorage`, ale aktywne wyłącznie dla `OM_INTEGRATION_TEST=true`). **Issue `#10038`** (OPEN): timeout cold-importu `@opentelemetry/*` w CI (podniesiono limit testu do 120 s w `pg-instrumentation.test.ts:23`). |
| **6. Anonymous Usage Telemetry („Phone Home”)** | `.ai/specs/enterprise/2026-06-04-usage-telemetry-phone-home.md` (Draft), PR `#2501`, Issue `#2502` (OPEN) | Brak kodu `packages/telemetry-client` w repo. Specyfikacja ogranicza `TelemetryReport` do `installId`, `instance`, `health`, 6 `COUNT(*)` oraz `enabledModules: string[]`. Jedynym stykiem z modułem APM byłoby pojawienie się `'apm'` na liście `enabledModules[]`. |
| **7. Pokrewne moduły operacyjne** | `enterprise/database_usage`, `enterprise/system_status_overlays`, `enterprise/agent_orchestrator/lib/metrics/metricRollupService.ts`, `configs/queues-status` (PR `#7545`), `SPEC-045f` | `database_usage/lib/authorization.ts` ustanawia złoty standard dostępu superadmina (`isLiveInstallationSuperAdmin`, zakaz delegacji i ograniczenia `orgId` dla klucza API, `Cache-Control: private, no-store`, `tryResolve` przez `retentionProvider`). `metricRollupService.ts` daje dobrą matematykę addytywnych liczników i 5-min bucketów, lecz zapisuje w głównej bazie PG (zakazane dla APM). |

#### Zweryfikowane punkty zaczepienia i ukryte kolizje w kodzie
1. **Single-slot w `runtime.ts` i `registry.ts`:** `packages/shared/src/lib/telemetry/runtime.ts:85-138` trzyma pojedyncze `active` i `errorReporter` (przy czym `reportTelemetryError` pomija `errorReporter`, jeśli `active` istnieje), a `packages/telemetry/src/provider/registry.ts:17-48` dopuszcza jednego aktywnego `TelemetryProvider`.
2. **Dispatcher HTTP (`apps/mercato/src/app/api/[...slug]/route.ts`):** Mierzy `startedAt` i wywołuje `recordHttpDuration(method, match.route.path, status, startedAt)` w L597, L728, L755, L779 (`CrudHttpError`, w tym `409`), L788 (`500`). **Pomija** wczesne zwroty: `admitRequest` (L532-540), `authError` `401/403/429/503` (L627-664) oraz `rateLimitError` `429` (L676-686).
3. **`pg.Pool`, Enterprise RLS i pozostałe pule PG:**
   - W `packages/shared/src/lib/db/mikro.ts:479-489` kolejność to: `instrumentPrimaryPool(pool)` → `countPoolStatementsPerRequest(pool)` (`requestCost.ts`) → `configureDatabasePool(pool)` (przy `OM_TENANT_RLS=true` instaluje `installTenantPoolBoundary` w `packages/enterprise/src/lib/rls/runtime/pool.ts:57-244`).
   - **Krytyczna kolizja:** RLS zwraca `Object.freeze(facade)` (`pool.ts:152, 195`) i przy każdym `pool.connect()` wykonuje `await originalQuery("select set_config('app.current_tenant_id', $1, false)", [tenantId])` (`pool.ts:38, 93-98`) przez `physical.query`. Dodatkowo `PgInstrumentation` (OTel) patchuje `pg.Client.prototype.query` globalnie w procesie. Ponadto istnieją 3 osobne pule `new Pool(...)`: `packages/search/src/modules/search/di.ts:94`, `packages/search/src/vector/drivers/pgvector/index.ts:101` i `packages/events/src/bridge.ts:87`.
4. **`AsyncLocalStorage` (`packages/shared/src/lib/di/request-scope.ts`) i współbieżność:**
   - `requestScopeSlots` w L162 to lokalna `WeakMap` modułu (nie na `globalThis`, w przeciwieństwie do `requestScopeStorage` i `packages/cache/src/tenantContext.ts:3-12`).
   - `getRequestScopeSlot()` zwraca `null` wszędzie tam, gdzie użyto `runInRequestScope` zamiast `runInOwnedRequestScope` (np. `healthz`, `scheduler/di.ts:50`, `bootstrap.ts:451`, `localSchedulerService`).
   - W `packages/events/src/bus.ts:582-601` `dispatchQueued()` uruchamia `Promise.allSettled(subscribers.map(...))` w jednym slocie joba kolejki — równolegli subskrybenci nadpisaliby/wymieszali swoje czasy SQL i fałszywie wyzwolili N+1.
   - W `route.ts` strumieniowane `Response` utrzymują `ownership` aż do zakończenia strumienia (`request-scope.ts:124-154`).
5. **`CacheService` (`packages/cache/src/service.ts`):**
   - `createTenantAwareWrapper.get()` (L158-162) pokrywa wszystkie wbudowane strategie i zewnętrznych providerów, a `scanRecords()` (L144-156) omija go celowo (skany admina nie zaburzą metryk).
   - **Wykryte niuanse (`H-5`):** (a) 5 gorących lokalnych cache'y omija `CacheService` (`rbacDefaultCache.ts`, `RbacService.globalSuperAdminCache`, `createBoundedTtlMemo` w `query_index`/`data/engine`/`kms.ts:353` `derivedTenantKeys`, `policyMemo.ts`, `COLUMN_CACHE`), (b) w `layout.kind === 'split'` (`redis`, `sqlite`, `jsonfile`) zapisane `null` jest nierozróżnialne od `miss`, (c) `withDependencyFallback` (L740-780) przy awarii głównego cache wywołuje `fallbackStrategy` również owiniętą w `createTenantAwareWrapper` (ryzyko podwójnego zliczenia), (d) `healthz` wywołuje `cache.has()` (nie mieszać z `get()`).
6. **`findWithDecryption` (`packages/shared/src/lib/encryption/find.ts`):** Wywołuje `em.find()` (z hookami MikroORM `onLoad` w `subscriber.ts:47-61`) oraz `decryptEntitiesWithFallbackScope` — owinięcie całej funkcji jako `decryption` policzyłoby czas SQL jako deszyfrowanie!
7. **Dojrzały 4-warstwowy wzorzec Pluggable Provider / Driver:** `*-kit` / kontrakt w `@open-mercato/shared` → dedykowane pakiety `packages/*-driver-*` z metadanymi `package.json: openMercato.*` (`contractVersion`, `edition: 'oss' | 'enterprise'`) → statyczna rejestracja z lazy `load()` w `apps/mercato/src/providers/*.ts` (zsynchronizowana z `packages/create-app/template/src/providers/`) → generator CLI (`.mercato/generated/*.generated.ts`) i loader w `bootstrap-common.ts`.
8. **Legacy zależność `newrelic@^14.3.9`:** Nadal obecna jako twarda zależność produkcyjna w `package.json:172`, `apps/mercato/package.json:91` i `packages/create-app/template/package.json.template:124` (plus flaga `-r newrelic` w `packages/cli/src/mercato.ts:520-528`).

### 2.2 Hipotezy i rekomendacje
- **Rekomendacja 1:** Rozszerzyć `@open-mercato/shared/lib/telemetry/runtime.ts` o bezpieczny tryb **multi-observer / `registerApmSink`** (zbiór `Set` + atomowa flaga szybkiej ścieżki), zachowując pełną kompatybilność wsteczną (`BACKWARD_COMPATIBILITY.md`) i umożliwiając równoległą pracę APM oraz OTLP (`#9347`).
- **Rekomendacja 2:** Dodać w `@open-mercato/cache` (`createTenantAwareWrapper`) liczniki `get` (`hit`/`miss`/`error`/latencja) i liczniki invalidacji (`set`/`delete`/`deleteByTags`), wykluczając `has()` i eliminując podwójne liczenie w `withDependencyFallback`. W UI nazwać metrykę precyzyjnie: **„Shared App Cache Hit Ratio (`@open-mercato/cache`)”**.
- **Rekomendacja 3:** Uporządkować kontekst `AsyncLocalStorage` (przenieść `requestScopeSlots` na `globalThis` + utworzyć izolowany `ApmRequestTraceContext` zamykany przed streamem oraz osobny per każdy job/subscriber/tick schedulera).
- **Rekomendacja 4:** Zaplanować osobną ścieżkę deprecjacji dla obowiązkowej zależności `newrelic@^14.3.9` w kolejnej iteracji porządków.

---

## 3. Audyt `open-mercato/performance-testing@perf` (commit `7e5456a5`)

**Zweryfikowany fakt:** Branch `perf` (`7e5456a5a56070e35bbbff4865fbef774b312eda`, `2026-12-07`) to syntetyczny harness A/B oparty o `k6/browser`, Caddy, Prometheus/Grafana i offline'owe skrypty Node.js (`perf/scripts/**`). Poza katalogiem `perf/` wnosi jedynie seeder `seed-perf` (`customers`) i deterministyczne sortowanie w `search-indexer.ts:959`. OTel Collector (`perf/monitoring/otel-collector.yml:30-37`) kieruje `traces` i `logs` do `nop`.

### Tabela klasyfikacji komponentów pod kątem Enterprise APM

| Klasyfikacja | Komponenty i odniesienia na branchu `perf` | Jak wykorzystać / dlaczego odrzucić |
|---|---|---|
| **Do bezpośredniego reużycia** | • `SAMPLE_RULES`, `hasEnoughSamples`, `gatedQuantile` (`perf/scripts/lib/stats.mjs:11-16,42-48`)<br>• Filtr logów JSON Caddy bez PII (`perf/sut/caddy/Caddyfile.{internal,domain}`)<br>• Zapytania PromQL dla metryk runtime OM (`perf/scripts/build-dashboards.mjs:125,157-163`, `prom.mjs:17-27`)<br>• Bezpieczny podzbiór flag PG (`perf/sut/compose.perf.yml:204-208,222-230`: `pg_stat_statements.max=10000`, `track=top`, `track_io_timing=on`, `log_parameter_max_length*=0`, `log_lock_waits=on`) | Gotowe progi bramkowania (`p95 >= 20`, `p99 >= 100`), gotowe wytyczne higieny proxy/PG dla dokumentacji klientów oraz wzorce PromQL dla fazy integracji z Prometheusem. |
| **Do adaptacji wzorca/logiki** | • Separacja `ok` (2xx/3xx) vs `409` vs `failed` (`http.js:11-24`, `k6csv.mjs:77-86,161-170`)<br>• `worstEndpoints` + `lowSampleSlowTags` (`analysis.mjs:33-57`)<br>• Próg odchyleń `max(abs, rel * val)` (`stats.mjs:28-40`)<br>• `redactEnv`/`notableEnv`/`envHash` (`env.mjs:5-91`) + `dbPoolPlan` (`replicas.mjs:28-45`) + `watchdog` quality flags (`watchdog.mjs:72-97`)<br>• Kolumny `pg_stat_statements` + `EXPLAIN (generic_plan)` (`pg-snapshot.mjs:12-51`)<br>• Progi SLO (`workload.json:81`) | Adaptować koncepcyjnie: `409` nigdy nie psuje `5xx` Error Rate ani Apdex/p95; `lowSampleSlowTags` wyławia rzadkie ciężkie operacje; `pg_stat_statements` używać wyłącznie przez **delty monotoniczne** (Faza 2) bez `reset()`; `EXPLAIN` wyłącznie on-demand w transakcji `READ ONLY` bez regexowego `isExplainableSelect` jako jedynej ochrony. |
| **Nieprzydatne / niebezpieczne produkcyjnie** | • `pg_stat_statements_reset()` (`pg-snapshot.mjs:23-25`, `run.mjs:169,216`)<br>• `auto_explain.log_analyze=on` bez `sample_rate`, `log_temp_files=0`, `RATE_LIMIT_LOGIN_IP_POINTS=10000`, `SMTP_ALLOW_INSECURE` (`compose.perf.yml`)<br>• `redis_keyspace_hits_total` jako miara cache (`om-perf-redis.json`)<br>• `cadvisor privileged: true`, `postgres-exporter` jako superuser bez TLS, otwarte porty Prometheus/Grafana/Caddy `admin 0.0.0.0:2019`<br>• `docker compose logs` (`pglog.mjs`, `access-log.mjs`)<br>• `compare.mjs`/`guard.mjs`/`baseline.js` (A/B dwóch runów k6) i `browser-pages.js` (6 regexów CRM) | **Zakazane w produkcji:** `reset()` niszczy statystyki DBA; `auto_explain` i `log_temp_files=0` grożą degradacją CPU/dysku i wyciekiem PII do logów PG; keyspace Redisa mierzy głównie polling BullMQ, nie `@open-mercato/cache`; `docker compose logs` nie działa na RDS/Neon/K8s; testy A/B nie rozwiązują rolling baseline'u. |

> **Krytyczne znalezisko operacyjne z `perf/scripts/report.mjs:24` (zweryfikowane w `otlp-provider.ts:299`):**  
> Domyślny `PeriodicExportingMetricReader` eksportuje metryki co **60 sekund**, przez co punktowe gauge'e `om_db_pool_connections` i `om_db_pool_pending_requests` potrafią wskazywać `0` w czasie krótkich pików saturacji między eksportami. Moduł APM musi agregować te wskaźniki lokalnie w krótkich oknach (10 s próbek w pamięci → zapis `max` i `avg` w kubełku) oraz mierzyć histogram `om.db.pool.wait_time`.

---

## 4. Katalog sygnałów APM oraz rekomendacja: Backend-first vs Full-Stack (RUM)

### 4.1 Benchmark rynkowy i wyróżniki Open Mercato
Analiza New Relic APM, Datadog APM, Sentry Performance, OTel SemConv, `pganalyze` oraz wbudowanych APM (*Laravel Pulse*, *Scout APM*, *Skylight*) pokazuje, że **80% wartości operacyjnej przy narzucie < 1–2%** daje skupienie się na:
- **RED + Apdex** na addytywnych kubełkach histogramowych (np. wariant `SECONDS_HISTOGRAM_BUCKETS` z `otlp-provider.ts:259-261` rozszerzony powyżej 10 s: `[0.001, 0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30, 60]` s — umożliwiających bezstratne sumowanie `p50`/`p95`/`p99` między wieloma podami).
- **Ważna uwaga do sugestii CTO (`average API response time`):** sama średnia ukrywa ogon opóźnień. W panelu należy zawsze prezentować **`p50`, `p95` (główny wskaźnik SLO), `p99` obok `avg`**, z bramkowaniem wiarygodności (`p95` gdy `n >= 20`, `p99` gdy `n >= 100`).
- **Kreatywne wyróżniki specyficzne dla Open Mercato:**
  1. **Osobna klasa `409 Conflict` (`Conflict Rate`):** Open Mercato domyślnie używa optimistic locking (`409`). Statusy `409` nie mogą psuć `5xx Error Rate`, nie mogą wliczać się do `Frustrated` w Apdex (domyślne `T = 500 ms` dla zapisów / `300 ms` dla `GET`, konfigurowalne) ani zaniżać percentyli sukcesów (`2xx/3xx`).
  2. **Open Mercato-Aware Time Breakdown:**
     - **MVP v1.0 (4 warstwy):** `app` (wyliczane ekskluzywnie: `max(0, total - db_sql - db_pool_wait - cache)`), `db_sql`, `db_pool_wait`, `cache`.
     - **MVP v1.1 (8 warstw):** dodatkowo `decryption` (mierzone wyłącznie wokół faktycznych funkcji deszyfrujących i `sortRowsInMemory`, nigdy wokół `em.find()`), `umes_enrichers` (`om.enricher.duration`), `external_http`, `queue`.
  3. **Korekta `-20 ms` dla Event Loop Delay:** od `nodejs.eventloop.delay.*` z `runtime-metrics.ts` (`resolution: 20 ms`) należy odejmować `20 ms` baseline'u rozdzielczości zegara przed prezentacją w UI i liczeniem anomalii.
  4. **Queue Lag & Worker Health:** `om.queue.wait_time` (`startedAt - enqueuedAt`), `om.queue.job.duration`, głębokość i wiek najstarszego zadania w `queue-provider-kit`.

### 4.2 Backend-only APM vs Full-Stack APM (relacja do wcześniejszego raportu RUM)

| Wymiar | Wariant A: Backend-first APM (MVP) | Wariant B: Full-Stack APM (Backend + Browser RUM) |
|---|---|---|
| **Wartość natychmiastowa** | Rozwiązuje 80%+ problemów ERP/API: wolne SQL, N+1, brak cache, wysycenie puli PG, wycieki heap, zalegające workery. | Pełen obraz aż do kliknięcia w przeglądarce (`INP`, `LCP`, `TTFB`, `CLS`, błędy JS), kluczowe przy optymalizacji Storefrontu/Portalu. |
| **Ryzyko i koszt wdrożenia** | Niskie — 0 KB dla przeglądarki, zero ekspozycji publicznego endpointu ingestowego i ochrony anty-floodingowej dla anonimów. | Średnie — wymaga osobnego lekkiego kolektora (~3–5 KB gz), normalizacji tras Next.js App Router i ochrony przed doS z publicznego internetu. |
| **Zależność od storage** | 1 wspólny zewnętrzny `ApmStorageDriver`. | **Korekta względem wcześniejszego raportu RUM (`rum-telemetry-research-report.md`):** tamten raport proponował tabele RUM w głównym Postgresie aplikacji — po decyzji CTO **Browser RUM musi zapisywać do tego samego zewnętrznego `ApmStorageDriver`**! |

**Rekomendacja:** Wdrożenie dwuetapowe:
- **MVP (Etap 1): Backend-first APM + lekkie haki korelacyjne** (`traceId` / `requestCorrelationId` w próbkach slow oraz opcjonalny, domyślnie wyłączony nagłówek W3C `Server-Timing: total;dur=..., db;dur=..., cache;dur=...` z **twardym zakazem emisji na `/api/auth/*` i trasach publicznych** przeciw atakom *timing side-channel*).
- **Faza 2: Full-Stack APM** — wpięcie lekkiego kolektora Browser RUM (Lane 1 z wcześniejszego raportu) pod ten sam kontrakt `ApmSink` / `ApmStorageDriver` i dołożenie zakładki *Frontend / Browser RUM* w panelu APM (bloker `#5440` jest już zamknięty; pozostaje zamiana single-slot `errorReporter` w `runtime.ts` na zbiór `Set`, co rozwiązujemy już w MVP).

---

## 5. Strategia Dynamicznego Baseline'u (bez porównań między wersjami)

**Cel biznesowy:** Wyznaczać typowe zachowanie systemu w normalnych warunkach, aby wykrywać odchylenia bieżącej wydajności — **bez** sztywnych progów i **bez** porównywania wersji aplikacji między wydaniami.

### 5.1 Rekomendowany algorytm: Sezonowy Double-MAD z zabezpieczeniami produkcyjnymi

1. **Dane źródłowe:** Scalone **1-godzinne histogramy** (`apm_buckets_1h`, wyliczane w oknie kroczącym **14–28 dni**) — eliminuje szum 5-minutowych okien dla `p95`.
2. **Siatka sezonowa (etapowana):**
   - **MVP v1.0:** uproszczony profil **`(metricKey, is_weekend, hour ± 1h)`** (48 slotów + fallback do `(metricKey, hour ± 1h)` → `(metricKey)`). Szybko zbiera wymaganą historię w nowych instalacjach.
   - **MVP v1.1:** pełne **168 slotów tygodniowych `(metricKey, dow, hour ± 1h)`** z wygładzaniem sąsiedztwa `±1h` (do 12 godzinnych punktów na slot w 28 dni) i 4-poziomowym fallbackiem cold-start (`dow×hour` → `is_weekend×hour` → `hour` → `global`).
3. **Odporna estymacja centrum i asymetrycznego pasma (Double-MAD):**
   - Mediana historyczna: $M = \text{median}(X)$.
   - Osobne rozproszenie w dół i w górę (rozkłady latencji są prawoskośne):
     $$\hat{\sigma}_{-} = 1.4826 \cdot \text{median}(\{M - x_i \mid x_i \le M\}), \qquad \hat{\sigma}_{+} = 1.4826 \cdot \text{median}(\{x_i - M \mid x_i \ge M\})$$
   - **Podłoga szumu (*Noise Floor*):** zapobiega fałszywym alarmom przy małych wartościach (np. `4 ms → 6 ms` lub `error_rate = 0%`):
     $$\sigma_{\text{eff},\pm} = \max\big(\hat{\sigma}_{\pm},\; \alpha \cdot |M|,\; \delta_{\min}\big)$$
     *(Domyślne wartości: latencje $\alpha = 0.15, \delta_{\min} = 15\text{ ms}$; `cache_hit_ratio` $\delta_{\min} = 0.03$; `5xx error_rate` $\delta_{\min} = 0.005$; `apdex` $\delta_{\min} = 0.04$).*
   - Pasmo normy: $[M - 2.5\cdot\sigma_{\text{eff},-},\; M + 2.5\cdot\sigma_{\text{eff},+}]$ przycięte do fizycznych granic metryki.
4. **Scoring bieżący, bramkowanie i anty-flapping:**
   - Bramkowanie próbek bieżących: `p95 >= 20`, `p99 >= 100`, `error_rate >= 30` (oraz `errors >= 3`), `cache_ops >= 50`.
   - Kierunkowy Z-score $z_{\text{dir}}$ (wyżej=gorzej dla latencji/błędów, niżej=gorzej dla `cache_hit_ratio`/Apdex, dwustronny dla RPM) + próg istotności $\Delta_{\text{sig}}$ (np. $\Delta_{\text{ms}} \ge 20\text{ ms}$) + **bramka trwałości $K = 2\text{–}3$ kolejne buckety** (`elevated`: $z \ge 2.5$, `warning`: $z \ge 3.5$, `critical`: $z \ge 5.0$).
5. **Cztery obowiązkowe poprawki z Challenger Gate (`H-4`) chroniące przed awarią w ERP:**
   - **Ochrona przed DST (zmiana czasu):** Wszystkie buckety zapisujemy w **UTC**, a mapowanie na `(dow, hour)` wykonuje cykliczne zadanie liczące baseline w skonfigurowanej strefie biznesowej `OM_APM_TIMEZONE` (lub w trybie `multi_region_flat` dla globalnych instalacji).
   - **Ochrona przed zamknięciem miesiąca ERP i świętami:** Integracja **Baseline Pollution Guard** (`Q98` Winsorization + pomijanie bucketów `critical` przy zachowaniu min. 75% próbek) z istniejącym modułem **`maintenance` w `@open-mercato/enterprise`** (okna prac serwisowych nie psują normy) oraz dopasowanie slotu pod zbliżony wolumen RPM.
   - **Ochrona przed „gotującą się żabą” (*Boiling Frog / Slow Creep*):** Samo 28-dniowe okno kroczące nie zauważy powolnej degradacji +3%/tydzień (+116% po pół roku!). Stosujemy **podwójny punkt odniesienia**: (a) **twardy sufit SLO** (np. `p95 > 500 ms` lub `Apdex < 0.70` alarmuje zawsze) oraz (b) w **v1.1** **90-dniową kotwicę dryfu** (`current_7d_median vs 90d_p25/median`) sygnalizującą pełzający rozrost tabel/indeksów bez porównywania wersji kodu.
   - **Ochrona rzadkich tras B2B:** Ponieważ 70–85% tras ERP może mieć `< 20` wywołań w 5 minut, ocenę odchylenia dla rzadkich tras prowadzimy na oknie przesuwnym **1h / 24h**, a pojedyncze skoki (`n < 20`, czas > próg) trafiają do dedykowanego panelu **`lowSampleSlowTags`**.

---

## 6. Monitorowanie kluczowych kwerend (Key Queries)

### 6.1 Zweryfikowana specyfika stosu DB i wybór strategii
W Open Mercato cały ruch MikroORM v7 (`em.find*`), Kysely (`em.getKysely()`) i `HybridQueryEngine` przechodzi przez `pg.Pool` z `packages/shared/src/lib/db/mikro.ts:479-489`, przy czym **MikroORM v7 inlinuje literały bezpośrednio w SQL** (`sanitize-sql.ts:3-5`), co grozi wyciekiem PII.

**Werdykt:** W **MVP** stosujemy **hybrydę bez wymagań DBA** opartą o lekki hook aplikacji na `pg.Pool` (działa na każdym managed PG jak RDS/Neon/Railway i daje pełną atrybucję do trasy/modułu), a w **Fazie 2** dodajemy opcjonalny fail-soft poller `pg_stat_statements` (delty bez `pg_stat_statements_reset()`) dla metryk buffer cache (`shared_blks_hit/read`) oraz bezpieczny **On-Demand `EXPLAIN`**.

### 6.2 Krytyczne poprawki bezpieczeństwa i wydajności z Challenger Gate (`C-1`, `H-1`)

1. **Jedna bezpieczna instalacja na `pg.Pool` (`attachPoolQueryObserver`):**
   - Instalowana w `mikro.ts` **przed** `configureDatabasePool` (Enterprise RLS `installTenantPoolBoundary` w `packages/enterprise/src/lib/rls/runtime/pool.ts:152` robi `Object.freeze(facade)`, więc próba owinięcia klienta po RLS rzuca `TypeError`).
   - Wrapper `client.query` musi obsługiwać **wszystkie 3 tryby `pg`**: `Promise`, `callback` (ostatni argument będący funkcją) oraz `Submittable` (eventy `end`/`close`/`error`).
   - Jawne wykluczenie z N+1 i *Key Queries* zapytań sterujących transakcją (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`) oraz **zapytań sesyjnych RLS** (`select set_config('app.current_tenant_id', ...)` z `pool.ts:38`).
   - W **v1.1** podpięcie także osobnych pul `search/di.ts:94` i `pgvector/index.ts:101` (z pominięciem `events/bridge.ts:87` `LISTEN/NOTIFY`).
   - Wszystkie zapytania samego APM do `OM_APM_DATABASE_URL` uruchamiane w `suppressTracing()` (`OTel`), aby wyeliminować rekurencyjną samo-instrumentację.
2. **Empirycznie wymuszona optymalizacja `sanitizeSqlStatement()` (`H-1`):**
   - Benchmark obecnego `packages/telemetry/src/provider/sanitize-sql.ts` na Node `v24.22.3` pokazał: `3.6 µs` dla prostego `SELECT`, ale **`210 µs` dla `IN (1500 liczb)`**, **`265 µs` dla `250 × OR`** i **`1.16 ms` dla `IN (5000 liczb)`** z powodu `text.slice(index)` w L123-149!
   - **Rozwiązanie obowiązkowe przed wdrożeniem:** przepisać skaner w `@open-mercato/shared/lib/db/sql-sanitize.ts` (z re-exportem w `@open-mercato/telemetry`) na sticky regex `/y` lub pętlę po `charCodeAt`, zwijając powtarzalne `?, ?, ...` do `IN (?)` / `ANY(ARRAY[?])` / `VALUES (?) /*+multi*/` **w jednym przebiegu**, ze skanowaniem maks. do 64 KB i bezpiecznym cięciem **między tokenami** (nigdy przed sanityzacją w środku literału, bo fail-closed zamieniłoby długie zapytanie w `'[redacted]'`!). Preview `1024 B` obcinać **dopiero po** kanonizacji.
   - **Brak bezużytecznego LRU po `rawSqlPrefix`:** skoro MikroORM v7 wstawia UUID w prefiksie SQL, LRU po surowym SQL ma ~0% trafień; cache LRU ma sens tylko dla sparametryzowanych zapytań Kysely (`$1`).
   - **2-poziomowa ścieżka i limit bufora:** Fast-path mierzy tylko czas i licznik (`Uint32Array`); pełna kanonizacja uruchamia się dla zapytań `>= 50 ms`, dla `10%` próbkowanych requestów oraz (w **v1.1**) przy podejrzeniu N+1 (`>= 8` zapytań w requeście, przy limicie bufora max **32 zapytania / 64 KB** na request).
3. **N+1 Detector (MVP v1.1)** i **Bezpieczny On-Demand `EXPLAIN` (Faza 2):**
   - W **v1.1**: detektor zliczający powtórzenia `fingerprint` w ramach pojedynczego `ApmRequestTraceContext` (`repeatCount >= 5` i `>= 20 ms`, lub `>= 15` niezależnie od czasu; osobna klasa `batch_opportunity` dla seryjnych `INSERT`/`UPDATE`).
   - W **Fazie 2**: ręczna akcja `apm.explain` — **nigdy `auto_explain`**, wyłącznie `SELECT`, **bez `ANALYZE`** (`EXPLAIN (FORMAT JSON, COSTS true, VERBOSE false)`), w `BEGIN READ ONLY` z `statement_timeout = '2000ms'` i `lock_timeout = '500ms'`.

---

## 7. Publiczne Developer Measurement Points API (`@open-mercato/shared/lib/telemetry/checkpoints`)

API musi służyć zarówno developerom **Core/Enterprise**, jak i developerom klientów/agencji w **standalone apps**, przy zachowaniu `BACKWARD_COMPATIBILITY.md` (czysto addytywne w OSS, zero zależności OSS → Enterprise).

### 7.1 Kontrakt i ergonomia (z poprawkami `H-3` i `H-6`)

- **Kanoniczny import:** `@open-mercato/shared/lib/telemetry/checkpoints` (plus re-export w `@open-mercato/telemetry`).
- **Główne API zero-alokacyjne:** **`measureCheckpoint(checkpoint, fn, options?)`** (obsługuje funkcje sync bez opakowywania w `Promise`, a przy wyłączonym APM/OTel zwraca wynik `fn(NOOP_CONTEXT)` po jednym sprawdzeniu flagi na `globalThis`).
- **Ważne ostrzeżenie o `using` / `[Symbol.dispose]` (`H-6`):** `scripts/build-package.mjs:104` kompiluje wszystkie pakiety przez `esbuild` z **`target: 'node18'`**, co zamienia `using span = startPerfSpan(...)` w helper `__using` + alokację `_stack = []` + `try/catch/finally` na każdym wywołaniu! Dlatego `startPerfSpan()` ma być API drugorzędnym (`try/finally`), a `measureCheckpoint()` jest jedynym zalecanym API zero-alloc.
- **Zestaw funkcji:** `defineCheckpoint(...)`, `registerCheckpointDefinitions(...)`, `measureCheckpoint(...)`, `startPerfSpan(...)`, `incrementCheckpointCounter(...)`, `recordCheckpointGauge(...)`.
- **Odroczenie `checkpoints.ts` w `yarn generate` do Fazy 2 (`H-6`):** W `BACKWARD_COMPATIBILITY.md` §1 pliki auto-discovery są `FROZEN` od momentu publikacji. W **MVP v1.0** definicje rejestrujemy programowo (w `di.ts` lub bezpośrednio), aby przetestować ergonomię zanim zamrozimy nowy plik konwencyjny `checkpoints.ts`.

### 7.2 Strażniki kardynalności, PII i brak podwójnego zliczania (`H-3`)

1. **Budżet łącznych kombinacji per `CheckpointId` (nie per pojedynczy tag!):** Dopuszczanie `3 tagów × 32 wartości` dawałoby $32^3 = 32\,768$ serii na jeden checkpoint. Zamiast tego narzucamy twardy limit **łącznych kombinacji `(checkpointId, tagsKey)`**:
   - **MVP v1.0:** maks. **1 tag × 16 wartości** (twardy sufit **24 kombinacje** na `CheckpointId`; nadmiar → `__other__`).
   - **MVP v1.1:** maks. 2 tagi w ramach wspólnego sufitu **32 kombinacje** na `CheckpointId`.
   - Jeśli `defineCheckpoint()` nie deklaruje `allowedTags`, tagi są **pomijane w metrykach** (mogą trafiać wyłącznie do `spanAttributes` w próbkach slow).
2. **Ochrona przed PII klienta (np. `orderNumber`, `customerName`):** Czarna lista kluczy (`tenantid`, `organizationid`, `userid`, `email`, `ip`, `*id`, `SECRET_KEY_RE`), filtr regex wartości (UUID/email → `__redacted__`), a w dokumentacji silne zalecenie podawania zamkniętej listy **`allowedValues`** w `defineCheckpoint`.
3. **Walidacja `O(1)` w hot path:** Zwalidowane `CheckpointId` (`^[a-z][a-z0-9_]{1,31}(\.[a-z][a-z0-9_]{1,47}){1,3}$`, maks. 500 ID per proces) keszowane w `Set<string>`, by unikać regexów na gorącej ścieżce.
4. **Jedna bramka bez double-counting:** Wywołanie `measureCheckpoint()` emituje raz do `ApmSink` i (gdy aktywny OTel) raz do `TelemetryRuntime` z flagą pomijającą wtórny fan-out APM. Czas `app` w Request Time Breakdown pozostaje ekskluzywny względem równoległych faz SQL/Cache, natomiast checkpointy prezentowane są w dedykowanej sekcji *Dev Checkpoints* jako czasy inkluzywne.

---

## 8. Architektura systemu, Pluggable Storage Drivers (POZA główną bazą) i niski narzut

### 8.1 Porównanie wariantów architektury ingestion

| Wariant | Zasada działania | Narzut CPU | Zewnętrzne zależności | Wybór |
|---|---|---|---|---|
| **A: Sam in-process pre-agregator + driver** | Agregacja w RAM + async flush do `ApmSink`. | Najniższy (~0.3–0.8%) | Brak (tylko cel storage) | Brak spójności z OTel / `#9347` |
| **B: Pełny `NodeSDK` OTel z lokalnym procesorem** | Zawsze uruchamia `@opentelemetry/sdk-node`. | Wyższy (~2–5%+) | Ciężki graf `@opentelemetry/*` (`#10038`) | Zbyt ciężki dla wbudowanego APM |
| **C: Sidecar OTel Collector + UI jako Query Proxy** | Aplikacja wysyła OTLP do sidecara, UI odpytuje TSDB. | Średni (~1.5–3%) | Wymusza zewnętrzny stack (Collector + TSDB) | Wysoki próg wejścia dla klientów |
| **D (Rekomendowany): Hybrydowy** | Wielo-obserwatorowy `TelemetryRuntime` + lekki pre-agregator w RAM (bez `@opentelemetry/*`) → wymienny `ApmStorageDriver` + **opcjonalny** równoległy fan-out OTLP. | **Bardzo niski (~0.5–1.2%)** | **Brak** w trybie domyślnym; pełna synergia z `#9347` gdy włączony OTLP | **WYBRANY** |

```mermaid
flowchart LR
    subgraph App["Proces Open Mercato (Web Pod / Worker / CLI)"]
        direction TB
        HP["Hot Path: route.ts / CacheService.get / attachPoolQueryObserver / measureCheckpoint"]
        ALS["Izolowany ApmRequestTraceContext (ALS na globalThis) + Multi-Observer TelemetryRuntime"]
        AGG["Double-Buffered Pre-Aggregator w RAM (1m okna, Uint32Array, limit <= 16-32 MB)"]
        TAIL["Tail Sampler (slow / 5xx, limitowane sample)"]
        CB["Fail-Open Circuit Breaker + Flusher na zamknięciu minuty (oraz 10s saturacji)"]
        OTEL["Opcjonalnie: OTLP Fan-Out (gdy TELEMETRY_BACKEND=otlp)"]

        HP -->|O(1) zero await| ALS
        ALS --> AGG
        ALS --> TAIL
        ALS -.->|równolegle| OTEL
        AGG -->|swap 1x/min| CB
        TAIL --> CB
    end

    subgraph External["Zewnętrzny Magazyn APM (POZA główną bazą aplikacji)"]
        PG[("MVP v1.0: Dedykowany Postgres<br/>OM_APM_DATABASE_URL<br/>(Guard: same_as_app_database + same_pg_cluster)")]
        EXT[("v1.1 / Faza 2: TimescaleDB / dev-SQLite /<br/>ClickHouse / Prometheus + Tempo (#9347)")]
    end

    subgraph Admin["Panel Admina (Superadmin only)"]
        UI["Settings -> System -> Performance Monitoring<br/>(/api/apm/* -> ApmQueryStore)"]
    end

    CB -->|suppressTracing() + batch INSERT, timeout 3s| PG
    CB -.->|pluggable ApmStorageDriver| EXT
    OTEL -.->|OTLP| EXT
    UI -->|agregacja histogramów multi-pod| PG
    UI -.-> EXT
```

### 8.2 Porównanie wymiennych sterowników magazynu (`ApmStorageDriver` — wszystkie poza główną DB)

| Backend (poza główną bazą aplikacji) | Zapis wielopodowy & Percentyle | Baseline 30–90d & Key Queries | Próg operacyjny i gotowość K8s | Decyzja etapowania |
|---|---|---|---|---|
| **1. Dedykowany PostgreSQL (natywne partycje dzienne PG 15+)** | Pełne — addytywne wektory histogramów `int4[]` sumowane w SQL. | **Tak** — 1m/5m/1h rollupy + znormalizowane SQL + *slow samples*; retencja via `DROP TABLE` partycji. | **Najniższy próg wejścia** dla klientów Enterprise; pełne K8s/multi-pod. | **MVP v1.0 (Jedyny driver produkcyjny)** |
| **2. TimescaleDB** *(rozszerzenie na dedykowanym PG)* | Jak wyżej, z szybszą kompresją i `add_retention_policy`. | Jak wyżej, mniejszy narzut utrzymania partycji. | Wymaga obrazu/usługi z TimescaleDB. | **MVP v1.1** (auto-detekcja w driverze `postgres`) |
| **3. Embedded SQLite / DuckDB** | **Nie** — rozproszenie danych między replikami, lock/korupcja na NFS. | Tylko lokalny single-node. | Zerowy próg dla dev/demo; **zakaz w multi-pod prod**. | **MVP v1.1 (DEV / Eval ONLY)** |
| **4. ClickHouse** | Znakomite (`AggregatingMergeTree` / TDigest). | Idealne dla ogromnego ruchu i długiej retencji. | Osobny klaster ClickHouse (wyższy koszt utrzymania). | **Faza 2 (High-Scale)** |
| **5. Prometheus / VictoriaMetrics (+ Tempo)** | Znakomite (`histogram_quantile`). | Dobre do metryk, **brak tekstów SQL/śladów bez Tempo**. | Świetna synergia z Issue **`#9347` (Grafana Bundle)**. | **Faza 2 (Observability Bundle `#9347`)** |
| **6. Redis / Valkey Ring-Buffer** | Ograniczone. | **Nie** — zbyt drogi RAM na 14–90 dni historii baseline. | Tylko jako bufor przejściowy, nie magazyn główny. | **Odrzucony jako magazyn główny** |

### 8.3 Skorygowany 3-warstwowy model zapisu PG eliminujący 40× eksplozję i MVCC bloat (`C-3`)

Challenger Gate wykazał, że propozycja zapisu 1-minutowych bucketów per `instance_id` z flushem co 15 s (4 nadpisania `INSERT ... ON CONFLICT DO UPDATE` na każdy wiersz) przy 20 podach i limicie 500 tras + 500 SQL wygenerowałaby **28,8 mln wierszy/dobę, 86,4 mln martwych krotek/dobę i ~181 GB w 14 dni** (40× więcej niż początkowo szacowano!).

**Przyjęta poprawka architektoniczna (3 warstwy):**
1. **Warstwa `apm_buckets_1m` (per `instance_id`, retencja 24–48h):** Pody agregują ruch przez **pełną minutę** w podwójnym buforze RAM i wykonują **jeden czysty `INSERT`** zamkniętego 1-minutowego bucketu (z `ON CONFLICT` wyłącznie jako rzadkie zabezpieczenie po retry). Redukuje to ruch WAL o ~75% i niemal eliminuje martwe krotki (przy 20 podach @30% aktywnych wymiarów to `~7,8 GB` za 48h zamiast `181 GB`!).
2. **Warstwa `apm_buckets_5m` (klastrowa, BEZ `instance_id`, retencja 14–30 dni):** Cykliczny rollup co 5 minut sumuje wektory histogramów i liczniki Apdex ze wszystkich podów do stałych **`~288 tys. wierszy/dobę` (`~1,8 GB` na 14 dni niezależnie od liczby podów!)** — to z tej tabeli korzystają główne widoki UI i detekcja anomalii.
3. **Warstwa `apm_buckets_1h` (klastrowa, retencja 60–90 dni):** Maks. **`~24 tys. wierszy/dobę` (`~0,3 GB` na 90 dni)** — wyłączne źródło przeliczania Dynamicznego Baseline'u.
- *(Osobny, maleńki strumień co 10 s obsługuje wyłącznie bieżące próbki saturacji oraz tail-sampled incydenty).*

### 8.4 Dwupoziomowy guard przeciwko „Same-DB” (`C-4`)

Samo porównanie stringów URL lub `inet_server_addr()` zawodzi za PgBouncerem, RDS Proxy, aliasami DNS lub Unix socketem, a osobna baza logiczna utworzona na tym samym serwerze PostgreSQL współdzieli z aplikacją CPU, IOPS dysku i WAL. Dlatego `@open-mercato/enterprise-apm-driver-postgres` wdroży **dwupoziomowy guard bez wymagania uprawnień superusera**:
1. **Poziom 1 — Ta sama baza logiczna (`same_as_app_database` → TWARDY BLOK bez obejścia):** porównanie krotki `(pg_postmaster_start_time(), current_database(), oid z pg_database)` między pulą aplikacji a pulą APM + sprawdzenie braku tabel rdzenia (`mikro_orm_migrations`, `tenants`, `users`).
2. **Poziom 2 — Osobna baza logiczna na tym samym klastrze PG (`same_pg_cluster_shared_resources`):** różny `current_database()`/`oid`, lecz identyczne `pg_postmaster_start_time()` i `version()` (+ zgodny `inet_server_addr`/`port`). W `dev` emituje ostrzeżenie w logach i żółty banner w UI; w **`NODE_ENV === 'production'` domyślnie blokuje start**, chyba że operator jawnie zaakceptuje współdzielenie zasobów flagą `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`.

### 8.5 Budżet narzutu (`< 1–2% CPU`) i odporność
- **Zero blokowania hot path:** zero `await`, zero I/O, zero `JSON.stringify`; tylko `performance.now()` i inkrementacja `Uint32Array`.
- **Ograniczona pamięć (<= 16–32 MB/pod):** twarde limity serii w buforze (`500` tras + `500` SQL + `200` checkpointów → nadmiar do `__overflow__`).
- **Fail-Open Circuit Breaker:** 3 kolejne błędy/timeouty (timeout zapisu `3000 ms`) otwierają obwód na `30 s`–`300 s`, zwalniając bufory w RAM bez powodowania błędów HTTP 500 ani OOM w aplikacji.

---

## 9. Opcjonalność, granica OSS ↔ Enterprise, bezpieczeństwo i Superadmin vs Multi-Tenant

### 9.1 Podział pakietów i bramki opcjonalności
- **OSS (`@open-mercato/shared`, `@open-mercato/cache`, `@open-mercato/telemetry`, `@open-mercato/cli`):**
  - Addytywny rejestr `ApmSink` i multi-observer `TelemetryRuntime`, izolowany `ApmRequestTraceContext` (ALS na `globalThis`), zoptymalizowany `sanitizeSqlStatement()` w `shared`, `checkpoints.ts` (Dev API), kontrakt `lib/apm/driver.ts` (wzorzec `kms-driver.ts`), liczniki hit/miss w `CacheService.get()`, generator CLI `apm-drivers.ts`. **Zero zależności od `@open-mercato/enterprise`.**
- **Enterprise (`@open-mercato/enterprise/modules/apm`, `@open-mercato/enterprise-apm-kit`, `@open-mercato/enterprise-apm-driver-postgres`):**
  - Cały silnik pre-agregacji, obliczanie baseline'u, API `/api/apm/*`, panel UI, zero encji w głównej bazie (`brak katalogu data/`).
- **Włączanie i 3 punkty bootstrapu (`H-2`):**
  - Bramka modułu `OM_ENABLE_ENTERPRISE_MODULES_APM=false` (opt-in w `apps/mercato/src/modules.ts` nawet przy `OM_ENABLE_ENTERPRISE_MODULES=true`) + kill switch `OM_APM_ENABLED=false` + przełącznik `pauseCollection` w panelu.
  - Lekki bootstrap w **3 miejscach** (`apps/mercato/src/instrumentation.ts` + `packages/create-app/template`, `packages/queue/src/worker/runner.ts` z flush przed `SIGTERM`, `packages/cli/src/bin.ts`) — **niezależnie** od `TELEMETRY_BACKEND`, bez ładowania ciężkiego `@opentelemetry/*` (`#10038`) w trybie APM-only i bez blokowania `register()` przez synchroniczny `await probe()`.

### 9.2 Bezpieczeństwo, RBAC i izolacja od Phone-Home
- **RBAC (wzorzec `database_usage`):** `apm.view`, `apm.manage` (`dependsOn: ['apm.view']`), weryfikowane przez `isLiveInstallationSuperAdmin(em, auth)` (nigdy `requireRoles`, odrzucenie tokenów delegowanych), nagłówek `Cache-Control: private, no-store`, `404` gdy wyłączone. Poświadczenia `OM_APM_DATABASE_URL` wyłącznie w env/sekretach, maskowane przez `redactSettings()`.
- **Izolacja od Phone-Home (`#2501`/`#2502`):** Żadne dane APM, SQL, trasy ani statystyki nie trafiają do przyszłego `@open-mercato/telemetry-client`. Jedynym śladem może być obecność `'apm'` w `enabledModules[]`.

### 9.3 Analiza kompromisu: Superadmin-only vs Per-Tenant (`M-1`)

| Wariant | Kardynalność i Storage (30 dni) | Jakość Baseline'u | Prywatność i wartość diagnostyczna |
|---|---|---|---|
| **1. Pełne Per-Tenant** *(wszystkie serie z `tenantId`)* | Dla 500–2000 tenantów **eksplozja $500\text{–}2000\times$** (~1–4 mln serii, 100–300 GB/mies.). | **Słaba** dla 80% tenantów (zbyt mały ruch, ciągły stan `learning`). Dodatkowo dzielenie globalnego `pg.Pool`/Event Loopa per tenant jest fizyczną fikcją. | Wysokie ryzyko wycieku metadanych sąsiadów przy udostępnieniu panelu tenantom. |
| **2. Czyste Superadmin-only** | Stałe `~2 000` serii (~1–3 GB/mies.). | **Wysoka** na ruchu zagregowanym. | Bezpieczne, ale w sytuacji awarii na instancji współdzielonej operator nie wie, *który* tenant zatyka pulę PG. |
| **3. Rekomendowany: Superadmin-First + kontrolowana atrybucja** | Stałe `~2 000` serii + w v1.1 stałe $O(K=20)$ rekordów na 5 min. | **Wysoka** (globalny baseline) + natychmiastowa identyfikacja *Noisy Neighbor*. | Panel wyłącznie dla superadmina + flaga **`OM_APM_TENANT_ATTRIBUTION = off \| samples \| top_k`** (dla klientów regulowanych pełne `off`). |

**Rekomendacja:**
- **MVP v1.0:** Panel wyłącznie dla **superadmina**; serie czasowe 100% **bez `tenantId`**. Jedynie próbki *slow/error* opcjonalnie zawierają UUID `tenantId` (domyślnie `samples`, z łatwym przełączeniem na `off`).
- **MVP v1.1:** **Dwa niezależne szkice *Space-Saving Top-K (K=20)*** (osobno wg `API Time` i wg `DB Time / Errors`, bo pojedyncza waga zgubiłaby szybkie burze błędów `500`).
- **Faza 2:** Opcjonalne przypięcie do 10 VIP tenantów (`APM_PINNED_TENANT_IDS`) nadal tylko w panelu superadmina.

---

## 10. Koncepcja UX Panelu Administracyjnego (`Settings → System → Performance Monitoring`)

Zgodnie z `.ai/ui-backend-components.md` i `.ai/ds-rules.md` panel powstaje w dziale `Settings → System` na gotowych komponentach `@open-mercato/ui` (`Page`, `KpiCard`, `LineChart`, `BarChart`, `Sparkline`, `TopNTable`, `DataTable`, `DetailFieldsSection`, `CrudForm`, tokeny `CHART_COLORS`, brak surowych kolorów statusów, pełne i18n).

- **Korekta z Challenger Gate (`M-3`):** Ponieważ `packages/ui/src/backend/charts/LineChartImpl.tsx:56-126` nie wspiera jeszcze wykresów pasmowych `[Band_low, Band_high]` ani skumulowanego `AreaChart`, w **MVP v1.0** pasmo baseline'u rysujemy na istniejącym `LineChart` jako **linie odniesienia** (`p95`, `baseline_median`, `baseline_upper`), a 4-warstwowy Time Breakdown za pomocą `BarChart` — bez blokowania startu na refaktor `@open-mercato/ui`.
- **Odchudzona architektura zakładek:**
  - **MVP v1.0 (4 zakładki):**
    1. **Overview & Health:** `KpiCard` (Apdex, API `p95`/`avg`, Throughput/RPM, `5xx %` i osobno `409 %`, **Shared App Cache Hit Ratio**), wykres latencji z liniami baseline'u, wykres 4-warstwowego breakdownu oraz karty `Runtime & PG Pool` + `Top 5 Endpoints & Queries`.
    2. **Endpoints & Workers:** `SegmentedControl` (`HTTP API` | `Queue Workers`), tabela z sortowaniem po *Total Time Impact* (`calls × avg`), `p50`/`p95`/`p99`/`avg`, `409 %`, `5xx %`, Apdex + widok szczegółowy trasy z powiązanymi zapytaniami i rzadkimi outlierami `lowSampleSlowTags`.
    3. **Key Queries & Slow Samples:** Tabela odcisków SQL (bez PII) wg *Total DB Time*, z ostatnimi próbkami *slow/error* (opcjonalnie z UUID tenanta).
    4. **Dev Checkpoints & Driver Health:** Auto-lista metryk z `defineCheckpoint()` / ad-hoc + status sterownika `probe()`, stan *circuit breakera*, liczniki dropów kardynalności, test połączenia i ustawienia progów/retencji.
  - **MVP v1.1 (6 zakładek):** Wydzielenie osobnego widoku **Cache & Saturation** (8 warstw breakdownu + KMS DEK cache), **Slow Traces (Waterfall)** oraz **Noisy Neighbors (Top-K)** + odznaki **N+1**.
  - **Faza 2:** Zakładka **Frontend / Browser RUM** + głębokie linki `Open trace` do zewnętrznego Tempo/Grafany (`#9347`).

---

## 11. Podsumowanie Challenger Gate i Rozstrzygnięcie Sprzeczności

Niezależny przegląd Red-Team (`05-challenger-gate.md`) wystawił projektowi przed specyfikacją ocenę **`CHANGES REQUIRED`** (16 znalezisk: **5 CRITICAL, 6 HIGH, 3 MEDIUM, 2 STRATEGIC**):

| Kategoria | Kluczowe ustalenia Challenger Gate włączone do niniejszego raportu |
|---|---|
| **CRITICAL (`C-1..C-5`)** | • `C-1`: Kolizja z zamrożonym `Object.freeze(facade)` Enterprise RLS, fałszywe N+1 z `set_config`, obsługa `callback`/`Submittable` w `pg.Pool`, rekurencyjna samo-instrumentacja OTLP na bazie APM (`suppressTracing()`), pominięte pule `search`/`pgvector`.<br>• `C-2`: `requestScopeSlots` w `request-scope.ts:162` nie jest na `globalThis`, równoległe `Promise.allSettled` w `events/src/bus.ts:582` mieszają sloty, wyścig przy streamach `Response` i podwójne zliczanie `em.find()` wewnątrz `findWithDecryption`.<br>• `C-3`: Zapis 1m z flushem co 15s dałby przy 20 podach 181 GB w 14 dni i 19× MVCC bloat → przejście na **1 czysty `INSERT` zamkniętej minuty (24–48h) → 5m rollup klastrowy (14–30d) → 1h rollup (60–90d)**.<br>• `C-4`: Uodpornienie guarda `same_as_app_database` (PgBouncer/aliasy) oraz dodanie detekcji **osobnej bazy na tym samym klastrze PG** bez superusera.<br>• `C-5`: Cięcie skumulowanego zakresu na realne **MVP v1.0 → v1.1 → Faza 2** + uzgodnienie 10 sprzeczności między raportami cząstkowymi. |
| **HIGH (`H-1..H-6`)** | • `H-1`: Empiryczny dowód wolnego `text.slice` w `sanitize-sql.ts` (do 1.16 ms dla `IN(5000)`), 0% trafień LRU po `rawSqlPrefix` dla MikroORM v7 i błąd cięcia przed tokenizacją.<br>• `H-2`: Konieczność bootstrapu także w `worker/runner.ts` i `cli/bin.ts` (niezależnie od `TELEMETRY_BACKEND`), bez ciężkiego `@opentelemetry/*` (`#10038`) i bez `await probe()` w `register()`.<br>• `H-3`: Eksplozja $32^3$ w Checkpoints API → budżet łącznych kombinacji na ID; brak podwójnego emitowania.<br>• `H-4`: 4 tryby awarii Double-MAD (DST, miesiąc ERP/święta, „Boiling Frog” +3%/tyg., rzadkie trasy B2B) i ich mitigacje.<br>• `H-5`: 5 lokalnych cache'y omijających `CacheService` (`rbacDefaultCache`, `derivedTenantKeys`), `null` w `split`, podwójne liczenie w `withDependencyFallback`, wykluczenie `has()`.<br>• `H-6`: `esbuild` w `build-package.mjs:104` kompiluje do `target: 'node18'` (koszt `[Symbol.dispose]`) + ryzyko wczesnego zamrożenia `checkpoints.ts` w `BACKWARD_COMPATIBILITY.md`. |
| **MEDIUM (`M-1..M-3`)** | • `M-1`: Dwa osobne szkice Space-Saving Top-K + tryb opt-out `OM_APM_TENANT_ATTRIBUTION=off`.<br>• `M-2`: Rejestracja `401/403/429/503` w `route.ts` (bez `404` skanerów) i dodanie `'409'` do kontraktu `ApmHistogramBucketInput`.<br>• `M-3`: Ograniczenie `LineChartImpl.tsx` w `@open-mercato/ui` — obejście na `LineChart` + `BarChart` w MVP v1.0. |
| **STRATEGIC (`S-1..S-2`)** | • `S-1`: Spójne pozycjonowanie z Issue `#9347` i przyszłe wycofanie `newrelic@^14.3.9`.<br>• `S-2`: **Obowiązkowy 5-dniowy PoC benchmarku `< 1–2% CPU`** na dwu-VPS-owym harnessie `performance-testing` przed pełną implementacją. |

---

## 12. Rekomendowana Mapa Drogowa i Otwarte Decyzje przed `om-spec-writing`

### 12.1 Mapa drogowa (MVP v1.0 → MVP v1.1 → Faza 2 → Out-of-Scope)

| Obszar | **Krok 0: 5-dniowy PoC (`S-2`)** | **MVP v1.0 (4–6 tyg. — core value, niskie ryzyko)** | **MVP v1.1 (+3–4 tyg. — deep dive)** | **Faza 2 (Skala, `#9347`, RUM)** |
|---|---|---|---|---|
| **Fundament i izolacja** | Liniowy `sanitizeSqlStatement` + `attachPoolQueryObserver` + `CacheService` counter + 1m bufor do osobnego PG; test A/B na `performance-testing` (6 replik, walidacja `< 1–2% CPU`). | Multi-observer `TelemetryRuntime` + `ApmRequestTraceContext` + bootstrap (`instrumentation.ts`, `worker/runner.ts`, `cli/bin.ts`, `create-app`), RBAC superadmina (`apm.view`, `apm.manage`). | — | Pełna synergia z `#9347` (*Grafana Bundle*), `apm.automation` (API/MCP). |
| **Storage poza główną DB** | Weryfikacja zapisu `1m` i ruchu WAL na oddzielnej instancji PG. | **1 driver:** `@open-mercato/enterprise-apm-driver-postgres` (natywne partycje dzienne PG 15+), **1m → 5m → 1h**, dwupoziomowy guard `same_as_app_database` + `same_pg_cluster`. | Auto-detekcja **TimescaleDB** + opcjonalny **dev-only SQLite** (twardo single-node). | Drivery **ClickHouse** oraz **Prometheus / VictoriaMetrics + Tempo** (`#9347`). |
| **Instrumentacja i Kwerendy** | Empiryczny profil kosztu CPU/RAM przy 1000 req/s i dużych `IN (...)`. | HTTP (`409` osobno, zwroty `401/403/429/503`), **4 warstwy breakdownu**, Shared App Cache Hit Ratio, `pg.Pool` Key Queries + slow samples, Runtime/PG Pool (korekta `-20ms`), Queue Workers. | **8 warstw breakdownu** (`decryption`, `umes_enrichers`, `external_http`, `queue`), pule `search`/`pgvector`, **N+1 Detector**, KMS DEK cache metrics. | Opcjonalny fail-soft poller `pg_stat_statements` (delty) + On-Demand `EXPLAIN` (`SELECT` only, `READ ONLY`), **Browser RUM Lane 1** na tym samym driverze. |
| **Baseline & Dev API & Tenanci** | — | Uproszczony Double-MAD (`is_weekend × hour`, 14–28d) + **sufit SLO** + `lowSampleSlowTags`; `measureCheckpoint()` (programowa rejestracja, 1 tag × 16 wart.); UUID `tenantId` tylko na slow samples (`off\|samples`). | Pełne **168 slotów** (`OM_APM_TIMEZONE`), okna `maintenance`, **90d kotwica dryfu**; 2 tagi (32 komb.); **2 szkice Space-Saving Top-K (K=20)**. | Auto-discovery `checkpoints.ts` w `yarn generate`, korelacja międzywarstwowa i alerty webhook/notyfikacje, `APM_PINNED_TENANT_IDS` (max 10 VIP). |
| **UI (`Settings → System`)** | — | **4 zakładki** na istniejącym `LineChart`/`BarChart`/`DataTable`/`KpiCard`. | **6 zakładek** (+ *Cache & Saturation*, *Slow Traces Waterfall*, *Noisy Neighbors*). | Zakładka *Frontend / Browser RUM*, eksport raportów, linki Tempo/Grafana. |

**Świadomie poza zakresem (Out-of-Scope):** porównywanie wydajności między wersjami aplikacji i raporty regresji wydań (zgodnie z wymaganiem), składowanie metryk APM w głównej bazie aplikacji, ciągłe profilowanie CPU (flamegraphs eBPF) i agregacja logów (Loki — domena `#9347`), udostępnianie panelu APM zwykłym administratorom tenantów w MVP, wysyłanie danych APM do anonimowej telemetrii *phone-home*.

### 12.2 Otwarte decyzje przed przejściem do `om-spec-writing`

1. **Akceptacja Bramki PoC (`S-2`) i etapowania MVP v1.0 → v1.1:** Czy uruchamiamy najpierw 5-dniowy PoC benchmarku `< 1–2% CPU` na `performance-testing` oraz zamykamy v1.0 do 4 zakładek i 1 drivera PG? *(Rekomendacja: Tak — minimalizuje ryzyko narzutu i dostarcza działający produkt w 4–6 tygodni).*
2. **Polityka dla osobnej bazy na tym samym serwerze PG (`same_pg_cluster`):** Czy w `NODE_ENV=production` osobna baza logiczna na tym samym hoście PostgreSQL co aplikacja ma być **domyślnie blokowana** z flagą `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`, czy wystarczy wyraźne ostrzeżenie w UI/logach? *(Rekomendacja: Domyślna blokada z jawnym opt-in, chroni przed złamaniem wymogu CTO).*
3. **Domyślna wartość `OM_APM_TENANT_ATTRIBUTION`:** Czy w MVP v1.0 próbki *slow/error* mają domyślnie zapisywać UUID `tenantId` (`samples`, z opcją wyłączenia `off`), czy domyślnie `off` (z jawnym włączeniem przez operatora)? *(Rekomendacja: `samples` domyślnie, `off` dla środowisk ściśle regulowanych).*
4. **Korelacja z Browser RUM (Faza 2) i `Server-Timing`:** Czy potwierdzamy przeniesienie storage z wcześniejszego raportu RUM z głównego Postgresa na wspólny zewnętrzny `ApmStorageDriver` w Fazie 2? *(Rekomendacja: Tak — pełna spójność z wymogiem CTO).*
5. **Kierunek wobec `newrelic@^14.3.9`:** Czy równolegle otwieramy wątek wycofania obowiązkowej zależności `newrelic` z `apps/mercato` i `create-app/template` zgodnie z `BACKWARD_COMPATIBILITY.md`? *(Rekomendacja: Tak, osobny mały PR).*
6. **Krótka synchronizacja w zespole przed specyfikacją:**
   - **Patryk Tomczyk (`@patzick`):** wnioski z `module-telemetry` (`#3760`) i status prac nad agregacją metryk/błędów,
   - **Patryk Andrzejewski (`@andrzejewsky`):** wykorzystanie wzorca `requestCost.ts` (`#11449`) i cold-importu `#10038`,
   - **Piotr Karwatka (`@pkarw`):** granica produktowa między wbudowanym APM (Zero-Infra) a pakietem Grafana Bundle (`#9347`) oraz potwierdzenie braku styku z `#2502`,
   - **Jakub Tomaszewski (`@jtomaszewski`):** potwierdzenie zamknięcia `#5440` i spójności w `BrowserTelemetry.tsx` pod Fazę 2.
