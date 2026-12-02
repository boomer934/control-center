# Fase 7 — Harness e inference engine qualsiasi (bozza)

_Bozza del 2026-12-02 con le decisioni D1–D4 prese dall'utente. Sostituisce la Fase 7 "Agenti locali Ollama" di `PIANO.md` quando entra in `PIANO.md`, `CORSIE.md` e `STORIA.md`; fino ad allora vale il piano attuale._

## Perché

Oggi l'app conosce due harness (Claude Code, Codex) e un solo motore locale (Ollama, API nativa su `127.0.0.1:11434`). Chi usa llama.cpp (`llama-server`), LM Studio, vLLM, un gateway come OmniRoute o un altro agente (Gemini CLI, OpenCode, Goose…) resta fuori. L'obiettivo della Fase 7 non cambia (spostare il lavoro ripetitivo fuori dall'abbonamento), ma il mezzo diventa **qualsiasi harness** e **qualsiasi inference engine**.

## Due assi, tenuti separati

| Asse                 | Cos'è                                                          | Esempi                                                                                 | Lingua franca                                                                                     |
| -------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| **Harness**          | il ciclo agente: legge, usa tool, scrive file, chiede permessi | Claude Code, Codex, Gemini CLI, OpenCode, Goose, Qwen Code; l'harness interno dell'app | **ACP** (Agent Client Protocol, JSON-RPC su stdio) per i nuovi; adapter nativi per Claude e Codex |
| **Inference engine** | il server che genera token da un modello                       | Ollama, llama.cpp, LM Studio, vLLM, SGLang, KoboldCpp, LocalAI, gateway (OmniRoute)    | **API OpenAI-compatibile** (`/v1/models`, `/v1/chat/completions`, `/v1/embeddings`)               |

Un harness può girare su un engine (Codex `--oss`, OpenCode con un provider OpenAI-compatibile, l'harness interno su qualunque engine): la combinazione è l'ultima sotto-fase, non il punto di partenza.

## Principi

1. **Il nucleo è lo standard, gli extra sono profili.** Tutto ciò che serve per lavorare passa dall'API OpenAI-compatibile o da ACP. Le funzioni specifiche di un motore (modelli in VRAM, carica/scarica, slot, metriche) sono _profili_ opzionali scoperti con una sonda: se mancano, la UI mostra lo stato neutro.
2. **Claude e Codex restano nativi.** Hooks, checkpoint, fork e livelli di accesso dipendono dai loro protocolli; non si migrano ad ACP.
3. **Locale di default.** Gli endpoint su loopback si scoprono da soli; un endpoint remoto si aggiunge solo a mano, con avviso che i dati escono dal PC (vedi decisione D1).
4. **Nessuna scrittura diretta.** Ogni scrittura di un harness ACP o dell'harness interno passa dal main, con i controlli dei percorsi e la conferma dell'utente (ACP lo permette: `fs/write_text_file` e `terminal/*` sono metodi del client).
5. **Niente file dell'utente toccati** (regola 8): endpoint, chiavi e harness registrati stanno in `userData`, le chiavi con `safeStorage`; per far girare un harness su un engine si usano env e flag per sessione.

## Cosa cambia nel modello dati

- **Schema eventi v5** (migrazione da v4):
  - `provider` diventa `claude | codex | acp | local` (oggi `claude | codex | ollama`); `ollama` → `local` in migrazione;
  - nuovi campi opzionali su `session.started` e `session.configChanged`: `harness { id, name, version }` e `engine { id, kind, model }`;
  - id agente `ollama:<modello>` → `local:<engine>/<modello>` (il vecchio si legge ancora);
  - `source` aggiunge `acp` e `openai`; tok/s per tutti i motori locali (da `usage`/`timings`, non più da `eval_count`).
- **Registri in `userData`** (zod, mai nel repository):
  - `engines.json`: id, tipo (`ollama | llamacpp | lmstudio | vllm | openai`), base URL, profilo, chiave opzionale (cifrata);
  - `harnesses.json`: id, nome, comando, argomenti, env consentite, protocollo (`acp`), confermato dall'utente con l'hash del comando (come le suite di test della 5i.1).
- **Identità:** un harness o un engine senza token dedicato riceve colore e glifo da una piccola palette di riserva del design system; locale e cloud restano distinguibili a colpo d'occhio (principio della Fase 1).

## Sotto-fasi

Corsie secondo `CORSIE.md`: contratto, protocolli, processi e sicurezza a Claude; client, UI e comandi a Codex.

- **7.0 · Contratto e ADR (Claude, Opus 5.5 · high):**
  - ADR "Harness e inference engine" (numero preso dopo il rebase, come da regola);
  - schema v5 con migrazione e fixture aggiornate;
  - namespace IPC `engines` (`list`, `probe`, `add`, `remove`, `models`, `load`/`unload` solo se il profilo li ha, sempre con conferma) e `harness` (`list`, `confirm`, `start`, `send`, `respond`, `stop`), con mittente controllato e nessun canale "esegui comando";
  - `SICUREZZA.md`: endpoint remoti, chiavi, processi ACP.
- **7.1 · `packages/inference-client` (Codex, `gpt-6.2-sol` · high):** al posto di `ollama-client`, senza dipendenze. Streaming SSE di `/v1/chat/completions` con tool call, `AbortController`, `/v1/models`, `/v1/embeddings`, tok/s. Profili: Ollama (`/api/ps`, `/api/show`, `keep_alive`), llama.cpp (`/health`, `/props`, `/slots`, `/metrics`), LM Studio (modelli caricati), vLLM (`/metrics`). Server finti nei test per ogni profilo.
- **7.2 · Scoperta e monitor degli engine (Codex, `gpt-6.2-sol` · medium):**
  - sonda solo su loopback delle porte note (11434 Ollama, 8080 e 8090 llama.cpp, 1234 LM Studio, 8000 vLLM, 30000 SGLang, 5001 KoboldCpp, 20128 OmniRoute) più quelle aggiunte a mano;
  - "Machine now" e Infra mostrano ogni engine con modelli caricati e VRAM quando il profilo li dà;
  - "Spiegalo in locale" (`explain-error.ts`) passa a `inference-client` con l'engine scelto in Settings.
- **7.3 · `packages/mcp-bridge` (Claude, Opus 5.5 · high):** come la 7.2 attuale, con `delegate_to_local_agent(task, files[], engine?, model?)` e `list_local_models` su tutti gli engine registrati.
- **7.4 · Politica di delega (Claude):** invariata, con l'engine al posto di Ollama.
- **7.5 · Comandi rapidi (Codex):** "Summarize log", "Draft tests", "Explain file" su qualunque engine; modello per compito in Settings › Local agents; avviso VRAM solo se il profilo la conosce.
- **7.6 · Harness ACP (Claude main, Opus 5.5 · high; Codex UI):**
  - client ACP nel main: `initialize`, `session/new`, `session/prompt`, `session/cancel`; `session/update` → normalizzatore `acp` → `AgentEvent` (messaggi, piano, tool call, diff);
  - `session/request_permission` → la stessa approvazione di Claude e Codex nella chat e sulla mappa;
  - `fs/*` e `terminal/*` serviti dal main dentro il worktree, con Job Object e i controlli dei percorsi;
  - Settings › Agents: aggiungere un harness (comando confermato), capacità lette da `initialize` (5h);
  - **passo 0:** Gemini CLI, OpenCode, Qwen Code, Strata e Colibri reali su Windows (D4); esito e versioni in `PROBLEMI_NOTI.md` e nella sonda di compatibilità (`agent-compat`).
- **7.7 · Harness su engine (Claude, dopo la 7.6):** avviare un harness scegliendo l'engine: Codex con `--oss`/override di `model_provider`, harness ACP che accettano un endpoint OpenAI-compatibile via env. Claude Code solo se l'engine espone un'API compatibile Anthropic (da verificare al passo 0; altrimenti escluso e annotato).

## Ricadute su altre fasi

- **6.3:** la parte Ollama confluisce nella 7.2 (resta `nvidia-smi`).
- **8.4:** embedding da `/v1/embeddings` di qualunque engine; `nomic-embed-text` resta il default proposto.
- **9:** "Done locally" diviso per engine e modello.
- **5i.3:** il cambio di provider nel fork vale anche per harness ACP ed engine locali.
- **Onde (D3, dentro la v1.0):** G6 diventa G6a (Claude 7.0 → 7.3 → 7.4; Codex 7.1 → 7.2 → 7.5) e G6b (Claude 7.6 main → 7.7; Codex 7.6 UI). G7 parte dopo G6a; la 7.6 e la 7.7 possono finire in parallelo a G7.

## Criterio di completamento

Su Windows, con prove reali: un modello servito da `llama-server` e uno da Ollama compaiono in "Machine now" e rispondono a "Explain file"; Claude delega un compito al `mcp-bridge` su llama.cpp e la Vista Live lo mostra come agente locale con tok/s; una sessione Gemini CLI (o OpenCode) via ACP chiede un permesso, scrive un file nel worktree e si rivede nel replay dopo il riavvio. Le stesse scene coperte da fixture ed E2E deterministici in CI, con engine e harness finti.

## Decisioni (prese dall'utente il 2026-12-02)

- **D1 · Endpoint remoti: sì, aggiunti a mano.** Quelli su loopback si scoprono da soli; un endpoint remoto (OpenRouter, gateway, server in LAN) si aggiunge solo da Settings, con avviso esplicito che prompt e file escono dal PC e la chiave cifrata con `safeStorage`. Nella Vista Live l'agente su endpoint remoto ha l'identità "cloud", non "locale".
- **D2 · Harness generici: solo ACP.** Nessun livello "solo osservazione" via pty.
- **D3 · Tempi: dentro la v1.0.** Questa fase sostituisce la Fase 7 Ollama in G6; `ollama-client` non si scrive.
- **D4 · Passo 0 della 7.6:** Gemini CLI, OpenCode, Qwen Code, Strata e Colibri. Strata e Colibri vanno identificati con precisione (repository, versione, comando) e si verifica che parlino ACP; se non lo parlano, si annota in `PROBLEMI_NOTI.md` e restano fuori finché non lo supportano (D2).
