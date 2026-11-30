"""The consent banner follows page_lang: Mitfahrbank pages render German on
unprefixed URLs, where g.lang stays "en"."""

import json
import re

import pytest

from hitch.translations import t_in


def test_t_in_explicit_language():
    assert t_in("de", "Accept all") == "Alle akzeptieren"
    assert t_in("en", "Accept all") == "Accept all"
    assert t_in(None, "Accept all") == "Accept all"
    assert t_in("de", "no such key xyz") == "no such key xyz"


def _consent_t(html):
    m = re.search(r"window.__CONSENT_T__ = (\{.*?\});</script>", html)
    assert m, "consent strings missing"
    return json.loads(m.group(1))


def test_german_bench_page_banner_is_german(client):
    from hitch.blueprints.official_spots import bench_towns

    slug = next((k for k, v in bench_towns().items() if v["cc"] == "de"), None)
    if slug is None:
        pytest.skip("no German bench town in snapshot")
    r = client.get(f"/mitfahrbank/{slug}")
    assert r.status_code == 200
    assert _consent_t(r.get_data(as_text=True))["Accept all"] == "Alle akzeptieren"


def test_english_page_banner_unchanged(client):
    r = client.get("/hitchhiking-safety")
    assert r.status_code == 200
    assert _consent_t(r.get_data(as_text=True))["Accept all"] == "Accept all"
