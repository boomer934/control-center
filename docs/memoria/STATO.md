# Stato attuale

_Ultimo aggiornamento 2026-11-30. Su `main`: 5h.1 (PR #80), 5h.2 (PR #81), 5h.4 (PR #82), 5h.7 (PR #83), 5h.6 (PR #84 e #89, collaudata con la PR automatica #91), 5h.3 (PR #85), la revisione frontend (PR #86) e la 5h.5 (PR #87), la 5f.2 (PR #78, `43d5e72`) la 5g.1 (PR #96, `a12525f`) e il Job Object (PR #98, `5dfec3f`, ADR 0022). In corso: 5g.2 (Codex) su `feat/5g2-live-sessions`; poi Fase 6. Fase 5 (5a–5e+) chiusa, sintesi in `STORIA.md`. La repo GitHub è pubblica dal 2026-11-27._

## Fase

**Fase 0 — Fondamenta della repo**: ✅ completata il 2026-11-13.

**Fase 1 — UX e design**: ✅ completata il 2026-11-14 (PR #10, #12, #14, #18). Sintesi in `STORIA.md`, voce "Chiusura Fase 1".

**Fase 2 — Schema eventi**: ✅ completata il 2026-11-14 (PR #16, #20). Sintesi in `STORIA.md`, voce "Chiusura Fase 2".

**Fase 3 — Shell sicura**: ✅ completata il 2026-11-17 (PR #23, #25, #27). Sintesi in `STORIA.md`, voce "Chiusura Fase 3".

**Fase 5 — Vista Live**: ✅ 5a–5e+ completate e unite su `main`. Sintesi in `STORIA.md`, voce "Chiusura Fase 5".

- **5f, specifica modello ed effort:** piano, corsie, prossimi passi e storia aggiornati; unita su `main` con la PR #67 (`c33838b`), CI verde. Prima dell'implementazione: contratto/processo in 5f.1 Claude, UI e replay in 5f.2 Codex.
- **5f.1, PR A (contratto e Claude):** unita su `main` (PR #77, ADR 0017).
- **5f.1, PR B (sessione Codex nel main):** unita su `main` (PR #79, `c9c38b9`, ADR 0018). Il commit del piano 5h (`e32f4e6`) era rimasto fuori dallo squash: riportato su `feat/capabilities-contract`.
- **5f.2 (Codex, chat e Vista Live):** unita su `main` (PR #78, `43d5e72`): chat Codex nel dock Session con approvazioni, Stop e ripresa; modello ed effort per turno per entrambi i provider, avviso al cambio di modello; provider e configurazione in Vista Live, ispettore e replay.
- **5h, capacità e aggiornamento automatico:** ✅ conclusa, piano in `FASE_5h.md`. Unite 5h.1 (PR #80, `b4ad79f`), 5h.2 (PR #81, `59db811`), 5h.4 (PR #82), 5h.7 (PR #83, installer NSIS x64, feed stabile e preferenza in Settings, ADR 0020), 5h.6 (PR #84 e #89, collaudo con #91 e #93), 5h.3 (PR #85), 5h.5 (PR #87).

**Fase 4 — Prima versione usabile**: ✅ completata il 2026-11-18 (PR #35, #40, #42, #44, #47). Sintesi in `STORIA.md`, voce "Chiusura Fase 4"; il brief `FASE_4.md` è archiviato lì. Sotto-fasi: 4.0 (canale push, da `CORSIE.md`), 4.1 (bridge e sessione), 4.2 (workspace e terminale) e 4.3 (chat e permessi).

- **4.0**, canale push nel contratto IPC: ✅ unita su `main` (PR #35, `4c2ef5c`, ADR 0007).
- **4.2**, workspace e terminale: ✅ unita su `main` (PR #40, `4b928ab`, ADR 0008), CI verde dopo la correzione del test dei percorsi. `/code-review high` di Claude: 9 punti minori, in `PROSSIMI_PASSI.md`.
- **4.1**, hooks bridge e sessione Claude: ✅ unita su `main` (PR #42, `ecb78f3`, ADR 0009). La CI è verde: Verify (Windows), gitleaks, Conventional commits, memoria e GitGuardian. Con `/code-review high` sono emersi 7 punti: 6 corretti, 1 risolto dalla prova con la CLI vera. Dopo il merge, un test della sessione è risultato instabile sul runner (EPERM nella pulizia dopo `taskkill /T`) e ha fatto fallire la PR #43, che conteneva solo documentazione. È corretto con la PR #44 (`54bce84`).
- **4.3**, chat, permessi e cronologia: ✅ unita su `main` (PR #47, `fe3cb61`, ADR 0010). `/code-review high` di Claude sul flusso dei permessi: 9 punti, tutti corretti nella PR #49 (unita su `main`, `f06cd09`).
- **4b**, Git e checkpoint: ✅ unita su `main` con la [PR #52](https://github.com/boomer934/control-center/pull/52) (`e59beb7`, ADR 0011), nella versione precedente alla revisione. Le correzioni degli otto rilievi sono unite con la [PR #55](https://github.com/boomer934/control-center/pull/55) (`6a17d71`, CI verde).
- **Release:** 1.1.0 (PR #50, #51), 1.2.0 (PR #54, `06525e4`) e 1.3.0 (PR #57, `3dadb8e`) unite.

- **3a**, shell sicura e IPC: ✅ unita su `main` (PR #23, `985130d`, ADR 0004).
- **3b**, logger e Console Errori: ✅ unita su `main` (PR #25, `2c64bf8`, ADR 0005).
- **3c**, design system in codice: ✅ unita su `main` (PR #27, `1765186`, ADR 0006), 6 check verdi compreso Verify (Windows) con i test visivi.

**Fase 5 — Vista Live**: ✅ completata il 2026-11-27 (PR #56, #58, #59, #62, #63, #64, #68, #70; ADR 0012–0016). Sintesi in `STORIA.md`, voce "Chiusura Fase 5".

**Fase 6 — Infrastruttura**: da iniziare, corsia Codex (`CORSIE.md`).

## Branch

Claude: `docs/job-object-merged` nella cartella principale (memoria dopo il merge della PR #98); `feat/job-object-kill` è unito (PR #98, `5dfec3f`) e cancellato in locale; `feat/5g1-session-isolation` è unito (PR #96) e cancellato. `docs/chiusura-5f2` e `docs/collaudo-5h6` sono uniti. `fix/pty-env-filter` (PR #88, `b64ad39`) e `fix/compat-probe-install` (PR #89, `54d1e3e`) sono uniti; anche `feat/compat-watch`, `feat/revisione-frontend`, `feat/codex-capabilities` e `feat/capabilities-contract` sono uniti e si possono cancellare; resta da rimuovere `fix/hooks-bridge-hardening` (PR #76 unita). La chiusura della Fase 5 è sul branch della sessione cloud `claude/funny-archimedes-8ecsji`.

Codex: `codex/5f2-integration` in `control-center-codex` per la [PR #78](https://github.com/boomer934/control-center/pull/78), riallineata a `main` (`12bcae7`). I worktree 5h.3, 5h.4, 5h.5 e 5h.7 contengono branch già uniti tramite le PR #85, #82, #87 e #83. Anche `feat/compat-watch` e `feat/revisione-frontend` sono su `main` (PR #84 e #86).

## Punto di ripresa

Dal 2026-11-17 il lavoro va su due corsie parallele, Claude e Codex (ripartizione in [`CORSIE.md`](CORSIE.md)). Ogni agente modifica solo la propria sezione.

### Corsia Claude

- **Fatto:** PR #30 (brief della Fase 4), #31 (`sessione-06`) e #32 (plugin di progetto) unite.
- **Fatto (fixture `Notification`, PR #38):** `sessione-07` registrata di nuovo il 2026-11-17 e ripulita (12 righe di hooks, nessuno stream): un `Read`, un permesso approvato dopo l'attesa (`Notification` con `notification_type: permission_prompt`) e un rifiuto fatto da una persona. Il blocco della 4.1 è tolto. Due lezioni: `npx --version` e `git log -1` sono di sola lettura e Claude Code non chiede il permesso, quindi non nasce `Notification` (serve un comando che scrive, per esempio `Set-Content`); e `VERNIER_HOOKS_SESSION` va impostata nella stessa finestra PowerShell che lancia `claude`, altrimenti gli hooks finiscono in `unnamed.hooks.jsonl`. Un permesso rifiutato a mano lascia solo `PreToolUse`: `mergeClaudeSession` chiude le chiamate rimaste aperte a fine sessione come `tool.failed` con motivo `interrupted` (è un'inferenza: nel live della 4.1 il rifiuto va letto da un altro segnale). Unita su `main` con la PR #38 (`d6d08da`).
- **Fatto (4.0):** canale push main → renderer nel contratto (ADR 0007), unito su `main` con la PR #35 (`4c2ef5c`). Eventi `event('ns:nome', schema)` accanto ai metodi; `createEventEmitter` nel main (solo eventi del contratto, payload validato, solo finestre fidate); `window.api.<ns>.onX(listener)` nel preload (un listener `ipcRenderer` per canale, payload rivalidato, mai l'`IpcRendererEvent`). Primo evento `errors:changed`: la Console Errori non interroga più ogni secondo. `/code-review high`: 5 punti trovati e corretti (ciclo di segnalazione da un iscritto che lancia, `targets()` fuori dal `try`, iscritto orfano, test del raggruppamento, E2E con attesa fissa).
- **Fatto (4.2, revisione e CI):** il test dei percorsi su Windows cadeva nel runner perché `tmpdir()` è un percorso corto 8.3 (`RUNNER~1`): corretto nel test con `realpath` (commit `7264c75`, modulo invariato). `/code-review high` sulla PR #40: 9 punti minori, nessuno bloccante.
- **Fatto (4.1, PR #42, `ecb78f3`, ADR 0009):**
  - normalizzatori incrementali (`ClaudeStreamNormalizer`, `ClaudeHooksNormalizer`) e merge dal vivo `LiveClaudeSession`, che sulle 7 fixture dà gli stessi fatti del batch;
  - `packages/hooks-bridge`: named pipe e token casuali per sessione. I rifiuti vanno in Console con il solo codice. Lo script degli hooks lo esegue Node dal sorgente TS;
  - sessione nel main:
    - una run `claude -p` stream-json per messaggio, con `--resume`;
    - file temporanei in `<userData>/claude-sessions/`;
    - interruzione e chiusura terminano l'intero albero dei processi;
    - avviso se la versione della CLI non è tra quelle testate;
  - namespace IPC `claude` (`start`, `send`, `interrupt`, `close`, evento `claude:updated`);
  - finto `claude` (`packages/fixtures/bin/fake-claude.mjs`).
- **Verificato in locale:**
  - `pnpm verify` verde: 323 test (più la prova reale, saltata senza `CC_REAL_CLAUDE=1`), 0 errori di lint;
  - E2E `claude.spec.ts` verde (IPC → main → finto claude → hooks → pipe);
  - suite `app`: 51 verdi e 3 rossi:
    - i 2 test visivi, che in locale falliscono sempre;
    - il test dell'editor di `workspace-terminal.spec.ts`, instabile nella suite completa ma verde da solo e insieme a `claude.spec.ts`;
  - `pnpm e2e:packaged` non rieseguito.
- **Prova con la CLI vera (Claude Code 2.1.326):** una run breve che legge un file. Claude Code ha eseguito il comando degli hooks tra virgolette e la pipe ha accettato tutti i messaggi (zero rifiuti), con `file.read` arrivato dagli hooks. La prova ha mostrato che `SessionStart` e `UserPromptSubmit` arrivano prima della riga `init`: ora il merge dal vivo li trattiene finché arriva `init`, così `session.started` conserva modello e versione. Il test resta nella repo, saltato salvo `CC_REAL_CLAUDE=1` (`real-claude.smoke.test.ts`). La 2.1.326 è stata aggiunta alle versioni testate.
- **Fatto (F4.1, correzioni Astra, `fix/hooks-bridge-hardening`):** hooks a `claude --settings` come JSON inline (niente `settings.json`); `bridge.json` scritto dopo `listen()`; scadenza assoluta per connessione, limite di 1024 frammenti (`fragmented`), rifiuti raggruppati in Console (un riepilogo ogni 2 s, 20 per sessione, conteggio finale alla chiusura); `bin.ts` con un solo `open`, `fstat` sull'handle e lettura di al massimo 4 KiB + 1; `killTree` ritenta `taskkill` e segnala `ProcessTreeNotEnded`; `removeStaleSessions` con `maxRetries` e `StaleSessionCleanupFailed` in Console. `SICUREZZA.md` e ADR 0009 aggiornati.
- **Verificato (correzioni Astra):** `pnpm verify` verde (455 test, 1 saltato, 0 errori di lint). `pnpm e2e`: 79 verdi, 5 rossi non legati al branch (4 test visivi, sempre rossi in locale; `dev.spec.ts` si aspetta l'URL senza `#/live`). DACL letta con `GetSecurityInfo` su Electron 45.4.1: Everyone e Anonymous in lettura. Processo a bassa integrità: lettura sì, scrittura negata. **Non provati:** secondo account locale e AppContainer.
- **Fatto (4.3, revisione):** `/code-review high` sulla PR #47 (flusso dei permessi): 9 punti, tutti corretti da Codex nella PR #49 (`f06cd09`) dopo una passata `/code-review medium` di Claude.
- **Fatto (chiusura Fase 4):** memoria chiusa con la PR `docs/chiusura-fase-4`; `FASE_4.md` archiviato in `STORIA.md`.
- **Fatto (4b, correzioni):** su richiesta dell'utente, cherry-pick delle correzioni di Codex (`5bc30ae`) su `origin/main` nella [PR #55](https://github.com/boomer934/control-center/pull/55), con il test del terminale di `main` e una correzione in più (commit con hook: timeout di 5 minuti, niente `GIT_LITERAL_PATHSPECS` agli hook).
- **Fase 5 chiusa (2026-11-27):** sintesi in `STORIA.md`, voce "Chiusura Fase 5".
- **Repo pubblica (2026-11-27):** GitHub Actions non partiva più per il limite di spesa dell'account; dopo un controllo di segreti e dati personali su tutta la storia la repo è stata resa pubblica e la PR #67 è stata unita a CI verde.
- **Fatto (5f.1, PR A, 2026-11-27):** schema eventi v3 (`codex`, `session.configChanged`, effort su `session.started`, migrazione 2 → 3); `packages/ipc-contract/src/agent-config.ts` con catalogo e validazione; `claude:configure` e aggiornamento `config`; `apps/desktop/src/main/claude/models.ts` (alias, lettura di `model`/`effortLevel` da `~/.claude/settings.json`, argomenti `--model`/`--effort`); `LiveClaudeSession.startRun(at, config)` e `restoreConfig`; ripresa dell'ultima scelta dalla cronologia. Nel renderer solo un `case 'config'` vuoto: il selettore è della 5f.2.
- **Verificato (PR A):** `pnpm verify` verde (464 test, 0 errori di lint); E2E `claude.spec.ts` e `security.spec.ts` verdi (24). Prova reale con Claude Code 2.1.326: `--effort` accettato, `init` non riporta l'effort, il cambio del solo effort su `--resume` non invalida la cache (63 117 token letti contro 45 105).
- **Fatto (revisione incrociata della PR A):** Codex ha dato "unire con correzioni" con cinque rilievi medi, tutti corretti con test (ADR 0017, "Conseguenze"). Il lavoro è nel worktree `..\control-center-5f1`: la cartella principale è su `fix/hooks-bridge-hardening`.
- **Fatto (PR A unita):** [PR #77](https://github.com/boomer934/control-center/pull/77) su `main` (`4802a76`).
- **Fatto (5f.1, PR B, 2026-11-27, ADR 0018):**
  - namespace IPC `codex` con le stesse forme di `claude` (`packages/ipc-contract/src/codex.ts`) e tipo di errore `codex-setup`;
  - servizio comune `apps/desktop/src/main/agents/service.ts` (proprietà della finestra, cronologia, checkpoint, catalogo, `configure`); `claude/service.ts` ora lo configura, con la stessa interfaccia;
  - `apps/desktop/src/main/codex/`: ricerca della CLI (PATH, poi pacchetto Store letto dal registro con editore fissato), client JSON-RPC, sessione su `codex app-server` (`untrusted` + `workspace-write`, approvazioni, `turn/interrupt`, `thread/resume`), catalogo da `model/list` e default da `config/read`, modello ed effort sempre espliciti in `turn/start`;
  - normalizzatore minimo `LiveCodexSession` in `@control-center/event-schema`;
  - finto `codex app-server` (`packages/fixtures/bin/fake-codex.mjs`) e prova reale `real-codex.smoke.test.ts` (`CC_REAL_CODEX=1`).
- **Verificato (PR B):** `pnpm verify` verde (535 test, 2 saltati, 0 errori di lint). E2E `codex.spec.ts` (2), `claude.spec.ts`, `security.spec.ts` e `project-errors.spec.ts` verdi. Prova con la CLI vera 0.171.0-alpha.13.2: approvazione accettata e file scritto, interruzione durante lo streaming, ripresa del thread con memoria del turno prima.
- **PR B aperta:** [PR #79](https://github.com/boomer934/control-center/pull/79). Revisione incrociata di Codex: "unire con correzioni", 6 rilievi. Corretti i tre visibili: P1 `approvalsReviewer: user` esplicito (la CLI reale riportava `auto_review`) con verifica della politica restituita (`CodexPolicyRejected`) e ripetizione in ogni `turn/start`; P2 interruzione non confermata → chiusura dell'albero dei processi invece di liberare il workspace; P2 approvazioni accettate solo con l'id del turno confermato. `pnpm verify` 538 test, E2E `codex.spec.ts` + `security.spec.ts` verdi (20), prova reale `CC_REAL_CODEX=1` verde.
- **Revisione PR #79 chiusa:** corretti anche gli altri tre rilievi: P2 ambito effettivo nel testo dell'approvazione (tipo, cartella, host di rete, copertura di «Sempre»; tipi sconosciuti rifiutati); P2 `initialize`/`account/read` fuori schema → `CodexUnexpectedResponse`; P3 ricerca della CLI che prosegue dopo uno shim o un pacchetto inutilizzabile. `pnpm verify` 542 test, E2E 20 verdi, prova reale verde.
- **Piano 5h approvato (2026-11-27):** capacità, sezione "Novità e capacità", controllo giornaliero delle CLI e aggiornamento con electron-updater. Piano in [`FASE_5h.md`](FASE_5h.md), sotto-fasi in `CORSIE.md`, goal in `PIANO.md`. Il passo 0 (prove di `initialize` di Claude 2.1.326 e dell'app-server Codex 0.171.0-alpha.13.2) è fatto; codice dell'app non ancora toccato.
- **PR #79 unita (2026-11-27).** Branch `feat/capabilities-contract` creato da `main`, worktree `control-center-5f1` rimosso.
- **5h.1 fatta (2026-11-27):** sonda `initialize` di Claude (`claude/catalog.ts`, `claude/discovery.ts`), catalogo dai modelli della CLI con cache `agent-catalog.json`, inventario `capabilities/` con istantanea `capabilities.json`, namespace IPC `capabilities` (`list`, `mark-seen`, `changed`), fixture `claude-initialize.control.jsonl`, finto `claude` che risponde a `initialize`. Verificato: `pnpm verify` verde (568 test, 0 errori di lint); E2E `claude.spec.ts` (nuovo test del catalogo), `codex.spec.ts`, `security.spec.ts` verdi (44); prova reale `CC_REAL_CLAUDE=1` con Claude Code 2.1.326 verde, nessuna email nel risultato. E2E completo non eseguito.
- **Revisione Astra della PR #80 (2026-11-27):** 5 rilievi P2 e 2 P3 sul commit `c8741a1` (dettaglio nel branch locale di Codex `codex/review-pr80`, commit `f18c16d`), tutti corretti in `d054075` con test di regressione: tetto alle voci rimosse, rimozioni solo per i tipi presenti nella risposta, stato per revisioni invece che per orari (istantanea `v: 2`, la `v: 1` si rilegge vuota), nuova sonda se la CLI era indisponibile, limite d'output su tutte le righe, sonda interrotta e attesa all'uscita, 64º modello conservato. Verificato: `pnpm verify` verde (577 test), E2E Claude, Codex e sicurezza verdi (27), prova reale `CC_REAL_CLAUDE=1` verde.
- **PR #80 unita (2026-11-27, `b4ad79f`).** Il branch `codex/review-pr80` porta solo la nota di revisione di Codex: non va unito.
- **5h.2 fatta (2026-11-27, `feat/codex-capabilities`):** `codex/methods.ts` con gli elenchi chiusi della sessione e della sonda; `codex/rpc.ts` rifiuta ogni altro metodo prima di scriverlo (`CodexMethodRefused`); `codex/inventory.ts` (feature, skill non di repo, hook dell'utente, plugin installati, server MCP e tool, capacità del provider, profili, modelli); `codex/discovery.ts` (sonda `codex app-server` in `userData`, al più una per avvio, versione cambiata, lettura di oltre 24 h o `skills/changed`); `deprecationNotice` in Console; riga `init` di Claude nell'inventario come lettura additiva. `SICUREZZA.md` aggiornato. Verificato: `pnpm verify` verde (596 test, 0 errori di lint); prova reale `CC_REAL_CODEX=1 … -t probe` con 0.171.0-alpha.13.2: 10 modelli, 224 feature, 49 skill, 1 hook, 22 plugin, 4 MCP, 292 tool, 2 capacità, 3 profili. E2E non rieseguiti (nessun canale IPC nuovo).
- **PR #81 unita (5h.2, `59db811`).**
- **Revisione Claude della PR #82 (5h.4, 2026-11-30):** codice da unire senza correzioni. `compat.json` validato con zod, sonda con ambiente isolato, `--ignore-scripts` e report senza l'output delle CLI. Due note: la PR è in conflitto con `main` in `PROSSIMI_PASSI.md` e `STORIA.md` (ribase della corsia Codex); `compat.json` entra nel bundle del main, quindi una versione aggiunta dal bot arriva agli utenti con la release successiva.
- **5h.6 fatta (2026-11-30, `feat/compat-watch`):** `.github/workflows/compat-watch.yml` (cron giornaliero e `workflow_dispatch`, job `plan`/`probe`/`publish`, azioni fissate a SHA); `scripts/compat/watch.mjs` con test; guardia dei branch `compat/` nel job obbligatorio "Project memory updated"; scope `compat` in commitlint; `SICUREZZA.md` e `FASE_5h.md` aggiornati. Verificato: `pnpm verify` verde (604 test, 0 errori di lint); prova completa sui dati veri con il `probe.mjs` della #82: Claude Code 2.1.332 compatibile → PR di una riga su `compat.json` (formato identico a prettier); Codex 0.172.0 `changed` → issue. Il workflow non è ancora girato su GitHub.
- **5h.6 unita (PR #84, `45d0da2`)** e revisione frontend unita (PR #86, `689b21d`, CI verde con test visivi e budget dei 60 fps sul runner).
- **Fatto (F4.2, ambiente del pty, `fix/pty-env-filter`, 2026-11-30):** `terminal/env.ts` toglie dall'ambiente del terminale le variabili dell'app e del runtime (`ELECTRON_*`, `CHROME_CRASHPAD_PIPE_NAME`, `npm_*`, `CC_E2E_*`/`CC_REAL_*`, `VERNIER_*`); restano quelle dell'utente, token compresi, perché il terminale è la sua shell. Il main non scrive segreti in `process.env`. Verificato: `pnpm verify` verde (640 test, 0 errori di lint), E2E `workspace-terminal.spec` e `security.spec` verdi (23).
- **PR #88 (filtro dell'ambiente del pty) e #89 (job `probe` di Compat watch) unite.**
- **5h.6 collaudata (2026-11-30):** con il secret `COMPAT_BOT_TOKEN` creato dall'utente, il `workflow_dispatch` 46455803688 su `main` è verde nei tre job. La [PR #91](https://github.com/boomer934/control-center/pull/91) aggiunge solo Claude Code 2.1.332 a `compat.json` e si è unita da sola a CI verde (`4ad0a70`). La [issue #90](https://github.com/boomer934/control-center/issues/90) riporta Codex 0.172.0 `changed`: protocollo invariato, due feature nuove e due cambi di stadio. PR e auto-merge risultano dell'utente `boomer934`, perché il token fine-grained agisce a suo nome.
- **Issue #90 valutata:** l'app non usa le feature cambiate in Codex 0.172.0. La [PR #93](https://github.com/boomer934/control-center/pull/93) (`fix/compat-codex-0172`) aggiunge 0.172.0 a `compat.json` e rigenera `codex-protocol.json` da una sonda locale di 0.172.0. Metodi e campi sono identici; cambiano solo `version` e `features`. Senza la nuova base, ogni versione successiva ripeterebbe lo stesso `changed`. `pnpm verify` verde; una prima esecuzione ha dato un errore non gestito che non si è ripetuto.
- **PR #92 e #93 unite (2026-11-30, `12bcae7`), issue #90 chiusa:** la 5h.6 è conclusa.
- **Ora (punto di ripresa, 2026-11-30):** 5g.1 unita su `main` con la [PR #96](https://github.com/boomer934/control-center/pull/96) (`a12525f`, ADR 0021), dopo i due rilievi della revisione Codex corretti (lock unico per worktree con il pannello Git, worktree riletto prima di ogni turno). Poi revisione della PR della 5g.2 e prova dei criteri della 5g con le due CLI reali.
- **Fatto (Job Object, ADR 0022, `feat/job-object-kill`, 2026-11-30):** addon N-API `packages/job-object` (C, cinque funzioni, type tag, `/W4 /WX /sdl /guard:cf`); `agents/process-group.ts` mette ogni run Claude e l'app-server Codex in un job con `KILL_ON_JOB_CLOSE`; `killTree` termina il job (`endJob`) e torna a `taskkill` solo se manca; alla chiusura della sessione terminano anche i processi lasciati dalle run. Pacchetto: dipendenza di runtime di `apps/desktop`, esterna per Vite, fuori da ASAR. Verificato: `pnpm verify` verde (672 test); E2E `claude`, `codex`, `security` verdi (30, con il nuovo controllo `ProcessJobUnavailable` in Electron); `e2e:packaged` 10 verdi con `CC_USE_PREBUILT_PTY=1` (la ricompilazione locale di `node-pty` con Node 26 fallisce, il nostro addon si ricompila); prove reali `CC_REAL_CLAUDE=1` e `CC_REAL_CODEX=1` verdi. Revisione Codex della PR #98: "non unire", 2 P2 e 2 P3, tutti corretti (adozione dei discendenti nati prima dell'assegnazione, pulizia all'uscita dell'app-server, rilascio ripetuto e `drain` alla chiusura, interi validati nel C). Trovato anche che `taskkill /T` uccide processi estranei per PID del genitore riciclato: niente `taskkill` insieme al job. CI: `node-gyp` 12.4.0 e `scripts/ci/vs-env.ps1` per VS 2026 sul runner. Seconda revisione (2026-11-30) fatta da Claude al posto di Codex, che aveva esaurito i crediti (subentro, regola 7): i quattro rilievi risultano risolti; due nuovi P3 corretti (`close()` di Claude non avvia run durante il `drain` e una seconda chiamata aspetta la prima; guardia su `splice` nel test degli orfani Codex). `pnpm verify` 681 test, stabile su 3 esecuzioni; E2E dell'app verdi tranne i due di `dev.spec.ts` per `#/live` (problema noto). Unita su `main` (PR #98, `5dfec3f`, 2026-11-30) con la CI verde. Da qui `pnpm install` compila l'addon: serve MSVC (Visual Studio Build Tools) anche nei worktree. Revisione di Codex a posteriori su `5dfec3f` ("serve una correzione"): 1 P2 e 2 P3 corretti su `fix/job-object-review` (job terminato su `exit` del server Codex e pipe chiuse se un discendente le tiene; limite superiore dell'ora di creazione nell'adozione; seconda `close()` di Claude dopo `closed`). Verificato: `pnpm verify` 683 test su 3 esecuzioni, E2E Claude, Codex e sicurezza 29 verdi, `CC_REAL_CODEX=1` verde.
  - I turni si escludono per worktree Git (`agents/worktree.ts`, chiave = radice canonica del worktree in minuscolo), tra provider, finestre e pannello Git.
  - `send`, `respond` e il checkpoint controllano la radice della sessione (`resolveWorkspaceRoot`) invece del workspace attivo; l'avvio richiede ancora il workspace attivo.
  - Contratto: aggiornamento e record di cronologia `worktree` (nome cartella, branch). Scelte dell'utente: niente riserva esclusiva del worktree; controlli allentati alla radice della sessione.
  - Verificato: `pnpm verify` verde (659 test dopo la revisione), E2E `claude`, `codex` e `security` verdi (29). **Non fatti:** suite E2E completa, prova con le due CLI reali in parallelo (criteri della 5g, da fare con la 5g.2).
- **Fatto (revisione del frontend, ADR 0019, branch `feat/revisione-frontend`, rebase su `main` del 2026-11-30):**
  - orchestratore sopra la mappa con i rami verso i file toccati, nel colore scelto (token `--orch-*`, pulsante "Branches"), e satelliti per i subagenti;
  - icone per tipo di file (`--ft-*`), stati con fondo tinto, cartelle richiudibili una alla volta (intestazioni e nodi `dir`, opzione `collapsed`), "Fold all";
  - dock Session rifatto: bolle, righe degli strumenti apribili, suggerimenti, composer che cresce con Invio per inviare, anello di focus morbido;
  - stato vuoto della Live con "Open workspace", selezione e barre di scorrimento nella palette; dipendenza `motion`.
- **Verificato in locale (revisione del frontend):**
  - `pnpm verify` verde (444 test, 1 saltato), rilevatore impeccable senza rilievi;
  - E2E `map.spec`, `claude.spec`, `project-errors.spec` e `ui.spec` verdi tranne i 4 test visivi (in locale sempre rossi, baseline da rigenerare dalla CI perché l'aspetto cambia di proposito). Il test Docker/Vite di `project-errors` è caduto una volta e passato alla ripetizione;
  - budget prestazioni: 21% di main thread con 500 nodi e 20 eventi/s (`main`: 8,8%, limite 50%), 2,4% a riposo. Le due cause trovate sono in `PROBLEMI_NOTI.md`;
  - controllo visivo con screenshot nei due temi: scene del map lab e una sessione con il finto `claude`.
- **Baseline (2026-11-30):** le 14 baseline della mappa sono state sostituite con le immagini del runner (run 46390179640). Non verificato: l'app impacchettata.
- **Rebase (2026-11-30):** conflitti risolti con le azioni rapide (PR #68) e il Markdown condiviso: `SessionDock` usa `MessageMarkdown` e il `composer` con `draftFocus`; `LiveMap` tiene il Fit con `inspectionLayout` e `showEmpty`, più i satelliti dell'orchestratore. L'ADR passa da 0017 a 0019 (0017 e 0018 sono già su `main`).
- **Punto di ripresa (2026-11-27):** 5h.2 unita in [PR #81](https://github.com/boomer934/control-center/pull/81). Subentro per crediti esauriti: Codex ha implementato la 5h.7 su `codex/5h7-auto-update`, inclusi workflow di release, IPC e installer NSIS x64. Al rientro, rivedere la 5h.7 e riprendere la 5h.6 (`compat-watch`) dopo l'integrazione della sonda 5h.4 (PR #82). Restano aperti `feat/revisione-frontend` e le voci «Quando capita».

### Corsia Codex

- **Punto di ripresa (2026-11-30, 5f.2):** [PR #78](https://github.com/boomer934/control-center/pull/78), branch remoto `feat/5f2-model-effort-ui`, integrato nel worktree `control-center-codex` su `codex/5f2-integration`. Il dock Session della PR #86 gestisce chat, Stop, approvazioni e ripresa di Codex. Modello ed effort per turno sono disponibili per entrambi i provider e compaiono nella Vista Live e nel replay. Il cambio di modello avvisa della rilettura del contesto. Piani, riepiloghi del ragionamento, subagenti e ricerche usano gli eventi esistenti.
- **Verifica locale 5f.2 dopo il riallineamento:** `pnpm verify` (646 test passati, 5 saltati) e 43 E2E Electron su Windows, incluse le fixture Claude e Codex e la prova di avvio, Stop e ripresa dalla chat con Codex CLI 0.171.0-alpha.13.2. La verifica Impeccable precedente copre 960×600 e 1440×900 nei due temi. Restano i check GitHub sul branch riallineato e il merge a cura dell'utente.
- **5h.3 (2026-11-30):** fixture ripulite di `experimentalFeature/list`, `skills/list` e `mcpServerStatus/list` servite da `fake-codex`, unite nella PR #85. La fixture MCP usa una home isolata senza server configurati.
- **5h.5 (2026-11-30):** vista «Novità e capacità» unita su `main` con la [PR #87](https://github.com/boomer934/control-center/pull/87) dopo revisione Claude e CI Windows.
- **5h.7 (2026-11-30):** corretti i rilievi Claude sulla PR #83. L’installer NSIS attende la chiusura delle sessioni e il salvataggio della cronologia prima del riavvio esplicito. Il workflow verifica tag e commit, e riprende una bozza con l’input `tag`. ADR 0020. Restano la CI sull’ultimo commit, il merge e il primo aggiornamento da GitHub Releases.

- **Fatto (2026-11-27, 5h.4):** `feat/5h4-compat-probe` parte da `main` con la 5h.1 unita. `compat.json` è la fonte delle versioni verificate e dei fallback Claude nell'app. `scripts/compat/probe.mjs` verifica le CLI npm senza login e produce un report JSON per il bot.
- **Verifica 5h.4:** sonde reali compatibili su Windows (Claude Code 2.1.322 e 2.1.326, Codex 0.171.0-alpha.13.2). `pnpm verify` con 585 test passati e 4 saltati. Build Electron e 27 test E2E mirati su Claude, Codex e sicurezza passati.
- **Punto di ripresa 5h.4 (2026-11-30):** PR #82 ribasata dopo la #81 e rilievi Claude corretti. Verificate le CLI npm senza login e la terminazione dell’albero di processi su Windows. Unita su `main` con la PR #82 (2026-11-30). Il workflow resta nella 5h.6.
- **Dopo la 5g (Fase 6):** pannelli Docker (sola lettura di default), porte locali e GPU/Ollama con stati vuoti corretti, a partire dall'inventario della 5d (ADR 0014). Goal in `PIANO.md`, modello ed effort in `CORSIE.md`. Prima riallineare il worktree a `main`.
- **Fatto (2026-11-17):** la 4.3 aggiunge chat in streaming nel dock Session, Markdown e codice, strumenti richiudibili, permessi via stdin, Stop, riapertura e ripresa dalla cronologia JSONL per workspace. La Vista Live mostra la timeline essenziale.
- **Verificato in locale:** `pnpm verify` verde (326 test passati, smoke test con CLI reale saltato) e 53 E2E Electron funzionali verdi, inclusi i due casi con il finto `claude`. Gli snapshot preesistenti dei componenti sono esclusi da questa esecuzione locale.
- **Verifica visiva:** Electron a 960×600 nei due temi. Le azioni dei permessi e il focus sugli argomenti sono verificati dall'E2E. Rilevatore Impeccable senza rilievi.
- **Fatto (2026-11-18):** i nove rilievi della revisione 4.3 sono corretti e uniti con la PR #49 (`f06cd09`). `pnpm verify` verde con 332 test passati.
- **Fatto (4b):** il pannello Git mostra branch, modifiche in staging e su disco, diff e commit recenti. Consente stage, unstage e commit. Il main salva il checkpoint prima del primo turno Claude in un workspace Git e la timeline apre il confronto e il ripristino di un file o di tutti i file. Branch, HEAD e stash restano invariati durante cattura e ripristino.
- **Verificato (4b):** `pnpm verify` verde con 340 test passati e smoke test Claude reale saltato. Sette test di integrazione su repository Git temporanei e 54 E2E Electron funzionali, incluso il ripristino dalla timeline. Controllo del pannello e del dialogo in entrambi i temi a 960×600 e rilevatore Impeccable senza rilievi. I due test degli snapshot dei componenti restano alla CI Windows.
- **Verificato (2026-11-19):** `pnpm verify` passato con 340 test e 8 E2E locali passati nelle suite Claude e terminale dopo le correzioni ai test Windows.

- **5h.5 (2026-11-30):** «News & capabilities» mostra le voci aggiunte, modificate e rimosse senza una chat aperta. Badge, filtri, marcatura per revisione e avviso di cambio versione. La vista usa i testi disponibili nella CLI.

## Cosa funziona

- ✅ `apps/desktop` (electron-vite, Electron 45.3.3, React 19): `pnpm dev`, `pnpm build`, `pnpm e2e`, `pnpm e2e:packaged`.
- ✅ Renderer da `app://control-center/`, CSP in header e `<meta>`. `packages/ipc-contract` ha i namespace `app`, `errors`, `shell`, `workspace`, `terminal` e `claude` (4.1) e gli eventi push `errors:changed`, `terminal:updated` e `claude:updated`.
- ✅ Sessione Claude dal main con hooks via named pipe (4.1, su `main`). È provata con il finto `claude` e con una run reale di Claude Code 2.1.326.
- ✅ Chat, permessi e cronologia (4.3, su `main`): dock Session con streaming, Markdown, strumenti richiudibili, Approva/Rifiuta/Sempre, Stop, cronologia JSONL per workspace con ripresa, timeline semplice nella Vista Live. Sulla PR #47: `pnpm verify` 326 test, 53 E2E funzionali verdi (snapshot visivi esclusi in locale), impeccable senza rilievi.
- ✅ Sulla 4.0, il 2026-11-17 (prima del merge): `pnpm verify` verde (237 test, 0 errori di lint); `pnpm e2e` 46 verdi su 48, i 2 rossi sono i test visivi che in locale falliscono sempre per i font (vedi sotto). `pnpm e2e:packaged` non rieseguito.
- ✅ `packages/app-log` e Console Errori (3b), ora nel dock inferiore "Problems".
- ✅ Design system in codice (3c): token → Tailwind v4, `componenti.css` importato, componenti base, temi `system|dark|light` (preferenza in `localStorage`, `system` segue l'OS) e densità, shell a pannelli ridimensionabili con layout ricordato, barra attività, barra di stato, command palette (`Ctrl+K`, `Ctrl+Shift+P`), dialog `?`, scorciatoie con ambiti di focus (terminale, campi di testo, Live, dialog), `Ctrl+1…7`, pagina `#/components` con test visivi.
- ✅ In locale, il 2026-11-17, sulla 3c:
  - `pnpm verify` verde: 203 test (19 nuovi), 0 errori di lint;
  - `pnpm e2e`: 46 test verdi (17 nuovi in `ui.spec.ts`, di cui 12 screenshot di 6 sezioni in 2 temi);
  - `pnpm e2e:packaged`: 8 test verdi.
- ✅ Revisione impeccable della 3c (un solo contesto, con detector: sorgente pulito): 2 problemi gravi trovati e corretti (trappola del focus nei dialog, anello di focus dell'input). Minori aperti: `aria-live` per il contatore errori, prova a finestra stretta.
- ✅ Già da prima: `@control-center/event-schema` e `@control-center/fixtures`, hook git, gitleaks in CI, design della Fase 1.

## Blocchi e avvertenze

- **Protezione di `main` attiva (2026-11-27):** PR obbligatoria (0 approvazioni, si lavora da soli), check obbligatori Verify (Windows), gitleaks, Conventional commits e Project memory updated; vale anche per gli admin, niente force-push né cancellazione. Se un job cambia nome in `ci.yml`, va aggiornato anche nella protezione.
- **Repo pubblica:** tutto ciò che si committa (memoria compresa) è visibile. I percorsi locali nei documenti contengono il nome utente Windows: accettato, ma non aggiungere altri dati personali.
- **Screenshot di riferimento** (`apps/desktop/e2e/app/ui.spec.ts-snapshots/`): sono quelli del runner `windows-latest` (artifact `playwright-results` del run 44100672540), perché i caratteri locali differivano di circa il 4% dei pixel. **In locale i 12 test visivi falliscono**: per rigenerarli o confrontarli si usa l'artifact della CI, non `--update-snapshots` locale. Le asserzioni sono `expect.soft`, così un run fallito salva tutti i candidati.
- **Font non inclusi:** Instrument Sans e Martian Mono non sono nel pacchetto (la CSP vieta Google Fonts); l'app usa i font di ripiego dei token. Vedi `PROSSIMI_PASSI.md`.
- Nessuna title bar personalizzata: cornice nativa di Windows.
- Mappatura degli stack nel pacchetto (`app.asar`) provata solo in `out/` e con test unitari, non end to end: vedi `PROBLEMI_NOTI.md`.
- "Clic su un frame → apri l'editor" della Console non c'è: serve un metodo IPC che apra file, da progettare con i controlli di percorso della Fase 4.
- gitleaks non è installato in locale: lo controlla il job CI.
- Il pacchetto installabile non contiene lo script degli hooks: lì le sessioni Claude girano sul solo stream (Fase 10, `PROBLEMI_NOTI.md`).
- Gli hooks dal vivo richiedono Node ≥ 22.18 sul PATH. Senza, la Console mostra un avviso `claude-setup` e la sessione usa solo lo stream.
- Il prototipo 1d legge ancora le fixture grezze: in CI i suoi test Playwright si saltano.
- pnpm non è installato globalmente (Node 26 non ha corepack): si usa `npx pnpm@10.34.9`.
- Le cartelle `node_modules`, `out/`, `release/` e `test-results/` sono escluse dalla lettura nei permessi di Claude: le build si verificano con i test.
