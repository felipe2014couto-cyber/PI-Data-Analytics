"""Latest scheduled CEP calculation for each equipment and preset."""
from datetime import datetime

from sqlalchemy import JSON, DateTime, ForeignKey, String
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
