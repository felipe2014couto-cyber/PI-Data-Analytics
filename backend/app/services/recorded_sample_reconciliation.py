"""Reconcile archived events after a complete PI Recorded read."""
from datetime import datetime

from sqlalchemy import DateTime, any_, bindparam, delete, select
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.orm import Session

from app.models.postgres import PiSample


def delete_missing_recorded_samples(db: Session, tag_id: int, start: datetime, end: datetime, timestamps: list[datetime]) -> None:
    conditions = [
        PiSample.tag_id == tag_id,
        PiSample.source_mode == "RECORDED",
        PiSample.ts >= start,
        PiSample.ts < end,
    ]
    if timestamps:
        if db.get_bind().dialect.name == "postgresql":
            archived = bindparam("archived", timestamps, type_=ARRAY(DateTime(timezone=True)))
            conditions.append(~(PiSample.ts == any_(archived)))
        else:
            conditions.append(PiSample.ts.not_in(timestamps))
    # Avoid a DELETE on compressed history when the archive still has every event.
    missing = select(PiSample.ts).where(*conditions).limit(1)
    if db.execute(missing).first() is not None:
        db.execute(delete(PiSample).where(*conditions).execution_options(synchronize_session=False))
