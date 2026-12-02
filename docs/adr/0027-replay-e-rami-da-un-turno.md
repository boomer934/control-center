# 0027 — Replay e rami da un turno

- **Stato:** accettata
- **Data:** 2026-12-03

## Contesto

La 5i.3 chiede che, dopo un riavvio, la Vista Live rilegga una sessione salvata e apra un ramo da un turno con checkpoint, in un worktree dedicato, con file e contesto coerenti con quel punto e il collegamento all'origine (`PIANO.md`, Fase 5i). La sorgente non deve cambiare (file, branch, cronologia) e il replay non deve chiamare servizi esterni.

Fino alla 5i.2 una sessione salvata è un JSONL in `userData/<provider>-history/<ws>/<id>.jsonl` (ADR 0012, 0017): prompt, eventi, checkpoint dell'inizio del turno (ADR 0019), worktree. Mancavano tre cose:

1. **Lo stato dei file alla fine di un turno.** Il checkpoint 4.3 è preso prima del turno, non dopo.
2. **Il punto del provider.** Serve per riprendere la conversazione "come era dopo quel turno".
3. **Un modo per creare il ramo** senza toccare la sorgente.

Le CLI lo permettono, verificato sulle versioni installate:

- **Claude Code 2.1.326:** `--resume <id> --resume-session-at <uuid> --fork-session`. Il primo flag è nascosto; ripresa troncata al messaggio dell'assistente con quell'`uuid`, con un nuovo id di sessione.
- **App-server di Codex:** `thread/fork {threadId, lastTurnId, cwd, …}`. Il thread nuovo ha i turni fino a `lastTurnId`.

## Decisione

**Fine del turno.** Quando una sessione esce da `running`, il servizio agenti (`agents/service.ts`) fa tre cose:

1. chiama `endTurn`, che salva un'istantanea dell'albero di lavoro, dell'indice e di `HEAD` sull'indice privato (`withSnapshot`, ADR 0019) come commit con due genitori sotto `refs/control-center/fork/<ws>/<uuid>`;
2. registra nella cronologia `turn-end {turnId, checkpoint|null}`, pubblicato anche dal vivo;
3. registra `turn-point {turnId, at}`, record del main mai inviato al renderer.

`at` vale:

- **Claude:** l'`uuid` dell'ultimo messaggio dell'assistente principale (`parent_tool_use_id` nullo);
- **Codex:** l'id del turno da `turn/completed`.

Il turno successivo aspetta che la fine del precedente sia scritta. Senza repository Git, senza commit, in una sottocartella del worktree o con il worktree occupato il checkpoint è `null`: il turno resta rileggibile ma non ramificabile.

**Conservazione.**

- Al più 100 punti per workspace.
- Un punto scade dopo 30 giorni (`FORK_LIMIT`, `FORK_MAX_AGE_MS`, potati a ogni salvataggio).
- Un ramo da un punto scaduto è `stale`.

**Contratto.**

- `fork:create {workspaceId, provider, historyId, turnId, target}` risponde con `{workspaceId, historyId, provider, context, worktree}` oppure con un errore chiuso (`ForkErrorSchema`).
- `fork:context {workspaceId, provider, historyId, turnId}` risponde con il Markdown della conversazione fino a quel turno, ripulito di nuovo (`redactSecrets`, radice → `.`). Al più un messaggio: i turni più vecchi cadono per primi.
- Il renderer non sceglie mai la cartella, il nome del branch o il commit.
- La cronologia ha due record nuovi nello schema condiviso: `turn-end` e `origin`. Lo schema degli eventi non cambia.

**Creazione del ramo** (`fork/service.ts`, `git/service.ts`):

1. Si legge la cronologia del workspace attivo e si taglia al `turn-end` scelto, che deve avere un checkpoint.
2. Il piano è fisso: cartella `<padre>/<repo>-vernier-<slug>` accanto al repository e branch `vernier/<slug>`, con `slug` di 8 cifre esadecimali casuali. Il main lo ricalcola e lo confronta prima di usarlo.
3. Si chiede conferma in un dialog nativo della finestra proprietaria. Il dialog mostra cartella completa, branch, turno e provider, con Cancel predefinito. In E2E risponde `CC_E2E_CONFIRM`.
4. Dopo il sì si ricontrolla che il workspace sia ancora quello attivo.
5. Nel lock del worktree si controlla che il repository sia scrivibile, che il punto esista con due genitori, che non ci siano filtri Git e che la cartella non esista.
6. `git worktree add --no-checkout -b <branch> -- <cartella> <HEAD del punto>`, poi `read-tree --reset -u <albero di lavoro>` e `read-tree <indice>`: il ramo ha i file del punto, modifiche non committate comprese, e lo stesso stato dell'indice.
7. Si aggiunge la cartella ai workspace recenti, dopo quello attivo e senza attivarla.
8. Si crea la cronologia del ramo nel provider di destinazione:
   - `origin` (provider, workspace, cronologia e turno sorgente, titolo, worktree);
   - poi, se nativo, `fork {resume, at}`;
   - poi prompt, eventi e worktree della sorgente fino a quel turno.
   - Checkpoint e `turn-end` della sorgente non si copiano: nominano ref dell'altro workspace.
9. Se un passo dopo il worktree fallisce, worktree e branch vengono rimossi.
10. Un ramo per volta (`busy`).

**Contesto nativo o esportato.**

- **`native`:** con lo stesso provider, una sessione salvata e il suo punto. La prima esecuzione della sessione del ramo usa:
  - per Claude, `--resume <sorgente> --resume-session-at <at> --fork-session`;
  - per Codex, `thread/fork` con `lastTurnId`.

  Appena il provider dà il nuovo id, la sessione del ramo riprende sé stessa.

- **`export`:** con l'altro provider o senza punto. La sessione parte vuota e il renderer offre all'utente il testo di `fork:context` da rivedere e inviare. Il main non lo invia mai da solo.

**Replay.** Rileggere una cronologia è una lettura di file, sia per elencarla (`list-history`), sia per leggerla (`read-history`), sia per esportarla (`fork:context`). Non avvia CLI e non chiama modelli: l'E2E lo verifica sul registro degli argomenti del finto Claude.

**Compatibilità.**

- Il probe richiede `--fork-session` nell'help di Claude e prova `--resume-session-at` tra i flag nascosti.
- Lo snapshot del protocollo Codex include `thread/fork`, che entra nell'elenco chiuso dei metodi.

## Conseguenze

- Un ramo scrive fuori dal workspace: una cartella accanto al repository e un branch nuovo. Per questo serve il dialog nativo. La sorgente non cambia: né file, né indice, né branch corrente, né cronologia.
- I file ignorati dal repository non vanno nel ramo (`node_modules`, `.env`…). Il dialog lo dice.
- `--resume-session-at` è un flag nascosto di Claude Code: può sparire senza preavviso. Il probe lo segnala. Se sparisce, il ramo nativo di Claude non riparte e resta l'esportazione (`PROBLEMI_NOTI.md`).
- I punti occupano oggetti Git nel repository dell'utente, sotto ref private, finché scadono.
- I rami e le loro cartelle restano dell'utente: l'app non li cancella. Rimuoverli è un'azione dell'utente (`git worktree remove`).
- Nessuna dipendenza nuova. La UI (pulsante "Branch from here" nella timeline, banner dell'origine, revisione del contesto esportato) è la 5i.3b.
