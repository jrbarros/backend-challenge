# Medição em servidor

- **Data:** 2026-11-30.
- **Commit medido:** `1f32f05`.
- **Resultado:** os cenários obrigatórios de concorrência que dá para conduzir de fora passaram, e em oito execuções nenhuma carteira divergiu do que o cliente recebeu de resposta.

Este documento complementa o `docs/LOAD-TEST.md`. Aquele é o teste de carga do repositório, rodado num notebook, com fases de queda (fila cortada, banco pausado). Este é a mesma solução medida num servidor, com commit durável num disco de verdade, por uma bancada que só usa o contrato do enunciado. Os dois não se comparam número a número: o que limita cada máquina é diferente.

## Leitura dos resultados

**O que as execuções mostram.** Com três réplicas, um laço fechado de 32 usuários é atendido a 1.801 requisições por segundo na mediana de sete execuções. Em laço aberto, até 900 requisições por segundo nenhuma é recusada e o p99 fica em 52 ms. Uma carteira quente fica em 145 por segundo na mediana. Em oito execuções, 5.788 carteiras foram conferidas pela API e nenhuma divergiu; 77.325 requisições receberam 503, foram reenviadas com a mesma chave e todas foram aplicadas uma vez, nenhuma em dobro.

**O que limita neste servidor é o disco.** O banco grava num SSD SATA de consumidor, que leva 1,9 ms para confirmar uma escrita. Amostrado segundo a segundo durante uma carga, o disco ficou de 92% a 101% ocupado enquanto o serviço atendia de 1.800 a 2.100 transações por segundo. Mais réplicas ou mais núcleos não mudam isso nesta máquina. No notebook do `docs/LOAD-TEST.md` o limite era outro: lá o `fsync` quase não custa, e o que acaba é CPU.

**O que os números têm de ruim, e fica dito.**

- _De 1.100 requisições por segundo em diante, em laço aberto, a admissão recusa._ De 6% a 70% das requisições receberam 503, conforme o momento. A taxa que o serviço sustenta sem recusar, neste servidor, fica entre 900 e 1.000 por segundo: cerca de metade do que o laço fechado atinge.
- _Uma execução em sete atendeu 1.053 por segundo onde as outras atenderam de 1.715 a 1.925._ Ela coincidiu com checkpoints do PostgreSQL um atrás do outro, cada um com 6 a 10 s de sincronização em disco.
- _A carteira quente varia muito_, de 81 a 198 por segundo em sete execuções. Ela confirma uma transação de cada vez, e cada uma paga a escrita em disco.
- _Os checkpoints são pedidos pelo volume de WAL, um atrás do outro._ Com a configuração padrão (`max_wal_size` de 1 GB), 22 checkpoints foram pedidos por volume e 7 pelo tempo, e 46% do WAL gravado eram imagens de página inteira.

**O que foi tentado e não resolveu.** Uma execução com `max_wal_size` de 8 GB e `checkpoint_timeout` de 15 minutos, em que nenhum checkpoint aconteceu durante a carga, foi pior: 699 por segundo com 32 usuários. Ela começou logo depois de um checkpoint forçado, que faz toda página ser gravada inteira de novo, e é uma execução só: não prova que espaçar checkpoints não ajuda, só que não bastou. A configuração voltou ao padrão.

**O que não se pode concluir** está na última seção.

## Ambiente

| Item             | Valor                                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Máquina          | servidor de 32 núcleos x86_64, 31 GB de memória                                                                                          |
| Sistema          | Ubuntu 26.04 LTS, kernel 7.0.0-44                                                                                                        |
| Docker           | 29.5.1, Compose v5.1.3                                                                                                                   |
| Solução          | três réplicas, cada uma com todos os papéis, subidas pelos passos do README (`docker compose up -d --build --scale app=3 --wait`)        |
| PostgreSQL       | 19.0, configuração padrão da imagem: `shared_buffers` 128 MB, `max_wal_size` 1 GB, `checkpoint_timeout` 5 min, `full_page_writes` ligado |
| Durabilidade     | `fsync` ligado, `synchronous_commit` ligado, `wal_sync_method` `fdatasync`                                                               |
| Disco do banco   | SSD SATA Samsung 840. `pg_test_fsync`: 517 `fdatasync` por segundo, 1,9 ms cada                                                          |
| Fila             | LocalStack 4.14, na mesma máquina                                                                                                        |
| Gerador          | na mesma máquina que a solução                                                                                                           |
| Outros processos | a máquina não é dedicada: cinco outros contêineres e um MariaDB estavam no ar, sem carga                                                 |

## Método

A bancada é uma ferramenta à parte, em Go, que não faz parte deste repositório. Ela só usa o que o enunciado define: os endpoints HTTP da seção 9 e a mensagem `WagerTransactionRequested` da fila `wager-transactions.fifo`. Não lê o banco. O ritmo de envio e os percentis são do [Vegeta](https://github.com/tsenart/vegeta).

- **Laço fechado:** N usuários; cada um envia a próxima requisição quando a resposta da anterior chega.
- **Laço aberto:** a taxa de chegada é fixa, e continua mesmo quando a solução atrasa.
- **Fase:** 3 s de aquecimento e 20 s medidos.
- **Muitas carteiras:** 200 carteiras, 60% `BET`, 25% `WIN`, 10% `LOSS` e 5% `REFUND`. Um `WIN`, um `LOSS` ou um `REFUND` sempre pertence à rodada de uma aposta que a solução já confirmou.
- **Carteira quente:** 16 usuários numa carteira só, apostas e prêmios em partes iguais.
- **Rajada de duplicatas:** a mesma aposta enviada 50 vezes seguidas, por 16 usuários.
- **O que conta como resposta:** a que diz o que aconteceu com a transação, pelo campo `status` do corpo. Um 503 não diz: depois da fase, cada requisição nessa situação é reenviada com a mesma chave, como um provedor faria.
- **Percentis:** só das requisições respondidas.
- **Conferência:** o saldo de cada carteira, lido pela API, contra a soma do que o cliente recebeu como processado; e o endpoint de reconciliação da própria solução.

O banco não foi recriado entre as execuções: ele cresceu de uma para a outra.

## Cenários obrigatórios de concorrência

| #   | Cenário                                                    | Resultado | O que se viu                                                                                                       |
| --- | ---------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------ |
| 1   | a mesma aposta enviada 50 vezes em paralelo é um débito só | passou    | 50 respostas `PROCESSED` de uma transação só (1 primeira, 49 replays), saldo 90.00, um lançamento a mais no ledger |
| 2   | duas apostas de 80.00 sobre 100.00 ao mesmo tempo          | passou    | uma `PROCESSED`, uma `REJECTED`, saldo 20.00, um lançamento a mais; reenviar as duas não mudou nada                |
| 3   | 20 carteiras com 10 apostas cada, todas ao mesmo tempo     | passou    | 200 apostas `PROCESSED`, todas as carteiras com 70.00 e batendo com o ledger                                       |
| 4   | três instâncias ao mesmo tempo                             | passou    | os cenários 1 a 3 espalharam as requisições pelas três réplicas                                                    |
| 7   | `REFUND` entregue antes da aposta que ele reverte          | passou    | `PENDING_REFERENCE` primeiro, `PROCESSED` 0,5 s depois de a aposta chegar, saldo de volta em 100.00                |
| 7   | `ROLLBACK` entregue antes da aposta que ele reverte        | passou    | `PENDING_REFERENCE` primeiro, `PROCESSED` 0,3 s depois de a aposta chegar, saldo de volta em 100.00                |

Os cenários 5, 6 e 8 (worker morto entre o commit e o ack, dois publishers, reinício) pedem controle dos processos da solução. A bancada não os faz; eles estão na suíte do repositório, em `test/concurrency`.

## Carga

### Muitas carteiras, laço fechado

| Usuários | Execuções | Requisições por segundo         | p99                                       | 503                          |
| -------: | --------: | ------------------------------- | ----------------------------------------- | ---------------------------- |
|        8 |         1 | 893                             | 23 ms                                     | nenhum                       |
|       32 |         7 | mediana 1.801; de 1.053 a 1.925 | de 40 a 67 ms em seis; 229 ms na de 1.053 | 0,2% numa, nenhum nas outras |
|      128 |         1 | 1.645                           | 179 ms                                    | 1,6%                         |

As sete execuções com 32 usuários, em ordem: 1.819, 1.801, 1.053, 1.925, 1.715, 1.750 e 1.819.

### Muitas carteiras, laço aberto

| Chegada por segundo | Execuções | Respondidas por segundo | 503           | p50             | p99          |
| ------------------: | --------: | ----------------------- | ------------- | --------------- | ------------ |
|                 300 |         1 | 300                     | nenhum        | 7,8 ms          | 34 ms        |
|                 500 |         1 | 500                     | nenhum        | 5,9 ms          | 24 ms        |
|                 700 |         1 | 700                     | nenhum        | 9,5 ms          | 27 ms        |
|                 900 |         1 | 900                     | nenhum        | 13,0 ms         | 52 ms        |
|               1.000 |         2 | 988 e 1.000             | 1,2% e nenhum | 17,7 e 9,6 ms   | 83 e 31 ms   |
|               1.091 |         1 | 825                     | 24,4%         | 22,8 ms         | 418 ms       |
|               1.100 |         2 | 914 e 1.028             | 16,9% e 6,6%  | 21,1 e 19,1 ms  | 342 e 262 ms |
|               1.200 |         2 | 360 e 1.130             | 70,0% e 5,8%  | 194,5 e 45,0 ms | 837 e 255 ms |
|               1.300 |         2 | 1.139 e 1.205           | 12,4% e 7,3%  | 162,3 e 23,7 ms | 292 e 247 ms |
|               1.455 |         1 | 1.133                   | 22,1%         | 146,4 ms        | 350 ms       |

Todo 503 é a admissão antes do pool do banco (`SERVICE_BUSY`, com `Retry-After`): a requisição não foi executada, e foi aplicada quando reenviada.

### Carteira quente e rajada de duplicatas

| Fase                                 | Execuções | Requisições por segundo       | p99               |
| ------------------------------------ | --------: | ----------------------------- | ----------------- |
| Carteira quente, 16 usuários         |         7 | mediana 145; de 81 a 198      | de 210 a 1.602 ms |
| Rajada de 50 duplicatas, 16 usuários |         7 | mediana 2.179; de 858 a 2.528 | de 84 a 420 ms    |

Na rajada, o p50 é de 0,5 ms: uma duplicata é respondida pelo atalho de leitura, sem lock.

### Fila de comandos

2.000 comandos (`BET` de 1.00, em 20 carteiras) foram enviados em 1,2 s. A API mostrou o desfecho de todos 6,9 s depois do primeiro envio: 292 por segundo. Os 2.000 foram aplicados e nenhuma mensagem foi para a DLQ. Uma execução.

## Conferência de saldos

| Execução                                   | Carteiras conferidas | Operações aplicadas | Divergentes |
| ------------------------------------------ | -------------------: | ------------------: | ----------: |
| 1, a bateria completa                      |                1.041 |             164.788 |           0 |
| 2, laço aberto de 300 a 900                |                1.021 |             101.458 |           0 |
| 3, laço aberto de 1.000 a 1.300            |                1.021 |             133.472 |           0 |
| 4, fechado 32                              |                  221 |              49.541 |           0 |
| 5, fechado 32                              |                  221 |              44.589 |           0 |
| 6, laço aberto de 1.000 a 1.300, repetição |                1.021 |             149.806 |           0 |
| 7, com os checkpoints espaçados            |                1.021 |             125.840 |           0 |
| 8, fechado 32, com a amostra do disco      |                  221 |              46.595 |           0 |

Em nenhuma execução a reconciliação da própria solução acusou carteira que não batesse com o ledger, e nenhuma operação ficou sem desfecho.

## O disco, segundo a segundo

Durante os 20 s de uma fase de laço fechado com 32 usuários (execução 8), a cada segundo:

| Medida                          | Faixa            |
| ------------------------------- | ---------------- |
| Transações gravadas por segundo | de 1.797 a 2.095 |
| Escritas no disco por segundo   | de 555 a 862     |
| Tempo de cada escrita           | de 1,8 a 2,7 ms  |
| Disco ocupado                   | de 92% a 101%    |

São cerca de três transações por escrita: o PostgreSQL confirma várias de uma vez. Na fase da carteira quente, logo depois, a carteira fez de 155 a 244 transações por segundo na maior parte dos segundos, com o disco de 75% a 100% ocupado: ali cada transação espera a sua escrita. Em dois segundos o disco fez perto de 2.400 escritas, a 4 ms cada, e a carteira caiu para 54 e 74 transações: o disco atendia outras escritas.

## O que não se pode concluir

- É uma máquina, não dedicada, com o gerador nela: o gerador e a solução disputam CPU, e a rede não aparece nos números.
- O disco é antigo e de consumidor. Com outro disco o limite é outro, e isso não foi medido.
- A causa das recusas acima de 1.000 requisições por segundo não foi isolada. O disco no limite e os checkpoints são os suspeitos, não o fato provado. Medições posteriores, com o disco amostrado, o banco em RAM e outros padrões de pool e de espera, estão no `docs/adr/0014-pool-and-wal-budget.md`: o disco é o limite, e a política de admissão decide se isso aparece como recusa ou como latência.
- A fila é emulada, e a fila de eventos nunca foi consumida: 770 mil mensagens se acumularam no emulador ao longo das execuções. Esvaziá-la não mudou o resultado (execuções 4 e 5).
- As fases duram 20 s: não mostram degradação lenta. O banco cresceu de uma execução para a outra, a mais de 770 mil eventos e 400 mil transações, e a oitava execução atendeu o mesmo que a primeira.
- Não há fases de queda aqui. Elas estão no `docs/LOAD-TEST.md`.
- Os picos são amostras de execuções, não limites do serviço.

## Dados brutos

`docs/server-bench/` tem o resultado de cada execução, como a bancada o gravou, e a amostra do disco:

| Arquivo                                                                | Execução                                                                                            |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `01-completa.json`                                                     | 1: cenários, fases fechadas com 8, 32 e 128, abertas a 1.091 e 1.455, carteira quente, rajada, fila |
| `02-aberto-300-a-900.json`                                             | 2                                                                                                   |
| `03-aberto-1000-a-1300.json`                                           | 3, a que coincidiu com os checkpoints seguidos                                                      |
| `04-fechado-32.json`                                                   | 4                                                                                                   |
| `05-fechado-32-fila-de-eventos-vazia.json`                             | 5, depois de esvaziar a fila de eventos do emulador                                                 |
| `06-aberto-1000-a-1300-repeticao.json`                                 | 6                                                                                                   |
| `07-checkpoints-espacados.json`                                        | 7, com `max_wal_size` de 8 GB e `checkpoint_timeout` de 15 min                                      |
| `08-fechado-32-com-amostra-do-disco.json` e `08-disco-por-segundo.txt` | 8                                                                                                   |
