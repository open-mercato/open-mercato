# Porównanie 3 opcji UI (bez duplikujących się zakładek) — Narzędzia MCP

Interaktywny prototyp porównujący 3 warianty podziału narzędzi zapisu i tylko-odczytu (bez duplikującej się zakładki „Wszystkie”), używający tych samych syntetycznych danych (7 narzędzi zapisu + 5 read-only/agentowych).

- **Opcja A (`#s1`):** Zero zakładek — jedna lista domyślnie pokazująca zapis, przełącznik/KPI „Pokaż też tylko-odczyt” + podpowiedź wyszukiwarki przy ukrytych dopasowaniach.
- **Opcja B (`#s2`):** Główna karta wyłącznie z narzędziami zapisu + zwijana sekcja `CollapsibleSection` z narzędziami read-only pod spodem i wspólną wyszukiwarką nad kartami.
- **Opcja C (`#s3`):** Dwie rozłączne zakładki (`Narzędzia zapisu | Tylko odczyt`) bez „Wszystkie”, ze wspólną wyszukiwarką nad zakładkami i licznikiem trafień na nieaktywnej zakładce.

## Ustalona decyzja (poza wyborem wariantu UI)
- Nowe dedykowane uprawnienie (np. `ai_assistant.mcp_policies.manage`) oddzielające konfigurację promptów/modeli (`ai_assistant.settings.manage`) od prawa włączania trybu `Direct` dla narzędzi MCP.

## Zamierzone różnice prototypu
- Lokalne ikony SVG sprite zamiast `lucide-react`, polskie teksty na stałe zamiast `useT()`, stan w pamięci przeglądarki.
