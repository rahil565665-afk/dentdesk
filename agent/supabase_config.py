"""Tenant-scoped data bridge for the shared Vercel-hosted Pipecat voice runtime.

Each clinic has its own Supabase project. The shared Python runtime receives
only the selected clinic's opaque encrypted browser connection cookie and
forwards it to the Node API bridge; it never receives a plaintext Supabase URL
or key. Task-local context and a short-lived HS256 token bind requests to one
clinic.
"""

from __future__ import annotations

import copy
import logging
import os
import re
import threading
import time
from contextvars import ContextVar, Token
from typing import Any
from urllib.parse import quote, urlparse

import httpx
import jwt


class TenantConfigError(RuntimeError):
    """Sanitized configuration or tenant-bridge failure."""


_BridgeContext = tuple[str, str, str, str]
_bridge_context: ContextVar[_BridgeContext | None] = ContextVar("counseldesk_bridge_context", default=None)

# Keep one bounded connection pool for the Node bridge on each warm Vercel
# Python worker. The previous implementation created and closed an AsyncClient
# for every config/log operation, forcing repeated TCP/TLS handshakes at startup.
_bridge_http_client: httpx.AsyncClient | None = None
_bridge_http_client_lock = threading.Lock()

# The dashboard prewarms the authenticated firm's config while its voice panel
# is open. A short tenant-keyed cache lets the subsequent WS connect skip another
# Python -> Node -> tenant-Supabase fetch. Secrets remain server-side and the TTL
# is deliberately short so dashboard edits are quickly reflected.
_COMPANY_CONFIG_CACHE_TTL_SECONDS = 5.0
_company_config_cache: dict[str, tuple[float, dict[str, Any]]] = {}
_company_config_cache_lock = threading.Lock()


def _get_bridge_http_client() -> httpx.AsyncClient:
    global _bridge_http_client
    with _bridge_http_client_lock:
        if _bridge_http_client is None or _bridge_http_client.is_closed:
            _bridge_http_client = httpx.AsyncClient(
                timeout=httpx.Timeout(8.0),
                limits=httpx.Limits(
                    max_connections=40,
                    max_keepalive_connections=20,
                    keepalive_expiry=30.0,
                ),
                follow_redirects=False,
            )
        return _bridge_http_client


def set_bridge_context(tenant_id: str, signing_secret: str, dashboard_origin: str, tenant_cookie: str) -> Token[_BridgeContext | None]:
    """Set tenant identity and its encrypted browser connection cookie for this websocket task only."""
    return _bridge_context.set((tenant_id, signing_secret, dashboard_origin, tenant_cookie))


def reset_bridge_context(token: Token[_BridgeContext | None]) -> None:
    _bridge_context.reset(token)


def _bridge_settings() -> tuple[str, str, str, str]:
    context = _bridge_context.get()
    if context is not None:
        tenant_id, signing_secret, dashboard_origin, tenant_cookie = context
    else:
        # Local-development compatibility only. Hosted voice requests always set context.
        tenant_id = os.getenv("TENANT_ID", "").strip()
        signing_secret = os.getenv("VOICE_TOKEN_SIGNING_SECRET", "").strip()
        dashboard_origin = os.getenv("DASHBOARD_ORIGIN", "").strip().rstrip("/")
        tenant_cookie = ""
    if not re.fullmatch(r"[0-9a-fA-F-]{36}", tenant_id):
        raise TenantConfigError("This agent instance has no valid tenant ID")
    if not re.fullmatch(r"[0-9a-fA-F]{64}", signing_secret):
        raise TenantConfigError("This agent instance has no valid bridge key")
    parsed = urlparse(dashboard_origin)
    if not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment or parsed.path not in {"", "/"}:
        raise TenantConfigError("The dashboard bridge URL is invalid")
    if parsed.scheme != "https" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
        raise TenantConfigError("The dashboard bridge must use HTTPS")
    if parsed.scheme not in {"https", "http"}:
        raise TenantConfigError("The dashboard bridge protocol is invalid")
    return tenant_id, signing_secret, dashboard_origin, tenant_cookie


def _bridge_token(tenant_id: str, signing_secret: str) -> str:
    now = int(time.time())
    claims = {
        "tenantId": tenant_id,
        "purpose": "agent_bridge",
        "iat": now,
        "exp": now + 60,
    }
    return jwt.encode(claims, signing_secret, algorithm="HS256")


def _bridge_headers(tenant_id: str, signing_secret: str, tenant_cookie: str) -> dict[str, str]:
    """Build tenant-scoped bridge headers without exposing either secret."""
    headers = {
        "Authorization": f"Bearer {_bridge_token(tenant_id, signing_secret)}",
        "Accept": "application/json",
    }
    if tenant_cookie:
        headers["Cookie"] = tenant_cookie
    # Vercel SSO protection applies before requests reach Express. Python
    # function-to-function calls do not inherit the browser's SSO cookie, so
    # attach the project-scoped automation bypass header to this private hop.
    # Vercel injects this system variable at deployment time; it is never sent
    # to the browser and is never included in a URL or log message.
    bypass_secret = os.getenv("VERCEL_AUTOMATION_BYPASS_SECRET", "").strip()
    if bypass_secret:
        headers["x-vercel-protection-bypass"] = bypass_secret
    return headers


async def _bridge_request(method: str, path: str, payload: dict[str, Any] | None = None) -> Any:
    if not path.startswith("/api/agent/") or ".." in path:
        raise TenantConfigError("The requested dashboard bridge path is invalid")
    tenant_id, signing_secret, origin, tenant_cookie = _bridge_settings()
    headers = _bridge_headers(tenant_id, signing_secret, tenant_cookie)
    if payload is not None:
        headers["Content-Type"] = "application/json"
    safe_operation = {
        "/api/agent/clinic-config": "clinic_config",
        "/api/agent/call-logs": "call_log_create",
        "/api/agent/voice-diagnostics": "voice_diagnostics",
    }.get(path, "other")
    request_started = time.perf_counter()
    try:
        client = _get_bridge_http_client()
        response = await client.request(method, f"{origin}{path}", headers=headers, json=payload)
        logging.getLogger("voice.bridge").info(
            "Tenant bridge request completed (operation=%s method=%s status=%d elapsed_ms=%d)",
            safe_operation,
            method,
            response.status_code,
            round((time.perf_counter() - request_started) * 1000),
        )
    except httpx.RequestError:
        raise TenantConfigError("The dashboard data bridge could not be reached") from None
    if response.status_code < 200 or response.status_code >= 300:
        if response.status_code in {401, 403, 307, 308}:
            raise TenantConfigError(
                f"The dashboard data bridge was blocked (HTTP {response.status_code}). "
                "Check Vercel deployment protection and the tenant-scoped bridge authorization."
            )
        raise TenantConfigError(f"The dashboard data bridge failed (HTTP {response.status_code})")
    if not response.content:
        return None
    try:
        return response.json()
    except ValueError:
        raise TenantConfigError("The dashboard returned an invalid data response") from None


def normalize_company_row(row: dict[str, Any], tenant_id: str) -> dict[str, Any]:
    """Normalize the receptionist configuration returned for this agent's tenant."""
    if row.get("id") != tenant_id:
        raise TenantConfigError("Tenant configuration did not match this agent instance")
    raw = row.get("receptionist_config")
    if not isinstance(raw, dict):
        raw = {}
    raw_calcom: dict[str, Any] = raw["calcom"] if isinstance(raw.get("calcom"), dict) else {}
    raw_cartesia: dict[str, Any] = raw["cartesia"] if isinstance(raw.get("cartesia"), dict) else {}
    working_hours = raw.get("working_hours")
    if not isinstance(working_hours, dict) or not working_hours:
        working_hours = {
            "mon": {"enabled": True, "start": "09:00", "end": "17:00"},
            "tue": {"enabled": True, "start": "09:00", "end": "17:00"},
            "wed": {"enabled": True, "start": "09:00", "end": "17:00"},
            "thu": {"enabled": True, "start": "09:00", "end": "17:00"},
            "fri": {"enabled": True, "start": "09:00", "end": "17:00"},
            "sat": {"enabled": False, "start": "09:00", "end": "17:00"},
            "sun": {"enabled": False, "start": "09:00", "end": "17:00"},
        }

    def text(value: Any, limit: int, default: str = "") -> str:
        if not isinstance(value, str):
            return default
        cleaned = value.strip()
        if any(ord(char) < 32 and char not in "\n\t\r" for char in cleaned):
            return default
        return cleaned[:limit]

    calcom = {
        "event_type_id": raw_calcom.get("event_type_id"),
        "event_type_slug": text(raw_calcom.get("event_type_slug"), 120) or None,
        "username": text(raw_calcom.get("username"), 120) or None,
        "team_slug": text(raw_calcom.get("team_slug"), 120) or None,
    }
    faqs: list[dict[str, str]] = []
    raw_faqs = raw.get("faqs")
    if isinstance(raw_faqs, list):
        for item in raw_faqs[:50]:
            if not isinstance(item, dict):
                continue
            question = text(item.get("question"), 300)
            answer = text(item.get("answer"), 2000)
            if question and answer:
                faqs.append({"question": question, "answer": answer})
    def text_list(value: Any, *, max_items: int = 30, max_len: int = 120) -> list[str]:
        if not isinstance(value, list):
            return []
        result: list[str] = []
        seen: set[str] = set()
        for item in value[:max_items]:
            cleaned = text(item, max_len)
            if cleaned and cleaned.casefold() not in seen:
                result.append(cleaned)
                seen.add(cleaned.casefold())
        return result

    firm_name = text(raw.get("firm_name"), 160) or text(row.get("name"), 160)
    raw_credentials = row.get("provider_credentials")
    if not isinstance(raw_credentials, dict):
        raw_credentials = {}
    provider_credentials = {
        "gemini_api_key": text(raw_credentials.get("gemini_api_key"), 4096),
        "cartesia_api_key": text(raw_credentials.get("cartesia_api_key"), 4096),
        "calcom_api_key": text(raw_credentials.get("calcom_api_key"), 4096),
    }

    return {
        "tenant_id": tenant_id,
        "firm_name": firm_name,
        "clinic_name": text(raw.get("clinic_name"), 120),
        "business_name": text(row.get("name"), 160),
        "business_type": "law_firm" if text(row.get("business_type"), 80) in {"law_firm", "water_leak_repair"} else text(row.get("business_type"), 80),
        "practice_areas": text_list(raw.get("practice_areas")),
        "jurisdictions": text_list(raw.get("jurisdictions")),
        "timezone": text(row.get("timezone"), 80) or "America/New_York",
        "working_hours": working_hours,
        "greeting": text(raw.get("greeting"), 500),
        "knowledge": text(raw.get("knowledge_base"), 8000),
        "faqs": faqs,
        "calcom": calcom,
        "cartesia_voice_id": text(raw_cartesia.get("voice_id"), 180),
        "provider_credentials": provider_credentials,
    }


async def load_company_config(tenant_id: str) -> dict[str, Any]:
    """Fetch one clinic's config, reusing the just-prewarmed tenant snapshot briefly."""
    configured_id, _, _, _ = _bridge_settings()
    if configured_id != tenant_id:
        raise TenantConfigError("This firm agent cannot read another firm's configuration")

    now = time.monotonic()
    with _company_config_cache_lock:
        cached = _company_config_cache.get(tenant_id)
        if cached and now - cached[0] <= _COMPANY_CONFIG_CACHE_TTL_SECONDS:
            return copy.deepcopy(cached[1])
        if cached:
            _company_config_cache.pop(tenant_id, None)

    row = await _bridge_request("GET", "/api/agent/clinic-config")
    if not isinstance(row, dict):
        raise TenantConfigError("The dashboard returned invalid firm configuration")
    normalized = normalize_company_row(row, tenant_id)
    with _company_config_cache_lock:
        _company_config_cache[tenant_id] = (time.monotonic(), copy.deepcopy(normalized))
        # Bound per-worker memory if many distinct firms use the same warm instance.
        if len(_company_config_cache) > 100:
            oldest = min(_company_config_cache.items(), key=lambda item: item[1][0])[0]
            _company_config_cache.pop(oldest, None)
    return copy.deepcopy(normalized)


async def insert_browser_call_log(tenant_id: str) -> str | None:
    """Create a metadata-only browser call record; failure never breaks voice audio."""
    try:
        configured_id, _, _, _ = _bridge_settings()
        if configured_id != tenant_id:
            return None
        result = await _bridge_request("POST", "/api/agent/call-logs", {})
        call_id = result.get("callId") if isinstance(result, dict) else None
        return call_id if isinstance(call_id, str) else None
    except Exception as exc:
        logging.getLogger("voice.supabase").error(
            "Call-log creation failed (%s)", type(exc).__name__
        )
        return None


async def update_browser_call_log(call_id: str | None, fields: dict[str, Any]) -> bool:
    """Update one call record and report whether the dashboard confirmed persistence."""
    if not call_id or not re.fullmatch(r"[0-9a-fA-F-]{36}", call_id):
        return False
    allowed = {"ended_at", "status", "transfer_requested", "transfer_reason"}
    if not fields or not set(fields).issubset(allowed):
        return False
    try:
        await _bridge_request("PATCH", f"/api/agent/call-logs/{call_id}", fields)
        return True
    except Exception as exc:
        logging.getLogger("voice.supabase").error(
            "Call-log update failed (%s)", type(exc).__name__
        )
        return False


async def record_appointment(payload: dict[str, Any]) -> bool:
    """Record a newly accepted Cal.com booking without blocking the voice reply."""
    try:
        await _bridge_request("POST", "/api/agent/appointments", payload)
        return True
    except Exception as exc:
        # Keep prospective-client data, provider responses and credentials out of logs.
        logging.getLogger("voice.supabase").error(
            "Appointment persistence failed (%s)", type(exc).__name__
        )
        return False


async def update_appointment(booking_uid: str, status: str) -> bool:
    """Update a known booking state for this agent's firm only."""
    if not re.fullmatch(r"[A-Za-z0-9_-]{6,128}", booking_uid):
        return False
    try:
        await _bridge_request("PATCH", f"/api/agent/appointments/{quote(booking_uid, safe='')}", {"status": status})
        return True
    except Exception:
        return False


async def record_reschedule(payload: dict[str, Any]) -> bool:
    """Record the reschedule when the previous booking exists in the app history."""
    try:
        await _bridge_request("POST", "/api/agent/appointments/reschedule", payload)
        return True
    except Exception:
        return False


async def record_voice_diagnostics(events: list[dict[str, Any]]) -> bool:
    """Persist bounded, content-free diagnostic events in the active firm's database."""
    if not isinstance(events, list) or not events:
        return True
    safe_events = [event for event in events[:80] if isinstance(event, dict)]
    if not safe_events:
        return True
    try:
        await _bridge_request("POST", "/api/agent/voice-diagnostics", {"events": safe_events})
        return True
    except Exception as exc:
        logging.getLogger("voice.diagnostics").error(
            "Voice diagnostic persistence failed (%s; event_count=%d)",
            type(exc).__name__,
            len(safe_events),
        )
        return False
