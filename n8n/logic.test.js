// Testes da lógica pura (porte de test_fellow_to_hubspot.py, adaptado ao formato
// real da API do Fellow confirmado em 2026-11-18). Conteúdo das reuniões é fictício.
// Rodar:  node --test n8n/
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('./logic.js');

const NOW = new Date('2026-11-18T12:00:00Z');
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3600e3).toISOString();
const MD = '# Summary\n\nReunião sobre **Meta** <script>x</script>.\n\n# Action Items\n\n* Item um\n* Item dois\n\n# Decisions\n\n* Decisão A';

const AI_NOTES = [{
  id: 'GENERAL', is_active: true, title: 'GENERAL', template_creator: 'Fellow',
  sections: [
    { title: 'Summary', type: 'STANDARD', content: 'Reunião sobre **Meta** <script>x</script>.' },
    { title: 'Action items', type: 'STANDARD', content: [
      { timestamp: 10, text: 'Enviar proposta', id: 'a1', assignees: [{ id: 'u1', full_name: 'Ana Teste', email: 'x' }], status: 'Incomplete' },
      { timestamp: 20, text: 'Revisar contrato', id: 'a2', assignees: [] },
    ] },
    { title: 'Decisions', type: 'STANDARD', content: [{ timestamp: 30, text: 'Decisão A' }] },
    { title: 'Topics', type: 'STANDARD', content: [
      { title: 'Onboarding', bullet_points: [{ timestamp: 1, text: 'ponto 1' }, { timestamp: 2, text: 'ponto 2' }] },
      { title: 'Preço', bullet_points: [{ timestamp: 3, text: 'ponto 3' }] },
    ] },
  ],
}];

function recording({ nid = 'N1', ai = AI_NOTES, start = hoursAgo(2), guid = 'abc_20261118T170000Z' } = {}) {
  return { id: 'R-' + nid, title: 'Verificação & Meta', started_at: start, event_guid: guid,
    note_id: nid, ai_notes: ai, transcript: null, media_url: null };
}
const EVENT_START = '2026-11-18T10:00:00Z';
function note(nid = 'N1', agenda = 'Pauta\n[HSID:123456789]\n', eventStart = EVENT_START) {
  return { id: nid, title: 'Verificação & Meta', event_start: eventStart, content_markdown: agenda };
}
function owner(name, recs, notes) {
  return { owner: name,
    recordings: { recordings: { page_info: { cursor: null }, data: recs } },
    notes: { notes: { page_info: { cursor: null }, data: notes } } };
}
const run = (ownerResults, extra = {}) => L.plan({ ownerResults, sentIds: [], now: NOW, ...extra });

// ---- tag ----
test('parseHsid', () => {
  assert.equal(L.parseHsid('aula\n[HSID:300000000003]\nmais'), '300000000003');
  assert.equal(L.parseHsid('[HSID: 123]'), null);
  assert.equal(L.parseHsid(null), null);
});

// ---- Markdown -> HTML ----
test('markdown escapa HTML e formata', () => {
  const out = L.markdownToHtml(MD);
  assert.ok(out.includes('<h2>Summary</h2>'));
  assert.ok(out.includes('<b>Meta</b>'));
  assert.ok(!out.includes('<script>'));
  assert.ok(out.includes('&lt;script&gt;'));
  assert.ok(out.includes('<ul><li>Item um</li><li>Item dois</li></ul>'));
});

test('markdown: h3/h4, lista com hífen e quebras', () => {
  const out = L.markdownToHtml('## A\n### B\n- x\n- y\n\n\nfim');
  assert.ok(out.includes('<h3>A</h3>'));
  assert.ok(out.includes('<h4>B</h4>'));
  assert.ok(out.includes('<ul><li>x</li><li>y</li></ul>'));
  assert.ok(!out.includes('\n'));
});

test('markdown: mesma saída do script Python para o texto de referência', () => {
  // Valor gerado com fellow_to_hubspot.markdown_to_html(AI) de test_fellow_to_hubspot.py.
  const expected = '<h2>Summary</h2><br><br>Reunião sobre <b>Meta</b> &lt;script&gt;x&lt;/script&gt;.<br><br><h2>Action Items</h2> <ul><li>Item um</li><li>Item dois</li></ul> <h2>Decisions</h2> <ul><li>Decisão A</li></ul>';
  assert.equal(L.markdownToHtml(MD), expected);
});

// ---- nota de IA estruturada -> Markdown ----
test('aiNotesToMarkdown monta seções, listas, responsáveis e tópicos', () => {
  const md = L.aiNotesToMarkdown(AI_NOTES);
  assert.ok(md.startsWith('# Summary\n\nReunião sobre **Meta**'));
  assert.ok(md.includes('# Action items\n\n* Enviar proposta (Ana Teste)\n* Revisar contrato'));
  assert.ok(md.includes('# Decisions\n\n* Decisão A'));
  assert.ok(md.includes('# Topics\n\n**Onboarding**\n* ponto 1\n* ponto 2\n\n**Preço**\n* ponto 3'));
});

test('aiNotesToMarkdown -> HTML com títulos, negrito e listas', () => {
  const html = L.markdownToHtml(L.aiNotesToMarkdown(AI_NOTES));
  assert.ok(html.includes('<h2>Action items</h2> <ul><li>Enviar proposta (Ana Teste)</li><li>Revisar contrato</li></ul>'));
  assert.ok(html.includes('<b>Onboarding</b> <ul><li>ponto 1</li><li>ponto 2</li></ul>'));
  assert.ok(!html.includes('<script>'));
});

test('seção vazia não vira título solto', () => {
  const md = L.aiNotesToMarkdown([{ is_active: true, sections: [
    { title: 'Summary', content: 'Teste.' }, { title: 'Action items', content: [] },
    { title: 'Decisions', content: [] }, { title: 'Topics', content: '  ' },
  ] }]);
  assert.equal(md, '# Summary\n\nTeste.');
});

test('aiNotesToMarkdown usa só modelos ativos e tolera vazio', () => {
  const two = [{ is_active: false, sections: [{ title: 'Velho', content: 'x' }] }, { is_active: true, sections: [{ title: 'Novo', content: 'y' }] }];
  assert.equal(L.aiNotesToMarkdown(two), '# Novo\n\ny');
  assert.equal(L.aiNotesToMarkdown([]), '');
  assert.equal(L.aiNotesToMarkdown(null), '');
  assert.equal(L.aiNotesToMarkdown([{ is_active: true, sections: [] }]), '');
});

// ---- cabeçalho e truncamento ----
test('cabeçalho com link e título escapado', () => {
  const out = L.buildNoteHtml('Verificação & Meta', 'https://x.fellow.app/r/abc', '# A');
  assert.ok(out.startsWith('<p>Meeting: <a href="https://x.fellow.app/r/abc">Verificação &amp; Meta</a> | AI Notes by Fellow</p>'));
});

test('link da reunião vem do event_guid', () => {
  assert.equal(L.recapUrlFor('abc_20261118T170000Z'), 'https://sua-empresa.fellow.app/meetings/abc_20261118T170000Z/');
  assert.equal(L.recapUrlFor(null), null);
  assert.ok(L.buildNoteHtml('T', null, 'x').startsWith('<p>Meeting: T | AI Notes by Fellow</p>'));
});

test('corpo truncado no limite e com aviso', () => {
  const out = L.buildNoteHtml('T', 'u', 'palavra '.repeat(20000));
  assert.ok(out.length <= L.HUBSPOT_BODY_LIMIT);
  assert.ok(out.endsWith(L.TRUNCATED_NOTICE));
});

test('corpo curto não é truncado', () => {
  assert.ok(!L.buildNoteHtml('T', 'u', 'oi').includes('truncada'));
});

// ---- fluxo, deduplicação ----
test('envia uma vez, no Projeto certo, com link e timestamp', () => {
  const r = run([owner('ana', [recording()], [note()])]);
  assert.equal(r.send.length, 1);
  const s = r.send[0];
  assert.equal(s.projectId, '123456789');
  assert.equal(s.timestamp, EVENT_START); // event_start da nota, como o "Event Start" do Zap
  assert.ok(s.bodyHtml.startsWith('<p>Meeting: <a href="https://sua-empresa.fellow.app/meetings/abc_20261118T170000Z/">'));
  assert.ok(s.bodyHtml.includes('<h2>Summary</h2>'));
  assert.deepEqual(r.authErrors, []);
});

test('sem event_start, usa o início da gravação', () => {
  const r = run([owner('a', [recording()], [note('N1', '[HSID:1]', null)])]);
  assert.equal(r.send[0].timestamp, hoursAgo(2).replace(/\.\d{3}Z$/, 'Z'));
});

test('mesma reunião em duas chaves sai uma vez', () => {
  const r = run([owner('matheus', [recording()], [note()]), owner('catherine', [recording()], [note()])]);
  assert.equal(r.send.length, 1);
  assert.equal(r.stats.ja_enviadas, 1);
});

test('id já enviado em rodada anterior não sai de novo', () => {
  const r = L.plan({ ownerResults: [owner('a', [recording()], [note()])], sentIds: ['N1'], now: NOW });
  assert.equal(r.send.length, 0);
  assert.equal(r.stats.ja_enviadas, 1);
});

test('rodar duas vezes com o estado gravado não duplica', () => {
  const sent = new Set();
  const first = L.plan({ ownerResults: [owner('a', [recording()], [note()])], sentIds: sent, now: NOW });
  first.send.forEach((s) => sent.add(s.noteId)); // o workflow só grava depois do sucesso no HubSpot
  const second = L.plan({ ownerResults: [owner('a', [recording()], [note()])], sentIds: sent, now: NOW });
  assert.equal(first.send.length, 1);
  assert.equal(second.send.length, 0);
});

test('sem tag: não envia, vai para o log e não é marcada', () => {
  const r = run([owner('a', [recording()], [note('N1', 'pauta sem tag')])]);
  assert.equal(r.send.length, 0);
  assert.equal(r.stats.sem_tag, 1);
  assert.deepEqual(r.noTag, [{ noteId: 'N1', owner: 'a', title: 'Verificação & Meta' }]);
});

test('agenda fora da página de uma chave, mas achada por outra', () => {
  const r = run([owner('a', [recording()], []), owner('b', [recording()], [note()])]);
  assert.equal(r.send.length, 1);
  assert.equal(r.missingAgenda.length, 0);
});

test('agenda não encontrada por nenhuma chave fica pendente', () => {
  const r = run([owner('a', [recording()], [])]);
  assert.equal(r.send.length, 0);
  assert.equal(r.missingAgenda.length, 1);
});

test('reunião antiga ignorada e nota de IA ausente espera', () => {
  const r = run([owner('a', [recording({ nid: 'old', start: hoursAgo(200) }), recording({ nid: 'n2', ai: [] })], [note('old'), note('n2')])]);
  assert.equal(r.send.length, 0);
  assert.equal(r.stats.antigas, 1);
  assert.equal(r.stats.aguardando_ia, 1);
});

test('nota de IA ausente numa chave não impede a outra de enviar', () => {
  const r = run([owner('a', [recording({ ai: [] })], [note()]), owner('b', [recording()], [note()])]);
  assert.equal(r.send.length, 1);
  assert.equal(r.send[0].owner, 'b');
});

// ---- erros ----
test('chave recusada é reportada e as outras continuam', () => {
  const r = run([
    { owner: 'vencida', error: { message: 'Authorization failed - please check your credentials', httpCode: '401' } },
    owner('ok', [recording()], [note()]),
  ]);
  assert.equal(r.authErrors.length, 1);
  assert.equal(r.authErrors[0].owner, 'vencida');
  assert.equal(r.send.length, 1);
});

test('erro que não é de autenticação fica separado', () => {
  const r = run([{ owner: 'x', error: { message: 'getaddrinfo ENOTFOUND' } }]);
  assert.equal(r.authErrors.length, 0);
  assert.equal(r.otherErrors.length, 1);
});

test('isAuthError reconhece 401, 403 e Forbidden', () => {
  assert.ok(L.isAuthError({ httpCode: '401' }));
  assert.ok(L.isAuthError({ status: 403 }));
  assert.ok(L.isAuthError({ message: 'Forbidden - perhaps check your credentials?' }));
  assert.ok(!L.isAuthError({ message: 'timeout' }));
});

// ---- utilidades ----
test('parseTime aceita ISO e epoch', () => {
  assert.equal(L.parseTime('2026-11-10T10:00:00Z').toISOString(), '2026-11-10T10:00:00.000Z');
  assert.equal(L.parseTime(1700000000).getTime(), 1700000000000);
  assert.equal(L.parseTime(1700000000000).getTime(), 1700000000000);
  assert.equal(L.parseTime('lixo'), null);
});

test('formato do payload do HubSpot', () => {
  const p = L.hubspotPayload({ projectId: '987', timestamp: '2026-11-10T10:00:00Z', bodyHtml: '<p>x</p>' });
  assert.deepEqual(p.associations[0].to, { id: '987' });
  assert.deepEqual(p.associations[0].types[0], { associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 1249 });
  assert.deepEqual(p.properties, { hs_timestamp: '2026-11-10T10:00:00Z', hs_note_body: '<p>x</p>' });
});
