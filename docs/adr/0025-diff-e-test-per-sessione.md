# 0025 — Schema v4, diff per sessione e test nel worktree della sessione

- **Stato:** accettata
- **Data:** 2026-12-01

## Contesto

La 5i.1 porta nella Vista Live due controlli sulle sessioni simultanee della 5g: aprire il diff di un file attribuito alla sessione che l'ha cambiato e lanciare la suite di test del progetto nel worktree di quella sessione, con l'esito sulla sua corsia (`PIANO.md`, Fase 5i). Claude e Codex possono modificare lo stesso percorso relativo in worktree distinti, e più sessioni possono lavorare nello stesso worktree in turni successivi (i turni si escludono per worktree, ADR 0021).

Fino alla 5g il checkpoint si salvava solo prima del primo turno di una sessione, e non esisteva un modo di eseguire codice del progetto dal main: lanciare una suite significa eseguire script scelti dal repository, che un agente può anche modificare.

## Decisione

**Schema v4 (`packages/event-schema`).** `SCHEMA_VERSION` passa a 4 con la migrazione 3 → 4, che cambia solo il numero di versione: ogni evento v3 è un evento v4 valido. Nuovi eventi, tutti con sorgente `app`:

- `test.started` e `test.finished`: `runId`, `suite` (nome dello script o `pytest`), `worktree` (nome della cartella, ripulito), `file` facoltativo; la fine aggiunge `outcome` (`passed`, `failed`, `error`, `cancelled`, `timeout`), `durationMs` e, se il riepilogo del runner è riconosciuto (Vitest, Jest, Mocha, pytest), `counts`;
- `file.diffAvailable`: `file` e `attributable`. La sessione è quella della busta.

Il normalizzatore di ogni provider ha `appEvents(drafts, at)`, che numera questi eventi nella sequenza della sessione come già `appErrors` (5e).

**Base del turno.** Ogni turno salva lo stato da cui parte. Per il primo turno della sessione la base è il checkpoint di sempre; per i turni successivi è uno snapshot in `refs/control-center/turns/<workspace>/<id>` (al più 60 per workspace, non elencati nel pannello Git). Se la base non si può salvare il turno parte lo stesso, senza diff. Come i checkpoint, la base esiste solo se la sessione è aperta sulla radice del worktree.

**Attribuzione (`agents/diff-tracker.ts`).** Un tracker condiviso dai due provider registra, per ogni sessione, i turni con la loro base e i file scritti (`file.written`, solo dentro la cartella). I percorsi si confrontano come percorsi assoluti nello stesso worktree, così due sessioni aperte su cartelle diverse dello stesso worktree si riconoscono. A fine turno la sessione riceve un `file.diffAvailable` per ogni file scritto, con `attributable: true` se nessun'altra sessione ha scritto lo stesso file nello stesso worktree dopo la base del turno. Quando un'altra sessione lo scrive più tardi, il turno della sessione che lo aveva scritto prima lo registra finché quel turno è ricordato (al più 50 per sessione), e la sessione riceve un nuovo `file.diffAvailable` con `attributable: false`; il diff e gli eventi leggono la stessa registrazione. Il diff mostra comunque tutto ciò che è cambiato nel file: l'ispettore dice "Changed by more than one session in this turn".

**Diff (`git:session-diff { id, path }`).** Il main sceglie l'ultimo turno della sessione che ha scritto il file e calcola il diff dalla sua base al contenuto attuale, in un indice privato costruito dalla base (l'indice reale e la cartella non cambiano). Errori: quelli di Git più `no-diff` (la sessione non ha scritto il file, o il turno non aveva base) e `closed`.

**Suite di test (`tests/`).**

- Rilevate a ogni richiesta dai file del progetto: script `test` e `test:*` di `package.json` e pytest se `pyproject.toml` lo nomina. File letti solo dentro la cartella, senza seguire collegamenti, al più 1 MiB.
- Una suite parte solo se l'utente l'ha confermata per quel workspace in un dialogo nativo del main che mostra il comando e il programma che lo esegue. La conferma si salva in `userData/test-suites.json` (mai nel repository, al più 512 KiB anche in scrittura) come hash di suite, comando esatto e percorso reale del programma: uno script cambiato o un altro Python sul PATH vanno confermati di nuovo, e uno script cambiato mentre il dialogo è aperto non si salva.
- Si esegue esattamente ciò che è stato confrontato con la conferma (revisione di Codex sulla PR #109). npm non viene chiamato: rileggerebbe `package.json` dopo il controllo e aggiungerebbe gli script `pre` e `post`. Il comando dello script parte con `%SystemRoot%\System32\cmd.exe /d /s /c` (come lo esegue npm), con i `node_modules\.bin` della cartella e dei genitori in testa al PATH. pytest parte con il Python del PATH (percorso reale, escluso l'alias dello Store) e un avvio fisso che importa pytest prima di aggiungere la cartella a `sys.path`.
- Cartella della sessione, solo se è ancora nello stesso worktree; ambiente minimo (le variabili che servono a Windows, Node, npm e Python, nessuna credenziale dell'utente) più `CI=1` e niente colori. Job Object obbligatorio su Windows (ADR 0022): se l'assegnazione fallisce la run si ferma come `error`. Fermare una run termina il job anche dopo l'uscita del processo principale; ciò che tiene aperto l'output 2 s dopo quell'uscita viene terminato, e l'output si chiude dopo altri 2 s. Timeout di 15 minuti, una sola run per worktree.
- L'output va allo scanner degli errori del terminale con origine `test`; gli errori trovati diventano eventi della sessione, con i valori delle variabili dell'utente dal nome da credenziale mascherati. L'output non si salva.
- `package.json` e `pyproject.toml` si leggono solo come file regolari della radice, senza collegamenti o hard link, verificando che il file aperto sia quello controllato.
- Un singolo file si passa solo se è un percorso semplice (`[A-Za-z0-9._-]` e `/`) e un file esistente dentro la cartella, perché va a `cmd.exe`.

**IPC.** `git:session-diff` e il namespace `tests` (`list`, `confirm`, `start`, `cancel`), tutti con l'id della sessione: il main cerca la sessione tra quelle della finestra che chiede, di entrambi i provider. Il canale si chiama `tests:start` e non `tests:run` perché il contratto vieta nomi di canale simili a comandi.

**UI.** Clic destro, Shift+F10 o il tasto Menu su un nodo file della mappa aprono l'ispettore anche dove il clic apre il diff Git. Per una sessione aperta l'ispettore offre "Show diff" (renderer `Patch` del pannello Git) e "Run tests". L'esito compare come segno sulla corsia della sessione.

## Conseguenze

- Ogni turno dopo il primo costa uno snapshot del worktree (come il checkpoint del primo turno). Se diventa lento su repository grandi, si potrà limitarlo ai turni che scrivono.
- Le scritture fatte da comandi di shell, dal terminale o dall'editore non generano `file.written`: il diff le mostra ma l'attribuzione non le conosce.
- Una sessione aperta in una sottocartella del worktree non ha basi e quindi non ha diff (stesso limite dei checkpoint).
- Le basi dei turni restano nel repository come riferimenti finché non vengono sostituite dalle più recenti.
- La 5i.1b (UI) era assegnata a Codex: su scelta dell'utente (goal della sessione) l'ha fatta Claude nella stessa PR della 5i.1a. La revisione incrociata di Codex copre entrambe.
