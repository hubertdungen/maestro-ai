# Maestro Station — validação de 27/12/2026

PR #82: https://github.com/hubertdungen/maestro-ai/pull/82 — merge `761632fb4cb70bf5ce620524dc9002dced68c62f`.
Produção anterior observada: `b7db507`. O merge foi observado durante a validação, por outro processo; o primeiro worktree foi removido por esse processo. A validação continuou num worktree independente, `/tmp/maestro-station-validation`.

## Funcionalidades preservadas e correções

- Studio, conversas/anexos, fila persistente, pausa/retoma, quotas e limites continuam a usar os módulos existentes.
- A branch foi atualizada com a produção posterior à base original do PR: imagens locais assíncronas, Auto local, despertar do PC e limpeza do túnel SSH.
- A Station projeta a TurnQueue e os trabalhos reais; não instala outro orquestrador.
- Removidas as chaves Media do contexto enviado aos agentes. Media relê a configuração privada por pedido, sem reinício para rodar chaves.
- Rotinas antigas de IA não passam a executar modelos por efeito do lançamento: exigem autorização explícita. Novas ocorrências entram na fila existente e são idempotentes.
- O QA encontrou um diretório `/tmp/.git` vazio, anterior a esta tarefa, que causava um falso positivo no quality gate. A descoberta de repositórios passa a confirmar `git rev-parse`, com teste específico; nenhum ficheiro desse diretório foi alterado.

## Ambiente e evidência

Teste em `http://127.0.0.1:18109/station`, apenas loopback, estado temporário separado. O harness `tools/station_preview.py` importa o handler real, mas não arranca scheduler, organizador, hot reload nem modelos. Dados de fila, rotinas, pastas e perfis são cópias privadas; a telemetria local é lida do serviço existente. Os controlos físicos e a inferência estão bloqueados no harness entregue.

Artefactos privados no NAS: `/home/hubert/.local/state/maestro/station-release-20261227-qa/` (diretório 0700, ficheiros 0600): capturas, resultados JSON, scripts de reprodução e log completo da suíte.

Comandos executados:

```bash
MAESTRO_APP_DIR=/tmp/maestro-station-validation PYTHONPATH=/home/hubert/scripts/maestro/.gif-deps python3 -m unittest discover -s tests -q
node --check ui/station.js
python3 /home/hubert/scripts/maestro/tools/ver.py http://127.0.0.1:18109/station --texto 'Estação de comando' --texto 'Rotinas' --saida /tmp/station-ver-desktop.png
python3 /home/hubert/scripts/maestro/tools/ver.py http://127.0.0.1:18109/station --texto 'Estação de comando' --texto 'Tripulação local' --movel --saida /tmp/station-ver-mobile.png
```

Resultado final: **380 testes passaram**, incluindo rotação dinâmica Media, rejeição de origem externa, rejeição de controlo de sensores, idempotência de rotinas, opt-in legado e configuração privada.

| Área | Resultado observado |
| --- | --- |
| Desktop 1440 px | Texto renderizado, navegação Casa/NAS/Media, filtro, captura aberta; sem overflow ou erros JS |
| Tablet 820 e 768 px | Mesmos testes, capturas abertas; sem overflow ou erros JS |
| Telemóvel 390 px | Mesmos testes, captura aberta; sem overflow ou erros JS |
| Entidades HA | 225 entidades reais; criação, renomeação/estado e remoção de sensor temporário refletidas após expirar cache; sensor removido |
| Privacidade HA | Pessoas, trackers e câmaras omitidos; controlos de estado obsoleto e domínio inválido recusados |
| Docker | 46 containers reais, sem erros de inventário; sem reiniciar containers do utilizador |
| Discos | 4 volumes montados reais, capacidade e espaço disponível; sem operações de escrita nos volumes |
| Agentes | Projeção de 1 trabalho real em execução; perfis locais reais vazios; criação/leitura de perfil testadas no estado isolado |
| Filas | 22 entradas no snapshot inicial; pausa, envio idempotente e cancelamento testados na cópia; sem despacho de modelos |
| Rotinas | Criação e execução manual encaminham para a TurnQueue; ocorrência repetida é idempotente em teste; legado exige opt-in |
| Media | Radarr/Sonarr autenticam; fila real vazia, sem erros; nenhum download iniciado |

O PC local estava offline/inacessível segundo a telemetria existente. Não se validou inferência no PC nem se ligou ou reiniciou equipamento para o teste.

## CPU e RAM no Pavilion-NAS

Medição de `/proc/<pid>/stat` e RSS, com CPU normalizada a **um núcleo**. Dois handlers isolados sem inferência: baseline da versão anterior com segurança de credenciais corrigida (`9218262`, porta 18108) e Station (18109). Amostras: 20,02 s em repouso e 22,79 s em polling, 13 pedidos de leitura no total. A vista anterior consultou dashboard HA/containers; a nova consultou Station/HA/NAS.

| Handler | CPU em repouso | CPU durante leitura | Pico RSS durante leitura |
| --- | ---: | ---: | ---: |
| Anterior | 0,00% | 0,044% | 37,48 MiB |
| Station | 0,00% | 0,702% | 62,48 MiB |

Diferença observada de RSS: cerca de 25 MiB. A Station já tinha sido exercitada com browser e escritas isoladas de fila/rotinas, enquanto a baseline apenas recebeu leituras; não se atribui toda a diferença à interface. Amostras curtas, sem inferência, não estimam o pico de um dia de produção. Numa medição paralela, o processo real anterior manteve cerca de 161,55 MiB e 0,55–0,60% de um núcleo; contém outros trabalhos e não é uma comparação controlada com o harness.

## Segredos e revogação manual

Configuração ativa: `~/.config/maestro/services.json` (0600, diretório 0700). Identificadores: `HA=***`, `RADARR=***`, `SONARR=***`. Os três dão HTTP 200; valores de teste inválidos dão HTTP 401. Os valores configurados **ainda são os anteriores**, não novas credenciais. A validação de rotação retorna falha enquanto não forem substituídos/revogados.

Baseline de revogação em `~/.config/maestro/services-revocation.json` (0600), criada uma vez pelo verificador; contém apenas credenciais privadas necessárias a testar a revogação e nunca é commitada. Não a copiar para logs ou para o chat.

1. **Home Assistant:** Perfil > Long-lived access tokens > criar novo token. Guardá-lo com `python3 tools/configure_service_secrets.py` no terminal privado do NAS (entrada oculta). Executar `python3 tools/verify_service_secrets.py` para confirmar HTTP 200. Depois, no mesmo perfil > Long-lived access tokens, eliminar o token antigo. Rever/desativar também o webhook antigo exposto no histórico.
2. **Radarr:** Settings > General > API Key > regenerar/remover a chave antiga. Esta operação invalida a chave única anterior; atualizar imediatamente o ficheiro privado com o configurador. Atualizar outros clientes que partilhem essa chave.
3. **Sonarr:** Settings > General > API Key > regenerar/remover a chave antiga; atualizar imediatamente o ficheiro privado e os restantes clientes.
4. Executar `python3 tools/verify_service_secrets.py --check-rotation`. Só passa quando as novas dão HTTP 200, diferem das registadas e as antigas dão HTTP 401/403. A saída contém apenas identificadores `***` e códigos HTTP. Não reiniciar o Maestro.

O histórico git contém credenciais antigas; removê-las do código atual não as revoga. A intervenção nos portais continua necessária.

## Rollback executável

- Commit anterior exato registado: `b7db507`, tag local `rollback/station-before-20261227`.
- Destino recomendado: **`9218262`**, tag local e remota **`rollback/station-safe-20261227`**. É a versão funcional anterior com leitura privada de credenciais e sem o webhook embutido, para evitar reintroduzir o segredo antigo ao recuar.
- O destino foi compilado, servido no harness em 18108, validado com 2 impressoras, 9 controlos e 46 containers, e a troca por `git switch --detach` foi ensaiada num terceiro worktree descartável.
- Em produção limpa: `sh tools/station_rollback.sh`. O script recusa alterações locais não commitadas e repõe o tag seguro. Alternativa explícita: `git switch --detach rollback/station-safe-20261227`. O watcher existente carrega o código quando todas as tarefas terminarem; não há restart forçado.
- Dados de conversas/fila/rotinas e ficheiros privados de credenciais ficam fora do checkout. Para regressar à release, trocar para o commit de release registado no relatório privado.

## Estado de produção no fecho da validação

O PR está mergeado e o código está no checkout de produção. Contudo, `http://127.0.0.1:8109/station` ainda devolve **404** no processo que arrancou antes da integração. O watcher aguarda o fim dos trabalhos ativos. Não se reiniciou o `maestro-web` nem se alterou o estado dos trabalhos para forçar reload. O HTTP 200 do Studio não é prova de publicação da Station.

O carregamento efetivo e a captura de produção têm de ser confirmados depois desse reload; até lá, a publicação não é declarada verificada. Um verificador finito de leitura pode registar a evidência posterior sem executar modelos ou reiniciar serviços.
