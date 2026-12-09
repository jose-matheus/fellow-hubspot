import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

import fellow_to_hubspot as f


def iso(hours_ago):
    return (datetime.now(timezone.utc) - timedelta(hours=hours_ago)).strftime("%Y-%m-%dT%H:%M:%SZ")


AI = "# Summary\n\nReunião sobre **Meta** <script>x</script>.\n\n# Action Items\n\n* Item um\n* Item dois\n\n# Decisions\n\n* Decisão A"


class FakeClient:
    def __init__(self, recs, agenda=""):
        self.recs, self.agenda = recs, agenda

    def recent_recordings(self, _):
        return iter(self.recs)

    def agenda_for(self, _):
        return self.agenda


class FakeHubSpot:
    def __init__(self):
        self.calls = []

    def create_note(self, project, ts, body):
        self.calls.append((project, ts, body))
        return {"id": f"hs-{len(self.calls)}"}


def rec(nid="N1", agenda="[HSID:123456789]", ai=AI, start=None):
    return {"note_id": nid, "title": "Verificação & Meta", "event_start": start or iso(2),
            "recap_url": "https://x.fellow.app/r/abc", "ai_notes": ai, "agenda_notes": agenda}


class Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.state_path = os.path.join(self.tmp, "estado.json")

    def go(self, clients, hs, state=None):
        return f.run(clients, hs, state if state is not None else {}, self.state_path, 72, 3, False, log=lambda *_: None)

    def test_parse_hsid(self):
        self.assertEqual(f.parse_hsid("aula\n[HSID:300000000003]\nmais"), "300000000003")
        self.assertIsNone(f.parse_hsid("[HSID: 123]"))
        self.assertIsNone(f.parse_hsid(None))

    def test_html_escapes_and_formats(self):
        out = f.markdown_to_html(AI)
        self.assertIn("<h2>Summary</h2>", out)
        self.assertIn("<b>Meta</b>", out)
        self.assertNotIn("<script>", out)
        self.assertIn("<ul><li>Item um</li><li>Item dois</li></ul>", out)

    def test_header_link(self):
        out = f.build_note_html("Verificação & Meta", "https://x.fellow.app/r/abc", "# A")
        self.assertTrue(out.startswith('<p>Meeting: <a href="https://x.fellow.app/r/abc">Verificação &amp; Meta</a>'))

    def test_body_truncated(self):
        out = f.build_note_html("T", "u", "palavra " * 20000)
        self.assertLessEqual(len(out), f.HUBSPOT_BODY_LIMIT)

    def test_sends_once_and_associates(self):
        hs = FakeHubSpot()
        stats, errs = self.go([("ana", FakeClient([rec()]))], hs)
        self.assertEqual(stats["enviadas"], 1)
        self.assertEqual(hs.calls[0][0], "123456789")
        self.assertEqual(errs, [])

    def test_duplicate_between_two_keys(self):  # você e a Pessoa 5 na mesma reunião
        hs = FakeHubSpot()
        stats, _ = self.go([("matheus", FakeClient([rec()])), ("catherine", FakeClient([rec()]))], hs)
        self.assertEqual(len(hs.calls), 1)
        self.assertEqual(stats["ja_enviadas"], 1)

    def test_state_persists_across_runs(self):
        hs = FakeHubSpot()
        state = {}
        self.go([("a", FakeClient([rec()]))], hs, state)
        stats, _ = self.go([("a", FakeClient([rec()]))], hs, json.load(open(self.state_path)))
        self.assertEqual(len(hs.calls), 1)
        self.assertEqual(stats["ja_enviadas"], 1)

    def test_no_tag_not_sent_and_not_recorded(self):
        hs = FakeHubSpot()
        stats, _ = self.go([("a", FakeClient([rec(agenda="sem tag")], agenda="nada"))], hs)
        self.assertEqual(stats["sem_tag"], 1)
        self.assertEqual(hs.calls, [])
        self.assertFalse(os.path.exists(self.state_path))

    def test_tag_found_via_agenda_fetch(self):
        hs = FakeHubSpot()
        r = rec(agenda="")
        stats, _ = self.go([("a", FakeClient([r], agenda="x [HSID:555] y"))], hs)
        self.assertEqual(hs.calls[0][0], "555")

    def test_old_meeting_ignored_and_missing_ai_notes_waits(self):
        hs = FakeHubSpot()
        stats, _ = self.go([("a", FakeClient([rec("old", start=iso(200)), rec("n2", ai="")]))], hs)
        self.assertEqual(hs.calls, [])
        self.assertEqual(stats["antigas"], 1)

    def test_auth_error_reported_and_other_keys_continue(self):
        class Bad:
            def recent_recordings(self, _):
                raise f.AuthError("401")
                yield

        hs = FakeHubSpot()
        stats, errs = self.go([("vencida", Bad()), ("ok", FakeClient([rec()]))], hs)
        self.assertEqual(len(errs), 1)
        self.assertEqual(stats["enviadas"], 1)

    def test_hubspot_error_does_not_record_state(self):
        class Boom:
            def create_note(self, *a):
                raise RuntimeError("500")

        stats, _ = self.go([("a", FakeClient([rec()]))], Boom())
        self.assertEqual(stats["erros"], 1)
        self.assertFalse(os.path.exists(self.state_path))

    def test_dotenv_loads_without_overriding(self):
        path = os.path.join(self.tmp, ".env")
        with open(path, "w", encoding="utf-8-sig") as fh:
            fh.write('# comentário\nFELLOW_API_KEY_TESTE="abc123"\nexport HUBSPOT_TOKEN_TESTE=tok\nJA_EXISTE=novo\n')
        os.environ["JA_EXISTE"] = "antigo"
        try:
            f.load_dotenv(path)
            self.assertEqual(os.environ["FELLOW_API_KEY_TESTE"], "abc123")
            self.assertEqual(os.environ["HUBSPOT_TOKEN_TESTE"], "tok")
            self.assertEqual(os.environ["JA_EXISTE"], "antigo")
        finally:
            for k in ("FELLOW_API_KEY_TESTE", "HUBSPOT_TOKEN_TESTE", "JA_EXISTE"):
                os.environ.pop(k, None)
        f.load_dotenv(os.path.join(self.tmp, "nao_existe.env"))  # não deve falhar

    def test_payload_shape(self):
        captured = {}
        orig = f.http_json
        f.http_json = lambda m, u, h, p=None, retries=3: captured.update(m=m, u=u, p=p) or {"id": "1"}
        try:
            f.HubSpot("tok", 1249).create_note("987", "2026-11-10T10:00:00Z", "<p>x</p>")
        finally:
            f.http_json = orig
        assoc = captured["p"]["associations"][0]
        self.assertEqual(assoc["to"]["id"], "987")
        self.assertEqual(assoc["types"][0], {"associationCategory": "HUBSPOT_DEFINED", "associationTypeId": 1249})
        self.assertTrue(captured["u"].endswith("/crm/v3/objects/notes"))


if __name__ == "__main__":
    unittest.main()
