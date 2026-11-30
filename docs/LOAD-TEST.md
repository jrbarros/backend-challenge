# Teste de carga

- **Perfil:** full
- **Início:** 2026-11-29T18:30:06.536Z
- **Resultado:** execução **VÁLIDA**.

## Leitura dos resultados

_Esta seção foi escrita à mão e vale só para esta execução. O resto do documento é gerado por `bun run test:load`._

**O que a execução mostra.** PostgreSQL 19.0 e Bun 1.4.5, com o publisher usando conexões próprias (o defeito achado depois da execução anterior). Em 11 fases de carga, um corte da fila e uma pausa do banco, nenhuma das 1512 carteiras divergiu do que o cliente recebeu. 764 requisições ficaram sem desfecho (503 ou conexão cortada); o reenvio com a mesma chave gravou as 764, e nenhuma tinha sido gravada antes. Com três processos numa máquina só e o gerador ao lado, o serviço sustentou cerca de 790 req/s em muitas carteiras (740, 804 e 787 req/s com 8, 32 e 128 usuários, com p99 de 25 ms, 132 ms e 488 ms) e de 255 a 296 req/s numa carteira só, que é atendida uma transação por vez. As rajadas de L-3 (3 092 a 10 619 req/s) são o mesmo pedido repetido: quase tudo é replay, respondido sem trabalho novo, e não é a vazão do serviço. A outbox acompanhou a carga com 8 usuários (lag de 0,8 s), atrasou 19 s e 38 s nas duas fases saturadas e voltou ao dia logo depois: 6,8 s nas duas fases seguintes, 0,2 s na carteira quente a 90%, de 0,0 a 7,3 s nas rajadas, 1,2 s em L-4; estava vazia antes de L-6. Com a fila cortada por 60 s o backlog chegou a 49 982 eventos e voltou ao nível anterior 35 s depois da volta da fila. Com o Postgres pausado por 10 s houve 693 respostas 503, nenhum outro erro, e o serviço ficou pronto 5,7 s depois.

**O que os números têm de ruim, e fica dito.**

- _A outbox ainda atrasa enquanto as instâncias estão saturadas_, 19 s e 38 s. Medido à parte: o ciclo de um publisher agora é quase todo chamada à fila, de 50 a 72 ms por chamada sob carga contra 25 ms sem carga; os três publicam de 1 200 a 1 450 eventos por segundo enquanto as requisições escrevem cerca de 1 550. Nada se perde nem sai de ordem: os eventos esperam no banco.
- _As fases de laço aberto mostram a fila que o laço fechado esconde._ A 60% (482 req/s) o p99 foi de 1 047 ms, com p50 de 21 ms: a fase começa drenando o atraso da anterior. A 80% (643 req/s) o p50 foi de 612 ms e o p99 de 1 780 ms: a taxa que o laço fechado chama de 80% da saturação já é mais do que o sistema atende sem fila quando os eventos são publicados na hora.
- _O que mais custa nesta máquina não é o serviço nem o banco._ Medido durante a saturação: a máquina virtual do Docker Desktop gasta 5,2 núcleos e o processo de rede do Docker 1,3, enquanto o Postgres usa de 0,2 a 0,3 de um núcleo, o emulador da fila de 0,3 a 1,1 e cada instância do serviço de 0,5 a 0,7, com o event loop sem atraso. O serviço roda no macOS e o banco e a fila dentro da máquina virtual: cada instrução SQL e cada chamada à fila atravessa a rede entre os dois, e é esse caminho que limita. Os números absolutos valem para este arranjo; num Linux, sem máquina virtual, seriam outros.

**Comparação com a execução anterior** (a oitava, com o mesmo PostgreSQL e o mesmo Bun, antes da correção, commit `45ba7cd`). O pico de lag caiu de 153 s para 42 s, e depois da saturação a outbox volta ao dia em vez de continuar atrasando: 6,8 s contra 93 s na fase aberta a 80%, 0,2 s contra 33 s na carteira quente a 90%, 7 s no máximo contra 153 s nas rajadas. A vazão na saturação ficou um pouco menor (787 a 804 contra 845 req/s), porque os eventos agora são publicados durante a fase e não depois dela. A recuperação do corte da fila levou 35 s contra 38 s. Parte das diferenças de vazão é só variação: a mesma carga dá números diferentes de uma execução para outra nesta máquina.

**Como se chegou a esta execução.** É a nona completa. O que as anteriores acharam mudou o código:

- A primeira foi inválida: uma carteira com 955,00 no banco contra 956,00 esperados. O defeito era do gerador, que contava um 503 como "não aplicado" quando o commit tinha acontecido. Desde então ele reenvia com a mesma chave antes de conferir, como faria um provedor.
- Da segunda à quinta a outbox ficou para trás a execução inteira, até dez minutos. Eram quatro defeitos do publisher, um escondendo o outro (ADR 0011): o limite de tempo do SDK da AWS só avisava, e uma chamada sem resposta parava o publisher para sempre; o plano do claim seguia estatísticas tiradas com a outbox vazia (1,5 s por claim); cada carteira era uma chamada à fila; e com a fila fora o publisher percorria o backlog sem parar.
- Na sexta a outbox atrasava na saturação e não voltava mais: o lag foi de 37 s a 563 s, e dois minutos sem carga não bastaram para drenar. O que um claim lia crescia com o backlog (221 ms com 100 000 eventos pendentes de 50 carteiras). Foi corrigido.
- Uma medição feita entre as execuções saiu invertida por causa do ambiente: o emulador de SQS guardava na memória as filas de um dia inteiro de testes (8 GB) e respondia devagar. As suítes passaram a apagar as próprias filas, e da sexta execução em diante o emulador é recriado antes de começar.
- A sétima foi a primeira sem defeito novo, ainda com PostgreSQL 16 e Bun 1.3.5. Na oitava, com PostgreSQL 19 e Bun 1.4.5, as requisições ficaram mais rápidas e a outbox pior, com pico de 153 s. Isso tinha sido lido como o preço de o publisher dividir o processo com as requisições. Medindo cada passo de um ciclo, não era: a instância usava 55% de um núcleo e o event loop não atrasava; o publisher esperava uma conexão do pool atrás das requisições, doze vezes por claim, metade de cada ciclo. Ele passou a ter conexões próprias, e esta execução mede o resultado.

**O que não dá para concluir** está na última seção. Em resumo: é um laptop, com o gerador e o serviço na mesma máquina, o banco e a fila numa máquina virtual, a fila emulada, `fsync` desligado e fases de um minuto.

## Ambiente

| Item                | Valor                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| CPU                 | Apple M3 Pro, 11 núcleos                                                                                                 |
| Memória             | 18 GB                                                                                                                    |
| Sistema operacional | Darwin 27.2.0 arm64                                                                                                      |
| Bun                 | 1.4.5                                                                                                                    |
| Docker              | Docker version 29.1.3, build f52814d                                                                                     |
| PostgreSQL          | PostgreSQL 19.0 (Debian 19.0-2.pgdg13+1) on aarch64-unknown-linux-gnu, compiled by gcc (Debian 14.2.0-19) 14.2.0, 64-bit |
| fsync               | off                                                                                                                      |
| synchronous_commit  | on                                                                                                                       |
| shared_buffers      | 128MB                                                                                                                    |
| max_connections     | 300                                                                                                                      |
| Instâncias do app   | 3                                                                                                                        |
| Commit              | 484783455c4397082d0644f8c32ba334b06f632b                                                                                 |
| perfil              | full                                                                                                                     |
| alvo                | app                                                                                                                      |

## Metodologia

O gerador é um script em Bun que usa `fetch` com conexões persistentes. Cada fase tem um cenário, um modo de carga, aquecimento, regime e esfriamento. Só o regime entra nos números, mas toda requisição entra no registro do cliente que a reconciliação usa no fim.

- **Laço aberto:** a taxa de chegada é constante e a latência é medida a partir do instante _planejado_ do envio, não do instante em que a requisição saiu. Se o sistema trava, a fila aparece nos percentis em vez de ficar escondida (omissão coordenada).
- **Laço fechado:** N usuários concorrentes; cada um envia a próxima requisição quando a anterior termina. Mede o que o sistema sustenta com essa concorrência, mas esconde a fila de espera. Cada fase diz qual laço usou.
- **Desfechos:** `ok` (2xx), `negócio` (422, resultado válido e não erro), `conflito` (409, só onde esperado), `503` (contrapressão, contada à parte) e `erro` (qualquer outro 5xx, tempo esgotado ou conexão recusada). A taxa de erro conta só `erro`. Os percentis são calculados sobre `ok`, `negócio` e `conflito`: a latência de um 503 ou de um tempo esgotado não é a latência do serviço.
- **Desfechos desconhecidos:** um 503 ou uma conexão que cai não dizem se a transação foi gravada: o commit pode ter acontecido e a resposta se perdido. Antes da conferência, cada requisição nessa situação é reenviada com a mesma chave de idempotência, como faria um provedor, até ter uma resposta definitiva, e é essa resposta que entra no registro do cliente. A seção de reconciliação diz quantas foram e o que o reenvio encontrou.
- **Correção sob carga:** ao fim, o banco é comparado com o registro do cliente. Para cada carteira, o saldo tem de ser o inicial mais os efeitos que o cliente recebeu como processados (replays não contam efeito); o ledger tem de bater com o saldo; nenhuma chave de idempotência pode ter duas transações; o dinheiro total tem de ser conservado; e os invariantes do sistema têm de valer. Qualquer divergência torna a execução inválida e o programa sai com código 1.

Alvo: a aplicação em http://127.0.0.1:60925, http://127.0.0.1:60926, http://127.0.0.1:60927. Perfil full: 11 fases. Semente do gerador: 42 mais o índice da fase, o que repete a sequência de requisições (não os tempos). As taxas do laço aberto são 60% e 80% da maior vazão das fases fechadas de L-1. As carteiras de cada fase são só dela; o registro do cliente é o de todas as fases. A aplicação são três processos com todos os papéis e a configuração padrão do serviço: os tempos reduzidos que a suíte de testes usa não se aplicam aqui. O Postgres e o LocalStack são os da infraestrutura de teste, atrás de proxies TCP que as fases L-7 e L-8 cortam; cada proxy roda num processo próprio, fora do gerador.

## Fases

### L-1 muitas wallets, fechado 8

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 8 usuários                            |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 44413                                          |
| Vazão (ok)              | 740.2 req/s                                    |
| p50                     | 9.9 ms                                         |
| p95                     | 17.2 ms                                        |
| p99                     | 25.4 ms                                        |
| p99.9                   | 45.3 ms                                        |
| máximo                  | 88.9 ms                                        |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 0.8 s                                          |

### L-1 muitas wallets, fechado 32

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 32 usuários                           |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 48239                                          |
| Vazão (ok)              | 804.0 req/s                                    |
| p50                     | 35.2 ms                                        |
| p95                     | 68.2 ms                                        |
| p99                     | 132.1 ms                                       |
| p99.9                   | 253.1 ms                                       |
| máximo                  | 311.6 ms                                       |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 19.1 s                                         |

### L-1 muitas wallets, fechado 128

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 128 usuários                          |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 47223                                          |
| Vazão (ok)              | 787.0 req/s                                    |
| p50                     | 152.6 ms                                       |
| p95                     | 335.5 ms                                       |
| p99                     | 487.6 ms                                       |
| p99.9                   | 1181.2 ms                                      |
| máximo                  | 1720.7 ms                                      |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 37.9 s                                         |

### L-1 muitas wallets, aberto a 60% da saturação

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | aberto, 482 req/s                              |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 28920                                          |
| Vazão (ok)              | 482.0 req/s                                    |
| p50                     | 21.3 ms                                        |
| p95                     | 738.5 ms                                       |
| p99                     | 1046.5 ms                                      |
| p99.9                   | 1366.0 ms                                      |
| máximo                  | 1624.1 ms                                      |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 41.7 s                                         |

### L-1 muitas wallets, aberto a 80% da saturação

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | aberto, 643 req/s                              |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 38580                                          |
| Vazão (ok)              | 643.0 req/s                                    |
| p50                     | 612.0 ms                                       |
| p95                     | 1624.4 ms                                      |
| p99                     | 1780.4 ms                                      |
| p99.9                   | 1997.3 ms                                      |
| máximo                  | 2367.3 ms                                      |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 6.8 s                                          |

### L-2 wallet quente

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 24 usuários                           |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 15276                                          |
| Vazão (ok)              | 254.6 req/s                                    |
| p50                     | 91.3 ms                                        |
| p95                     | 130.8 ms                                       |
| p99                     | 158.3 ms                                       |
| p99.9                   | 200.5 ms                                       |
| máximo                  | 235.6 ms                                       |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 6.8 s                                          |

### L-2 wallet quente (90%)

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 24 usuários                           |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 17742                                          |
| Vazão (ok)              | 295.7 req/s                                    |
| p50                     | 73.0 ms                                        |
| p95                     | 182.6 ms                                       |
| p99                     | 222.1 ms                                       |
| p99.9                   | 262.7 ms                                       |
| máximo                  | 302.9 ms                                       |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 0.2 s                                          |

### L-3 rajada de 50 em várias chaves

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 24 usuários                           |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 185491                                         |
| Vazão (ok)              | 3091.5 req/s                                   |
| p50                     | 1.3 ms                                         |
| p95                     | 32.4 ms                                        |
| p99                     | 46.9 ms                                        |
| p99.9                   | 71.7 ms                                        |
| máximo                  | 194.9 ms                                       |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 0.2 s                                          |

### L-3 rajada de 200 em várias chaves

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 24 usuários                           |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 343427                                         |
| Vazão (ok)              | 5723.8 req/s                                   |
| p50                     | 1.3 ms                                         |
| p95                     | 29.2 ms                                        |
| p99                     | 48.7 ms                                        |
| p99.9                   | 77.3 ms                                        |
| máximo                  | 163.3 ms                                       |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 7.3 s                                          |

### L-3 rajada de 200 numa chave quente

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 24 usuários                           |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 637109                                         |
| Vazão (ok)              | 10618.5 req/s                                  |
| p50                     | 2.0 ms                                         |
| p95                     | 4.2 ms                                         |
| p99                     | 6.2 ms                                         |
| p99.9                   | 12.0 ms                                        |
| máximo                  | 64.1 ms                                        |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 0.0 s                                          |

### L-4 mix com replays e conflitos

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | fechado, 24 usuários                           |
| Duração                 | aquecimento 10 s, regime 60 s, esfriamento 5 s |
| Requisições no regime   | 49128                                          |
| Vazão (ok)              | 777.8 req/s                                    |
| p50                     | 27.4 ms                                        |
| p95                     | 60.6 ms                                        |
| p99                     | 88.7 ms                                        |
| p99.9                   | 154.3 ms                                       |
| máximo                  | 310.8 ms                                       |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 2460                                           |
| Conflitos de lock       | 0                                              |
| Lag máximo da outbox    | 1.2 s                                          |

## Reconciliação

Resultado: **ok**. 1512 carteiras conferidas contra o registro do cliente, sem divergência.

764 requisições terminaram em 503 ou sem resposta, o que não diz se a transação foi gravada. Reenviadas com a mesma chave antes da conferência: 0 já estavam aplicadas (o commit tinha acontecido e a resposta se perdeu), 764 foram aplicadas no reenvio, 0 foram rejeitadas e 0 continuaram sem resposta definitiva.

## Infraestrutura (L-5 a L-8)

### L-5 caminho SQS

3000 mensagens na fila de comandos: drenadas em 21.7 s, 138.4 mensagens por segundo. DLQ: 0. O tempo vai do primeiro envio até cada mensagem ter efeito ou estar na DLQ.

### L-6 outbox

| Publishers | Lag máximo | Tempo para drenar | Eventos por segundo |
| ---------- | ---------- | ----------------- | ------------------- |
| 3          | 41.7 s     | já estava vazia   | n/a                 |

### L-7 queda do SQS

Corte de 60 s com HTTP aberto sob carga. Backlog máximo da outbox: 49982. Recuperação, contada da volta do SQS até o backlog voltar ao nível de antes do corte: 35.1 s.

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | aberto, 401 req/s                              |
| Duração                 | aquecimento 10 s, regime 75 s, esfriamento 5 s |
| Requisições no regime   | 30075                                          |
| Vazão (ok)              | 401.0 req/s                                    |
| p50                     | 11.5 ms                                        |
| p95                     | 120.3 ms                                       |
| p99                     | 390.3 ms                                       |
| p99.9                   | 633.4 ms                                       |
| máximo                  | 843.5 ms                                       |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 0                                              |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | n/a                                            |
| Lag máximo da outbox    | n/a                                            |

### L-8 PG pausado

Pausa de 10 s do Postgres com HTTP sob carga. 503 (contrapressão): 693. Outros erros: 0. Recuperação, contada da volta do Postgres até /health/ready responder 200: 5.7 s.

| Métrica                 | Valor                                          |
| ----------------------- | ---------------------------------------------- |
| Laço                    | aberto, 401 req/s                              |
| Duração                 | aquecimento 10 s, regime 40 s, esfriamento 5 s |
| Requisições no regime   | 16040                                          |
| Vazão (ok)              | 383.7 req/s                                    |
| p50                     | 22.0 ms                                        |
| p95                     | 7904.7 ms                                      |
| p99                     | 8324.7 ms                                      |
| p99.9                   | 8581.4 ms                                      |
| máximo                  | 8930.1 ms                                      |
| Taxa de erro            | 0.00%                                          |
| 503 (contrapressão)     | 693                                            |
| 422 (negócio)           | 0                                              |
| 409 (conflito esperado) | 0                                              |
| Conflitos de lock       | n/a                                            |
| Lag máximo da outbox    | n/a                                            |

## O que não se pode concluir

- O gerador e o sistema rodam na mesma máquina e conversam por loopback: a CPU é disputada entre os dois e a rede não aparece nos números.
- O LocalStack não é o SQS real: a latência, a vazão e o comportamento de FIFO dele não valem para a AWS.
- A duração curta de cada fase (dezenas de segundos) não mostra degradação lenta, vazamentos nem o efeito de manutenção do banco.
- Nas fases marcadas como laço fechado, a latência não inclui a fila que o gerador teria formado: só o laço aberto mede isso.
- Os picos são amostras de uma execução, não limites do sistema: vale para a latência máxima, o lag da outbox e o backlog.
- O ack HTTP não mede o consumidor: uma resposta 2xx diz que o pedido foi aceito e gravado, não que o evento foi publicado nem que o consumidor terminou.
- Não há comparação com outro hardware, outra versão do Postgres nem outra configuração; os números valem para esta máquina e para os parâmetros do banco registrados acima (em particular `fsync` e `synchronous_commit`).
