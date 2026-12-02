# Design

> Da completare nella **Fase 1** (ricerca UX → direzioni estetiche → token e design system HTML → prototipo). Qui sono fissati i vincoli già decisi nel piano.

## Ricerca UX (Fase 1a) ✅

- [Persona](../../design/ricerca/persona.md):
  - "Dev quotidiano": Windows, Claude Code ogni giorno, 2-5 progetti, Docker e Ollama, app sul secondo monitor;
  - "Di passaggio": sguardo da 2 secondi;
  - anti-persona: team/enterprise;
  - 6 scenari chiave.
- [Domande chiave](../../design/ricerca/domande-chiave.md): per ognuna delle 5 domande, il punto dello schermo che risponde (primario nella Live, di riserva nella barra di stato), i dati necessari e il "test dei 2 secondi".
- [Architettura](../../design/ricerca/architettura.md):
  - finestra, sezioni, dock, layout interno della Live, barra di stato a priorità;
  - command palette con prefissi, scorciatoie per ambito di focus, notifiche;
  - flussi F1-F7 e S1-S5.
- [Schermate](../../design/ricerca/schermate.md): inventario P0/P1/P2 × stati (vuoto, caricamento, normale, denso, errore, offline), casi d'errore specifici, onboarding in 3 passi.
- **Densità:** `compact` "da IDE" di default, con l'opzione `Comfortable` (deciso in 1b).

## Direzioni estetiche (Fase 1b) ✅ scelta: `precisione fluida`

Tre direzioni della Vista Live sullo stesso [brief](../../design/direzioni/BRIEF.md), ciascuna con `live.html`, `README.md` e screenshot:

- [`precisione`](../../design/direzioni/precisione/README.md): strumento di misura da IDE, mono protagonista, quasi monocromo;
- [`sala-controllo`](../../design/direzioni/sala-controllo/README.md): sala di strumentazione, grotesk condensato, sigle di canale e annunciatori;
- [`carta-inchiostro`](../../design/direzioni/carta-inchiostro/README.md): editoriale chiaro-first, segni di correzione, evidenziatore per l'attesa.

Revisione in [`REVISIONE.md`](../../design/direzioni/REVISIONE.md), confronto in [`CONFRONTO.md`](../../design/direzioni/CONFRONTO.md).

**Scelta dell'utente (2026-11-14): [`precisione fluida`](../../design/direzioni/precisione-fluida/README.md)**, la base di token e componenti della 1c:

- `precisione` (palette, stati, linguaggio da IDE) resa **più fluida, con meno spigoli**: raggi 4 / 6 / 10 px più le pillole, eventi della timeline a capsula, collegamenti con curve raccordate, glifi arrotondati, sans per l'interfaccia e mono per i dati, attesa che respira (1.6 s) invece di lampeggiare;
- innesti: sigle di canale (`CL`, `EX`, `QW` + segno cloud/locale) e telemetria da `sala-controllo`; legenda `Key` e titolo display del dialog da `carta-inchiostro`;
- densità predefinita `compact`;
- nome **Vernier** (deciso in 1c il 2026-11-14), con ripiego su Control Center dove le collisioni creano problemi.

**Regole emerse dalla revisione** (già applicate in `precisione fluida`, da portare nei token della 1c):

- testo funzionale mai sotto 11 px;
- nella timeline la corsia si allarga per ogni chiamata parallela, gli eventi non si sovrappongono mai;
- nel tema chiaro il pulsante primario non è un pieno scuro che compete con l'attesa;
- la mappa applica `Fit` all'apertura (se il grafo non entra si nasconde la legenda, poi scala);
- l'unico blocco pieno è l'attesa: pulsante primario, chip `Live` e avatar sono a contorno;
- scala di spaziatura e durate dei cicli come token.

## Domande a cui l'app risponde in meno di 2 secondi

1. Cosa sta facendo l'agente adesso?
2. Quali file ha toccato e cosa ha cambiato?
3. Aspetta me? Ha sbagliato?
4. Cosa gira sulla mia macchina?
5. Quanto ho consumato, e quanto è stato fatto in locale?

## Architettura dell'informazione

Dettaglio completo in [`architettura.md`](../../design/ricerca/architettura.md).

- **Barra attività a sinistra:** workspace + 7 sezioni con `Ctrl+1…7`: Live, Infra, Local agents, MCP & Skills, Git, Telemetry, Settings.
- **Area centrale:** la sezione attiva (default Live = mappa + timeline + colonna `Agents`/`Inspector`).
  - **Menu del nodo (5i.1):** clic destro, Shift+F10 o il tasto Menu su un nodo file aprono l'ispettore anche dove il clic apre il diff Git. Per una sessione aperta l'ispettore offre `Show diff` (renderer `Patch` del pannello Git) e `Run tests` (suite del worktree, `Allow and run` la prima volta). Un diff non solo della sessione mostra, con il colore di `waiting`, "Changed by more than one session in this turn.". L'esito dei test è un segno sulla corsia della sessione: `done` se passano, `error` altrimenti.
  - **Richiesta pendente dal grafo (5i.2):** il nodo in attesa (clic o menu), l'orchestratore e la riga dell'agente in attesa aprono nell'ispettore la richiesta della sessione, con lo stesso componente del dock (`chat/PermissionRequest.tsx`), in cima ai dettagli. Per i tool Claude modificabili `Edit arguments` apre il modulo (etichette sopra i campi, testo in `--font-mono`, focus sul primo campo); `Approve edited` invia, `Discard edits` torna all'anteprima, "Always in this session" sparisce finché la modifica è attiva. Un rifiuto del main compare sotto il modulo in `--st-error` e il focus torna al primo campo. Un blocco (Codex, testo redatto, file fuori dalla cartella) è una riga muta che dice perché.
- **Dock destro "Session":** chat Claude, input del task, **dialog dei permessi**.
- **Dock inferiore:** `Terminal`, `Logs`, `Problems` (Console Errori).
- **Barra di stato:** segmenti a priorità. Il primo è `waiting-user` (solo quando c'è), poi errori, agenti, sessione, token, file modificati, VRAM, Docker.
- **Command palette:** `Ctrl+K`, oppure `Ctrl+Shift+P` anche dal terminale. Prefissi `> / @ # ! ?`.
- **Regole:**
  - i pannelli non si aprono da soli, tranne il dialog di un permesso;
  - le assenze (Docker, GPU, Ollama) sono stati neutri, non errori;
  - vista umana ↔ raw con `R`.

## Stati semantici (uguali ovunque)

| Stato        | Significato             | Trattamento                                        |
| ------------ | ----------------------- | -------------------------------------------------- |
| idle         | nessuna attività        | neutro                                             |
| reading      | l'agente legge          | colore info, un impulso per evento (mai in ciclo)  |
| writing      | l'agente modifica       | accento caldo, bordo pieno + badge diff            |
| running      | comando o tool in corso | progresso indeterminato                            |
| waiting-user | serve una tua decisione | colore attenzione: l'unico che richiama lo sguardo |
| error        | fallito                 | colore errore + icona (mai solo colore)            |
| done         | completato              | ritorno al neutro con una scia che sfuma           |

## Identità degli agenti

Colore e glifo stabili per agente (Claude, Codex, subagent Claude, agente Ollama). Gli agenti locali e quelli cloud devono distinguersi a colpo d'occhio, anche in scala di grigi.

**Provider (5j.2):** `ui/AgentMark.tsx` (`provider: 'claude' | 'codex'`, `turning`, `tone`).

| Provider | Glifo                                                                       | Colore                                           | Sigla | Mentre lavora                                       |
| -------- | --------------------------------------------------------------------------- | ------------------------------------------------ | ----- | --------------------------------------------------- |
| Claude   | scintilla (`ui/Spark.tsx`): raggi arrotondati di lunghezza diversa          | `--ag-claude`                                    | `CL`  | ruota in continuo (`cycle-running` × 5)             |
| Codex    | **Prisma**: anello esagonale di sei segmenti arrotondati, il sesto tagliato | `--ag-codex` (scuro `#2e7bff`, chiaro `#0a3d91`) | `EX`  | ruota a scatti di 60° (`steps(6)`, `cycle-running`) |

- I due glifi sono originali, disegnati per l'app: non sono i loghi dei fornitori.
- La rotazione sta sullo `<span>` HTML che contiene l'SVG (ADR 0019) e si ferma con il movimento ridotto.
- Nel tema scuro `--ag-codex` colora glifi, bordi e rami (≥ 3:1), **mai testo funzionale**: il testo resta `--fg-*`. Distanze OKLab e contrasti in `FASE_5j.md`.
- `--orch-blue` ha gli stessi valori: è il settimo colore dei rami, quello predefinito di Codex (la preferenza per provider arriva con la 5j.3).
- Nello sprite c'è `a-codex` accanto a `a-claude`, `a-sub` e `a-local`; `AgentKind` di `ui/primitives.tsx` comprende `codex`. In scala di grigi i provider si distinguono per forma e sigla (sezione "Agent marks" della pagina componenti).
- `tone="inherit"` lascia il colore del contesto: fondo pieno dell'attesa, rami, segmento non scelto di `ProviderSwitch`.

## Movimento

Il movimento comunica stato, non decora. Durate 150-300 ms con curve dai token, `prefers-reduced-motion` rispettato, eventi accorpati per frame, nessuna animazione continua sui nodi inattivi. **L'unico impulso continuo è il segmento d'attesa nella barra di stato** (deciso in 1b): il blocco d'attesa in timeline resta fermo; `reading` fa un solo impulso per evento; la barra indeterminata di `running` è progresso, non impulso, e con movimento ridotto diventa statica.

### Movimento dei controlli (5j.2, da applicare a tutta l'app nella 5j.4)

Preset in `ui/motion.ts`: `EASE_OUT`, `EASE_IN`, `EASE_IO` e `DUR_1..3` letti da `design/tokens.json` (gli stessi valori di `--ease-*` e `--dur-*`); le molle `springSnappy` (420/34) e `springSoft` (380/30), che stanno solo lì perché non sono valori CSS; `popover(reduce)` e `indicator(reduce)`. Regole:

- ogni animazione passa da `ui/motion.ts` o dai token CSS, mai da numeri scritti nel componente;
- `useReducedMotion` e `prefers-reduced-motion` ovunque: con il movimento ridotto resta solo l'opacità e gli indicatori saltano;
- sulla mappa niente animazioni di layout (ADR 0019);
- si animano solo `transform` e `opacity`, tranne la larghezza della barra Sessioni.

| Dove                                     | Movimento                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Pulsanti, pillole, voci                  | hover: `bg` in `--dur-1`; pressione: `scale(.97)` in 100 ms; rilascio con `--ease-out`                                                                 |
| Barra attività                           | indicatore attivo che scorre tra le voci (`layoutId`, snappy); icona `translateY(-1px)` all'hover                                                      |
| Cambio di vista                          | dissolvenza in 150 ms e `y: 6→0` sul contenitore della vista; la Live entra con la sola opacità                                                        |
| Dock Session e dock inferiore            | apertura e chiusura dai pulsanti: `flex-grow` in 200 ms `--ease-out`, con la classe `is-animating` solo durante il clic (mai durante il trascinamento) |
| Barra Sessioni                           | larghezza in 200 ms; alla prima apertura voci sfalsate di 20 ms (massimo 8); una voce nuova entra con `x: -8→0` e opacità                              |
| Popover, Select, menu                    | `scale .96→1` e opacità in 160 ms `--ease-out` dall'origine del trigger, uscita in 120 ms (`popover`); evidenziazione con `layoutId` e molla snappy    |
| Segmented, ProviderSwitch                | indicatore con molla snappy (`indicator`); colore del glifo in `--dur-2`                                                                               |
| Dialog e palette                         | scrim in 150 ms; pannello `scale .98→1` e `y: 4→0` con molla soft; uscita in 120 ms                                                                    |
| Schede del dock inferiore e impostazioni | sottolineatura con `layoutId`                                                                                                                          |
| Switch e Check                           | cursore con molla snappy; spunta disegnata con `pathLength` in 160 ms                                                                                  |
| Barra di stato                           | i segmenti entrano ed escono con altezza e opacità in 150 ms; il segmento d'attesa tiene il suo unico impulso                                          |
| Git, Capabilities, Problems              | righe nuove con `y: 4→0` e opacità (sfalsate solo sotto le 12 voci); il diff si apre in altezza `auto`, come le righe degli strumenti                  |
| Toast e avvisi del composer              | entrano dal basso con molla soft; si chiudono in 120 ms                                                                                                |
| AccessPicker su Full access              | il chip entra una volta con `scale .9→1`, senza ripetersi                                                                                              |

Nella 5j.2 sono già animati Popover, Select, Segmented e ProviderSwitch; il resto della tabella è della 5j.4.

## Design system (Fase 1c) ✅

- **Token:** [`design/tokens.json`](../../design/tokens.json) in formato DTCG → [`design/sistema/tokens.css`](../../design/sistema/tokens.css), generato da `scripts/build-tokens.mjs` (`--check` per verificarlo). I componenti usano solo `var(--…)`.
- **Pagine:** [`design/sistema/`](../../design/sistema/README.md), con la pagina componenti, le 9 schermate P0 e le 9 P1 (onboarding, replay, infra, local-agents, mcp-skills, settings, terminal, workspace, notifiche) con tutti i loro stati, la verifica dei flussi F1-F7 e gli screenshot.
- **Revisione impeccable (2026-11-14):** un solo grave, il sigillo d'agente sul fondo dell'attesa (contrasto 1,45:1), corretto con `--on-waiting`. Il contrasto del testo è AA in tutte le pagine, gli stati e i due temi. Gli avvisi del rilevatore sono scelte volute:
  - testo a 11 px (densità `compact`);
  - Instrument Sans (scelta in 1b);
  - barra indeterminata e righe di `reading` (stati semantici);
  - bordi di stato delle card.
- **Minori chiusi nei token:**
  - running e locale si distinguono meglio. La distanza OKLab tra running e locale passa da 0,117 a 0,189 nel tema scuro e da 0,098 a 0,160 nel chiaro; quella tra locale e reading resta ≥ 0,145. Tutti sono AA su `bg-0` e `bg-2`.

    | Token        | Scuro                 | Chiaro                |
    | ------------ | --------------------- | --------------------- |
    | `st-running` | `#7fd36a` → `#8fd357` | `#2c7520` → `#336e0b` |
    | `ag-local`   | `#4fd6c8` → `#5fd8f0` | `#00736a` → `#006d87` |
    | `st-reading` | `#6aaeff` → `#7b9dff` | `#1b62c9` → `#2a5bd7` |

  - l'errore in timeline è etichettato con il bersaglio;
  - la timeline `normal` ha Read ×4 + Grep ×2.
- **Nuovi token:**
  - spaziatura `sp-0…10` (2, 4, 6, 8, 12, 16, 20, 24, 32, 48 px);
  - misure `sz-*`, layout, `shadow-overlay` (solo per gli overlay), colori del diff e `scrim`;
  - cicli: `cycle-breathe` 1600 ms (solo l'attesa), `cycle-running` 1200 ms, `cycle-pulse-reading` 300 ms (uno per evento), `cycle-trail-done` 300 ms dopo `cycle-trail-delay` 400 ms.
- **Regole nuove:**
  - scheletri fermi, senza shimmer;
  - sigle con cifra in caso di collisione (`C2`, `E2`);
  - assenze tratteggiate e neutre;
  - conferme distruttive senza azione su `Enter`;
  - una notifica di Windows non approva mai un permesso: porta alla richiesta, dove si vede il contesto (confermato dall'utente il 2026-11-14);
  - sul fondo pieno dell'attesa sigle e glifi usano `--on-waiting`, mai il colore dell'agente.

## Mappa della Vista Live (Fase 5b)

Implementazione in `apps/desktop/src/renderer/src/live/` (ADR 0013). Riusa le classi di `componenti.css`: `.ctr`, `.node`, `.heat`, `.trail`, `.prog`, `.achip`, `.e-*`, `.legend`, `.readout` e i colori `.mm-*` della minimappa. Classi nuove, in `live/map.css`, solo con i token:

- `.mm-r` (file letti) e `.mm-c` (contenitore aperto, solo contorno) nella minimappa;
- `.e-imp`: i link degli import del file sotto il puntatore, tratteggiati e neutri;
- `.lmap-trip`: un solo viaggio di un punto lungo l'arco quando l'agente cambia bersaglio. Le letture vanno verso l'agente, le scritture verso il file. Con il movimento ridotto non c'è.

Regole:

- un contenitore per cartella di primo livello;
- i file toccati e i loro vicini diretti si vedono, il resto è collassato con le barre di calore (scritti `h`, letti `r`);
- l'arco di un chip corre nello spazio tra le righe e scende sul bordo superiore del file, così non attraversa gli altri nodi;
- zoom semantico sotto il 45%: spariscono nomi e glifi dei file, le etichette delle cartelle sono controscalate (`--map-zoom`) e restano leggibili;
- la mappa apre con `Fit` (massimo 100%) e resta inquadrata finché nessuno la muove;
- `F` segue l'agente, `0` inquadra, `Esc` chiude la pillola "Following stopped";
- l'anteprima del diff compare dopo 350 ms sopra un file con modifiche.

## Revisione del frontend (2026-11-27)

Decisa con l'utente: si **evolve** `precisione fluida`, senza cambiare mondo visivo. Restano palette, stati e token; cambiano la cura dei dettagli e il movimento. Implementazione e prestazioni nell'[ADR 0019](../adr/0019-revisione-frontend-e-motion.md).

**Orchestratore** (`live/orchestrator.tsx`, `orchestrator.css`):

- l'agente principale sta sopra la mappa, centrato. Mostra la scintilla (glifo originale, `ui/Spark.tsx`), il nome, cosa fa adesso ("reading cart.js", "waits for you") e quanti file ha toccato;
- un **ramo** per ogni file letto o scritto nella sessione parte dall'orchestratore e scende sotto i nodi (si vede attraverso i contenitori aperti). Il ramo di una scrittura è più spesso e ha la punta piena, quello di una lettura ha la punta ad anello. Un file in una cartella chiusa manda il ramo alla cartella;
- il **colore** dell'orchestratore e dei rami è dell'utente: sei token `--orch-*` (violet predefinito = tinta di Claude, coral, mint, sky, rose, ivory). Si sceglie con "Branches" nella toolbar della mappa e si salva con tema e densità. Il ramo dell'azione in corso usa invece il colore dello **stato** (lettura, scrittura, attesa, errore), come ogni collegamento della mappa;
- i subagenti attivi sono satelliti accanto all'orchestratore, con rami tratteggiati;
- senza sessione l'orchestratore è tratteggiato e dice "no session yet · start a task in Session": prende il posto della vecchia nota "No session yet".

**Nodi e cartelle:**

- icona per tipo di file (forma = tipo, tinta = famiglia, token `--ft-*`; i file di test hanno la provetta). Lo stato resta su bordo, fondo tinto (`color-mix` del colore dello stato con `bg-2`) e glifo a destra;
- ogni contenitore aperto ha un'intestazione a pillola sul bordo (chevron, cartella, nome, conteggio) che lo **richiude**. Ogni sottocartella aperta ha il suo nodo intestazione. Una cartella richiusa resta chiusa anche se l'agente vi tocca dei file, e mostra il calore;
- "Fold all" / "Unfold" nella toolbar.

**Chat (dock Session):**

- intestazione con la scintilla (gira mentre Claude lavora) e lo stato in una riga ("Ready", "Working", "Waits for you (1)");
- i tuoi messaggi sono bolle a destra; Claude risponde come testo sotto la sua scintilla. Ogni strumento è una riga (glifo di stato, nome, bersaglio) che si apre sugli argomenti e sul motivo di un fallimento;
- stato vuoto con tre suggerimenti, che riempiono il campo senza inviare;
- il composer cresce col testo fino a un terzo del dock. Invio invia, Maiusc+Invio va a capo. Il focus è un anello morbido nel colore dell'orchestratore attorno al riquadro, mai il riquadro del browser sulla textarea.

**Movimento** (aggiorna la sezione sopra):

- la scintilla dell'orchestratore ruota mentre l'agente lavora: è l'unico movimento continuo della mappa. Il segmento d'attesa della barra di stato resta l'unico impulso;
- molle interrompibili (`motion`) per le entrate di orchestratore, satelliti, permessi e messaggi;
- un ramo nuovo cresce una volta; un nodo che passa a writing lampeggia una volta;
- sopra 120 file visibili la mappa toglie il movimento decorativo (`data-dense`);
- con il movimento ridotto tutto è statico.

**Superfici del browser:** selezione e barre di scorrimento seguono la palette (`styles/app.css`).

**Nuovi token:** `--ft-*` (13 tinte per tipo di file), `--orch-*` (6), `--shadow-raise`. Quest'ultima è la sola ombra fuori dagli overlay: orchestratore, nodo sotto il puntatore, permesso e composer.

## Fondamenta della 5j (5j.2, 2026-12-01)

**Altezza delle intestazioni:** `--tb-h` passa da 30 a **40 px** ed è l'unica altezza delle righe d'intestazione: toolbar delle viste, cella del workspace nella barra attività, intestazione della barra Sessioni e del dock Session. Nelle due densità `.act .ws` resta alto `--tb-h`, con dentro l'avatar di `--sz-ws` (28 px); l'allineamento dell'avatar è della 5j.3. `--sidebar-w` (264 px) è la larghezza della barra Sessioni aperta.

**Regola del focus.** L'anello globale (2 px con offset 2 px) esce dal controllo e, nelle righe strette, copre le parole vicine. Quindi:

- i controlli nelle righe strette (pillole, segmentati, select, avatar) non usano `outline` con offset positivo;
- usano l'anello morbido del composer, `--ring-soft` in `componenti.css`: `box-shadow: 0 0 0 2px color-mix(in oklab, var(--orch-c) 55%, transparent)`, nel colore dei rami (fuori dalla mappa vale `--orch`). Basta la classe `ring-soft`; `.sel-trigger` e `.seg-opt` lo hanno già;
- tra etichetta e controllo c'è sempre `--sp-4` (8 px);
- l'outline globale con offset resta per gli elementi con almeno 4 px liberi attorno (pulsanti, campi, card).

**Controlli nuovi** in `ui/`, senza dipendenze nuove, mostrati in tutti gli stati nella pagina componenti:

- `Popover`: sotto il trigger, si capovolge sopra se manca spazio; un clic fuori o Esc lo chiudono, e con Esc il focus torna al trigger; `--shadow-overlay`. Va nel `body`, oppure nel dialog che contiene il trigger, così la trappola del focus e `inert` continuano a valere.
- `Select`: listbox al posto del `<select>` nativo. Trigger a pillola alto `--sz-ctl` con un chevron che ruota; voci con spunta, riga secondaria facoltativa ed evidenziazione con `layoutId`. Tastiera di un select nativo: frecce senza giro, Home/End, ricerca per lettere, Invio/Spazio, Esc, e Tab che chiude. Altezza massima 280 px (`--sz-tab` × 10), poi scorre.
- `Segmented`: gruppo di radio con un solo tab stop; frecce con giro, Home/End, segmenti disabilitati saltati; indicatore che scorre.
- `ProviderSwitch`: `Segmented` con `AgentMark` e nome. Il segmento scelto prende il colore del provider nel fondo e nel glifo; il testo resta `--fg-1`. Durante un turno è disabilitato, con il title "Stop the turn to switch agent".
- `AccessPicker`: `Select` dei livelli della 5j.1: Manual (mano, neutro), Accept edits (matita con spunta, contorno `--accent`), Full access (scudo barrato, contorno `--st-error`).

La logica della tastiera è pura (`ui/listNav.ts`, con test unitari) e l'E2E `components.spec.ts` la prova nell'app. L'uso di questi controlli nel dock, nel composer e nelle impostazioni è della 5j.3.
