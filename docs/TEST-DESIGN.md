# Desenho dos testes e do teste de carga (v0, 2026-11-28)

**Status:** desenho para revisão. Nada foi construído. Base: spec §13 e §14 (`docs/CHALLENGE.md`) e `DESIGN.md` v1.1 (seções 6.9, 8, 9). Este documento é a "spec" do Plano 1 (`docs/superpowers/plans/2026-11-28-test-foundation-and-load.md`).
**IDs:** U = unidade, I = integração, C = concorrência (os 8 cenários da spec), X = queda e caos, A = adicionais nossos, L = carga. **[spec]** = exigido pelo cliente; **[nosso]** = vem do `DESIGN.md`, não da spec.

## 1. Princípios

1. Os testes são a **spec executável**: escritos antes do código, vermelhos até a capacidade existir. Cada teste declara de quais capacidades depende (`needs('submit')`); sem a capacidade ele é **pulado e contado**, nunca passa vazio.
2. PostgreSQL e SQS reais (LocalStack ou MiniStack), nunca mock (eliminatória, spec §14). Processos reais para concorrência e queda.
3. **Invariante final em todo teste:** `wallet.balance == saldo reconstruído pelo ledger` (spec §13), mais cadeia de versões, mais conservação de dinheiro. Um hook `afterEach` roda `assertSystemConsistent` sobre as wallets que o teste criou.
4. **Afirmar o desfecho completo**, não só o saldo: status HTTP, `failureCode`, linhas do ledger, linhas da outbox, inbox, fila e DLQ. Só o saldo engana: mesmo sem `FOR UPDATE`, um unique que barra as escritas deixa o saldo certo.
5. Determinismo: sem `sleep` fixo; `pollUntil` com prazo e último erro; `holdsFor` para "não acontece"; relógio injetado nos unitários; tempos do app reduzidos por env nos testes de processo; valores iguais tornam contagens independentes de ordem (150 × 1,00 sobre 100,00 → 100 e 50).
6. Isolamento por dado, sem reset: um banco por suíte clonado de um template (nome = hash das migrations), fila por execução, wallets aleatórias, asserções por `walletId`, nenhum `count(*)` sem filtro, nenhum TRUNCATE (o ledger o bloqueia).
7. Guarda de ambiente em 3 camadas (host, porta e nome exatos; recusa `MIKRO_ORM_*`; `select current_database()`).
8. Todo gancho de falha declarado tem um teste que o aciona e afirma o efeito (meta-teste).

## 2. Rastreabilidade: o que o cliente exige e onde está o teste

- **§13 Unidade:** `Money` (escala, arredondamento, entradas inválidas) → U-M1 a U-M10. Invariantes da `Wallet` → U-W1 a U-W7. Regras de `BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK` → U-R1 a U-R16. Conflito de moeda → U-C1 a U-C3. Idempotency key com payload divergente → U-I1 a U-I8.
- **§13 Integração:** migrations e constraints → I-1.x. Atomicidade wallet, ledger, inbox e outbox → I-2.x. Inbox e redelivery → I-3.x. Publishers concorrentes → I-4.x. Retry e DLQ → I-5.x. Recuperação após reinicialização → I-6.x.
- **§13 Concorrência 1 a 8:** C-1 a C-8, um para um. **Invariante final:** princípio 3.
- **§8 cenário obrigatório** (100,00; duas apostas de 80,00; 20,00; um débito; retry não duplica) → C-2.
- **§6.1** (conflitos de moeda testados) → U-C1 a U-C3, I-7.3. **§9** (API) → I-7.x. **§14** (carga) → L.
- **As 8 eliminatórias da §14** e quem as guarda: `number` para dinheiro → U-M9 e A-1; saldo negativo por race → C-2, C-3, L; débito ou crédito duplicado → C-1, C-5, C-7, I-1.5; idempotência só em memória → C-8 e I-3.x (o replay após reinício devolve o estado gravado); correta só com uma instância → C-4 e todo C-x; publicação antes do commit → I-4.4; ausência de ledger auditável → I-1.2 e o invariante; testes que trocam PG e SQS por mocks → A-2.

## 3. Arquitetura de teste

```
test/
  support/    env-guard · poll · caps · suite-database · compose-wait · tcp-proxy · cluster · api-client
              sqs-harness · builders · invariants · fixtures/echo-app
  unit/  integration/  concurrency/  chaos/  meta/
  load/       run-load · lib/{histogram, open-loop, outcome, scenarios/*, scrape, reconcile, env-capture, report} · stub-server
docker-compose.test.yml   (só infraestrutura; app sobe no host com Bun.spawn)
```

- **Infraestrutura** (`docker-compose.test.yml`, `name: wagering-test`): `postgres:19` na porta 55432 com tmpfs (em `/var/lib/postgresql`, onde a imagem guarda os dados a partir da versão 18) e `fsync=off` (só para os testes de correção; a carga usa outro perfil com `fsync=on`), `localstack` em tag e digest na porta 14566, nunca `latest`. Espera pelo `/_localstack/init/ready` (o `/health` fica verde antes de as filas existirem) e por `pg_isready -h 127.0.0.1`.
- **Cluster:** `startCluster` sobe N processos `bun` do app, cada um com `INSTANCE_ID`, e só considera o boot válido se `/health/live` devolver o mesmo `instanceId` e o `pid` do processo filho (detecta porta ocupada por processo alheio). Cada instância pode ser morta (`SIGKILL`/`SIGTERM`) e reiniciada.
- **Proxy TCP** (`tcp-proxy`): modos `forward`, `drop` (recusa conexões novas e derruba as abertas), `blackhole` (aceita e não responde nunca: banco congelado) e latência. Usado entre o app e o PG e entre o app e o SQS.
- **Capacidades** (`CAPS=schema,submit,...`): `schema`, `domain`, `submit`, `queries`, `consumer`, `outbox`, `worker`, `reconcile`, `health`, `metrics`, `fault-hooks`, `pool`. Cada plano de implementação liga as suas; o último liga todas e um meta-teste exige zero pulados.

### Contrato entre os testes e o app (os planos seguintes têm de honrar)

- **Env:** `NODE_ENV=test`; `APP_ROLES` (lista de `http,consumer,publisher,worker`); `PORT`; `INSTANCE_ID`; `DATABASE_URL`; `AWS_ENDPOINT_URL`, `AWS_REGION=us-east-1`, `AWS_ACCESS_KEY_ID=test`, `AWS_SECRET_ACCESS_KEY=test`; `SQS_COMMAND_QUEUE_URL`, `SQS_DLQ_URL`, `SQS_EVENTS_QUEUE_URL` (iguais → boot falha); `FAULT_INJECTION` (vazio ou um de `fail_before_commit`, `crash_after_commit_before_ack`, `crash_after_send_before_mark`; não vazio fora de `NODE_ENV=test` → boot falha).
- **Tempos ajustáveis** (valores de produção entre parênteses): `PENDING_TTL_MS` (3600000), `PENDING_BACKOFF_BASE_MS` (1000), `PENDING_BACKOFF_CAP_MS` (300000), `PENDING_POLL_MS` (1000), `RECOVERY_GRACE_MS` (600000), `OUTBOX_LEASE_MS` (30000), `OUTBOX_POLL_MS` (200), `SQS_VISIBILITY_TIMEOUT_S` (30), `SQS_LONG_POLL_S` (20), `HANDLER_TIMEOUT_MS` (15000), `BREAKER_COOLDOWN_MIN_MS` (1000), `BREAKER_COOLDOWN_MAX_MS` (30000), `LOCK_TIMEOUT_MS` (2000), `STATEMENT_TIMEOUT_MS` (5000), `DB_POOL_MAX`, `WALLET_MAX_IN_FLIGHT` (1), `WALLET_MAX_QUEUE` (200), `WALLET_MAX_WAIT_MS` (5000), `MESSAGE_MAX_FAILURES` (8), `SHUTDOWN_GRACE_MS` (20000).
- **HTTP:** os endpoints da spec §9, mais `GET /health/live` → `200 {"status":"ok","instanceId":string,"pid":number}`, `GET /health/ready` → `200` ou `503 {"status":"ok"|"degraded","checks":{"postgres":"up"|"down","sqs:transactions":"up"|"down","sqs:events":"up"|"down","circuit-breaker":"closed"|"open"}}` e `GET /metrics` (texto Prometheus).
- **Métricas:** `wager_transactions_total{status,kind}`, `idempotent_replays_total`, `idempotency_conflicts_total`, `retries_total`, `dlq_messages_total`, `wallet_lock_wait_seconds` (histograma), `wallet_lock_timeouts_total`, `outbox_lag_seconds`, `outbox_pending_total`, `outbox_published_total`, `circuit_breaker_open`, `reconciliation_mismatch_total`.
- **Tabelas** que o auxiliar de invariantes lê: `wallets(id, player_id, currency, balance, version)`; `wager_transactions(id, provider_id, external_transaction_id, idempotency_key, wallet_id, kind, amount, currency, status, failure_code, reference_transaction_id, result_balance_amount, result_balance_currency)`; `wallet_ledger_entries(id, wallet_id, transaction_id, direction, amount, currency, balance_before, balance_after, wallet_version)`; `inbox_messages(consumer_name, message_id, payload_hash, processed_at)`; `outbox_messages(id, aggregate_id, event_type, payload, seq, attempts, published_at, failed_at)`; `message_failures(consumer_name, message_id, failures)`.

## 4. Catálogo: unidade [spec]

Sem infraestrutura, relógio e ids injetados. Vivem junto do domínio (Plano 3).

- **Money.** U-M1 aceita `"25.00"`, `"0.00"`, `"9999999999999999.99"`. U-M2 rejeita `NaN`, `Infinity`, `1e3`, `""`, `"-1.00"`, `"1.001"`, `"1.0"`, `"1"`, `"01.00"`, número JSON. U-M3 `add`/`subtract`/`negate` exatos (`0.10 + 0.20 == 0.30`). U-M4 soma acima de 2^53 centavos sem perda (`9007199254740993.00 + 0.01`). U-M5 imutável: a operação devolve instância nova. U-M6 moedas diferentes lançam erro de domínio em toda operação. U-M7 `toJSON` devolve `{amount: string, currency}` com 2 casas. U-M8 comparações (`isLessThan`, `equals`, `isZero`, `isPositive`, `isNegative`). U-M9 nenhum caminho de `Money` usa `number` (teste por tipo e varredura de `parseFloat`/`Number(`). U-M10 teto do saldo: crédito acima da capacidade → resultado de domínio `BALANCE_LIMIT_EXCEEDED`.
- **Wallet.** U-W1 `open` com saldo inicial devolve versão 1. U-W2 `debit` e `credit` devolvem o lançamento com `balanceBefore`/`balanceAfter` e sobem a versão em 1. U-W3 débito acima do saldo não altera nada e devolve `INSUFFICIENT_FUNDS`. U-W4 saldo nunca negativo (propriedade: sequência aleatória de operações). U-W5 `LOSS` não toca a wallet nem a versão. U-W6 moeda diferente → `CURRENCY_MISMATCH`. U-W7 `rehydrate` não revalida transições.
- **Regras por tipo** (`settleWager`, política pura). U-R1 `BET` aplica débito. U-R2 `BET` sem saldo → `REJECT(INSUFFICIENT_FUNDS)`. U-R3 `WIN` aplica crédito. U-R4 `WIN` com referência exige `BET` do mesmo provider, jogador, wallet, moeda e rodada. U-R5 `LOSS` é `NO_BALANCE_EFFECT` (aceita valor ≥ 0, sem lançamento). U-R6 `REFUND` exige referência e só referencia `BET`. U-R7 `ROLLBACK` referencia `BET`, `WIN` ou `REFUND`. U-R8 a direção do `ROLLBACK` é o inverso do lançamento da referência (BET → crédito, WIN → débito, **REFUND → débito**). U-R9 valor da reversão igual ao da referência (`AMOUNT_MISMATCH`). U-R10 reversão que deixaria saldo negativo → `REVERSAL_WOULD_OVERDRAW`, distinto de `INSUFFICIENT_FUNDS`. U-R11 referência já revertida, de qualquer tipo → `ALREADY_REVERSED`. U-R12 `REFERENCE_MISMATCH` por provider, jogador, wallet, moeda e rodada, um caso para cada. U-R13 referência ausente → `WAIT`; referência pendente → `WAIT`; referência `REJECTED` → `REFERENCE_NOT_PROCESSED`. U-R14 `OPENING` nunca vem de fora. U-R15 transições: terminal é imutável (`InvalidTransactionStateError`). U-R16 `REFUND` depois de `WIN` na mesma `BET` é aceito.
- **Conflito de moeda.** U-C1 aposta em USD sobre wallet BRL → `REJECTED/CURRENCY_MISMATCH`. U-C2 o replay desse rejeitado devolve o saldo na moeda da wallet. U-C3 `Money.add` entre moedas lança.
- **Idempotência.** U-I1 mesma chave e payload diferente → conflito, não replay. U-I2 hash independente da ordem das chaves. U-I3 campos de transporte fora do hash (header, `messageId`, `correlationId`, timestamps, `idempotencyKey`). U-I4 ausente é omitido; `null` é rejeitado na borda. U-I5 hash prefixado `v1:`, estável (valor literal). U-I6 as 5 linhas da tabela de classificação. U-I7 `externalId` sob outra chave → `EXTERNAL_TRANSACTION_CONFLICT`. U-I8 HTTP e SQS geram o mesmo hash para o mesmo pedido.
- **Outros unitários nossos** (vivem com o código): política de retry e TTL com relógio injetado; codec do cursor (canônico, inválido → erro); catálogo de erros; tabela SQLSTATE → ação (40P01, 40001, 22003 e um código inventado); máquina de estados do disjuntor; semáforo de admissão; validação de config (lease contra lote, filas iguais, `FAULT_INJECTION` fora de test).

## 5. Catálogo: integração [spec], PostgreSQL e SQS reais

- **I-1 Migrations e constraints** (SQL cru, um teste por regra). I-1.1 `up`, `down`, `up` com impressão do `pg_catalog` (tabelas, funções, triggers, índices, grants) igual. I-1.2 ledger append-only: como **dono**, UPDATE, DELETE e TRUNCATE falham com `23001` e o nome do trigger; como **app**, `42501`, e `DISABLE TRIGGER` também. I-1.3 transação terminal não muda de estado. I-1.4 unique `(provider, key)` e `(provider, externalId)` → `23505` com o nome. I-1.5 reversão única: 2ª reversão `PROCESSED` → `23505`; `PROCESSED` sem referência → `23514`; `REJECTED` não consome a vaga; `ROLLBACK` de `REFUND` passa. I-1.6 CHECKs: saldo ≥ 0, NaN barrado, valor, enums, aritmética do ledger, direção. I-1.7 FKs: ledger com moeda, valor ou wallet divergentes → `23503`. I-1.8 trigger deferido: saldo sem lançamento e lançamento sem saldo falham no `COMMIT`; os dois juntos passam. I-1.9 papel de runtime sem DDL nem TRUNCATE. I-1.10 deriva entre entidades e catálogo, com controle negativo. I-1.11 `down` recusa quando há dado financeiro.
- **I-2 Atomicidade.** I-2.1 sucesso grava transação, ledger, wallet, outbox (e inbox no SQS) juntos. I-2.2 falha injetada depois de cada uma das escritas desfaz tudo. I-2.3 `fail_before_commit` desfaz tudo e a mensagem volta. I-2.4 `REJECTED` grava a transação e o evento, sem ledger. I-2.5 `PENDING_REFERENCE` grava a transação e o evento, sem ledger.
- **I-3 Inbox e redelivery.** I-3.1 mesmo `messageId` duas vezes: 1 efeito, 2ª entrega confirmada. I-3.2 mesmo `messageId` com payload diferente: conflito permanente → DLQ. I-3.3 outro `messageId` com a mesma chave e payload: replay, sem 2º efeito. I-3.4 hash de envelope: chave trocada sob o mesmo `messageId` → conflito. I-3.5 `DeleteMessage` só depois do commit.
- **I-4 Publishers.** I-4.1 dois publishers sobre a mesma outbox: cada linha é pega por um dono (token), todas publicadas. I-4.2 crash entre envio e marcação: republica depois do lease com o mesmo `eventId`. I-4.3 `SendMessageBatch` com `Successful`, `Failed` e entrada ausente: só as `Successful` ficam publicadas (resposta do SDK simulada num teste de adaptador, o único ponto em que o SDK é substituído). I-4.4 **nada é publicado antes do commit**: com a transação financeira aberta e não commitada a fila de eventos está vazia; depois do commit o evento aparece. I-4.5 ordem por wallet. I-4.6 erro permanente → `failed_at`, e os eventos seguintes da wallet saem. I-4.7 a purga nunca apaga não publicadas. I-4.8 fila de eventos igual à de comandos → boot falha.
- **I-5 Retry e DLQ.** I-5.1 falha transitória: backoff e depois sucesso, com contagem de recebimentos. I-5.2 erro permanente → DLQ com `errorCode`, `originalMessageId` e `receiveCount`, origem apagada só depois do envio. I-5.3 8 falhas desconhecidas → DLQ `TRANSIENT_EXHAUSTED`, sem `FAILED` e sem trava de chave. I-5.4 contenção (`LOCK_TIMEOUT`) não conta falha. I-5.5 DLQ indisponível preserva a origem. I-5.6 depois da DLQ a cauda do grupo segue em ordem e outro grupo não é atrasado.
- **I-6 Recuperação após reinicialização.** I-6.1 pendentes resolvem depois do reinício. I-6.2 backlog da outbox é publicado depois do reinício. I-6.3 o lease vence e outra instância assume. I-6.4 ao subir, `expires_at` das pendentes ganha a carência.
- **I-7 HTTP** (spec §9). I-7.1 tabela de status do POST como teste parametrizado, uma linha por caso **incluindo o replay**: 201, 200 replay, 422 e replay 422, 202 e replay 202, 400, 409, 503 com `Retry-After`, 500. I-7.2 `POST /wallets`: saldo inicial 1000,00 gera `OPENING` com `CREDIT` na versão 1 e devolve `version: 1`; saldo 0 não gera lançamento; duplicada (mesmo `playerId` e moeda) → 409. I-7.3 `CURRENCY_MISMATCH` persistido e consultável. I-7.4 ledger paginado: inserts entre páginas sem duplicata nem salto, cursor inválido → 400. I-7.5 reconciliação: corromper âncora, aritmética, cadeia e saldo, um por vez, e ver `consistent:false`, log e métrica; aposta concorrente nunca gera divergência falsa. I-7.6 `live` sem dependências; `ready` 503 com PG ou SQS fora. I-7.7 borda: NUL, UUID maiúsculo, campo desconhecido, header ausente. I-7.8 catálogo de erros: uma linha por entrada.
- **I-8 Pendentes ponta a ponta.** I-8.1 fumaça de agendamento: app real com o worker ligado, REFUND antes da BET → 202, BET depois, só consulta o status até `PROCESSED`, sem chamar nada à mão. I-8.2 cadeia entregue ao contrário (`ROLLBACK → REFUND → BET`) resolve elo a elo. I-8.3 expiração: `REJECTED/REFERENCE_NOT_FOUND` com evento; com referência existente e não terminal, `REFERENCE_NOT_READY`; referência que chega depois do prazo e antes da retomada vira `PROCESSED`; depois do `REJECTED` nada reabre.

## 6. Catálogo: concorrência [spec], os 8 cenários

Processos reais, **≥ 3 instâncias** com todos os papéis, `Set(pid).size == N`, e o invariante final no `afterEach`. Valores da spec: 25,00 BRL, 1000,00, 100,00, 80,00.

- **C-1 Mesma aposta 50 vezes em paralelo → um único débito.** Wallet com 1000,00; `BET` de 25,00 com a chave `provider-a:transaction-123`; 50 requisições espalhadas pelas 3 instâncias. Então: exatamente 1 resposta 201 e 49 respostas 200 com `idempotentReplay:true`; 1 só `transactionId`; saldo `975.00`; versão 2; 1 lançamento `DEBIT`; 1 conjunto de eventos na outbox. Variante SQS: 50 mensagens com o mesmo `messageId` (dedup id do SQS diferente em cada uma), 1 efeito, DLQ vazia, fila drenada. Variante mista HTTP + SQS com a mesma chave.
- **C-2 Cenário obrigatório da §8.** Wallet com 100,00 BRL; duas apostas de 80,00 simultâneas, uma por instância, repetido em 20 rodadas. Então: exatamente uma `PROCESSED` (201) e outra `REJECTED` (422, `INSUFFICIENT_FUNDS`); saldo `20.00`; **um** lançamento `DEBIT`; reenviar as duas não duplica o débito. Variante com valores iguais: 150 × 1,00 sobre 100,00 → 100 `PROCESSED`, 50 `REJECTED`, saldo `0.00`.
- **C-3 Wallets distintas em paralelo.** 20 wallets × 10 operações cada, espalhadas pelas instâncias, saldos finais exatos (cada uma 95,00 ou o valor calculado). Sem lock global: com a wallet A **presa por outra conexão** (`SELECT … FOR NO KEY UPDATE` aberto no teste), 5 operações na wallet B terminam em menos de 1,5 s.
- **C-4 ≥ 3 instâncias simultâneas.** 3 processos com `instanceId` distintos; mistura de HTTP, SQS, worker e publisher por todos; cada instância processou trabalho (métrica `wager_transactions_total` > 0 em cada uma); invariantes de todas as wallets; DLQ e fila vazias.
- **C-5 Worker morto depois do commit e antes do ack.** Instância com `FAULT_INJECTION=crash_after_commit_before_ack`: a mensagem commita, o processo se mata (`signalCode == "SIGKILL"` afirmado), a mensagem reaparece depois da visibilidade, uma 2ª instância a processa como replay. Então: 1 efeito, 1 linha de inbox, mensagem apagada, DLQ vazia, `idempotentReplay` contado.
- **C-6 Dois publishers sobre a mesma outbox.** 2 instâncias só com o papel `publisher`; 200 apostas em 20 wallets; um dos publishers recebe `SIGKILL` no meio de um lote (`crash_after_send_before_mark`). Então: o conjunto de `eventId` na fila de eventos é exatamente o esperado (cada um pelo menos uma vez, duplicatas toleradas e deduplicadas pelo teste); a ordem por wallet respeita `walletVersion` na primeira entrega; a outbox fica toda publicada; nenhum evento perdido.
- **C-7 `ROLLBACK` ou `REFUND` entregue antes da referência.** REFUND de `BET-1` inexistente → 202 `PENDING_REFERENCE` e **um** evento `WagerTransactionPendingReference`; depois `BET-1` → o worker resolve o REFUND sem chamada manual, em segundos, mesmo com backoff de 30 s (o acordar); saldo volta ao inicial. Cadeia ao contrário. Expiração com TTL curto → `REJECTED/REFERENCE_NOT_FOUND` e evento `Rejected`. **`REFUND ∥ ROLLBACK` concorrentes na mesma BET: exatamente um `PROCESSED`**; `BET → REFUND → ROLLBACK(BET)` = 422 com saldo intacto.
- **C-8 Reinício do serviço com consistência final.** Carga contínua (HTTP e SQS) por 3 instâncias; `SIGKILL` em uma delas, reinício, depois `SIGTERM` gracioso (sai 0) e reinício das 3. Depois da quiescência: invariantes de todas as wallets; **todo pedido que recebeu 2xx tem exatamente um efeito** (o teste mantém o seu próprio registro dos desfechos); todos os eventos publicados; filas e DLQ vazias; um replay de pedidos antigos, depois de reiniciar tudo, devolve o estado gravado (idempotência não é memória).

## 7. Catálogo: queda e caos [nosso, DESIGN 6.9]

Proxy TCP entre o app e o PG e entre o app e o SQS; tempos reduzidos por env. Sempre afirmar: zero DLQ, volta **sem reiniciar o app**, `saldo == Σ ledger`, nenhum evento perdido, duplicata inofensiva.

- **X-1 PG parado (`drop`).** Com carga HTTP e SQS: POST de aposta dá 503 com `Retry-After: 1` e nunca 500; `ready` 503; `live` 200; o consumer para de receber (fila mantém as mensagens, DLQ vazia, `circuit_breaker_open == 1`); na volta tudo é processado uma vez só. Caso: 20 apostas de 1,00 sobre 100,00, latência de 15 ms, queda no meio, saldo parado durante a queda, saldo final 80,00 com 20 débitos distintos.
- **X-2 PG congelado (`blackhole`).** 503 em menos de `STATEMENT_TIMEOUT_MS` mais margem (menos de 8 s); o timeout de handler dispara a sonda e o circuito abre mesmo sem erro de conexão; DLQ vazia; volta ao liberar.
- **X-3 SQS cortado** por 10 s (60 s em produção) com 100 apostas HTTP em 3 processos: todas `PROCESSED`, o backlog da outbox cresce e `outbox_lag_seconds` sobe, o p99 do HTTP não degrada, `ready` 503; na volta toda a outbox sai com os mesmos `eventId`.
- **X-4 Os dois fora e a volta em ordens diferentes** (PG primeiro, SQS primeiro, juntos): o processo segue vivo, sem fila em memória sem limite, volta sozinho.
- **X-5 Pool.** Pool de 2; 6 backends mortos no meio da transação com `pg_terminate_backend`; o pool volta a servir em 3 s; pool esgotado vira 503, nunca trava; cliente **ocioso** morto não derruba o processo (E6).
- **X-6 Shutdown.** `SIGTERM` com mensagens em andamento: sai 0 dentro do prazo, sem perda (commitada e confirmada, ou devolvida com visibilidade 0); com handler travado, sai 1 em menos de 3,5 s.
- **X-7 TTL depois de queda.** Pendente criada; queda maior que o TTL (escalado) com a referência esperando na fila; na volta a referência chega e o dependente vira `PROCESSED`, não `REJECTED` (carência).
- **X-8 Sentinelas do emulador.** O bloqueio de grupo FIFO e o `MessageGroupId` de 129 caracteres: o teste falha se a versão da imagem mudar a semântica.

## 8. Catálogo: adicionais [nosso]

- **A-1** varredura: nenhum `number` em caminho de dinheiro, nenhum `FOR UPDATE` sem `SKIP LOCKED` em `src/`, o domínio não importa ORM nem Nest.
- **A-2** meta: os testes de integração, concorrência e caos não importam biblioteca de mock para `pg` nem para o SDK do SQS (exceção documentada: I-4.3); nenhum teste termina cedo sem asserção; todo gancho declarado tem teste que o aciona.
- **A-3** deadlock do `FOR KEY SHARE`: duas transações inserem antes de qualquer lock e ambas terminam, sem retry na camada de transação; log de SQL prova `lock < INSERT`; replay HTTP sem `for update` nem `insert`.
- **A-4** vencedor aberto: com o vencedor sem commit, o duplicado espera e vira replay; com rollback do vencedor, o duplicado vence.
- **A-5** 10 casos de bug (reversão dupla, mesma chave em dois providers, erro de negócio via SQS deixa rastro, ordem do lote, broker lento não segura conexão, pendente tem worker, outbox ponta a ponta, exaustão grava DLQ, `UniqueViolation` esgotada vira 503, `LOSS` com valor).
- **A-6** mutação (`bun run test:mutation`): catálogo `{id, file, old, new, desc}` com restauração em `finally` e `count(old) == 1`, rodando a suíte de integração e concorrência; cada mutação quebra pelo menos um teste.
- **A-7** gancho de falha: o boot falha com `FAULT_INJECTION` fora de `NODE_ENV=test`; processo filho real sai com o código esperado.
- **A-8** guarda de ambiente: recusa URL, banco e porta errados e `MIKRO_ORM_*`.

## 9. Teste de carga (`bun run test:load`) [spec: diferencial]

**Objetivo.** Medir o sistema com honestidade e provar que a correção resiste à carga. A spec: "registre ambiente, metodologia, throughput, p50/p95/p99, taxa de erro, conflitos de concorrência e outbox lag. Não há meta de RPS: a qualidade do experimento e a honestidade da análise pesam mais que o número bruto."

- **Comando e perfis.** `bun run test:load` (perfil `full`, ≈ 12 min) e `bun run test:load -- --profile smoke` (≤ 60 s, para CI, valida o gerador). Saídas: `docs/LOAD-TEST.md` (relatório) e `load-results/<data>.json`.
- **Sistema sob teste.** 3 instâncias reais do app (processos), PG e LocalStack em containers. O perfil `full` usa PG com `fsync=on` e `synchronous_commit=on` (durabilidade real; o commit é o teto da wallet quente). Opcional, rotulado à parte: `synchronous_commit=off`.
- **Gerador.** Script Bun com `fetch` e conexões persistentes. **Aberto** (taxa de chegada constante, latência medida a partir do instante _planejado_ do envio, para não esconder fila: omissão coordenada) e **fechado** (N usuários concorrentes), cada fase diz qual. Histograma próprio para p50, p95, p99, p99,9 e máximo.
- **Fases** (cada uma com aquecimento de 10 s, regime de 60 s e esfriamento de 5 s no `full`):
  1. **L-1 muitas wallets** (200 wallets): mix 60% `BET`, 25% `WIN`, 10% `LOSS`, 5% reversões de apostas próprias; fechado em 8, 32 e 128 usuários, e aberto a 60% e 80% da saturação encontrada.
  2. **L-2 wallet quente**: todo o tráfego em 1 wallet (e uma variante com 90%); fechado com 24 usuários. Reporta o teto, `wallet_lock_wait_seconds` e 503.
  3. **L-3 rajada de duplicatas**: rajadas de 50 e 200 requisições idênticas por segundo, em várias chaves e numa chave quente; latência do replay contra a da aposta nova; um efeito por chave.
  4. **L-4 mix com replays e conflitos**: 10% de replays, 5% de mesma chave com payload diferente (409 esperado).
  5. **L-5 caminho SQS**: 3.000 mensagens na fila de comandos; tempo para drenar, mensagens por segundo, DLQ zero.
  6. **L-6 outbox**: durante as fases 1 a 5 amostra `outbox_lag_seconds` e pendentes a cada 1 s; depois da carga mede o tempo de drenar, com 1 e com 3 publishers.
  7. **L-7 queda do SQS**: corte de 60 s com HTTP aberto a 50% da saturação: p99 do HTTP estável, backlog cresce, drena na volta; reporta o tempo de recuperação.
  8. **L-8 PG pausado 10 s** (opcional): 503 com `Retry-After`, zero outros 5xx, tempo de recuperação.
- **Classificação dos desfechos.** `ok` (2xx), `business` (422; é resultado válido, não erro), `conflict` (409 só onde esperado), `backpressure` (503, contado à parte), `error` (outros 5xx, timeout, conexão). A taxa de erro conta só `error`; 503 e 422 aparecem em colunas próprias.
- **Métricas.** Cliente: vazão de `ok`, p50/p95/p99/p99,9/máx, contagem por status. Servidor, raspadas de `/metrics` a cada 1 s: `wallet_lock_wait_seconds`, `wallet_lock_timeouts_total`, `retries_total`, `idempotent_replays_total`, `dlq_messages_total`, `outbox_lag_seconds`, `outbox_pending_total`, `circuit_breaker_open`. Banco: `pg_stat_activity` (sessões `idle in transaction`) e `pg_stat_database` (`deadlocks`, `xact_commit`).
- **Correção sob carga (o que dá honestidade).** Ao fim, `reconcileRun` compara o **registro do cliente** com o banco: para cada wallet, `saldo == inicial + Σ(efeitos dos transactionIds distintos que vieram PROCESSED)`; replays (`idempotentReplay:true`) não contam efeito; o ledger bate com o saldo; nenhuma chave com mais de uma transação; conservação do total de dinheiro; todos os eventos esperados publicados. **Divergência → código de saída 1** e o relatório marca a execução como inválida.
- **Relatório.** Gerado em Markdown e JSON: ambiente (CPU, memória, SO, versões de Bun, Docker, PG e LocalStack, parâmetros do PG como `fsync` e `synchronous_commit`, tamanho dos pools, número de instâncias, SHA do git), metodologia, parâmetros por fase, uma tabela por fase (vazão, p50/p95/p99, erro, 503, 422, conflitos de lock, lag máximo da outbox), resultado da reconciliação, e a seção fixa **"o que não se pode concluir"**: gerador e sistema na mesma máquina e em loopback; LocalStack não é SQS real; duração curta; laço fechado nas fases que o dizem; picos são amostras, o ack HTTP não mede o consumidor; sem comparação com outro hardware.
- **Auto-validação do gerador** (o gerador também é código e tem testes, contra um `stub-server` com distribuição de latência conhecida): percentis exatos; o agendador aberto mede a latência a partir do instante planejado (com um stub que trava 500 ms, o p99 aberto ≥ 500 ms e o fechado não); classificação dos desfechos; reconciliação detecta saldo, duplicata e efeito perdido injetados; execução sem nenhuma resposta ok não divide por zero; o relatório sai completo; `smoke` termina em ≤ 60 s.

## 10. Critérios de aceite por plano

- **Plano 1 (este):** infraestrutura de teste verde com um app de fixture; os 8 cenários C-x e os X-x escritos, **pulados** por capacidade, e vermelhos quando as capacidades forem ligadas sem o app; o gerador de carga verde contra o stub e o `smoke`.
- **Plano 2 (schema):** liga `schema`: I-1.x, A-3 parte SQL.
- **Plano 3 (domínio):** U-x.
- **Plano 4 (use case e HTTP):** liga `submit`, `queries`, `reconcile`, `health`, `metrics`: C-1 a C-3, I-2, I-7, A-4.
- **Plano 5 (consumer):** liga `consumer`, `fault-hooks`: C-5, I-3, I-5, X-1, X-2, X-6.
- **Plano 6 (outbox):** liga `outbox`: C-6, I-4, X-3.
- **Plano 7 (worker):** liga `worker`: C-7, I-8, X-7.
- **Plano 8 (fechamento):** liga `pool`, C-4 e C-8 completos, X-4, X-5, X-8, A-x, mutação, carga completa, docs; nenhum pulado.

## 11. Riscos de teste instável e mitigação

- Processo alheio na porta → o boot só vale com o `instanceId` e o `pid` certos.
- LocalStack saudável antes das filas existirem → espera pelo `/_localstack/init/ready` e criação de filas com nova tentativa.
- Resíduo entre suítes (eventos de uma execução publicados por outra) → banco por suíte, fila por execução, prefixo único.
- Tempo real → tempos do app reduzidos por env, `pollUntil` com prazo, relógio injetado nos unitários.
- Emulador com semântica diferente (LocalStack 4.4 ignora o bloqueio de grupo FIFO; MiniStack aceita group id de 129 caracteres) → sentinelas X-8 e o consumer correto mesmo assim.
- Docker ausente → mensagem clara e saída com código distinto, nunca "passou".
