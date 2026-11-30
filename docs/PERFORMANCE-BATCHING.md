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

| Carga | req/s aceitos antes | req/s aceitos depois | p99 antes | p99 depois | 503 antes/depois | Pendentes antes/depois |
|---|---:|---:|---:|---:|---:|---:|
| 8 clientes | 839.4 | 967.2 | 28.2 ms | 24.4 ms | 0 / 0 | 0 / 202 |
| 32 clientes | 1040.8 | 962.4 | 131.6 ms | 118.0 ms | 0 / 11 | 6999 / 5741 |
| 128 clientes | 923.0 | 1004.6 | 551.6 ms | 288.2 ms | 0 / 1344 | 7898 / 12916 |
| 800 req/s aberto | 798.2 | 768.9 | 5271.6 ms | 272.3 ms | 82 / 1401 | 3639 / 2748 |

Todos os saldos e invariantes foram conferidos: 800 carteiras por variante, sem divergência ou erros inesperados. Os percentis da tabela são das respostas aceitas; os 503 ficam separados. A taxa conta as respostas dos pedidos iniciados na janela de regime, mesmo quando terminam depois dela. Portanto, vazão isolada não prova capacidade sustentável: p99, recusas e backlog também precisam acompanhar.

O resultado mais claro é a proteção contra filas longas. A 800 req/s, o p99 das respostas aceitas caiu de 5,27 s para 272 ms, ao custo de mais recusas (82 para 1.401). O pico de vazão não teve ganho consistente: algumas concorrências melhoraram e outras pioraram. Esta rodada não prova aumento da capacidade sustentável para além de 1.000 req/s.

Na fase com 32 clientes, as confirmações por claim caíram aproximadamente de 10,47 para 4,99 (52% a menos), conforme pg_stat_statements. O ganho de chamadas SQL é real, mas não equivale automaticamente ao mesmo ganho de requisições por segundo.

Uma primeira variante esperava todos os envios de cada grupo antes de continuar. Apesar de reduzir as confirmações, aumentou o backlog (13.693 eventos ao fim da fase de 32 clientes, contra 6.999 antes). Foi substituída pelo agrupamento temporizado com workers em fluxo contínuo; a versão final terminou essa fase com 5.741 eventos. O resultado dessa variante descartada está em after-batching.json.

## Chegada fixa de 1.000 req/s

Ensaios adicionais de 60 s de regime, 5 s de aquecimento e 1 s de esfriamento, no banco já aquecido pela comparação, com uma amostra por segundo da outbox. A fila de eventos estava vazia antes de cada ensaio. Requisições recusadas foram repetidas depois da fase com as mesmas chaves antes de conferir os saldos.

| Espera na admissão | Aceitos/s no regime | p99 aceitos | 503 no regime | p99 dos 503* | Pico de pendentes | Pico de lag | Conferência |
|---|---:|---:|---:|---:|---:|---:|---|
| 100 ms | 799.5 | 382.3 ms | 12030 | 454.1 ms | 11644 | 9.02 s | OK |
| 250 ms | 525.1 | 848.6 ms | 28493 | 634.6 ms | 5348 | 7.22 s | OK |

*O p99 dos 503 inclui aquecimento, regime, esfriamento e eventuais reenvios. O prazo de admissão limita a espera nessa fila, não todo o tempo de HTTP ou o atraso do cliente.

O campo drainSeconds dos JSONs destes ensaios começa ao fim da fase e inclui reenvios, reconciliação e espera pela outbox: não é uma medida isolada da velocidade de drenagem. Não houve divergências; todos os pedidos sem desfecho definitivo foram resolvidos por reenvio, sem duplicar efeitos.

O padrão final permanece **DB_QUEUE_WAIT_MS=100**, com DB_QUEUE_MAX=64. O ensaio de 250 ms foi pior nesta bancada (mais recusas e p99 maior) e não foi adotado. Isso é uma escolha de resposta à saturação, não uma alegação de maior capacidade.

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

Os scripts bench.ts e soak.ts usam os cenários, o cliente, o registro de resultados e a reconciliação do próprio projeto. Os JSONs e a configuração completa da bancada foram preservados em analysis/research_notes/implementacao-performance-2026-11-29, no diretório pai deste repositório. As imagens foram construídas do código alterado como wagering:perf-batched e wagering-load:perf-batched; a imagem original wagering:local foi mantida para comparação.

A bancada é o projeto Docker wagering-perf-diag, sem portas publicadas e com volume próprio. Seus arquivos foram usados em /tmp/jungle-perf-diag. Os demais serviços Docker não foram alterados. Consulte o ADR 0012 para as decisões de implementação e os parâmetros DB_QUEUE_MAX / DB_QUEUE_WAIT_MS no README.
