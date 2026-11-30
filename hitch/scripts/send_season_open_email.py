"""ONE-SHOT (not cron): "Hitchhiking season <year> is starting" email.

DRY RUN BY DEFAULT: logs only aggregate counts and sends nothing. To send, set
SEASON_EMAIL_SEND=1 (and optionally SEASON_EMAIL_YEAR, default: the current year).
It must only be run after the maintainers have approved the exact email text.
Recipients: see hitch/blueprints/utils/send_season_open_email.py. A re-run never
double-sends (user.season_open_sent_year).
"""

import logging
import os
import time
from datetime import datetime, timezone

from flask import current_app

from hitch.blueprints.utils.send_season_open_email import eligible_users, send_season_open_email
from hitch.extensions import db

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s", datefmt="%Y-%m-%d %H:%M:%S")
logger = logging.getLogger(__name__)

# Gap between sends, so one run does not burst the SparkPost account the newsletter shares.
_SEND_PAUSE_S = 0.2


def run():
    from hitch import ensure_user_columns

    ensure_user_columns(db.engine)
    year = int(os.environ.get("SEASON_EMAIL_YEAR") or datetime.now(timezone.utc).year)
    users = eligible_users(year)
    # Aggregate only: never log addresses or names.
    logger.info(f"{len(users)} accounts eligible for the {year} season-open email (logged a ride in {year - 1})")

    if os.environ.get("SEASON_EMAIL_SEND") != "1":
        logger.info("Dry run: nothing sent. Set SEASON_EMAIL_SEND=1 to send.")
        return
    if not current_app.config.get("SPARKPOST_API_KEY"):
        logger.warning("SPARKPOST_API_KEY not set — not sending")
        return

    sent = 0
    for user in users:
        try:
            send_season_open_email(user, year)
            user.season_open_sent_year = year
            db.session.commit()
            sent += 1
        except Exception:
            db.session.rollback()
            logger.exception("Failed to send a season-open email")
        time.sleep(_SEND_PAUSE_S)
    logger.info(f"Done — {sent} season-open emails sent")


run()
