# Prossimi passi

In ordine. Il riferimento tra parentesi è alla fase di `PIANO.md`. Le voci fatte restano segnate con ✅ finché la fase non si chiude; poi passano in `STORIA.md`.

> Le Fasi 1, 2, 3, 4 e 5 sono chiuse: sintesi in `STORIA.md`, voci "Chiusura Fase 1"…"Chiusura Fase 5" (il brief `FASE_4.md` è archiviato lì).

## Ora

**Piano esecutivo fino alla v1.0 (2026-12-01).** L'ordine è nelle onde G1–G8 di [CORSIE.md](CORSIE.md#ordine-di-lavoro-onde), le decisioni sono in [PIANO.md](PIANO.md#piano-esecutivo-dalla-5g-alla-v10-2026-12-01) e in [FASE_5j.md](FASE_5j.md). Si esegue tale e quale.

**G1, adesso:**

- ✅ **[Claude] (5g, revisione e prova reale)** Revisione a posteriori della PR #102 (4 rilievi minori → 5j.5) e prova con le due CLI reali verde il 2026-12-01. **5g chiusa.**
- ✅ **[Codex] (5g.2)** Unita con la [PR #102](https://github.com/boomer934/control-center/pull/102) (`9ce1126`, 2026-12-01). L'utente unisce anche la PR #60 (release 1.4.0).

**G2, adesso (5g chiusa il 2026-12-01):**

- ✅ **[Claude] (5j.1)** Unita con la [PR #104](https://github.com/boomer934/control-center/pull/104) (`85cb458`, ADR 0023).
- ✅ **[Codex] (5j.1, revisione)** `gpt-6.2-sol` · high e `gpt-6.2-astra` · high, commenti sulla PR #104 il 2026-12-01.
- ✅ **[Claude] (6.0)** Unita con la [PR #105](https://github.com/boomer934/control-center/pull/105) (`007eec1`, ADR 0024). Client e servizio provati sull'Engine reale (Docker Desktop 29.7.2) il 2026-12-01.
- ✅ **[Codex] (6.0, revisione)** Tre riesami sulla PR #105 (2026-12-01), tutti i rilievi corretti prima del merge.
- ✅ **[Codex] (5j.5, implementazione)** Le otto voci di debito UI e i quattro rilievi 5g.2 sono corretti e coperti da test su `fix/5j5-ui-debt`, riallineato a `main`, nella [PR #108](https://github.com/boomer934/control-center/pull/108). [Mappa dei test](FASE_5j.md#5j5--debito-ui-codex-in-parallelo-alla-5j1).
- ✅ **[Claude] (5j.5, revisione)** Completata su `d9337b4`, inclusa la lettura IPC del blocco Git introdotta dalla 5j.5. Nessun rilievo bloccante. I tre rilievi funzionali hanno copertura E2E nel follow-up Codex.
- ✅ **[Codex] (5j.5, audit)** Risoluzioni di `tar` fuori dall’intervallo affetto nella #108. Resta il merge della #108 dopo la CI Windows.

**G3, adesso:** ✅ **[Claude] (5j.2)** unita con la [PR #107](https://github.com/boomer934/control-center/pull/107) (`8151b83`).

1. **[Codex] (6.1 Docker)** Riesame Claude completato senza rilievi bloccanti. Integrata la correzione dell'audit da `main` ([PR #115](https://github.com/boomer934/control-center/pull/115)). Dopo i check della [PR #112](https://github.com/boomer934/control-center/pull/112), merge a cura dell'utente.
2. **[Codex] (6.2 Porte e 6.3 GPU/Ollama)** `feat/6-2-ports`, poi `feat/6-3-gpu-ollama`, `gpt-6.2-sol` · medium.

**G4–G5, Claude in anticipo:**

- **[Claude] (5i.1, a + b)** ✅ unita con la [PR #109](https://github.com/boomer934/control-center/pull/109) (`9282793`), ADR 0025. Comprende anche la 5i.1b, che Codex non deve più fare.
- **[Codex] (5i.1, revisione)** ✅ fatta sulla [PR #109](https://github.com/boomer934/control-center/pull/109): 9 rilievi, corretti da Claude sullo stesso branch prima del merge.
- **[Claude] (5i.2, a + b)** ✅ unita con la [PR #114](https://github.com/boomer934/control-center/pull/114) (`e798dad`), ADR 0026. Comprende anche la 5i.2b, che Codex non deve più fare.
- **[Codex] (5i.2, revisione)** ✅ prima passata su `33f05b9` e secondo riesame su `d33296a` (`gpt-6.2-sol` · high + Astra · high), rilievi corretti; terzo riesame su `e39de02` (2 P1 e 3 P2, confermati da Astra), corretti. Quarto riesame su `d30bb3e` (1 P1, 4 P2, 2 P3), corretti. Quinto riesame su `8454471`: un P2 (spazi Unicode non ASCII), corretto. Unita.
- **[Claude] (5i.3a)** finita su `feat/5i3a-fork` (Opus 5.5 · high), ADR 0027: [PR #116](https://github.com/boomer934/control-center/pull/116) aperta, merge dell'utente dopo la revisione.
  **Da riprendere (5i.3a, lasciata il 2026-12-03), in ordine:**

  1. **[Claude]** Controllare la CI della [PR #116](https://github.com/boomer934/control-center/pull/116). Alla chiusura della sessione era appena partita, senza esito.
  2. **[Codex] (revisione)** Passata `gpt-6.2-sol` · high sulla PR #116, in sola lettura (`git diff main...origin/feat/5i3a-fork`). Il prompt è pronto in `5i3a-codex-review-prompt.md`, nella cartella di note della sessione 5i.3a. Cosa controllare, in ordine di rischio:
     - `git/service.ts` e `checkpoints.ts`;
     - `fork/service.ts` e `dialogs.ts`;
     - IPC e contratto;
     - `agents/service.ts`;
     - le sessioni;
     - la compatibilità;
     - i test.

     I rilievi li corregge Claude su `feat/5i3a-fork`.

  3. **[Claude]** Correggere i rilievi sullo stesso branch, con `pnpm verify` ed E2E `fork.spec.ts` e `claude.spec.ts` verdi a ogni giro.
  4. **[Claude]** Provare `thread/fork` con il Codex reale (`CC_REAL_CODEX=1`). Finora è verificato solo sullo schema generato: aprire un ramo nativo da una sessione Codex salvata e controllare che il thread nuovo abbia i turni fino a `lastTurnId`.
  5. **[Claude]** Capire se i due test visivi di `ui.spec.ts` (pagina componenti, tema scuro e chiaro) falliscono anche su `main` in locale. Sul branch falliscono, ma il branch non tocca la resa; se falliscono anche su `main`, è lo stesso caso dei test `map` (screenshot fatti in CI, `PROBLEMI_NOTI.md`).
  6. **Utente:** merge della PR #116 con la CI verde, dopo la revisione. Poi registrare il merge in STATO e PROSSIMI_PASSI e cancellare `feat/5i3a-fork`.

- **[Codex] (5i.3a, revisione)** vedi il punto 2 sopra.
- **[Codex] (5i.3b)** UI su contratto pronto, dopo il merge della 5i.3a: pulsante "Branch from here" sui turni con `turn-end` e checkpoint, banner dell'origine sul ramo (`origin` nel riepilogo), revisione e invio del contesto esportato (`fork:context`), passaggio al workspace del ramo (`workspace:select-recent` + `claude:start`/`codex:start` con `historyId`).
- **[Claude] (5j.3, revisione)** quando Codex apre la PR di `feat/5j3-ui-identity`.

**Dopo:** 5j.3 e 5j.4 (Codex); Fase 6 (Codex) e 5i (prima la parte "a" di Claude, poi la "b" di Codex) in parallelo; poi le Fasi 7, 8, 9 e 10, come da onde.

### Storico della priorità Codex (5f–5g)

I filoni avanzano in worktree distinti secondo [CORSIE.md](CORSIE.md#priorità-codex-e-lavoro-simultaneo). Su scelta dell'utente (2026-11-27) la 5h viene prima della 5g.

- ✅ **[Claude] (5f.1)** PR A unita (PR #77, ADR 0017). PR B, sessione Codex nel main: unita (PR #79, ADR 0018).
- ✅ **[Claude] (5h.1)** Unita su `main` (PR #80, `b4ad79f`).
- ✅ **[Claude] (5h.2)** Unita su `main` (PR #81, `59db811`). Esclusi di proposito `plugin/list` e `app/list` (vanno in rete, oltre 20 s nella prova): da riconsiderare solo dietro un'impostazione dell'utente.
- ✅ **[Claude] (5h.6, collaudo)** Workflow ([PR #84](https://github.com/boomer934/control-center/pull/84), correzione #89) collaudato il 2026-11-30: PR automatica #91 limitata a `compat.json` e unita da sola, issue #90 per Codex 0.172.0.
- ✅ **[Claude] (5h.6, issue #90)** Codex 0.172.0 aggiunto a `compat.json` con la nuova base `codex-protocol.json` ([PR #93](https://github.com/boomer934/control-center/pull/93)); issue chiusa.
- ✅ **[Codex] (5h.7)** Unita con la [PR #83](https://github.com/boomer934/control-center/pull/83) (ADR 0020), fatta in subentro per crediti Claude esauriti. Resta la verifica della consegna tramite GitHub con le prime due release dotate di installer.
- ✅ **[Codex] (5h.3)** Fixture e `fake-codex` uniti con la [PR #85](https://github.com/boomer934/control-center/pull/85). Restano come collaudo aggiuntivo fixture per hook e plugin installati e la simulazione di `deprecationNotice` e `skills/changed`.
- ✅ **[Codex] (5h.4)** Sonda di compatibilità e `compat.json` unite in [PR #82](https://github.com/boomer934/control-center/pull/82). Il comando e il report per la 5h.6 sono descritti in [FASE_5h.md](FASE_5h.md#livello-2--dati-di-compatibilità-e-bot).
- ✅ **[Codex] (5h.5)** Vista «Novità e capacità» unita con la [PR #87](https://github.com/boomer934/control-center/pull/87).
- ✅ **[Codex] (5f.2)** Unita con la [PR #78](https://github.com/boomer934/control-center/pull/78) (`43d5e72`): chat Codex, scelta di modello ed effort per entrambi i provider, avviso al cambio modello, eventi in Vista Live e replay.
- ✅ **[Claude] (5g.1)** Unita su `main` con la [PR #96](https://github.com/boomer934/control-center/pull/96) (`a12525f`, ADR 0021) dopo la revisione incrociata di Codex (due rilievi corretti).
- ✅ **[Claude] (F4.1, ADR 0022)** Job Object per le run di `claude` e l'app-server `codex` unito con le PR [#98](https://github.com/boomer934/control-center/pull/98) e [#100](https://github.com/boomer934/control-center/pull/100) (`d415b41`).
- ✅ **[Claude] (5g.2, revisione)** Fatta a posteriori su `main` il 2026-12-01, con la prova reale verde.
- ✅ **[Codex] (5g.2, disegno della timeline — subentro Claude, Opus 5.5 high)** Fatto il 2026-12-01 (`2bf24c8`): benchmark al 28,9%, E2E mirati verdi, Impeccable nei due temi. Scostamenti dal piano: fino a 60 segni la corsia resta com'era (anche oltre 3 righe), altrimenti 2 righe di segni più la riga dei gruppi; il limite di 4 aggiornamenti/s resta solo per i nuovi eventi. Piano originale:
  1. Spostare `packLane` da `SessionTimeline.tsx` a `live/timelineLayout.ts` (puro, testabile). Algoritmo lineare: segni già ordinati per tempo, si tiene solo la fine di ogni riga, massimo 3 righe per corsia.
  2. Raggruppamento: colonne larghe quanto un segno (`MARK_WIDTH`, ~20 colonne). I segni che non trovano posto diventano un gruppo, un solo pulsante con il conteggio («+42»). Al massimo ~60 pulsanti per corsia.
  3. Precedenza nelle righe a checkpoint, errori, approvazioni e segno selezionato: entrano in un gruppo solo se sono più dei posti della colonna.
  4. Gruppo: clic o Invio portano il replay all'inizio del gruppo e selezionano il primo segno; etichetta accessibile con conteggio, tipo prevalente e intervallo («42 events, mostly Read, 0:12–0:14»). Le frecce del cursore restano sugli stop. Solo token esistenti (tono neutro, icona del tipo prevalente).
  5. Ogni corsia diventa un componente memoizzato: le corsie di una sessione invariata non si ridisegnano se la scala non cambia.
  6. Verifica: Vitest su `timelineLayout` (1.500 segni nello stesso istante → al massimo 60 elementi; prioritari visibili; selezionato mai in un gruppo; pochi segni → risultato uguale a oggi). E2E `map.spec.ts` (benchmark sotto il 50%), `live-sessions`, `claude`, `codex`. Impeccable sulla timeline nei due temi a 960×600 e 1440×900.
  7. Tenere `useSessionTimeline` a 4 aggiornamenti/s solo se serve ancora. Commit, push su `feat/5g2-live-sessions` (autorizzato dall'utente), voce in STORIA.
- **[Codex] (5g.2, pronta per revisione)** Chat simultanee, corsie per sessione in Vista Live e replay per worktree completati in `feat/5g2-live-sessions`. E2E con fixture e con le due CLI reali su Windows, benchmark e revisione Impeccable eseguiti. Attendere la revisione Claude e la CI della PR prima del merge.

Prima di chiudere la 5g, eseguire i [criteri di accettazione](PIANO.md#criteri-di-accettazione-per-le-sessioni-simultanee) su Windows. Includere due richieste pendenti, un arresto con l'altra sessione attiva, lo stesso percorso relativo in due worktree e la revisione UI in Electron.

### Altri passi aperti

1. **[Claude 6.0 → Codex 6.1–6.4] (F6, onde G2–G5)** Dettaglio e decisioni in `PIANO.md` (Fase 6): niente dockerode, Engine API sulla named pipe. In origine: pannelli Docker (sola lettura di default), porte locali e GPU/Ollama, con stati vuoti corretti quando Docker, GPU o Ollama mancano; test di integrazione con servizi simulati. Parte dall'inventario in sola lettura della 5d (ADR 0014). Comprende i log dei container Docker nello stesso scanner del terminale (`createTerminalErrorScanner`, origine `docker`) e i dev server rilevati dalle porte oltre che dai banner. Revisione: Claude `/code-review high` su socket Docker e processi. Prima: riallineare il worktree `control-center-codex` a `main`.

2. ✅ **[Claude] (revisione frontend)** Revisione del frontend (ADR 0019) unita con la [PR #86](https://github.com/boomer934/control-center/pull/86).

## Dopo

3. ✅ **[Codex] (F4.1, revisione)** Seconda opinione di Astra sulla pipe fatta; correzioni di Claude su `fix/hooks-bridge-hardening` (vedi `STATO.md`). Resta la revisione incrociata di Codex sulla PR.
   - **[Claude] (F4.1, manuale)** Provare l'accesso alla pipe da un secondo account locale (atteso: solo lettura) e da un AppContainer (atteso: nessun accesso). Serve un account creato dall'utente.
   - ✅ **[Claude] (F4.1, ADR)** Job Object unito (PR #98 e #100, ADR 0022).
4. **[Codex o Claude] (F4.3, test)** E2E `claude.spec.ts` › "streams the chat, answers permissions…" già risultato instabile in locale. Passato nella suite della 5c. Il 2026-11-26 la causa locale era la CLI reale avviata al posto del finto `claude` (`cleanEnv`, ora corretto): 6/6 in locale. Il 2026-11-30 "shows and reloads a checkpoint warning while Claude completes the turn" è fallito una volta in locale (`toContainText`), poi verde in 5 esecuzioni: da osservare.

## Quando capita

- **(F4.2, dalla revisione)** ✅ L'ambiente passato al pty è filtrato (`terminal/env.ts`, PR #88). Restano: i link dei Problems si risolvono rispetto alla cartella dell'app, quindi aprono solo se il workspace è il repo stesso; i link del terminale non coprono `file.ts(12,5):` né `file.ts:12:5:`; `chooseFolder` lancia un errore per una cartella non disponibile e finisce nei Problems (meglio un risultato esplicito); un `id` duplicato è segnalato come `limit` e il tetto di 8 terminali è globale; una voce dei recenti non più risolvibile non si può togliere; Notepad apre il percorso verificato come stringa (finestra TOCTOU, impatto basso); la regex su xterm in `apps/desktop/xterm-csp.ts` e l'ordine dei passi CI (il pacchetto ricompila node-pty prima dell'E2E) sono fragili.
- **(F4.2, test)** `workspace-terminal.spec.ts` › "opens a canonical workspace file…" è instabile nella suite completa in locale (passaggio del mouse sul link di xterm); da solo è verde.
- **(F4+)** A ogni nuova versione di Claude Code: `CC_REAL_CLAUDE=1 npx vitest run apps/desktop/src/main/claude/real-claude.smoke.test.ts`, poi aggiungerla a `TESTED_CLAUDE_VERSIONS`.
- **→ 10.1** **(F10)** Distribuire lo script degli hooks già compilato in un solo file (`resources/hooks-bridge/bin.mjs`, fuori da ASAR): il main lo cerca già lì.
- **(F4.1, minore)** Se `claude` non parte (errore di spawn), la sessione non riceve eventi: c'è solo l'errore in Console e lo stato torna `idle`. Valutare un `session.ended` sintetico.

- **→ 10.1** **(F3, minore)** Includere i font (Instrument Sans, Martian Mono) nel pacchetto: file locali con `@font-face`, CSP `font-src 'self'` già a posto; decidere la licenza/fonte nell'ADR.
- **(F3, minore)** Provare tutte le viste della shell a finestra stretta. Title bar personalizzata solo se serve (richiede lavoro nel main).
- **(F4+)** Prefissi della palette (`/` file, `@` agenti, `#` sessioni, `!` locali) e scorciatoie `Ctrl+O`, `Ctrl+Shift+A`, `Ctrl+L`: arrivano con le funzioni che servono.
- **(F10)** Provare a mano la mappatura degli stack nel pacchetto (`app.asar`); decidere se l'installer include le source map.

- **(F5)** Passare il prototipo 1d a `AgentEvent` e alle fixture ripulite, così i suoi test Playwright girano anche in CI.
- **(F5)** Dalla revisione 1d: regione `aria-live` per `waiting-user` ed `error` nella colonna Agents; zoom massimo più alto a `Fit` per grafi piccoli; `viewAt` indicizzato per 500 nodi.
- **→ 7.1–7.2** **(F7)** Il bridge Ollama vero: `normalizeOllamaChat` oggi è minimo.
- Opzionale in locale: `winget install gitleaks`, `npm i -g pnpm@10`, `npx playwright install chromium` (Chromium 1255 per Playwright 1.65).
- **(F10)** Icona dell'app, installer NSIS, firma e aggiornamenti: oggi `electron-builder.config.ts` serve solo per `--dir` e i test dei Fuses. Togliere `packageExtensions` per `@peculiar/utils` quando dichiarerà `tslib` (vedi `PROBLEMI_NOTI.md`).
- **(F10, prima di rendere pubblica la repo)** Attivare la protezione di `main` e fissare le GitHub Actions a SHA. Riverificare il nome Vernier (marchi `VERNIER…` in classe 9 negli USA, pacchetto npm `vernier` già esistente, domini `vernier.com`/`.dev` in uso); dove crea problemi si resta con Control Center.
- **(F5b+)** Mappa: anteprima dell'ultima modifica dell'agente (oggi è il diff non committato del file: gli eventi portano solo i conteggi); simboli nello zoom semantico (serve il modello); menu `@` della palette per scegliere l'agente da seguire; anteprima diff anche da tastiera.
- **(F5a+)** Modello del progetto: ruoli per FastAPI e altri framework Python; `paths` dei `tsconfig` delle sottocartelle ed `extends`; moduli Python fuori da radice e `src/`; cache su disco del modello; pool di worker se l'indicizzazione di progetti grandi diventa lenta.
