# 0024 — Contratto `infra` e Docker Engine API sulla named pipe

- **Stato:** accettata
- **Data:** 2026-12-01

## Contesto

La Fase 6 porta nell'app i pannelli dell'infrastruttura locale: Docker, porte e GPU/Ollama (`PIANO.md`, Fase 6). Dalla 5d esiste già `infra:snapshot`, un riepilogo in sola lettura per la Vista Live (ADR 0014): conta i container con un GET sulla named pipe di Docker. La 6.1 (Codex) deve mostrare i container con stato, porte, CPU e RAM, i loro log in streaming verso lo scanner degli errori e, se l'utente lo vuole, avviarli, fermarli e riavviarli. Prima serve il contratto IPC (6.0, Claude): `contract.ts` è un file caldo e il lavoro tocca processi locali e azioni con effetti fuori dall'app.

Vincoli già decisi nel piano: nessuna dipendenza nuova (niente dockerode), Engine API con `http.request` sulla pipe `\\.\pipe\docker_engine`, risposte validate con zod solo per gli endpoint usati, azioni spente di default e confermate ogni volta, senza che Invio le avvii.

## Decisione

**Contratto (`packages/ipc-contract/src/infra.ts`, namespace `infra`).** `snapshot` resta il riepilogo della 5d. Si aggiungono:

| Canale                          | Richiesta                   | Risposta                                                                          |
| ------------------------------- | --------------------------- | --------------------------------------------------------------------------------- |
| `infra:docker-containers`       | nessuna                     | `{ status: 'unavailable' }` oppure `{ status: 'ok', revision, containers[] }`     |
| `infra:docker-action`           | `{ id, action }`            | `done`, `disabled`, `cancelled`, `busy`, `not-found`, `unavailable`, `failed`     |
| `infra:docker-logs-subscribe`   | `{ id }`                    | `{ subscription }` oppure `not-found`, `unavailable`, `limit`                     |
| `infra:docker-logs-unsubscribe` | `{ subscription }`          | booleano                                                                          |
| `infra:get-settings`            | nessuna                     | `{ allowContainerActions }`                                                       |
| `infra:set-settings`            | `{ allowContainerActions }` | booleano (salvato o no)                                                           |
| evento `infra:changed`          | —                           | `{ revision }`: la lista è cambiata dopo un'azione, il renderer la rilegge        |
| evento `infra:docker-logs`      | —                           | `{ subscription, lines[], dropped, ended }`, solo alla finestra che si è iscritta |

- Un container si nomina solo con l'id completo di 64 cifre esadecimali minuscole (`DockerContainerIdSchema`), preso dalla lista: niente nomi, prefissi, percorsi o endpoint. Le azioni sono un elenco chiuso (`start`, `stop`, `restart`).
- Un container porta `id`, `name`, `image`, `state` (enum dell'Engine), `status`, `ports` (privata, pubblica, IP, protocollo), `composeProject` (solo l'etichetta `com.docker.compose.project`) e `created`. Le altre etichette, l'ambiente e la configurazione non escono dal main.
- Docker assente o spento è `unavailable`, non un errore: il pannello mostra il suo stato vuoto.

**Trasporto (`apps/desktop/src/main/infra/docker.ts`).** `http.request` con `socketPath` sulla pipe fissa, `agent: false`, nessun corpo. Endpoint usati, tutti con l'id già validato:

- `GET /containers/json?all=1` (lista, al più 512 container);
- `GET /containers/{id}/json` (nome, immagine, stato, `Tty`);
- `POST /containers/{id}/start`, `/stop?t=10`, `/restart?t=10` (204 o 304 = fatto, 404 = `not-found`);
- `GET /containers/{id}/logs?follow=1&stdout=1&stderr=1&tail=200`.

Ogni risposta JSON ha un limite di 1 MiB e un timeout di 4 s (30 s per le azioni); per i log il timeout vale fino alle intestazioni, poi lo stream vive finché non si chiude o lo si interrompe. La lista si valida voce per voce: una voce fuori schema si scarta, non tutta la lista. Nomi, immagini e stati passano da `cleanLabel` (una riga, niente sequenze di escape né caratteri di controllo, cartelle personali a `~`, segreti redatti, lunghezza limitata). `DOCKER_HOST` e i context di Docker non si leggono: solo la pipe predefinita di Docker Desktop.

**Azioni (`infra/docker-service.ts`, `infra/settings.ts`, `ipc.ts`).** Un'azione parte solo se:

1. Settings › Infra › "Allow container actions" è attivo (`userData/infra-settings.json`, zod, `v: 1`, 4 KiB, scrittura atomica; tutto ciò che non è valido vale spento);
2. nessun'altra azione o conferma è aperta (`busy`);
3. il container esiste (`inspect`);
4. l'utente risponde sì al dialogo nativo del main sulla finestra proprietaria: nome, immagine, stato attuale e cosa succede. Cancel è il pulsante predefinito e la risposta a Esc, quindi Invio non avvia l'azione. Il renderer non può rispondere;
5. l'impostazione è ancora attiva dopo il dialogo.

Dopo un'azione riuscita il main emette `infra:changed`.

**Log.** Una sottoscrizione appartiene a una finestra: al più 4 per finestra e 16 in tutto. Si chiude con `unsubscribe`, alla chiusura o alla navigazione della finestra e all'uscita dall'app. Il decoder legge i frame multiplexati (`[stream, 0, 0, 0, size]`) o lo stream grezzo con TTY, decodifica UTF-8 per stream anche a cavallo dei pezzi, toglie sequenze di escape e caratteri di controllo (resta il tab) e taglia le righe a 4096 caratteri. Al più un push ogni 100 ms con 200 righe: oltre, le righe si contano in `dropped`. Quando l'Engine chiude lo stream arriva `ended: 'stopped'`; se cade la connessione arriva `unavailable`. Dopo un `unsubscribe` non arriva più nulla.

**Test.** `infra/fake-docker.ts` è un Engine simulato su una named pipe (socket Unix fuori da Windows) che risponde solo agli endpoint usati e registra le richieste. Lo usano i test Vitest (`docker.test.ts`, `docker-service.test.ts`) e l'E2E `infra.spec.ts`. Nella build `--mode e2e` la pipe si sceglie con `CC_E2E_DOCKER_PIPE` (solo nomi `cc-e2e-…`) e il dialogo risponde con `CC_E2E_CONFIRM`. Il test del pacchetto controlla che nessuno dei due arrivi nel bundle.

## Alternative scartate

- **dockerode:** dipendenza di runtime con un albero di pacchetti per pochi endpoint, e un'API generica che renderebbe facile esporre più di quanto serve.
- **CLI `docker`:** un processo per ogni lettura, output testuale da interpretare, e `DOCKER_HOST`/context dell'utente che possono puntare a un host remoto.
- **Azioni sempre attive con la sola conferma nel renderer:** un renderer compromesso potrebbe confermare da solo. Il dialogo nativo del main e l'impostazione spenta di default lo impediscono.
- **Nomi o prefissi come identificatori:** ambigui e più facili da usare per comporre un percorso diverso.

## Conseguenze

- La 6.1 (Codex) costruisce il pannello Docker su questi canali: lista ogni 5 s solo con la vista visibile (la `revision` cambia solo se cambia la lista), CPU e RAM con `stats?stream=false` (endpoint da aggiungere al client con il suo schema), log verso `createTerminalErrorScanner` con origine `docker`.
- I log arrivano al renderer senza redazione dei segreti, come l'output del terminale: sono dell'utente e servono interi. Non entrano nell'app-log né nella cronologia delle sessioni.
- **Rischio residuo:** quando Docker non è in esecuzione, un altro processo locale dello stesso utente potrebbe creare una pipe con lo stesso nome e fingersi l'Engine. Le sue risposte passano comunque da zod, dai limiti e dalla pulizia dei testi, e le azioni restano soggette all'impostazione e al dialogo. Un processo con quei permessi può già fare di più senza passare dall'app.
- Non ancora provato con un Docker Desktop reale (non installato sulla macchina di sviluppo il 2026-12-01): va fatto con la 6.1.
