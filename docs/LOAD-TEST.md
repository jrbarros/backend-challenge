# Teste de carga

- **Perfil:** full
- **Início:** 2026-11-29T15:26:11.327Z
- **Resultado:** execução **VÁLIDA**.

## Leitura dos resultados

*Esta seção foi escrita à mão e vale só para esta execução. O resto do documento é gerado por `bun run test:load`.*

**O que a execução mostra.** Em 11 fases de carga, um corte da fila e uma pausa do banco, nenhuma das 1512 carteiras divergiu do que o cliente recebeu. 751 requisições ficaram sem desfecho (503 ou conexão cortada); o reenvio com a mesma chave encontrou 1 já gravada e gravou as outras 750, sem duplicar nenhuma. Com três processos numa máquina só e o gerador ao lado, o serviço sustentou cerca de 650 req/s em muitas carteiras (508, 650 e 661 req/s com 8, 32 e 128 usuários, com p99 de 41 ms, 123 ms e 434 ms) e cerca de 200 req/s numa carteira só, que é atendida uma transação por vez. As rajadas de L-3 (2 107 a 7 917 req/s) são o mesmo pedido repetido: quase tudo é replay, respondido sem trabalho novo, e não é a vazão do serviço. A outbox acompanhou a carga até 32 usuários (lag de 0,7 s e 2,8 s), atrasou 33 s com 128 usuários, que é além da saturação, voltou sozinha nas fases seguintes e estava vazia antes de L-6; em L-4, a 630 req/s, atrasou 8 s. Com a fila cortada por 60 s o backlog chegou a 40 712 eventos e voltou ao nível anterior 38 s depois da volta da fila. Com o Postgres pausado por 10 s houve 659 respostas 503, nenhum outro erro, e o serviço ficou pronto 3,7 s depois.

**O que os números têm de ruim, e fica dito.** A outbox atrasa na saturação porque o publisher divide o processo e o pool com as requisições; o ADR 0011 mede isso e mede a alternativa (instâncias só com o papel de publisher). A fase aberta a 60% (396 req/s) teve p95 de 729 ms e p99 de 1 073 ms, pior que a de 80% (p99 de 544 ms), com p50 de 20 ms nas duas: ela começa com o backlog da fase anterior ainda sendo drenado, e é provável que a drenagem dispute o banco com as requisições, mas essa causa não foi isolada. E a vazão de uma mesma fase muda muito de uma execução para outra nesta máquina: a de 128 usuários deu 634, 815 e 661 req/s nas três últimas.

**Como se chegou a esta execução.** É a sétima completa. As seis anteriores não são o relatório porque cada uma mostrou um defeito, e o que elas acharam mudou o código:

- A primeira foi inválida: uma carteira com 955,00 no banco contra 956,00 esperados. O defeito era do gerador, que contava um 503 como "não aplicado" quando o commit tinha acontecido. Desde então ele reenvia com a mesma chave antes de conferir, como faria um provedor.
- Da segunda à quinta a outbox ficou para trás a execução inteira, até dez minutos. Eram quatro defeitos do publisher, um escondendo o outro (ADR 0011): o limite de tempo do SDK da AWS só avisava, e uma chamada sem resposta parava o publisher para sempre; o plano do claim seguia estatísticas tiradas com a outbox vazia (1,5 s por claim); cada carteira era uma chamada à fila; e com a fila fora o publisher percorria o backlog sem parar.
- Na sexta a outbox atrasava na saturação e não voltava mais: o lag foi de 37 s a 563 s, e dois minutos sem carga não bastaram para drenar. O que um claim lia crescia com o backlog (221 ms com 100 000 eventos pendentes de 50 carteiras). Corrigido, é o que esta execução mede.
- Uma medição feita entre as execuções saiu invertida por causa do ambiente: o emulador de SQS guardava na memória as filas de um dia inteiro de testes (8 GB) e respondia devagar. As suítes passaram a apagar as próprias filas, e a sexta e a sétima execuções partiram de um emulador recém-criado.

**O que não dá para concluir** está na última seção. Em resumo: é um laptop, com o gerador e o serviço na mesma máquina, a fila emulada, `fsync` desligado e fases de um minuto.

## Ambiente

| Item | Valor |
|---|---|
| CPU | Apple M3 Pro, 11 núcleos |
| Memória | 18 GB |
| Sistema operacional | Darwin 27.2.0 arm64 |
| Bun | 1.3.5 |
| Docker | Docker version 29.1.3, build f52814d |
| PostgreSQL | PostgreSQL 16.16 (Debian 16.16-1.pgdg13+1) on aarch64-unknown-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit |
| fsync | off |
| synchronous_commit | on |
| shared_buffers | 128MB |
| max_connections | 300 |
| Instâncias do app | 3 |
| Commit | 0cf2b6cd3575d605d067e38aecfc30e0a76041eb |
| perfil | full |
| alvo | app |

## Metodologia

O gerador é um script em Bun que usa `fetch` com conexões persistentes. Cada fase tem um cenário, um modo de carga, aquecimento, regime e esfriamento. Só o regime entra nos números, mas toda requisição entra no registro do cliente que a reconciliação usa no fim.

- **Laço aberto:** a taxa de chegada é constante e a latência é medida a partir do instante *planejado* do envio, não do instante em que a requisição saiu. Se o sistema trava, a fila aparece nos percentis em vez de ficar escondida (omissão coordenada).
- **Laço fechado:** N usuários concorrentes; cada um envia a próxima requisição quando a anterior termina. Mede o que o sistema sustenta com essa concorrência, mas esconde a fila de espera. Cada fase diz qual laço usou.
- **Desfechos:** `ok` (2xx), `negócio` (422, resultado válido e não erro), `conflito` (409, só onde esperado), `503` (contrapressão, contada à parte) e `erro` (qualquer outro 5xx, tempo esgotado ou conexão recusada). A taxa de erro conta só `erro`. Os percentis são calculados sobre `ok`, `negócio` e `conflito`: a latência de um 503 ou de um tempo esgotado não é a latência do serviço.
- **Desfechos desconhecidos:** um 503 ou uma conexão que cai não dizem se a transação foi gravada: o commit pode ter acontecido e a resposta se perdido. Antes da conferência, cada requisição nessa situação é reenviada com a mesma chave de idempotência, como faria um provedor, até ter uma resposta definitiva, e é essa resposta que entra no registro do cliente. A seção de reconciliação diz quantas foram e o que o reenvio encontrou.
- **Correção sob carga:** ao fim, o banco é comparado com o registro do cliente. Para cada carteira, o saldo tem de ser o inicial mais os efeitos que o cliente recebeu como processados (replays não contam efeito); o ledger tem de bater com o saldo; nenhuma chave de idempotência pode ter duas transações; o dinheiro total tem de ser conservado; e os invariantes do sistema têm de valer. Qualquer divergência torna a execução inválida e o programa sai com código 1.

Alvo: a aplicação em http://127.0.0.1:57111, http://127.0.0.1:57112, http://127.0.0.1:57113. Perfil full: 11 fases. Semente do gerador: 42 mais o índice da fase, o que repete a sequência de requisições (não os tempos). As taxas do laço aberto são 60% e 80% da maior vazão das fases fechadas de L-1. As carteiras de cada fase são só dela; o registro do cliente é o de todas as fases. A aplicação são três processos com todos os papéis e a configuração padrão do serviço: os tempos reduzidos que a suíte de testes usa não se aplicam aqui. O Postgres e o LocalStack são os da infraestrutura de teste, atrás de proxies TCP que as fases L-7 e L-8 cortam; cada proxy roda num processo próprio, fora do gerador.

## Fases

### L-1 muitas wallets, fechado 8

| Métrica | Valor |
|---|---|
| Laço | fechado, 8 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 30450 |
| Vazão (ok) | 507.5 req/s |
| p50 | 14.2 ms |
| p95 | 27.8 ms |
| p99 | 41.2 ms |
| p99.9 | 66.9 ms |
| máximo | 93.7 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 0.7 s |

### L-1 muitas wallets, fechado 32

| Métrica | Valor |
|---|---|
| Laço | fechado, 32 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 38978 |
| Vazão (ok) | 649.6 req/s |
| p50 | 44.6 ms |
| p95 | 86.4 ms |
| p99 | 123.1 ms |
| p99.9 | 226.1 ms |
| máximo | 331.3 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 2.8 s |

### L-1 muitas wallets, fechado 128

| Métrica | Valor |
|---|---|
| Laço | fechado, 128 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 39644 |
| Vazão (ok) | 660.7 req/s |
| p50 | 180.1 ms |
| p95 | 315.1 ms |
| p99 | 434.2 ms |
| p99.9 | 618.5 ms |
| máximo | 827.7 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 33.2 s |

### L-1 muitas wallets, aberto a 60% da saturação

| Métrica | Valor |
|---|---|
| Laço | aberto, 396 req/s |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 23760 |
| Vazão (ok) | 396.0 req/s |
| p50 | 21.2 ms |
| p95 | 729.2 ms |
| p99 | 1072.9 ms |
| p99.9 | 1370.2 ms |
| máximo | 1626.9 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 36.2 s |

### L-1 muitas wallets, aberto a 80% da saturação

| Métrica | Valor |
|---|---|
| Laço | aberto, 528 req/s |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 31680 |
| Vazão (ok) | 528.0 req/s |
| p50 | 19.5 ms |
| p95 | 262.0 ms |
| p99 | 543.6 ms |
| p99.9 | 722.4 ms |
| máximo | 940.6 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 4.5 s |

### L-2 wallet quente

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 11042 |
| Vazão (ok) | 184.0 req/s |
| p50 | 146.4 ms |
| p95 | 204.1 ms |
| p99 | 257.7 ms |
| p99.9 | 413.4 ms |
| máximo | 476.9 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 4.5 s |

### L-2 wallet quente (90%)

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 12715 |
| Vazão (ok) | 211.9 req/s |
| p50 | 92.2 ms |
| p95 | 259.0 ms |
| p99 | 310.2 ms |
| p99.9 | 407.2 ms |
| máximo | 469.4 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 0.2 s |

### L-3 rajada de 50 em várias chaves

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 126436 |
| Vazão (ok) | 2107.3 req/s |
| p50 | 2.2 ms |
| p95 | 47.8 ms |
| p99 | 69.4 ms |
| p99.9 | 117.8 ms |
| máximo | 304.0 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 0.2 s |

### L-3 rajada de 200 em várias chaves

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 255398 |
| Vazão (ok) | 4256.6 req/s |
| p50 | 1.8 ms |
| p95 | 37.2 ms |
| p99 | 64.7 ms |
| p99.9 | 90.9 ms |
| máximo | 208.1 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 0.2 s |

### L-3 rajada de 200 numa chave quente

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 475002 |
| Vazão (ok) | 7916.7 req/s |
| p50 | 2.6 ms |
| p95 | 6.4 ms |
| p99 | 9.2 ms |
| p99.9 | 17.5 ms |
| máximo | 51.6 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 0.1 s |

### L-4 mix com replays e conflitos

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 39758 |
| Vazão (ok) | 630.0 req/s |
| p50 | 33.4 ms |
| p95 | 76.1 ms |
| p99 | 110.8 ms |
| p99.9 | 165.1 ms |
| máximo | 252.2 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 1959 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 8.3 s |

## Reconciliação

Resultado: **ok**. 1512 carteiras conferidas contra o registro do cliente, sem divergência.

751 requisições terminaram em 503 ou sem resposta, o que não diz se a transação foi gravada. Reenviadas com a mesma chave antes da conferência: 1 já estava aplicada (o commit tinha acontecido e a resposta se perdeu), 750 foram aplicadas no reenvio, 0 foram rejeitadas e 0 continuaram sem resposta definitiva.

## Infraestrutura (L-5 a L-8)

### L-5 caminho SQS

3000 mensagens na fila de comandos: drenadas em 25.6 s, 117.1 mensagens por segundo. DLQ: 0. O tempo vai do primeiro envio até cada mensagem ter efeito ou estar na DLQ.

### L-6 outbox

| Publishers | Lag máximo | Tempo para drenar | Eventos por segundo |
|---|---|---|---|
| 3 | 35.9 s | já estava vazia | n/a |

### L-7 queda do SQS

Corte de 60 s com HTTP aberto sob carga. Backlog máximo da outbox: 40712. Recuperação, contada da volta do SQS até o backlog voltar ao nível de antes do corte: 38.3 s.

| Métrica | Valor |
|---|---|
| Laço | aberto, 330 req/s |
| Duração | aquecimento 10 s, regime 75 s, esfriamento 5 s |
| Requisições no regime | 24750 |
| Vazão (ok) | 330.0 req/s |
| p50 | 15.9 ms |
| p95 | 372.0 ms |
| p99 | 971.7 ms |
| p99.9 | 1231.1 ms |
| máximo | 1510.5 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | n/a |
| Lag máximo da outbox | n/a |

### L-8 PG pausado

Pausa de 10 s do Postgres com HTTP sob carga. 503 (contrapressão): 659. Outros erros: 0. Recuperação, contada da volta do Postgres até /health/ready responder 200: 3.7 s.

| Métrica | Valor |
|---|---|
| Laço | aberto, 330 req/s |
| Duração | aquecimento 10 s, regime 40 s, esfriamento 5 s |
| Requisições no regime | 13200 |
| Vazão (ok) | 313.5 req/s |
| p50 | 23.8 ms |
| p95 | 7154.9 ms |
| p99 | 7942.6 ms |
| p99.9 | 8073.9 ms |
| máximo | 8266.7 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 659 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | n/a |
| Lag máximo da outbox | n/a |

## O que não se pode concluir

- O gerador e o sistema rodam na mesma máquina e conversam por loopback: a CPU é disputada entre os dois e a rede não aparece nos números.
- O LocalStack não é o SQS real: a latência, a vazão e o comportamento de FIFO dele não valem para a AWS.
- A duração curta de cada fase (dezenas de segundos) não mostra degradação lenta, vazamentos nem o efeito de manutenção do banco.
- Nas fases marcadas como laço fechado, a latência não inclui a fila que o gerador teria formado: só o laço aberto mede isso.
- Os picos são amostras de uma execução, não limites do sistema: vale para a latência máxima, o lag da outbox e o backlog.
- O ack HTTP não mede o consumidor: uma resposta 2xx diz que o pedido foi aceito e gravado, não que o evento foi publicado nem que o consumidor terminou.
- Não há comparação com outro hardware, outra versão do Postgres nem outra configuração; os números valem para esta máquina e para os parâmetros do banco registrados acima (em particular `fsync` e `synchronous_commit`).
