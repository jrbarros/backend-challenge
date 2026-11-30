# Distributed Wagering Processor

Um serviço de carteira para provedores de jogos. Ele recebe transações (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) por HTTP e por uma fila SQS FIFO, aplica cada uma à sua carteira exatamente uma vez, mantém um ledger que só recebe inserções e publica o que aconteceu por uma outbox transacional. É correto com qualquer número de instâncias: nada do que ele garante mora na memória de um processo.

É uma solução do desafio de backend da Jungle Gaming, cujo enunciado está em `docs/CHALLENGE.md`. Este arquivo é o guia para instalar, subir, conferir e testar o serviço. Os motivos de ele ser construído como é estão nos documentos listados no fim.

Stack: Bun 1.4, TypeScript (modo estrito), NestJS, PostgreSQL 19, MikroORM 6, SQS (LocalStack), Docker Compose.

## O que foi medido

O teste de carga faz parte do repositório: `bun run test:load` contra três processos desta máquina, e `bun run test:load:containers` com tudo em contêineres. O relatório em `docs/LOAD-TEST.md` é do primeiro: onze fases de carga, a fila cortada e o banco pausado enquanto chegam requisições, e no fim o banco comparado com o que cada cliente recebeu como resposta.

| O quê                          | Resultado                                                                                                                                                                                                       |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Correção sob carga             | 1.512 carteiras comparadas com as respostas que seus clientes receberam: nenhuma divergiu. 764 requisições terminaram em 503 ou em conexão cortada; reenviadas com a mesma chave, cada uma foi aplicada uma vez |
| Muitas carteiras, laço fechado | 740, 804 e 787 requisições por segundo com 8, 32 e 128 usuários; p99 de 25, 132 e 488 ms                                                                                                                        |
| Muitas carteiras, laço aberto  | a 482 requisições por segundo, p50 de 21 ms e p99 de 1.047 ms; a 643, p50 de 612 ms e p99 de 1.780 ms, o que já é mais do que o serviço atende sem fila                                                         |
| Uma carteira quente            | 255 requisições por segundo, p99 de 158 ms                                                                                                                                                                      |
| Comandos pela fila             | 3.000 mensagens aplicadas em 21,7 s                                                                                                                                                                             |

São números de um notebook, no commit `4847834`: três instâncias, o gerador na mesma máquina, fila emulada e `fsync` desligado. O enunciado não define meta para eles. O relatório diz como cada um foi medido e o que nenhum deles mostra.

Duas mudanças vieram depois desse relatório, as duas para que uma transação financeira vá menos vezes ao banco:

- **Os eventos de uma operação são gravados juntos.** Os dois eventos vão num único `INSERT`, e o publisher marca várias chamadas entregues com uma só instrução (`docs/adr/0012-batched-writes-and-database-admission.md`).
- **As escritas finais de uma transação aplicada são uma instrução só.** O estado final da transação, o lançamento no ledger, a carteira, os dois eventos e o aviso a quem esperava por ela vão ao banco numa chamada: uma aposta nova faz sete chamadas ao driver, onde fazia onze. Cada escrita continua tendo conferido, antes do commit, o número de linhas que precisa afetar (`docs/adr/0013-grouped-financial-finalization.md`).

Medida com uma instância que só atende HTTP, a segunda mudança levou a mediana de 1.546 para 1.682 requisições por segundo (duas execuções de 30 s de cada versão: o bastante para ver as sete chamadas, não para fixar o tamanho do ganho). A primeira veio junto com um limite para o que pode esperar pelo banco: a 800 requisições por segundo em laço aberto, o p99 das requisições aceitas caiu de 5,3 s para 272 ms, e 1.401 requisições em 45 s receberam 503 `SERVICE_BUSY` em vez de esperar. Nenhuma das duas mostrou aumentar o que três instâncias atendem no pico. `docs/PERFORMANCE-BATCHING.md` tem as tabelas, as variantes rejeitadas e os limites da medição.

## Instalar e subir

### 1. O que é preciso

- **Docker com Compose**: Docker Desktop no macOS e no Windows, Docker Engine com o plugin compose no Linux. O serviço, o PostgreSQL e o emulador da fila rodam todos em contêineres.
- **Bun 1.4**, só para os testes e os scripts deste repositório. O serviço em si não precisa de nada instalado: roda na própria imagem.
- As portas 8080 a 8099 e 4566 livres na máquina, ou outras definidas no passo 2.

### 2. Definir as duas senhas

```sh
cp .env.example .env        # o .env não é commitado
```

O `.env` guarda a senha do dono do banco, que roda as migrações e mais nada, e a senha de `wagering_app`, a role com que o serviço se conecta. Os valores do exemplo servem para uma máquina local. O mesmo arquivo aceita `APP_PORTS` (uma faixa; `8080-8099` quando não é definida) e `LOCALSTACK_PORT` (4566), para uma máquina em que essas portas estão ocupadas.

### 3. Subir a pilha

```sh
docker compose up -d --build --scale app=3 --wait      # Postgres, LocalStack com as filas, as migrações, três réplicas
docker compose ps                                      # cada réplica tem uma porta própria, de 8080 em diante
```

Isso constrói a imagem do serviço e sobe o PostgreSQL 19 e o LocalStack com as três filas, depois as migrações, depois três réplicas do serviço. As migrações rodam uma vez, como o dono do banco, antes de qualquer réplica subir; as réplicas se conectam como `wagering_app`, uma role que não consegue alterar o ledger. O `--wait` retorna quando todos os contêineres estão saudáveis. Subir a pilha de novo não migra nada.

### 4. Conferir que está no ar

```sh
curl -s localhost:8080/health/live       # 200 {"status":"ok","instanceId":"...","pid":...}: o processo está vivo
curl -s localhost:8080/health/ready      # 200 quando o PostgreSQL, as filas e o disjuntor estão bem; 503 com as checagens quando não
```

A conferência inteira num comando:

```sh
bun install
bun scripts/compose-smoke.ts
```

O `bun scripts/compose-smoke.ts` sobe a pilha do zero num projeto próprio, em portas que encontra livres, e por isso não mexe na do passo 3. Ele confere que as três réplicas se comportam como um serviço só (uma aposta enviada às três ao mesmo tempo é aplicada uma vez, um comando da fila é aplicado, os eventos chegam à fila de eventos) e remove tudo.

### 5. Parar

```sh
docker compose down         # para e mantém os dados
docker compose down -v      # para e joga os dados fora
```

### Se não subir

- **Uma porta está ocupada.** Defina `APP_PORTS` ou `LOCALSTACK_PORT` no `.env` e suba de novo.
- **A senha de `wagering_app` foi trocada depois da primeira subida.** A role recebe a senha quando roda a migração que a cria. Troque com `ALTER ROLE wagering_app PASSWORD '...'` como o dono, ou jogue os dados fora com `docker compose down -v`.
- **O PostgreSQL recusa o diretório de dados.** O banco é PostgreSQL 19. Um volume deixado por uma versão anterior desta pilha, que usava PostgreSQL 16, impede a subida: a partir da 18 a imagem guarda os dados num diretório da própria versão principal e recusa os arquivos de outra. `docker compose down -v` remove esse volume, com o que ele tem.

## A API

Todos os exemplos supõem uma réplica na porta 8080. Uma transação submetida leva um `Idempotency-Key`; enviá-la de novo devolve o resultado gravado e não muda nada. Abrir uma carteira não leva chave: uma segunda carteira para o mesmo jogador e a mesma moeda é recusada.

```sh
# uma carteira com 1000.00 BRL
curl -s -X POST localhost:8080/wallets -H 'content-type: application/json' \
  -d '{"playerId":"0193b2c4-7d1e-7c3a-9f00-000000000001","initialBalance":{"amount":"1000.00","currency":"BRL"}}'
# 201 {"id":"<walletId>","playerId":"0193b2c4-...","balance":{"amount":"1000.00","currency":"BRL"},"version":1}

# uma aposta de 25.00
curl -s -X POST localhost:8080/wagering/transactions -H 'content-type: application/json' \
  -H 'idempotency-key: provider-a:transaction-123' \
  -d '{"providerId":"provider-a","externalTransactionId":"transaction-123","playerId":"0193b2c4-7d1e-7c3a-9f00-000000000001",
       "walletId":"<walletId>","roundId":"round-987","gameId":"fortune-chimp","kind":"BET","money":{"amount":"25.00","currency":"BRL"}}'
# 201 {"transactionId":"<id>","status":"PROCESSED","balance":{"amount":"975.00","currency":"BRL"},"idempotentReplay":false}
# a mesma requisição de novo: 200, o mesmo corpo com "idempotentReplay":true
```

| Requisição                                                                | O que responde                                                                                                                                                                            |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /wallets`                                                           | 201 com a carteira; 409 `WALLET_ALREADY_EXISTS` para o mesmo jogador e a mesma moeda                                                                                                      |
| `GET /wallets/:id`                                                        | a carteira: id, jogador, saldo, versão                                                                                                                                                    |
| `GET /wallets/:id/ledger?limit=50&cursor=...`                             | os lançamentos da carteira, do mais novo para o mais antigo, de 1 a 200 por página, com `nextCursor` enquanto houver mais                                                                 |
| `POST /wagering/transactions`                                             | 201 `PROCESSED` (200 num replay); 422 `REJECTED` com um `failureCode`; 202 `PENDING_REFERENCE` quando aquilo a que ela se refere ainda não chegou; 409 em chave ou id externo conflitante |
| `GET /wagering/transactions/:id`                                          | uma transação pelo id                                                                                                                                                                     |
| `GET /providers/:providerId/wagering/transactions/:externalTransactionId` | uma transação pelo id que o provedor deu a ela                                                                                                                                            |
| `POST /wallets/:id/reconciliation`                                        | recalcula a carteira a partir do ledger: `storedBalance`, `calculatedBalance`, `difference`, `consistent`, `checkedEntries`; nunca corrige                                                |
| `GET /health/live`                                                        | 200 com o id da instância; não depende de nada                                                                                                                                            |
| `GET /health/ready`                                                       | 200, ou 503 com as checagens (PostgreSQL, o disjuntor, as filas dos papéis que a instância exerce)                                                                                        |
| `GET /metrics`                                                            | métricas Prometheus da instância                                                                                                                                                          |

Um erro é `application/problem+json`, com um `errorCode` estável, o `correlationId` e `retryable`; um 503 leva `Retry-After`. Os códigos estão listados em `docs/ARCHITECTURE.md`.

Um comando enviado à fila é o mesmo corpo dentro de um envelope, com a chave de idempotência em `data`:

```json
{
  "messageId": "msg-1",
  "type": "WagerTransactionRequested",
  "occurredAt": "2026-01-01T00:00:00.000Z",
  "data": {
    "idempotencyKey": "provider-a:transaction-124",
    "providerId": "provider-a",
    "externalTransactionId": "transaction-124",
    "...": "os campos do corpo HTTP"
  }
}
```

As filas são `wager-transactions.fifo` (comandos, com `MessageGroupId` igual ao id da carteira), `wager-transactions-dlq.fifo` e `wager-events.fifo`. Quem as cria é `docker/localstack/init-queues.sh`.

A autenticação não está implementada: o serviço deve rodar atrás de algo que autentique (`docs/adr/0010-auth-port.md`).

## Rodar os testes

Os testes rodam contra um PostgreSQL de verdade e um emulador de SQS de verdade, em contêineres próprios (portas diferentes das da pilha acima, então as duas podem estar no ar).

```sh
bun install
bun run infra:up        # Postgres na 55432 e LocalStack na 14566 (docker-compose.test.yml)
bun run test            # a suíte inteira, em suas duas etapas
bun run infra:down      # remove os contêineres de teste e os dados deles
```

| Comando                                  | O que roda                                                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run test`                           | tudo: `bun test`, e depois `bun run test:inproc`                                                                                                        |
| `bun run test:inproc`                    | os arquivos chamados `*.inproc.ts`, num processo próprio (ver abaixo)                                                                                   |
| `bun run test:all`                       | a suíte inteira com todas as capacidades ligadas, e um veredito que falha com um teste pulado assim como com um teste que falhou                        |
| `bun run test:unit`                      | os testes das ferramentas de teste e da ferramenta de carga                                                                                             |
| `bun run test:integration`               | `test/integration`: schema, caso de uso, HTTP, consumer, outbox, worker                                                                                 |
| `bun run test:concurrency`               | `test/concurrency`: os oito cenários do desafio, contra três processos                                                                                  |
| `bun run test:chaos`                     | `test/chaos`: PostgreSQL e SQS cortados, congelados e de volta, o pool, o encerramento                                                                  |
| `bun run test:load`                      | o teste de carga contra três processos desta máquina (`-- --profile smoke` para um curto), com proxies TCP na frente do PostgreSQL e do SQS             |
| `bun run test:load:containers`           | o teste de carga com o serviço, o PostgreSQL, a fila e o gerador em contêineres numa rede Docker (`docker-compose.load.yml`); grava `docs/LOAD-TEST.md` |
| `bun run test:mutation`                  | diz que não existe catálogo de mutações para a aplicação, e encerra com código 1                                                                        |
| `bun run mutate`                         | o executor de mutações (`bun run mutate <catalog.json> <test paths>`); o único catálogo é o das ferramentas de teste                                    |
| `bun run typecheck`                      | `tsc --noEmit`, estrito                                                                                                                                 |
| `bun run check:domain`                   | o domínio não importa framework, ORM, driver nem SDK                                                                                                    |
| `bun run migrate`                        | o executor de migrações: `bun run migrate up`, `bun run migrate down [n\|all]`, com o `DATABASE_URL` do dono                                            |
| `bun run infra:up`, `bun run infra:down` | os contêineres de que os testes precisam                                                                                                                |

Três coisas para saber:

- **`bun test` sozinho não é a suíte inteira.** Os três arquivos chamados `*.inproc.ts` sobem um consumidor de fila dentro do processo de teste. Depois que um deles roda, esse processo deixa de reaproveitar as conexões HTTP (observado com o Bun 1.3.5; a causa não foi encontrada), e os testes que abrem muitas conexões depois ficam sem portas locais. Por isso esses arquivos rodam num processo próprio: `bun run test` faz as duas etapas.
- **Capacidades.** Um teste diz do que precisa no serviço (`needs('consumer', 'outbox')`), e `CAPS` em `.env.test` diz o que existe; `CAPS=all` é o estado do repositório. Um teste cuja capacidade está desligada é pulado e contado, nunca aprovado vazio. Foi assim que a suíte foi escrita antes do serviço e ligada à medida que ele era construído.
- **Uma rajada contra um único processo local.** No macOS um processo recusa ou derruba conexões quando mais de umas 128 são abertas no mesmo instante (a fila de accept do kernel). Um cliente que faz isso contra uma única réplica local vê `ECONNRESET` ou conexão recusada, com a réplica viva e sem nada no log.

Toda carteira que um spec abre é conferida quando o spec termina, seja qual for o assunto dele: o saldo é a soma do ledger e as versões não têm buraco (`test/support/preload.ts`).

## Rodar o teste de carga

```sh
bun run test:load -- --profile smoke      # uma execução curta contra três processos desta máquina
bun run test:load                         # o perfil completo: onze fases, cerca de vinte minutos
bun run test:load:containers              # o perfil completo com o serviço, o PostgreSQL, a fila e o gerador em contêineres
```

Cada um grava seu relatório em `docs/LOAD-TEST.md` (`--out` indica outro arquivo) e guarda os resultados brutos em `load-results/`. Uma execução cuja reconciliação encontra uma carteira diferente do que o cliente recebeu é inválida, e o relatório diz isso.

`bun run test:load:containers` constrói a imagem do serviço e a do gerador, sobe tudo como um projeto compose próprio (`wagering-load`), roda a carga dentro da rede dele e o remove. No macOS e no Windows o Docker roda numa máquina virtual, e um processo do host que fala com um contêiner paga esse caminho a cada instrução, mais do que o banco custa: uma execução com o serviço no host mede principalmente isso. O gerador recebe o socket do Docker (o controle de todos os contêineres da máquina) para tirar a fila da rede e pausar o PostgreSQL nas duas fases de queda; nada desse arquivo serve para produção. Uma execução de carga mantém o Mac acordado enquanto dura (`caffeinate`), porque um notebook na bateria dorme no meio de vinte minutos sem ninguém por perto; uma execução que foi interrompida mesmo assim (tampa fechada) é reportada como inválida, com o tempo que ficou parada.

Uma carga por vez na máquina, e nenhuma suíte de testes enquanto ela roda: uma seria medida dentro da outra.

## Configuração

Tudo é variável de ambiente, lida e conferida uma vez na subida: um valor errado interrompe o boot com uma mensagem que diz o nome da variável. Os padrões são os valores com que o serviço é entregue. A tabela é gerada a partir do próprio código de configuração (`bun scripts/env-table.ts --write`), por isso está em inglês.

<!-- env:start -->

| Variable                         | Default                              | What it is                                                                                             |
| -------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`                       | required                             | `development`, `test` or `production`                                                                  |
| `DATABASE_URL`                   | required                             | the PostgreSQL URL of the runtime role (`wagering_app`), never of the owner                            |
| `APP_ROLES`                      | `http,consumer,publisher,worker`     | the roles this instance plays                                                                          |
| `PORT`                           | 3000                                 | the HTTP port                                                                                          |
| `INSTANCE_ID`                    | the host name                        | the name of the instance in its logs and in `/health/live`                                             |
| `SQS_COMMAND_QUEUE_URL`          | required by `consumer`               | the FIFO queue of commands                                                                             |
| `SQS_DLQ_URL`                    | required by `consumer`               | the dead letter queue of the commands                                                                  |
| `SQS_EVENTS_QUEUE_URL`           | required by `publisher`              | the FIFO queue of events; it must not be the commands queue                                            |
| `AWS_ENDPOINT_URL`               | none (AWS)                           | the SQS endpoint, for an emulator                                                                      |
| `AWS_REGION`                     | `us-east-1`                          | the region of the queues                                                                               |
| `LOG_LEVEL`                      | `info`                               | one of `fatal`, `error`, `warn`, `info`, `debug`, `trace`, `silent`                                    |
| `FAULT_INJECTION`                | none                                 | a failure hook for the tests; the boot refuses it unless `NODE_ENV` is `test`                          |
| `PENDING_TTL_MS`                 | 3600000                              | how long a transaction waits for its reference before it is rejected                                   |
| `PENDING_BACKOFF_BASE_MS`        | 1000                                 | the first wait between two looks at a waiting transaction; it doubles with each look                   |
| `PENDING_BACKOFF_CAP_MS`         | 300000                               | the longest wait between two looks                                                                     |
| `PENDING_POLL_MS`                | 1000                                 | how often the worker asks for the waiting transactions that are due                                    |
| `RECOVERY_GRACE_MS`              | 600000                               | what a deadline gets, at least, after the database was out                                             |
| `OUTBOX_LEASE_MS`                | 30000                                | how long a publisher holds the events it claimed                                                       |
| `OUTBOX_POLL_MS`                 | 200                                  | how often an idle publisher looks for events                                                           |
| `SQS_VISIBILITY_TIMEOUT_S`       | 30                                   | the visibility timeout a message gets when its turn to be handled comes                                |
| `SQS_LONG_POLL_S`                | 20                                   | how long a receive waits for messages (never more than half the shutdown grace)                        |
| `HANDLER_TIMEOUT_MS`             | 15000                                | the time a message has to be handled before it is given back                                           |
| `BREAKER_COOLDOWN_MIN_MS`        | 1000                                 | the first wait before the breaker probes the database; it doubles with each failed probe               |
| `BREAKER_COOLDOWN_MAX_MS`        | 30000                                | the longest wait between two probes                                                                    |
| `LOCK_TIMEOUT_MS`                | 2000                                 | how long a transaction waits for a row lock (then 503 `LOCK_TIMEOUT`)                                  |
| `STATEMENT_TIMEOUT_MS`           | 5000                                 | the time limit of one statement, on the server                                                         |
| `IDLE_IN_TRANSACTION_TIMEOUT_MS` | 15000                                | how long the server keeps a transaction that says nothing                                              |
| `DB_POOL_MAX`                    | 10                                   | connections of one instance                                                                            |
| `DB_ACQUIRE_TIMEOUT_MS`          | 3000                                 | how long a request waits for a connection of the pool (then 503 `DEPENDENCY_UNAVAILABLE`)              |
| `DB_QUEUE_MAX`                   | 64                                   | operations that may wait for the main database pool in one instance                                    |
| `DB_QUEUE_WAIT_MS`               | 100                                  | maximum wait before entering the main database pool (then 503 SERVICE_BUSY; does not open the breaker) |
| `OUTBOX_DB_POOL_MAX`             | 3                                    | connections the publisher of one instance has of its own, apart from the pool of the requests          |
| `WALLET_MAX_IN_FLIGHT`           | 1                                    | transactions of one wallet that run at the same time in one instance                                   |
| `WALLET_MAX_QUEUE`               | 200                                  | requests of one wallet that may wait their turn in one instance                                        |
| `WALLET_MAX_WAIT_MS`             | 5000                                 | how long a request waits its turn (then 503 `WALLET_BUSY`)                                             |
| `MESSAGE_MAX_FAILURES`           | 8                                    | failures of its own a message may have before it goes to the dead letters                              |
| `CONSUMER_CONCURRENCY`           | 10                                   | receive loops of the consumer in one instance                                                          |
| `SHUTDOWN_GRACE_MS`              | 20000                                | the time a stopping instance has before it exits 1                                                     |
| `HTTP_KEEP_ALIVE_TIMEOUT_MS`     | 65000                                | how long an idle HTTP connection is kept: longer than the load balancer in front keeps its own         |
| `OUTBOX_CLAIM_BATCH`             | 100                                  | events a publisher claims at once                                                                      |
| `OUTBOX_BATCH_PER_AGGREGATE`     | 10                                   | events of one wallet in one `SendMessageBatch` (SQS takes ten)                                         |
| `OUTBOX_PARALLELISM`             | 5                                    | calls of `SendMessageBatch` at the same time                                                           |
| `OUTBOX_RETENTION_HOURS`         | 72                                   | how long a published event is kept                                                                     |
| `INBOX_RETENTION_DAYS`           | 7                                    | how long an inbox row and a failure count are kept                                                     |
| `PURGE_INTERVAL_MS`              | 60000                                | the time between two purges of old rows                                                                |
| `PENDING_LEASE_MS`               | 30000                                | how long a worker holds a waiting transaction it claimed                                               |
| `PENDING_BATCH`                  | 20                                   | waiting transactions a worker claims at once                                                           |
| `PENDING_CONCURRENCY`            | 4                                    | wallets a worker resolves at the same time                                                             |
| `OUTBOX_REQUEST_TIMEOUT_MS`      | a quarter of the lease, 5000 at most | the time limit of one call of the publisher to SQS                                                     |

<!-- env:end -->

O cliente SQS lê `AWS_ACCESS_KEY_ID` e `AWS_SECRET_ACCESS_KEY` como o SDK da AWS faz. O executor de migrações lê o `DATABASE_URL` do dono e `APP_DB_PASSWORD`, a senha que ele dá à role de execução.

## Organização do código

```
src/bootstrap           a raiz de composição, o módulo Nest, o encerramento
src/config              o ambiente, conferido uma vez
src/database            o pool e a transação, as migrações e seu executor, o disjuntor
src/modules/wallet      a carteira e seu ledger: domínio, repositórios, consultas, reconciliação, HTTP
src/modules/wagering    a transação: a decisão (pura), o caso de uso, o worker das transações em espera, HTTP
src/modules/messaging   o consumidor de comandos e sua fila de mensagens mortas, a inbox, a outbox e seu publisher
src/modules/observability   health, métricas
src/modules/auth        a porta e o guard que não recusa ninguém
src/shared              Money, o catálogo de erros, o logger, as políticas de retry
test/                   support (o harness), integration, concurrency, chaos, load, meta
```

## Sobrecarga e escritas agrupadas

O pool principal do banco admite no máximo `DB_POOL_MAX` operações ao mesmo tempo, somando o trabalho de HTTP, consumer e worker. Até `DB_QUEUE_MAX` operações podem esperar, por no máximo `DB_QUEUE_WAIT_MS`. Fila cheia ou prazo vencido respondem `503 SERVICE_BUSY` com `Retry-After: 1`; nenhuma operação adiada executa depois dessa recusa, e o disjuntor do banco continua fechado. Uma transação admitida mantém os timeouts de lock, de instrução e do driver que já tinha. O publisher tem um pool próprio, e as sondas de health usam conexões dedicadas.

`database_admission_active`, `database_admission_queued` e `database_admission_rejected_total` mostram a saturação antes do pool. Os eventos de uma mudança de saldo são inseridos juntos, na transação financeira. O publisher junta as chamadas ao SQS que terminam com até 5 ms de diferença, sem segurar as rápidas atrás de uma lenta; uma queda pode deixar até OUTBOX_PARALLELISM chamadas enviadas para serem entregues de novo. Veja `docs/adr/0012-batched-writes-and-database-admission.md`.

Resultados medidos, variantes rejeitadas e validação: `docs/PERFORMANCE-BATCHING.md`.

## Onde ler mais

- **O que foi decidido e por quê**: `docs/ARCHITECTURE.md`, com o código e o teste de cada decisão, as interpretações e as limitações.
- **Cada decisão em sua página**: `docs/adr/README.md`.
- **Que teste cobre que requisito**: `docs/TEST-MATRIX.md`.
- **O teste de carga e o que ele não mostra**: `docs/LOAD-TEST.md`.
- **As escritas agrupadas e o limite de espera, medidos**: `docs/PERFORMANCE-BATCHING.md`.

A arquitetura, as decisões e a matriz de testes estão em inglês; o relatório de carga e o de desempenho, em português.
