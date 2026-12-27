# Maestro Station — primeira integração

A estação é uma vista web opcional do Maestro, servida no mesmo processo Python e na porta 8109 do Pavilion-NAS. Não instala o runtime do StarNet, Node, Tauri ou um segundo orquestrador. O projecto StarNet serviu como referência de arquitectura e experiência (https://github.com/androoAGI/starnet); o código e a interface desta implementação são próprios.

A licença MIT do StarNet cobre só o código: o nome, o logótipo, a arte e os sprites não estão licenciados. Toda a arte daqui é desenhada por `ui/station.js`; não copiar imagens do StarNet para este repositório.

## Ecrã

- A estação ocupa a janela toda. Arrastar move, roda ou pinça aproxima, tocar numa sala abre-a e «Ver tudo» repõe a vista. Em ecrãs estreitos as salas passam a duas colunas.
- Há um só painel (`#drawer`), com cinco conteúdos: sala, nova missão, fila, rotinas e chat local.
- Cada missão a correr mostra as suas tarefas, a última nota do agente e o tempo, lidos de `GET /api/chat/job` a cada seis segundos (no máximo três conversas).

## Ações e conversas

- `GET /api/station/talk`: conversas entre agentes das missões a correr e das últimas seis com mais do que um agente, montadas a partir do plano executado (`workflows/*.json`). Só leva texto que foi mesmo entregue: pedido, plano, tarefas, resultados, erros e orientações. Nada é inventado nem pedido a um modelo.
- Cada agente em `GET /api/station` leva `acts`, as últimas ações públicas dele. A estação mostra-as como ícone por cima da cabeça, etiqueta ao aproximar e lista no painel da sala.
- O Maestro é a personagem dourada do Comando. As tarefas dele seguem num drone; os agentes levam os resultados a pé até à sala de quem os recebe.
- Passar o rato por uma personagem, um drone ou uma impressora (ou tocar numa personagem com a sala aberta) diz quem é e o que está a fazer.
- «Nova missão» aceita até 10 imagens ou ficheiros de texto (escolher, colar ou arrastar). A missão só segue quando todos subiram.
- Cada rotina corre todos os dias ou só nos dias da semana escolhidos (`days`, 0 = segunda; vazio = todos).
- «Conversas» tem as decisões do Maestro e o registo completo, com «Rever na estação» para repetir uma missão já feita.

## Contratos

- `GET /api/station`: contrato versionado de leitura, com estado da fila e nós do DAG das missões reais. Não cria chamadas de inferência. O navegador consulta a cada quatro segundos enquanto visível.
- Departamento é uma projecção do papel do nó (Scout, Analyst, Architect, Maker, Auditor, Scribe), não uma autorização adicional. As permissões e o motor são decididos pelo Maestro.
- A animação/ícones representam apenas trabalho confirmado. Quem trabalha está num posto com o ecrã ligado; o tripulante que passeia indica uma sala livre. Uma falha de ligação é apresentada como telemetria desactualizada.
- A fila de missões é a TurnQueue já existente. Pausar admissões, retomar e cancelar usam as rotas do Maestro. Pedidos manuais recebem um request_id; a mesma tentativa é reutilizada se a resposta HTTP falhar enquanto a página está aberta.
- Tripulação local: usa o catálogo existente de assistentes e memórias do NAS, sem replicar dados. Estes perfis são chatbots locais, sem ferramentas ou multi-agente.
- Rotinas: novo campo `execute_real`. Um agendamento antigo de IA não passa a gastar quotas sem autorização explícita. A missão é submetida à fila regular, e o registo informa que está em fila em vez de declarar conclusão. A identidade do chat/pedido é determinística por rotina e ocorrência diária para impedir duplicação em reinícios. Executar manualmente cria uma nova ocorrência.
- Horas diárias seguem a hora do NAS, como no agendamento existente; não há recuperação automática de uma ocorrência perdida enquanto estava desligado.

## Continuar a evolução

1. Eventos ao vivo em vez de polling, com reconciliação do snapshot e histórico de transições.
2. Agentes persistentes também para os motores CLI e catálogo de especializações; perfis e concessões reais validados pelo servidor.
3. Construção personalizável de salas e ligações, implicando mudanças explícitas e validadas no grafo de capacidades; nunca conceder poder de escrita por mera decoração.
4. Admissão persistente de missões locais e bloqueio durante o modo de jogo, sem substituição cloud silenciosa.
5. Resultados, artefactos, logs e telemetria de quota por missão na estação, reutilizando os registos existentes. As rotinas devem expor conclusão real com associação ao chat.
6. Integrações n8n e MCP com permissões explícitas e auditoria.

## Segurança e instalação no NAS

Credenciais removidas do código: Home Assistant, webhook antigo, Radarr e Sonarr. Revogar os valores antigos (também disponíveis no histórico público), desactivar o webhook exposto e gerar novos. Executar como o utilizador do serviço Maestro, no NAS:

```bash
python3 tools/configure_service_secrets.py
```

As credenciais ficam em `~/.config/maestro/services.json`, modo 0600, ou em variáveis de ambiente. O endereço do HA é configurável por `MAESTRO_HA_URL`; por omissão usa localhost. Radarr/Sonarr podem ler a chave do seu config.xml local. Sem credencial válida, a integração falha fechada. Não colocar tokens em comandos, issues ou commits. Rodar credenciais também invalida os valores ainda presentes no histórico; não reescrever histórico sem uma operação coordenada separada.

## Inventário dinâmico

- Sala Casa: estados reais da API HA; alterações, novos dispositivos e remoções são reflectidos ao actualizar. Switches, luzes, input_boolean e ventoinhas on/off têm controlos explícitos. As restantes entidades são de leitura (pessoas, trackers e câmaras omitidos por privacidade). O servidor valida o estado actual antes de chamar um serviço; pedidos com estados obsoletos ou serviços arbitrários são recusados. Sem automatismo de controlo novo para agentes.
- Sala Pavilion-NAS: Docker ps, discos físicos montados, RAM, carga e uptime; leitura apenas. Erros de cada fonte apresentados separadamente.
- Sala Media: fila já existente no Maestro; carregamento por escolha deliberada, sem polling de catálogos grandes.
- Trabalhos reais atribuídos aos projectos Casa, NAS ou Media são visualizados nos seus departamentos. A sala não declara que uma entidade concreta foi manipulada se não houver essa evidência.
- Telemetria da sala apenas enquanto visível: HA 15 s (cache servidor 10 s), NAS 30 s (cache servidor 30 s). A fila existente consulta a cada 4 s. Sem Node, Electron, Tauri, WebGL ou inferência extra.
## Teste e lançamento

```bash
python3 -m unittest discover -s tests -p test_station.py -v
PYTHONPATH=$PWD MAESTRO_APP_DIR=$PWD python3 -m unittest discover -s tests -q  # sem isto, uma cópia de trabalho pode importar os módulos de produção
node --check ui/station.js
NODE_PATH=/pasta/node_modules CHROME_PATH=/caminho/chrome node tests/test_station_browser.cjs  # todos os botões, com as APIs intercetadas
```

Antes de activar em produção: confirmar em Chromium desktop e móvel; verificar autenticação, funcionamento de fila, retomada, rotinas, modo jogo e modelos locais num ambiente de teste com quotas controladas. Depois abrir `/station` no Maestro existente. Não activar agendamentos antigos sem rever os respectivos objectivos.
