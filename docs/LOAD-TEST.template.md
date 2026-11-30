# Teste de carga

{{BANNER}}- **Perfil:** {{PROFILE}}

- **Início:** {{STARTED_AT}}
- **Resultado:** {{VERDICT}}

## Ambiente

{{ENVIRONMENT}}

## Metodologia

O gerador é um script em Bun que usa `fetch` com conexões persistentes. Cada fase tem um cenário, um modo de carga, aquecimento, regime e esfriamento. Só o regime entra nos números, mas toda requisição entra no registro do cliente que a reconciliação usa no fim.

- **Laço aberto:** a taxa de chegada é constante e a latência é medida a partir do instante _planejado_ do envio, não do instante em que a requisição saiu. Se o sistema trava, a fila aparece nos percentis em vez de ficar escondida (omissão coordenada).
- **Laço fechado:** N usuários concorrentes; cada um envia a próxima requisição quando a anterior termina. Mede o que o sistema sustenta com essa concorrência, mas esconde a fila de espera. Cada fase diz qual laço usou.
- **Desfechos:** `ok` (2xx), `negócio` (422, resultado válido e não erro), `conflito` (409, só onde esperado), `503` (contrapressão, contada à parte) e `erro` (qualquer outro 5xx, tempo esgotado ou conexão recusada). A taxa de erro conta só `erro`. Os percentis são calculados sobre `ok`, `negócio` e `conflito`: a latência de um 503 ou de um tempo esgotado não é a latência do serviço.
- **Desfechos desconhecidos:** um 503 ou uma conexão que cai não dizem se a transação foi gravada: o commit pode ter acontecido e a resposta se perdido. Antes da conferência, cada requisição nessa situação é reenviada com a mesma chave de idempotência, como faria um provedor, até ter uma resposta definitiva, e é essa resposta que entra no registro do cliente. A seção de reconciliação diz quantas foram e o que o reenvio encontrou.
- **Correção sob carga:** ao fim, o banco é comparado com o registro do cliente. Para cada carteira, o saldo tem de ser o inicial mais os efeitos que o cliente recebeu como processados (replays não contam efeito); o ledger tem de bater com o saldo; nenhuma chave de idempotência pode ter duas transações; o dinheiro total tem de ser conservado; e os invariantes do sistema têm de valer. Qualquer divergência torna a execução inválida e o programa sai com código 1.

{{METHOD}}

## Fases

{{PHASES}}

## Reconciliação

{{RECONCILIATION}}

## Infraestrutura (L-5 a L-8)

{{INFRA}}

## O que não se pode concluir

- O gerador e o sistema rodam na mesma máquina (por loopback, ou na mesma rede do Docker): a CPU é disputada entre todos e a rede entre máquinas não aparece nos números.
- Quando o serviço roda fora do Docker e o banco e a fila dentro (`bun run test:load`), em macOS e Windows cada instrução SQL e cada chamada à fila atravessa a rede entre o sistema e a máquina virtual do Docker, e esse caminho pode gastar mais processador do que o banco e a fila juntos. Com tudo em contêineres (`bun run test:load:containers`) esse caminho não existe. A seção Metodologia diz qual dos dois arranjos foi usado.
- O LocalStack não é o SQS real: a latência, a vazão e o comportamento de FIFO dele não valem para a AWS.
- A duração curta de cada fase (dezenas de segundos) não mostra degradação lenta, vazamentos nem o efeito de manutenção do banco.
- Nas fases marcadas como laço fechado, a latência não inclui a fila que o gerador teria formado: só o laço aberto mede isso.
- Os picos são amostras de uma execução, não limites do sistema: vale para a latência máxima, o lag da outbox e o backlog.
- O ack HTTP não mede o consumidor: uma resposta 2xx diz que o pedido foi aceito e gravado, não que o evento foi publicado nem que o consumidor terminou.
- Não há comparação com outro hardware, outra versão do Postgres nem outra configuração; os números valem para esta máquina e para os parâmetros do banco registrados acima (em particular `fsync` e `synchronous_commit`).
