# Maestro Station — primeira integração

A estação é uma vista web opcional do Maestro, servida no mesmo processo Python e na porta 8109 do Pavilion-NAS. Não instala o runtime do StarNet, Node, Tauri ou um segundo orquestrador. O projecto StarNet serviu como referência de arquitectura e experiência (https://github.com/androoAGI/starnet); o código e a interface desta implementação são próprios.

## Contratos

- `GET /api/station`: contrato versionado de leitura, com estado da fila e nós do DAG das missões reais. Não cria chamadas de inferência. O navegador consulta a cada quatro segundos enquanto visível.
- Departamento é uma projecção do papel do nó (Scout, Analyst, Architect, Maker, Auditor, Scribe), não uma autorização adicional. As permissões e o motor são decididos pelo Maestro.
- A animação/ícones representam apenas trabalho confirmado. Sem trabalho real, a sala fica vazia. Uma falha de ligação é apresentada como telemetria desactualizada.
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

## Aplicação da integração (pendente)

Os ficheiros independentes estão neste ramo. As alterações aos três ficheiros existentes estão em `docs/station-integration.patch`, que não contém credenciais. A aplicação directa foi suspensa devido a uma credencial previamente exposta no repositório. Primeiro revogar/rodar a credencial, configurar o valor no ambiente privado do NAS e remover os segredos do código. Depois rever o diff e, num checkout actualizado, executar `git apply --check docs/station-integration.patch` e `git apply docs/station-integration.patch` apenas se a verificação passar. Caso haja conflitos, adaptar os hunks manualmente, sem restaurar segredos. Não fazer merge ou deploy antes dos testes.

## Teste e lançamento

```bash
python3 -m unittest discover -s tests -p test_station.py -v
python3 -m unittest discover -s tests -q
node --check ui/station.js
```

Antes de activar em produção: confirmar em Chromium desktop e móvel; verificar autenticação, funcionamento de fila, retomada, rotinas, modo jogo e modelos locais num ambiente de teste com quotas controladas. Depois abrir `/station` no Maestro existente. Não activar agendamentos antigos sem rever os respectivos objectivos.
