"""Driver mission milestones: patient picked up, then completed."""

from app.models import Incident
from app.tests.test_driver_home import (  # noqa: F401  (fixtures)
    client,
    db,
    driver_and_ambulance,
    second_driver_and_ambulance,
    setup_db,
)


def _assigned_incident(db, ambulance):
    ambulance.is_available = False
    incident = Incident(
        location="POINT(76.2673 9.9312)",
        status="ambulance_assigned",
        assigned_ambulance_id=ambulance.id,
    )
    db.add(incident)
    db.commit()
    return incident


def _auth(token):
    return {"Authorization": f"Bearer {token}"}


def test_pickup_then_complete_frees_the_ambulance(client, db, driver_and_ambulance):
    _, ambulance, token = driver_and_ambulance
    incident = _assigned_incident(db, ambulance)
    base = f"/ambulances/{ambulance.id}/incidents/{incident.id}"

    assert client.post(f"{base}/complete", headers=_auth(token)).status_code == 409

    assert client.post(f"{base}/pickup", headers=_auth(token)).status_code == 200
    db.refresh(incident)
    first_pickup = incident.picked_up_at
    assert first_pickup is not None
    client.post(f"{base}/pickup", headers=_auth(token))
    db.refresh(incident)
    assert incident.picked_up_at == first_pickup

    for _ in range(2):  # repeating is harmless
        assert client.post(f"{base}/complete", headers=_auth(token)).status_code == 200
    db.refresh(incident)
    db.refresh(ambulance)
    assert incident.status == "completed"
    assert incident.completed_at is not None
    assert ambulance.is_available is True
    assert client.post(f"{base}/pickup", headers=_auth(token)).status_code == 409


def test_only_the_assigned_crew_can_report(
    client, db, driver_and_ambulance, second_driver_and_ambulance
):
    _, ambulance, token = driver_and_ambulance
    _, other, other_token = second_driver_and_ambulance
    incident = _assigned_incident(db, ambulance)

    for action in ("pickup", "complete"):
        own = f"/ambulances/{ambulance.id}/incidents/{incident.id}/{action}"
        assert client.post(own).status_code == 401
        assert client.post(own, headers=_auth(other_token)).status_code == 403
        theirs = f"/ambulances/{other.id}/incidents/{incident.id}/{action}"
        assert client.post(theirs, headers=_auth(other_token)).status_code == 403
