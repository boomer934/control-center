# Corsie di lavoro: Claude e Codex in parallelo

_Creato il 2026-11-17. Modelli aggiornati il 2026-11-18. Piano esecutivo fino alla v1.0 il 2026-12-01. Questa tabella assegna corsia, modello, effort e revisione. I criteri di completamento e i testi per `/goal` sono nel [piano](PIANO.md#goal-per-ogni-fase)._

## Principi

1. **Claude (Opus 5.5) prende ciò che è delicato:** architettura nuova, contratti, sicurezza, bridge, scrittura di file dell'utente, audit. **Codex (`gpt-6.2-sol`) prende il lavoro già specificato:** UI su dati pronti, servizi con test come criterio di fine, pannelli, parser, packaging.
2. **Codex usa GPT-6.2 Astra per una seconda opinione indipendente**, a effort `high`, in una sola passata per PR: pipe della 4.1, `mcp-bridge` della Fase 7 e audit prima della pubblicazione.
3. **Effort:** `medium` per lavoro definito, `high` per logica non banale o sicurezza, tetto normale `high`. `xhigh`, `max` e `ultra` mai di default: solo per un problema bloccato, annotato in `STORIA.md`.
4. **Una sotto-fase per sessione**, chiusa con `fine-sessione` (anche in Codex: il file è in `.agents/skills/`).
5. **Revisione incrociata:** ogni PR di Codex che tocca IPC, processi, file system, permessi o file dell'utente passa da `/code-review high` in Claude prima del merge. Le PR di Claude passano da `/code-review` come da piano.

## Modelli e quando usarli

| Agente | Modello         | Uso                                                                          |
| ------ | --------------- | ---------------------------------------------------------------------------- |
| Claude | Opus 5.5        | Sicurezza, architettura, contratti, bridge, audit, revisione di PR sensibili |
| Claude | Sonnet 5.5      | Bookkeeping di sessione, piccole correzioni, memoria                         |
| Claude | Haiku 5.5       | Solo subagent `explorer`                                                     |
| Codex  | `gpt-6.2-sol`   | Implementazione specificata. Effort `medium` o `high` secondo la tabella     |
| Codex  | `gpt-6-luna`    | Meccanico: fixture, bozze di test, documentazione. Effort `medium`           |
| Codex  | `gpt-6.2-astra` | Solo seconda opinione di sicurezza (vedi principio 2)                        |

`gpt-6.1-terra` e i modelli 5.x non si usano. Sol, Astra e Luna sono presenti nel catalogo locale di Codex. [Annuncio OpenAI di GPT-6.2](https://openai.com/index/introducing-gpt-6-2-astra-sol/).

## Regole di convivenza

- **Due cartelle, due branch.** Claude lavora in `control-center`; Codex in un worktree separato: `git worktree add ..\control-center-codex -b feat/<nome> main`, poi `npx pnpm@10.34.9 install` lì dentro. Mai due agenti nella stessa cartella.
- **Istruzioni condivise:** `AGENTS.md`, `CLAUDE.md` e le skill di sessione sono tracciati su `main`. Un nuovo worktree eredita queste istruzioni.
- **File caldi:** `packages/ipc-contract/src/contract.ts`, `pnpm-lock.yaml`, `package.json`. Il contratto IPC lo cambia una corsia per volta (vedi onde). Dopo un rebase, il lockfile si rigenera con `pnpm install`, non si risolve a mano.
- **Memoria:** `STATO.md` ha una sezione per corsia ("Corsia Claude", "Corsia Codex"); ogni agente modifica solo la propria. `PROSSIMI_PASSI.md` marca ogni voce `[Claude]` o `[Codex]`. La voce di `STORIA.md` si aggiunge a fine sotto-fase, dopo il rebase su `main`.
- **Merge:** a mano, a CI verde. Chi finisce per primo unisce; l'altro fa rebase.
- **ADR:** le scrive chi introduce la dipendenza o la scelta. Il numero si prende dopo il rebase.
- **Limiti Claude:** resta la regola del 95% (handoff in `STATO.md`, commit locale, niente push).

## Ripartizione per fase

### Lavoro da fare

Piano esecutivo del 2026-12-01 (vedi [PIANO.md](PIANO.md#piano-esecutivo-dalla-5g-alla-v10-2026-12-01)). Corsia, modello, effort, branch e revisione di ogni sotto-fase sono già fissati: si esegue così com'è.

| Sotto-fase                                          | Corsia | Modello · effort                              | Branch                                                                      | Revisione                                                   |
| --------------------------------------------------- | ------ | --------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 5g.2 revisione e collaudo                           | Claude | Opus 5.5 · high                               | — (PR #102 di Codex)                                                        | `/code-review high` e criteri della 5g con le due CLI reali |
| 5j.1 Livelli di accesso e contratto                 | Claude | Opus 5.5 · high                               | `feat/5j1-access-levels`                                                    | Codex incrociata e `gpt-6.2-astra` high                     |
| 5j.2 Fondamenta di design                           | Claude | Opus 5.5 · high                               | `feat/5j2-design-foundation`                                                | impeccable nei due temi e test visivi                       |
| 5j.3 Applicazione della UI                          | Codex  | `gpt-6.2-sol` · high                          | `feat/5j3-ui-identity`                                                      | Claude `/code-review high` e impeccable                     |
| 5j.4 Movimento e stile                              | Codex  | `gpt-6.2-sol` · medium                        | `feat/5j4-motion-pass`                                                      | Claude impeccable e budget 60 fps                           |
| 5j.5 Debito UI                                      | Codex  | `gpt-6.2-sol` · medium                        | `fix/5j5-ui-debt`                                                           | Claude `/code-review medium`                                |
| 6.0 Contratto infra                                 | Claude | Opus 5.5 · high                               | `feat/6-infra-contract`                                                     | Codex incrociata                                            |
| 6.1 Docker · 6.2 Porte · 6.3 GPU                    | Codex  | `gpt-6.2-sol` · high (6.1), medium (6.2, 6.3) | `feat/6-1-docker`, `feat/6-2-ports`, `feat/6-3-gpu`                         | Claude `/code-review high` su socket Docker e processi      |
| 6.4 Servizi sulla mappa                             | Codex  | `gpt-6.2-sol` · medium                        | `feat/6-4-service-nodes`                                                    | impeccable e budget 60 fps                                  |
| 5i.1a · 5i.2a · 5i.3a (main, contratto, schema)     | Claude | Opus 5.5 · high                               | `feat/5i1a-diff-tests`, `feat/5i2a-intervention`, `feat/5i3a-fork`          | Codex incrociata; per la 5i.2a anche `gpt-6.2-astra` high   |
| 5i.1b · 5i.2b · 5i.3b (UI)                          | Codex  | `gpt-6.2-sol` · high                          | `feat/5i1b-diff-tests-ui`, `feat/5i2b-intervention-ui`, `feat/5i3b-fork-ui` | Claude `/code-review high` e impeccable                     |
| 7.0 Contratto harness ed engine, schema v5          | Claude | Opus 5.5 · high                               | `feat/7-0-harness-engine-contract`                                          | Codex incrociata e `gpt-6.2-astra` high                     |
| 7.1 `inference-client` · 7.2 scoperta degli engine  | Codex  | `gpt-6.2-sol` · high (7.1), medium (7.2)      | `feat/7-1-inference-client`, `feat/7-2-engine-discovery`                    | Claude `/code-review high` su endpoint remoti e chiavi      |
| 7.3 `mcp-bridge` · 7.4 politica di delega           | Claude | Opus 5.5 · high                               | `feat/7-3-mcp-bridge`, `feat/7-4-delegate-policy`                           | `/code-review high` e `gpt-6.2-astra` high                  |
| 7.5 Comandi rapidi locali                           | Codex  | `gpt-6.2-sol` · high                          | `feat/7-5-quick-commands`                                                   | Claude `/code-review high` (scrittura di file)              |
| 7.6 Harness ACP (main) · 7.7 harness su engine      | Claude | Opus 5.5 · high                               | `feat/7-6-acp-harness`, `feat/7-7-harness-on-engine`                        | Codex incrociata e `gpt-6.2-astra` high (processi, fs)      |
| 7.6 Harness ACP (UI e Settings › Agents)            | Codex  | `gpt-6.2-sol` · high                          | `feat/7-6-acp-harness-ui`                                                   | Claude `/code-review high` e impeccable                     |
| 8.1 Registry e toggle (main)                        | Claude | Opus 5.5 · high                               | `feat/8-1-mcp-registry`                                                     | `/code-review high`                                         |
| 8.2 Vista MCP & Skills ed editor                    | Codex  | `gpt-6.2-sol` · high                          | `feat/8-2-mcp-skills-view`                                                  | Claude `/code-review high` sui file utente e impeccable     |
| 8.3 Gateway con permessi e budget                   | Claude | Opus 5.5 · high                               | `feat/8-3-mcp-gateway`                                                      | `/code-review high` e `gpt-6.2-astra` high                  |
| 8.4 Ricerca semantica dei tool                      | Codex  | `gpt-6.2-sol` · medium                        | `feat/8-4-tool-search`                                                      | Claude `/code-review medium`                                |
| 9 Telemetria locale                                 | Codex  | `gpt-6.2-sol` · medium                        | `feat/9-telemetry`                                                          | Claude `/code-review medium` e impeccable                   |
| 10.1 Packaging, beta, font, icona                   | Codex  | `gpt-6.2-sol` · medium                        | `feat/10-1-packaging`                                                       | Claude `/code-review high`                                  |
| 10.2 Audit e termini Anthropic                      | Claude | Opus 5.5 · high                               | `chore/10-2-audit`                                                          | `/code-review ultra` (lo lancia l'utente) e `gpt-6.2-astra` |
| Trasversale: fixture, bozze di test, documentazione | Codex  | `gpt-6-luna` · medium                         | nel branch della sotto-fase                                                 | verifica nel contesto della sotto-fase                      |
| Memoria di fine sessione                            | Claude | Sonnet 5.5 · medium                           | `docs/…`                                                                    | —                                                           |

> 2026-12-01: la 5i.1b l'ha fatta Claude insieme alla 5i.1a (stessa PR, `feat/5i1a-diff-tests`), perché il goal dell'utente la comprendeva. A Codex restano 5i.2b, 5i.3b e la revisione incrociata della 5i.1.
>
> 2026-12-02: anche la 5i.2b l'ha fatta Claude con la 5i.2a (`feat/5i2a-intervention`, ADR 0026), per lo stesso motivo. A Codex restano la 5i.3b e la revisione incrociata della 5i.2 (con Astra).

**Numeri ADR provvisori**, da confermare dopo il rebase: 0023 livelli di accesso (5j.1), 0024 infrastruttura (6.0), 0025 schema v4, diff e test (5i.1, assegnato), 0026 `mcp-bridge` e SDK MCP (7.2), 0027 gateway MCP (8.3), 0028 font (10.1).

**File caldi nella 5j:**

- `contract.ts`, `agent-config.ts` e gli schemi degli eventi: Claude fino al merge della 5j.1;
- `tokens.json`, `componenti.css` e `ui/`: Claude fino al merge della 5j.2;
- `App.tsx`, `SessionDock.tsx` e `session.css`: Codex dalla 5g.2 alla 5j.4;
- la 5j.5 tocca solo `live/` ed `e2e/`.

### Priorità Codex e lavoro simultaneo

Chiusa, tranne la 5g.2 (riportata in "Lavoro da fare").

| Sotto-fase                                      | Corsia | Modello       | Effort | Consegna e verifica                                                                                                                     |
| ----------------------------------------------- | ------ | ------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| 5f.1 · Codex, processo e contratti              | Claude | Opus 5.5      | high   | Campi `model`/`effort` nel contratto, validazione, argomenti CLI, evento `session.configChanged`. Revisione incrociata prima del merge. |
| 5f.2 · Codex, chat e Vista Live                 | Codex  | `gpt-6.2-sol` | high   | Selettore e avviso nel compositore, pannello agenti, ispettore, E2E. Impeccable e prova su Windows.                                     |
| 5h.1 · Catalogo Claude e contratto capacità     | Claude | Opus 5.5      | high   | `initialize` di Claude, `claude/catalog.ts`, schema `Capability`, `capabilities:*`, istantanea e diff. `gpt-6.2-astra` sul contratto.   |
| 5h.2 · Inventario Codex, allowlist e sonde      | Claude | Opus 5.5      | high   | Metodi di sola lettura dell'app-server, elenco chiuso dei metodi, sonde senza chat. Revisione incrociata (IPC, processi).               |
| 5h.3 · Fixture e `fake-codex` esteso            | Codex  | `gpt-6-luna`  | medium | Risposte ripulite di `experimentalFeature/list`, `skills/list`, `mcpServerStatus/list`. Revisione Claude. Dopo 5h.1 su `main`.          |
| 5h.4 · Sonda di compatibilità nel bot           | Codex  | `gpt-6.2-sol` | high   | `packages/agent-compat`, `scripts/compat/probe.mjs` con test. Revisione Claude. Dopo 5h.1 su `main`.                                    |
| 5h.5 · Vista "Novità e capacità"                | Codex  | `gpt-6.2-sol` | medium | Rotta `#/capabilities`, badge, "segna come viste", stati vuoti, E2E. Impeccable nei due temi e revisione Claude. Dopo 5h.2.             |
| 5h.6 · Workflow `compat-watch` e auto-merge     | Claude | Opus 5.5      | high   | Config di deploy: cron, guardia sul diff, token dedicato. `/code-review` high.                                                          |
| 5h.7 · Aggiornamento con electron-updater       | Codex  | `gpt-6.2-sol` | high   | Subentro per crediti Claude esauriti. ADR 0020, `app:update-status`, NSIS x64 anticipato. Impeccable e revisione `high`.                |
| 5g.1 · Sessioni simultanee, isolamento nel main | Claude | Opus 5.5      | high   | Sessioni per worktree, autorizzazioni e interruzioni isolate. Revisione incrociata prima del merge.                                     |
| 5g.2 · Sessioni simultanee, UI e verifica       | Codex  | `gpt-6.2-sol` | high   | Corsie per sessione e ripresa dalla cronologia. Impeccable, E2E con fixture e prova con entrambe le CLI reali.                          |

**5h prima della 5g (scelta dell'utente, 2026-11-27).** Dopo il merge della PR #79 la corsia Claude fa la 5h (piano in [FASE_5h.md](FASE_5h.md)) mentre Codex fa la 5f.2; poi Codex prende 5h.3–5h.5 e Claude torna alla 5g.1.

Claude consegna per primi esempi di eventi e firme del contratto. Codex può chiudere la 5e+ e preparare le fixture e i test in un branch proprio mentre Claude lavora al main. Il collegamento di normalizzatore e UI parte quando il relativo contratto è su `main`. Per la 5g si segue lo stesso ordine: Claude definisce il contratto di isolamento, Codex prepara le verifiche del doppio flusso, poi li collega. Le due corsie mantengono worktree e branch distinti per tutto il lavoro.

**Coordinamento delle due corsie.** Prima di implementare, scambiare base Git, file assegnati, contratto ed esempi con eventi simultanei. Claude ha la responsabilità di schema, IPC e main. Codex ha la responsabilità di normalizzatore, renderer e test di integrazione. Dichiarare in `STATO.md` eventuali eccezioni e l'ordine di consegna. Se i test richiedono un file di proprietà dell'altra corsia, far passare la modifica nella PR del proprietario prima di collegarla. Usare fixture di contratto per proseguire sulla UI durante lo sviluppo del main. Integrare prima il contratto, riallineare i branch e validare il flusso completo sul commit che li riunisce.

### Fasi chiuse

Le righe riportano le assegnazioni del piano precedente. I risultati e le PR sono in [STORIA.md](STORIA.md).

| Fase                                           | Corsia | Modello previsto | Effort | Revisione o nota                                            |
| ---------------------------------------------- | ------ | ---------------- | ------ | ----------------------------------------------------------- |
| 0 Fondamenta della repo                        | Claude | Sonnet 5.5       | medium | Opus per le istruzioni di progetto                          |
| 1a Ricerca UX e architettura dell'informazione | Claude | Opus 5.5         | high   | Revisione dell'utente                                       |
| 1b Direzioni estetiche                         | Claude | Opus 5.5         | high   | Ultracode per esplorare tre direzioni                       |
| 1c Token e design system HTML                  | Claude | Opus 5.5         | high   | impeccable                                                  |
| 1d Prototipo Vista Live                        | Claude | Opus 5.5         | high   | Playwright e impeccable                                     |
| 2 Fixture, schema eventi e normalizzatori      | Claude | Opus 5.5         | high   | Sanitizzazione e test                                       |
| 3a Shell e IPC                                 | Claude | Opus 5.5         | high   | `/code-review` high                                         |
| 3b Logger e Console Errori                     | Claude | Sonnet 5.5       | high   | `/code-review` medium                                       |
| 3c Design system in codice                     | Claude | Sonnet 5.5       | medium | impeccable                                                  |
| 4.0 Canale push nel contratto IPC              | Claude | Opus 5.5         | high   | `/code-review` high                                         |
| 4.1 Hooks bridge e sessione Claude             | Claude | Opus 5.5         | high   | `/code-review` high                                         |
| 4.2 Workspace e terminale                      | Codex  | `gpt-6.1-sol`    | high   | Claude `/code-review` high                                  |
| 4.3 Chat, permessi e cronologia                | Codex  | `gpt-6.1-sol`    | high   | Claude Opus high sui permessi e impeccable                  |
| 4b Git e checkpoint                            | Codex  | `gpt-6.2-sol`    | high   | Claude `/code-review` medium                                |
| 4.1 Seconda opinione sulla named pipe          | Codex  | `gpt-6.2-astra`  | high   | Una passata mirata su `packages/hooks-bridge`               |
| 5a Modello del progetto, scanner e watcher     | Claude | Opus 5.5         | high   | `/code-review` medium                                       |
| 5b Mappa                                       | Claude | Opus 5.5         | high   | impeccable e budget 60 fps in CI                            |
| 5c Timeline e replay                           | Codex  | `gpt-6.2-sol`    | high   | impeccable                                                  |
| 5d Pannello agenti e ispettore                 | Codex  | `gpt-6.2-sol`    | medium | impeccable                                                  |
| 5e Schema `error.detected` e migrazione        | Claude | Opus 5.5         | high   | —                                                           |
| 5e Parser di stack trace e colorazione         | Claude | Opus 5.5         | high   | impeccable sulla UI (fatta da Claude su goal dell'utente)   |
| 5e+ Azioni rapide sugli errori                 | Codex  | `gpt-6.2-sol`    | high   | Impeccable e test IPC. Subentro per crediti Claude esauriti |
| Revisione del frontend (Live e Session)        | Claude | Opus 5.5         | high   | impeccable e budget 60 fps in CI                            |

## Ordine di lavoro (onde)

Le onde sono dipendenze, non date. Dentro un'onda le due corsie lavorano insieme. Le onde 0–5 della prima stesura sono chiuse (Fasi 0–5h).

| Onda | Claude                                                            | Codex                                                    | Si aspetta                                  |
| ---- | ----------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------- |
| G1   | PR del piano esecutivo; revisione della 5g.2 con le due CLI reali | rebase della PR #102 (5g.2) e correzioni della revisione | —                                           |
| G2   | 5j.1 livelli di accesso, poi 6.0 contratto infra                  | 5j.5 debito UI                                           | 5g.2 unita; l'utente unisce anche la PR #60 |
| G3   | 5j.2 fondamenta di design                                         | 6.1 Docker, 6.2 porte, 6.3 GPU                           | 6.0 su `main`                               |
| G4   | revisione della 5j.3, poi 5i.1a                                   | 5j.3 applicazione della UI, poi 5j.4 movimento e stile   | 5j.1 e 5j.2 su `main`                       |
| G5   | 5i.2a, poi 5i.3a                                                  | 5i.1b, 5i.2b, 5i.3b; 6.4 servizi sulla mappa             | ogni "b" attende la sua "a"                 |
| G6a  | 7.0 contratto, poi 7.3 `mcp-bridge` e 7.4 politica di delega      | 7.1 `inference-client`, 7.2 scoperta, poi 7.5 comandi    | tutto attende 7.0; 7.3 e 7.5 attendono 7.1  |
| G6b  | 7.6 harness ACP (main), poi 7.7 harness su engine                 | 7.6 harness ACP (UI)                                     | 7.6 UI attende 7.6 main; parallela a G7     |
| G7   | 8.1 registry e toggle, poi 8.3 gateway                            | 8.2 vista MCP & Skills, poi 8.4 ricerca semantica        | 8.2 attende 8.1; 8.4 attende 8.3 e 7.1; G6a |
| G8   | 10.2 audit                                                        | 9 telemetria, poi 10.1 packaging                         | 10.3 (v1.0.0) quando tutto è su `main`      |

La fine della Fase 4 ha dato la prima versione usabile ogni giorno; la fine di G8 dà la v1.0.0.

## Prompt di avvio per la chat Codex

> Lavori sul progetto Control Center nel worktree `C:\Users\david\Desktop\control-center-codex`. Leggi `AGENTS.md`, `docs/memoria/STATO.md` e `docs/memoria/CORSIE.md`: sei la corsia Codex. Prendi solo le fasi marcate Codex, sul branch indicato, e aggiorna solo la sezione "Corsia Codex" di `STATO.md`. Non toccare `contract.ts` fuori dalla tua sotto-fase. Chiudi con `fine-sessione` e una PR; il merge lo fa l'utente a CI verde.
