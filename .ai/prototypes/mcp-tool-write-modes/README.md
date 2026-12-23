# Polityki zapisu narzędzi MCP — prototyp UX

Interaktywny prototyp klikalny dla rozdzielenia globalnego `OM_MCP_MUTATION_MODE` na tryby zapisu per narzędzie (`deny` | `approval` | `direct`) w Open Mercato (`ai_assistant`, `agent_orchestrator`, `elevenlabs`).

- **Bazowy spec:** `.ai/specs/2026-10-21-mcp-tool-exposure-parity-and-audit.md` (sekcja Future Work: `ai_mcp_tool_policies`) oraz `.ai/specs/2026-12-11-ai-tools-external-runtime-channel.md`.
- **Dane:** wyłącznie syntetyczne, fikcyjne (nazwy narzędzi wzorowane na typach w repo, bez danych produkcyjnych).

## Inwentarz ekranów

| ID | Ekran | Co demonstruje |
|---|---|---|
| `s1` | Polityki zapisu narzędzi MCP (interaktywny) | KPI posture bar (klikalne filtry), tryb domyślny fallback, zakładka Write-first z grupowaniem per moduł, 3-pozycyjny `SegmentedControl`, akcje zbiorcze per moduł, drawer szczegółów narzędzia, modal ryzyka dla narzędzi `Destructive`, sticky save bar z diffem i toastem. |
| `s2` | Zakładka „Wszystkie narzędzia” | Widok ekspozycji MCP (narzędzia read-only, agent tools `agentRef`, powody ukrycia `Denylist` / `Tryb zapisu`), bez zbędnych kontrolek zapisu na narzędziach tylko do odczytu. |
| `s3` | Dialog potwierdzenia ryzyka | Statyczny stan modalu dla narzędzi `isDestructive` / `explicitDirectOnly` (np. Code Mode `execute`) przy próbie przełączenia na `Direct`. |
| `s4` | Sufit środowiskowy + Konflikt 409 | Baner aktywnego sufitu (`OM_MCP_MAX_MUTATION_MODE=approval`) z zablokowaną opcją `Direct` i uczciwym pokazaniem zapisanej intencji vs efektywnego trybu + baner konfliktu optimistic-lock (409). |
| `s5` | Punkty wejścia (AI Assistant Settings + ElevenLabs) | Kompaktowa karta-skrót w AI Assistant Settings oraz per-tool status zapisu w `ToolSelector` (ElevenLabs) zamiast globalnego `Writes inactive`. |

## Zachowane reguły domenowe

- `isMutation: false` narzędzia nie mają trybu zapisu.
- `mcp.approvalMode === 'refuse'` (Code Mode `execute`) nie może wejść w kolejkę `Approval`.
- `POST /api/ai_assistant/tools/execute` pozostaje read-only dla mutacji.
- Zapis konfiguracji wymaga optimistic locking (`updatedAt`) i wpisu audytowego.

## Założenia `[ASSUMPTION]` do potwierdzenia przez użytkownika

- `[ASSUMPTION-1]` **Env vs UI/DB:** `OM_MCP_MUTATION_MODE` pełni rolę wartości domyślnej, a opcjonalny sufit (`OM_MCP_MAX_MUTATION_MODE` lub flaga CLI `--mutation-mode deny`) twardo blokuje eskalację.
- `[ASSUMPTION-2]` **Miejsce w nawigacji:** dedykowana strona `/backend/config/ai-assistant/mcp-tools` z kartą-skrótem w AI Assistant Settings i linkami z Agent Orchestrator / ElevenLabs.
- `[ASSUMPTION-3]` **External runtime:** ustawienie narzędzia (z `external.allowMutation: true`) na `Direct` odblokowuje je również w `externalToolGateway` (ElevenLabs), bez globalnego `OM_MCP_MUTATION_MODE=direct`.

## Zamierzone różnice prototypu względem produkcji

- Ikony pochodzą z lokalnego sprite'a SVG zamiast importów `lucide-react`.
- Etykiety są wpisane na stałe po polsku zamiast `useT()`.
- Komentarze w pasku prototypu używają `localStorage` i eksportu do `comments.js` (nie są współpracą na żywo).
- Wszystkie akcje (zapis, filtry, modal, drawer) działają wyłącznie lokalnie w pamięci przeglądarki.
