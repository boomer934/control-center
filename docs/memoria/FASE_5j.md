# Fase 5j — Identità, accesso e coerenza della UI

_Piano approvato dall'utente il 2026-12-01. Corsie, modelli, effort e branch sono in [CORSIE.md](CORSIE.md#lavoro-da-fare); i goal sono in [PIANO.md](PIANO.md#goal-per-ogni-fase). Si parte dopo il merge della 5g.2 (PR #102)._

**Principio:** il mondo visivo resta lo stesso. `precisione fluida`, con la revisione dell'ADR 0019, si estende al resto dell'app, e ogni clic deve sembrare moderno. La mappa resta com'è, salvo i bug della 5j.5.

## Context

Segnalazioni dell'utente del 2026-12-01, confermate nel codice:

- **Claude e Codex sono indistinguibili.** `ui/Spark.tsx` non riceve il provider. `AgentKind` (`ui/primitives.tsx:181`) non ha `codex`. `live/activity.ts:289` dà `kind: 'claude'` anche a Codex, e non esiste un token `--ag-codex`.
- **Mancano i livelli di accesso.** L'utente vuole Manuale, Automatico ("accetta modifiche", come in Claude Code) e Accesso completo. Oggi Claude non riceve `--permission-mode` (`claude/session.ts:376-390`). Codex ha una politica fissa, `untrusted` + `workspace-write`, controllata da `checkThreadPolicy` (`codex/session.ts:72-108`).
- **History nasconde la chat.** È un ternario in `SessionDock.tsx:566`. L'utente vuole una barra Sessioni a sinistra della finestra, sempre presente e richiudibile di lato, come in Claude desktop.
- **I selettori sono `<select>` nativi.** Agent (`SessionDock.tsx:529`), Model ed Effort (`:68-112`), più `CapabilitiesView.tsx:251,263` e `CheckpointDialog.tsx:118`. L'anello di focus globale (2 px con offset 2 px, `componenti.css:41-45`) esce dal controllo e copre le parole.
- **L'avatar del workspace ("DE") è schiacciato.** `app.css:83-87` forza `.act .ws` a 24 px, mentre la toolbar della vista è alta 30 px (`--tb-h`). Le due righe non sono allineate.
- **Il resto dell'app non segue la Vista Live.** Il movimento è solo nel dock Session e nell'orchestratore, e i preset sono sparsi: `EASE_OUT` locale in `SessionDock.tsx:142`, molle scritte in linea.

## Sotto-fasi

| Sotto-fase                          | Corsia | Modello · effort       | Branch                       | Attende               |
| ----------------------------------- | ------ | ---------------------- | ---------------------------- | --------------------- |
| 5j.1 Livelli di accesso e contratto | Claude | Opus 5.5 · high        | `feat/5j1-access-levels`     | 5g.2 unita            |
| 5j.2 Fondamenta di design           | Claude | Opus 5.5 · high        | `feat/5j2-design-foundation` | 5g.2 unita            |
| 5j.3 Applicazione della UI          | Codex  | `gpt-6.2-sol` · high   | `feat/5j3-ui-identity`       | 5j.1 + 5j.2 su `main` |
| 5j.4 Movimento e stile              | Codex  | `gpt-6.2-sol` · medium | `feat/5j4-motion-pass`       | 5j.3 su `main`        |
| 5j.5 Debito UI                      | Codex  | `gpt-6.2-sol` · medium | `fix/5j5-ui-debt`            | 5g.2 unita            |

## 5j.1 · Livelli di accesso e contratto (Claude)

**Contratto** (`packages/ipc-contract/src/agent-config.ts`):

- `AgentAccessSchema = z.enum(['manual', 'auto-edit', 'full'])`;
- `AgentConfigSchema` riceve `access`, con default `manual` nel main;
- `ClaudeHistoryListSchema` riceve `worktree` opzionale (`ClaudeWorktreeSchema`) per la barra Sessioni; vale anche per Codex, che riusa gli schemi;
- `session.configChanged` riceve `access` e `previousAccess` opzionali. È un cambio additivo: lo schema resta v3, senza migrazione;
- le decisioni automatiche usano `permission.resolved` con `by: 'policy'` e `detail: 'Accept edits'`, già presenti nello schema (`schema.ts:180-187`).

**Mappatura.** Il livello vale dal turno successivo, come modello ed effort.

| Livello (etichetta UI)       | Claude (`claude -p` per turno)        | Codex (app-server)                                                                                                                                                                                                                         |
| ---------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `manual` · "Manual"          | `--permission-mode default`           | `approvalPolicy: untrusted`, `sandbox: workspace-write`, come oggi                                                                                                                                                                         |
| `auto-edit` · "Accept edits" | `--permission-mode acceptEdits`       | come `manual`, ma il main accetta da solo le approvazioni `fileChange`/`apply_patch` con **tutti** i percorsi dentro la radice del worktree della sessione (normalizzazione e controllo dei symlink già in uso). I comandi chiedono sempre |
| `full` · "Full access"       | `--permission-mode bypassPermissions` | `approvalPolicy: never`, `sandbox: danger-full-access`                                                                                                                                                                                     |

- `--permission-prompt-tool stdio` e `approvalsReviewer: 'user'` restano sempre.
- `checkThreadPolicy` verifica che la politica restituita sia **quella del livello chiesto**. Se non corrisponde: `CodexPolicyRejected`, come oggi.
- **Passo 0, con le CLI vere, prima del codice:**
  1. Claude 2.1.33x: con `acceptEdits` Edit e Write nel cwd non mandano `control_request`; con `bypassPermissions` nessuno strumento lo manda.
  2. Codex 0.172: `turn/start` accetta gli override `approvalPolicy` e `sandboxPolicy`.
- **Regole di decisione del passo 0:**
  - se Codex non ha l'override per turno, il cambio di livello fa `thread/resume` con la nuova politica prima del turno;
  - se Claude rifiuta `bypassPermissions` (per esempio per `disableBypassPermissionsMode` nelle sue impostazioni), l'errore diventa "Full access is disabled by your Claude settings" e il livello torna `manual`.
- **Conferma di Accesso completo nel main, non nel renderer.** `configure` con `full` apre un `dialog.showMessageBox` nativo:
  - pulsanti "Cancel" (predefinito) ed "Enable full access";
  - il testo dice provider, worktree e cosa cambia;
  - si chiede **ogni volta, per sessione**: un renderer compromesso non può attivarlo da solo;
  - negli E2E la risposta si simula solo con `CC_E2E_CONFIRM`, mai nell'app impacchettata (stesso schema delle altre variabili `CC_E2E_*`).
- **Ripresa dalla cronologia:** `manual` e `auto-edit` si ripristinano. `full` torna `manual`, con un avviso nel composer: "Full access is not restored. Choose it again."
- **Predefinito per le nuove sessioni:** `defaultAccess ∈ {manual, auto-edit}`, mai `full`. Si salva nel main in `userData/agent-preferences.json` (zod), con `agents:get-preferences` e `agents:set-preferences`.
- **Sonda di compatibilità:** `--permission-mode` entra nei flag obbligatori di `scripts/compat/probe.mjs`. Se si usano gli override per turno di Codex, anche i loro campi entrano in `codex-protocol.json`.
- `SICUREZZA.md`: nuova sezione "Livelli di accesso (5j.1, ADR 0023)". ADR 0023.
- **File:** `agent-config.ts`, `claude.ts`, `codex.ts`, `contract.ts`, `main/claude/{session,models}.ts`, `main/codex/session.ts`, `main/agents/service.ts`, `event-schema/src/schema.ts`, i normalizzatori `live.ts` e `codex.ts`, `fake-claude.mjs` e `fake-codex.mjs` (rispondono secondo il livello), `probe.mjs`.
- **Verifica:**
  - test degli argomenti e delle politiche per i tre livelli;
  - l'auto-accettazione di Codex rifiuta un percorso fuori radice, un percorso che passa per un symlink e un comando;
  - una sessione `full` ripresa dalla cronologia torna `manual`;
  - E2E `claude.spec`, `codex.spec` e `security.spec`;
  - `CC_REAL_CLAUDE=1` e `CC_REAL_CODEX=1` con i tre livelli;
  - `pnpm verify`.
- **Revisione:** Codex, incrociata; `gpt-6.2-astra` high (sicurezza).
- **Esito (2026-12-01, `feat/5j1-access-levels`, ADR 0023).** Scostamenti decisi al passo 0:
  - Manual passa `--permission-mode manual`, la scelta elencata da `--help` (riportata come `default` nella riga `init`), non `default`;
  - con `disableBypassPermissionsMode` Claude non rifiuta: ripiega su `default`, e il main lo legge dalla riga `init`;
  - Codex usa l'override per turno (`approvalPolicy` + `sandboxPolicy`), ripetuto a ogni turno con la sandbox riportata dal thread;
  - Accept edits di Codex controlla i percorsi sulla radice della sessione (il workspace), più stretta della radice del worktree;
  - in attesa dell'`AccessPicker` (5j.2/5j.3) il composer ha un `<select>` "Access" minimo e l'avviso del livello.

## 5j.2 · Fondamenta di design (Claude)

**Token** (`design/tokens.json` → `scripts/build-tokens.mjs` → `tokens.css`):

- `--ag-codex`: scuro `#2e7bff`, chiaro `#0a3d91`. Valori calcolati il 2026-12-01:

  | Misura                   | Scuro | Chiaro |
  | ------------------------ | ----- | ------ |
  | Distanza da `st-reading` | 0,122 | 0,140  |
  | Distanza da `ag-local`   | 0,264 | 0,146  |
  | Distanza da `ag-claude`  | 0,219 | 0,163  |
  | Contrasto su `bg-0`      | 4,96  | 8,05   |
  | Contrasto su `bg-2`      | 4,42  | 10,05  |

  Le distanze sono OKLab. Nel tema scuro `--ag-codex` colora glifi, bordi e rami (≥ 3:1), **mai testo funzionale**: il testo resta `--fg-*`.

- `--orch-blue`: stessi valori, settimo colore dei rami.
- `--tb-h: 40px` (era 30): unica altezza delle righe d'intestazione. Vale per le toolbar delle viste, la cella del workspace, l'intestazione della barra Sessioni e quella del dock Session. Nelle due densità `.act .ws` resta uguale a `--tb-h`.
- `--sz-ws: 28px` per l'avatar del workspace; `--sidebar-w: 264px`.
- **Molle:** `springSnappy` (stiffness 420, damping 34) e `springSoft` (380/30) sono costanti in `ui/motion.ts`, perché non sono valori CSS. Lo stesso file esporta `EASE_OUT` e le durate, letti dai token `--dur-1..3` e `--ease-*`.

**Identità degli agenti:**

- `ui/AgentMark.tsx` (`provider: 'claude' | 'codex'`, `turning`). Claude usa lo `Spark` attuale.
- Codex usa un glifo originale, **"Prisma"**: un anello esagonale di sei segmenti arrotondati, con un taglio. Mentre l'agente lavora ruota a scatti di 60° (`steps(6)`, 1200 ms) su uno `<span>` HTML, come impone l'ADR 0019. Non è il logo OpenAI.
- Nello sprite delle sigle c'è il simbolo `a-codex`. Le sigle sono fisse: `EX` per Codex, `CL` per Claude.
- In scala di grigi i due agenti si distinguono per forma e sigla.

**Componenti nuovi.** Nessuna dipendenza nuova; si segue lo schema di `OrchestratorColorPicker` (`live/orchestrator.tsx:398-465`).

- **`ui/Popover.tsx`:**
  - si ancora sotto il trigger e si capovolge se manca spazio;
  - si chiude con un clic fuori o con Esc, e il focus torna al trigger;
  - entra con `scale .96→1` e opacità in 160 ms `--ease-out`, dall'origine del trigger; esce in 120 ms;
  - usa `--shadow-overlay`.
- **`ui/Select.tsx`** (listbox):
  - trigger a pillola alto `--sz-ctl`, con il valore e un chevron che ruota di 180° all'apertura;
  - voci con spunta, riga secondaria facoltativa ed evidenziazione a pillola con `layoutId`;
  - tastiera: frecce, Home/End, ricerca per lettere, Invio/Spazio, Esc;
  - altezza massima 280 px, poi scorre.
- **`ui/Segmented.tsx`:** pillola con indicatore che scorre (`layoutId`, molla snappy), frecce sinistra e destra, `role="radiogroup"`.
- **`ui/ProviderSwitch.tsx`:** `Segmented` con `AgentMark` e nome. Il segmento attivo prende il colore del provider. Durante un turno è disabilitato, con il title "Stop the turn to switch agent".
- **`ui/AccessPicker.tsx`:** `Select` con tre voci, ciascuna con icona e descrizione di una riga:
  - Manual (mano, neutro): "Asks before edits and commands";
  - Accept edits (matita con spunta, contorno accento): "Edits in this worktree apply, commands ask";
  - Full access (scudo barrato, contorno `--st-error`): "No prompts, no sandbox".

**Regola del focus** (risolve il bordo che copre le parole):

- i controlli nelle righe strette (pillole, segmentati, select, avatar) non usano `outline` con offset positivo;
- usano l'anello morbido del composer: `box-shadow: 0 0 0 2px color-mix(in oklab, var(--orch-c) 55%, transparent)`;
- tra etichetta e controllo c'è sempre `--sp-4` (8 px);
- l'outline globale con offset 2 px resta per gli elementi con almeno 4 px liberi attorno.

**Documentazione e test:**

- `DESIGN.md`: identità degli agenti, regola del focus, altezza delle intestazioni e tabella del movimento della 5j.4;
- `ComponentsPage` mostra i nuovi componenti in tutti i loro stati;
- test unitari della tastiera di Select e Segmented;
- test visivi rigenerati dalla CI.

**Revisione:** impeccable nei due temi, test visivi.

## 5j.3 · Applicazione della UI (Codex)

1. **Identità ovunque:**
   - `AgentKind` riceve `'codex'`; `activity.ts:289-298` dà alle sessioni Codex `kind: 'codex'` e `code: 'EX'`;
   - l'orchestratore usa l'`AgentMark` del provider seguito;
   - la preferenza dei rami diventa per provider: `orchestrator: { claude: 'violet', codex: 'blue' }`. La vecchia stringa in `cc.appearance.orchestrator` diventa il valore `claude`. "Branches" cambia il colore del provider della sessione seguita;
   - corsie della timeline 5g.2, ispettore, pannello Agents, intestazione e trascritto del dock usano colore e glifo del provider;
   - `session.css` sostituisce `var(--orch, var(--ag-claude))` con `var(--provider-c)`, che il dock imposta in base al provider.
2. **Barra Sessioni** (`shell/SessionsSidebar.tsx`, `shell/sessions.css`):
   - **Posizione:** colonna tra la barra attività e l'area centrale. La griglia `.frame` (`app.css:57-80`) diventa `act-w | sidebar | 1fr`.
   - **Apertura e chiusura:** la larghezza va da 0 a `--sidebar-w` con una transizione CSS di 200 ms `--ease-out`. Durante la transizione la Live ha `data-resizing` e salta il Fit; a `transitionend` lo rifà, se la mappa era inquadrata.
   - **Comandi:** pulsante "Sessions" (`PanelLeft`) in cima al `nav` della barra attività, scorciatoia `Ctrl+B` (ambito globale, escluso il terminale) e voce nella palette.
   - **Stato:** salvato per workspace in `workspaceLayout.ts` (`sidebarOpen`). Predefinito: aperta se la finestra è larga almeno 1280 px.
   - **Contenuto:**
     - intestazione alta `--tb-h`, con "Sessions" e "New chat";
     - campo di ricerca;
     - gruppi **Active** (sessioni aperte, con il glifo di stato), **Today**, **Yesterday**, **Previous 7 days** e **Older**.
   - **Voci:**
     - `AgentMark` di 14 px nel colore del provider, titolo su una riga, poi worktree · branch e orario relativo;
     - una sessione in attesa ha un punto `--st-waiting` pieno e fermo (l'impulso resta solo nella barra di stato);
     - la voce selezionata è una pillola `bg-3` con `layoutId`.
   - **Dati:** `claude.listHistory` e `codex.listHistory` uniti in ordine di data. Si aggiornano all'apertura, a fine turno e quando la finestra riprende il focus.
   - **Clic:** la chat si apre nel dock Session (che si apre se è chiuso), poi `go('live')`, come oggi.
   - **Tastiera:** frecce, Invio, `/` per la ricerca, Esc per tornare.
   - **Stati vuoti:** "No sessions yet · start a task in Session"; senza workspace, "Open a workspace to see its sessions".
   - **Dock Session:** via il pulsante History e il ternario; `showHistory` esce da `App.tsx`.
3. **Intestazione del dock Session:** una sola riga alta `--tb-h`, con `AgentMark`, titolo e stato, `ProviderSwitch` e "New chat". Il `<select>` Agent sparisce.
4. **Composer:**
   - Model ed Effort diventano `Select`, con `AccessPicker` accanto;
   - con `full` attivo compare il chip "Full access" (`--st-error`) e la barra di stato mostra "Full access · <provider>", senza impulso.
5. **Altri `<select>` nativi → `Select`:** `CapabilitiesView.tsx:251,263` e `CheckpointDialog.tsx:118`.
6. **Avatar del workspace:**
   - via l'override di `app.css:83-87`;
   - `.act .ws` è alto `--tb-h`, con un quadrato di `--sz-ws` (28 px), `--fs-s`, raggio `--r-2` e focus con l'anello morbido;
   - il bordo inferiore si allinea con quello della toolbar.
7. **Impostazioni:** `shell/UpdateSettings.tsx` diventa `settings/SettingsView.tsx`, con navigazione a pillole:
   - **Appearance:** tema, densità, colore dei rami per provider;
   - **Agents:** accesso predefinito, Manual o Accept edits (`agents:set-preferences`);
   - **Updates:** il contenuto attuale.
8. **Verifica:**
   - E2E nuovi:
     - la barra Sessioni si apre e si chiude con `Ctrl+B` e ricorda lo stato;
     - History non nasconde più la chat;
     - `ProviderSwitch`;
     - `Select` da tastiera;
     - Full access con `CC_E2E_CONFIRM`, accettato e annullato;
     - colori e sigla `EX` di Codex nella Live;
   - `pnpm verify`;
   - impeccable a 960×600 e 1440×900, nei due temi;
   - budget di `map.spec` verde.
9. **Revisione:** Claude, `/code-review high` e impeccable.

## 5j.4 · Movimento e stile in tutta l'app (Codex)

Regole:

- ogni animazione passa da `ui/motion.ts` (preset) o dai token CSS;
- `useReducedMotion` e `prefers-reduced-motion` sono rispettati ovunque;
- sulla mappa niente animazioni di layout (ADR 0019);
- si animano solo `transform` e `opacity`, tranne la larghezza della barra Sessioni.

| Dove                                     | Movimento                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pulsanti, pillole, voci                  | hover: `bg` in `--dur-1`; pressione: `scale(.97)` in 100 ms; rilascio con `--ease-out`                                                                 |
| Barra attività                           | indicatore attivo che scorre tra le voci (`layoutId`, snappy); icona `translateY(-1px)` all'hover                                                      |
| Cambio di vista                          | dissolvenza in 150 ms e `y: 6→0` sul contenitore della vista; la Live entra con la sola opacità                                                        |
| Dock Session e dock inferiore            | apertura e chiusura dai pulsanti: `flex-grow` in 200 ms `--ease-out`, con la classe `is-animating` solo durante il clic (mai durante il trascinamento) |
| Barra Sessioni                           | larghezza in 200 ms; alla prima apertura voci sfalsate di 20 ms (massimo 8); una voce nuova entra con `x: -8→0` e opacità                              |
| Popover, Select, menu                    | come nella 5j.2; evidenziazione con `layoutId`                                                                                                         |
| Segmented, ProviderSwitch                | indicatore con molla snappy; colore del glifo in `--dur-2`                                                                                             |
| Dialog e palette                         | scrim in 150 ms; pannello `scale .98→1` e `y: 4→0` con molla soft; uscita in 120 ms                                                                    |
| Schede del dock inferiore e impostazioni | sottolineatura con `layoutId`                                                                                                                          |
| Switch e Check                           | cursore con molla snappy; spunta disegnata con `pathLength` in 160 ms                                                                                  |
| Barra di stato                           | i segmenti entrano ed escono con altezza e opacità in 150 ms; il segmento d'attesa tiene il suo unico impulso                                          |
| Git, Capabilities, Problems              | righe nuove con `y: 4→0` e opacità (sfalsate solo sotto le 12 voci); il diff si apre in altezza `auto`, come le righe degli strumenti                  |
| Toast e avvisi del composer              | entrano dal basso con molla soft; si chiudono in 120 ms                                                                                                |
| AccessPicker su Full access              | il chip entra una volta con `scale .9→1`, senza ripetersi                                                                                              |

**Allineamento di stile** di Git, Capabilities, Settings, Problems/Logs/Terminal, palette e dialog:

- intestazioni di sezione a pillola, come le cartelle della mappa;
- card con raggio `--r-3` su `bg-2`;
- stati con fondo tinto (`color-mix` con `bg-2`, come i nodi) e anello di focus morbido;
- `--shadow-overlay` solo sugli overlay;
- `--shadow-raise` per orchestratore, nodo, permesso e composer, più la card sotto il puntatore in Git e Capabilities. La regola in `DESIGN.md` va aggiornata.

**Verifica:**

- E2E esistenti verdi e screenshot nei due temi;
- budget di `map.spec` verde;
- movimento ridotto verificato con l'emulazione `reduced-motion`;
- impeccable.

**Revisione:** Claude, impeccable e budget 60 fps.

## 5j.5 · Debito UI (Codex, in parallelo alla 5j.1)

Ogni voce viene dalle revisioni o da "Quando capita" e ha il suo test:

- "Writing · 0s" a sessione finita;
- un comando lunghissimo nella colonna Agents va troncato a una riga, con il testo completo nel title;
- "Open workspace" compare due volte: resta solo quello della Live;
- la minimappa è poco leggibile sotto l'orchestratore: va in basso a destra, sopra la legenda;
- rifare il Fit quando cambia l'altezza della mappa;
- nei nodi stretti la nota d'errore cede spazio al nome del file e diventa un badge;
- `aria-live` per il contatore degli errori e per `waiting-user`/`error` nella colonna Agents;
- `dev.spec.ts` deve aspettarsi l'URL con `#/live`.

**Implementazione su `fix/5j5-ui-debt` (2026-12-01).** Gli otto interventi e i quattro rilievi della 5g.2 sono coperti dai seguenti test:

| Intervento                                             | Verifica                                |
| ------------------------------------------------------ | --------------------------------------- |
| Stato e timer dopo la fine del turno                   | `replay.test.ts`                        |
| Comando troncato e testo completo nel titolo           | `agents-debt.spec.ts`                   |
| Un'unica azione «Open workspace»                       | `ui.spec.ts`                            |
| Minimappa a destra, sopra la legenda                   | `map.spec.ts`                           |
| Fit dopo la variazione di altezza della mappa          | `map.spec.ts`                           |
| Badge nel nodo stretto e glifo nel nodo con nota lunga | `map.spec.ts`                           |
| Annunci di attese, errori e contatore                  | `agents-debt.spec.ts`, `errors.spec.ts` |
| URL di sviluppo con `#/live`                           | `dev.spec.ts`                           |
| Replay archiviato della sessione chiusa                | `live-sessions.spec.ts`                 |
| Scarto della selezione di una sessione cambiata        | `timelineSelection.test.ts`             |
| Play termina alla fine della sessione attiva           | `live-sessions.spec.ts`                 |
| Blocco Git tra radice, sottocartella e due finestre    | `live-sessions.spec.ts`                 |
| Fit a 220, 260 e 300 px senza coprire il grafo         | `map.spec.ts`                           |

**Revisione Claude su `d9337b4`.** Quattro rilievi minori e nessun blocco funzionale. La review include il canale `git:worktree-busy` introdotto dalla 5j.5.
