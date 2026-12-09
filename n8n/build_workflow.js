// Gera ../fellow-hubspot.workflow.json a partir de logic.js (mesmo código testado).
// Rodar:  node n8n/build_workflow.js
// Nenhum segredo aqui: só nomes/ids de credenciais e da data table do n8n.
const fs = require('fs');
const path = require('path');

const LOGIC = fs.readFileSync(path.join(__dirname, 'logic.js'), 'utf8');

const FELLOW_BASE = 'https://sua-empresa.fellow.app/api/v1';
const USER_AGENT = 'acme-fellow-hubspot-sync/1.0';
const DATA_TABLE = { id: 'UefD33Ul8NoufSoG', name: 'fellow_hubspot_enviadas' };
const HUBSPOT_CRED = { name: 'HubSpot - Private App' };

// Uma credencial Header Auth (X-API-KEY) por pessoa. id só da que já existe no n8n;
// as outras são ligadas pelo nome ao importar (ou selecionadas à mão).
const PEOPLE = [
  { owner: 'Matheus', cred: { id: 'ID_DA_CREDENCIAL', name: 'Fellow - Matheus' }, disabled: false },
  { owner: 'Pessoa2', cred: { name: 'Fellow - Pessoa2' }, disabled: true },
  { owner: 'Pessoa3', cred: { name: 'Fellow - Pessoa3' }, disabled: true },
  { owner: 'Pessoa4', cred: { name: 'Fellow - Pessoa4' }, disabled: true },
  { owner: 'Pessoa5', cred: { name: 'Fellow - Pessoa5' }, disabled: true },
];

let idCounter = 0;
const nid = () => `00000000-0000-4000-8000-${String(++idCounter).padStart(12, '0')}`;

function fellowNode(name, endpoint, body, cred, position, disabled, pageLimit) {
  const node = {
    parameters: {
      method: 'POST',
      url: `${FELLOW_BASE}${endpoint}`,
      authentication: 'genericCredentialType',
      genericAuthType: 'httpHeaderAuth',
      sendHeaders: true,
      headerParameters: { parameters: [{ name: 'User-Agent', value: USER_AGENT }] },
      sendBody: true,
      specifyBody: 'json',
      jsonBody: JSON.stringify(body),
      options: {},
    },
    id: nid(),
    name,
    type: 'n8n-nodes-base.httpRequest',
    typeVersion: 4.2,
    position,
    executeOnce: true,
    retryOnFail: true,
    maxTries: 3,
    waitBetweenTries: 2000,
    onError: 'continueRegularOutput',
    credentials: { httpHeaderAuth: cred },
  };
  if (pageLimit) {
    const key = endpoint === '/notes' ? 'notes' : 'recordings';
    node.parameters.options.pagination = {
      pagination: {
        paginationMode: 'updateAParameterInEachRequest',
        parameters: { parameters: [{ type: 'body', name: 'pagination.cursor', value: `={{ $response.body.${key}.page_info.cursor }}` }] },
        paginationCompleteWhen: 'other',
        completeExpression: `={{ !$response.body.${key}.page_info.cursor }}`,
        limitPagesFetched: true,
        maxRequests: pageLimit,
        requestInterval: 400,
      },
    };
  }
  if (disabled) node.disabled = true;
  return node;
}

function codeNode(name, jsCode, position, extra = {}) {
  return { parameters: { jsCode }, id: nid(), name, type: 'n8n-nodes-base.code', typeVersion: 2, position, ...extra };
}

// ---------------------------------------------------------------------------
const CONFIG_CODE = `// ===== CONFIGURAÇÃO =====
// DRY_RUN = true: monta as notas e mostra a prévia no nó "Resumo", sem chamar o HubSpot.
// Só troque para false depois de aprovar a prévia.
const DRY_RUN = true;
const LOOKBACK_HOURS = 72;     // só considera reuniões recentes
const ASSOC_TYPE_ID = 1249;    // Nota -> Projeto (HUBSPOT_DEFINED) neste portal
return [{ json: { dryRun: DRY_RUN, lookbackHours: LOOKBACK_HOURS, assocTypeId: ASSOC_TYPE_ID } }];
`;

const OWNER_TABLE = PEOPLE.map((p) => `  [${JSON.stringify(p.owner)}, ${JSON.stringify(`Fellow ${p.owner}: gravações`)}, ${JSON.stringify(`Fellow ${p.owner}: notas`)}],`).join('\n');

const PLAN_CODE = `${LOGIC}

// ===== Planejar: junta as respostas de todas as chaves e decide o que enviar =====
const cfg = $('Config').first().json;
const OWNERS = [
${OWNER_TABLE}
];

// Junta as páginas de uma resposta paginada num único objeto { <chave>: { data: [...] } }.
function collect(nodeName, key) {
  let items;
  try { items = $(nodeName).all(); } catch (e) { return { skipped: true }; } // nó não executou
  const pages = items.map((i) => i.json || {});
  const err = pages.find((p) => p.error);
  if (err) return { error: err.error };
  if (!pages.some((p) => p && typeof p === 'object' && key in p)) return { skipped: true }; // nó desligado
  return { body: { [key]: { data: pages.flatMap((p) => (p[key] && p[key].data) || []) } } };
}

const ownerResults = [];
const skippedOwners = [];
for (const [owner, recNode, notesNode] of OWNERS) {
  const rec = collect(recNode, 'recordings');
  const notes = collect(notesNode, 'notes');
  if (rec.error || notes.error) { ownerResults.push({ owner, error: rec.error || notes.error }); continue; }
  if (rec.skipped || notes.skipped) { skippedOwners.push(owner); continue; }
  ownerResults.push({ owner, recordings: rec.body, notes: notes.body });
}

const sentIds = $('Ler enviadas').all().map((i) => i.json && i.json.note_id).filter(Boolean).map(String);
const p = plan({ ownerResults, sentIds, now: new Date(), lookbackHours: cfg.lookbackHours });

return [{ json: {
  dryRun: cfg.dryRun,
  stats: p.stats,
  send: p.send.map((s) => ({ ...s, payload: hubspotPayload(s, cfg.assocTypeId) })),
  noTag: p.noTag,
  missingAgenda: p.missingAgenda,
  authErrors: p.authErrors,
  otherErrors: p.otherErrors,
  skippedOwners,
  idsJaEnviados: sentIds.length,
} }];
`;

const TO_SEND_CODE = `// Um item por nota a criar. Em dry-run não sai nada daqui (o HubSpot não é chamado).
const p = $input.first().json;
if (p.dryRun) return [];
return p.send.map((s) => ({ json: s }));
`;

const MARK_CODE = `// Só marca como enviada a nota que o HubSpot aceitou (resposta com id).
// A saída do HTTP Request tem a mesma ordem da entrada.
const sent = $('Para enviar').all();
const out = [];
$input.all().forEach((r, i) => {
  const s = sent[i] && sent[i].json;
  if (s && r.json && r.json.id && !r.json.error) {
    out.push({ json: { note_id: s.noteId, hubspot_note_id: String(r.json.id), projeto: String(s.projectId), via: s.owner, titulo: String(s.title).slice(0, 200) } });
  }
});
return out;
`;

const SUMMARY_CODE = `// Resumo da rodada. Termina em ERRO (visível em Executions) se alguma chave do
// Fellow foi recusada, se o Fellow falhou, ou se o HubSpot recusou alguma nota.
const p = $('Planejar').first().json;
let toSend = [];
let hs = [];
try { toSend = $('Para enviar').all(); } catch (e) {}
try { hs = $('HubSpot: criar nota').all(); } catch (e) {}

const falhasHubspot = [];
let enviadas = 0;
hs.forEach((r, i) => {
  const s = (toSend[i] && toSend[i].json) || {};
  if (r.json && r.json.id && !r.json.error) enviadas++;
  else falhasHubspot.push({ noteId: s.noteId, titulo: s.title, projeto: s.projectId,
    erro: String((r.json && r.json.error && (r.json.error.message || r.json.error.description)) || JSON.stringify(r.json)).slice(0, 300) });
});

const resumo = {
  modo: p.dryRun ? 'DRY-RUN: nada foi enviado ao HubSpot' : 'envio real',
  enviadas,
  seriam_enviadas: p.dryRun ? p.send.length : undefined,
  contagens: p.stats,
  ids_ja_enviados_na_tabela: p.idsJaEnviados,
  sem_tag: p.noTag,
  agenda_nao_encontrada: p.missingAgenda,
  chaves_recusadas: p.authErrors,
  outros_erros_fellow: p.otherErrors,
  falhas_hubspot: falhasHubspot,
  pessoas_sem_no_ativo: p.skippedOwners,
};

const problemas = [];
for (const a of p.authErrors) problemas.push(\`Chave do Fellow de \${a.owner} recusada (401/403): renove a credencial "Fellow - \${a.owner}". Detalhe: \${a.message}\`);
for (const o of p.otherErrors) problemas.push(\`Fellow falhou para \${o.owner}: \${o.message}\`);
for (const f of falhasHubspot) problemas.push(\`HubSpot recusou a nota "\${f.titulo}" (Projeto \${f.projeto}): \${f.erro}\`);
if (problemas.length) {
  throw new Error(problemas.length + ' problema(s) nesta rodada:\\n- ' + problemas.join('\\n- ') + '\\n(As outras chaves foram processadas normalmente.)');
}

const items = [{ json: resumo }];
if (p.dryRun) {
  for (const s of p.send) {
    items.push({ json: { previa: true, titulo: s.title, projeto_hsid: s.projectId, via: s.owner,
      hs_timestamp: s.timestamp, caracteres: s.chars, truncada: s.truncated, link_reuniao: s.recapUrl,
      hs_note_body: s.bodyHtml } });
  }
}
return items;
`;

// ---------------------------------------------------------------------------
const nodes = [];
const connections = {};
const link = (from, to) => { (connections[from] = connections[from] || { main: [[]] }).main[0].push({ node: to, type: 'main', index: 0 }); };

const notesBody = { include: { content_markdown: true }, pagination: { page_size: 50 } };
const recBody = { include: { ai_notes: true }, pagination: { page_size: 50 } };

nodes.push({ parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 15 }] } }, id: nid(), name: 'A cada 15 min',
  type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [0, 300] });
nodes.push(codeNode('Config', CONFIG_CODE, [220, 300]));
nodes.push({
  parameters: {
    resource: 'row', operation: 'get',
    dataTableId: { __rl: true, mode: 'list', value: DATA_TABLE.id, cachedResultName: DATA_TABLE.name },
    returnAll: true,
  },
  id: nid(), name: 'Ler enviadas', type: 'n8n-nodes-base.dataTable', typeVersion: 1, position: [440, 300],
  alwaysOutputData: true,
});
link('A cada 15 min', 'Config');
link('Config', 'Ler enviadas');

let prev = 'Ler enviadas';
let x = 660;
for (const p of PEOPLE) {
  const g = `Fellow ${p.owner}: gravações`;
  const n = `Fellow ${p.owner}: notas`;
  nodes.push(fellowNode(g, '/recordings', recBody, p.cred, [x, 300], p.disabled, 0));
  nodes.push(fellowNode(n, '/notes', notesBody, p.cred, [x + 220, 300], p.disabled, 3));
  link(prev, g);
  link(g, n);
  prev = n;
  x += 440;
}

const planX = x;
nodes.push(codeNode('Planejar', PLAN_CODE, [planX, 300]));
link(prev, 'Planejar');

// Ramo de cima (executa primeiro): envio real. Ramo de baixo: resumo/erros.
nodes.push(codeNode('Para enviar', TO_SEND_CODE, [planX + 240, 160]));
nodes.push({
  parameters: {
    method: 'POST',
    url: 'https://api.hubapi.com/crm/v3/objects/notes',
    authentication: 'genericCredentialType',
    genericAuthType: 'httpHeaderAuth',
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify($json.payload) }}',
    options: { batching: { batch: { batchSize: 1, batchInterval: 300 } } },
  },
  id: nid(), name: 'HubSpot: criar nota', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.2,
  position: [planX + 480, 160], onError: 'continueRegularOutput',
  credentials: { httpHeaderAuth: HUBSPOT_CRED },
});
nodes.push(codeNode('Marcar enviadas', MARK_CODE, [planX + 720, 160]));
nodes.push({
  parameters: {
    resource: 'row', operation: 'insert',
    dataTableId: { __rl: true, mode: 'list', value: DATA_TABLE.id, cachedResultName: DATA_TABLE.name },
    columns: { mappingMode: 'autoMapInputData', value: {}, matchingColumns: [], schema: [] },
    options: {},
  },
  id: nid(), name: 'Gravar enviadas', type: 'n8n-nodes-base.dataTable', typeVersion: 1, position: [planX + 960, 160],
});
nodes.push(codeNode('Resumo', SUMMARY_CODE, [planX + 240, 480]));
link('Planejar', 'Para enviar');
link('Planejar', 'Resumo');
link('Para enviar', 'HubSpot: criar nota');
link('HubSpot: criar nota', 'Marcar enviadas');
link('Marcar enviadas', 'Gravar enviadas');

nodes.push({
  parameters: {
    content: '## Fellow → HubSpot\nLeia o README.md antes de ativar.\n\n1. **Config**: `DRY_RUN = true` até aprovar a prévia (nó **Resumo**).\n2. Uma credencial Header Auth por pessoa (`X-API-KEY`). Nó de quem ainda não tem chave fica **desligado**.\n3. Ids enviados ficam na Data Table **fellow_hubspot_enviadas**.\n4. Erros (chave recusada, HubSpot) fazem a execução terminar em **erro** no nó Resumo.',
    height: 300, width: 420,
  },
  id: nid(), name: 'Leia-me', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, -60],
});

const workflow = {
  name: 'Fellow → HubSpot (notas de IA)',
  nodes,
  connections,
  active: false,
  // Execuções com sucesso não são guardadas (cada uma carrega o conteúdo das reuniões);
  // as com erro ficam, para diagnóstico.
  settings: { executionOrder: 'v1', timezone: 'America/Sao_Paulo', saveManualExecutions: true,
    saveDataSuccessExecution: 'none', saveDataErrorExecution: 'all' },
  pinData: {},
};

const out = path.join(__dirname, '..', 'fellow-hubspot.workflow.json');
fs.writeFileSync(out, JSON.stringify(workflow, null, 2) + '\n');
console.log('gerado:', out, '-', nodes.length, 'nós');
