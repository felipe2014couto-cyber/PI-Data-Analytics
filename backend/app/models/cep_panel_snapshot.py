"""Latest scheduled CEP calculation for each equipment and preset."""
from datetime import date, datetime

from sqlalchemy import JSON, Date, DateTime, ForeignKey, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from app.database.session import Base


class CepPanelSnapshot(Base):
    __tablename__ = "cep_panel_snapshots"

    equipment_id: Mapped[int] = mapped_column(ForeignKey("equipments.id", ondelete="CASCADE"), primary_key=True)
    hours: Mapped[int] = mapped_column(primary_key=True)
    calculated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    payload: Mapped[dict | None] = mapped_column(JSON)
    segments_payload: Mapped[dict | None] = mapped_column(JSON)


class CepPanelShiftSnapshot(Base):
    """Most recent cached CEP result for each shift and equipment."""

    __tablename__ = "cep_panel_shift_snapshots"

    equipment_id: Mapped[int] = mapped_column(ForeignKey("equipments.id", ondelete="CASCADE"), primary_key=True)
    shift_code: Mapped[str] = mapped_column(String(2), primary_key=True)
    calculated_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    payload: Mapped[dict | None] = mapped_column(JSON)
    segments_payload: Mapped[dict | None] = mapped_column(JSON)


class CepDailyRollup(Base):
    """Persisted closed-day CEP summary block for incremental multi-day aggregation."""

    __tablename__ = "cep_daily_rollups"
    __table_args__ = (
        Index("ix_cep_daily_rollups_equip_hash", "equipment_id", "config_hash"),
    )

    equipment_id: Mapped[int] = mapped_column(
        ForeignKey("equipments.id", ondelete="CASCADE"), primary_key=True
    )
    day_date: Mapped[date] = mapped_column(Date, primary_key=True)
    config_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    period_start: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    period_end: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    calculated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    payload: Mapped[dict] = mapped_column(JSON, nullable=False)
