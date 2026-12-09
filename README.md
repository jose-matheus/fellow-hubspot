# Fellow → HubSpot: notas de reunião automáticas

Integração que leva as **notas de IA das reuniões gravadas no Fellow** para o **HubSpot CRM**,
associadas ao registro certo. Substituiu uma automação do Zapier por um workflow no
**n8n**, com a lógica em JavaScript testável fora do n8n e uma versão de
referência em Python.

> Projeto real, feito no trabalho. Nome da empresa (aqui "Acme"), domínios (`exemplo.com.br`), ids e nomes de pessoas foram trocados por valores de exemplo.
> O manual de operação (credenciais, ativação, onde ver erros) está em [`OPERACAO.md`](OPERACAO.md).

## Problema

O time grava as reuniões com clientes no Fellow, que gera um resumo com IA. Esse resumo precisava
aparecer no HubSpot, no registro do projeto do cliente, sem ninguém copiar e colar.

## Como funciona

1. A cada 15 minutos, o workflow lê as gravações e as notas recentes de cada pessoa do time na API do Fellow.
2. Na pauta da reunião, procura a tag `[HSID:123456789]`, que é o id do registro no HubSpot.
3. Monta a nota: converte as seções da IA (resumo, próximos passos, decisões, tópicos) em HTML.
4. Cria a nota no HubSpot (`POST /crm/v3/objects/notes`) associada ao registro.
5. Grava o id da nota do Fellow numa tabela do n8n, **só depois** de o HubSpot confirmar,
   para não duplicar nem perder nada.

```
Agendador (15 min) → Config → Ler enviadas
  → Fellow: gravações → Fellow: notas   (uma vez por pessoa)
  → Planejar ─┬→ HubSpot: criar nota → Marcar enviadas → Gravar enviadas
              └→ Resumo (prévia no modo teste; termina em erro se algo falhou)
```

## Decisões técnicas

- **Lógica separada do n8n:** `n8n/logic.js` é JavaScript puro (sem dependências) e tem testes
  próprios. `n8n/build_workflow.js` injeta essa lógica nos nós e gera o `fellow-hubspot.workflow.json`
  que é importado no n8n. Assim o workflow nunca é editado à mão.
- **Deduplicação:** uma reunião vista por duas pessoas sai uma vez só (chave: id da nota do Fellow).
- **Modo teste (`DRY_RUN`):** mostra as notas que seriam criadas sem enviar nada.
- **Falhas visíveis e isoladas:** chave do Fellow vencida (401/403) gera erro com o nome da credencial a
  renovar, e as outras pessoas continuam sendo processadas na mesma rodada. Nota recusada pelo HubSpot
  não é marcada e é tentada de novo.
- **Limite de API:** no máximo 20 chamadas por rodada, cerca de 1.900 por dia, abaixo do limite de 10 mil do Fellow.
- **Segurança:** chaves só nas credenciais do n8n, restritas ao domínio de cada API; execuções bem-sucedidas
  não são guardadas, porque carregam o conteúdo das reuniões.

## Arquivos

| Arquivo | O que é |
|---|---|
| `n8n/logic.js` | lógica: tag, Markdown → HTML, deduplicação, truncamento, plano de envio |
| `n8n/logic.test.js` | 27 testes da lógica (`node --test n8n/`) |
| `n8n/build_workflow.js` | gera o JSON do workflow a partir do `logic.js` |
| `fellow-hubspot.workflow.json` | workflow pronto para importar no n8n (gerado) |
| `fellow_to_hubspot.py` | versão em Python, de referência e plano B |
| `test_fellow_to_hubspot.py` | 14 testes da versão em Python |

## Como rodar os testes

```bash
node --test n8n/                         # Node.js 20+
python -m unittest test_fellow_to_hubspot  # Python 3.11+
```

Para gerar o workflow depois de mudar a lógica: `node n8n/build_workflow.js`.

## Tecnologias

n8n, JavaScript (Node.js), Python, API REST do Fellow, API do HubSpot CRM (objetos, notas e associações).
