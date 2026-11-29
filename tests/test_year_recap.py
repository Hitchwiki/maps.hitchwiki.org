"""Year recap page (IDEAS #1279): counts rides by the year they were hitched."""

from hitch.extensions import db as _db
from hitch.models import User


def _user(app, name):
    with app.app_context():
        u = User(username=name, email=f"{name}@example.com", password="x", active=True, fs_uniquifier=f"yr-{name}")
        _db.session.add(u)
        _db.session.commit()
        return u.id


def test_unknown_user_redirects(client):
    assert client.get("/insights/nobody-yr/2026").status_code == 302


def test_absurd_year_is_404(client):
    assert client.get("/insights/anyone/1234").status_code == 404


def test_recap_page_renders_for_user_without_rides(app, client):
    uid = _user(app, "yrtester")
    try:
        resp = client.get("/insights/yrtester/2026")
        assert resp.status_code == 200
        assert b"2026" in resp.data
        assert b"No rides logged" in resp.data
    finally:
        with app.app_context():
            _db.session.delete(_db.session.get(User, uid))
            _db.session.commit()


def test_recap_link_year_only_in_december_and_early_january():
    from datetime import date

    from hitch.blueprints.user import _recap_link_year

    assert _recap_link_year(date(2026, 11, 30)) is None
    assert _recap_link_year(date(2026, 12, 1)) == 2026
    assert _recap_link_year(date(2027, 1, 15)) == 2026
    assert _recap_link_year(date(2027, 1, 16)) is None


def test_year_recap_image_is_png_and_404s_for_unknown_user(client):
    assert client.get("/insights/nobody-here-xyz/2026.png").status_code == 404
    assert client.get("/insights/nobody-here-xyz/1850.png").status_code == 404


def test_render_year_recap_png_bytes():
    from hitch.blueprints.user import _render_year_recap_png

    buf = _render_year_recap_png("tester", 2026, {"rides": 7, "km": 812.4, "waiting_min": 190, "areas": 3})
    assert buf.read(8) == b"\x89PNG\r\n\x1a\n"


def test_map_recap_pill_only_for_logged_in_in_season(app, client, monkeypatch):
    _user(app, "yrpill")
    monkeypatch.setattr("hitch.blueprints.user._recap_link_year", lambda today=None: 2026)
    assert b'id="recap-offer"' not in client.get("/").data
    with client.session_transaction() as sess:
        sess["_user_id"] = "yr-yrpill"
        sess["_fresh"] = True
    html = client.get("/").data
    assert b'id="recap-offer"' in html and b"/insights/yrpill/2026?ref=map-banner" in html
    monkeypatch.setattr("hitch.blueprints.user._recap_link_year", lambda today=None: None)
    assert b'id="recap-offer"' not in client.get("/").data


def test_recap_visitor_gets_map_link_not_share(app, client):
    _user(app, "yrvis")
    html = client.get("/insights/yrvis/2026").data
    assert b"/?ref=recap-visitor" in html
    assert b'data-share-context="recap"' not in html


def test_recap_share_button_for_owner_with_rides(app, client, monkeypatch):
    _user(app, "yrown")
    monkeypatch.setattr(
        "hitch.blueprints.user._year_recap",
        lambda u, y: {"rides": 3, "km": 100.0, "waiting_min": 30.0, "given_up": 0, "areas": 2, "undated": 0},
    )
    with client.session_transaction() as sess:
        sess["_user_id"] = "yr-yrown"
        sess["_fresh"] = True
    html = client.get("/insights/yrown/2026").data
    assert b'data-share-context="recap"' in html
    assert b"/?ref=recap-visitor" not in html
    assert b'property="og:image"' in html


def test_recap_month_strip_only_for_owner(app, client, monkeypatch):
    _user(app, "yrmon")
    counts = [0, 2, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]
    monkeypatch.setattr(
        "hitch.blueprints.user._year_recap",
        lambda u, y: {"rides": 3, "km": 1.0, "waiting_min": 1.0, "given_up": 0, "areas": 1, "undated": 0, "by_month": counts},
    )
    assert b'id="recap-months"' not in client.get("/insights/yrmon/2026").data
    with client.session_transaction() as sess:
        sess["_user_id"] = "yr-yrmon"
        sess["_fresh"] = True
    html = client.get("/insights/yrmon/2026").data
    assert b'data-counts="0,2,0,0,1,0,0,0,0,0,0,0"' in html
    assert b"ref=year-recap-month" in html


def test_year_recap_counts_by_month(monkeypatch):
    from hitch.blueprints import user as u

    monkeypatch.setattr(u, "_rides_by_hitchhiker", lambda name: [1, 2, 3, 4])
    infos = iter([
        {"start": "2026-02-03T10:00", "pickup_lat": None},
        {"start": "2026-02-20T10:00", "pickup_lat": None},
        {"start": "2026-11-01T10:00", "pickup_lat": None},
        {"start": "2025-11-01T10:00", "pickup_lat": None},
    ])
    monkeypatch.setattr(u, "_extract_ride_info", lambda r, w: next(infos))
    monkeypatch.setattr(u, "_ride_distance_km", lambda i: 0)
    monkeypatch.setattr(u, "_ride_wait_minutes", lambda r: 0)
    assert u._year_recap("x", 2026)["by_month"] == [0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]


def test_recap_page_fires_recap_viewed_for_visitor(app, client):
    """IDEAS #1625: the page-open event is rendered, tagged as a visitor view when logged out."""
    uid = _user(app, "yrviewer")
    try:
        html = client.get("/insights/yrviewer/2026").data.decode()
        assert 'hmTrack("recap_viewed"' in html
        assert 'owner: "n"' in html
        assert 'rides: "n"' in html
    finally:
        with app.app_context():
            _db.session.delete(_db.session.get(User, uid))
            _db.session.commit()


def test_recap_visitor_sees_first_time_link(app, client):
    """IDEAS #1626: visitors (not the owner) get the first-timer guide link."""
    uid = _user(app, "yrfirst")
    try:
        html = client.get("/insights/yrfirst/2026").data.decode()
        assert "First_time_hitchhiking?ref=maps-recap-visitor" in html
        assert "recap_visitor_firsttime_clicked" in html
    finally:
        with app.app_context():
            _db.session.delete(_db.session.get(User, uid))
            _db.session.commit()


def test_recap_preview_image_and_share_link_are_https(app, client, monkeypatch):
    # Unfurlers discard an http:// og:image (see main._external_https); the recap link is the one
    # thing 127 people are mailed to share, so its preview must name an https image.
    _user(app, "yrhttps")
    monkeypatch.setattr(
        "hitch.blueprints.user._year_recap",
        lambda u, y: {"rides": 3, "km": 100.0, "waiting_min": 30.0, "given_up": 0, "areas": 2, "undated": 0},
    )
    with client.session_transaction() as sess:
        sess["_user_id"] = "yr-yrhttps"
        sess["_fresh"] = True
    html = client.get("/insights/yrhttps/2026").data.decode()
    assert 'property="og:image" content="https://' in html
    assert 'http://localhost' not in html.split('property="og:image"')[1][:200]


def test_recap_og_description_carries_the_numbers(app, client, monkeypatch):
    # IDEAS #1705: the chat preview of a shared recap shows the year's numbers, not the generic map blurb.
    _user(app, "yrdesc")
    monkeypatch.setattr(
        "hitch.blueprints.user._year_recap",
        lambda u, y: {"rides": 7, "km": 100.0, "waiting_min": 30.0, "given_up": 0, "areas": 2, "undated": 0},
    )
    html = client.get("/insights/yrdesc/2026").data.decode()
    desc = html.split('property="og:description" content="')[1].split('"')[0]
    assert desc.startswith("7 rides")
    assert "Discover hitchhiking spots" not in desc


def test_recap_says_ride_for_a_single_ride(app, client, monkeypatch):
    _user(app, "yrone")
    monkeypatch.setattr(
        "hitch.blueprints.user._year_recap",
        lambda u, y: {"rides": 1, "km": 5.0, "waiting_min": 5.0, "given_up": 0, "areas": 1, "undated": 0},
    )
    html = client.get("/insights/yrone/2026").data.decode()
    assert 'og:description" content="1 ride ·' in html
    assert '<span class="recap-label">ride</span>' in html


def test_recap_says_area_for_a_single_area(app, client, monkeypatch):
    _user(app, "yrarea")
    monkeypatch.setattr(
        "hitch.blueprints.user._year_recap",
        lambda u, y: {"rides": 1, "km": 5.0, "waiting_min": 5.0, "given_up": 0, "areas": 1, "undated": 0},
    )
    html = client.get("/insights/yrarea/2026").data.decode()
    assert "· 1 area\"" in html
    assert '<span class="recap-label">area</span>' in html
    assert "1 areas" not in html


def test_lapse_bucket_edges():
    from datetime import datetime, timedelta, timezone

    from hitch.blueprints.user import _lapse_bucket

    now = datetime(2026, 12, 1)
    assert _lapse_bucket(None, now) == "none"
    assert _lapse_bucket(now - timedelta(days=29), now) == "lt30"
    assert _lapse_bucket(now - timedelta(days=30), now) == "30_90"
    assert _lapse_bucket(now - timedelta(days=89), now) == "30_90"
    assert _lapse_bucket(now - timedelta(days=90), now) == "90plus"
    assert _lapse_bucket((now - timedelta(days=200)).replace(tzinfo=timezone.utc), now) == "90plus"


def test_recap_page_tracks_lapse_bucket(app, client):
    uid = _user(app, "yrlapse")
    try:
        resp = client.get("/insights/yrlapse/2026")
        assert resp.status_code == 200
        assert b'lapse: "none"' in resp.data
    finally:
        with app.app_context():
            _db.session.delete(_db.session.get(User, uid))
            _db.session.commit()

