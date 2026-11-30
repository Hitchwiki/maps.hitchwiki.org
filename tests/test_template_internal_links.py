"""Every internal href="/..." in a template must point at a Flask route or a known
generated/static file. #1803: map.html linked "many hitchhikers" to /users, which has
404'd in every language (the list lives at /leaderboard)."""
import re
from pathlib import Path

ROOT = Path(__file__).parents[1] / "hitch"
ROUTE_RE = re.compile(r'@\w+\.(?:route|get|post)\(\s*"([^"]+)"')
HREF_RE = re.compile(r'href="(/[a-zA-Z_][^"{]*)"')
# Served from static/ or the generated site, not by a Flask route.
GENERATED = ("/static/", "/copyright.html", "/route/", "/mitfahrbank/", "/de/",
             "/favicon.ico", "/manifest.json", "/spots.gpx")


def _routes():
    pats = set()
    for py in ROOT.rglob("*.py"):
        for r in ROUTE_RE.findall(py.read_text()):
            pats.add(re.sub(r"<[^>]+>", "[^/]+", r.rstrip("/") or "/"))
    return [re.compile("^" + p + "$") for p in pats]


def test_internal_template_links_have_a_route():
    routes = _routes()
    assert len(routes) > 50
    bad = []
    for tpl in (ROOT / "templates").rglob("*.html"):
        for href in HREF_RE.findall(tpl.read_text()):
            path = href.split("?")[0].split("#")[0]
            if path.startswith(GENERATED):
                continue
            path = path.rstrip("/") or "/"
            if not any(r.match(path) for r in routes):
                bad.append(f"{tpl.name}: {href}")
    assert not bad, bad


def test_many_hitchhikers_link_targets_leaderboard():
    tpl = (ROOT / "templates" / "map.html").read_text()
    assert 'href="/users"' not in tpl
    assert 'href="/leaderboard"' in tpl
