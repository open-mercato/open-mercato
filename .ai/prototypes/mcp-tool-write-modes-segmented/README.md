# Narzędzia MCP — wariant z natywnym `SegmentedControl` w toolbarze

Interaktywny prototyp wariantu z natywnym DS `SegmentedControl` (`packages/ui/src/primitives/segmented-control.tsx`) w pasku narzędzi: **`Zapis | Tylko odczyt | Wszystkie`** (obok `SearchInput`, bez osobnego rzędu zakładek i z możliwością pokazania wszystkich narzędzi naraz).

## Ekrany
- **`#s1`:** Główny ekran edycji (z nowym uprawnieniem `ai_assistant.mcp_policies.manage`), KPI strip, ENV baseline, `SearchInput` + 3-elementowy `SegmentedControl` z żywymi licznikami, per-row `SegmentedControl` (`size="sm"`), akcje zbiorcze per moduł i sticky save bar z diffem.
- **`#s2`:** Stan read-only dla admina AI, który ma `ai_assistant.settings.manage`, ale nie ma `ai_assistant.mcp_policies.manage`.

## Zamierzone różnice prototypu
- Lokalne ikony SVG sprite zamiast `lucide-react`, polskie teksty na stałe zamiast `useT()`, stan w pamięci przeglądarki.
