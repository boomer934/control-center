# 0022 — Job Object per le CLI degli agenti

- **Stato:** accettata
- **Data:** 2026-11-30

## Contesto

Interruzione e chiusura di una run Claude o di una sessione Codex usano `taskkill /PID … /T /F` (ADR 0009). `taskkill /T` segue i legami tra genitore e figlio ancora esistenti. Se un processo ha già perso il genitore (un comando avviato in background, un server lanciato staccato, un `start` di `cmd`), `taskkill` non lo trova più e quel processo resta vivo con la cartella del workspace aperta. Lo stesso succede a tutti i discendenti se l'app va in crash, perché nessuna terminazione parte. Con la 5g due sessioni lavorano in parallelo su due worktree: un processo rimasto da una sessione tiene file e worktree occupati mentre l'altra continua. ADR 0009 e `SICUREZZA.md` indicavano il Job Object come soluzione, da valutare con un'ADR perché richiede codice nativo.

## Decisione

- **Addon N-API nostro, senza FFI.** `packages/job-object` contiene circa 200 righe di C (`native/job_object.c`) con cinque funzioni: `create`, `assign(job, pid)`, `activeProcesses`, `terminate(job, exitCode)` e `close`. Nessuna funzione riceve percorsi, righe di comando o stringhe. I valori restituiti da `create` portano un type tag N-API e un valore esterno qualsiasi viene rifiutato. Si compila con `node-gyp` 12.4.0, fissato come devDependency del pacchetto (script `install`; il `node-gyp` 11.5 incluso in pnpm non riconosce Visual Studio 2026 del runner) e, per il pacchetto, con `@electron/rebuild` come `node-pty`. Con N-API lo stesso binario si carica in Node (test) e in Electron. Il loader `index.cjs` carica solo `build/Release/job_object.node` accanto a sé e solo su Windows.
- **Il job.** `CreateJobObjectW` con attributi `NULL` (handle non ereditabile) e `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. Non sono impostati `BREAKAWAY_OK` né `SILENT_BREAKAWAY_OK`: nessun processo esce dal job. Se l'app muore, Windows chiude l'handle e termina i processi.
- **Un job per figlio.** `agents/process-group.ts` mette nel proprio job ogni run Claude (una per messaggio) e l'app-server Codex, subito dopo lo spawn. Il PID si nomina solo finché il figlio è vivo: Node tiene aperto l'handle del processo fino al segnale di uscita, quindi Windows non riassegna il PID prima.
  - **Stop:** `killTree` riceve `endJob`. Se `TerminateJobObject` riesce, la terminazione è conclusa e `taskkill` non parte; altrimenti si torna a `taskkill /T` come prima.
  - **Uscita normale:** se un secondo dopo l'uscita nel job non resta niente, l'handle si chiude (Windows conta ancora il figlio per un attimo dopo l'uscita). Se resta qualcosa (per esempio un server avviato dall'agente), il job resta aperto fino alla chiusura della sessione. Il comportamento tra due messaggi non cambia; alla chiusura della sessione o dell'app quei processi terminano, mentre prima restavano vivi senza limite.
  - **Chiusura della sessione e uscita dell'app:** il gruppo termina e chiude tutti i job.
- **Ripiego.** Senza addon (altra piattaforma, build mancante o rotta) o se `AssignProcessToJobObject` fallisce, la sessione funziona come prima con `taskkill`. La Console mostra una volta per sessione `ProcessJobUnavailable` (`claude-setup` o `codex-setup`).
- **Build locale con Node 26.** Gli header di Node 26 portano opzioni di clang (`-flto=thin`, `/opt:lldltojobs`) che MSVC rifiuta: `binding.gyp` le esclude. Compilazione con `/W4 /WX /sdl /guard:cf`.

## Alternative considerate

- **koffi (FFI con binari già compilati).** Meno lavoro e nessun passo di build, ma porta nel main una FFI generica che può chiamare qualsiasi funzione di qualsiasi DLL. L'utente ha scelto l'addon nostro (2026-11-30): superficie minima e verificabile.
- **Un processo helper (PowerShell o un eseguibile) che tiene il job.** Va avviato a ogni run, aggiunge un processo da sorvegliare e, se muore l'helper, il job si chiude e termina la run.
- **Un job per sessione invece che per run.** Più semplice, ma interrompere una run Claude terminerebbe anche quello che le run precedenti hanno lasciato.
- **Restare su `taskkill /T`.** Non copre gli orfani né il crash dell'app.

## Conseguenze

- **Finestra all'avvio.** Tra lo spawn e l'assegnazione passa qualche millisecondo. Un processo creato dal figlio in quel momento non è nel job. Le CLI non avviano processi prima di aver letto l'input, quindi in pratica la finestra è vuota. Chiuderla richiederebbe di avviare il figlio sospeso, cosa che `child_process` non permette.
- **Breakaway.** Un programma che chiede `CREATE_BREAKAWAY_FROM_JOB` riceve un errore. La prova con le due CLI reali (Claude Code 2.1.326, Codex 0.171.0-alpha.13.2, comprese approvazione e scrittura di un file) è verde. A ogni nuova versione la prova reale lo ricontrolla.
- **Job annidati.** Un comando dell'agente che crea un proprio job (alcuni test runner) funziona: da Windows 8 i job si annidano.
- **Build:** serve MSVC dove si installa da sorgente (il runner `windows-latest` lo ha). Su quel runner la ricerca di Visual Studio di `node-gyp` (la query PowerShell di tutte le installazioni) supera il buffer d'uscita: `scripts/ci/vs-env.ps1` imposta prima di `pnpm install` le variabili di un VS Developer Prompt (`VCINSTALLDIR`, `VSCMD_VER`, `WindowsSDKVersion`) ricavate da `vswhere`, nei workflow CI e di release. Il job `probe` di Compat watch installa con `--ignore-scripts` e non ne ha bisogno.
- **Test:** `packages/job-object/src/job-object.test.ts` (addon vero su Windows: orfano dentro il job e terminato, processi terminati alla morte del proprietario, valori rifiutati); `agents/process-group.test.ts` (un job per figlio, rilascio all'uscita, chiusura, ripiego); `kill-tree.test.ts` (nessun `taskkill` se il job termina); E2E `codex.spec.ts` (nessun `ProcessJobUnavailable` in Electron); E2E del pacchetto (addon fuori dall'archivio); prove reali `CC_REAL_CLAUDE=1` e `CC_REAL_CODEX=1`.
- Le sonde (`claude/catalog.ts`, `codex/discovery.ts`) restano su `taskkill`: sono brevi e non eseguono comandi dell'agente.
