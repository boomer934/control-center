# 0023 — Livelli di accesso degli agenti

- **Stato:** accettata
- **Data:** 2026-12-01

## Contesto

Fino alla 5g ogni sessione aveva una sola politica, fissata dal main: Claude senza `--permission-mode` (valeva il `defaultMode` delle impostazioni dell'utente) e con ogni strumento chiesto via `--permission-prompt-tool stdio`; Codex con `approvalPolicy: untrusted`, `approvalsReviewer: user` e sandbox `workspace-write` (ADR 0018). L'utente vuole tre livelli, come in Claude Code: **Manual**, **Accept edits** e **Full access** (`FASE_5j.md`, 5j.1). Il livello deve valere dal turno successivo, come modello ed effort (ADR 0017), e Full access non deve poter partire da un renderer compromesso né tornare da solo da un file della cronologia.

**Passo 0, con le CLI vere (2026-12-01):**

- **Claude Code 2.1.326** (`claude -p`, stream-json, `--permission-prompt-tool stdio`):
  - `--permission-mode default`: Write e Bash mandano `control_request`;
  - `acceptEdits`: Write nella cartella passa senza `control_request`, e anche `echo b > b.txt` (Claude tratta i comandi di file system nella cartella come modifiche); `node -e "…writeFileSync…"` e una Write in `..` chiedono;
  - `bypassPermissions`: nessun `control_request`;
  - `--help` elenca le scelte `acceptEdits`, `auto`, `bypassPermissions`, `manual`, `dontAsk`, `plan`: `default` è accettato ma non elencato, e `manual` viene riportato nella riga `init` come `permissionMode: "default"`;
  - con `permissions.disableBypassPermissionsMode: "disable"` Claude **non dà errore**: la run parte in `default` e la riga `init` lo dice.
- **Codex 0.171.0-alpha.13.2** (app-server): `turn/start` accetta `approvalPolicy` e `sandboxPolicy` per il turno e i successivi (lo schema generato lo documenta). Un turno con `never` + `dangerFullAccess` ha scritto un file senza approvazioni; il turno dopo, con `untrusted` + la sandbox riportata dal thread, ha chiesto di nuovo l'approvazione. La risposta a `turn/start` non riporta la politica applicata.

## Decisione

**Contratto.**

- `AgentAccessSchema = ['manual', 'auto-edit', 'full']` (definito in `@control-center/event-schema` come `agentAccessSchema`). `AgentConfigSchema` riceve `access` opzionale: nel catalogo il main lo imposta sempre, in `configure` l'assenza lascia il livello corrente (un cambio di modello non tocca il livello).
- `AgentConfigureResult` riceve `cancelled`: Full access non confermato, o un'altra scelta arrivata durante il dialogo.
- L'aggiornamento `config` riceve `notice` opzionale (`full-not-restored`, `full-disabled`, `access-not-applied`), mostrato nel composer.
- `session.configChanged` riceve `access` e `previousAccess` opzionali: cambio additivo, lo schema resta v3 senza migrazione. Un evento senza `access` viene da una sessione a `manual`.
- Le decisioni automatiche di Codex sono `permission.resolved` con `by: 'policy'` e `detail: 'Accept edits'`, campi già nello schema.
- Nuovo namespace `agents` (`get-preferences`, `set-preferences`): `defaultAccess ∈ {manual, auto-edit}` in `userData/agent-preferences.json` (zod, `v: 1`, al più 4 KiB letti, scrittura atomica). `full` non è mai un predefinito: lo schema IPC lo rifiuta e un file che lo contiene vale `manual`.
- `ClaudeHistoryListSchema` riceve `worktree` opzionale (nome e branch del primo record `worktree` del file, cercato nei primi 512 KiB), per la barra Sessioni della 5j.3; vale anche per Codex.

**Mappatura.** Il livello di un turno è quello del catalogo quando il turno parte; una scelta durante il turno vale dal successivo.

| Livello     | Claude (`claude -p` per turno)        | Codex (`turn/start`, ripetuto a ogni turno)                                    |
| ----------- | ------------------------------------- | ------------------------------------------------------------------------------ |
| `manual`    | `--permission-mode manual`            | `approvalPolicy: untrusted`, `sandboxPolicy` = la sandbox riportata dal thread |
| `auto-edit` | `--permission-mode acceptEdits`       | come `manual`; il main accetta da solo le patch interamente dentro la radice   |
| `full`      | `--permission-mode bypassPermissions` | `approvalPolicy: never`, `sandboxPolicy: { type: 'dangerFullAccess' }`         |

- `--permission-mode` si passa sempre, `manual` compreso: il `defaultMode` dell'utente non decide mai il livello. `--permission-prompt-tool stdio` e `approvalsReviewer: 'user'` restano sempre.
- **Codex: override per turno, non `thread/resume`.** Il thread si apre sempre con la politica `manual` (`manual` e `auto-edit` coincidono lato server, e `full` non è mai il livello d'apertura), quindi `checkThreadPolicy` resta quello dell'ADR 0018. Ogni `turn/start` ripete `approvalPolicy` e `sandboxPolicy`: un override vale anche per i turni dopo, quindi dopo un turno `full` il turno `manual` rimette esplicitamente la sandbox del thread. Si ripete la sandbox **riportata** da `thread/start`/`thread/resume`, non una predefinita, così restano le `writableRoots` e la rete della configurazione dell'utente.
- **Claude: modalità verificata prima del prompt.** Ogni run scrive per prima la richiesta di controllo `initialize` e trattiene il messaggio dell'utente. La risposta di Claude Code porta `current_permission_mode`, che è la modalità effettiva: con Claude Code 2.1.326, `--permission-mode` dà `default`, `acceptEdits`, `bypassPermissions` o `plan`, e con `disableBypassPermissionsMode` riporta `default` al posto di `bypassPermissions`. Il prompt parte solo se la modalità è quella chiesta (`default` vale `manual`) o più ristretta. Se è più ristretta (il caso `disableBypassPermissionsMode`) la run continua, la sessione torna a `manual` e il composer mostra "Full access is disabled by your Claude settings" (`FullAccessDisabled` in Console). Se la modalità è più ampia, sconosciuta o assente, se la risposta è un errore o se non arriva entro 30 s, la run si ferma prima che Claude abbia letto il prompt, quindi nessuno strumento è partito (`AccessNotApplied`). La riga `init` resta un secondo controllo: se contraddice la modalità confermata, la run si ferma.
- **Accept edits di Codex.** Una richiesta `item/fileChange/requestApproval` del turno corrente si accetta da sola solo se: il turno è partito ad `auto-edit`; la richiesta non porta `grantRoot`; l'`item/started` della patch è arrivato; ogni modifica della patch è di una variante nota di Codex 0.172.0 (`add` o `delete` senza `move_path`, `update`; un tipo mancante o nuovo chiede all'utente); **ogni** percorso (destinazione e `move_path`) passa `resolveEditablePath` sulla radice della sessione. Una rinomina che chiede conferma mostra origine e destinazione. Altrimenti la richiesta va all'utente come prima. I comandi chiedono sempre. Un'interruzione o la fine del turno durante il controllo fanno rifiutare la richiesta.
- **`resolveEditablePath`** (`workspace/paths.ts`): stesso parser dei percorsi del workspace (niente ADS, nomi di dispositivo, punti finali, percorsi `\\?\`), percorso dentro la radice e diverso dalla radice, con il prefisso della radice uguale anche nelle maiuscole (su una cartella che distingue le maiuscole `C:\WS` non è `C:\ws`); nessun componente con un nome protetto a qualsiasi profondità (`.git`, `.gitmodules`, `.gitattributes`, `.husky`, `.vscode`, `.codex`, `.agents`, `.claude`, `.mcp.json`): sono file che Git, un gestore di hook, un editor o un agente eseguono o leggono come configurazione, e una modifica lì potrebbe eseguire codice senza revisione; ogni componente esistente letto con `lstat` non deve essere un link simbolico o una junction; l'ultimo esistente deve avere un percorso canonico uguale a quello lessicale (niente altri reparse point, alias 8.3 o di maiuscole); un file esistente deve essere regolare con un solo link (un hard link può puntare fuori). La radice usata è quella della sessione (il workspace aperto, canonico), non la radice del worktree Git che può contenerla: è il controllo più stretto dei due.
- **Conferma di Full access nel main.** `configure` verso `full` (da un altro livello) apre `dialog.showMessageBox` sulla finestra proprietaria: "Cancel" predefinito e risposta a Esc, "Enable full access"; il testo nomina provider, worktree e branch e dice cosa cambia. Si chiede ogni volta che si passa a `full`. Mentre il dialogo è aperto, altri `configure` della sessione ricevono `cancelled`; se la sessione si chiude o un'altra scelta cambia il livello nel frattempo, la risposta non si applica. Senza la funzione di conferma (test, provider futuri) `full` è `invalid`. Negli E2E la risposta viene da `CC_E2E_CONFIRM` (`accept`/`cancel`), letto in `errors/faults.ts`, che esiste solo nella build `--mode e2e`; il test del pacchetto verifica che la stringa non sia nel bundle.
- **Ripresa dalla cronologia.** `manual` e `auto-edit` tornano come erano. `full` torna `manual` con `notice: 'full-not-restored'` ("Full access is not restored. Choose it again."). Il livello salvato diventa comunque la configurazione delle run precedenti, così la prima run registra il passaggio da `full` a `manual`.
- **Sonda di compatibilità.** `--permission-mode` entra tra i flag obbligatori di `scripts/compat/probe.mjs`, e `manual`, `acceptEdits` e `bypassPermissions` devono comparire tra le sue scelte (altrimenti `broken`). In `codex-protocol.json` entrano `turn/start.params.sandboxPolicy` (con le varianti `dangerFullAccess` e `workspaceWrite`) e `changes.*.kind.@update.move_path` di `item/started`. I nuovi campi sono stati letti dallo schema della 0.171.0-alpha.13.2 installata in locale: per tutti i campi già nella base la 0.171 e la 0.172 coincidono, e il controllo giornaliero li confronta con ogni versione nuova. Sonda reale del 2026-12-01: Claude 2.1.326 e 2.1.332 `compatible` (nessun flag o modalità mancante), Codex 0.172.0 `compatible` con la nuova base (nessun campo cambiato).
- **UI minima.** Fino alla 5j.3 il composer ha un `<select>` "Access" accanto a Model ed Effort e mostra l'avviso; `AccessPicker`, chip e barra di stato arrivano con la 5j.2 e la 5j.3.

## Conseguenze

- Accept edits non è identico tra i due provider: Claude applica anche i comandi di file system nella cartella che la sua CLI considera modifiche (`echo > file`, `mkdir`…), Codex fa chiedere ogni comando. La differenza viene dalle CLI ed è scritta qui e in `SICUREZZA.md`.
- Full access di Codex toglie la sandbox: comandi e rete hanno i diritti dell'account dell'utente. È il motivo del dialogo nativo a ogni attivazione e della ripresa a `manual`.
- Rischio residuo di Accept edits su Codex: tra il controllo del percorso e la scrittura di Codex un altro processo può sostituire una cartella con una junction (TOCTOU), anche nello stesso turno. La sandbox `workspace-write` di Codex resta attiva in `auto-edit` e limita comunque le scritture alla cartella e alle `writableRoots`. Rilevato di nuovo dalla seconda opinione di Astra sulla PR #104 (P2) e accettato: vincolare la scrittura alla radice richiederebbe di farla nel processo dell'app al posto di Codex.
- Revisione incrociata della PR #104 (Codex e `gpt-6.2-astra` high): la verifica della modalità di Claude è passata dalla riga `init` alla risposta a `initialize`, prima del prompt; Accept edits esclude i nomi protetti, i prefissi della radice con altre maiuscole e le varianti di modifica sconosciute; una sessione ripresa senza livello registrato riparte in `manual` e non nel predefinito delle sessioni nuove; il bot di compatibilità richiede `missingModes` vuoto.
- Le sessioni create prima della 5j.1 si riprendono a `manual` (nessun `access` negli eventi).

## Alternative considerate

- **`thread/resume` con la nuova politica a ogni cambio di livello (Codex).** Previsto dal piano se l'override per turno mancava; il passo 0 l'ha mostrato presente, e `thread/resume` su un thread già caricato rifà l'apertura per niente.
- **`--permission-mode default` per Manual.** Funziona sulla 2.1.326 ma non è tra le scelte documentate di `--help`: una versione futura potrebbe toglierlo. `manual` è il nome elencato.
- **Conferma di Full access nel renderer.** Più semplice e più bella, ma un renderer compromesso la salterebbe chiamando `configure`.
- **Accettare in Codex anche i comandi "di file system" come fa Claude.** Riconoscerli dal testo del comando è fragile su PowerShell; la richiesta del piano è "i comandi chiedono sempre".
