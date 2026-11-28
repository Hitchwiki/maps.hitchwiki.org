"""maps#465: invite the owner to add their maps name to their Trustroots profile."""

import pytest

from hitch.extensions import db as _db
from hitch.models import User

UQ = "trustroots-hint-test-uniquifier"
NETWORKS = "https://www.trustroots.org/profile/edit/networks"


@pytest.fixture
def users(app, client):
    with app.app_context():
        me = User(username="trhitcher", email="tr@example.com", password="x", active=True, fs_uniquifier=UQ)
        other = User(username="trother", email="tro@example.com", password="x", active=True, fs_uniquifier=UQ + "-o")
        _db.session.add_all([me, other])
        _db.session.commit()
        ids = (me.id, other.id)
    with client.session_transaction() as s:
        s["_user_id"], s["_fresh"] = UQ, True
    yield ids
    with client.session_transaction() as s:
        s.clear()
    with app.app_context():
        for uid in ids:
            _db.session.delete(_db.session.get(User, uid))
        _db.session.commit()


def test_owner_sees_hint_on_profile_and_edit_page(client, users):
    assert NETWORKS in client.get("/me").data.decode()
    page = client.get("/account/trhitcher").data.decode()
    assert NETWORKS in page and "(trhitcher)" in page
    assert "trustroots_maps_link_clicked" in page and "source: 'profile'" in page

    edit = client.get("/edit-user").data.decode()
    assert NETWORKS in edit and "(trhitcher)" in edit and "source: 'edit'" in edit


def test_hint_hidden_on_someone_elses_profile(client, users):
    page = client.get("/account/trother").data.decode()
    assert NETWORKS not in page
