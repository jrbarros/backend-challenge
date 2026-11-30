# Gravações agrupadas e proteção contra saturação — 29/11/2026

Benchmarks executados sobre alterações locais baseadas no commit `6617b1f`. Benchmark em três réplicas com todos os papéis, Bun 1.4.5, PostgreSQL 19 e LocalStack 4.14, inteiramente na rede Docker. Banco e fila foram recriados entre as três variantes da comparação. `fsync` e `synchronous_commit` permaneceram ligados.

## O que foi implementado

- Os dois eventos de uma operação financeira usam um INSERT com múltiplas linhas, dentro da mesma transação.
- O publisher mantém os envios concorrentes e agrupa resultados já concluídos por até 5 ms, ou até atingir o paralelismo configurado. Um envio lento não segura a confirmação dos rápidos.
- O pool principal tem admissão global: no máximo DB_POOL_MAX operações ativas, DB_QUEUE_MAX aguardando e um prazo de DB_QUEUE_WAIT_MS. Excesso recebe 503 SERVICE_BUSY e Retry-After, sem abrir o circuit breaker. Leituras e transações compartilham esse limite; publisher e health têm conexões próprias.
- As métricas database_admission_active, database_admission_queued e database_admission_rejected_total mostram o estado da admissão.
- Foi corrigida uma corrida no total de retentativas do publisher: atualizações concorrentes com += await podiam sobrescrever o contador.
- Foi corrigido um travamento de encerramento já reproduzível no código original: conexões que ficavam ociosas depois do início de close podiam aguardar o keep-alive de 65 s. A limpeza de conexões ociosas agora acompanha o fechamento, sem abortar respostas ativas.

## Comparação antes/depois

Esta comparação usa 100 ms como limite de espera na admissão da versão nova. Cada fase tem aquecimento de 3 s, regime de 20 s nas fases fechadas ou 45 s na aberta, e esfriamento de 1 s. São 200 carteiras por fase. Entre fases, a outbox é deixada esvaziar. A semente e o gerador são os mesmos.

| Carga            | req/s aceitos antes | req/s aceitos depois | p99 antes | p99 depois | 503 antes/depois | Pendentes antes/depois |
| ---------------- | ------------------: | -------------------: | --------: | ---------: | ---------------: | ---------------------: |
| 8 clientes       |               839.4 |                967.2 |   28.2 ms |    24.4 ms |            0 / 0 |                0 / 202 |
| 32 clientes      |              1040.8 |                962.4 |  131.6 ms |   118.0 ms |           0 / 11 |            6999 / 5741 |
| 128 clientes     |               923.0 |               1004.6 |  551.6 ms |   288.2 ms |         0 / 1344 |           7898 / 12916 |
| 800 req/s aberto |               798.2 |                768.9 | 5271.6 ms |   272.3 ms |        82 / 1401 |            3639 / 2748 |

Todos os saldos e invariantes foram conferidos: 800 carteiras por variante, sem divergência ou erros inesperados. Os percentis da tabela são das respostas aceitas; os 503 ficam separados. A taxa conta as respostas dos pedidos iniciados na janela de regime, mesmo quando terminam depois dela. Portanto, vazão isolada não prova capacidade sustentável: p99, recusas e backlog também precisam acompanhar.

O resultado mais claro é a proteção contra filas longas. A 800 req/s, o p99 das respostas aceitas caiu de 5,27 s para 272 ms, ao custo de mais recusas (82 para 1.401). O pico de vazão não teve ganho consistente: algumas concorrências melhoraram e outras pioraram. Esta rodada não prova aumento da capacidade sustentável para além de 1.000 req/s.

Na fase com 32 clientes, as confirmações por claim caíram aproximadamente de 10,47 para 4,99 (52% a menos), conforme pg_stat_statements. O ganho de chamadas SQL é real, mas não equivale automaticamente ao mesmo ganho de requisições por segundo.

Uma primeira variante esperava todos os envios de cada grupo antes de continuar. Apesar de reduzir as confirmações, aumentou o backlog (13.693 eventos ao fim da fase de 32 clientes, contra 6.999 antes). Foi substituída pelo agrupamento temporizado com workers em fluxo contínuo; a versão final terminou essa fase com 5.741 eventos. O resultado dessa variante descartada está em after-batching.json.

## Chegada fixa de 1.000 req/s

Ensaios adicionais de 60 s de regime, 5 s de aquecimento e 1 s de esfriamento, no banco já aquecido pela comparação, com uma amostra por segundo da outbox. A fila de eventos estava vazia antes de cada ensaio. Requisições recusadas foram repetidas depois da fase com as mesmas chaves antes de conferir os saldos.

| Espera na admissão | Aceitos/s no regime | p99 aceitos | 503 no regime | p99 dos 503* | Pico de pendentes | Pico de lag | Conferência |
| ------------------ | ------------------: | ----------: | ------------: | -----------: | ----------------: | ----------: | ----------- |
| 100 ms             |               799.5 |    382.3 ms |         12030 |     454.1 ms |             11644 |      9.02 s | OK          |
| 250 ms             |               525.1 |    848.6 ms |         28493 |     634.6 ms |              5348 |      7.22 s | OK          |

*O p99 dos 503 inclui aquecimento, regime, esfriamento e eventuais reenvios. O prazo de admissão limita a espera nessa fila, não todo o tempo de HTTP ou o atraso do cliente.

O campo drainSeconds dos JSONs destes ensaios começa ao fim da fase e inclui reenvios, reconciliação e espera pela outbox: não é uma medida isolada da velocidade de drenagem. Não houve divergências; todos os pedidos sem desfecho definitivo foram resolvidos por reenvio, sem duplicar efeitos.

O padrão final permanece **DB_QUEUE_WAIT_MS=100**, com DB_QUEUE_MAX=64. O ensaio de 250 ms foi pior nesta bancada (mais recusas e p99 maior) e não foi adotado. Isso é uma escolha de resposta à saturação, não uma alegação de maior capacidade. (Depois mudou: no servidor, onde o limite é o disco, a espera de 500 ms com fila de 128 e o pool de 20 foram melhores, e o padrão é esse desde o `docs/adr/0014-pool-and-wal-budget.md`. O ensaio acima foi feito no notebook, onde o limite é a CPU.)

## Validação

- Na verificação final diretamente no diretório do projeto, **91 testes passaram, zero falhas**, incluindo admissão, publisher, metadados, trabalho multi-instância, restart sob carga e encerramento. Typecheck passou.
- 132 testes isolados passaram na primeira implementação (configuração, catálogo de erros, operações financeiras, atomicidade, outbox e admissão).
- A rodada de concorrência/caos/meta encontrou o teste de rajada incompatível com a nova contrapressão e o travamento de shutdown preexistente. O cliente de C-4 agora repete exclusivamente SERVICE_BUSY com a mesma chave e continua conferindo todos os 600 efeitos; C-8 foi corrigido no serviço, sem aumentar a carência.
- Após a correção de HTTP, 5 testes de encerramento, restart sob carga e trabalho multi-instância passaram.
- Na validação do publisher final, C-6, C-7 e X-7 passaram; o teste de falha permanente foi ajustado para esperar o fim do ciclo antes de ler a confirmação no banco, pois a entrega à fila pode antecedê-la. Os 19 testes finais do publisher passaram.
- Os 38 meta-testes passaram.
- Os testes cobrem resultados mistos de SQS, recuperação por lease, ausência de marcação sem prova de entrega, erro inesperado com envios ainda ativos, ordem dos eventos, rollback, fila expirada que nunca executa e saturação sem abrir o circuit breaker.

A suíte completa de aproximadamente 1.200 testes e o perfil full de 20 minutos não foram rodados: a validação foi direcionada aos módulos alterados e ao benchmark de gravações, conforme a preferência por testes isolados.

## Limites e riscos

As comparações são rodadas individuais numa máquina compartilhada, sem ordem alternada e sem intervalo estatístico. Os ensaios de 1.000 req/s são sequenciais, com o histórico crescendo, então diferenças pequenas entre parâmetros não provam causalidade. LocalStack não representa o SQS real.

Um crash pode deixar até OUTBOX_PARALLELISM chamadas já enviadas e ainda não marcadas (até 50 eventos no padrão de cinco chamadas). Os mesmos eventIds e leases preservam o mecanismo de deduplicação e recuperação. A limitação de ordenação após falha parcial de batch continua a mesma do ADR 0008.

A admissão protege a resposta à sobrecarga e pode recusar mais pedidos do que o pool anteriormente enfileirava por segundos. Ela não cria capacidade. Os ensaios mostram que ainda há trabalho para sustentar 1.000 req/s sem recusas e sem acumular eventos.

## Reprodução

A bancada usou os cenários, o cliente, o registro de resultados e a reconciliação do próprio projeto (`test/load/lib`), chamados por dois scripts de medição (bench.ts e soak.ts). Esses scripts, o compose da bancada e os JSONs de cada execução não fazem parte deste repositório: o que fica registrado são os números das tabelas acima, o método e os limites. As imagens foram construídas do código alterado como wagering:perf-batched e wagering-load:perf-batched; a imagem original wagering:local foi mantida para comparação.

A bancada foi um projeto Docker próprio (wagering-perf-diag), sem portas publicadas e com volume próprio, removido depois das medições. Os demais serviços Docker não foram alterados. Consulte o ADR 0012 para as decisões de implementação e os parâmetros DB_QUEUE_MAX / DB_QUEUE_WAIT_MS no README.

## Agrupamento do finalizador — 30/11/2026

O finalizador de operações APPLY agora envia cinco escritas em uma chamada SQL: estado terminal da transação, ledger, saldo/versão, dois eventos e agendamento dos dependentes. Um BET HTTP novo cai de onze para sete chamadas ao driver. O ORM, o pool e o controle de admissão permanecem os mesmos. Os repositories compartilham os mesmos construtores de SQL entre a execução individual e a agrupada; a implementação não usa o monkey patch da pesquisa.

O estudo anterior, baseado em `c7aca35`, comparou oito variantes duas vezes, em ordem inversa na segunda passagem. Com uma instância apenas HTTP, oito clientes e 200 carteiras, a mediana foi de 1.503,2 req/s no caminho atual e 1.818,6 req/s agrupando as escritas (+21,0%). O p99 mediano passou de 13,33 para 11,61 ms. São janelas de 10 s após 5 s de aquecimento, em máquina compartilhada, com fsync e synchronous_commit ligados. Esses resultados são do protótipo isolado e não podem ser comparados diretamente à tabela integrada acima. A retirada apenas do fork externo teve +4,4%, com intervalos sobrepostos, e ficou fora desta mudança.

O helper exige escritas independentes: CTEs compartilham snapshot e não têm ordem de execução garantida. O claim e o lock acontecem antes; a atualização de dependentes exclui explicitamente a transação que está sendo finalizada. A versão da carteira e as quantidades de linhas afetadas continuam sendo conferidas antes do commit, e as constraints deferred continuam ativas.

A regressão do driver falhou com onze chamadas antes da alteração e passou com sete depois. Os testes financeiros também cobrem erros SQL, escritas silenciosamente suprimidas, evento parcialmente inserido, concorrência, replay, reversões e resolução pelo worker. A suíte completa e o perfil full de carga não foram executados nesta alteração.

Consulte o ADR 0013. A análise detalhada, os JSONs e os protótipos desse estudo não fazem parte deste repositório.

### Conferência da implementação incorporada

Em 30/11, a implementação final foi comparada com `c7aca35` em duas rodadas de quatro execuções na ordem antes/depois/depois/antes, usando a mesma bancada HTTP isolada descrita acima. A primeira usou regime de 10 s; devido à dispersão observada, a segunda usou 30 s, sem descartar a primeira. Cada execução abriu um processo novo e um banco novo; o setup de todas criou as carteiras com quatro workers. Aquecimento de 5 s, cooldown de 1 s, 8 clientes, 200 carteiras e semente 42. O servidor foi carregado diretamente de cada imagem, sem o patch SQL do estudo anterior; apenas contadores do driver/forks e controles de validação estavam instrumentados.

| Janela | Código                    | req/s nas duas execuções | Mediana req/s | Mediana dos p99 | Chamadas/BET | Forks/BET |
| ------ | ------------------------- | -----------------------: | ------------: | --------------: | -----------: | --------: |
| 10s    | c7aca35                   |            1496.9 / 1534 |        1515.5 |        12.56 ms |           11 |         2 |
| 10s    | Implementação incorporada |          1832.7 / 1457.8 |        1645.2 |        14.94 ms |            7 |         2 |
| 30s    | c7aca35                   |          1429.2 / 1662.1 |        1545.6 |        12.66 ms |           11 |         2 |
| 30s    | Implementação incorporada |          1679.7 / 1684.4 |        1682.1 |        13.29 ms |            7 |         2 |

A mediana de throughput da rodada de 30 s variou +8.8% em relação à base. Na rodada de 10 s, o código novo teve uma execução de 1.832,7 req/s e outra de 1.457,8 req/s: há dispersão relevante, e não se deve prometer um ganho percentual fixo. Todas as execuções terminaram sem erro ou 503 na janela medida, com as 200 carteiras conciliadas e verificações de replay, conflito, rollback, retry e timeouts aprovadas. `fsync` e `synchronous_commit` continuaram ligados. A redução de chamadas está confirmada; a bancada isolada e compartilhada não estabelece capacidade sustentável com todos os papéis ativos. Os resultados brutos e o harness dessa conferência não fazem parte deste repositório; as duas execuções de cada caso estão na tabela.

Validação da alteração: a primeira rodada teve 136 testes aprovados; a rodada seguinte, com as quatro novas regressões de escritas suprimidas e os cenários de concorrência, teve 35 aprovados. Há testes repetidos entre as rodadas. Typecheck aprovado. Nenhuma migração de schema foi necessária.

Depois dessa alteração, a suíte completa (`bun run test:all`) e o `bun scripts/compose-smoke.ts` foram executados: 1.239 testes aprovados, nenhum pulado, nenhuma falha, e o smoke aprovado. O perfil full de carga continua sem ter sido executado.

## Medição em servidor — 30/11/2026

O código com as duas mudanças (commit `1f32f05`) foi medido num servidor de 32 núcleos, com commit durável num SSD SATA, por uma bancada que só usa o contrato do enunciado. O relatório é `docs/SERVER-BENCH.md`.

Com três réplicas, um laço fechado de 32 usuários ficou em 1.801 requisições por segundo na mediana de sete execuções (de 1.053 a 1.925), e uma carteira quente em 145 por segundo. Em laço aberto nada é recusado até 900 por segundo; de 1.100 em diante a admissão recusa de 6% a 70%, conforme o momento. Em oito execuções nenhuma carteira divergiu, e as 77.325 requisições que receberam 503 foram aplicadas uma vez no reenvio.

Isso não é uma comparação de antes e depois: o código anterior às mudanças não foi medido nesse servidor. O que a medição mostra é o limite daquela máquina, que é o disco (de 92% a 101% ocupado no pico), e que a admissão recusa em vez de enfileirar quando ele não dá conta.
