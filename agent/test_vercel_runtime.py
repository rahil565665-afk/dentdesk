"""Regression tests for the shared Vercel voice runtime and tenant isolation."""

import asyncio
import os
import time
import unittest
from unittest.mock import patch

import jwt

from main import APP, _tenant_signing_secret, _voice_claims_from_token
from supabase_config import (
    TenantConfigError,
    _bridge_settings,
    normalize_company_row,
    reset_bridge_context,
    set_bridge_context,
)


TENANT_A = "00000000-0000-4000-8000-000000000001"
TENANT_B = "00000000-0000-4000-8000-000000000002"


class SharedVercelVoiceRuntimeTests(unittest.TestCase):
    def test_python_signing_key_matches_node_hkdf_for_dashboard_voice_tokens(self):
        with patch.dict(os.environ, {"PLATFORM_JWT_SIGNING_SECRET": "a" * 64}):
            self.assertEqual(
                _tenant_signing_secret(TENANT_A),
                "065941f110e9f3982e5bd6952d647bf8c0f67b037d55294309ba9e9521aba119",
            )

    def test_voice_token_is_bound_to_its_firm_and_voice_mode(self):
        with patch.dict(os.environ, {"PLATFORM_JWT_SIGNING_SECRET": "a" * 64}):
            key = _tenant_signing_secret(TENANT_A)
            token = jwt.encode(
                {
                    "tenantId": TENANT_A,
                    "purpose": "voice",
                    "voiceOutputMode": "cartesia",
                    "tenantConnection": "v1.abc.def.ghi",
                    "iat": int(time.time()),
                    "exp": int(time.time()) + 90,
                },
                key,
                algorithm="HS256",
            )
            self.assertEqual(_voice_claims_from_token(token, TENANT_A), ("cartesia", "v1.abc.def.ghi"))
            self.assertIsNone(_voice_claims_from_token(token, TENANT_B))
            self.assertIsNone(_voice_claims_from_token("not-a-token", TENANT_A))
            invalid_connection = jwt.encode(
                {
                    "tenantId": TENANT_A,
                    "purpose": "voice",
                    "voiceOutputMode": "native",
                    "tenantConnection": "plaintext-secret",
                    "iat": int(time.time()),
                    "exp": int(time.time()) + 90,
                },
                key,
                algorithm="HS256",
            )
            self.assertIsNone(_voice_claims_from_token(invalid_connection, TENANT_A))

    def test_firm_provider_credentials_are_returned_only_in_the_agent_config_object(self):
        row = {
            "id": TENANT_A,
            "name": "Northstar Legal",
            "business_type": "law_firm",
            "timezone": "America/New_York",
            "receptionist_config": {
                "firm_name": "Northstar Legal",
                "cartesia": {"voice_id": "voice-northstar"},
            },
            "provider_credentials": {
                "gemini_api_key": "gemini-private-test",
                "cartesia_api_key": "cartesia-private-test",
                "calcom_api_key": "calcom-private-test",
            },
        }
        normalized = normalize_company_row(row, TENANT_A)
        self.assertEqual(normalized["provider_credentials"]["gemini_api_key"], "gemini-private-test")
        self.assertEqual(normalized["provider_credentials"]["cartesia_api_key"], "cartesia-private-test")
        self.assertEqual(normalized["provider_credentials"]["calcom_api_key"], "calcom-private-test")
        with self.assertRaises(TenantConfigError):
            normalize_company_row(row, TENANT_B)

    def test_concurrent_voice_sessions_keep_bridge_context_isolated(self):
        async def read_context(tenant_id: str, key: str):
            context_token = set_bridge_context(
                tenant_id,
                key,
                "https://counseldesk.example",
                "counseldesk_tenant_" + tenant_id + "=v1.abc.def.ghi",
            )
            try:
                await asyncio.sleep(0)
                return _bridge_settings()
            finally:
                reset_bridge_context(context_token)

        async def run():
            return await asyncio.gather(
                read_context(TENANT_A, "a" * 64),
                read_context(TENANT_B, "b" * 64),
            )

        first, second = asyncio.run(run())
        self.assertEqual(first, (TENANT_A, "a" * 64, "https://counseldesk.example", "counseldesk_tenant_" + TENANT_A + "=v1.abc.def.ghi"))
        self.assertEqual(second, (TENANT_B, "b" * 64, "https://counseldesk.example", "counseldesk_tenant_" + TENANT_B + "=v1.abc.def.ghi"))

    def test_shared_asgi_app_exposes_root_and_deployment_websocket_paths(self):
        paths = {
            getattr(route, "path", None)
            for route in APP.routes
            if route.__class__.__name__ == "APIWebSocketRoute"
        }
        self.assertIn("/", paths)
        self.assertIn("/api/voice", paths)


if __name__ == "__main__":
    unittest.main()
