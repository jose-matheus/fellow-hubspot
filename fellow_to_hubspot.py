#!/usr/bin/env python3
"""Fellow -> HubSpot: envia a nota de IA de cada reunião para o Projeto do cliente.

Substitui o Zap "Fellow AI Note to HubSpot CRM Object".

Fluxo, por reunião:
  1. Busca as gravações recentes na API do Fellow (uma chave por pessoa).
  2. Deduplica pelo id da nota (o Fellow usa o mesmo id para todos os participantes).
  3. Lê a tag [HSID:123456789] na agenda: é o ID do objeto Projeto no HubSpot.
  4. Converte a nota de IA de Markdown para HTML e cria uma Nota no HubSpot,
     já associada ao Projeto.

Sem dependências externas (só biblioteca padrão do Python 3.9+).

Variáveis de ambiente
  FELLOW_API_KEY_<NOME>   uma por pessoa (ex.: FELLOW_API_KEY_MATHEUS). Pelo menos uma.
  HUBSPOT_TOKEN           token de Private App (notas + objeto Projeto).
  FELLOW_BASE_URL         padrão: https://sua-empresa.fellow.app/api/v1
  HUBSPOT_ASSOC_TYPE_ID   padrão: 1249 (Nota -> Projeto, HUBSPOT_DEFINED)
  STATE_FILE              padrão: estado_fellow_hubspot.json, na pasta do script

As variáveis podem ficar num arquivo .env na mesma pasta do script (CHAVE=valor,
uma por linha); o que já estiver no ambiente tem prioridade.
  LOOKBACK_HOURS          padrão: 72 (só considera reuniões recentes)
  MAX_PAGES               padrão: 3 (páginas de 50 gravações por chave)

Uso
  python fellow_to_hubspot.py --inspect   # mostra os campos reais de 1 reunião (sem enviar nada)
  python fellow_to_hubspot.py --dry-run   # mostra o que seria enviado
  python fellow_to_hubspot.py             # envia de verdade
"""
import argparse
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

TAG_RE = re.compile(r"\[HSID:(\d+)\]")
HUBSPOT_BODY_LIMIT = 65536
USER_AGENT = "acme-fellow-hubspot-sync/1.0"


class AuthError(Exception):
    """Chave vencida/trocada (401) ou sem permissão (403)."""


# --------------------------------------------------------------------------
# Utilidades
# --------------------------------------------------------------------------
def pick(data, *paths):
    """Primeiro valor não vazio entre vários caminhos possíveis ("a.b" = dict aninhado)."""
    for path in paths:
        cur = data
        for part in path.split("."):
            if isinstance(cur, dict) and part in cur:
                cur = cur[part]
            else:
                cur = None
                break
        if cur not in (None, "", [], {}):
            return cur
    return None


def as_text(value):
    """Nota de IA pode vir como texto, dict ({markdown|text|content}) ou lista."""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        inner = pick(value, "markdown", "text", "content", "body")
        return as_text(inner)
    if isinstance(value, list):
        return "\n\n".join(as_text(v) for v in value)
    return str(value)


def markdown_to_html(text):
    """Mesma conversão do step Python do Zap, agora escapando HTML do conteúdo."""
    text = html.escape(text, quote=False)
    text = re.sub(r"^### (.*)$", r"<h4>\1</h4>", text, flags=re.MULTILINE)
    text = re.sub(r"^## (.*)$", r"<h3>\1</h3>", text, flags=re.MULTILINE)
    text = re.sub(r"^# (.*)$", r"<h2>\1</h2>", text, flags=re.MULTILINE)
    text = re.sub(r"\*\*(.*?)\*\*", r"<b>\1</b>", text)
    text = re.sub(r"^\s*[\*\-] (.*)$", r"<li>\1</li>", text, flags=re.MULTILINE)
    text = re.sub(
        r"(?:<li>.*?</li>\n?)+",
        lambda m: "<ul>" + m.group(0).replace("\n", "") + "</ul>",
        text,
    )
    text = re.sub(r"\n\n+", "<br><br>", text)
    return text.replace("\n", " ")


def build_note_html(title, recap_url, ai_notes_md):
    safe_title = html.escape(title or "Reunião", quote=False)
    if recap_url:
        header = (
            f'<p>Meeting: <a href="{html.escape(recap_url, quote=True)}">{safe_title}</a>'
            f" | AI Notes by Fellow</p>"
        )
    else:
        header = f"<p>Meeting: {safe_title} | AI Notes by Fellow</p>"
    body = header + markdown_to_html(ai_notes_md)
    if len(body) > HUBSPOT_BODY_LIMIT:
        cut = "<p>[nota truncada: veja a gravação completa no link acima]</p>"
        body = body[: HUBSPOT_BODY_LIMIT - len(cut)] + cut
    return body


def parse_hsid(agenda_text):
    m = TAG_RE.search(agenda_text or "")
    return m.group(1) if m else None


def parse_time(value):
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value / 1000 if value > 1e12 else value, tz=timezone.utc)
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None


# --------------------------------------------------------------------------
# Estado (deduplicação)
# --------------------------------------------------------------------------
def load_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


def save_state(path, state):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


# --------------------------------------------------------------------------
# HTTP
# --------------------------------------------------------------------------
def http_json(method, url, headers, payload=None, retries=3):
    data = json.dumps(payload).encode() if payload is not None else None
    hdrs = {"User-Agent": USER_AGENT, "Content-Type": "application/json", **headers}
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read()
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors="replace")[:500]
            if e.code in (401, 403):
                raise AuthError(f"{e.code} em {url}: {body}") from e
            if e.code in (429, 500, 502, 503, 504) and attempt < retries - 1:
                time.sleep(2 ** attempt * 2)
                continue
            raise RuntimeError(f"HTTP {e.code} em {url}: {body}") from e
        except urllib.error.URLError as e:
            if attempt < retries - 1:
                time.sleep(2 ** attempt * 2)
                continue
            raise RuntimeError(f"Falha de rede em {url}: {e}") from e


class Fellow:
    def __init__(self, base_url, api_key):
        self.base = base_url.rstrip("/")
        self.headers = {"X-API-KEY": api_key}
        self._last = 0.0

    def _throttle(self):  # limite do Fellow: 3 chamadas/segundo
        wait = 0.35 - (time.time() - self._last)
        if wait > 0:
            time.sleep(wait)
        self._last = time.time()

    def post(self, path, payload):
        self._throttle()
        return http_json("POST", self.base + path, self.headers, payload)

    def get(self, path):
        self._throttle()
        return http_json("GET", self.base + path, self.headers)

    def recent_recordings(self, max_pages):
        cursor = None
        for _ in range(max_pages):
            body = {"include": {"ai_notes": True}, "pagination": {"page_size": 50}}
            if cursor:
                body["pagination"]["cursor"] = cursor
            resp = self.post("/recordings", body)
            items = pick(resp, "recordings", "data", "results") or []
            yield from items
            cursor = pick(resp, "page_info.cursor")
            if not cursor:
                return

    def agenda_for(self, note_id):
        resp = self.get(f"/note/{note_id}")
        note = pick(resp, "note") or resp
        return as_text(pick(note, "agenda_notes", "agenda", "content", "body"))


class HubSpot:
    def __init__(self, token, assoc_type_id):
        self.headers = {"Authorization": f"Bearer {token}"}
        self.assoc = int(assoc_type_id)

    def create_note(self, project_id, timestamp_iso, body_html):
        payload = {
            "properties": {"hs_timestamp": timestamp_iso, "hs_note_body": body_html},
            "associations": [
                {
                    "to": {"id": project_id},
                    "types": [
                        {"associationCategory": "HUBSPOT_DEFINED", "associationTypeId": self.assoc}
                    ],
                }
            ],
        }
        return http_json("POST", "https://api.hubapi.com/crm/v3/objects/notes", self.headers, payload)


# --------------------------------------------------------------------------
# Extração de uma gravação (nomes de campo tolerantes; confirme com --inspect)
# --------------------------------------------------------------------------
def extract(rec):
    return {
        "note_id": str(pick(rec, "note_id", "note.id", "id") or ""),
        "title": pick(rec, "title", "event_title", "event.title", "name") or "Reunião",
        "start": pick(rec, "event_start", "event.start", "recording_start", "started_at", "start_time"),
        "recap_url": pick(rec, "recap_url", "recording_url", "url", "link"),
        "ai_notes": as_text(pick(rec, "ai_notes", "ai_note", "summary")),
        "agenda": as_text(pick(rec, "agenda_notes", "agenda", "note.content")),
    }


def inspect_record(rec):
    def shrink(v):
        if isinstance(v, str) and len(v) > 120:
            return v[:120] + f"... [{len(v)} caracteres]"
        if isinstance(v, dict):
            return {k: shrink(x) for k, x in v.items()}
        if isinstance(v, list):
            return [shrink(x) for x in v[:2]] + (["..."] if len(v) > 2 else [])
        return v

    print(json.dumps(shrink(rec), ensure_ascii=False, indent=2))


# --------------------------------------------------------------------------
# Execução
# --------------------------------------------------------------------------
def run(fellow_clients, hubspot, state, state_path, lookback_hours, max_pages, dry_run, log=print):
    cutoff = datetime.now(timezone.utc) - timedelta(hours=lookback_hours)
    stats = {"enviadas": 0, "ja_enviadas": 0, "sem_tag": 0, "antigas": 0, "erros": 0}
    seen_this_run = set()
    auth_errors = []

    for owner, client in fellow_clients:
        try:
            for rec in client.recent_recordings(max_pages):
                info = extract(rec)
                nid = info["note_id"]
                if not nid:
                    continue
                start = parse_time(info["start"])
                if start and start < cutoff:
                    stats["antigas"] += 1
                    continue
                if nid in state or nid in seen_this_run:
                    stats["ja_enviadas"] += 1
                    continue
                if not info["ai_notes"]:
                    continue  # nota de IA ainda não gerada; tenta na próxima rodada
                agenda = info["agenda"]
                if not parse_hsid(agenda):
                    try:
                        agenda = client.agenda_for(nid)
                    except AuthError:
                        raise
                    except Exception as e:  # noqa: BLE001
                        log(f"[aviso] não consegui ler a agenda de {nid}: {e}")
                project = parse_hsid(agenda)
                if not project:
                    stats["sem_tag"] += 1
                    log(f"[sem tag] {info['title']} ({nid}) - nada enviado")
                    continue
                body = build_note_html(info["title"], info["recap_url"], info["ai_notes"])
                ts = (start or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
                if dry_run:
                    log(f"[dry-run] {info['title']} ({nid}) -> Projeto {project} | {len(body)} caracteres")
                    seen_this_run.add(nid)
                    continue
                try:
                    created = hubspot.create_note(project, ts, body)
                except AuthError:
                    raise
                except Exception as e:  # noqa: BLE001
                    stats["erros"] += 1
                    log(f"[erro] {info['title']} ({nid}) -> Projeto {project}: {e}")
                    continue
                state[nid] = {
                    "hubspot_note_id": created.get("id"),
                    "projeto": project,
                    "via": owner,
                    "em": datetime.now(timezone.utc).isoformat(),
                }
                save_state(state_path, state)  # grava a cada envio: nunca duplica após falha
                seen_this_run.add(nid)
                stats["enviadas"] += 1
                log(f"[ok] {info['title']} ({nid}) -> Projeto {project}")
        except AuthError as e:
            auth_errors.append(f"{owner}: {e}")
            log(f"[AUTENTICAÇÃO] chave de {owner} recusada: {e}")
    return stats, auth_errors


HERE = os.path.dirname(os.path.abspath(__file__))


def load_dotenv(path):
    """Lê um .env simples (CHAVE=valor) sem sobrescrever o que já está no ambiente."""
    try:
        with open(path, encoding="utf-8-sig") as fh:
            for line in fh:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, val = line.partition("=")
                key = key.strip().removeprefix("export ").strip()
                val = val.strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
                    val = val[1:-1]
                os.environ.setdefault(key, val)
    except FileNotFoundError:
        pass


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--inspect", action="store_true")
    args = ap.parse_args()
    load_dotenv(os.path.join(HERE, ".env"))

    base = os.environ.get("FELLOW_BASE_URL", "https://sua-empresa.fellow.app/api/v1")
    keys = {
        k[len("FELLOW_API_KEY_"):].lower(): v
        for k, v in os.environ.items()
        if k.startswith("FELLOW_API_KEY_") and v
    }
    if not keys:
        sys.exit("Defina ao menos uma variável FELLOW_API_KEY_<NOME>.")
    clients = [(owner, Fellow(base, key)) for owner, key in sorted(keys.items())]

    if args.inspect:
        owner, client = clients[0]
        for rec in client.recent_recordings(1):
            print(f"# Campos reais de uma gravação (chave de {owner}):")
            inspect_record(rec)
            note_id = extract(rec)["note_id"]
            if note_id:
                try:
                    print(f"\n# GET /note/{note_id}:")
                    inspect_record(client.get(f"/note/{note_id}"))
                except Exception as e:  # noqa: BLE001
                    print(f"(não consegui ler a nota: {e})")
            return
        sys.exit("Nenhuma gravação encontrada.")

    token = os.environ.get("HUBSPOT_TOKEN")
    if not token and not args.dry_run:
        sys.exit("Defina HUBSPOT_TOKEN (ou use --dry-run).")
    hubspot = HubSpot(token or "", os.environ.get("HUBSPOT_ASSOC_TYPE_ID", "1249"))
    state_path = os.environ.get("STATE_FILE", os.path.join(HERE, "estado_fellow_hubspot.json"))
    stats, auth_errors = run(
        clients,
        hubspot,
        load_state(state_path),
        state_path,
        int(os.environ.get("LOOKBACK_HOURS", "72")),
        int(os.environ.get("MAX_PAGES", "3")),
        args.dry_run,
    )
    print(json.dumps(stats, ensure_ascii=False))
    if auth_errors:  # não para calado: código de saída 2 para o agendador avisar
        print("ATENÇÃO: renove as chaves recusadas:\n  " + "\n  ".join(auth_errors), file=sys.stderr)
        sys.exit(2)


if __name__ == "__main__":
    main()
