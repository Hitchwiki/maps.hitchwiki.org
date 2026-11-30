"""One-time "hitchhiking season is starting" notice, sent via SparkPost.

Goes to people who logged a ride last year and have not logged one this year yet: the
return to the road after winter is when a second season either starts or does not.
Same transport and gates as the year-recap notice (send_year_recap_email.py): opted in,
real address, logged a ride in the previous year, not yet sent for this season.
"""

from datetime import datetime

from flask import render_template

from hitch.blueprints.utils.send_welcome_email import _send_via_sparkpost
from hitch.blueprints.utils.send_year_recap_email import _SYNTHETIC_EMAIL_SUFFIX
from hitch.extensions import db
from hitch.models import User


def send_season_open_email(user, season_year):
    name = user.username or "there"
    ctx = dict(name=name, username=user.username, year=season_year, last_year=season_year - 1)
    html = render_template("email/season_open.html", **ctx)
    text = render_template("email/season_open.txt", **ctx)
    return _send_via_sparkpost(
        user.email,
        name,
        f"Hitchhiking season {season_year} is starting",
        html,
        text,
        transactional=False,
        campaign=f"season-open-{season_year}",
    )


def eligible_users(season_year):
    """Opted-in accounts whose newest ride was submitted in season_year - 1, not yet sent this season.

    Someone who already logged a ride in season_year has last_ride_at in season_year and drops
    out by construction: they are back on the road and do not need the nudge.
    """
    start = datetime(season_year - 1, 1, 1)
    end = datetime(season_year, 1, 1)
    candidates = User.query.filter(
        db.func.coalesce(User.total_rides, 0) >= 1,
        User.last_ride_at >= start,
        User.last_ride_at < end,
    ).all()
    return [
        u
        for u in candidates
        if u.email_notifications
        and u.email
        and not u.email.endswith(_SYNTHETIC_EMAIL_SUFFIX)
        and u.username
        and u.season_open_sent_year != season_year
    ]
