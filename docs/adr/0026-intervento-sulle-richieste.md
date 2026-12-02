# 0026 — Intervento umano sulle richieste pendenti

- **Stato:** accettata
- **Data:** 2026-12-02

## Contesto

La 5i.2 porta le richieste di permesso nella Vista Live: una richiesta pendente si ispeziona, si approva o si rifiuta dal grafo, e per alcuni strumenti di Claude l'utente può cambiare gli argomenti prima di approvarli (`PIANO.md`, Fase 5i). Fino alla 4.3 una richiesta si vedeva solo nel dock della chat, in sola lettura: il renderer riceve i dettagli già ripuliti (segreti redatti, radice → `.`, home → `~`) e il main risponde con gli argomenti originali (ADR 0010).

Claude Code accetta nella risposta a `can_use_tool` un `updatedInput`, che sostituisce gli argomenti della chiamata. L'app-server di Codex risponde alle approvazioni solo con una decisione (`accept`, `acceptForSession`, `decline`): non accetta argomenti modificati.

## Decisione

**Cosa si modifica.** Solo `Bash` (il comando) e `Write`, `Edit`, `MultiEdit` (percorso del file, contenuto o coppie sostituisci/con, "sostituisci tutte"). Gli altri campi della chiamata (descrizione, timeout…) restano quelli di Claude. Gli altri strumenti e Codex restano in sola lettura.

**Il renderer riceve il testo originale solo se è uguale alla sua versione ripulita.** `editableView` (`claude/permissions.ts`) costruisce la parte modificabile; se il cleaner cambierebbe anche un solo campo (segreto, home, radice dentro il testo), la richiesta resta in sola lettura con `locked: 'redacted'`. Così l'utente non modifica mai un testo diverso da quello che Claude eseguirà, e nessun segreto arriva al renderer. Altri blocchi: `too-large` (argomenti che il dialog di conferma non mostrerebbe interi, cioè oltre 4000 caratteri di `claudeEditSummary`; 1024 per il percorso, 64 modifiche), `path` (file fuori dalla radice della sessione), `provider` (Codex).

**Percorso.** Il renderer vede il percorso relativo alla radice della sessione, con `/`. A ogni approvazione con argomenti modificati, anche se l'utente ha cambiato solo il testo, il main risolve il file con `resolveEditablePath` (ADR 0023): dentro la radice, prefisso esatto, nessun collegamento o junction lungo il percorso, nessun nome protetto (`.git`, `.claude`, `.vscode`, `.mcp.json`…), file esistente regolare con un solo link. `MultiEdit` mantiene il numero di modifiche dell'originale e i campi in più di ogni voce.

**Conferma nel main.** Il renderer sceglie gli argomenti nuovi, quindi la sua approvazione non basta: dopo i controlli il main mostra un dialog nativo della finestra proprietaria con gli argomenti finali, sempre interi (al più `MAX_CLAUDE_EDIT_CONFIRM_CHARS`, 4000 caratteri: limite del contratto, del main e della UI), con Cancel predefinito. Il testo è univoco: ogni valore ha la sua lunghezza nell'intestazione e le righe dietro una barra (`│`), e i caratteri che il dialog non mostrerebbe (controlli, NUL compreso, formato e bidirezionali, caratteri senza glifo come i selettori di variante, spazi diversi da quello ASCII, separatori di riga, surrogati isolati; anche il percorso ha la sua lunghezza) diventano `⟨U+XXXX⟩`; il limite vale sul testo mostrato. Solo un sì li invia, e solo se la destinazione, risolta di nuovo dopo il dialog, è lo stesso file con la stessa identità (`resolveEditableTarget`: device, indice e data di creazione della radice e di ogni cartella attraversata, più dimensione e date del file se esiste); un annullamento è `cancelled` e la richiesta resta aperta. Il servizio passa alla sessione la conferma legata al proprietario e al worktree; senza conferma la modifica non parte. Aggiunto dopo la revisione incrociata della PR #114.

**Contratto.** `claude:respond` accetta `edit` (unione discriminata per `kind`, oggetti stretti) solo con `approve`: lo schema lo rifiuta con `deny` o `session`. `codex:respond` usa uno schema senza `edit`: una modifica per Codex è `invalid-request` già al gate IPC. Entrambi rispondono con un esito al posto del booleano: `resolved`, `stale` (richiesta già chiusa: risposta tardiva scartata), `invalid-edit` (modifica rifiutata, la richiesta resta aperta), `cancelled` (dialog di conferma annullato, la richiesta resta aperta), `failed`.

**Rivalidazione e risposte tardive.** Il main rivalida la modifica con lo schema, controlla che il tipo coincida con quello offerto, risolve il percorso e solo dopo scrive il `control_response`. Il controllo del percorso e il dialog sono asincroni: al termine di ciascuno, se la richiesta non è più la stessa (annullata dalla CLI, fine o interruzione del turno, altra risposta), l'esito è `stale` e nulla arriva alla CLI. Una decisione con argomenti modificati non si ricorda per la sessione ("Always in this session" non è offerto).

**UI.** Un solo componente `chat/PermissionRequest.tsx`, nel dock e nell'ispettore della Vista Live. L'ispettore mostra una richiesta della sessione aperta quando l'elemento selezionato appartiene a un agente in attesa: il nodo file in attesa (clic, clic destro, Shift+F10) mostra solo la richiesta su quel file, riconosciuta dai `files` che il main pubblica dagli argomenti della chiamata (`file_path` o `notebook_path`, tutti i file di una patch Codex), dentro la radice con le sue maiuscole esatte; solo con la stessa grafia (su una cartella che distingue le maiuscole due grafie sono due file); l'orchestratore e la riga dell'agente la prima, come il dock. Ogni esito diverso da `resolved` compare sotto la richiesta dove l'utente ha risposto. "Edit arguments" apre il modulo e porta il focus sul primo campo; "Approve edited" invia la modifica; un rifiuto del main compare sotto il modulo e il focus torna al primo campo. Per Codex l'ispettore dice che gli argomenti non si modificano. L'orchestratore e i satelliti della mappa ora ricevono il clic del mouse (prima il pannello di React Flow lo intercettava).

## Conseguenze

- Una richiesta con un segreto o un percorso personale nel testo non si può modificare: si approva o si rifiuta così com'è. Scelta voluta: meglio un caso in meno che un argomento diverso da quello mostrato.
- `MultiEdit` non permette di aggiungere o togliere modifiche, solo di cambiarle.
- La sessione Codex continua a non poter cambiare gli argomenti; se l'app-server lo permetterà, servirà una nuova decisione.
- Nessuna dipendenza nuova e nessun cambio dello schema degli eventi: la chiamata eseguita compare nella timeline con gli argomenti che Claude riporta nel suo stream.
- La 5i.2b (UI) era assegnata a Codex: come per la 5i.1, il goal della sessione la comprendeva e l'ha fatta Claude nella stessa PR della 5i.2a. La revisione incrociata di Codex (con la seconda opinione di Astra) copre entrambe.
