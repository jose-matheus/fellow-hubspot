// Lógica pura do fluxo Fellow -> HubSpot (porte de fellow_to_hubspot.py).
// Sem dependências: build_workflow.js cola este arquivo dentro do Code node
// "Planejar" do n8n, e logic.test.js testa o mesmo código fora do n8n.
// Não use require/process aqui: o Code node não tem acesso a eles.
//
// Formato da API do Fellow confirmado em 2026-11-18 (n8n, chave do Matheus):
//   POST /recordings {include:{ai_notes:true}} -> { recordings: { page_info:{cursor}, data:[{
//        id, title, started_at, event_guid, note_id, ai_notes:[{ id, is_active, title,
//        sections:[{ title, type, content: string | [{text, assignees:[{full_name}]}]
//                                          | [{title, bullet_points:[{text}]}] }] }] }] } }
//   POST /notes {include:{content_markdown:true}} -> { notes: { page_info, data:[{
//        id, title, event_guid, event_start, content_markdown }] } }
//   content_markdown é a agenda/nota da reunião: é onde fica a tag [HSID:...].
//   A API não devolve o link de recap; o link da reunião no Fellow é
//   https://sua-empresa.fellow.app/meetings/<event_guid>/ (abre gravação + nota de IA).

const TAG_RE = /\[HSID:(\d+)\]/;
const HUBSPOT_BODY_LIMIT = 65536;
const TRUNCATED_NOTICE = '<p>[nota truncada: veja a gravação completa no link acima]</p>';
const FELLOW_APP_URL = 'https://sua-empresa.fellow.app';

function isEmpty(v) {
  return v === null || v === undefined || v === '' ||
    (Array.isArray(v) && v.length === 0) ||
    (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
}

// Primeiro valor não vazio entre vários caminhos ("a.b" = objeto aninhado).
function pick(data, ...paths) {
  for (const path of paths) {
    let cur = data;
    for (const part of path.split('.')) {
      if (cur && typeof cur === 'object' && !Array.isArray(cur) && part in cur) cur = cur[part];
      else { cur = null; break; }
    }
    if (!isEmpty(cur)) return cur;
  }
  return null;
}

function escapeHtml(text, quote) {
  let out = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  if (quote) out = out.replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
  return out;
}

// ---------------------------------------------------------------------------
// Nota de IA estruturada -> Markdown (o que o Zap recebia pronto como "AI Notes")
// ---------------------------------------------------------------------------
function oneLine(s) {
  return String(s === null || s === undefined ? '' : s).replace(/\s*\n\s*/g, ' ').trim();
}

function sectionItemToMarkdown(item) {
  if (item === null || item === undefined) return '';
  if (typeof item !== 'object') return '* ' + oneLine(item);
  if (Array.isArray(item.bullet_points)) { // Topics: {title, bullet_points:[{text}]}
    const lines = [];
    if (item.title) lines.push('**' + oneLine(item.title) + '**');
    for (const bp of item.bullet_points) {
      const t = oneLine(bp && typeof bp === 'object' ? bp.text : bp);
      if (t) lines.push('* ' + t);
    }
    return lines.join('\n');
  }
  let text = oneLine(item.text !== undefined ? item.text : item.title);
  if (!text) return '';
  const names = (item.assignees || []).map((a) => a && a.full_name).filter(Boolean);
  if (names.length) text += ' (' + names.join(', ') + ')';
  return '* ' + text;
}

// Seção sem conteúdo (ex.: "Decisions" vazia) não gera título solto.
function sectionToMarkdown(section) {
  if (!section) return '';
  const c = section.content;
  let body = '';
  if (typeof c === 'string') {
    body = c.trim();
  } else if (Array.isArray(c)) {
    // Lista simples vira uma <ul>; tópicos (subtítulo + marcadores) ficam em blocos separados.
    const blocks = c.map(sectionItemToMarkdown).filter(Boolean);
    const hasTopics = c.some((x) => x && Array.isArray(x.bullet_points));
    body = blocks.join(hasTopics ? '\n\n' : '\n');
  }
  if (!body) return '';
  return section.title ? '# ' + oneLine(section.title) + '\n\n' + body : body;
}

// ai_notes = [{is_active, sections:[...]}]. Usa os modelos ativos (ou todos, se nenhum).
function aiNotesToMarkdown(aiNotes) {
  if (typeof aiNotes === 'string') return aiNotes;
  if (!Array.isArray(aiNotes) || aiNotes.length === 0) return '';
  const active = aiNotes.filter((t) => t && t.is_active);
  const templates = active.length ? active : aiNotes;
  return templates
    .map((t) => (t && Array.isArray(t.sections) ? t.sections : []).map(sectionToMarkdown).filter(Boolean).join('\n\n'))
    .filter(Boolean)
    .join('\n\n');
}

// ---------------------------------------------------------------------------
// Markdown -> HTML (mesma conversão do step Python do Zap, escapando HTML)
// ---------------------------------------------------------------------------
function markdownToHtml(text) {
  text = escapeHtml(text || '', false);
  text = text.replace(/^### (.*)$/gm, '<h4>$1</h4>');
  text = text.replace(/^## (.*)$/gm, '<h3>$1</h3>');
  text = text.replace(/^# (.*)$/gm, '<h2>$1</h2>');
  text = text.replace(/\*\*(.*?)\*\*/g, '<b>$1</b>');
  text = text.replace(/^\s*[*-] (.*)$/gm, '<li>$1</li>');
  text = text.replace(/(?:<li>.*?<\/li>\n?)+/g, (m) => '<ul>' + m.replace(/\n/g, '') + '</ul>');
  text = text.replace(/\n\n+/g, '<br><br>');
  return text.replace(/\n/g, ' ');
}

function buildNoteHtml(title, recapUrl, aiNotesMd) {
  const safeTitle = escapeHtml(title || 'Reunião', false);
  const header = recapUrl
    ? `<p>Meeting: <a href="${escapeHtml(recapUrl, true)}">${safeTitle}</a> | AI Notes by Fellow</p>`
    : `<p>Meeting: ${safeTitle} | AI Notes by Fellow</p>`;
  let body = header + markdownToHtml(aiNotesMd);
  if (body.length > HUBSPOT_BODY_LIMIT) {
    let cut = body.slice(0, HUBSPOT_BODY_LIMIT - TRUNCATED_NOTICE.length);
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1); // não partir emoji ao meio
    body = cut + TRUNCATED_NOTICE;
  }
  return body;
}

function parseHsid(agendaText) {
  const m = TAG_RE.exec(agendaText || '');
  return m ? m[1] : null;
}

// Aceita ISO ou epoch (segundos ou milissegundos). Devolve Date ou null.
function parseTime(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return new Date(value > 1e12 ? value : value * 1000);
  const d = new Date(String(value));
  return isNaN(d.getTime()) ? null : d;
}

function toIsoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function recapUrlFor(eventGuid) {
  return eventGuid ? `${FELLOW_APP_URL}/meetings/${encodeURIComponent(eventGuid)}/` : null;
}

// ---------------------------------------------------------------------------
// Respostas da API
// ---------------------------------------------------------------------------
function recordingsFromResponse(resp) {
  return pick(resp, 'recordings.data') || [];
}

function notesFromResponse(resp) {
  return pick(resp, 'notes.data') || [];
}

function extract(rec) {
  return {
    noteId: rec.note_id === null || rec.note_id === undefined ? '' : String(rec.note_id),
    title: rec.title || 'Reunião',
    start: rec.started_at || null,
    recapUrl: recapUrlFor(rec.event_guid),
    aiNotes: aiNotesToMarkdown(rec.ai_notes),
  };
}

function isAuthError(err) {
  if (!err) return false;
  const status = Number(err.status || err.httpCode || err.statusCode || 0);
  if (status === 401 || status === 403) return true;
  const msg = [err.message, err.description, err.name].filter(Boolean).join(' ');
  return /\b(401|403)\b|authoriz|forbidden|credential|unauthori[sz]ed/i.test(msg);
}

function errorMessage(err) {
  return String(err.message || err.description || JSON.stringify(err)).slice(0, 300);
}

/**
 * Decide o que fazer com cada gravação. Pura: não chama API nenhuma.
 *
 * ownerResults: [{ owner, recordings: <resposta POST /recordings>, notes: <resposta POST /notes> }
 *                | { owner, error: {...} }]
 * sentIds:      ids de nota já enviados (Set ou array)
 *
 * Retorna { send, noTag, missingAgenda, authErrors, otherErrors, stats }
 */
function plan({ ownerResults, sentIds, now = new Date(), lookbackHours = 72 }) {
  const sent = sentIds instanceof Set ? sentIds : new Set((sentIds || []).map(String));
  const cutoff = new Date(now.getTime() - lookbackHours * 3600 * 1000);
  const seen = new Set();
  const res = {
    send: [], noTag: [], missingAgenda: [], authErrors: [], otherErrors: [],
    stats: { prontas: 0, ja_enviadas: 0, sem_tag: 0, antigas: 0, aguardando_ia: 0, agenda_nao_encontrada: 0 },
  };

  for (const r of ownerResults || []) {
    if (r.error) {
      (isAuthError(r.error) ? res.authErrors : res.otherErrors).push({ owner: r.owner, message: errorMessage(r.error) });
      continue;
    }
    const agendaById = {};
    const eventStartById = {};
    for (const n of notesFromResponse(r.notes)) {
      if (n && n.id !== undefined) {
        agendaById[String(n.id)] = n.content_markdown || '';
        eventStartById[String(n.id)] = n.event_start || null;
      }
    }
    for (const rec of recordingsFromResponse(r.recordings)) {
      const info = extract(rec);
      const nid = info.noteId;
      if (!nid) continue;
      const start = parseTime(info.start);
      if (start && start < cutoff) { res.stats.antigas++; continue; }
      if (sent.has(nid) || seen.has(nid)) { res.stats.ja_enviadas++; continue; }
      if (!info.aiNotes) { res.stats.aguardando_ia++; continue; } // tenta na próxima rodada
      if (!Object.prototype.hasOwnProperty.call(agendaById, nid)) {
        // Nota fora da página de /notes desta chave: outra chave pode tê-la; senão, próxima rodada.
        res.missingAgenda.push({ noteId: nid, owner: r.owner, title: info.title });
        res.stats.agenda_nao_encontrada++;
        continue;
      }
      seen.add(nid);
      const projectId = parseHsid(agendaById[nid]);
      if (!projectId) {
        res.noTag.push({ noteId: nid, owner: r.owner, title: info.title });
        res.stats.sem_tag++;
        continue;
      }
      const bodyHtml = buildNoteHtml(info.title, info.recapUrl, info.aiNotes);
      // Mesmo campo do Zap ("Event Start"); sem ele, o início da gravação.
      const when = parseTime(eventStartById[nid]) || start || now;
      res.send.push({
        noteId: nid, owner: r.owner, projectId,
        timestamp: toIsoSeconds(when),
        title: info.title, recapUrl: info.recapUrl, bodyHtml, chars: bodyHtml.length,
        truncated: bodyHtml.endsWith(TRUNCATED_NOTICE),
      });
      res.stats.prontas++;
    }
  }
  // Se outra chave achou a agenda, não é pendência.
  res.missingAgenda = res.missingAgenda.filter((m) => !seen.has(m.noteId));
  res.stats.agenda_nao_encontrada = res.missingAgenda.length;
  return res;
}

// Corpo do POST /crm/v3/objects/notes.
function hubspotPayload(item, assocTypeId = 1249) {
  return {
    properties: { hs_timestamp: item.timestamp, hs_note_body: item.bodyHtml },
    associations: [{
      to: { id: String(item.projectId) },
      types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: Number(assocTypeId) }],
    }],
  };
}

// ---- fim da lógica pura ----
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    TAG_RE, HUBSPOT_BODY_LIMIT, TRUNCATED_NOTICE, pick, escapeHtml, aiNotesToMarkdown, markdownToHtml,
    buildNoteHtml, parseHsid, parseTime, recapUrlFor, recordingsFromResponse, notesFromResponse,
    extract, isAuthError, plan, hubspotPayload,
  };
}
