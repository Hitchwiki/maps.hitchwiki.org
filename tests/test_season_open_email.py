"""The one-shot season-open email: who is eligible, and what the rendered message says."""

import logging
import runpy
from datetime import datetime
from unittest.mock import MagicMock

import pytest

import hitch.blueprints.utils.send_welcome_email as swe
from hitch.blueprints.utils.send_season_open_email import eligible_users, send_season_open_email
from hitch.extensions import db as _db
from hitch.models import User


def _u(name, **kw):
    base = dict(
        username=name,
        email=f"{name}@example.com",
        password="x",
        active=True,
        fs_uniquifier=f"so-{name}",
        email_notifications=True,
        total_rides=3,
        last_ride_at=datetime(2026, 6, 1),
    )
    base.update(kw)
    return User(**base)


@pytest.fixture
def cohort(app):
    with app.app_context():
        _db.session.add_all(
            [
                _u("so_ok"),
                _u("so_got_recap", recap_email_sent_year=2026),  # the recap does not count as this notice
                _u("so_optout", email_notifications=False),
                _u("so_synthetic", email="x@hitchwiki.oauth"),
                _u("so_back_already", last_ride_at=datetime(2027, 2, 1)),
                _u("so_two_years_ago", last_ride_at=datetime(2025, 8, 1)),
                _u("so_no_rides", total_rides=0, last_ride_at=None),
                _u("so_already", season_open_sent_year=2027),
            ]
        )
        _db.session.commit()
        yield
        User.query.filter(User.username.like("so_%")).delete(synchronize_session=False)
        _db.session.commit()


def test_only_opted_in_last_year_loggers_not_back_yet_are_eligible(app, cohort):
    with app.app_context():
        names = {u.username for u in eligible_users(2027) if u.username.startswith("so_")}
    assert names == {"so_ok", "so_got_recap"}


def _capture(monkeypatch):
    captured = {}

    class _Resp:
        def raise_for_status(self):
            pass

        def json(self):
            return {"results": {"id": "t"}}

    def fake_post(url, headers, json, timeout):
        captured["json"] = json
        return _Resp()

    monkeypatch.setattr(swe.requests, "post", fake_post)
    return captured


def test_season_email_links_map_and_recap_with_ref_and_own_campaign(app, monkeypatch):
    captured = _capture(monkeypatch)
    user = MagicMock(email="t@example.com", username="Tom #1 Müller?")
    with app.test_request_context():
        send_season_open_email(user, 2027)
    payload = captured["json"]
    body = str(payload)
    assert payload["campaign_id"] == "season-open-2027"
    assert "Hitchhiking season 2027 is starting" in body
    assert "https://maps.hitchwiki.org/?ref=season-email" in body
    assert "/insights/Tom%20%231%20M%C3%BCller%3F/2026?ref=season-email" in body
    assert "{{" not in body and "{%" not in body


def test_dry_run_logs_aggregates_only_and_sends_nothing(app, cohort, caplog, monkeypatch):
    monkeypatch.setenv("SEASON_EMAIL_YEAR", "2027")
    monkeypatch.delenv("SEASON_EMAIL_SEND", raising=False)
    sent = []
    monkeypatch.setattr(swe.requests, "post", lambda *a, **k: sent.append(1))
    with app.app_context(), caplog.at_level(logging.INFO):
        runpy.run_path("hitch/scripts/send_season_open_email.py")
        assert User.query.filter_by(username="so_ok").one().season_open_sent_year is None
    assert "2 accounts eligible for the 2027 season-open email" in caplog.text
    assert "Dry run: nothing sent" in caplog.text
    assert "so_ok" not in caplog.text
    assert sent == []
