# Raport z researchu: Opcjonalny moduł Enterprise APM w Open Mercato

**Data:** 2026-12-08, stan na 2026-12-15 (rewizja v12.4 — profil CPU PoC: źródło narzutu i wymagania dla ścieżki SQL; v12.3 — decyzje: limit odcisków, długie teksty SQL, zamykanie kontekstu requestu, Grafana Bundle poza zakresem; v12.2 — poprawki po weryfikacji v12.1; v12.1 — przegląd spójności v12 z wynikami Fazy 0, kodem PoC i `origin/main`; v12 — wyniki Fazy 0 z follow-upem i decyzje z nich wynikające, §8.5, §11.6; poprzednie rewizje v1–v11, tabele znalezisk Challenger Gate i Architecture Review `R-01`–`R-16` oraz historia decyzji są w historii gita tego pliku, ostatnia pełna wersja: commit `b14537a122c`).
**Baza kodu:** `origin/main` `85ef0fec35` (audyt), pomiary na `upstream/main` `32ce1a5753` (v8), `perf/apm-variants@9b0c6e7ad9` (baza `9cf87d00ae`, v9) i PoC Fazy 0 `poc/apm-phase0@e160d69322` (draft PR `#12432`, v11); statusy PR/issues sprawdzone na `origin/main` `7c6230e651` (2026-12-12), statusy PR/issues, bramkowanie metryk (§9.1) i błędne odwołania `plik:linia` ponownie na `origin/main` `c3c63ff2a82` (2026-12-15); pozostałe numery linii dotyczą bazy audytu.
**Zakres:** audyt kodu i PR-ów `open-mercato`, audyt `open-mercato/performance-testing@perf` (`7e5456a5`), pomiary wydajności Tier M, standardy APM i strategia baseline'u, monitorowanie kluczowych kwerend, przyjmowanie metryk developerskich, wymienne drivery magazynu poza główną bazą, plan **Faza 0 (PoC) → MVP v1.0 → MVP v1.1 → Faza 2**.
**Status:** read-only research przed `om-spec-writing`.

> **Konwencja:** rozdzielamy **zweryfikowane fakty** (pliki, linie, SHA, numery PR/issue), **hipotezy** (szacunki do potwierdzenia w Fazie 0 lub backtestingu) i **rekomendacje**. Ustalenia przeglądów (Challenger Gate `C-*`/`H-*`/`M-*`/`S-*`, Architecture Review `R-*`) i decyzje architekta (`A1`–`A5`, `B1`–`B4`) są wbudowane w treść; identyfikatory zostawiono tam, gdzie pomagają odnaleźć uzasadnienie w historii.

---

## 1. Executive Summary

1. **Czy APM już istnieje?** Nie. W `packages/enterprise`, `packages/core`, `packages/telemetry` ani w otwartych PR-ach nie ma modułu APM. Istnieją powiązane mechanizmy: serwerowy OTel z samplerem saturacji runtime/puli PG, opt-in Browser RUM, `Settings → System → Module Telemetry` (`#3760`), `requestCost.ts` (tylko testy integracyjne) i niezaimplementowany spec *Phone Home* (`#2502`). Większość instrumentacji OSS potrzebnej APM jest już na `main` (cache, kolejki, `CommandBus`, szyfrowanie, konflikty `409`, pule PG, enrichery) — §2, §11.4.
2. **Co reużyć?** Z `open-mercato`: dispatcher HTTP, `om.*` metryki z §2, liniowy tokenizer `sanitizeSqlStatement`, `requestScopeSlots`, propagację W3C `traceparent`, wzorzec pluggable driverów i model audytu `database_usage`. Z `performance-testing@perf`: wyłącznie logikę domenową (bramki próbek, rozdział konfliktów od `5xx`, `lowSampleSlowTags`, podłoga szumu) oraz harness jako bramkę narzutu (Faza 0 i wydanie v1.0); nie jest to kolektor produkcyjny (§3).
3. **Baseline:** SLO z error budgetem są podstawą, baseline je uzupełnia. **v1.0:** SLO + rolling median + jawne stany baseline'u + ręczna rekalibracja. **v1.1 (po backtestingu):** sezonowy Double-MAD na `apm_buckets_1h` z ochroną przed zatruciem i 90-dniową kotwicą dryfu (§5).
4. **Kluczowe kwerendy:** `attachPoolQueryObserver` na `pg.Pool` w istniejącym punkcie `mikro.ts:513-517` (przed granicą RLS) + **100% fingerprintingu** (sam tokenizer `4,41 µs/SQL` = `0,26%` CPU, §11.1; cała ścieżka SQL APM `<= 5 µs`, §8.5) z limitem domyślnie `2 000` odcisków (konfigurowalnym). *Query Metrics* rozdzielone od *Slow Samples*. v1.1: *Potential N+1* i opcjonalny poller `pg_stat_statements`; Faza 2: bezpieczny On-Demand `EXPLAIN` (§6).
5. **Punkty pomiarowe:** bez publicznego API `checkpoints` w MVP (`B4`). Kod OM używa istniejących helperów `shared` (`withTelemetrySpan`, `recordTelemetryMetric`, `registerTelemetryMetricCollector`); APM przyjmuje metryki generycznie wg konwencji nazw, z limitami cardinality i allowlistą PII na wejściu (§7).
6. **Architektura: wybrany wariant D** — własna lekka ścieżka bez `@opentelemetry/sdk-node` za granicą *ingestion adapter*, ze wspólnymi nazwami OTel SemConv i W3C `traceId`/`spanId`. Wariant B (APM jako konsument OTel SDK) odrzucony pomiarami: nawet `metrics-only` kosztuje `+19,4%` p95 i `+1,53 s` startu. Stub D (`V4`): `srv p95 +0,89%`, start `−0,26 s`, RSS `+3,8 MiB`, `0` błędów; wyłączony (`V4-off`) nieodróżnialny od braku modułu (§8.1, §11.2). **Faza 0** (PoC z I/O, `#12432`) potwierdziła zapis, fail-open, 400 tenantów i wiele podów przy narzucie ~2–3,5% CPU `app` i p95 (n=7; p95 `+3,45%` punktowo ponad budżet `+3%`, CI `[+0,08; +6,82]` go obejmuje; profil CPU: bezpośredni koszt kodu APM `+1,08%` `app` / `+1,33%` worker, w 90–96% ścieżka SQL, do odchudzenia w v1.0); wymaga naprawy podwójnego `rotate()`, który może po cichu zgubić minutę danych (§8.5, §11.6).
7. **Storage poza główną bazą (wymóg CTO):** w MVP jeden driver `@open-mercato/enterprise-apm-driver-postgres` (`OM_APM_DATABASE_URL`, partycje dzienne PG 15+, warstwy `1m → 5m → 1h`, idempotentny zapis, guard same-DB). v1.1: TimescaleDB + dev-SQLite; Faza 2: ClickHouse, Prometheus/VictoriaMetrics + Tempo jako drivery magazynu APM (§8.2–8.4).
8. **Opcjonalność, bezpieczeństwo, tenanci:** moduł opt-in (`OM_ENABLE_ENTERPRISE_MODULES_APM`, `OM_APM_ENABLED`), panel tylko dla superadmina z audytem odczytu próbek, osobna lekka rodzina **Tenant Health** (`O(T)`), tenant **nigdy** nie jest etykietą metryk OTel, zero styku z *Phone Home* (§9).
9. **MVP v1.0:** 4 zakładki w `Settings → System → Performance Monitoring`, driver `postgres`, poprawny Time Breakdown (Wall-Clock vs Cumulative + interval union), HTTP/SLO/Apdex, Tenant Health, konsumpcja gotowych sygnałów OSS (część emitentów wymaga zmiany bramkowania, bo dziś pomija obserwatora APM przy wyłączonym OTel — §9.1), Key Queries + Slow Samples, własny 10s sampler runtime/PG Pool, generyczne metryki custom, telemetry completeness; obserwacja tylko `/api/[...slug]`, puli głównej i read-replik (SSR, login i pule `search`/`pgvector` w v1.1). Faza 0 zakończona (§11.6). Do napisania zostają głównie: ingestion adapter, `attachPoolQueryObserver`, pre-agregator, driver PG i UI (§10, §12).
10. **Pozycjonowanie:** *Built-in / Self-contained Enterprise Application & Tenant Performance Monitoring* (*no external observability stack required*; nie „Zero-Infra”, bo produkcja wymaga osobnej instancji PG). Grafana Bundle (`#9347`) jest poza zakresem (decyzja 2026-12-15); eksport OTLP do zewnętrznych narzędzi zostaje opcją jak dziś. MVP = backend-first; Browser RUM w Fazie 2 na tym samym driverze (§4.2).

---

## 2. Audyt istniejących mechanizmów

### 2.1 Tory telemetrii

W `packages/enterprise/src/modules/` (baza v9 `9cf87d00ae`) jest 11 modułów: `agent_orchestrator`, `backups`, `data_exit`, `database_usage`, `encryption_keys`, `maintenance`, `record_locks`, `security`, `sso`, `system_status_overlays`, `tenant_boundaries` (na `7c6230e651` doszły `branding_profiles` i `privacy` — ten drugi obsługuje RODO, §9.2). Najbliższe tematycznie wątki: Issue `#9347` (*Enterprise Observability bundle*, OPEN), Issue `#2502` (*Usage Telemetry & Phone Home*, OPEN), PR `#11937` (wzorzec Enterprise cloud KMS drivers, MERGED 2026-12-09), PR `#3766` (*Dashboard v2*, OPEN).

| Tor | Lokalizacja i stan | Fakty istotne dla APM |
|---|---|---|
| **Server OTel i saturacja runtime** | `shared/lib/telemetry/runtime.ts`, `telemetry/src/init.ts`, `provider/otlp-provider.ts`, `runtime-metrics.ts` | `packages/shared` ma 0 zależności `@opentelemetry/*`; 19 pakietów OTel to `optionalDependencies` w `packages/telemetry/package.json:51-71`, ładowane dynamicznie (`init.ts:120-123`). Sampler emituje `nodejs.eventloop.utilization`, `nodejs.eventloop.delay.p50/p90/p99` (`resolution: 20 ms`), pamięć, heap i `om.db.pool.*` (wielopulowy kolektor `mikro.ts`, PR `#11976`; pule drugorzędne PR `#12338`). Interwał samplera wyrównany do eksportu OTLP (PR `#12107`, domyślnie `60 s`), buckety rozszerzone o `30/60/300 s` (PR `#12180`). |
| **Redakcja PII i SQL** | `provider/sanitize-sql.ts`, `redacting-span-processor.ts`, `facade/redact.ts` | `sanitize-sql.ts` (PR `#12105`, `#12187`, `#12203`, `#12355`): liniowe sticky `/y`, wszystkie formy literałów PG, zagnieżdżone komentarze, fail-closed, `collapseLists` (`IN`, `ARRAY`, wielowierszowe `VALUES`, od `#12355` także listy `$N`), `maxScanBytes: 65536` z cięciem na granicy tokenów. Zostaje w `packages/telemetry` (`A2`). `redact.ts:91-124` (`redactSpanName`, `SECRET_KEY_RE`, `redactAttributes`) opiera się na denyliście i celowo zostawia UUID; PR `#12340` redaguje wyjątki i `status.message` we wszystkich spanach. |
| **Browser RUM** | `telemetry/src/browser/*`, `POST /api/telemetry/browser-traces` | Proxy OTLP z budżetem `400 req/60s` per user. Issue `#5440` CLOSED (PR `#11953`). |
| **Module Telemetry** | `configs/backend/config/module-telemetry/*`, `shared/lib/modules/resource-usage.ts`, PR `#3760` (`@patzick`), PR `#12121` | Chronione `isLiveInstallationSuperAdmin` i `Cache-Control: private, no-store`. Ograniczenia (Issue `#12101`, OPEN): pliki JSON per PID, brak `tenantId`, 128 próbek na operację, błędne scalanie `Math.max(p95)` między procesami, skażenie `cpuUsage()`/`memoryUsage()` przy współbieżności. |
| **`requestCost.ts`** | PR `#11449` (`@andrzejewsky`) | `countPoolStatementsPerRequest` (`pool.on('connect')` + ALS), aktywne tylko przy `OM_INTEGRATION_TEST=true`. Issue `#10038` (timeout cold importu OTel w CI) CLOSED; koszt cold importu zmierzony w §11.1. |
| **Phone Home** | `.ai/specs/enterprise/2026-06-04-usage-telemetry-phone-home.md` (Draft), Issue `#2502` | Brak kodu klienta. `TelemetryReport` = `installId`, `instance`, `health`, 6 `COUNT(*)`, `enabledModules[]`. Jedyny styk z APM: `'apm'` na tej liście. |
| **Moduły operacyjne, audyt, RODO** | `database_usage`, `data_exit`, `configs/queues-status` (`#7545`), `audit_logs` | `database_usage` jest ściśle globalny, ustanawia wzorzec `isLiveInstallationSuperAdmin` i audytuje odczyty w `accessLogService` (PR `#12123`; ten sam wzorzec w `agent_orchestrator/lib/trace/contentArtifactAccess.ts:83-110` i `configs/lib/queue-job-inspector.ts:187-208`). `data_exit` i `privacy` obsługują eksport (RODO Art. 20) i usuwanie danych (Art. 17; PR `#12220`, `#12304`, `#12398`; spec `gdpr-data-erasure` zastąpiony przez `privacy-dsr-engine`). |

### 2.2 Punkty zaczepienia i kolizje w kodzie

1. **Pojedynczy slot `active` w `runtime.ts` i `registry.ts:17-48`.** `errorReporters` jest już `Set` (PR `#12106`), ale `TelemetryRuntime` i rejestr providerów dopuszczają jednego aktywnego providera. **Decyzja do specu:** nowy seam w `runtime.ts` **wyłącznie dla metryk** — `recordTelemetryMetric` przekazuje punkt do aktywnego providera i do co najwyżej jednego zarejestrowanego obserwatora APM. Spany (`withTelemetrySpan`) pozostają jednoodbiorcze, więc problem niezdefiniowanej semantyki `withSpan` przy N obserwatorach (`B1`) nie dotyczy tego seamu. Obserwator działa bez regexów i alokacji na punkt (wnioski z `#12402`), a bez zarejestrowanego obserwatora koszt to jedno sprawdzenie. Seam sam nie wystarczy: wielu emitentów sprawdza aktywny runtime, zanim wywoła helper, więc w trybie APM-only do obserwatora nie dochodzi większość sygnałów `om.*` (§9.1).
2. **Dispatcher HTTP (`apps/mercato/src/app/api/[...slug]/route.ts`).** `recordHttpDuration(method, routeLabel, status, startedAt)` obejmuje wczesne zwroty `401/403/429/503` (PR `#12109`) i wyjątki sprzed handlera (PR `#12341`), zsynchronizowane z `create-app/template`. **`409` w OM to nie tylko optimistic locking** (także FK `23503`, `UNIQUE` `23505`, `extension_policy_mismatch`, konflikty WMS), dlatego licznik **`om.crud.conflict`** (`kind = optimistic_lock|record_lock|unique_violation|foreign_key_violation`, `resource.kind`, `path = crud|command`) jest emitowany u źródła w `shared/lib/crud/{conflict-metrics,factory,optimistic-lock-command}.ts` (`A1`, PR `#12185`).
3. **Równoległość wewnątrz requestów.** `Promise.all`/`mapWithConcurrency` są powszechne: `customers/api/deals/[id]/route.ts:668-682`, `companies/[id]/route.ts:586-630+`, `people/[id]/route.ts:645-665`, `interactions/route.ts:760-791`, `sales/commands/documents.ts:5761-5782`, `enricher-scope.ts:9,114-118` (`ORGANIZATION_ENRICHER_CONCURRENCY = 4`), `customers/data/enrichers.ts:195-199`, `factory.ts:2222-2231` (na `origin/main` `2429-2438`), `query_index/lib/engine.ts:1932+`. Odejmowanie `T_total − T_db − T_pool − T_cache` jest więc błędne (pomiar: §11.1 Test 5).
4. **`pg.Pool` i Enterprise RLS.** W `shared/lib/db/mikro.ts:513-517` kolejność to `attachPoolErrorHandlers` → `attachPrimaryPoolClientRecovery` → `instrumentPrimaryPool` → `countPoolStatementsPerRequest` → `configureDatabasePool` (przy `OM_TENANT_RLS=on` instaluje `installTenantPoolBoundary`, `enterprise/src/lib/rls/runtime/pool.ts:57-244`). Punkt przed granicą RLS już istnieje, więc `attachPoolQueryObserver` nie wymaga przygotowawczego PR (`B2`). Kolizje RLS: `pool.ts:152,195` zwraca `Object.freeze(facade)`, `pool.ts:135-138` odrzuca zapytania `'submit' in query`, każde `connect()` wykonuje `select set_config('app.current_tenant_id', $1, false)` (`pool.ts:38,97-98`), `OM_TENANT_RLS_POOL_MODE` dopuszcza tylko `direct`/`session`. Poza pulą główną istnieją: pula `search.pgvector` (`search/src/vector/drivers/pgvector/pool.ts:40`, tworzona w `search/src/modules/search/di.ts:192`), pula publikacji `NOTIFY` (`event-transport-provider-postgres/src/transport.ts:122`) i osobny klient `LISTEN` (`:238`) eventów (od PR `#12568`, wcześniej `events/src/bridge.ts`), `cli/maintenance-client.ts`, `scheduler-supervisor.ts`, `rls/migrations.ts`, `backups/postgres.ts`, pula `enterprise.kms` i read-repliki.
5. **ALS, `CommandBus`, eventy i kolejki.**
   - Kilka osobnych ALS: `di/request-scope.ts`, `cache/src/tenantContext.ts`, `shared/lib/db/request.ts`, `shared/lib/db/read-routing.ts` i enterprise `rls/runtime/scope.ts`; `requestScopeSlots` jest na `globalThis` (PR `#12122`), ale `getRequestScopeSlot()` zwraca `null` dla `runInRequestScope` bez `Owned`, a strumienie `Response` trzymają ownership do końca strumienia.
   - `CommandBus` (~550 `registerCommand`, ~314–464 unikalnych ID) emituje span `command <id>` i `om.command.duration{command.id, command.mode, outcome}` po `resolveHandler`, z `command.post_commit = 'deferred'` (PR `#12182`, `#12206`). Ograniczenia: pomiar kończy się przed odroczonym `runPostCommit()`, zagnieżdżone komendy zawierają czas dzieci, a `237/376` customowych mutujących route'ów omija `CommandBus`.
   - `events/src/bus.ts:582-601` (`dispatchQueued`) uruchamia subskrybentów przez `Promise.allSettled` w jednym kontenerze DI i jednym spanie ze zbiorczym retry (Issue `#12100`, OPEN). `events/src/bridge.ts` (od PR `#12568` niezależny od transportu) propaguje W3C `traceparent` w `_trace` (PR `#12108`), podobnie `queue-provider-kit/src/tracing.ts:16-58`.
   - Kolejki: `metadata.tenantId` **nie** nadaje się do obserwacji — `resolveDeclaredDatabaseJobContext` (`shared/lib/db/declarations.ts:101-110`) wiąże z nim kontekst bazy joba, a `query_index/database.ts:46` i `events/database.ts:16` go porównują. Atrybucja dla APM idzie pod osobny klucz `metadata._tenant` (`queue-provider-kit/src/attribution.ts`, PR `#12314`). Metryki: `om.queue.wait_time` (tylko `attemptNumber === 1` w BullMQ i external drivers), `om.queue.job.duration`, `om.queue.job.retries` (`recordJobExecution`, PR `#12180`), `om.queue.job.stalled` (PR `#12104`), `om.queue.job.exhausted` (PR `#12337`); `waiting` ≠ `delayed` (PR `#12111`). Brak osobnej DLQ w BullMQ (`removeOnFail: 1000`).
6. **`CacheService`.** `CacheOperationObserver` wstrzyknięty w `core/bootstrap.ts` emituje `om.cache.operations` (`op`, `outcome`, `strategy`), `om.cache.duration`, `om.cache.fallback_active` (PR `#12188`). Niuanse: 5 lokalnych memo omija `CacheService` (`rbacDefaultCache.ts`, `RbacService.globalSuperAdminCache`, `createBoundedTtlMemo`, `policyMemo.ts`, `COLUMN_CACHE`), w layoucie `split` zapisane `null` liczy się jako `miss` (Issue `#12099`, OPEN), `healthz` używa `cache.healthcheck()`.
7. **Szyfrowanie.** `shared/lib/encryption/metrics.ts` zlicza `om.encryption.dek_cache{cache, outcome}` i czysty czas `decryptFields()` w `om.encryption.decrypt.duration` (PR `#12190`, `#12204`). Rejestrowanie per odszyfrowany rekord było drogie przy OTLP (Issue `#12402`, §11.2); PR `#12404` (MERGED 2026-12-12) zbiera `dek_cache` w liczniki zrzucane paczkami i próbkuje `decrypt.duration`. Obie metryki działają tylko przy aktywnym runtime telemetrii (`isEncryptionMetricsActive()`, §9.1).
8. **Wzorzec pluggable driverów:** kontrakt w `shared` lub `*-kit` → pakiety `packages/*-driver-*` z metadanymi `openMercato.*` → statyczna rejestracja z lazy `load()` w `apps/mercato/src/providers/*.ts` (lustrzanie w `create-app/template`) → generator CLI i loader w `bootstrap-common.ts`. Wzorce: `scheduler-providers` (PR `#12305`), najnowsze `storage-providers` (`#12513`) i `event-transport-providers` (`#12568`), MERGED 2026-12-15; CLI ma 13 generatorów providerów/driverów.
9. **Legacy `newrelic@^14.3.9`:** preload `-r newrelic` oznaczony `@deprecated`, usunięcie w `0.12.0` (PR `#12171`).

---

## 3. Audyt `open-mercato/performance-testing@perf` (`7e5456a5`)

Branch `perf` to syntetyczny harness A/B (`k6/browser`, Caddy, Prometheus/Grafana, skrypty Node w `perf/scripts/**`). Poza `perf/` wnosi seeder `seed-perf` i deterministyczne sortowanie w `search-indexer.ts:959`. OTel Collector (`perf/monitoring/otel-collector.yml:30-37`) kieruje `traces` i `logs` do `nop`.

| Klasyfikacja | Komponenty | Jak wykorzystać / dlaczego odrzucić |
|---|---|---|
| **Reużyć** | `SAMPLE_RULES`, `hasEnoughSamples`, `gatedQuantile` (`stats.mjs:11-16,42-48`); filtr logów Caddy bez PII; PromQL dla metryk runtime (`build-dashboards.mjs:125,157-163`, `prom.mjs:17-27`); bezpieczne flagi PG (`compose.perf.yml:204-208,222-230`: `pg_stat_statements.max=10000`, `track=top`, `track_io_timing=on`, `log_parameter_max_length*=0`, `log_lock_waits=on`) | Bramki wyświetlania (`p95 >= 20`, `p99 >= 100`, z oznaczeniem *low confidence*), higiena proxy/PG w dokumentacji klienta, wzorce PromQL. |
| **Adaptować** | Rozdział `ok`/`409`/`failed` (`http.js:11-24`, `k6csv.mjs`); `worstEndpoints` + `lowSampleSlowTags` (`analysis.mjs:33-57`); próg `max(abs, rel * val)` (`stats.mjs:28-40`); `redactEnv`/`envHash`, `dbPoolPlan`, flagi `watchdog`; kolumny `pg_stat_statements` + `EXPLAIN (generic_plan)`; progi SLO (`workload.json:81`) | `pg_stat_statements` tylko przez delty z obsługą `stats_reset`, bez `reset()`; `EXPLAIN` tylko on-demand w `READ ONLY` na dedykowanej roli. |
| **Odrzucić (niebezpieczne w produkcji)** | `pg_stat_statements_reset()`; `auto_explain.log_analyze=on` bez samplingu, `log_temp_files=0`; `redis_keyspace_hits_total` jako miara cache; `cadvisor privileged`, exporter jako superuser, otwarte porty admina; `docker compose logs`; A/B dwóch runów k6 | `reset()` niszczy statystyki DBA; `auto_explain` grozi degradacją i wyciekiem PII do logów; keyspace Redisa mierzy polling BullMQ, nie `@open-mercato/cache`; logi Compose nie działają na RDS/Neon/K8s. |

**Własny sampler APM:** `startRuntimeMetrics()` (`telemetry/src/runtime-metrics.ts:168`) jest singletonem na `globalThis` z 60-sekundowym timerem OTLP. Współdzielenie go gubiłoby kilkusekundowe piki saturacji i kolidowało z `delay.reset()`/`eventLoopUtilization()`. **APM prowadzi własny 10-sekundowy sampler** (`collectTelemetryMetrics()` dla `om.db.pool.*`, `process.memoryUsage()`, `v8.getHeapSpaceStatistics()`, własna instancja `monitorEventLoopDelay({ resolution: 20 })`), agregujący `max`/`avg` do bucketu 1-minutowego, bez importu `@open-mercato/telemetry`.

---

## 4. Sygnały APM i zakres produktu

### 4.1 Sygnały

Benchmark (New Relic, Datadog, Sentry, OTel SemConv, `pganalyze`, Laravel Pulse, Scout, Skylight): najwyższy stosunek wartości do kosztu dają rzetelne sygnały świadome domeny OM.

- **RED + SLO/Apdex na histogramach.** Bazowe `SECONDS_HISTOGRAM_BUCKETS` (`otlp-provider.ts:291`) kończą się na `10, 30, 60, 300 s`; pre-agregator APM zagęszcza progi wokół typowych SLO (np. `0.15, 0.2, 0.3, 0.4, 2, 3 s`). Sumowanie liczników bucketów między podami jest bezstratne, ale percentyle z histogramu to estymacja interpolowana — dlatego trzymamy **osobne dokładne liczniki spełnienia SLO** (error budget, burn rate) i Apdex.
- **Wiarygodność próbek.** `p50/p95/p99/avg` zawsze z `sample_count`. `p95 >= 20` i `p99 >= 100` to tylko bramka wyświetlania; poniżej `n = 100` (`p95`) i `n = 500` (`p99`) UI oznacza wynik jako **low confidence** i preferuje okna `1h/24h`.
- **Wyróżniki OM:**
  1. **`409` i SLO per klasa operacji.** `om.crud.conflict` rozdziela rodzaje konfliktów. Apdex `T = 300 ms` (`GET`) / `500 ms` (zapisy) to tylko fallback — kontrakt wspiera klasy operacji i nadpisania per trasa (autocomplete `150 ms`, formularze `500–1000 ms`, raporty `3–10 s`). Dwa histogramy latencji: wszystkie requesty oraz `2xx/3xx`, by długie `500/504` nie znikały z wykresu. Wykluczenie konfliktów lock z `Frustrated` wymaga lekkiego sygnału w `ApmRequestTraceContext`.
  2. **Time Breakdown.** Zamiast `T_app = max(0, T_total − Σ)`: (a) **Wall-Clock**, (b) **Cumulative Operation Time** per kategoria (v1.0: `db_sql`, `db_pool_wait`, `cache`; v1.1: `decryption`, `umes_enrichers`, `external_http`, `queue`) — może przekraczać Wall-Clock, (c) **Unattributed Wall Time** z **interval union** przedziałów `[start, end]` w `ApmRequestTraceContext`, na 100% requestów (koszt `1,90 µs` śr., §11.1 Test 5), tylko z bieżącego procesu i z przycięciem do `[req.start, req.end]`. Razem 8 warstw: 7 kategorii (b) i *Unattributed* (c) względem Wall-Clock (a). *Unattributed* ≠ CPU (obejmuje GC, event loop, nieinstrumentowane I/O).
  3. **Event loop delay (`A5`).** Przechowujemy surowe `nodejs.eventloop.delay.*`; wartość `max(0, raw − 20 ms)` liczy tylko warstwa zapytania/UI APM (bez nowej metryki OSS).
  4. **Shared App Cache, kolejki, `CommandBus`** — konsumpcja gotowych sygnałów z §2.2 pkt 5–6. Widok kolejek pokazuje trendy i anomalie; nie dubluje live snapshotu `Queue Status` (`#7545`), tylko do niego linkuje.
  5. **Adnotacje wersji/konfiguracji** na osi czasu jako kontekst incydentu — **bez** porównywania wydajności między wersjami (wymóg CTO).

### 4.2 Backend-first vs Full-Stack (relacja do raportu RUM)

| Wymiar | Backend-first APM (MVP) | Full-Stack APM (Backend + Browser RUM, Faza 2) |
|---|---|---|
| **Wartość** | Wolne SQL, N+1, cache, pula PG, heap, workery, degradacje per tenant — 80%+ problemów ERP/API. | Pełny obraz do kliknięcia (`INP`, `LCP`, `TTFB`, `CLS`, błędy JS), kluczowy dla Storefrontu/Portalu. |
| **Ryzyko** | Niskie: 0 KB w przeglądarce, brak publicznego endpointu ingestowego. | Średnie: kolektor ~3–5 KB gz, normalizacja tras App Router, ochrona przed DoS. |
| **Storage** | Wspólny zewnętrzny `ApmStorageDriver`. | Ten sam `ApmStorageDriver` — **nie** tabele w głównym Postgresie, jak proponował `rum-telemetry-research-report.md`. |

**Rekomendacja:** MVP = backend-first + haki korelacyjne (W3C `traceId` w próbkach slow, opcjonalny, domyślnie wyłączony `Server-Timing` z zakazem emisji na `/api/auth/*` i trasach publicznych — ochrona przed timing side-channel). Faza 2 = Browser RUM Lane 1 pod tym samym `ApmSink`/`ApmStorageDriver` i zakładka *Frontend / Browser RUM*.

---

## 5. Baseline i SLO (bez porównań między wersjami)

Baseline **uzupełnia** SLO. W 28 dniach slot `dow × hour` ma tylko 4 obserwacje (maks. 12 przy `±1h`, skorelowane), a współczynniki Double-MAD (`1.4826`, `2.5/3.5/5.0`, `Q98`, podłogi szumu) to **hipotezy do backtestingu**.

**MVP v1.0 — SLO + rolling median + jawne stany**
1. Progi SLO z error budgetem i burn rate, np. *99% operacji interaktywnych `< 500 ms` w oknie 30 dni*, konfigurowalne per klasa/trasa — działają od pierwszego dnia.
2. Rolling baseline na `apm_buckets_1h` (7–14 dni): mediana `M` + pasmo z podłogą $\max(\text{IQR/MAD}, \alpha|M|, \delta_{\min})$ i minimalnym `sample_count`.
3. Stany w UI i API: `insufficient_data` | `learning` | `stable` | `degraded`.
4. Ręczna rekalibracja (`apm.manage`) po zmianie profilu biznesowego klienta.
5. Rzadkie trasy B2B: okna `1h/24h` + lista `lowSampleSlowTags` (`n < 20`).

**MVP v1.1 — sezonowy Double-MAD (po backtestingu danych z v1.0)**
1. Scalone histogramy `apm_buckets_1h` (okno 14–28 dni), fallback cold-start `dow × hour ± 1h` (168) → `is_weekend × hour ± 1h` (48) → `hour ± 1h` → `global`, w strefie **`OM_APM_TIMEZONE`** (DST) lub tryb `multi_region_flat`.
2. $\hat{\sigma}_{\pm} = 1.4826 \cdot \text{median}(|x_i - M|)$ osobno w dół/górę, $\sigma_{\text{eff},\pm} = \max(\hat{\sigma}_\pm, \alpha|M|, \delta_{\min})$ (start: latencje $\alpha = 0.15$, $\delta_{\min} = 15$ ms; `cache_hit_ratio` 0.03; `5xx` 0.005; Apdex 0.04); bramka trwałości $K = 2\text{–}3$ buckety.
3. Ochrona przed zatruciem: okna modułu `maintenance` wykluczone, `Q98` Winsorization (min. 75% próbek), możliwość rekalibracji.
4. Slow creep: twardy sufit SLO (od v1.0) + **90-dniowa kotwica dryfu** (`current_7d_median` vs `90d_p25/median`). Wymaga retencji `apm_buckets_1h` ≥ 90 dni.
5. Faza 2: kalendarze biznesowe (zamknięcia okresów, masowe fakturowanie).

---

## 6. Monitorowanie kluczowych kwerend

Cały ruch MikroORM v7, Kysely i `HybridQueryEngine` idzie przez `pg.Pool` z `mikro.ts:513-517`, a MikroORM v7 inlinuje literały w SQL (`sanitize-sql.ts:3-5`) — ryzyko PII.

**Etapy:** v1.0 — hook na `pg.Pool` (działa na każdym managed PG, daje atrybucję do trasy/modułu/tenanta); v1.1 — fail-soft poller `pg_stat_statements` i *Potential N+1*; Faza 2 — On-Demand `EXPLAIN`.

1. **`attachPoolQueryObserver` (`B2`; w PoC `observePoolQueries`/`registerPoolQueryObserver`, `shared/lib/observability/poolQueryObserver.ts`).** Instalowany w `mikro.ts:513-517` obok `countPoolStatementsPerRequest`, **przed** `configureDatabasePool`, oraz osobno w `onPoolCreated` read-replik (`mikro.ts:479-482`), bo hook puli głównej ich nie obejmuje — omija zamrożoną fasadę RLS i odrzucanie `'submit' in query`. Obsługuje `Promise`, `callback` i `Submittable`; `Submittable` PoC mierzy przez podmianę jego `handleError`/`handleReadyForQuery` w miejscu (`poolQueryObserver.ts:112-123`), więc dla zamrożonego obiektu pomiar kończy się przy wysłaniu. Wyklucza z Key Queries i N+1 `BEGIN/COMMIT/ROLLBACK/SAVEPOINT` i `set_config` RLS. Zapisy samego APM idą dedykowaną pulą niepodpiętą pod observer (przy włączonym OTLP dodatkowo `suppressTracing()`). Pule `search`/`pgvector` — v1.1 (bez pul transportu eventów `NOTIFY`/`LISTEN`, §2.2 pkt 4). W PoC pule read-replica mają ten sam kontekst żądania co pula główna (`observePoolQueries` w `onPoolCreated` repliki, `mikro.ts:480-483` na `e160d69322`; atrybucja przez AsyncLocalStorage, nie przez pulę); replik nie mierzono. Zapytania spoza żądania trafiają do *Query Metrics*, ale bez atrybucji do trasy i tenanta; v1.0 pokazuje je jako kategorię *background / unattributed* procesu web (Faza 0: 4,4% SQL web — odświeżenie coverage po logowaniu ~63%, `/api/auth/login` ~13%, access log fire-and-forget 14–24%; SSR ~13,8 SQL/render); strony SSR (`(backend)/backend/[...slug]/page.tsx`, `(frontend)/[...slug]/page.tsx`) i `/api/auth/login` jako trasy oraz tabela *trasa × odcisk* (top-N na trasę) — v1.1. UI v1.0 pokazuje udział SQL bez przypisania i informuje, których ścieżek nie obserwuje.
2. **Fingerprinting.** `sanitizeSqlStatement` jest gotowy (§2.1); udostępnienie w `shared` przy drugim konsumencie (`A2`). (a) Limit odcisków na okno i proces: **domyślnie `2 000`**, konfigurowalny (env), nadmiar do `__other__` z licznikiem widocznym w UI, żeby administrator wiedział, kiedy podnieść limit (Faza 0: 753 odciski w runie, max 622 na okno i instancję, przy 18 z 81 modułów; przy 5 000 heap `+26 MB` i `rotate()` 20–28 ms, §8.5). (b) **Klucz = 64-bitowy hash** (obcięte SHA-256) zsanityzowanego tekstu; pełny tekst zapisywany osobno, raz na odcisk (limit ~64 KB), preview `1024 B`. Przycięcie klucza do 1024 znaków (PoC: 22 z 753 kluczy) może skleić różne zapytania; kolizja hasha przy 5 000 odcisków ~10⁻¹². Hash liczymy po sanityzacji, więc nie zmienia ryzyka PII. (c) Cache LRU `rawSql → fingerprint`: Faza 0 hit-rate **84,7–88,3%**, `queryFinished` 84,5 ns z cache vs 2 499,8 ns bez; koszt w realnym ruchu mierzy profil CPU (§8.5), nie benchmark. Klif: gdy różnych tekstów jest więcej niż wpisów, hit-rate spada do 0%, a dla tekstów z literałami cache jest wolniejszy niż jego brak — **wymaganie v1.0:** cache dwugeneracyjny (`current` + `previous`, zamiana po limicie) — trafienie to jeden `Map.get`, bez `delete`+`set` (1 lookup zamiast 3); bez dodatkowego haszowania surowego tekstu w JS przed cache (np. `createHash`) — natywne haszowanie klucza przez `Map` zostaje, zysk daje mniej operacji na mapie i pomijanie tekstów z literałami; limit w bajtach, pomijanie tekstów z literałami, pamięć cache wliczona w budżet RAM. Agregat odcisków kluczowany krótkim hashem, nie tekstem do 1024 znaków (pkt b). (d) Długie listy `IN` (5 000 UUID) kosztują 0,5–0,7 ms normalizacji — **decyzja:** APM normalizuje najwyżej pierwsze **16 KB** tekstu (`sanitizeSqlStatement` z `maxScanBytes: 16384` zamiast domyślnych 64 KB). Skan UTF-8 (`findUtf8ByteLimitIndex`) uruchamia się tylko dla tekstów dłuższych niż `maxScanBytes / 3` znaków (`sanitize-sql.ts:217-218`), więc przy 16 KB obejmuje teksty > ~5 461 znaków; krótszych nie skanuje. W zmierzonym ruchu takich list nie było: filtr `?ids=` ma limit 200 (`MAX_IDS_PER_REQUEST`, `crud/ids.ts:4`), a zmierzona masowa zmiana właściciela przetwarza rekordy pojedynczo; innych ścieżek nie przeglądano.
3. **Brak błędu próbkowania *Total DB Time* (`R-02`).** Sampling `10%` dla szybkich zapytań zaniżał ranking (`10 000 × 10 ms = 100 s` wyglądało jak `~10 s`). Przyjęte: osobne strumienie — v1.0 *Query Metrics* (100% zapytań) i *Slow & Error Samples* (progi w PoC: 500 ms SQL, 1000 ms HTTP), v1.1 *DB Server Stats* (`pg_stat_statements`) — i **100% fingerprintingu bez samplingu** (sam tokenizer `4,41 µs/SQL`, `0,26%` CPU; `341k–995k` SQL bez błędów w `V4`; koszt całej ścieżki: §8.5). Estymator Horvitza–Thompsona `1/p` zostaje tylko jako udokumentowana ścieżka awaryjna.
4. **v1.1 — *Potential N+1 / Repeated Queries*:** powtórzenia `fingerprint` w jednym `ApmRequestTraceContext` (`repeatCount >= 5` i `>= 20 ms` lub `>= 15`; klasa `batch_opportunity` dla `INSERT/UPDATE`); nazwa ostrożna, bo importy legalnie powtarzają zapytania.
5. **v1.1 — poller `pg_stat_statements`:** fail-soft, **nigdy `reset()`**; śledzi `pg_stat_statements_info.stats_reset` i spadki liczników (`curr < prev` → reset/nowy wpis, nigdy ujemna delta), bo `queryid` może być zdeallokowany po przekroczeniu `pg_stat_statements.max`.
6. **Faza 2 — On-Demand `EXPLAIN`:** akcja `apm.explain` audytowana w `accessLogService`, nigdy `auto_explain`, tylko zapisane i zwalidowane szablony `SELECT`, bez `ANALYZE` (`EXPLAIN (FORMAT JSON, COSTS true, VERBOSE false)`), dedykowana rola DB, `BEGIN READ ONLY`, `statement_timeout = '2000ms'`, `lock_timeout = '500ms'`, jawny kontekst `OM_TENANT_RLS`.

---

## 7. Punkty pomiarowe i generyczne przyjmowanie metryk (`B4`)

Wcześniejsze wersje projektowały publiczne API `@open-mercato/shared/lib/telemetry/checkpoints`; wymóg API dla klientów nie był zgłoszony, więc w MVP go nie budujemy.

### 7.1 Co jest dostępne

- **Kod OM** używa `withTelemetrySpan`, `recordTelemetryMetric({ kind: 'counter' | 'histogram' | 'gauge' })` i `registerTelemetryMetricCollector` — tak zbudowano `#12180`, `#12182`, `#12188`, `#12190`.
- **Moduł klienta** może użyć tych samych helperów (`shared` eksportuje `./*`, bez gwarancji kontraktu) — tylko ta droga trafia do APM. Wywołania bezpośrednio na `@opentelemetry/api` trafiają wyłącznie do eksportu OTLP (gdy `TELEMETRY_BACKEND=otlp`), bo wariant D nie ładuje OTel SDK.
- Trzy różne potrzeby: (1) klient wysyła własne pomiary do APM — §7.2; (2) klient buduje własny dashboard — wpina się w OTel/Grafanę; (3) klient rozszerza UI APM — poza zakresem, w przyszłości widget injection.

### 7.2 Wymagania na wejściu APM

1. **Generyczne przyjmowanie:** każda metryka zgodna z konwencją nazw (`om.*` dla core, prefiks modułu dla pozostałych), bez sztywnej listy w kodzie APM; metryki spoza OM w sekcji *Custom Metrics*.
2. **Strażnik cardinality:** wbudowane rodziny `om.*` mają własny schemat z histogramami i limitami per rodzina (np. 500 tras, `2 000` odcisków, §8.5); metryki custom — budżet kombinacji etykiet per nazwa: v1.0 maks. **1 etykieta × 16 wartości**, v1.1 do 2 etykiet i **32 kombinacji**; nadmiar → `__other__` + `apm_cardinality_overflow_hits`. Limit nazw metryk custom per proces (np. `200`) → `__overflow__`. PoC stosował limit custom także do `om.*` i trzymał tylko count/sum/min/max (PoC-4, §11.6).
3. **PII (przed strażnikiem cardinality, żeby zredagowane wartości nie zużywały budżetu):** etykiety i atrybuty spoza allowlisty odrzucane (licznik `dropped_attributes`), `SECRET_KEY_RE` i regexy email/token z `redact.ts` (znacznik `[redacted]`) jako druga warstwa, niezależnie od emitenta; UUID, które `redact.ts` zostawia, APM odrzuca własnym regexem.
4. **Brak double-countingu:** jedno wywołanie helpera zasila niezależnie APM (gdy włączony) i providera OTLP (gdy aktywny) — przez seam obserwatora metryk z §2.2 pkt 1, po zmianie bramkowania emitentów (§9.1).

### 7.3 Przyszłe API dla klientów

Na żądanie: cienka, addytywna nakładka nad helperami (np. `measureCheckpoint(id, fn)` z deklaracją dozwolonych etykiet), zgodna z `BACKWARD_COMPATIBILITY.md`. API callbackowe (bo `esbuild` `target: 'node18'` w `scripts/build-package.mjs:104` drogo transpiluje `using`/`Symbol.dispose`) i rejestracja programowa zamiast pliku auto-discovery `checkpoints.ts` (który po publikacji staje się `FROZEN`).

---

## 8. Architektura, storage poza główną bazą i narzut

### 8.1 Warianty ingestion

| Wariant | Zasada | Narzut | Zależności | Status |
|---|---|---|---|---|
| **A** — sam pre-agregator + driver | Agregacja w RAM, osobny model kontekstu | Hipoteza: ~0,3–0,8% | Brak | Odrzucony — rozjeżdża semantykę z OTel |
| **B** — APM jako konsument OTel SDK | `@opentelemetry/sdk-node` + własny `MetricReader`/`SpanProcessor` obok OTLP | **Zmierzony:** `V1` `+11,6–12,8%` CPU / `+35,9–36,5%` p95; `V1-m` (`metrics-only`) `+10,8%` CPU / `+19,4%` p95 / `+1,53 s` startu | 19 pakietów `@opentelemetry/*` | **Odrzucony** — przekracza budżet nawet bez śledzenia |
| **C** — sidecar OTel Collector + UI jako query proxy | OTLP do sidecara, UI odpytuje TSDB | Hipoteza: ~1,5–3% | Collector + TSDB | Za wysoki próg wejścia |
| **D** — własna lekka ścieżka o semantyce OTel | Lekkie seamy OSS ładowane tylko przy włączonym APM, wspólne SemConv i W3C `traceId/spanId`, pre-agregator w RAM → `ApmStorageDriver`, opcjonalny równoległy OTLP | **Zmierzony stub `V4` (bez I/O):** `+0,89%` p95, CPU `−0,75%`/`+2,28%` (`Large` GC), start `−0,26 s`, RSS `+3,8 MiB` | Brak | **Wybrany** |

Granica *ingestion adapter* zostaje zasadą architektoniczną (storage, agregacja, UI, Tenant Health i baseline nie zależą od źródła danych), ale wariant B nie jest już planowanym fallbackiem.

```mermaid
flowchart LR
    subgraph App["Proces Open Mercato (Web / Worker / Scheduler)"]
        direction TB
        HP["Instrumentacja: route.ts / CommandBus / CacheService / attachPoolQueryObserver / Queue / helpery shared + metryki custom"]
        RT["Ingestion adapter APM (wariant D): seamy OSS bez OTel SDK, wspólne SemConv i W3C traceId/spanId"]
        AGG["Double-buffered pre-agregator w RAM (okna 1m, Tenant Health bufor 5m, limit <= 16-32 MB): Installation + Tenant Health + App Diagnostics"]
        TAIL["Tail sampler (slow / 5xx) + liczniki kompletności (dropped / overflow)"]
        CB["Fail-open circuit breaker + flusher 1x/min (flush przy SIGTERM)"]
        OTEL["Opcjonalnie eksport OTLP (TELEMETRY_BACKEND=otlp, ten sam traceId, bez atrybucji tenanta)"]
        HP -->|O(1), bez await| RT
        RT --> AGG
        RT --> TAIL
        HP -.->|ten sam helper| OTEL
        AGG -->|swap 1x/min| CB
        TAIL --> CB
    end
    subgraph External["Magazyn APM poza główną bazą"]
        PG[("MVP v1.0: dedykowany Postgres<br/>OM_APM_DATABASE_URL<br/>guard L1 + L2<br/>1m -> 5m -> 1h")]
        EXT[("v1.1 / Faza 2: TimescaleDB / dev-SQLite /<br/>ClickHouse / Prometheus + Tempo")]
    end
    subgraph Admin["Panel (superadmin, audyt accessLogService)"]
        UI["Settings -> System -> Performance Monitoring<br/>(/api/apm/* -> ApmQueryStore)"]
    end
    CB -->|dedykowana pula bez observera, batch INSERT, timeout 3s| PG
    CB -.->|ApmStorageDriver| EXT
    OTEL -.->|OTLP| COL[("Zewnętrzny kolektor OTLP klienta<br/>(poza APM)")]
    UI --> PG
    UI -.-> EXT
```

### 8.2 Drivery magazynu (`ApmStorageDriver` = `ApmSink` + `ApmQueryStore`, wszystkie poza główną DB)

| Backend | Zapis wielopodowy i percentyle | Baseline, Tenant Health, Key Queries | Próg operacyjny | Etap |
|---|---|---|---|---|
| **Dedykowany PostgreSQL** (partycje dzienne PG 15+) | Addytywne wektory histogramów `int4[]` sumowane w SQL | Rollupy, `apm_tenant_health`, SQL, próbki slow; retencja przez `DROP` partycji | Najniższy dla klientów Enterprise, pełne K8s | **MVP v1.0 (jedyny produkcyjny)** |
| **TimescaleDB** | Jak PG + kompresja, `add_retention_policy` | Jak PG | Obraz z TimescaleDB | v1.1 (auto-detekcja w driverze `postgres`) |
| **SQLite / DuckDB** | Nie (rozproszenie między replikami, NFS) | Tylko single-node | Zero dla dev/demo, **zakaz w multi-pod prod** | v1.1 (dev/eval) |
| **ClickHouse** | `AggregatingMergeTree` / TDigest | Wysoka kardynalność, długa retencja | Osobny klaster | Faza 2 |
| **Prometheus / VictoriaMetrics + Tempo** | `histogram_quantile` | Metryki tak, tekst SQL/ślady tylko z Tempo | Dla klientów, którzy już mają ten stack (driver magazynu APM, nie Grafana Bundle) | Faza 2 |
| **Redis / Valkey** | Ograniczone | Za drogi RAM na 14–90 dni | Tylko bufor | Odrzucony jako magazyn |

### 8.3 Model zapisu PG, szacunki i idempotencja

Pierwotny projekt (bucket 1m per pod, flush co 15 s, retencja 14 dni, 20 podów, 500 tras + 500 SQL) dawał 28,8 mln wierszy/dobę, 86,4 mln martwych krotek/dobę i ~181 GB w 14 dni. Model warstwowy redukuje to przez: 4× mniej zapisów (1 `INSERT` zamkniętej minuty zamiast `ON CONFLICT DO UPDATE` co 15 s), 7× krótszą retencję warstwy per-pod i brak `instance_id` w warstwach klastrowych (szacunki przy `~350–450 B/wiersz` z indeksami; Faza 0 zmierzyła ~480 B/wiersz, §11.6):

| Warstwa | Klucz | Retencja | Wolumen |
|---|---|---|---|
| `apm_buckets_1m` | per `instance_id` | 24–48h | ~7,8 GB / 48h (20 podów, 30% aktywnych wymiarów) |
| `apm_buckets_5m` | klastrowa | 14–30 dni | ~288 tys. wierszy/dobę, ~1,8 GB / 14 dni |
| `apm_buckets_1h` | klastrowa | 60–90 dni (≥ 90 przy kotwicy dryfu, §5) | ~24 tys. wierszy/dobę, ~0,75–1,0 GB / 90 dni |
| `apm_tenant_health_raw_5m` | per `instance_id`, bufor 5 min w RAM | 24h | 1,73–2,88 mln wierszy/dobę (20 podów × 300–500 tenantów), ~0,75–1,2 GB |
| `apm_tenant_health_5m` / `_1h` | klastrowe | 14 / 60 dni | 1000 tenantów: ~1,2–1,5 GB / 14 dni; 5–50 tenantów: < 80 MB |

Tabela liczona dla 500 tras + 500 odcisków SQL; limit `2 000` odcisków podnosi sufit wierszy SQL 4× (realny ruch: ~750 odcisków, §11.6), a wolumen zależy też od wyboru `series_id` (a)/(b) niżej. Tenant Health nie ma warstwy `1m` (zapis co minutę dla 500 tenantów dałby kolejne 14,4 mln wierszy/dobę). Sampler 10 s (§3) agreguje saturację w RAM do bucketu `1m` (bez zapisu co 10 s); próbki tail-sampled idą z flushem 1x/min.

**Kontrakt idempotencji (obowiązkowy przed implementacją):**
- Unikalny klucz `(bucket_ts, instance_id, series_id)` + `INSERT ... ON CONFLICT DO NOTHING` dla `1m` i `raw_5m`. Żeby nie porzucić równoległego wariantu metryki (`all` vs `2xx`, rodzaje `om.crud.conflict`), spec wybiera: **(a)** `series_id` = hash pełnej krotki `(signal_type, metric_name, target_key, response_class_or_variant, tags_key)` albo **(b)** warianty jako osobne kolumny (`buckets_all`, `buckets_ok`, `count_5xx`, `count_conflict_*`).
- Bucket i duplikaty: `bucket_ts` z zaplanowanej granicy okna, nie z `Date.now()`; wiersze odrzucone przez `ON CONFLICT DO NOTHING` są liczone i logowane (Faza 0, PoC-5, §11.6).
- Graceful shutdown: flush częściowej minuty/okna z `partial = true` w każdej roli, także web (w PoC web gubi ostatnie okno przy `SIGTERM`); worker rejestruje flush przez `registerDeferredShutdownHook()` (`shared/lib/runtime/deferred-shutdown.ts`, PR `#12342`).
- Rollup `5m`/`1h`: `pg_try_advisory_lock`, opóźniony watermark (`now − 90..120 s`), idempotentne pełne przeliczenie przesuwnego okna `[now − 15m, now − 2m]` (`ON CONFLICT DO UPDATE SET` sumą wierszy `1m`) — spóźniony pod koryguje wynik bez duplikacji.
- **Telemetry completeness (P0):** `apm_dropped_events`, `apm_flush_failures` (per okno, nie kumulatywnie), `apm_circuit_breaker_open_seconds`, `apm_cardinality_overflow_hits`, wiersze odrzucone przez `ON CONFLICT`; ta sama semantyka w logu i w bazie; UI odróżnia „brak ruchu” od „utraty telemetrii”.

### 8.4 Guard „same-DB” (bez superusera)

1. **L1 `same_as_app_database` — twardy blok:** `(current_database(), oid z pg_database)` + brak tabel rdzenia (`mikro_orm_migrations`, `tenants`, `users`).
2. **L2 `same_pg_cluster` — best-effort defense-in-depth:** `pg_postmaster_start_time()`, `version()`, `inet_server_addr`/`port`. Za PgBouncerem (zalecanym przy dużej liczbie połączeń w `deployment/agent-orchestration-scaling.mdx:70,108`), HA, replikami i w managed PG to nie jest dowód izolacji sprzętowej. W dev: ostrzeżenie i banner; w `NODE_ENV=production`: **blokada startu aplikacji** z obejściem `OM_APM_ALLOW_SHARED_PG_CLUSTER=true` podanym w komunikacie (decyzja właściciela; precedens `.ai/specs/2026-08-30-telemetry-otlp-missing-dependency-fail-fast.md`). Niedostępność bazy APM w trakcie pracy pozostaje fail-open.

### 8.5 Budżet narzutu i Faza 0

Budżet `APM-only` vs `off` na harnessie `performance-testing`; wynik Fazy 0 (PoC z I/O, §11.6) w ostatniej kolumnie:

| Kryterium | Cel | Faza 0 (7 bloków A/B V0/V5, §11.6) |
|---|---|---|
| CPU `app` na operację | **`<= +3%`** (cel `+2%`) | `+2,36%` [`+0,19`; `+4,57`] (korekta trybu GC); brak wzrostu z obciążeniem i liczbą tenantów, w teście schodkowym (n=1) 10 VU `+12,3%`, 25 VU `−6,1%`, 50–100 VU ~0% — przy małym ruchu wynik w szumie (hipoteza raportu: stały koszt flusha raz na minutę rozłożony na mało requestów, niezweryfikowana). Worker `+9,6%` [`−1,5`; `+20,7`] to wariancja kolejki (profil: `+1,33%`); budżet workera przyjęty: `<= +3%` i `<= 5 µs`/SQL (§12.2 pkt 7a) |
| HTTP `p95` / `p99` | **`<= +3%`** (cel `+2%`) / `<= +5%` | p95 **`+3,45%`** [`+0,08`; `+6,82`] — punktowo ponad budżet, CI go obejmuje; p99 `+2,28%` [`−3,9`; `+8,5`] — nierozstrzygnięte; p50 `+3,4%` [`+1,1`; `+5,7`] |
| Throughput przy stałych zasobach | `>= 98%` | 99,91% [99,66; 100,17] |
| RAM procesu | `<= +32 MB` licznikiem bufora APM, nie RSS (bufor: `500` tras, `2 000` odcisków SQL (domyślnie), `200` metryk custom, `500–1000` tenantów → `__other__`/`__overflow__`) | max `0,51 MB`, `0,96 MB` w awarii. Benchmark kolektora: przy 5 000 odcisków bufor 5 MB, przyrost heapu `+26 MB` (licznik bufora obejmuje tylko okno, nie cache LRU ani obiekty pośrednie; bez cache heap też rośnie, do `+42 MB`); do `+62 MB` przy unikalnych tekstach z literałami, `+63 MB` przy 10 000 kształtów z overflow |
| Błędy HTTP przez APM | `0` | `0` |
| Awaria storage APM | Fail-open: 3 błędy/timeouty `3000 ms` → breaker otwarty `30–300 s`, ostatnie okna trzymane w limicie bufora (najstarsze odrzucane i liczone), bez OOM i bez HTTP 500 | OK: 4 awarie po ≤ 5 min i 20 min w soaku 4 h; backoff do `300 s` potwierdzony. Dziura w danych: przy awariach 5 min = czas awarii, po restarcie 60 s brak (retry), po 20 min = awaria + 5 min (probe dopiero na tyknięciu flusha po backoffie `300 s`) |
| APM wyłączony | Pomijalny narzut | potwierdzone `V4-off` (§11.2) |

Budżet podniesiony do `+3%` (cel `+2%`), bo szum pomiaru przewyższa różnicę `2%`. Narzut PoC jest prawdopodobnie realny (dolne granice CI > 0 dla CPU w modelu z korektą GC i dla p95 w teście parowanym; p95 w modelu z korektą GC ma CI [`−0,4`; `+7,3`]), a jego źródło wskazał profil CPU (`--cpu-prof` V0 vs APM, cały ~24-minutowy run z 15-min holdem przy 50 VU, n=1 na wariant): bezpośredni koszt kodu APM to **`+1,08%`** aktywnego CPU `app` i **`+1,33%`** workera, ok. 15–16 µs na zapytanie SQL w obu procesach. **90% (`app`) i 96% (worker) tego kosztu to ścieżka SQL:** trafienia LRU (`get`+`delete`+`set` i haszowanie długich, nowych stringów, 26–30%), normalizacja przy chybieniach i tekstach > 4 KB (~28%), lookup agregatu po kluczu do 1024 znaków (14–19%) i alokacje wrappera puli (17–24%). AsyncLocalStorage (0,03%), timeline z Tenant Health (0,05%) oraz `rotate()` z flushem (0,05%) nie są problemem. Reszta całkowitej różnicy `app` (`+2,40%` w tym runie) to tryb GC i presja alokacji — szacunek, bez osobnego pomiaru. Benchmark kolektora zaniżył koszt SQL ~10× (powtarzane krótkie stringi z hashem w pamięci V8). Worker `+9,6%` z A/B to wariancja kolejki: w runie profilującym worker z APM zużył mniej CPU niż bez. Prognoza raportu po poprawkach ścieżki SQL (§11.6): bezpośredni koszt ~`0,25–0,4%` — nie pomiar, bramka wydania zostaje. Więcej bloków A/B bez kontroli GC nie pomoże, bo szum pochodzi z dwóch trybów pamięci V8 (tryb „compact” `+18,4%` CPU), a proces trafia w nie losowo: w 4 z 7 bloków V0 i APM miały różny tryb. **Decyzja (2026-12-15):** budżet `+3%` zostaje wymaganiem mimo p95 `+3,45%` w PoC. Budżet workera i koszt na zapytanie SQL (`<= 5 µs`, oba procesy): §12.2 pkt 7(a); profil CPU implementacji wchodzi do bramki wydania. **Bramka wydania v1.0** mierzona na implementacji: narzut V0/APM z ustalonym trybem GC (`NODE_OPTIONS`) albo co najmniej 6 par bloków, w których V0 i APM mają ten sam tryb GC, z naprzemienną kolejnością wariantów (w Fazie 0 p95 wychodził `+5,7–7,0%`, gdy APM szedł pierwszy, i `−0,1`/`+2,5%`, gdy V0; n=2); soak z awarią bazy APM > 7,5 min (backoff do `300 s`); benchmark kolektora przy limicie odcisków.

---

## 9. Opcjonalność, granica OSS ↔ Enterprise, bezpieczeństwo, tenanci

### 9.1 Pakiety i bramki

- **OSS — gotowe na `main`:** metryki z §2 oraz `metadata._tenant` (PR `#12314`).
- **OSS — do zrobienia w specu:** ingestion adapter wariantu D (seamy w `shared` aktywne tylko przy włączonym APM, w tym seam obserwatora metryk z §2.2 pkt 1), `ApmRequestTraceContext` (na `requestScopeSlots`; osobny kontekst per job/subscriber/tick schedulera; w PoC zamyka się po zwróceniu `Response`, przed strumieniowaniem body, a praca fire-and-forget nie wlicza się do trasy, §11.6 — **decyzja v1.0:** tak samo (zamknięcie po zwróceniu `Response`), praca po odpowiedzi trafia do kategorii *background / unattributed*; doliczanie pracy w tle do trasy, która ją zleciła, i pomiar streamingu body — v1.1; bez aktywnego tracera OTel kontekst przyjmuje przychodzący `traceparent` albo sam nadaje W3C `traceId`/`spanId`, bo w PoC próbki w trybie APM-only mają `trace_id = null`), `attachPoolQueryObserver`, generyczne przyjmowanie metryk, kontrakt `lib/apm/driver.ts`.
- **OSS — bramkowanie emitentów (wymaganie, Faza 0):** seam obserwatora metryk sam nie wystarczy. Przy `TELEMETRY_BACKEND=off` runtime telemetrii nie powstaje, a emitenci na `origin/main` sprawdzają go, zanim wywołają `recordTelemetryMetric`, albo omijają ten helper:

  | Sygnał | Dociera do obserwatora w APM-only? | Przyczyna |
  |---|---|---|
  | `om.command.duration` | nie | `getTelemetryRuntime()?.recordHistogram` (`commands/command-bus.ts:141`); bez runtime brak pomiaru (`:198`) |
  | `om.enricher.duration` | nie | jak wyżej (`crud/enricher-runner.ts:77`) |
  | `om.encryption.*` | nie | `isEncryptionMetricsActive()` wymaga runtime (`encryption/metrics.ts:130-131,153,172`) |
  | `om.cache.operations`/`duration` | nie; `fallback_active` tylko przy zmianie stanu | `isEnabled()` wymaga runtime (`core/bootstrap.ts:126-128`, `cache/src/service.ts:579`) |
  | `om.queue.wait_time`, `job.exhausted`, `job.stalled` | tak | wywołanie bez bramki |
  | `om.queue.job.duration`, `job.retries` | zwykle nie | wczesne `if (!recorded) return` po poprzedniej metryce (`queue-provider-kit/src/metrics.ts:48,60`) |
  | `om.db.pool.connections`/`pending_requests`/`max` | tylko gdy APM woła `collectTelemetryMetrics()` | kolektor (`db/pool-instrumentation.ts:186`); sampler APM z §3 to robi, PoC nie |
  | `om.db.pool.wait_time` | nie | wrapper `connect()` tylko przy runtime lub włączonym backendzie (`db/pool-instrumentation.ts:104-105,222,251`) |
  | `om.crud.conflict` | tak | wywołanie bez bramki |

  Faza 0 potwierdziła brak `om.encryption.*` i `om.command.duration` w trybie APM-only; resztę tabeli ustalono z kodu. Spec: warunek „runtime **albo** zarejestrowany obserwator APM” we wszystkich emitentach, emisja przez `recordTelemetryMetric`, bez wczesnych wyjść zależnych od wyniku eksportu i z wywołaniem kolektorów przez sampler APM. Generator CLI `apm-drivers.ts` (wzorzec `scheduler-providers` z PR `#12305`, walidacja zod) tylko jeśli spec uzna, że MVP z jednym driverem potrzebuje wymiennej powierzchni — to ok. 13 plików wiringu. **Zero zależności od `@open-mercato/enterprise` i od `@opentelemetry/*` w `shared`.**
- **Enterprise (`@open-mercato/enterprise/modules/apm`, `@open-mercato/enterprise-apm-kit`, `@open-mercato/enterprise-apm-driver-postgres`):** pre-agregacja, SLO/baseline, `/api/apm/*`, UI; zero encji w głównej bazie.
- **Włączanie:** `OM_ENABLE_ENTERPRISE_MODULES_APM=false` (opt-in w `apps/mercato/src/modules.ts` nawet przy `OM_ENABLE_ENTERPRISE_MODULES=true`), kill switch `OM_APM_ENABLED=false`, przełącznik `pauseCollection` w panelu.
- **Bootstrap w 3 miejscach** (`apps/mercato/src/instrumentation.ts` + `create-app/template`; `packages/queue/src/worker/runner.ts`, który już inicjalizuje telemetrię samodzielnych workerów, `runner.ts:188-195` na `c3c63ff2a82`; `packages/cli/src/bin.ts` tylko w długo działających rolach worker i scheduler — PoC: `resolveApmProcessRole`, `cli-bootstrap-mode.ts:43-49`; krótkie komendy CLI i supervisor `server start` nie otwierają puli APM), niezależnie od `TELEMETRY_BACKEND`, bez synchronicznego `await probe()` w `register()`. Po PR `#12305` `register()` inicjalizuje providery kolejek i schedulera (`instrumentation.ts:48-56`), a `cli/bin.ts` zamyka je przed `flushBeforeExit()` (`bin.ts:163-171` na `origin/main` `c3c63ff2a82`); spec wskazuje miejsce APM w tej kolejności. Tryb `APM-only` nie ładuje `@opentelemetry/*`.

### 9.2 Bezpieczeństwo, audyt, RODO

- **RBAC (wzorzec `database_usage`):** `apm.view`, `apm.manage` (`dependsOn: ['apm.view']`), weryfikowane przez `isLiveInstallationSuperAdmin(em, auth)` importowane z `@open-mercato/core/modules/auth/lib/installationSuperAdmin` (jak `database_usage/lib/authorization.ts:3-7`); bez `requireRoles`, z odrzuceniem tokenów delegowanych, `Cache-Control: private, no-store`, `404` gdy wyłączone. Wspólnego guarda z `database_usage`/`backups` nie wydzielamy.
- **Poświadczenia:** `OM_APM_DATABASE_URL` tylko w env/sekretach, maskowane przez `redactSettings()`, TLS w produkcji, osobne role DB (writer / reader / `explain` w Fazie 2).
- **Audyt:** każdy odczyt próbek slow/error z `tenantId` i każde `EXPLAIN` → wpis w `accessLogService`.
- **RODO:** `tenantId` to dana pseudonimizowana. Próbki diagnostyczne 7–14 dni, agregaty 14–90 dni, metoda **`deleteTenantSamples(tenantId)`** w kontrakcie drivera na offboarding tenanta. APM nie trzyma danych osobowych użytkowników (SQL po sanityzacji), więc żądania Art. 17 obsługiwane przez `privacy`/`data_exit` (§2.1) go nie dotyczą.
- **Phone Home:** żadne dane APM nie trafiają do `@open-mercato/telemetry-client`; jedynym śladem może być `'apm'` w `enabledModules[]`.

### 9.3 Model czterech poziomów i Tenant Health

Pełny iloczyn `tenant × endpoint × SQL` to ~4 mln serii, a brak widoku per tenant ukrywa np. 8-sekundową degradację jednego klienta z 1% ruchu w globalnym `p95 = 200 ms`. Rozwiązanie: osobna lekka rodzina Tenant Health (~333× mniejsza kardynalność).

| Poziom | Metryki | Wymiary | Retencja i dostęp |
|---|---|---|---|
| **1. Installation Health** | CPU, RAM, event loop, pula PG, globalne RED/SLO, kolejki, completeness | bez `tenantId` | `1m` 48h / `5m` 14–30d / `1h` 60–90d · superadmin |
| **2. Tenant Health** | `request_count`, `5xx_count`, `conflict_count` wg `kind`, histogram latencji, `db_time`, `query_count`, `queue_jobs`, `queue_duration` | `tenantId` bez endpointu i SQL — `O(T)`, bufor `500–1000` tenantów → `__other__` | `raw_5m` 24h → `5m` 14d / `1h` 60d · superadmin |
| **3. Application Diagnostics** | Endpointy, komendy, moduły, odciski SQL, metryki custom | bez `tenantId` | `1m` / `5m` / `1h` · superadmin |
| **4. Deep Diagnostics** | Próbki slow/error, waterfall (v1.1), opcjonalnie UUID tenanta | próbkowane, audyt odczytu | 7–14d + `deleteTenantSamples` · superadmin |

- **`OM_APM_TENANT_ATTRIBUTION = off | samples | health`** (`samples` — UUID tenanta tylko w próbkach poziomu 4, bez Tenant Health) — domyślnie `health` (decyzja właściciela: „cała instalacja w pełni, każdy tenant w skrócie”), `off` jako opt-out dla środowisk regulowanych; w instalacjach 1-tenantowych sekcja Tenant Health się ukrywa.
- **Joby:** `metadata._tenant` (obok `_trace`). Kolejność przy `enqueue()`: tenant z payloadu (`tenantId`, `scope.tenantId`, `options.tenantId`, `payload.tenantId` w kopertach eventów; sprzeczne lub nie-UUID → brak atrybucji) → kontekst bazy (RLS) → tenant przetwarzanego joba → brak klucza. Wyłącznie obserwowalność, nigdy autoryzacja. Prezentację jobów bez `_tenant` ustala spec.
- **Tenant poza metrykami OTel:** nigdy etykieta metryk OTel (eksplozja serii, prywatność); eksport OTLP go nie zawiera. W OTel JS widoki (`View`) działają na cały `MeterProvider`, więc filtrowanie tylko przed eksportem i tak nie byłoby możliwe — atrybucja pochodzi z kontekstu requestu APM. `tenant.id` jako atrybut *spanów* w eksporcie OTLP pozostaje opcją na przyszłość.
- **Etapy:** v1.0 — ranking najgorszych tenantów wg `p95`, `5xx %`, DB time, jobów i progów SLO (bez Double-MAD na małych tenantach); v1.1 — dwa szkice Space-Saving Top-K (K=20, osobno API/DB time i `5xx`) dla *Noisy Neighbors*; Faza 2 — `APM_PINNED_TENANT_IDS` i ewentualny podgląd dla administratorów tenantów.

---

## 10. UX panelu (`Settings → System → Performance Monitoring`)

Na gotowych komponentach `@open-mercato/ui` (`Page`, `KpiCard`, `LineChart`, `BarChart`, `Sparkline`, `TopNTable`, `DataTable`, `DetailFieldsSection`, `CrudForm`, `CHART_COLORS`), z pełnym i18n i bez surowych kolorów statusów. `LineChartImpl.tsx` ma tryb `showArea` (`AreaChart`, `:61` na `origin/main`), ale nie wspiera pasm, a linie referencyjne to otwarte `#11765` — w v1.0 SLO i medianę rysujemy jako dodatkowe serie, a Wall-Clock vs Cumulative jako `BarChart`.

**MVP v1.0 — 4 zakładki:**
1. **Overview & Tenant Health** — banner kompletności, `KpiCard` (SLO/error budget, Apdex, `p50/p95/p99/avg` z `sample_count` i *low confidence*, `5xx %`, `om.crud.conflict` wg rodzaju, cache hit ratio/latencja/`fallback_active`), wykres latencji (wszystkie vs `2xx/3xx`) z SLO, medianą, stanem baseline'u i rekalibracją, Wall-Clock vs Cumulative, karty Runtime & PG Pool (surowy event loop + `excess_delay`), sekcja Tenant Health (gdy > 1 tenant).
2. **Endpoints, Commands & Workers** — `SegmentedControl` (`HTTP API` | `Commands` | `Queue Workers`), tabela wg *Total Time Impact* z percentylami, `sample_count`, konfliktami, `5xx %`, SLO/Apdex, widok szczegółowy z `lowSampleSlowTags`; dla kolejek trendy `wait_time/duration`, `retry`, `stalled`, `exhausted` i link do `Queue Status` (`#7545`).
3. **Key Queries & Slow Samples** — *Query Metrics* (odciski bez PII wg *Total DB Time*, `__other__` z licznikiem przepełnienia) oraz *Slow & Error Samples* (opcjonalny UUID tenanta, odczyt audytowany).
4. **Custom Metrics & Driver Health** — metryki custom z licznikami odrzuconych etykiet i `__other__`, status drivera (`probe()`), circuit breaker, kompletność, test połączenia, konfiguracja SLO/Apdex i retencji.

**MVP v1.1 — 8 zakładek** (4 z v1.0 + 4 nowe):
5. **Cache & Saturation** — 8 warstw breakdownu z §4.1, KMS DEK cache, `pg_stat_statements`.
6. **Slow Traces (Waterfall)** — oś czasu pojedynczego wolnego requestu.
7. **Noisy Neighbors (Top-K)** — tenanci o największym API/DB time i liczbie `5xx`.
8. **Alerts** — reguły i historia alertów (notyfikacje in-app + webhooki OM).

Poza zakładkami: sezonowy Double-MAD na wykresach Overview i odznaki *Potential N+1* w Key Queries.

**Faza 2:** *Frontend / Browser RUM*, On-Demand `EXPLAIN`, linki `Open trace` do zewnętrznego narzędzia śladów klienta (np. Tempo), gdy eksport OTLP jest włączony.

---

## 11. Pomiary, decyzje i stan przygotowań

### 11.1 Pomiary pre-spec (2026-12-11)

Prywatny harness wydajnościowy (surowe raporty niepublikowane). `upstream/main` `32ce1a5753`, obraz `sha256:79cc1ae04868`, Tier M (100k encji CRM, 951k interakcji, 1 tenant mierzony + 2 tła), SUT 8 vCPU / 16 GB, Node `v24.24.0`, 1× `app` (`DB_POOL_MAX=20`), worker BullMQ, Caddy TLS, k6 na osobnym VPS. Warianty: **V0** `TELEMETRY_BACKEND=off`; **V1** `otlp`, sampling `0.1`, eksport metryk co 60 s; **V2** jak V1, sampling `1.0`; **V3** sampling `1.0`, spany do pliku. Testy 1–2: 3 przeplatane bloki `V0 → V1 → V2`, open-loop 50 VU, 15 min, ~15,5 req/s, 0% błędów.

| Test | Wynik | Wniosek |
|---|---|---|
| **1. OTel SDK (`V1 − V0`)** | `app` CPU/req **+12,81%**, `app+worker` +10,89%; p50 +17,9% (`91,9 → 108,4 ms`), p95 **+36,5%** (`318,2 → 434,5 ms`), p99 +32,2% | Pełny `NodeSDK` nie mieści się w budżecie |
| **2. 100% spanów (`V2 − V0`)** | CPU/req +17,4%, worker +17,2%, p95 +42,1% | Spany tylko jako próbki slow/error; breakdown z lekkich liczników |
| **3. Start i pamięć (`V1 − V0`)** | `app` start **+3,87 s** (`15,08 → 18,95 s`), RSS przy starcie +192,7 MiB, idle +17,7 MiB; worker +0,74 s / +11,4 MiB | Cold import OTel wydłuża start i podbija szczyt pamięci |
| **4. Kardynalność (V3, 18/81 modułów)** | 49 tras, 8 `command.id`, 24 kombinacje `om.queue.*`, 25 metryk OTel, **754 odciski SQL** (716 po zwinięciu `$N`); SQL/req p50 15, p95 41, p99 71 | Limit 500 odcisków za niski → `2 000–5 000`; limity 500 tras i 200 metryk wystarczają |
| **5. Interval union (`n = 3 756`)** | `sum(SQL) > wall` w **46,8%** requestów; union **1,90 µs** śr. (p99 2,78 µs) przy 71 przedziałach | Union na 100% requestów, filtr per proces, przycięcie do requestu |
| **6. Fingerprinting (62 724 zapytań)** | **4,41 µs/zapytanie** (p99 28,6 µs) → **0,26% CPU** `app` | 100% fingerprintingu bez samplingu |
| **7. Schodkowy (`V0` vs `V2`)** | 100 VU: `V0` p95 865 ms, `V2` p95 2 113 ms (2,44×), CPU/req +17%; 200 VU: oba przerwane przez watchdog | Proces `next-server` nasyca się przy ~1 rdzeniu; pełny OTel obniża pojemność o ~15–20% |

Ograniczenia: niskie wykorzystanie SUT w testach 1–2; bimodalny reżim V8 GC (1,2 vs 2,5 GiB RSS) zagłusza różnice RSS — budżet RAM weryfikujemy licznikiem bufora; tylko 1 tenant — koszt Tenant Health przy setkach tenantów niezmierzony.

### 11.2 Pomiary uzupełniające B vs D (2026-12-12)

Gałąź testowa `perf/apm-variants@9b0c6e7ad9` (baza `9cf87d00ae`, przełączniki `PERF_OTEL_VARIANT`, `PERF_APM_STUB`; nie trafia na `main`), ta sama topologia. 21 runów (3 bloki × 7 wariantów, 50 VU, 15 min, bez błędów), 5× restarty, test schodkowy, profil CPU.

| Wariant (vs `V0`) | `srv p95` (parowane) | `srv p99` | `app` CPU/req | Start / RSS po 60 s | Wniosek |
|---|---|---|---|---|---|
| **`V4`** — stub D | **+0,89%** (nieparowane +0,83%: `286,4` vs `284,0 ms`) | +4,07% | −2,95%; w `Large` GC −0,75% (ostatnie 5 min) / +2,28% (15 min) | −0,26 s / +3,8 MiB | **D potwierdzony** |
| `V4-off` — stub wyłączony | +1,42% | −2,58% | −1,09% | — | nieodróżnialne od `V0` |
| `V1-m` — `MeterProvider` + `LoggerProvider` | **+19,40%** | +28,00% | +10,76% (+5,8% w `Large`, `n=1`) | **+1,53 s** / **+38,2 MiB** | **B odrzucony** |
| `V1-np` — bez `PgInstrumentation` | +16,37% | +28,05% | +7,87% | — | PG = ~54,5% narzutu p95 `V1` |
| `V1-nc` — `ignoreConnectSpans: true` | +26,77% | +38,66% | +13,74% | — | `pg-pool.connect` = ~25,5% narzutu p95 |
| `V1` — `otlp`, sampling 0,1 | +35,86% | +51,59% | +11,58% | — | powtórzenie §11.1 |

**Stub od środka:** 340–341 tys. zapytań w `app`, 778–786 odcisków, 56–57 tras, 0 przepełnień i błędów, ~2,0 MB RAM; w teście schodkowym przy 995 tys. zapytań 861 odcisków i 4,72 MB (klucze do 65 KB).

**Test schodkowy, 100 VU (31,5 req/s, 0% błędów):** w całym kroku `V0` p95 738 ms, `V1` 2 299 ms (3,12×, CPU/req +39%), `V4` 1 129 ms (w pierwszej połowie kroku przeszedł z `Compact` na `Large` GC). W ustabilizowanej drugiej połowie (`H2`): `V0` p95 747 ms, **`V4` 740 ms** (CPU +2,3%), `V1` 1 559 ms. `V4` utrzymuje SLO `p95 < 1 s`, `V1` nie.

**Dekompozycja narzutu OTLP** (profil `P1 − P0`: +13,3% aktywnego CPU; Issue `#12354` zamknięty przez PR `#12436` (MERGED 2026-12-13) z dokumentacją zmierzonego narzutu — dotyczy każdej instalacji z OTLP):
1. ~54,5% narzutu p95 to `PgInstrumentation` — połowa to spany `pg-pool.connect` (pomiar sprzed PR `#12406`, MERGED 2026-12-12, który ustawia `ignoreConnectSpans: true` i dodaje guard `span.isRecording()` w `requestHook`, `otlp-provider.ts:270-272` na `c3c63ff2a82`), reszta to `pg.query`, metryki `db.client.*` i `requestHook`, który przed tym PR wołał `sanitizeSqlStatement` na 100% zapytań.
2. Resztę (~46%, szacunek z różnicy; składowe nie są addytywne — sam `V1-m` daje ~54%) przypisujemy metrykom: `om.encryption.*` rejestrowane per rekord przechodzą w `OtlpProvider.recordMetric()` przez regexy `redactPii`/`redactAttributes`/`cleanAttributes` i składanie klucza w `getInstrument()` (Issue `#12402` zamknięty przez PR `#12404`, MERGED 2026-12-12: coalescing `dek_cache`, fast-path `recordMetric()`, sampling `1/16` dla `decrypt.duration`).
3. Samo śledzenie bez PG (`V1-np − V1-m`) dokłada ~0% (−3,0 pp, w granicach szumu).
4. Koszt startu `V1-m` wynika częściowo ze statycznych importów całego SDK w `otlp-provider.ts`.

**Wnioski dla specu:** wariant D jest jedynym wariantem; wzorzec „seam OSS + rejestracja tylko przy włączonym module” potwierdzony przez `V4-off`; `V4` nie miał I/O; koszt I/O zmierzyła Faza 0 (§8.5, §11.6); po `#12404` `om.encryption.*` jest tani, ale do APM-only trafi dopiero po zmianie bramkowania emitentów (§9.1).

### 11.3 Decyzje

| ID | Decyzja |
|---|---|
| `A1` | `om.crud.conflict` emitowany u źródła, nie w `route.ts` (PR `#12185`) |
| `A2` | `sanitize-sql.ts` zostaje w `telemetry`; przeniesienie do `shared` dopiero przy drugim konsumencie |
| `A3` | Metryki cache przyjęte (PR `#12188`) |
| `A4` | Metryki kolejek we wspólnym `recordJobExecution` (`queue-provider-kit/src/metrics.ts`), nie w `runJobInTrace` (BullMQ z `bullmq-otel` go omija, brakowało `attempt`/`availableAt`); `wait_time` tylko dla próby #1 |
| `A5` | Bez `om.nodejs.eventloop.excess_delay` w OSS; korekta w warstwie zapytania/UI APM |
| `B1` | Multi-observer `TelemetryRuntime` nie jako przygotowawczy PR. Właściciel (2026-12-11): wspólna warstwa zbierania w OSS, dwaj odbiorcy (APM i Grafana `#9347`), granica *ingestion adapter*. Pomiary 2026-12-12: **wariant D**; seam tylko dla metryk (§2.2 pkt 1). (2026-12-15) Grafana Bundle poza zakresem; budujemy tylko APM |
| `B2` | `attachPoolQueryObserver` w PoC APM, w istniejącym punkcie `mikro.ts:513-517` |
| `B3` | `CommandBus` i szyfrowanie przyjęte z ograniczeniami zakresu |
| `B4` | Bez publicznego API `checkpoints`; generyczne przyjmowanie metryk z limitami (§7) |
| Tenant | Tenant tylko w APM, nigdy jako etykieta metryk OTel; w jobach pod `metadata._tenant` (PR `#12314`) |
| Guard L2 | Blokada startu w produkcji z `OM_APM_ALLOW_SHARED_PG_CLUSTER=true` (§8.4) |
| RUM | Browser RUM w Fazie 2 zapisuje do wspólnego `ApmStorageDriver`; kontrakt storage w MVP ma to umożliwiać |
| Budżet | (2026-12-14) Narzut CPU/p95 `<= +3%`, cel `+2%`; bramka wydania na implementacji. (2026-12-15) p95 `+3,45%` przy n=7 — budżet bez zmian; worker `<= +3%` i `<= 5 µs`/SQL w obu procesach (§12.2 pkt 7a); profil: koszt bezpośredni `+1,08%` `app` / `+1,33%` worker, w 90–96% ścieżka SQL (§8.5) |
| Klucz SQL | (2026-12-14) 64-bitowy hash zsanityzowanego tekstu, pełny tekst osobno (§6 pkt 2). (2026-12-15) Limit odcisków domyślnie `2 000`, konfigurowalny, licznik `__other__` w UI; normalizacja tylko pierwszych 16 KB tekstu (§6 pkt 2a, 2d) |
| Zakres v1.0 | (2026-12-14) `/api/[...slug]`, pula główna i read-repliki, SQL spoza żądania jako *background / unattributed*; SSR, `/api/auth/login`, pule `search`/`pgvector` i SQL per trasa w v1.1 (§6 pkt 1); `/api/auth/login` do ponownej decyzji w specu (§12.2 pkt 7b); `healthz`, `docs/*` i `dev-runtime/*` poza obserwacją tras. (2026-12-15) `ApmRequestTraceContext` zamykany po zwróceniu `Response`, praca po odpowiedzi jako *background / unattributed*; doliczanie jej do trasy i streaming body w v1.1 (§9.1) |

### 11.4 Przygotowawcze PR-y (wszystkie MERGED)

| PR | Zakres |
|---|---|
| `#12104`, `#12111` | `om.queue.job.stalled`; `agedWaiting` ≠ `agedDelayed` |
| `#12105`, `#12187`, `#12203`, `#12355` | Liniowy `sanitizeSqlStatement`, `collapseLists`, `maxScanBytes: 65536`, zwijanie list `$N` |
| `#12106` | `errorReporters` jako `Set` |
| `#12107` | Interwał samplera runtime wyrównany do OTLP |
| `#12108` | W3C `traceparent` w `events/src/bridge.ts` |
| `#12109`, `#12341` | Wczesne zwroty `401/403/429/503` i wyjątki sprzed handlera w `route.ts` |
| `#12121` | `isLiveInstallationSuperAdmin` w Module Telemetry |
| `#12122` | `requestScopeSlots` na `globalThis` |
| `#12123` | Audyt odczytów `database_usage` w `accessLogService` |
| `#12171` | Deprecacja `-r newrelic` (usunięcie w `0.12.0`) |
| `#11976`, `#12338` | Wielopulowy kolektor `om.db.pool.*`; pule `search.pgvector`, `events.publisher`, `enterprise.kms`, repliki (`instrumentDatabasePool(pool, name)` w `shared/lib/db/pool-instrumentation.ts`) |
| `#12180`, `#12337` | `om.queue.wait_time`/`job.duration`/`job.retries`, buckety `30/60/300 s`; `om.queue.job.exhausted` |
| `#12182`, `#12206` | Span `command <id>` i `om.command.duration` |
| `#12185` | `om.crud.conflict` (spec `#12183`) |
| `#12188` | `om.cache.operations`/`duration`/`fallback_active` |
| `#12190`, `#12204` | `om.encryption.dek_cache` i `om.encryption.decrypt.duration` |
| `#12314` | `metadata._tenant` w jobach |
| `#12339` | Enrichery UMES: błędy/timeouty, `reportTelemetryError`, spany, `om.enricher.duration` |
| `#12340` | Redakcja wyjątków i `status.message` we wszystkich spanach + wzorce JWT/`omk_*` |
| `#12342` | Worker `SIGTERM` zamyka zasoby po drenażu jobów (`registerDeferredShutdownHook()`) |
| `#12305` | Pluggable scheduler trigger providers (wzorzec driverów, kolejność bootstrapu) |
| `#12404` | Tani `om.encryption.*` (coalescing `dek_cache`, sampling `decrypt.duration`) i fast-path `recordMetric()` bez regexów PII (zamyka `#12402`) |
| `#12406`, `#12436` | `PgInstrumentation` z `ignoreConnectSpans: true` i `requestHook` tylko dla nagrywanych spanów; dokumentacja zmierzonego narzutu OTLP (zamyka `#12354`) |

**Otwarte issues powiązane z APM:** `#12099` (cache `split` `null` vs `miss`), `#12100` (izolacja i retry per subskrybent), `#12101` (przyszłość Module Telemetry), `#11765` (linie referencyjne w wykresach) — żadne nie blokuje MVP v1.0.

### 11.5 Wstrzymane i odrzucone propozycje

**Wstrzymane do specu wariantu D:**
- Nowe metody `TelemetryRuntime` (`runWithoutTracing`, `annotateActiveSpan`, `registerExitFlushHook`) — kształt seamów ustala spec. Eksporter OTLP działa już pod `suppressTracing`, więc eksport nie tworzy pętli; proxy `browser-traces/route.ts` robi zwykły `fetch()` (1–2 dodatkowe spany na paczkę, bez rekurencji).
- Nazwy trace'ów według wzorca trasy zamiast `/api/[...slug]` — Next.js zmienia nazwę root spana po handlerze; wymaga spike'u na wewnętrznym API Next.
- Osobny sampler snapshotów i `metricPrefix` w `pending.ts` — `createRuntimeMetricsSampler` istnieje; kształt samplera APM (§3) ustala spec.
- Konsolidacja generatorów manifestów providerów CLI — wrócić przy kolejnych powierzchniach (dziś 13 generatorów, m.in. storage `#12513` i event-transport `#12568`).

**Odrzucone:** wspólny kontrakt driverów w `shared` (zysk 25–40 LOC na kopię, różne kody błędów); wspólny guard Installation Superadmin w `enterprise` (APM importuje go z `core`, jak `database_usage`); rozszerzenia wykresów jako nowe issue (bug legendy naprawił PR `#11158`, linie referencyjne to `#11765`). Drobiazgi bez issue: `KpiCard` `trendPolarity`/`value: string`/i18n.

### 11.6 Faza 0: PoC wariantu D z I/O (2026-12-13/15)

PoC `poc/apm-phase0@e160d69322` (draft PR `#12432`): pre-agregator 1m, `attachPoolQueryObserver`, Tenant Health, flusher z breakerem do osobnego kontenera `apm-postgres` (`cpus: 1`, `1 GiB`). Ta sama topologia Tier M co §11.1. Warianty: `V0` off, `V1` OTLP 0,1, `V4` stub, `V5` APM-only, `V6` `V1` + `V5`. A/B: 3 bloki × 5 wariantów, potem 4 bloki V0/V5 (razem 7), 50 VU, hold 15 min, 0 błędów; soak 4 h; benchmark kolektora w osobnym kontenerze. Narzut vs budżet: §8.5.

| Obszar | Wynik |
|---|---|
| Poprawność zapisu | Na pełnych minutach: HTTP 99,78–99,79% vs Caddy, tenant 100%, SQL 99,8–101,9% vs `pg_stat_statements` (V5; w V6 95,7–96,2% przez PoC-5); 0 dropów i flush failures. Web gubi ostatnie okno przy `SIGTERM` (wyłączone z porównania); resztkowa różnica ~28 requestów na run odpowiada nieobserwowanym logowaniom (wniosek z różnicy Caddy − APM). Guard L1: ten sam URL i alias serwisu głównej bazy zablokowane, nic nie powstało w głównej bazie |
| Fail-open (outage, `pause`, `ACCESS EXCLUSIVE`, restart) | 0 błędów i `5xx`, p95 bez zmian; breaker po 3 porażkach. Awarie 5 min: dziura = czas awarii; restart 60 s bez utraty (retry). Soak 4 h z awarią 20 min: p95/p99 i RSS bez zmian, backoff 30 → 60 → 120 → 240 → 300 s; **dziura = awaria + 5 min** (probe tylko na tyknięciu flusha, bufor zwalniany przy otwarciu), bez backfillu |
| 400 tenantów (`mt-mixed`) | Tenant Health dokładny (Σ = HTTP = Caddy, 400/400, 0 overflow); CPU `+0,66%`, p95 `−4,7%`; `rotate()` 12,2 ms przy 1000 tenantach (mikrobenchmark) |
| 2 repliki | osobne `instance_id`, 0 kolizji PK, pokrycie 99,78%; CPU `+2,2%`, p95 `+3,8%` (n=1) |
| Start / RSS | brak kosztu: start app ~`+20 ms` (n=10), RSS app po 60 s `−0,2 MiB` (Tier M) i `−3,6 MiB` (403 tenanty) |
| Step 10→200 VU | nasycenie w tym samym miejscu (100 VU, ~1 rdzeń), narzut CPU ~0% przy 50–100 VU |
| Baza APM | Ruch Tier M: ~658 wierszy/min na 1 web + 1 worker, ~480 B/wiersz → ~0,45 GB/dobę bez rollupów. Zapis syntetyczny (855 wierszy/okno na instancję): **~0,59 GB/instancję/dobę**, 200 instancji bez błędów; limitem jest storage, nie CPU (~1 000–1 400 instancji/vCPU przy 50% obciążenia i jitterze flushy). Przy 200 instancjach bez jittera flush p95 to 4,1 s, ale głównie przez kolejkę do 20 połączeń w jednym procesie generatora (zapytanie p95 326 ms, 0 błędów; timeout sinka 3 s nie był w tym teście użyty) — zapis równoczesny na granicy minuty z osobnych instancji nie był mierzony, stąd wymóg jittera. Przy 400 tenantach wiersze Tenant Health to ~72% wierszy web (do ~2 000/min przy limicie 1 000 tenantów) |
| OTLP w `OTel + APM` | 0 z 2 160 serii `om-app` z etykietą tenanta |
| APM-only (`TELEMETRY_BACKEND=off`) | Brak `om.encryption.*` i `om.command.duration` (bramkowanie emitentów, §9.1); próbki slow bez `trace_id` |
| Atrybucja | Przypisany tylko SQL z `/api/[...slug]`; 4,4% SQL web bez trasy (§6 pkt 1). Kontekst zamyka się po zwróceniu `Response`: praca fire-and-forget liczy się w *Query Metrics*, ale nie w `db_time` trasy — np. ok. 2 zapytania access logu na logowany request CRUD (łącznie 1–2% SQL web), a `wall_ms` nie obejmuje streamingu |
| Próbki | Limit 100/okno wspólny dla żądań i zapytań, obsadzany w kolejności przyjścia. W teście z progami `0 ms`: 96–100 próbek zapytań, 1–4 żądań; przy domyślnych progach do ok. 7 próbek/okno (do 34 pod ciężkim obciążeniem), ale przy wolnej bazie próbki wolnych żądań znikają. Czas żądania w APM nie obejmuje proxy i kolejki przed aplikacją: requesty 1,0–1,3 s w Caddy mają < 1 s w APM i nie trafiają do próbek slow |
| Kolektor przy 5 000 odcisków | `rotate()` 20–28 ms synchronicznie na event loopie, batch ~5 000 wierszy (3,3 MB); overflow do `__other__` ogranicza pamięć. Realny ruch daje ~750 odcisków |
| Bulk i `interference` | Masowa operacja na 5 000 rekordów w workerze: bufor 32 KB, bez overflow. Mieszane obciążenie bez zmiany zachowania; CPU workera w oknie obciążenia `+8,8%`, a drugi z dwóch jobów po 1 000 rekordów wolniejszy (60,9 vs 52,9 s), n=1 |

**Błędy PoC do naprawy w v1.0:**
- **PoC-5 (podwójny `rotate()`, możliwa cicha utrata minuty):** `setTimeout` potrafi odpalić kilka ms przed granicą minuty, więc `scheduleSwap()` uzbraja drugi timer i `rotate()` zamyka okno dwa razy (`apm-runtime.ts:133-141`, `apm-collector.ts:400-403`). Jeśli zegar przekroczy granicę między odczytami, prawie puste okno zapisuje się z tym samym `bucket_ts`, a właściwe odrzuca `ON CONFLICT DO NOTHING` bez logu (`apm-pg-sink.ts:93`). Podwójne zamknięcie wystąpiło w `V5` i `V6` (3–4 razy na rolę w 4 h); utratę całej minuty widać było 2 razy w `V6`, w `V5` tylko zawyżone liczniki. Naprawa: `bucket_ts` z zaplanowanej granicy, guard w `rotate()`, licznik wierszy odrzuconych przez `ON CONFLICT`.
- **PoC-6:** pojedyncze nieudane flushe nie są logowane (tylko open/close breakera).
- **PoC-3:** `apm_flush_failures` jest kumulatywny i powtarzany w każdym oknie; `overflowHits` w logu różni się od gauge’a w bazie.
- **PoC-2:** końcowy flush schedulera nie trafia do bazy.
- **PoC-1:** równoległy `CREATE TABLE IF NOT EXISTS` web/worker (`duplicate pg_type`) — DDL w migracjach drivera, nie przy zapisie.
- **PoC-4:** overflow kardynalności (22) w pierwszym oknie workera przy starcie — skutek limitu metryk custom (1 × 16) stosowanego też do `om.*`; v1.0: osobny schemat `om.*` (§7.2).
- **PoC-7 (v1.1):** przerwane przez klienta żądanie (`499`) nie trafia do `tenant.http.errors`.

**Wymagania do specu (v1.0):** architektura bez zmian, a do tego:
- poprawki PoC-1–6 i spójne liczniki completeness (§8.3), w tym ta sama semantyka `overflowHits` w logu i w bazie;
- flush ostatniego okna web przy `SIGTERM` (§8.3);
- bramkowanie emitentów „runtime albo obserwator APM”, żeby APM-only widział `om.command.*`, `om.encryption.*`, `om.enricher.*`, `om.cache.*`, pełne `om.queue.*` i `om.db.pool.*` (§9.1);
- własne W3C `traceId`/`spanId` w trybie APM-only (§9.1);
- jitter flusha per instancja, retencja i rollupy od pierwszego wydania (§8.3);
- osobne limity próbek żądań i zapytań, w każdym wybór najwolniejszych (top-N lub reservoir);
- kategoria *background / unattributed* w procesie web (§6 pkt 1);
- `rotate()` i budowa batcha przyrostowo, bez jednego synchronicznego kroku;
- probe breakera niezależny od tyknięcia flusha, z jitterem, i trzymanie ostatnich okien w limicie bufora zamiast zwalniania przy otwarciu;
- cache odcisków dwugeneracyjny, bez modyfikacji przy trafieniu i bez dodatkowego haszowania surowego tekstu w JS, z limitem w bajtach, bez tekstów z literałami i wliczony w budżet RAM; agregat po krótkim hashu (§6 pkt 2);
- odchudzony `poolQueryObserver` (`@open-mercato/shared`): bez `...args`/`apply` dla 1–3 argumentów, bez podwójnego closure i dodatkowego łańcucha `Promise` na zapytanie (profil: ~1,4–1,5 mln alokacji w ~24-minutowym runie, 342 713 SQL × ~4; 17–24% kosztu APM).

Niezmierzone: read-repliki (w harnessie ich nie ma; zachowanie tylko z kodu, §6 pkt 1) i pule `search`/`pgvector` (v1.1). `IN (5000)` nie wystąpiło w zmierzonym ruchu (koszt z benchmarku, §6 pkt 2), a burstu `5xx` nie da się wywołać bez wstrzykiwania awarii.

---

## 12. Mapa drogowa i otwarte decyzje

### 12.1 Mapa drogowa

| Obszar | **Faza 0: PoC wariantu D (zakończona, §11.6)** | **MVP v1.0** | **MVP v1.1** | **Faza 2** |
|---|---|---|---|---|
| **Fundament** | PoC `#12432`: adapter D, `attachPoolQueryObserver`, bufor 1m, flusher z breakerem; fail-open ×4, soak 4 h z awarią 20 min, 2 repliki | Adapter D, `ApmRequestTraceContext`, 10s sampler, bootstrap w 3 miejscach + `create-app`, RBAC superadmina, audyt próbek, telemetry completeness, wymagania z Fazy 0 (§11.6) | — | Spany per subskrybent (`#12100`), `apm.automation` (API/MCP) |
| **Storage** | Zapis `1m` na osobnym PG, ~480 B/wiersz, ~0,45 GB/dobę na 1 web + 1 worker (syntetycznie ~0,59 GB/instancję/dobę) | Driver `postgres`: `1m → 5m → 1h` z retencją od pierwszego wydania, `raw_5m` → Tenant Health, `deleteTenantSamples`, guard L1 + L2, DDL w migracjach | TimescaleDB (auto-detekcja), dev-SQLite | ClickHouse, Prometheus/VictoriaMetrics + Tempo |
| **Instrumentacja i kwerendy** | Narzut z I/O (§8.5), hit-rate LRU 84,7–88,3%, poprawność zapisu vs Caddy/`pg_stat_statements` | Tylko `/api/[...slug]`, pula główna i read-repliki, SQL spoza żądania jako *background / unattributed*; konsumpcja gotowych sygnałów (§11.4) po zmianie bramkowania emitentów (§9.1); nowe: Wall-Clock vs Cumulative + interval union, Key Queries (100% fingerprintingu, limit `2 000` + `__other__`, klucz = hash, skan do 16 KB) + Slow Samples, oba histogramy HTTP, SLO; bramka wydania (§8.5) | Pełne 8 warstw breakdownu, SSR i `/api/auth/login` jako trasy, praca w tle doliczana do zlecającej trasy i streaming body, SQL per trasa (top-N), pule `search`/`pgvector`, *Potential N+1*, poller `pg_stat_statements` | On-Demand `EXPLAIN`, Browser RUM Lane 1, Business Transaction Monitoring |
| **Baseline, tenanci, metryki custom, alerty** | Tenant Health dokładny przy 400 tenantach, 0 etykiet tenanta w OTLP | SLO + rolling median + stany + rekalibracja, `lowSampleSlowTags`, Tenant Health, metryki custom (1 etykieta × 16 wartości), adnotacje wersji | Double-MAD (168 slotów, `OM_APM_TIMEZONE`, `maintenance`, kotwica 90d), 2 etykiety / 32 kombinacje, Top-K Noisy Neighbors, `499` w Tenant Health (PoC-7), alerty (in-app + webhooki) | API dla klientów (§7.3), kalendarze biznesowe, `APM_PINNED_TENANT_IDS`, podgląd dla tenant-adminów |
| **UI** | — | 4 zakładki (§10) | 8 zakładek: + Cache & Saturation, Slow Traces, Noisy Neighbors, Alerts (§10) | Browser RUM, eksport raportów, linki do zewnętrznego narzędzia śladów (np. Tempo) |

**Poza zakresem:** Grafana Bundle (`#9347`; decyzja 2026-12-15 — eksport OTLP do zewnętrznych narzędzi zostaje opcją jak dziś), porównywanie wydajności między wersjami i raporty regresji wydań (wymóg CTO; dopuszczalne tylko adnotacje deploymentu), metryki APM w głównej bazie, ciągłe profilowanie CPU (eBPF), agregacja logów (Loki — `#9347`), panel dla administratorów tenantów w MVP, dane APM w *phone-home*.

### 12.2 Otwarte decyzje przed `om-spec-writing`

1. **Faza 0 i odchudzone v1.0** — przyjęte; Faza 0 zakończona (§11.6), Double-MAD w v1.1. Po Fazie 0 przyjęte (2026-12-14/15): budżet `+3%` (cel `+2%`) z bramką wydania na implementacji (profil CPU PoC wykonany, §8.5), hash jako klucz SQL, zakres obserwacji v1.0 (§11.3).
2. **Guard `same_pg_cluster`** — przyjęte: blokada startu w produkcji z jawnym opt-in (§8.4).
3. **`OM_APM_TENANT_ATTRIBUTION`** — przyjęte: domyślnie `health`, `off` jako opt-out.
4. **Limit cardinality metryk custom** — przyjęte (2026-12-12): v1.0 — 1 etykieta, maks. 16 wartości, nadmiar do `__other__` (usunięto niespójny „sufit 24 kombinacje”); budżet kombinacji dopiero w v1.1 (2 etykiety, 32 kombinacje).
5. **Zakładki v1.1** — przyjęte (2026-12-12): 8 zakładek, alerty jako osobna zakładka *Alerts* (§10).
6. **Issues `#12099`–`#12101`** — nie blokują v1.0.
7. **Do decyzji w specu (z Fazy 0):** (a) budżet narzutu workera — **przyjęte (2026-12-15):** `<= +3%` CPU w typowym ruchu kolejki oraz **`<= 5 µs` bezpośredniego kosztu APM na zapytanie SQL** w `app` i workerze, mierzone profilem CPU (PoC: 15–16 µs; A/B `+9,6%` to wariancja kolejki, profil: `+1,33%`). Próg µs/SQL nie zależy od kształtu joba (job N+1 podbija udział procentowy bez winy APM) ani od trybu GC; do korekty po pierwszym profilu implementacji; (b) czy `/api/auth/login` (jeden plik route, uruchamia pracę w tle) przenieść do v1.0 — dziś v1.1 (§11.3). Długie teksty SQL, limit odcisków i zamykanie kontekstu requestu rozstrzygnięte 2026-12-15 (§11.3).
8. **Synchronizacja przed specem:** `@patzick` (wnioski z Module Telemetry `#3760`), `@andrzejewsky` (wzorzec `requestCost.ts` i cold import), `@jtomaszewski` (`BrowserTelemetry.tsx` pod Fazę 2).
