# Teste de carga

- **Perfil:** full
- **Início:** 2026-11-29T17:02:55.541Z
- **Resultado:** execução **VÁLIDA**.

## Leitura dos resultados

*Esta seção foi escrita à mão e vale só para esta execução. O resto do documento é gerado por `bun run test:load`.*

**O que a execução mostra.** É a mesma aplicação da execução anterior, agora com PostgreSQL 19.0 e Bun 1.4.5. Em 11 fases de carga, um corte da fila e uma pausa do banco, nenhuma das 1512 carteiras divergiu do que o cliente recebeu. 759 requisições ficaram sem desfecho (503 ou conexão cortada); o reenvio com a mesma chave gravou as 759, e nenhuma tinha sido gravada antes. Com três processos numa máquina só e o gerador ao lado, o serviço sustentou cerca de 845 req/s em muitas carteiras (767, 845 e 845 req/s com 8, 32 e 128 usuários, com p99 de 23 ms, 85 ms e 325 ms) e de 193 a 297 req/s numa carteira só, que é atendida uma transação por vez. As rajadas de L-3 (2 752 a 7 819 req/s) são o mesmo pedido repetido: quase tudo é replay, respondido sem trabalho novo, e não é a vazão do serviço. Com a fila cortada por 60 s o backlog chegou a 57 678 eventos e voltou ao nível anterior 38 s depois da volta da fila. Com o Postgres pausado por 10 s houve 703 respostas 503, nenhum outro erro, e o serviço ficou pronto 4,2 s depois.

**O que os números têm de ruim, e fica dito.** A outbox é o ponto fraco desta execução. Acompanhou a carga só com 8 usuários (lag de 0,4 s). Atrasou 15 s com 32 usuários e 52 s com 128, continuou para trás nas fases seguintes (93 s na fase aberta a 80%), chegou a 153 s durante as rajadas e só voltou a ficar em dia em L-4; estava vazia antes de L-6. Enquanto isso nada se perde nem sai de ordem: os eventos esperam no banco. São dois limites, os dois medidos à parte nesta mesma stack (ADR 0011):

- *O publisher divide o processo com as requisições.* A saturação chega já com 32 usuários. A 877 req/s escrevem-se cerca de 1 640 eventos por segundo e publicam-se 880; a 796 req/s o backlog ainda cresce (1 240 publicados contra 1 520 escritos); sem carga, os mesmos três publishers publicam de 3 200 a 4 100 por segundo. Com o papel de publisher em duas instâncias próprias o atraso cai à metade, mas não some.
- *Uma carteira é publicada dez eventos por vez, uma chamada depois da outra.* Uma carteira quente que começa a fase com a outbox em dia é acompanhada (medido a 275 req/s). Nesta execução a fase começou com 93 s de atraso. Numa repetição dessa sequência, enquanto o backlog antigo saía, o da carteira quente cresceu; dali em diante ela recebia cerca de 550 eventos por segundo e tinha 390 publicados. O pico de 153 s é esse backlog de uma carteira só, saindo durante as rajadas.

As fases de laço aberto mostram a fila que o laço fechado esconde: p99 de 1 114 ms a 506 req/s e de 1 037 ms a 675 req/s, com p50 de 67 ms e 304 ms.

**Comparação com a execução anterior** (a sétima, com PostgreSQL 16.16 e Bun 1.3.5, commit `0cf2b6c`). As requisições ficaram mais rápidas: 845 contra 661 req/s na saturação, com p99 de 325 ms contra 434 ms, e 297 contra 212 req/s na carteira quente. A outbox ficou mais atrás: pico de 153 s contra 36 s. A troca de versões acelerou as requisições e não os publishers (880 eventos por segundo publicados na saturação agora, 910 antes), então os mesmos dois limites pesam mais. Parte da diferença pode ser só variação: sem mudança de código, a fase de 128 usuários deu 634, 815 e 661 req/s nas três execuções anteriores.

**Como se chegou a esta execução.** É a oitava completa. As seis primeiras não serviram de relatório porque cada uma mostrou um defeito, e o que elas acharam mudou o código:

- A primeira foi inválida: uma carteira com 955,00 no banco contra 956,00 esperados. O defeito era do gerador, que contava um 503 como "não aplicado" quando o commit tinha acontecido. Desde então ele reenvia com a mesma chave antes de conferir, como faria um provedor.
- Da segunda à quinta a outbox ficou para trás a execução inteira, até dez minutos. Eram quatro defeitos do publisher, um escondendo o outro (ADR 0011): o limite de tempo do SDK da AWS só avisava, e uma chamada sem resposta parava o publisher para sempre; o plano do claim seguia estatísticas tiradas com a outbox vazia (1,5 s por claim); cada carteira era uma chamada à fila; e com a fila fora o publisher percorria o backlog sem parar.
- Na sexta a outbox atrasava na saturação e não voltava mais: o lag foi de 37 s a 563 s, e dois minutos sem carga não bastaram para drenar. O que um claim lia crescia com o backlog (221 ms com 100 000 eventos pendentes de 50 carteiras). Foi corrigido.
- Uma medição feita entre as execuções saiu invertida por causa do ambiente: o emulador de SQS guardava na memória as filas de um dia inteiro de testes (8 GB) e respondia devagar. As suítes passaram a apagar as próprias filas, e da sexta execução em diante o emulador é recriado antes de começar.
- A sétima foi a primeira sem defeito novo. Esta repete a medição depois da troca para PostgreSQL 19 e Bun 1.4.5.

**O que não dá para concluir** está na última seção. Em resumo: é um laptop, com o gerador e o serviço na mesma máquina, a fila emulada, `fsync` desligado e fases de um minuto. Em particular, quanto a outbox atrasa depende de quanto o emulador de SQS e os publishers disputam a máquina com o gerador.

## Ambiente

| Item | Valor |
|---|---|
| CPU | Apple M3 Pro, 11 núcleos |
| Memória | 18 GB |
| Sistema operacional | Darwin 27.2.0 arm64 |
| Bun | 1.4.5 |
| Docker | Docker version 29.1.3, build f52814d |
| PostgreSQL | PostgreSQL 19.0 (Debian 19.0-2.pgdg13+1) on aarch64-unknown-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit |
| fsync | off |
| synchronous_commit | on |
| shared_buffers | 128MB |
| max_connections | 300 |
| Instâncias do app | 3 |
| Commit | 45ba7cd61d00fe8f7588615887da1406b395c57d |
| perfil | full |
| alvo | app |

## Metodologia

O gerador é um script em Bun que usa `fetch` com conexões persistentes. Cada fase tem um cenário, um modo de carga, aquecimento, regime e esfriamento. Só o regime entra nos números, mas toda requisição entra no registro do cliente que a reconciliação usa no fim.

- **Laço aberto:** a taxa de chegada é constante e a latência é medida a partir do instante *planejado* do envio, não do instante em que a requisição saiu. Se o sistema trava, a fila aparece nos percentis em vez de ficar escondida (omissão coordenada).
- **Laço fechado:** N usuários concorrentes; cada um envia a próxima requisição quando a anterior termina. Mede o que o sistema sustenta com essa concorrência, mas esconde a fila de espera. Cada fase diz qual laço usou.
- **Desfechos:** `ok` (2xx), `negócio` (422, resultado válido e não erro), `conflito` (409, só onde esperado), `503` (contrapressão, contada à parte) e `erro` (qualquer outro 5xx, tempo esgotado ou conexão recusada). A taxa de erro conta só `erro`. Os percentis são calculados sobre `ok`, `negócio` e `conflito`: a latência de um 503 ou de um tempo esgotado não é a latência do serviço.
- **Desfechos desconhecidos:** um 503 ou uma conexão que cai não dizem se a transação foi gravada: o commit pode ter acontecido e a resposta se perdido. Antes da conferência, cada requisição nessa situação é reenviada com a mesma chave de idempotência, como faria um provedor, até ter uma resposta definitiva, e é essa resposta que entra no registro do cliente. A seção de reconciliação diz quantas foram e o que o reenvio encontrou.
- **Correção sob carga:** ao fim, o banco é comparado com o registro do cliente. Para cada carteira, o saldo tem de ser o inicial mais os efeitos que o cliente recebeu como processados (replays não contam efeito); o ledger tem de bater com o saldo; nenhuma chave de idempotência pode ter duas transações; o dinheiro total tem de ser conservado; e os invariantes do sistema têm de valer. Qualquer divergência torna a execução inválida e o programa sai com código 1.

Alvo: a aplicação em http://127.0.0.1:56912, http://127.0.0.1:56913, http://127.0.0.1:56914. Perfil full: 11 fases. Semente do gerador: 42 mais o índice da fase, o que repete a sequência de requisições (não os tempos). As taxas do laço aberto são 60% e 80% da maior vazão das fases fechadas de L-1. As carteiras de cada fase são só dela; o registro do cliente é o de todas as fases. A aplicação são três processos com todos os papéis e a configuração padrão do serviço: os tempos reduzidos que a suíte de testes usa não se aplicam aqui. O Postgres e o LocalStack são os da infraestrutura de teste, atrás de proxies TCP que as fases L-7 e L-8 cortam; cada proxy roda num processo próprio, fora do gerador.

## Fases

### L-1 muitas wallets, fechado 8

| Métrica | Valor |
|---|---|
| Laço | fechado, 8 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 45987 |
| Vazão (ok) | 766.5 req/s |
| p50 | 9.7 ms |
| p95 | 16.0 ms |
| p99 | 22.6 ms |
| p99.9 | 41.4 ms |
| máximo | 88.8 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 0.4 s |

### L-1 muitas wallets, fechado 32

| Métrica | Valor |
|---|---|
| Laço | fechado, 32 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 50696 |
| Vazão (ok) | 844.9 req/s |
| p50 | 35.2 ms |
| p95 | 61.9 ms |
| p99 | 85.2 ms |
| p99.9 | 138.3 ms |
| máximo | 247.9 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 14.6 s |

### L-1 muitas wallets, fechado 128

| Métrica | Valor |
|---|---|
| Laço | fechado, 128 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 50697 |
| Vazão (ok) | 845.0 req/s |
| p50 | 140.1 ms |
| p95 | 247.4 ms |
| p99 | 324.6 ms |
| p99.9 | 751.4 ms |
| máximo | 1148.4 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 51.7 s |

### L-1 muitas wallets, aberto a 60% da saturação

| Métrica | Valor |
|---|---|
| Laço | aberto, 506 req/s |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 30360 |
| Vazão (ok) | 506.0 req/s |
| p50 | 67.2 ms |
| p95 | 936.6 ms |
| p99 | 1114.0 ms |
| p99.9 | 1386.6 ms |
| máximo | 1725.1 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 73.2 s |

### L-1 muitas wallets, aberto a 80% da saturação

| Métrica | Valor |
|---|---|
| Laço | aberto, 675 req/s |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 40500 |
| Vazão (ok) | 675.0 req/s |
| p50 | 304.1 ms |
| p95 | 915.7 ms |
| p99 | 1036.8 ms |
| p99.9 | 1210.2 ms |
| máximo | 1541.4 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 93.3 s |

### L-2 wallet quente

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 11593 |
| Vazão (ok) | 193.2 req/s |
| p50 | 108.9 ms |
| p95 | 292.5 ms |
| p99 | 434.9 ms |
| p99.9 | 897.8 ms |
| máximo | 1135.0 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 92.9 s |

### L-2 wallet quente (90%)

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 17810 |
| Vazão (ok) | 296.8 req/s |
| p50 | 72.0 ms |
| p95 | 166.0 ms |
| p99 | 283.4 ms |
| p99.9 | 891.0 ms |
| máximo | 1123.8 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 33.4 s |

### L-3 rajada de 50 em várias chaves

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 165139 |
| Vazão (ok) | 2752.3 req/s |
| p50 | 1.5 ms |
| p95 | 36.1 ms |
| p99 | 51.2 ms |
| p99.9 | 76.9 ms |
| máximo | 118.2 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 87.2 s |

### L-3 rajada de 200 em várias chaves

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 304396 |
| Vazão (ok) | 5073.3 req/s |
| p50 | 1.5 ms |
| p95 | 32.8 ms |
| p99 | 55.0 ms |
| p99.9 | 82.3 ms |
| máximo | 214.5 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 151.5 s |

### L-3 rajada de 200 numa chave quente

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 469111 |
| Vazão (ok) | 7818.5 req/s |
| p50 | 2.7 ms |
| p95 | 6.1 ms |
| p99 | 9.7 ms |
| p99.9 | 21.6 ms |
| máximo | 114.0 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 153.4 s |

### L-4 mix com replays e conflitos

| Métrica | Valor |
|---|---|
| Laço | fechado, 24 usuários |
| Duração | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime | 50501 |
| Vazão (ok) | 799.4 req/s |
| p50 | 26.7 ms |
| p95 | 59.6 ms |
| p99 | 85.1 ms |
| p99.9 | 129.4 ms |
| máximo | 214.6 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 2539 |
| Conflitos de lock | 0 |
| Lag máximo da outbox | 12.4 s |

## Reconciliação

Resultado: **ok**. 1512 carteiras conferidas contra o registro do cliente, sem divergência.

759 requisições terminaram em 503 ou sem resposta, o que não diz se a transação foi gravada. Reenviadas com a mesma chave antes da conferência: 0 já estavam aplicadas (o commit tinha acontecido e a resposta se perdeu), 759 foram aplicadas no reenvio, 0 foram rejeitadas e 0 continuaram sem resposta definitiva.

## Infraestrutura (L-5 a L-8)

### L-5 caminho SQS

3000 mensagens na fila de comandos: drenadas em 27.4 s, 109.5 mensagens por segundo. DLQ: 0. O tempo vai do primeiro envio até cada mensagem ter efeito ou estar na DLQ.

### L-6 outbox

| Publishers | Lag máximo | Tempo para drenar | Eventos por segundo |
|---|---|---|---|
| 3 | 153.3 s | já estava vazia | n/a |

### L-7 queda do SQS

Corte de 60 s com HTTP aberto sob carga. Backlog máximo da outbox: 57678. Recuperação, contada da volta do SQS até o backlog voltar ao nível de antes do corte: 38.2 s.

| Métrica | Valor |
|---|---|
| Laço | aberto, 422 req/s |
| Duração | aquecimento 10 s, regime 75 s, esfriamento 5 s |
| Requisições no regime | 31650 |
| Vazão (ok) | 422.0 req/s |
| p50 | 13.1 ms |
| p95 | 154.3 ms |
| p99 | 396.2 ms |
| p99.9 | 579.0 ms |
| máximo | 799.5 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 0 |
| 422 (negócio) | 0 |
| 409 (conflito esperado) | 0 |
| Conflitos de lock | n/a |
| Lag máximo da outbox | n/a |

### L-8 PG pausado

Pausa de 10 s do Postgres com HTTP sob carga. 503 (contrapressão): 703. Outros erros: 0. Recuperação, contada da volta do Postgres até /health/ready responder 200: 4.2 s.

| Métrica | Valor |
|---|---|
| Laço | aberto, 422 req/s |
| Duração | aquecimento 10 s, regime 40 s, esfriamento 5 s |
| Requisições no regime | 16880 |
| Vazão (ok) | 404.4 req/s |
| p50 | 12.3 ms |
| p95 | 7624.2 ms |
| p99 | 8216.9 ms |
| p99.9 | 8434.3 ms |
| máximo | 8659.8 ms |
| Taxa de erro | 0.00% |
| 503 (contrapressão) | 703 |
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
