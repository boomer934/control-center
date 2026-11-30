# 0021 — Sessioni simultanee nel main

- **Stato:** accettata
- **Data:** 2026-11-30

## Contesto

La 5g mette Claude Code e Codex al lavoro nello stesso momento, su due worktree Git dello stesso repository. Fino alla 5f.2 il servizio comune degli agenti (ADR 0018) aveva due vincoli che lo impedivano:

- **Workspace attivo.** Un messaggio, una decisione su un permesso e il checkpoint prima di un turno passavano solo se il workspace della sessione era quello attivo. Con due worktree aperti si poteva interagire con una sessione sola: per approvare una richiesta dell'altra bisognava cambiare workspace.
- **Esclusione per ID di workspace.** Un turno occupava il workspace per l'altro provider e per il pannello Git, ma la chiave era l'hash della radice del workspace. Due workspace dentro lo stesso worktree (una sottocartella, o lo stesso percorso raggiunto per un'altra strada) avevano chiavi diverse e non si escludevano.

Il piano chiedeva in origine una riserva esclusiva del worktree all'avvio: un secondo avvio sullo stesso worktree si sarebbe fermato. La 5f.2 consente però una chat Claude e una Codex sullo stesso workspace, con i turni in fila. Il 2026-11-30 l'utente ha scelto di conservare questo comportamento.

## Decisione

- **Turni in fila per worktree.** All'avvio di ogni sessione il main legge il worktree che contiene la radice (`git rev-parse --show-toplevel`, poi `realpath`) e il branch (`git symbolic-ref --short HEAD`, `null` se detached). La chiave è la radice canonica del worktree in minuscolo (`worktreeKey`). Fuori da un repository, o senza Git, la chiave è la radice del workspace. Un turno, un checkpoint in corso o una sessione che si sta chiudendo occupano il worktree. Valgono per entrambi i provider, per tutte le finestre e per le scritture del pannello Git, che come prima lavora solo sulla radice di un worktree. Pannello e checkpoint tengono un solo lock per chiave di worktree, che anche il turno controlla prima di partire. Il worktree si rilegge prima di ogni turno: se la chiave non è più quella dell'apertura, la sessione va riaperta. Due sessioni sullo stesso worktree restano possibili, ma un turno alla volta. Due worktree dello stesso repository lavorano in parallelo.
- **La sessione è legata alla propria radice, non al workspace attivo.** `send`, `respond` e il checkpoint prima del turno accettano la richiesta se arriva dalla finestra proprietaria e se la radice della sessione risolve ancora alla stessa cartella canonica (`resolveWorkspaceRoot(root) === root`). Il controllo protegge da una junction o da un collegamento sostituiti dopo l'avvio. Dopo l'attesa del controllo, lo stato della sessione si rilegge: una chiusura o un altro turno arrivati nel frattempo vincono. L'avvio continua a richiedere il workspace attivo, così come cronologia, terminale, pannello Git e modello del progetto.
- **Il worktree nel contratto.** `ClaudeWorktreeSchema` (`kind: 'worktree'`, `name`, `branch`) è sia un aggiornamento (`claude:updated` e `codex:updated`) sia un record della cronologia. Il main lo pubblica quando la sessione è aperta. Lo salva dopo il primo prompt di ogni apertura, compresa una ripresa, perché il file della cronologia nasce con il primo prompt. Arrivano al renderer solo il nome della cartella del worktree e il branch, mai il percorso. Testi con caratteri di controllo si scartano (nome `workspace`, branch `null`) e passano da `makeTextCleaner`. Una versione precedente dell'app ignora il nuovo record, perché la lettura salta le righe fuori schema.
- **Permessi e interruzioni:** restano per sessione, come nella 4.3 e nella 5f.1. Gli id delle richieste appartengono alla sessione che le ha fatte e scadono a fine turno; l'interruzione termina solo l'albero dei processi di quella sessione.

## Alternative considerate

- **Riserva esclusiva del worktree all'avvio**, come nel piano originale. Avrebbe impedito una chat Claude e una Codex sullo stesso workspace, già possibile con la 5f.2. L'esclusione dei turni basta a evitare scritture contemporanee nello stesso albero.
- **Più workspace attivi nel servizio dei workspace.** Un insieme di workspace aperti avrebbe richiesto di cambiare terminale, Git, modello del progetto e contratto `workspace`. Legare la sessione alla propria radice risolve lo stesso problema solo dove serve.
- **Riserva per branch.** Git impedisce già di avere lo stesso branch in due worktree collegati. Il branch si registra per l'attribuzione, ma non è una chiave.

## Conseguenze

- **Test:** `agents/worktree.test.ts`, con Git vero su un repository con un worktree collegato, una sottocartella e un HEAD detached. `agents/service.test.ts` verifica due turni in parallelo su due worktree e i turni in fila sullo stesso worktree da due workspace. Verifica anche che approvazione e interruzione raggiungano solo la sessione indicata, il rifiuto dopo una radice cambiata, la chiusura durante il controllo e il record del worktree nella cronologia.
- **Renderer:** il dock salva `worktree` nella chat, senza mostrarlo. Corsie, etichette e replay con il branch sono della 5g.2 (Codex).
- **Da verificare nella 5g:** criteri di accettazione su Windows con le due CLI reali, E2E con fixture che alternano i due provider.
