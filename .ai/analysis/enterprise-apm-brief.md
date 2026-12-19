# Brief produktowo-techniczny: Enterprise APM (Open Mercato)

**Data:** 2026-12-20  
**Status:** Zatwierdzony zakres docelowy (1 kompletna wersja — źródło prawdy dla specyfikacji OSS i Enterprise)  
**Materiał źródłowy (pomiary i PoC):** `.ai/analysis/enterprise-apm-research-report.md` (v12.5) — pomiary Tier M, wyniki Fazy 0 (`#12432`), błędy `PoC-1..6` oraz analiza Guard L1/L2 pozostają aktualne.

---

## 1. Cel i założenia

Wbudowany, opcjonalny moduł Enterprise (**lightweight health & performance dashboard**) dostępny w `Settings → System → Performance Monitoring` dla superadminów instalacji.

- **Jeden ekran „zielono / żółto / czerwono”:** natychmiastowy obraz zdrowia i wydajności systemu bez konieczności wdrażania zewnętrznego stacku obserwowalności.
- **Jedna kompletna wersja:** zamykamy wszystkie potrzebne funkcje teraz, bez planowania kolejnych iteracji ani zamrażania zbędnych publicznych kontraktów.
- **Zewnętrzny magazyn metryk (wymóg twardy):** dane APM są zapisywane wyłącznie poza główną bazą aplikacji (dedykowany PostgreSQL 15+), aby zbieranie metryk nie obciążało bazy produkcyjnej.
- **Prosty start („easy to start with”):** w dev/Docker działa out of the box po włączeniu jednej flagi; w produkcji wymaga wyłącznie `OM_APM_DATABASE_URL`, a wszystkie progi, limity i retencje mają sensowne wartości domyślne nadpisywalne w `.env`.
- **Pełna niezależność od `#12324` (call-home):** APM nie wymienia danych z call-home i nie dzieli z nim blokujących zależności startowych (`#12324` dostosuje się później).

---

## 2. Architektura i przepływ danych

### 2.1 Ingestion (Wariant D — bez OTel SDK)

APM nie ładuje `@opentelemetry/sdk-node` (brak 19 opcjonalnych pakietów, brak narzutu startu i ryzyka wycieku `tenantId` do metryk OTLP). Zbiera sygnały przez lekkie, bez-zależnościowe seamy OSS:

- **`@open-mercato/shared/lib/telemetry/runtime.ts`:**
  - pojedynczy slot `registerTelemetryMetricObserver` + `hasTelemetryMetricConsumer()` — fan-out z `recordTelemetryMetric()` niezależny od aktywnego OTel runtime (zero double-countingu w trybie dual `OTLP + APM`);
  - pojedynczy slot `registerTelemetryHttpObserver` + `recordTelemetryHttpDuration` (przekazuje m.in. `method`, `route`, `moduleId`, `status`, `durationMs`, `startedAtMs`, `wallStartEpochMs` oraz opcjonalny `tenantId` — wyłącznie do obserwatora APM, **nigdy** do metryk OTel);
  - lekki `registerTelemetryJobObserver` — 1 synchroniczne wywołanie na zakończony job obok `recordJobExecution` z `queueName`, `durationMs`, `outcome` i `tenantId` odczytanym z istniejącego `metadata._tenant` (`#12314`);
  - właścicielstwo `collectTelemetryMetrics()`: w trybie APM-only 10-sekundowy sampler APM wywołuje kolektory pull-based; gdy działa OTel runtime, APM pomija pull (jeden puller naraz).
- **Spójne bramkowanie istniejących emitentów `om.*` (OSS):** `command-bus`, `enricher-runner`, `encryption/metrics` (w tym `recordDekCacheMetric`), `core/bootstrap` (cache), `queue-provider-kit/metrics` oraz kolektory pul/replik przechodzą na `hasTelemetryMetricConsumer()`. (Bez wrappera `pool.connect` / `db_pool_wait` i bez `declareTelemetryConsumer`.)
- **HTTP dispatcher (`packages/core/src/api/dispatcher.ts`):** jedno miejsce rejestracji po `#12701` (wspólne dla `apps/mercato` i `create-app/template`), z `skipApmObserver` dla `/api/apm/*` i backstopem `Cache-Control: private, no-store`.
- **Własny 10-sekundowy sampler runtime w APM:** `monitorEventLoopDelay({ resolution: 20 })` (`excess_delay = max(0, raw - 20 ms)` liczone w warstwie zapytań/UI), `performance.eventLoopUtilization()`, `process.memoryUsage()`, `v8.getHeapSpaceStatistics()`, `process.cpuUsage()` oraz `collectTelemetryMetrics()` (daje za darmo `om.db.pool.*` per pula oraz `om.db.replica.healthy`, `om.db.replica.lag_ms` i `om.db.read_routing.decisions`).

### 2.2 Wiele procesów, repliki aplikacji i repliki bazy

- **Start (lekki hook w 2 miejscach, zero statycznych importów `@open-mercato/enterprise` w OSS/template):**
  1. `apps/mercato/src/instrumentation.ts` (rola `server`, wzorowane na dynamicznym ładowaniu modułu `maintenance`, bez tworzenia `AppContainer`);
  2. `packages/queue/src/worker/runner.ts` (obok `initTelemetry()` — obejmuje automatycznie zarówno `mercato queue worker --all`, jak i dedykowane single-queue workery `mercato queue worker <nazwa>`).
- **Graceful shutdown:** istniejący `registerDeferredShutdownHook` z limitem czasu (`deadlineMs`, zmergowany w `#12706`) i `flushBeforeExit()`, zamykający bieżące okno z `partial = true`.
- **Multi-pod i multi-process:**
  - każdy proces dostaje unikalne `instance_id` (`${role}:${hostname}:${pid}:${bootId8}`);
  - zapisuje 1-minutowy heartbeat i buckety `1m` z deterministycznym jitterem `0..10 s`;
  - rollupy `5m`/`1h` (jeden lider pod `pg_try_advisory_lock`, opóźniony watermark `now - 120 s`) bezstratnie sumują wektory histogramów `int4[]` między wszystkimi podami (prawdziwe klastrowe p50/p95/p99), a dla metryk zasobów zachowują średnią per pod i szczyt najgorszego poda (`MAX`);
  - read-repliki i pule drugorzędne (`primary`, `replica:*`, `search.pgvector`, `events.publisher`) są obserwowane osobno przez istniejące metryki `om.db.pool.*` i `om.db.replica.*`;
  - jedna osobna baza APM (`OM_APM_DATABASE_URL`) przypada na jedną instalację Open Mercato.

### 2.3 Struktura kodu i magazyn (zewnętrzny PostgreSQL 15+)

- **Jeden moduł Enterprise:** cały kod Enterprise żyje w `packages/enterprise/src/modules/apm/` (wykorzystując istniejącą zależność `pg` z `@open-mercato/enterprise`), bez wydzielania dodatkowych pakietów workspace (`enterprise-apm-kit` / `enterprise-apm-driver-postgres`) i bez zamrażania publicznego kontraktu driverów w OSS.
- **Wewnętrzna granica storage:** `packages/enterprise/src/modules/apm/lib/storage/{types,postgres}.ts` (`ApmSink` + `ApmQueryStore`) — czysty interfejs wewnętrzny umożliwiający ewentualne wydzielenie w przyszłości bez łamania kompatybilności.
- **Zero tabel w głównej bazie aplikacji:** `privacy.ts` deklaruje `dataClasses: []`.
- **Tabele w zewnętrznej bazie APM (partycje dzienne + automatyczne usuwanie przestarzałych partycji):**
  - `apm_http_buckets_1m` (`48h`) → `_5m` (`14d`) → `_1h` (`90d`) — RED, SLO, Apdex, 2 histogramy `int4[]` (`all` i `2xx/3xx`), status `409`;
  - `apm_signal_buckets_1m` (`48h`) → `_5m` (`14d`) → `_1h` (`90d`) — runtime, PG Pool, read-repliki, cache, kolejki, konflikty `om.crud.conflict`;
  - `apm_tenant_health_raw_5m` (`24h`) → `_5m` (`14d`) → `_1h` (`60d`) — per tenant (`O(T)`, limit 1000 → `__other__`): HTTP (`req_count`, `5xx`, `409`, `slo_met/total`, histogram latencji) + joby kolejek (`queue_jobs`, `queue_failed`, `queue_ms_sum`);
  - `apm_instance_heartbeats` — aktywność i metadane instancji (rola, ostatni meldunek);
  - `apm_completeness_1m` (`14d`) → `_1h` (`30d`) — utracone zdarzenia, błędy flusha, czas otwarcia breakera, overflow kardynalności, `conflict_dropped_rows`.
- **Niezawodność (poprawki `PoC-1..6`):** wersjonowane migracje pod `pg_advisory_lock`, `bucket_ts` z granicy okna + monotoniczny guard `rotate()`, transakcyjne `writeWindow()`, fail-open circuit breaker (`3` błędy / timeout `3000 ms` → backoff `30..300 s`, niezależny probe z jitterem, ring buffer ≤ `4 MB`), spójne per-oknowe liczniki completeness.
- **Guard L1 & L2:**
  - **L1 (`same_as_app_database`) — twardy blok zawsze:** weryfikacja `(current_database(), oid)` i braku tabel rdzenia (`mikro_orm_migrations`, `tenants`, `users`);
  - **L2 (`same_pg_cluster`) — defense-in-depth:** w dev ostrzeżenie + banner; w `NODE_ENV=production` blokada startu z obejściem `OM_APM_ALLOW_SHARED_PG_CLUSTER=true`; przy niedostępności bazy APM na starcie proces startuje fail-open (`unverified_pending_probe`) i weryfikuje izolację przy pierwszym udanym probe (bez crashowania działającego ruchu).

---

## 3. Jeden ekran UI i reguła statusu

Lokalizacja: `Settings → System → Performance Monitoring` (`/backend/config/performance-monitoring`), wyłącznie dla aktywnych superadminów instalacji (`isLiveInstallationSuperAdmin`, uprawnienie `apm.view`, bez `setup.ts` — nigdy nie seedowane na role tenantowe, `Cache-Control: private, no-store`, `404` gdy moduł wyłączony).

### 3.1 Reguła statusu (od 1. minuty działania — stałe progi SLO)

- **Czerwony (`Critical`):** `5xx >= OM_APM_CRITICAL_5XX_PCT` (domyślnie `1%`) LUB `p95 > 2× OM_APM_SLO_LATENCY_MS` LUB brak heartbeatu znanej aktywnej instancji `> 3 min` LUB niezdrowa replika DB (`om.db.replica.healthy === 0`) LUB utrzymujące się `pg_pool_pending > 0` / otwarty circuit breaker.
- **Żółty (`Degraded`):** spełnienie SLO `< OM_APM_SLO_TARGET_PCT` (domyślnie `99%`) LUB `p95 > OM_APM_SLO_LATENCY_MS` LUB `event_loop_excess_p99 > 50 ms` LUB `pg_pool_used / max >= 80%` LUB podwyższony lag repliki LUB co najmniej jeden tenant narusza SLO / ma podwyższone `5xx` LUB wykryto utratę telemetrii.
- **Zielony (`Healthy`):** brak warunków żółtych i czerwonych oraz co najmniej jedna aktywna instancja raportująca. Stan „brak ruchu” jest jawnie odróżniony od „utraty telemetrii” i „instancja nie raportuje”.

### 3.2 Zawartość ekranu

1. **Nagłówek zdrowia i skali:** wyraźny status `Healthy / Degraded / Critical` z listą aktywnych powodów (gdy żółty/czerwony), kluczowe liczby bieżącego okna (`req/min`, aktywne instancje web/worker, aktywni tenanci, `p95`, % SLO), przełącznik zakresu (`1h / 6h / 24h / 7d / 30d`), baner kompletności / ostrzeżenie Guard L2.
2. **Karty KPI (6–8):** Throughput, Latencja (`p50/p95/p99` + `sample_count` i oznaczenie *low confidence* poniżej progu próbek), Error Rate (`5xx` + osobno `409`), Apdex/SLO, PG Pool + stan/lag read-replik, Event Loop (`excess_delay`) & Heap/CPU, Cache Hit Ratio + `fallback_active`, Kolejki (wait/duration/failed/stalled + link do `Queue Status`).
3. **Wykresy główne:** Latencja w czasie (`all` vs `2xx/3xx` + linia progu SLO), Throughput & błędy, sparklines zasobów runtime i puli PG.
4. **Dwie tabele na tym samym ekranie:**
   - **Top 10 najwolniejszych / najbardziej obciążających endpointów** (`routeKey`, req, `p95`, `5xx %`, `409`, SLO);
   - **Tenant Health** (ukryta w instalacjach 1-tenantowych; ranking najgorszych tenantów wg `p95`, `5xx %`, `409`, SLO i jobów kolejek).

---

## 4. Konfiguracja i domyślny setup

- **Dev / Docker Compose:** dedykowany lekki kontener `apm-postgres` w Docker Compose (port `5433`, baza `open-mercato-apm`) oraz gotowa domyślna linijka `OM_APM_DATABASE_URL` w `.env.example` (bez fallbacku dla dev bez Dockera).
- **Włączenie w dev:** wystarczy włączyć moduł (`OM_ENABLE_ENTERPRISE_MODULES=true` + `OM_ENABLE_ENTERPRISE_MODULES_APM=true`).
- **Włączenie w produkcji:** włączenie modułu + `OM_APM_DATABASE_URL` (TLS domyślnie `true`). Brak `OM_APM_DATABASE_URL` nie crashuje aplikacji (fail-open); UI pokazuje krótką instrukcję konfiguracji.

| Zmienna `.env` | Domyślnie | Przeznaczenie |
|---|---|---|
| `OM_ENABLE_ENTERPRISE_MODULES` | `false` | Główna bramka Enterprise |
| `OM_ENABLE_ENTERPRISE_MODULES_APM` | `false` | Opt-in modułu `apm` (od razu uruchamia zbieranie) |
| `OM_APM_ENABLED` | `true` (gdy moduł włączony) | Awaryjny kill switch zbierania (`false` zatrzymuje kolektor bez wyłączania modułu) |
| `OM_APM_DATABASE_URL` | w `.env.example`: `postgres://postgres:postgres@localhost:5433/open-mercato-apm` | URL zewnętrznej bazy APM PG 15+ (wymagany w prod) |
| `OM_APM_DATABASE_SSL` | `true` w prod / `false` w dev | TLS połączenia z bazą APM |
| `OM_APM_AUTO_MIGRATE` | `true` | Automatyczne, idempotentne migracje przy starcie pod `pg_advisory_lock` (`false` + `yarn mercato apm migrate`) |
| `OM_APM_ALLOW_SHARED_PG_CLUSTER` | `false` | Obejście blokady Guard L2 w produkcji |
| `OM_APM_TENANT_ATTRIBUTION` | `health` | `health` \| `off` (opt-out śledzenia per tenant) |
| `OM_APM_SLO_LATENCY_MS` | `500` | Domyślny próg latencji SLO (ms) i linia na wykresie |
| `OM_APM_SLO_TARGET_PCT` | `99` | Docelowy % spełnienia SLO (poniżej → żółty) |
| `OM_APM_CRITICAL_5XX_PCT` | `1` | Próg błędu `5xx` dla statusu czerwonego (%) |
| `OM_APM_MAX_ROUTES` / `OM_APM_MAX_TENANTS` | `500` / `1000` | Limity kardynalności per okno przed zrzutem do `__other__` |
| `OM_APM_RETENTION_5M_DAYS` / `OM_APM_RETENTION_1H_DAYS` | `14` / `90` | Retencja warstw rollupowych (dni) |

*Uwaga:* konfiguracja progów i pauzowanie zbierania z poziomu UI (`apm_operator_config`, komenda `CommandBus`, optimistic locking, modal ustawień) nie jest budowana teraz — można ją dołożyć jako opcjonalne rozszerzenie, jeśli zajdzie taka potrzeba.

---

## 5. Bramka wydajnościowa

Mierzona na harnessie `performance-testing` (Tier M, kontrola trybu V8 GC, A/B `V0` vs `APM-only`):
- `app` CPU na operację `<= +3%` (cel `+2%`), HTTP `p95 <= +3%` (bez ścieżki SQL oczekiwane `~+1%`), `0` błędów spowodowanych przez APM;
- śledzony RAM bufora APM `<= 16 MB`;
- APM wyłączony (`off`) nieodróżnialny od `V0`;
- soak z awarią bazy APM `> 7,5 min`: fail-open, backoff do `300 s`, niezależny probe i `0` błędów HTTP.

---

## 6. Podział na specyfikacje

1. **Spec 1 (OSS):** `.ai/specs/2026-12-15-apm-ingestion-seams.md` — przycięty w miejscu PR `#12692` (`metricObserver`, `httpObserver` z `tenantId`, lekki `jobObserver` z `metadata._tenant`, spójne bramkowanie emitentów `om.*`, podpięcie w `packages/core/src/api/dispatcher.ts`, właścicielstwo `collectTelemetryMetrics()`).
2. **Spec 2 (Enterprise):** nowy lekki spec `.ai/specs/enterprise/2026-12-XX-enterprise-apm.md` — jeden moduł `packages/enterprise/src/modules/apm/` (kolektor, 10 s sampler, lekki hook startowy w `instrumentation.ts` i `worker/runner.ts`, wewnętrzny storage PG + Guard L1/L2 + rollupy + heartbeat, superadmin API `/api/apm/*`, jeden ekran UI, Docker Compose `apm-postgres`).
3. **Porzucony stary Spec 2:** `.ai/specs/2026-12-15-apm-storage-driver-contract.md` (z gałęzi `cez/82c4a3e3`) nie jest realizowany.

---

## 7. Out of scope

Na ten moment nie potrzebujemy tak szczegółowej obserwowalności; brak zamrażania publicznych kontraktów nie blokuje ewentualnego dodania tych elementów w przyszłości:
- obserwacja per-query SQL (`attachPoolQueryObserver`, przeniesienie `sanitizeSqlStatement`, Key Queries, `pg_stat_statements`, wykrywanie N+1, `EXPLAIN`);
- rozbicie czasu per request (`ApmRequestTraceContext`, Wall-Clock vs Cumulative / interval union, `db_pool_wait` / `declareTelemetryConsumer`, `Server-Timing`, Slow Samples / Waterfall, audyt próbek i GDPR purge próbek);
- statystyczny baseline (rolling median / sezonowy Double-MAD), ręczna rekalibracja, adnotacje deploymentów;
- generyczne Custom Metrics z osobnymi regułami cardinality/PII;
- panel ustawień w UI (`apm_operator_config`, komenda `CommandBus`, modal edycji progów/pauzy);
- dostępność panelu przy całkowitej awarii aplikacji/głównej bazy (osobny proces `mercato apm serve`);
- publiczny kontrakt pluggable storage driverów (`ApmStorageDriver` STABLE v1, generator CLI, TimescaleDB, SQLite, ClickHouse, Prometheus/Tempo) i osobne pakiety `enterprise-apm-kit` / `enterprise-apm-driver-postgres`;
- Browser RUM, porównywanie wydajności między wersjami / raporty regresji wydań, Grafana Bundle (`#9347`), dane APM w call-home (`#12324`).
