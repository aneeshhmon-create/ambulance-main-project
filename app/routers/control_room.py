"""
app/routers/control_room.py
───────────────────────────
Read-only feed for the traffic-police / control-room web app.

GET /control-room/active
    Every ambulance currently on a mission (incident status
    'ambulance_assigned'), with its live position, the incident location and
    the assigned hospital, so traffic control can clear its route.

Auth
────
The control room has no per-person accounts. Requests must carry the shared
key from CONTROL_ROOM_API_KEY as a Bearer token. If the key is not set the
endpoint is disabled (503). The feed deliberately leaves out the caller's
identity, phone number and call transcript.
"""

import hmac
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db import get_db
from app.schemas.hospital import LocationSchema

router = APIRouter()
_bearer = HTTPBearer(auto_error=False)


def require_control_room(
    credentials: HTTPAuthorizationCredentials | None = Depends(_bearer),
) -> None:
    expected = settings.CONTROL_ROOM_API_KEY
    if not expected:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Control room access is not configured on this server.",
        )
    supplied = credentials.credentials if credentials else ""
    if not hmac.compare_digest(supplied.encode(), expected.encode()):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid control room access key.",
        )


class ActiveAmbulanceHospital(BaseModel):
    id: int
    name: str
    location: LocationSchema


class ActiveAmbulanceOut(BaseModel):
    incident_id: int
    severity: Optional[str] = None
    emergency_type: Optional[str] = None
    victims: int = 1
    department_needed: Optional[str] = None
    incident_created_at: datetime
    picked_up_at: Optional[datetime] = None
    incident_location: LocationSchema
    ambulance_id: int
    registration_number: str
    vehicle_type: Optional[str] = None
    ambulance_location: Optional[LocationSchema] = None
    location_updated_at: Optional[datetime] = None
    driver_name: Optional[str] = None
    driver_phone: Optional[str] = None
    hospital: Optional[ActiveAmbulanceHospital] = None


class ActiveAmbulancesResponse(BaseModel):
    generated_at: datetime
    ambulances: list[ActiveAmbulanceOut] = Field(default_factory=list)


def _loc(lat, lng) -> LocationSchema | None:
    if lat is None or lng is None:
        return None
    return LocationSchema(lat=lat, lng=lng)


@router.get(
    "/active",
    response_model=ActiveAmbulancesResponse,
    summary="Ambulances currently on a mission",
    dependencies=[Depends(require_control_room)],
)
def list_active_ambulances(db: Session = Depends(get_db)):
    rows = db.execute(
        text(
            "SELECT i.id AS incident_id, i.severity, i.emergency_type, i.victims, "
            "       i.department_needed, i.created_at, i.picked_up_at, "
            "       ST_Y(i.location::geometry) AS i_lat, ST_X(i.location::geometry) AS i_lng, "
            "       a.id AS amb_id, a.registration_number, a.vehicle_type, "
            "       a.location_updated_at, "
            "       ST_Y(a.location::geometry) AS a_lat, ST_X(a.location::geometry) AS a_lng, "
            "       d.name AS driver_name, d.phone AS driver_phone, "
            "       h.id AS h_id, h.name AS h_name, "
            "       ST_Y(h.location::geometry) AS h_lat, ST_X(h.location::geometry) AS h_lng "
            "FROM incidents i "
            "JOIN ambulances a ON a.id = i.assigned_ambulance_id "
            "LEFT JOIN hospitals h ON h.id = i.assigned_hospital_id "
            "LEFT JOIN LATERAL ( "
            "    SELECT dr.name, dr.phone FROM ambulance_driver ad "
            "    JOIN drivers dr ON dr.id = ad.driver_id "
            "    WHERE ad.ambulance_id = a.id AND dr.is_active "
            "    ORDER BY ad.created_at LIMIT 1 "
            ") d ON TRUE "
            "WHERE i.status = 'ambulance_assigned' "
            "ORDER BY CASE i.severity "
            "           WHEN 'critical' THEN 0 WHEN 'high' THEN 1 "
            "           WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, "
            "         i.created_at"
        )
    ).fetchall()

    out = []
    for r in rows:
        hospital_loc = _loc(r.h_lat, r.h_lng)
        out.append(
            ActiveAmbulanceOut(
                incident_id=r.incident_id,
                severity=r.severity,
                emergency_type=r.emergency_type,
                victims=r.victims,
                department_needed=r.department_needed,
                incident_created_at=r.created_at,
                picked_up_at=r.picked_up_at,
                incident_location=_loc(r.i_lat, r.i_lng) or LocationSchema(lat=0, lng=0),
                ambulance_id=r.amb_id,
                registration_number=r.registration_number,
                vehicle_type=r.vehicle_type,
                ambulance_location=_loc(r.a_lat, r.a_lng),
                location_updated_at=r.location_updated_at,
                driver_name=r.driver_name,
                driver_phone=r.driver_phone,
                hospital=(
                    ActiveAmbulanceHospital(id=r.h_id, name=r.h_name, location=hospital_loc)
                    if r.h_id is not None and hospital_loc
                    else None
                ),
            )
        )
    return ActiveAmbulancesResponse(generated_at=datetime.now().astimezone(), ambulances=out)
