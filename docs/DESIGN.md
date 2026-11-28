# Desenho da solução: Distributed Wagering Processor (v1.1, 2026-11-28)

**Status:** v1.1: revisado por um agente de builder independente, que achou 4 contradições e 2 omissões, já corrigidas (marcadas "minha chamada" onde o autor deve conferir). Nada foi construído. Base: a spec (`docs/CHALLENGE.md`).
Legenda: **[N]** decisão nova nossa, que provamos por teste · **[E#]** experimento nosso (seção 12).
Escopo: abordagem A (seção 4).
O que mudou da v0: as mudanças de desenho estão nas seções 6.3, 6.4, 6.6, 6.7, 6.8, 6.9 e 6.10, e o que segue aberto, na seção 13.

## 1. Intenção e critério de sucesso

Entregar uma solução própria do desafio que tire a nota máxima. Isso significa:

1. o máximo na rubrica da §14 (correção 20, concorrência 20, idempotência 15, mensageria 15, modelagem 10, testes 10, observabilidade 5, docs 5) e nenhuma das 8 falhas eliminatórias;
2. cada decisão com motivo, alternativa rejeitada e prova automatizada, para o autor defender na apresentação;
3. documentação que só afirma o que existe.

## 2. Metas, não-metas, anti-metas

**Metas**

- Os 4 eixos de 70 pontos (correção financeira, concorrência, idempotência, mensageria) resolvidos no schema e provados por teste com processos reais.
- Funcionar com ≥3 instâncias, com PostgreSQL e SQS temporariamente fora, e com processo morto em qualquer ponto.
- `bun run test:load` com análise honesta (o único diferencial que a spec cita como pontuável).

**Não-metas**

- Ledger de partidas dobradas (opcional, §6.4).
- Keycloak real (autenticação vale 0 ponto, §2): fica porta, guard no-op e desenho OIDC documentado.
- OpenTelemetry e dashboard (opcionais, §12). Reversão parcial (fora de escopo, §7).

**Anti-metas** (falhar aqui é falhar mesmo com tudo funcionando)

- Doc que promete o que o código não tem.
- Teste que passa sem exercitar o caso, como o que retorna cedo (`if (res.status === 404) return;`).
- Teste que afirma só o saldo final. Sem `FOR UPDATE` o saldo pode não corromper só porque um unique barrou as escritas: afirmar também o erro e o estado.
- Otimização que troca garantia do banco por memória do processo.

## 3. Restrições

- Spec §4: Bun 1.x, TypeScript estrito, NestJS, PostgreSQL, SQS via LocalStack ou MiniStack, Docker Compose, migrations versionadas e reversíveis, MikroORM (preferencial) ou TypeORM. Justificar em `ARCHITECTURE.md` o ORM, o mapeamento de `Money` e a estratégia transacional.
- Imagem do emulador por tag e digest, nunca `latest`. LocalStack 4.4 ignora o bloqueio de grupo FIFO e MiniStack 1.5.33 aceita `MessageGroupId` de 129 caracteres: um teste-sentinela da semântica do emulador falha se a versão mudar, e nós validamos o tamanho do group id.
- Spec §5: sem `number` para dinheiro, sem cache como garantia de idempotência, sem confiar só no FIFO, sem publicar antes do commit, sem alterar o ledger, sem lock global, sem `read → calculate → update` sem controle, correto com múltiplas instâncias, **unicidade, imutabilidade e não-negatividade no schema**.
- Spec §3: entrega at-least-once; processo pode morrer antes ou depois do commit; PostgreSQL e SQS podem ficar temporariamente indisponíveis; invariantes globais: sem crédito ou débito duplicado, sem perder evento confirmado, sem saldo negativo.

## 4. Abordagens consideradas (escopo)

- **A (escolhida):** núcleo exigido pela spec, diferenciais de melhor evidência, suíte de prova e `test:load` honesto. Auth vira porta, guard no-op e desenho OIDC. Por quê: na rubrica da §14, 70 dos 100 pontos estão em correção financeira, concorrência, idempotência e mensageria; o que separa é prova, não funcionalidade extra.
- **B:** A mais partidas dobradas, Keycloak real e OpenTelemetry. Rejeitada: fora da tabela de 100 pontos, custo de vazão, mais superfície de bug, e risco de a doc ficar maior que o código.
- **C:** só o exigido. Rejeitada: perde o `test:load` e margem em concorrência e mensageria.

## 5. Visão geral

Uma imagem, um processo Bun/Nest por instância. Papéis ligados por `APP_ROLES` (`http`, `consumer`, `publisher`, `worker`), todos por padrão, para que 3 instâncias já exercitem consumers e publishers concorrentes. Ligar o worker no bootstrap é requisito, não opção: não basta definir o worker, ele tem de ser agendado.

```
HTTP POST ─┐                      ┌─> outbox ─> publishers ─> SQS eventos (FIFO)
           ├─> ProcessWager ─tx───┤
SQS msg  ──┘   (um use case)      ├─> wallets · wager_transactions · ledger · inbox
                                  └─> reagenda dependentes ─> worker PENDING_REFERENCE
```

Módulos: `wallet`, `wagering`, `messaging` (inbox, outbox, consumer, publisher), `observability`, `auth`, `database`, `shared`.
Domínio puro (sem ORM, sem Nest, imposto por `scripts/check-domain-purity.ts`); portas na aplicação; adaptadores na infraestrutura. HTTP e SQS chamam o mesmo use case `ProcessWagerTransaction`, com o mesmo schema Zod, fechado: campo desconhecido dá 400 (`.strict()`).

## 6. Decisões

### 6.1 Money

- **Decisão:** `Money` imutável com `bigint` em centavos (escala 2 fixa) e moeda `^[A-Z]{3}$`. Entrada só como string `^(0|[1-9]\d{0,15})\.\d{2}$`; `"25"`, `"25.5"` e número JSON dão 400 sem normalizar (normalizar daria duas formas do mesmo valor e hash divergente). Zero rejeitado em `BET`/`WIN`/`REFUND`/`ROLLBACK`; `LOSS` aceita valor ≥ 0 (carrega a aposta como informação, sem mover saldo; rejeitar `LOSS` com valor é bug).
- **Teto do saldo = capacidade da coluna** (`numeric(20,2)`): crédito que estoura vira `REJECTED/BALANCE_LIMIT_EXCEEDED` commitado, nunca 22003 nem 500. Teste: 20 `WIN` concorrentes de 100,00 junto ao teto, 9 cabem e 11 são rejeitados.
- **Persistência:** `numeric(20,2)` lido como string (`type: 'string'`) e convertido em `Money.fromStored`, sem `Type` decimal do ORM. A armadilha do `DecimalType` depende da versão (o MikroORM 7.2.5 já compara de forma exata em modo string com precisão acima de 15, lido numa cópia em `node_modules`), e não dependemos de nenhum dos dois comportamentos. Agregados com `::numeric(38,2)` (o `SUM` de wallet vazia devolve `"0"`). `CHECK` com guarda de NaN (`balance <> 'NaN'`), porque `numeric` aceita NaN e `CHECK (x > 0)` não o barra.
- **Por quê `bigint`:** exatidão sem dependência nem configuração de precisão. `decimal.js` tem precisão padrão 20, abaixo de `numeric(20,2)` com dígitos altos. O esqueleto do README tipa o campo privado como `Decimal`; trocar mexe só em `Money`. Documentar no `ARCHITECTURE.md`.
- **Prova:** unitários de entradas inválidas (NaN, Infinity, notação científica, vazio, mais de 2 casas, negativo, `\u0000`), conflito de moeda, `WIN` de 0,01 sobre saldo de 15+ dígitos inteiros persistindo e reconciliando, ida e volta de `9999999999999999.99`, teto concorrente.

### 6.2 Domínio e persistência

- **Domínio:** `Wallet`, `WagerTransaction`, `WalletLedgerEntry`, `InboxMessage`, `OutboxMessage` e `IntegrationEvent` (abstrata, uma subclasse por evento com `eventType` e `version` no tipo), conforme a spec. A regra de negócio é uma política pura `settleWager(wallet, tx, referência) → APPLY | NO_BALANCE_EFFECT | REJECT(code) | WAIT`. A direção do ledger de um `ROLLBACK` é o **inverso do lançamento da referência** (BET → crédito, WIN → débito, REFUND → débito); devolver crédito no `ROLLBACK` de `REFUND` criaria dinheiro.
- **Persistência (MikroORM):** `EntitySchema` sobre tipos de linha, nunca sobre classes de domínio, + mappers. `em.fork()` por operação com `allowGlobalContext:false`. Leitura travada com `refresh:true`. Linhas de dinheiro por escrita explícita (`em.insert`, SQL), sem identity map e sem flush implícito (linha gerenciada suja gera UPDATE que o trigger de imutabilidade aborta). Sem `version:true` (o ORM incrementa a cada flush; a regra é só quando o saldo muda): `UPDATE … WHERE version = ?` com `affectedRows === 1`. Repositórios usam sempre o `em` do callback; `em.getConnection().execute()` ignora a transação.
- **ORM, em árvore de decisão [E5]:** o MikroORM 7.2.x com Kysely vaza: `ROLLBACK` em conexão morta nunca devolve o cliente e o pool esgota. Ordem: **(1)** MikroORM v6 como ponto de partida, e a primeira tarefa do build é o teste de conexões mortas (6.9) nela. **(2)** Se a v6 vazar, o ORM fica na periferia (migrations, leituras, metadados) e o caminho do dinheiro roda numa `TransactionRunner` própria sobre um `pg.Pool` nosso (acquire, `BEGIN`, `COMMIT` ou `ROLLBACK` e `release` no `finally`, listener de `error` no pool), com repositórios em SQL explícito, que o desenho já exige. **(3)** TypeORM só se o MikroORM se mostrar inviável no Bun: a spec o aceita. **(4)** Sem ORM nenhum fica fora: a spec diz "Use uma das opções" (MikroORM ou TypeORM) e "outros ORMs estão fora do escopo", então um projeto só com `pg` corre o risco de ser lido como descumprimento **[minha chamada]**. Se a v7 for necessária, usar o guard por eventos públicos do `pg` (6.9).
- **Rejeitado:** TypeORM, decorators no domínio, `SchemaGenerator` (o schema gerado não tem triggers, índice parcial, CHECKs nem FK composta).

### 6.3 Concorrência e ordem de operações

- **Unidade:** `walletId`. Uma wallet por transação, sem lock global, sem advisory lock.
- **Ordem única** em toda transação financeira, HTTP, SQS e worker:
  1. **só HTTP:** atalho de replay sem lock, por `(provider, key)`: hash igual devolve o resultado gravado, hash diferente dá 409 `IDEMPOTENCY_CONFLICT`, `externalId` sob outra chave dá 409 `EXTERNAL_TRANSACTION_CONFLICT`. No SQS a inbox vem primeiro, então não há atalho;
  2. admissão por wallet em memória: 1 em voo, fila de 200, espera de 5 s, depois 503 retentável (testes: outras wallets seguem fluindo com uma travada, fila cheia recusa). Otimização, nunca garantia;
  3. `BEGIN` em READ COMMITTED e `set_config` de `lock_timeout` (2 s) e `statement_timeout` (5 s) **uma vez** por transação (repetir a cada lock gasta uma ida e volta);
  4. `SELECT … FROM wallets WHERE id=$1 FOR NO KEY UPDATE`;
  5. inbox (só SQS): `INSERT … ON CONFLICT DO NOTHING`;
  6. claim: `INSERT INTO wager_transactions … ON CONFLICT DO NOTHING RETURNING id`, **sem alvo** (cobre as duas uniques), com a linha inserida como `PENDING`: fora do índice parcial de reversão, só as uniques de idempotência podem disparar o `ON CONFLICT`. O status final sai por `UPDATE` no passo 8, que o `forbid_terminal_change` permite. Zero linhas: relê por `(provider, key)` e depois por `(provider, externalId)`, classifica (6.4) e devolve replay ou 409. Não há retry de 23505: com INSERT simples seria preciso refazer a transação, porque o lock de uma wallet não serializa a mesma chave em outra;
  7. decisão pura; 8. escrita (transação, ledger, wallet, outbox); 9. `COMMIT`, e só então responder ou dar ack.
- **Deadlock do `FOR KEY SHARE`:** o INSERT de uma linha que referencia a wallet toma `FOR KEY SHARE`, e `FOR UPDATE` depois deadlocka duas transações da mesma wallet. Aqui nenhum INSERT que referencie a wallet vem antes do passo 4, e o lock é `NO KEY UPDATE` por defesa em profundidade. Provas: um teste com barreira (as duas transações inserem antes de qualquer lock, sem retry na UoW), um teste de arquitetura (quebra o build se aparecer `FOR UPDATE` sem `SKIP LOCKED` em `src/`) e um teste que lê o log de SQL e afirma `lock < INSERT`. O `LockMode` do MikroORM não emite `NO KEY UPDATE`, então o lock é SQL explícito, justificado no `ARCHITECTURE.md`.
- **Falhas de lock:** `lock_timeout` (55P03) → 503 + `Retry-After`. 40P01 e 40001 refeitos até 3 vezes numa transação **nova**, nunca dentro da requisição repetindo `55P03` (repetir multiplica a espera).
- **Medição:** em laço aberto, com wallet quente e rajada de duplicatas, reportando espera de lock e 503.
- **Rejeitado:** otimista com retry (tempestade com duplicatas); `UPDATE … WHERE balance >= x` atômico (o ledger precisa de `balance_before`, a idempotência precisa da mesma exclusão e reversões leem antes); advisory lock (colisão de hash).
- **Alternativa condicionada [E1]:** claim antes do lock com `FOR NO KEY UPDATE`. Só se a rajada de duplicatas reprovar a ordem acima.
- **Prova:** cenários 1 a 4 do §13 com processos reais; race do enunciado (2 × 80,00 sobre 100,00 → 1 `PROCESSED`, 1 `REJECTED`, 20,00, 1 débito); 20 apostas paralelas na mesma wallet sem `40P01`; **vencedor mantido aberto sem commit**: o duplicado espera e vira replay, e com rollback do vencedor o duplicado vence; com a wallet presa por outra conexão, replay responde 200 e payload diferente responde 409, ambos sem esperar; mutação que remove o lock.

### 6.4 Idempotência

- **Chave:** `UNIQUE(provider_id, idempotency_key)` e `UNIQUE(provider_id, external_transaction_id)`, toda busca com `providerId`. Chave global daria 409 falso entre providers, porque o hash inclui o `providerId`.
- **Hash de negócio:** `v1:` + SHA-256 do JSON canônico (RFC 8785, com a lib `canonicalize`) de 9 campos em allowlist: `providerId`, `externalTransactionId`, `playerId`, `walletId`, `roundId`, `gameId`, `kind`, `money{amount,currency}`, `referenceExternalTransactionId`. **Ausente = omitido** (`null` é rejeitado na borda pelo schema fechado). Fora: header, `messageId`, `correlationId`, timestamps, `idempotencyKey`. **Uma função só** para HTTP e SQS, com teste cross-transport: um mapper SQS que hasheasse o `data` inteiro daria falso conflito. Algoritmo documentado.
- **Classificação** sob o lock, função pura (`classifyIdempotency`, 5 casos, com unitário): nada → novo; chave e `externalId` na mesma linha → replay se o hash for igual, senão 409; em linhas diferentes → 409; só a chave → replay ou 409 pelo hash; só o `externalId` sob outra chave → 409 mesmo com hash igual. Códigos distintos: `IDEMPOTENCY_CONFLICT` e `EXTERNAL_TRANSACTION_CONFLICT`. Corrida chave e depois `externalId`: as duas identidades são lidas juntas sob o lock e há uma releitura depois do `ON CONFLICT`; teste com gancho que commita entre as leituras.
- **Replay** devolve o estado gravado: `result_balance_*` (inclusive a moeda), `idempotentReplay:true` e status HTTP derivado do status armazenado (`PROCESSED` 201 → 200; `REJECTED` repete 422; pendente repete 202). Uma 202 que depois resolveu repete como 200 ou 422.
- **Rejeição é resultado commitado**, não exceção: a regra devolve `REJECTED` dentro da transação (ledger sem lançamento, inbox, outbox) e o 422 sai depois do commit (lançar dentro daria rollback e apagaria a rejeição).
- **Prova:** unitários de hash (ordem de chaves e campos de transporte não mudam; ausente ≠ `null` rejeitado) e das 5 classificações; mesmo pedido por HTTP e SQS dá replay; mesma chave em dois providers dá duas transações; mesma chave e provider com payload diferente dá conflito; 50 iguais em paralelo dão 1 débito (§13.1); replay de rejeição repete 422 com o mesmo `failureCode`.

### 6.5 Schema e invariantes no banco

Migrations em SQL escrito à mão, com `down`, rodando como serviço one-shot antes das réplicas. O diff do ORM não emite triggers nem índices parciais. O `down` remove funções, triggers e índices e **recusa** quando perderia dado financeiro. Funções de trigger com `search_path` fixo.

- `wallets`: `balance numeric(20,2) CHECK (balance >= 0 AND balance <> 'NaN')`, `version bigint CHECK (>= 1)`, `UNIQUE(player_id, currency)`, `UNIQUE(id, currency)`.
- `wager_transactions`: os dois uniques de idempotência; `wallet_id` com FK simples para `wallets(id)`; `currency` é a **moeda do pedido**, sem FK composta com a wallet, para poder persistir `REJECTED/CURRENCY_MISMATCH` (uma FK composta daria 23503 e 500), e `result_balance_currency` guarda a moeda da wallet, que é a do saldo devolvido no replay **[minha chamada]**; CHECK de enums de `kind` e `status`; CHECK de coerência (terminal tem `processed_at`; `REJECTED`/`FAILED` têm `failure_code`; `REFUND`/`ROLLBACK` `PROCESSED` exigem referência); índice parcial **`UNIQUE(reference_transaction_id) WHERE status='PROCESSED' AND kind IN ('REFUND','ROLLBACK')`** (sem filtro de kind o índice valeria também para `WIN`/`LOSS`); o buraco do NULL fica fechado com CHECK; trigger `forbid_terminal_change`; índices parciais para o worker e para reagendar dependentes.
- `wallet_ledger_entries`: `UNIQUE(wallet_id, transaction_id)`, `UNIQUE(wallet_id, wallet_version)`, CHECK de aritmética (`CREDIT: after = before + amount`, `DEBIT: after = before − amount`) e de direção, `balance_after >= 0`, FK composta `(wallet_id, currency) → wallets(id, currency)` (só no ledger: lançamento existe apenas para pedido aplicado, cuja moeda é a da wallet). FK da transação: `(transaction_id, wallet_id, currency, amount)` aponta para `wager_transactions` com unique alvo, então o lançamento tem valor e moeda da transação. Triggers `BEFORE UPDATE/DELETE` e `BEFORE TRUNCATE` que lançam.
- **Trigger deferido** `DEFERRABLE INITIALLY DEFERRED` nas duas tabelas (wallets e ledger): no COMMIT, `balance` e `version` da wallet iguais à **última linha** do ledger por `(wallet_id, wallet_version DESC)`, sem `SUM` (recalcular custa O(histórico)) e sem `FOR UPDATE` dentro do trigger. **[E3]** mede o custo com 100 mil lançamentos numa wallet.
- `inbox_messages`: `PRIMARY KEY(consumer_name, message_id)`, sem FK. `outbox_messages`: 6.8.
- **Papéis:** dono/migrador separado do runtime, que não é dono, não faz DDL nem TRUNCATE, e no ledger só tem `SELECT, INSERT`.
- **Versão e abertura:** `version` inicia em 1 e só sobe quando o saldo muda. Saldo inicial > 0 gera a transação interna `OPENING` com `CREDIT` na entrada de `wallet_version = 1` (`balance_before = 0`), na mesma transação SQL. Saldo inicial 0 não gera entrada, e a primeira vai para a versão 2. `OPENING` nunca entra por API nem fila.
- **Testes de schema em SQL cru**, um por regra: como **dono** (UPDATE, DELETE, TRUNCATE no ledger e UPDATE em transação terminal → SQLSTATE e nome da constraint, por exemplo `23001` e `wallet_ledger_entries_append_only`), como **app** (os mesmos e `DISABLE TRIGGER` → `42501`); 2ª reversão `PROCESSED` → `23505` com o nome da constraint; `PROCESSED` sem referência → `23514`; `REJECTED` não consome a vaga; `ROLLBACK` de `REFUND` debita e nova reversão da BET continua barrada; saldo sem lançamento e lançamento sem saldo falham no COMMIT; ledger com moeda, valor ou wallet divergentes → `23503`; NaN barrado. `down`/`up`/`down` num banco vazio comparando o `pg_catalog` (tabelas, funções, triggers, índices, grants). Teste de deriva entre entidades e catálogo, estendido a CHECK e índices parciais, com controle negativo.
- **Banco de teste:** template nomeado pelo hash das migrations e um banco clonado por suíte; nunca TRUNCATE. `session_replication_role=replica` exige superusuário e esconde bug: não usamos.

### 6.6 Reversões e `PENDING_REFERENCE`

- **Referência** resolvida por `(providerId, referenceExternalTransactionId)` sob o lock da wallet. Política pura: mesmo provider, jogador, wallet, moeda e rodada (`REFERENCE_MISMATCH`); `REFUND` só referencia `BET`, `ROLLBACK` referencia `BET`/`WIN`/`REFUND` (`REFERENCE_KIND_NOT_ALLOWED`); referência `PROCESSED` (`REFERENCE_NOT_PROCESSED` se foi rejeitada ou falhou); valor igual (`AMOUNT_MISMATCH`); ainda não revertida (`ALREADY_REVERSED`); saldo suficiente (`REVERSAL_WOULD_OVERDRAW`, distinto de `INSUFFICIENT_FUNDS`, spec §7.9).
- **Uma reversão por referência, de qualquer tipo** (interpretação, documentada): a leitura literal da regra 4 deixa `BET → REFUND → ROLLBACK(BET)` creditar duas vezes. Escolhemos a estrita pelo risco de crédito duplicado (eliminatória). `ROLLBACK` de um `REFUND` continua legal (referência diferente). Reversão rejeitada não ocupa a vaga. Violação do índice (23505 de `uq_tx_single_reversal` no `UPDATE` final) é rede de segurança: reexecuta uma vez, devolve `ALREADY_REVERSED`, com aviso e métrica. Como a referência é da mesma wallet, o lock já serializa as reversões e o índice só dispara por bug. Custo aceito: depois de `BET → REFUND → ROLLBACK(REFUND)`, um novo `REFUND` da BET segue bloqueado.
- **Lacuna que a spec não fecha:** `BET 10 → WIN 20 → REFUND 10` devolve a aposta e mantém o prêmio. Padrão: aceitar e documentar, porque rejeitar quebraria o fluxo em que o provider cancela a rodada com `REFUND(BET)` e `ROLLBACK(WIN)`.
- **Referência em `WIN`, `LOSS` e `BET` [minha chamada, a spec é omissa]:** `WIN` e `LOSS` com `referenceExternalTransactionId` seguem as regras 2 e 8 da spec: a referência tem de ser uma `BET` do mesmo provider, jogador, wallet, moeda e rodada (`REFERENCE_KIND_NOT_ALLOWED`, `REFERENCE_MISMATCH`); ausente espera como `PENDING_REFERENCE`; rejeitada dá `REFERENCE_NOT_PROCESSED`. Sem exigir valor igual e sem uso único (uma `BET` pode ter vários `WIN`), então o índice de reversão única não os alcança. `BET` com referência: ignorada (gravada e entra no hash). Sem isso um `WIN` cuja `BET` nunca foi aplicada criaria dinheiro.
- **Pendente:** referência ausente, ou ela própria pendente, grava `PENDING_REFERENCE` com `expires_at` e `next_attempt_at`, devolve 202 e emite `WagerTransactionPendingReference` uma vez. Dependente de referência pendente **espera**.
- **Acordar dependentes:** na transação que finaliza uma referência, `UPDATE … SET next_attempt_at = now()` nas pendentes que a citam, filtrado por **provider, wallet e id da referência** e só `PENDING_REFERENCE`. Nunca processa inline. Acorda em `PROCESSED` **e** em `REJECTED`: acordando só em `PROCESSED`, o dependente de referência rejeitada esperaria o próximo slot de backoff. Sem o filtro por wallet, o acordar poderia travar linhas de outras wallets. O teste é montado para falhar sem o acordar: backoff de 30 s contra espera de 5 s.
- **Worker (todas as instâncias, ciclo de 1 s, lote de 20):** claim curto com `FOR NO KEY UPDATE SKIP LOCKED` empurrando `next_attempt_at = now() + 30 s` (lease sem coluna extra), liberando a conexão. Por id, numa transação nova: **wallet → linha** (mesma ordem do caminho principal; o claim da linha antes da wallet cruza com o fluxo normal), relê a pendente e desiste se status ou lease mudou. **Só quem decide conta a tentativa** (com dois workers em READ COMMITTED o contador pode ficar parado; teste: dois workers na mesma linha, a wallet segurada por um deles, `attempts == 1`, um efeito, saldo = ledger). Vencimento pelo relógio do banco. Reversões pendentes da mesma referência saem da mais antiga.
- **Prazo em tempo, não em tentativas:** backoff `min(1 s · 2^n, 5 min)` com jitter e `expires_at = created_at + 1 h` gravado na criação. Com um limite de 12 tentativas, os atrasos somariam 1.411 s ≈ 23,5 min e o TTL de 1 h nunca morderia. **A referência é avaliada antes do prazo**: uma referência que chegou é processada mesmo depois de `expires_at` (teste com `ttlMs: 100`); só referência ausente ou não terminal conta o TTL. Expirou com referência ausente: `REJECTED/REFERENCE_NOT_FOUND`; com referência existente mas ainda não terminal: `REFERENCE_NOT_READY`. Depois de `REJECTED` nada reabre. Uma referência tardia não reverte nada; o provider reenvia com outro `externalId`.
- **Carência depois de queda [N]:** sem ela, uma queda mais longa que 1 h faria o worker rejeitar uma reversão cuja referência ainda espera na fila. Ao subir o processo e ao fechar o disjuntor, `expires_at = greatest(expires_at, now() + 10 min)` nas pendentes, dando tempo para a fila drenar. Teste com relógio injetado e queda simulada.
- **Prova:** cenário 7 do §13; **fumaça de agendamento** com o app real e o worker ligado, sem chamar `runOnce`/`sweepOnce` (backoff de 30 s e espera de 5 s; chamada manual não prova agendamento); cadeia entregue ao contrário (`ROLLBACK → REFUND → BET`) resolve elo a elo; `BET → REFUND → ROLLBACK(BET)` = 422 com saldo intacto; `REFUND ∥ ROLLBACK` concorrentes: exatamente um `PROCESSED`; `ROLLBACK(REFUND)` debita; mutação que remove o acordar.

### 6.7 Consumer SQS

- Filas `wager-transactions.fifo`, `wager-transactions-dlq.fifo` e fila de eventos separada, **validada no boot** (o boot falha com URLs iguais: publicando na de entrada, nenhum downstream receberia nada). Long poll de 20 s, até 10 mensagens, visibilidade 30 s. Grupo (= `walletId`) em sequência, grupos em paralelo com teto; falha devolve a cauda do grupo com a visibilidade da cabeça. Visibilidade restaurada antes de cada mensagem num lote sequencial ou estendida por heartbeat.
- Mesmo use case do HTTP. Identidade = `messageId` do corpo. Inbox `(consumer_name, message_id)` na transação financeira, depois do lock, com hash de **envelope** `sha256(canonical({idempotencyKey, businessHash}))`: pega chave trocada sob o mesmo `messageId` e não confunde outro `messageId` com o mesmo pedido. Hash igual sem transação correspondente é violação de invariante. `DeleteMessage` só depois do commit.
- **Erros, quatro classes [minha chamada]:** (a) negócio (inclusive `WALLET_NOT_FOUND`, que não persiste nem reserva a chave) → ack com log e métrica; (b) permanente (JSON inválido, `INVALID_MONEY`, `OPENING`, conflito de inbox ou de idempotência, violação de invariante conhecida) → DLQ explícita, e a violação de invariante grava `FAILED` antes; (c) infraestrutura (disjuntor) e **contenção** (`LOCK_TIMEOUT`, 40P01, 40001, `WALLET_BUSY`) → `ChangeMessageVisibility` com backoff, **sem contar falha**, porque contenção é esperada sob carga e não pode levar aposta válida à DLQ; (d) desconhecido → mesmo backoff, mas **conta falha** (um bug não deve descartar mensagem boa de imediato).
- **Timeout de handler** (15 s, menor que a visibilidade): é transitório que **não conta tentativa** e dispara a sonda. Sonda que falha vale como infraestrutura e abre o disjuntor. Um timeout que devolvesse `release` sem avisar o breaker deixaria o circuito fechado com o banco mudo, e a mensagem seria re-recebida na hora. A tentativa abandonada pode ainda commitar; o retry vira replay pela inbox. Sem timeout de handler nem de statement, com servidor mudo o consumer trava (e o heartbeat renovaria a visibilidade sem fim).
- **Disjuntor e sonda:** closed → open → half-open, cooldown de 1 s a 30 s dobrando; só falha de infraestrutura abre; com o circuito aberto não busca e devolve o resto do lote intocado; o handler responde `release` sem gastar tentativa. A sonda é `select 1` com timeout de 1 a 2 s **que cancela a query**, antes de cada receive quando suspeito. Readiness inclui o disjuntor e há o gauge `circuit_breaker_open`.
- **Contagem de falhas próprias [N]:** a contagem em processo zera quando a mensagem muda de instância, e `ApproximateReceiveCount` conta entregas (cauda de grupo, deploy), o que dispararia DLQ de mensagem válida. Contamos só as falhas da classe (d), numa tabela curta `message_failures(consumer_name, message_id, failures)`, incrementada em transação própria (só ocorre com o banco no ar). Ao chegar a 8, envia à DLQ com `TRANSIENT_EXHAUSTED` **sem gravar `FAILED`**: gravar prenderia a chave de idempotência em 500 e impediria o redrive depois da correção. `maxReceiveCount` do redrive ≥ 50 só como rede. Orçamento transitório ≈ 4 min por mensagem (2, 4, 8, 16, 32, 60, 60, 60 s). Não quarentenamos mensagem veneno: ela bloqueia o grupo da wallet até o orçamento acabar, e documentamos isso.
- **DLQ:** `SendMessage` com corpo, grupo, `MessageDeduplicationId` = `MessageId` de origem e atributos `errorCode`, `originalMessageId`, `receiveCount`, **depois** `DeleteMessage`. Envio falho nunca apaga a origem. `FAILED` só para violação de invariante conhecida, gravado numa transação nova antes da DLQ (só envia depois de `FAILED` commitado). O esgotamento por falha desconhecida não grava `FAILED` (gravar prenderia a chave em 500).
- **Shutdown:** `SIGTERM` tratado uma vez, por handler próprio, **sem `enableShutdownHooks`** (o Nest reenvia o sinal e sai com 143). Readiness 503; parar de receber; deixar o long poll em andamento terminar (abortar esconde mensagens já entregues pelo SQS até o visibility timeout) com `WaitTimeSeconds` menor que o prazo; esperar as mensagens em andamento por até 20 s; devolver as não iniciadas com visibilidade 0; fechar o pool por último; watchdog `process.exit(1)`. `init: true` no compose (Bun como PID 1 ignora o sinal). Timer pendente segura o processo: cancelar todos.
- **Prova:** redelivery sem duplicar efeito; cenário 5 (SIGKILL entre commit e ack); DLQ com motivo e DLQ indisponível preserva a mensagem; SIGTERM em container real: sai 0 drenando e sai 1 em menos de 3,5 s no prazo estourado, sem perda; veneno no grupo A não atrasa o B e, depois da DLQ, a cauda de A segue em ordem; devolução por deploy ou queda nunca leva à DLQ uma mensagem não processada; falha de `ReceiveMessage` espera com backoff, sem girar em laço apertado.

### 6.8 Outbox e publishers

- **Eventos** (spec §11): `WagerTransactionProcessed` (inclui `LOSS` e a `OPENING` interna), `WagerTransactionRejected`, `WalletBalanceChanged` (só quando o saldo muda), `WagerTransactionPendingReference`. Gravados na transação financeira. `eventId` = PK = `MessageDeduplicationId`; a janela de 5 min do FIFO é otimização, a garantia é a inbox do consumidor por `eventId`. `MessageGroupId` = `aggregateId`. `data` carrega `MoneyProps` em string.
- **Ordem:** `seq` de identidade atribuído no INSERT sob o lock da wallet, não `occurred_at` (teste: um `add` posterior com `occurredAt` anterior espera a cabeça). Consumidores ordenam por `walletVersion`.
- **Claim com lease (padrão) [E2]:** claim em autocommit com `lease_token = gen_random_uuid()`, `locked_until` de 30 s, escolhendo aggregates sem lease vivo e o **prefixo contíguo de pendentes de cada aggregate por `seq`** (`NOT EXISTS` evento anterior pendente do mesmo aggregate) com `SKIP LOCKED`, até 10 por aggregate e 100 no total. Envio **fora de qualquer transação**, em `SendMessageBatch` de até 10 entradas, com SDK em `maxAttempts=1` e `requestTimeout` de 5 s. Os eventos de um aggregate (≤ 10) vão sempre na mesma chamada; as chamadas, que levam aggregates distintos, rodam com paralelismo limitado (5), então o pior caso de um claim de 100 é 2 rodadas de 5 s = 10 s. O boot valida `lease > ⌈claim ÷ lote ÷ paralelismo⌉ × timeout × 2` **[minha chamada]**. Mark: `published_at` só para entradas `Successful`, exigindo `published_at IS NULL` (marcação tardia de dono lento é verdadeira). Retry: exige o token (dono antigo não reagenda) e agenda backoff. **`Successful` é a única prova de envio**; `Failed` e entrada ausente viram retry (tratar ausente como publicada é bug). Crash entre envio e mark reenvia ao vencer o lease, com o mesmo `eventId`: duplicata segura. **Teste de ordem** com 2 publishers, falha da cabeça e backoff maior que o lease: a ordem por wallet na FIFO é a de commit. Se o teste contra o emulador mostrar desordem com falha parcial no lote, cair para só a cabeça por aggregate **[E7]**.
- **Por que lease e não transação aberta durante o envio:** com a transação do claim aberta durante o SQS, no pool único do ORM, o SQS lento ou fora prende conexão e locks até o timeout e pode esgotar o pool do HTTP. Teste: com o SQS pendurado, zero conexões `idle in transaction` e o HTTP segue atendido.
- **Nunca descartar evento confirmado:** sem teto de tentativas; `failed_at` só para erro permanente por código (mensagem grande demais), liberando o aggregate, com alerta e métrica.
- **Vazão:** loop adaptativo, sem pausa enquanto houver trabalho (uma pausa fixa de 250 ms limita a ≈ 40 mensagens/s por publisher). Medimos com 1 e 3 publishers, ambiente declarado, p95 de lag.
- **Retenção:** `DELETE` em lotes com `SKIP LOCKED`, outbox publicada > 72 h e inbox > 7 dias; a purga nunca apaga não publicadas.

### 6.9 PostgreSQL e SQS indisponíveis (spec §3)

A spec trata isso como premissa, não promete que a API aceita operação sem banco (idempotência e ledger moram nele; idempotência em memória é eliminatória). "Continuar funcionando" significa: não duplicar, não perder evento confirmado, não cair em loop, voltar sozinho sem reiniciar.

- **PG fora:** HTTP 503 + `Retry-After: 1`, nunca 500 nem aceite sem gravar. O reenvio com a mesma `Idempotency-Key` resolve "commit feito, resposta perdida". `/health/live` 200, `/health/ready` 503. Publisher e worker ficam ociosos com backoff.
- **Consumer:** 6.7 (disjuntor, sonda, timeout, `release`). Sem sonda nem breaker, a tolerância seria só a soma dos backoffs, e depois apostas válidas iriam à DLQ sem `FAILED`.
- **Pool:** timeouts em tudo (aquisição 2 a 5 s, `lock_timeout`, `statement_timeout`, `idle_in_transaction_session_timeout`, handler, SQS). `statement_timeout` não age com servidor pausado: por isso o timeout de handler. Pool esgotado vira erro transitório (503), nunca trava. Três remendos possíveis para o vazamento do MikroORM 7.2.x (o Kysely só libera o client depois de um `ROLLBACK` bem-sucedido; com o backend morto o `release()` nunca roda e, depois de `max` mortes, todo `acquire` trava e o circuito do consumer nunca fecha): um reaper que mexe em campos privados do pg-pool (`_clients`, `_idle`, `_queryable`, `_ending`) e solta o client morto com `release(true)`, chamado após falha de transação e dentro da sonda; uma subclasse do driver que embrulha o `rollbackTransaction` do Kysely e engole só erro de conexão perdida, preservando o erro original; um guard que embrulha `pool.connect`, e cada client em uso se libera com erro ao emitir `error` ou `end` (release tardio vira no-op; cobre a forma com callback do `pool.query`), usando só eventos públicos do `pg`. Se precisarmos da v7, usamos o guard. **[E6]** o `pg` Pool derruba o processo se um cliente ocioso emitir `error` sem listener.
- **SQS fora:** a escrita HTTP não depende dele. Eventos acumulam, `outbox_lag_seconds` sobe e drena na volta. Consumer com backoff, sem loop apertado. `/health/ready` 503 (spec); num orquestrador isso tira a instância da rotação mesmo com HTTP funcional, então o corpo detalha cada dependência. O check é separado por papel (consumer registra a fila de comandos, publisher a de eventos). A sonda de readiness **não cria filas**.
- **Carência do TTL** depois da queda: 6.6 [N].
- **Prova (chaos)**, os dois modos de falha:
  - **Parar:** proxy TCP cortável (`tcp-proxy.ts`: `drop` recusa conexões novas e derruba as abertas, `restore`, `setLatency`; um teste manda 20 apostas de 1,00 sobre 100,00 com latência de 15 ms, derruba o banco no meio e afirma circuito aberto, DLQ vazia por profundidade e por métrica, saldo parado, processo vivo e fila principal ainda com mensagens, e na volta circuito fechado, saldo 80,00 e 20 débitos distintos; outro para o SQS, 60 s de corte com 100 apostas HTTP em 3 processos: todas `PROCESSED`, backlog cresce e entrega tudo depois, DLQ vazia, nenhum receive gasto).
  - **Congelar:** `docker pause` do Postgres (503 com `Retry-After` em menos de 8 s, disjuntor aberto nas 3 réplicas, tudo `PROCESSED` depois, DLQ vazia) mais um **modo blackhole** no proxy.
  - **Pool:** pool de 2, 4 a 6 backends mortos no meio da transação com `pg_terminate_backend`, e depois o pool serve de novo em 3 s, mais o caso de cliente ocioso morto (E6).
  - **HTTP com banco fora de verdade:** com o banco pausado, POST de aposta dá 503 com `Retry-After` e nunca 500; com ele de volta, a mesma `Idempotency-Key` aplica uma vez.
  - Afirmar sempre: zero DLQ, volta sem reiniciar o app, `saldo == Σ ledger`, nenhum evento perdido, duplicata inofensiva, p99 do HTTP estável com o SQS parado.

### 6.10 API

- Endpoints (spec §9): `POST /wallets`, `GET /wallets/:id`, `GET /wallets/:id/ledger?cursor&limit`, `GET /wagering/transactions/:id`, `GET /providers/:providerId/wagering/transactions/:externalId`, `POST /wagering/transactions`, `POST /wallets/:id/reconciliation`, `/health/live`, `/health/ready`, `/metrics`.
- **Catálogo** `código → {status, retryable, headers}`, com **lista de SQLSTATE transitório** (40001, 40P01, 55P03, 57014, 08*, 53*) que vira 503. **Erro desconhecido é 500 com `retryable:false`**, sem vazar SQL: mandar todo `Error` não mapeado para 503 retentável viraria retry infinito de bug determinístico, e mandar SQLSTATE desconhecido para `FAILED` terminal faria o replay devolver 500 para sempre. Um teste HTTP por entrada do catálogo, e rota inexistente no mesmo formato.
- **Status:** `PROCESSED` 201 (replay 200); `REJECTED` 422 (replay também 422); `PENDING_REFERENCE` 202; payload ou header inválido 400; conflito de idempotência 409; wallet duplicada 409; `WALLET_NOT_FOUND` 422 na submissão (sem persistir) e 404 no GET, sempre com o mesmo `errorCode` estável (um `NOT_FOUND` solto ficaria fora da taxonomia); transitório 503 + `Retry-After`; bug 500. Erros em `application/problem+json` com `errorCode`, `correlationId` e `retryable`.
- **`FAILED`** (persistido) só para violação de invariante conhecida (23514, `P0001`, 23505 fora dos três uniques, isto é, os dois de idempotência e `uq_tx_single_reversal`, que tem o tratamento próprio de 6.6; `affectedRows ≠ 1`): rollback da transação financeira e linha `FAILED` numa transação **nova**; replay devolve o mesmo 500 (`retryable:false`); no SQS vai à DLQ. SQLSTATE transitório nunca vira `FAILED`.
- **Borda:** texto com `\P{Cc}` (rejeita NUL e controle) e UUID em minúsculas, também em path param e no header de idempotência; `\u0000` em body, path e `Idempotency-Key` dá 400, nunca 503.
- **Ledger paginado:** cursor opaco e canônico em base64url, chave de ordenação `wallet_version` (única por wallet, monotônica sob o lock), ordem decrescente, `limit + 1`; cursor mal formado ou não canônico dá 400; teste de inserts entre páginas sem duplicata nem salto. `(created_at, id)` empata; `seq::text` ordena 1, 10, 2.
- **Reconciliação:** só leitura, nunca corrige. **Um statement** com a wallet e o ledger (`lag()` para âncora, aritmética, continuidade e soma independente) e `difference` em `numeric` no banco: ler wallet e ledger em leituras separadas, com o ledger inteiro em memória, faria aposta concorrente gerar divergência falsa. É O(n) por wallet; documentamos isso e **não prometemos tempo**. Divergência: HTTP 200 com `consistent:false`, log de erro e `reconciliation_mismatch_total` uma vez por execução. Teste: aposta concorrente durante a reconciliação nunca gera divergência falsa; corromper âncora, aritmética, cadeia e saldo, um por vez.
- **Tabela de status do POST como teste parametrizado**, uma linha por caso incluindo o replay.

### 6.11 Observabilidade

- Logs JSON com pino e `correlationId` via `AsyncLocalStorage` (do header ou gerado; vem da mensagem no SQS e vai ao evento). Campos permitidos: `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`. Proibidos, e testado: valores, saldos, payloads, `playerId`. Nunca logar o `detail` do driver. Erro de queda repetido tem limite de taxa nos logs.
- Métricas (prom-client, registry próprio por app): transações por status e kind, replays, conflitos de idempotência, retries, mensagens na DLQ, conflitos e esperas de lock (`wallet_lock_wait_seconds`), `outbox_lag_seconds`, `outbox_pending_total`, latência, divergências de reconciliação, gauge `circuit_breaker_open` e um contador por rede de segurança (`idempotency_unique_retry_total`, `reversal_unique_violation_total`). Gauges globais do banco não se somam entre instâncias (usar max). Falha do coletor nunca fabrica zero.
- Health: live sem dependências; ready com checks nomeados por papel, `SELECT 1` real, `GetQueueAttributes` com cliente `maxAttempts:1` e timeout de 1 a 2 s, estado de drain, 503 em falha. Não criar filas na sonda.

### 6.12 Autenticação

Guard global no-op atrás de `ProviderIdentityPort`, health aberto, mensagens da fila tratadas como canal interno confiável (spec §2). Desenho OIDC no `ARCHITECTURE.md`: IdP externo (Keycloak), `client_credentials` por provider, claim `provider_id` amarrada ao corpo, JWKS atrás de `TokenVerifierPort`, fail-closed, queda do JWKS responde 503 e não 401. Provider lê só as próprias transações, de outro dá 404 (não 403).

## 7. Taxonomia de falhas (estável, legível por máquina)

- **Validação, 400, não persiste:** `INVALID_PAYLOAD`, `INVALID_MONEY`, `MISSING_IDEMPOTENCY_KEY`, `INVALID_KIND` (inclui `OPENING`).
- **Conflito, 409:** `IDEMPOTENCY_CONFLICT`, `EXTERNAL_TRANSACTION_CONFLICT`, `WALLET_ALREADY_EXISTS`.
- **Rejeição de negócio, persiste `REJECTED`, 422:** `INSUFFICIENT_FUNDS`, `REVERSAL_WOULD_OVERDRAW`, `CURRENCY_MISMATCH`, `PLAYER_WALLET_MISMATCH`, `BALANCE_LIMIT_EXCEEDED`, `REFERENCE_MISMATCH`, `REFERENCE_KIND_NOT_ALLOWED`, `REFERENCE_NOT_PROCESSED`, `AMOUNT_MISMATCH`, `ALREADY_REVERSED`, `REFERENCE_NOT_FOUND` e `REFERENCE_NOT_READY` (só na expiração).
- **422 sem persistir (submissão) e 404 (GET):** `WALLET_NOT_FOUND`; 404 `TRANSACTION_NOT_FOUND`.
- **Transitório, 503 + `Retry-After`, não persiste:** `LOCK_TIMEOUT`, `DEPENDENCY_UNAVAILABLE`, `TRANSIENT_DB_ERROR`, `WALLET_BUSY` (admissão).
- **`FAILED`, 500, persiste:** `INTERNAL_INVARIANT_VIOLATION`. **500 sem persistir:** `INTERNAL_ERROR` (`retryable:false`).
  Cada código traz `retryable`. Documentar a taxonomia no `ARCHITECTURE.md`.

## 8. Testes e provas

- **Regras gerais:** PostgreSQL e LocalStack/MiniStack reais (nenhum mock substitui os dois: eliminatória). `docker-compose.test.yml` separado só com infraestrutura (nome próprio, portas deslocadas, imagem por tag e digest, Postgres em tmpfs); a aplicação sobe no host com `Bun.spawn` porque os cenários 4, 5 e 8 precisam matar e subir processos com env diferente. Isolamento por dado, sem reset: wallets aleatórias, asserções por `walletId`, `count(*)` sem filtro proibido, fila por execução, `pollUntil` com prazo e último erro (nunca `sleep`) e `holdsFor` para "não acontece". **Guarda de ambiente em 3 camadas**: host, porta e nome exatos; recusa `MIKRO_ORM_*`; `select current_database()`.
- **Invariante final em todo teste:** `wallet.balance == saldo reconstruído pelo ledger`, mais cadeia de versões sem buraco (preload `afterAll`). Os testes afirmam também o erro e o estado final, não só o saldo (seção 2).
- **Unidade:** `Money`, `Wallet`, política `settleWager` por kind, conflito de moeda, hash e classificação, retry policy, cursor, catálogo de erros, SQLSTATE → ação (40P01, 40001, 22003 e um código inventado).
- **Integração:** seção 6.5 (schema) e: atomicidade (falha injetada após cada passo desfaz tudo); inbox e redelivery; dois publishers; retry e DLQ; reinício com consistência final; consumer em fila real.
- **Concorrência (8 cenários do §13)** com ≥3 processos reais: `Set(instanceId).size == N` ou `Set(pid).size == N`, com o boot só valendo se o `instanceId` bate (detecta porta ocupada por processo alheio); `SIGKILL` com `signalCode` afirmado e o sobrevivente contando 1 duplicata na inbox. Valores iguais tornam as contagens independentes de ordem (150 × 1,00 sobre 100 → 100/50).
- **Gancho de falha:** `FAULT_INJECTION` validado no schema de config, **boot falha fora de `NODE_ENV=test`** (recusar só `production` não basta: o default é `development`, então `TEST_FAULT` ausente de `NODE_ENV` derrubaria o processo). Pontos: entre commit e delete, depois do `SendMessageBatch` e antes do mark, e antes do commit. Teste da recusa. **Meta-teste:** cada gancho declarado tem um teste que o aciona e afirma o efeito (um gancho pode ser aceito pelo zod e nunca consumido).
- **Prova por mutação** (`bun run test:mutation`, documentada): catálogo `{id, file, old, new, desc}` com restauração do arquivo em `finally` e guarda `count(old) == 1`, **apontado para a suíte de integração e concorrência** (não só `test/unit`); catálogo inicial: remover o lock, o índice de idempotência, o índice de reversão única, o acordar, `SKIP LOCKED`; publicar antes do commit; ack antes do commit; remover o insert da inbox. Cada mutação quebra pelo menos um teste; sobreviventes equivalentes ficam listados.
- **Teste-sentinela do emulador:** bloqueio de grupo FIFO e group id > 128.
- **Chaos:** seção 6.9.

## 9. Teste de carga (`bun run test:load`)

Gerador próprio em Bun, 3 instâncias reais, cenários: muitas wallets, wallet quente, rajada de duplicatas, mix com replays, SQS, e uma fase de queda do SQS com HTTP sob carga. Laço aberto onde der e laço fechado declarado onde não. Relatório em `docs/LOAD-TEST.md` com ambiente, metodologia, throughput, p50/p95/p99, taxa de erro, conflitos de lock, `outbox_lag_seconds` e tempo de recuperação, e uma seção **"o que não se pode concluir"**. A carga termina com código 1 se o ledger divergir, e há modo `smoke` automatizado. Spec §14: "a honestidade da análise pesa mais que o número bruto".

## 10. Documentação e entregáveis

- `README.md`: setup, comandos (`bun run test`, `test:load`, `test:mutation`, compose), endpoints, variáveis.
- `ARCHITECTURE.md`: tabela "decisão → código → como verificar"; ORM, mapeamento de `Money` e estratégia transacional justificados; trade-offs e alternativas rejeitadas; taxonomia; interpretações; **Limitações conhecidas** (seção 14), que lista o que não existe; desenho de auth; contrato de queda (6.9); registro de riscos com gatilho de revisão (p99 de espera de lock > 100 ms).
- ADRs curtos (Nygard; superseded nunca reescrito) para as ≈ 10 decisões grandes.

## 11. Estrutura e processos

- `docker-compose.yml`: `postgres`, `localstack` (ou MiniStack) com script de init das filas e do redrive, `migrate` (one-shot), `app` escalável (`--scale app=3`, portas em faixa), `init: true`.
- Bun não emite `design:paramtypes`: `@Inject(TOKEN)` explícito, `import type`, Biome `useImportType` desligado para não quebrar DI.
- Env `"false"` não vira `true` (validação com Zod); `EADDRINUSE` falha o teste em vez de bater em servidor velho.
- Código: `src/modules/{wallet,wagering,messaging,observability,auth}`, `src/database` (migrations SQL, runner, pool), `src/shared`.

## 12. Experimentos (nossos, rodam no build)

- **[E1]** Ordem wallet-primeiro com `ON CONFLICT` (padrão) contra claim-primeiro. Rajada de 200 duplicatas com pool 10: 503, p99, espera de lock. Só trocar se a ordem padrão reprovar.
- **[E2]** Claim com lease contra transação aberta, com o SQS parado sob carga HTTP: p99 do HTTP e vazão do publisher. O lease é o padrão (6.8).
- **[E3]** Custo do trigger deferido (última linha) numa wallet quente, com e sem, e com 100 mil lançamentos.
- **[E4]** Semáforo por wallet ligado e desligado.
- **[E5]** MikroORM v6 contra v7 matando backends no meio da transação (o teste de pool de 6.9), primeira tarefa do build, 1 a 2 h. Se a v6 reprovar: ORM na periferia e `TransactionRunner` própria sobre `pg.Pool` (6.2).
- **[E6]** Listener de `error` do pool com cliente ocioso morto: o processo continua vivo?
- **[E7]** Semântica de falha parcial do `SendMessageBatch` no emulador para o mesmo `MessageGroupId`: prefixo contra só a cabeça.
- Decisão de política, não experimento: `REFUND` depois de `WIN` aceito e documentado (6.6).

## 13. Pontos em aberto do desenho

- Os experimentos E1 a E7 (seção 12).
- Se a v6 do MikroORM segura o pool com conexões mortas (E5, 6.2).
- O ordenamento do batch com falha parcial (E7, 6.8).
- O custo do trigger deferido (E3, 6.5).
- O prazo do build e a linha de corte (seção 15).

## 14. Interpretações a documentar e limitações previstas

**Interpretações (spec §7: "qualquer interpretação adicional deve ser documentada")**

1. Uma reversão `PROCESSED` por transação referenciada, de qualquer tipo.
2. `REFUND` e `ROLLBACK` exigem valor igual ao da referência.
3. Dependente de referência pendente também espera; expiração distingue `REFERENCE_NOT_FOUND` de `REFERENCE_NOT_READY`.
4. `WALLET_NOT_FOUND` em submissão: 422 sem persistir e sem reservar a chave.
5. `REFUND` depois de `WIN` na mesma BET é aceito.
6. Replay devolve o estado persistido, com o saldo observado no desfecho.
7. `FAILED` só para violação de invariante conhecida; erro transitório ou desconhecido nunca é persistido como `FAILED` (no HTTP o desconhecido é 500 não retentável; no SQS esgota em 8 falhas e vai à DLQ sem `FAILED`).
8. TTL do `PENDING_REFERENCE` absoluto de 1 h, em tempo, avaliado depois da referência, com carência de 10 min após queda.
9. `version` e `OPENING`: versão 1 com saldo inicial > 0 tem entrada de abertura; saldo 0 não tem entrada e a primeira vai à versão 2.
10. `LOSS` aceita valor ≥ 0 e não gera lançamento.
11. `WIN` e `LOSS` com referência exigem uma `BET` do mesmo provider, jogador, wallet, moeda e rodada; `BET` com referência é ignorada.
12. `CURRENCY_MISMATCH` persiste a moeda do pedido; o saldo devolvido no replay está na moeda da wallet.

**Limitações previstas**

- Ordem de publicação é por wallet e best-effort sob falha parcial do lote; consumidores devem ordenar por `walletVersion` e deduplicar por `eventId`.
- Auth não implementada (porta e desenho).
- Reversão parcial fora de escopo; testes de carga em notebook, não em produção.
- Wallet quente tem teto de vazão dado pelo commit (fsync); documentado com medição.
- Referência que chega depois do `REJECTED` não reverte nada.
- Mensagem veneno transitória bloqueia o grupo da wallet por ≈ 4 min.
- Queda maior que a retenção da fila de comandos (padrão 4 dias) perde mensagem no SQS: configurar a retenção máxima.
- Perda de commits num failover assíncrono do PostgreSQL está fora do controle da aplicação.
- `/health/ready` conforme a spec tira a instância da rotação quando só o SQS cai.

## 15. Para o builder

**Minhas chamadas (conferir ao ler):** nomes `REVERSAL_WOULD_OVERDRAW`, `REFERENCE_NOT_READY`, `EXTERNAL_TRANSACTION_CONFLICT`, `WALLET_BUSY`; backoff do `PENDING_REFERENCE` e TTL de 1 h; carência de 10 min; lease de 30 s; lote de claim 100 e de envio 10; semáforo 1/200/5 s; timeout de handler de 15 s; 8 falhas próprias antes da DLQ e `maxReceiveCount` 50; UUIDv7 por `Bun.randomUUIDv7()` atrás de `IdGenerator`; MikroORM v6 como ponto de partida.
**Em aberto, do builder:** SQL exato do claim por prefixo de aggregate; como isolar capacidade por papel (pools separados ou semáforos); formato do `docker-compose` para `--scale`; tamanhos de pool e timeouts depois da primeira medição; tabela `message_failures` (ou coluna) e sua limpeza.
**Linha de corte, se o tempo apertar [minha chamada; o prazo do build é pergunta aberta ao autor]:** P0 núcleo da rubrica (schema, lock, idempotência, reversões, consumer, outbox, worker, API, e a documentação mínima escrita junto de cada módulo, não no fim); P1 testes de concorrência com processos reais, chaos de queda e guarda de ambiente; P2 mutação e `test:load`; P3 ADRs além dos 4 principais, E3, E4 e E7.
**Ordem sugerida:** teste de conexões mortas nas duas versões do ORM (E5/E6) → schema e migrations com testes de schema em SQL cru → `Money` e domínio → use case com lock, claim e idempotência → HTTP → inbox e consumer com disjuntor → outbox e publisher → worker de pendentes (já agendado) → reconciliação → observabilidade → cenários de concorrência e caos → mutação → carga → docs.
