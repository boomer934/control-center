# 0019 — Revisione del frontend: orchestratore, icone dei file e libreria `motion`

- **Stato:** accettata
- **Data:** 2026-11-27
- **Nota:** numero preso dopo il rebase su `main` (2026-11-30): la 0017 e la 0018 sono della 5f.

## Contesto

Alla prova d'uso la Vista Live risultava anonima: i nodi erano tutti uguali, senza icone, e una cartella aperta non si poteva richiudere da sola. In più, dalla mappa non si capiva a colpo d'occhio chi lavorasse sulla repo e quali file avesse toccato. Il dock Session era spoglio: la textarea si allargava solo a mano e mostrava l'anello di focus del browser. Mancavano anche le animazioni che spiegano cosa succede. L'utente ha chiesto una revisione del frontend che mantenga l'identità `precisione fluida` e la faccia evolvere (decisione del 2026-11-27). Ha scelto icone per tipo di file colorate e la libreria `motion`.

## Decisione

- **Orchestratore.** L'agente principale sta sopra la mappa (`live/orchestrator.tsx`), con la scintilla, il nome, cosa fa adesso ("reading cart.js", "waits for you") e il numero di file toccati. Da lì parte un ramo verso ogni file letto o scritto nella sessione, sotto i nodi, nel colore scelto dall'utente. Il colore è il token `--orch-*` nelle preferenze d'aspetto, selezionabile dal pulsante "Branches" della toolbar. Il ramo dell'azione in corso prende il colore dello stato. Un file nascosto in una cartella chiusa manda il ramo alla cartella. I subagenti attivi si affiancano come satelliti, con rami tratteggiati. `AgentPresence.files` porta i file per agente.
- **Scintilla.** È un glifo originale a raggi irregolari (`ui/Spark.tsx`), non il logo del fornitore.
- **Nodi.** Icona per tipo di file, da uno sprite SVG disegnato per l'app (`live/fileIcons.tsx`) e colorata dai token `--ft-*`. Gli stati attivi hanno un fondo tinto con il colore dello stato, oltre a bordo e glifo.
- **Cartelle.** Ogni contenitore aperto ha un'intestazione che lo richiude, e ogni sottocartella aperta un nodo `dir`. L'opzione `collapsed` di `buildVisibleMap` tiene chiusa una cartella anche con file toccati dentro: si vede il suo calore. "Fold all" chiude tutto.
- **Chat.** Le tue richieste sono bolle a destra; le risposte di Claude sono testo con la scintilla. Ogni strumento sta su una riga che si apre sugli argomenti. Lo stato vuoto propone suggerimenti, che riempiono il campo senza inviarlo. Il composer cresce col testo (`field-sizing: content`, fino a un terzo del dock). Invio invia, Maiusc+Invio va a capo. Il focus è un anello morbido sul riquadro, non sulla textarea.
- **`motion` (12.x) come dipendenza del renderer.** Copre le entrate interrompibili con molle (orchestratore, satelliti, permessi, messaggi), l'apertura in altezza `auto` delle righe degli strumenti e l'uscita animata del selettore di colore. Tutto rispetta `useReducedMotion`. Sulla mappa le animazioni che girano con gli eventi restano CSS: stato dell'orchestratore, rami, scintilla.
- **Regole di prestazione** (budget dei 60 fps di `map.spec.ts`):
  - la scintilla ruota su uno `<span>` HTML, non sull'SVG: Chrome compone sul compositor solo le animazioni di elementi HTML, e un SVG che ruota faceva ricalcolare stile e layer dell'intera mappa a ogni frame (main thread a riposo dal 27% al 2,4%);
  - niente `AnimatePresence mode="popLayout"` sulla mappa, perché misura il layout a ogni evento;
  - sopra 120 file visibili (`data-dense`) i rami diventano un solo tracciato per tipo, senza punte e senza crescita. Inoltre il lampo di scrittura e la comparsa dei nodi si spengono, e allo zoom lontano spariscono le icone.

  Con 500 nodi e 20 eventi/s il main thread è al 21% in locale (`main`: 8,8%, budget 50%).

## Alternative considerate

- **Solo CSS:** niente altezza `auto` animata né uscite interrompibili, e più codice a mano per le molle. Scartata dall'utente.
- **Icone monocrome:** più coerenti con "il colore è lo stato", ma l'utente le ha volute colorate. Le tinte sono attenuate e lo stato resta su bordo, fondo e glifo.
- **Archi come edge di React Flow:** richiedono handle sui nodi e passano sopra i nodi. Lo strato SVG nel `ViewportPortal`, con `z-index: -1` nel contesto del viewport, li mette sotto.
- **Logo ufficiale di Claude:** è un marchio del fornitore e la repo sarà pubblica. Si usa un glifo originale.

## Conseguenze

- Nuova dipendenza `motion` nel renderer (`apps/desktop`, impacchettata nel bundle di Vite).
- Nuovi token: `--ft-*` (13), `--orch-*` (6) e `--shadow-raise`. `--shadow-raise` è la sola ombra fuori dagli overlay: orchestratore, nodo sotto il puntatore e composer.
- Le baseline visive di mappa e componenti cambiano e vanno rigenerate dall'artifact della CI.
- `DESIGN.md` documenta l'orchestratore e la regola del movimento: la scintilla è l'unico movimento continuo della mappa.
