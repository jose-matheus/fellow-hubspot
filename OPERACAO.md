# Fellow → HubSpot no n8n

Substitui o Zap "Fellow AI Note to HubSpot CRM Object". A cada 15 minutos o workflow
lê as reuniões gravadas no Fellow, uma vez por chave de API. Quando a agenda tem a tag
`[HSID:123456789]`, ele cria uma Nota no HubSpot com a nota de IA e a associa ao registro
de **Projeto** com esse ID.

O `fellow_to_hubspot.py` fica como referência e plano B.

## Arquivos

| Arquivo | O que é |
|---|---|
| `fellow-hubspot.workflow.json` | Workflow para importar no n8n (gerado, não edite à mão) |
| `n8n/logic.js` | Lógica pura: tag, conversão Markdown→HTML, deduplicação, truncamento |
| `n8n/logic.test.js` | Testes da lógica, rodam fora do n8n: `node --test n8n/` |
| `n8n/build_workflow.js` | Gera o JSON a partir do `logic.js`: `node n8n/build_workflow.js` |

Para mudar a lógica: edite `n8n/logic.js`, rode os testes e depois o build, e reimporte o JSON.

## Como funciona

```
A cada 15 min → Config → Ler enviadas (Data Table)
  → Fellow <pessoa>: gravações (POST /recordings) → Fellow <pessoa>: notas (POST /notes)   × 5 pessoas
  → Planejar ─┬→ Para enviar → HubSpot: criar nota → Marcar enviadas → Gravar enviadas
              └→ Resumo (prévia no dry-run; termina em ERRO se houver problema)
```

- **2 a 4 chamadas ao Fellow por pessoa a cada rodada.** `/recordings` traz a nota de IA. `/notes` traz a agenda (`content_markdown`), onde fica a tag. Com as 5 pessoas, são no máximo 20 chamadas por rodada, ou cerca de 1.900 por dia, abaixo do limite de 10 mil.
- **Deduplicação pelo id da nota do Fellow.** Uma reunião vista por duas chaves sai uma vez só. Os ids enviados ficam na Data Table **`fellow_hubspot_enviadas`**, e um id só é gravado depois de o HubSpot responder com sucesso.
- **Reunião sem tag:** nada é enviado, e ela aparece em `sem_tag` no nó **Resumo**.
- **Nota de IA ainda não gerada:** a reunião é tentada de novo na rodada seguinte.
- **Reuniões mais antigas que 72h** (`LOOKBACK_HOURS` no nó Config) são ignoradas.

## 1. Credenciais (Credentials → Create credential → **Header Auth**)

A chave vai sempre no campo *Value* da credencial. Nunca cole a chave em nó, arquivo ou chat.

| Nome da credencial | Name | Value |
|---|---|---|
| `Fellow - Matheus` (já existe) | `X-API-KEY` | chave do Fellow do Matheus |
| `Fellow - Pessoa2`, `Fellow - Pessoa3`, `Fellow - Pessoa4`, `Fellow - Pessoa5` | `X-API-KEY` | chave de cada pessoa |
| `HubSpot - Private App` | `Authorization` | `Bearer ` + chave de serviço "Integração de notas - Fellow". Escopos: `crm.objects.contacts.write`, `crm.objects.custom.read` e `crm.objects.custom.write` |

Cada pessoa gera a própria chave no Fellow, em **avatar → Settings → API, MCP & Webhooks → + New API key**.
A chave só enxerga as reuniões do dono dela.

## 2. Importar

O workflow **já está no n8n** com o nome "Fellow → HubSpot (notas de IA)" e está inativo.
Para importar de novo: **Create workflow → ⋯ → Import from File** → `fellow-hubspot.workflow.json`. Depois:

1. Nos nós `Fellow <pessoa>`, confira a credencial selecionada. O nó de quem ainda não tem chave fica **desligado** (Deactivate).
2. No nó `HubSpot: criar nota`, selecione `HubSpot - Private App`.
   **Confira sempre.** Ao importar, o n8n pode escolher sozinho outra credencial do tipo Header Auth. Já aconteceu: ele ligou `Fellow - Matheus` neste nó, e isso mandaria a chave do Fellow para o HubSpot. A credencial do HubSpot está restrita a `api.hubapi.com` (Allowed Domains). Faça o mesmo nas do Fellow, com `sua-empresa.fellow.app`.
3. Nos nós `Ler enviadas` e `Gravar enviadas`, confira se a tabela é `fellow_hubspot_enviadas`. Em outra instância, crie a tabela com as colunas de texto `note_id`, `hubspot_note_id`, `projeto`, `via` e `titulo`.

## 3. Testar (dry-run)

1. No nó **Config**, deixe `DRY_RUN = true`. É o padrão.
2. Clique em **Execute workflow**.
3. Abra o nó **Resumo**. O primeiro item traz as contagens, a lista `sem_tag` e os erros. Os itens com `previa: true` são as notas que **seriam** criadas, com o Projeto, o horário e o HTML (`hs_note_body`).
4. Nada vai para o HubSpot nem para a tabela: o nó `HubSpot: criar nota` não executa.

Para testar com reuniões mais antigas, aumente `LOOKBACK_HOURS` no Config só durante o teste.

## 4. Primeiro envio real (só depois de aprovar a prévia)

1. Escolha uma reunião recente com a tag em que você e a Pessoa 5 estejam.
2. No Config, troque para `DRY_RUN = false`, salve e clique em **Execute workflow**.
   **Atenção:** com `DRY_RUN = false`, a execução manual **envia de verdade e grava na tabela**.
3. Confira três coisas: a nota no Projeto certo (título com link, títulos, negrito, listas), uma linha nova em `fellow_hubspot_enviadas`, e a ausência de nota nova ao rodar de novo.

## 5. Ativar

Ligue a chave **Inactive → Active**, no canto de cima. Com o workflow ativo, ele roda sozinho a cada 15 minutos.

**Transição sem duplicar.** Uma pessoa por vez:
1. Crie a credencial `Fellow - <pessoa>` e ative o nó dela (os dois: gravações e notas).
2. **No mesmo momento**, desligue o Zap dela.

Se o Zap e o workflow ficarem ligados juntos para a mesma pessoa, as notas saem duplicadas: a tabela do n8n não conhece o que o Zap enviou.

## 6. Onde ver erros

- **Executions**, na aba do workflow: execuções com problema aparecem em vermelho. Só as execuções automáticas **com erro** ficam guardadas. As que deram certo não são salvas (Workflow settings → "Save successful production executions" = Do not save), porque cada uma carrega o conteúdo das reuniões. As execuções manuais continuam salvas. O nó **Resumo** termina em erro com a lista de problemas, por exemplo `Chave do Fellow de Pessoa2 recusada (401/403): renove a credencial "Fellow - Pessoa2"`. As outras chaves são processadas normalmente na mesma rodada.
- Isso também vale para uma nota que o HubSpot recusou: ela não é marcada e será tentada de novo na próxima rodada.
- Para receber aviso por e-mail ou Slack, vá em **Workflow settings → Error workflow** e aponte para um workflow de alerta. Isso ainda não está configurado.

## O que não foi possível confirmar

Confirmado em 18/11/2026, com a chave do Matheus, no n8n 1.123.4:
- formato de `/recordings` e `/notes`, nomes dos campos e paginação de `/notes`;
- dry-run completo;
- **primeiro envio real**: a reunião "Reunião de teste" virou a nota 100000000001 no HubSpot, associada ao Projeto 200000000002 (tipo 0000, com os 3 escopos da chave de serviço);
- a linha foi gravada em `fellow_hubspot_enviadas`, e uma segunda rodada não duplicou;
- um 401 do HubSpot (credencial sem `Bearer `) terminou em erro visível, sem marcar nada como enviado.

Ainda **não** confirmado:

1. ~~A nota dentro do HubSpot.~~ Conferida pelo Matheus em 19/11/2026: link, títulos, negrito e listas certos.
2. **Duas pessoas com chave na mesma reunião.** Até agora só existe a chave do Matheus. A deduplicação entre chaves está coberta pelos testes, mas não foi vista ao vivo.
3. **Link no título.** A API não devolve o "Recap URL" do Zap. Uso `https://sua-empresa.fellow.app/meetings/<event_guid>/`, que abre a reunião com a gravação e a nota de IA (testado no navegador). O link curto `fellow.link/...` do botão "Copy link" não vem na API.
4. **Formato da nota de IA.** A API devolve a nota em seções (Summary, Action items, Decisions, Topics), não em Markdown pronto como o Zap recebia. Eu monto o Markdown: título por seção, listas, o responsável entre parênteses nos action items, e seções vazias omitidas. Vale comparar com uma nota que o Zap já criou.
5. **Chave inválida, ao vivo.** Os testes unitários cobrem o caso, mas não testei com uma chave revogada de verdade. A detecção usa 401/403 ou "Authorization/Forbidden" na mensagem de erro.
6. **Chaves das outras 4 pessoas.** Os nós estão prontos e desligados, e as credenciais ainda não existem.
7. **`/recordings` busca só 1 página (50 gravações).** Para o Matheus, isso cobre cerca de 2 semanas, folgado para a janela de 72h. A paginação por cursor está ligada só em `/notes` (até 3 páginas), onde foi testada.
8. **`hs_timestamp`** usa o `event_start` da nota (o "Event Start" do Zap). Se não houver, usa o início da gravação.
