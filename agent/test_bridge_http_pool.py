"""Tests for the tenant-isolated pooled dashboard bridge client."""

import unittest

from supabase_config import _bridge_http_clients, _get_bridge_http_client


class TenantBridgeHttpPoolTests(unittest.IsolatedAsyncioTestCase):
    async def asyncTearDown(self):
        for _loop, client in list(_bridge_http_clients.values()):
            if not client.is_closed:
                await client.aclose()
        _bridge_http_clients.clear()

    async def test_same_tenant_reuses_its_connection_pool(self):
        first = _get_bridge_http_client("tenant-a")
        second = _get_bridge_http_client("tenant-a")
        self.assertIs(first, second)

    async def test_different_tenants_never_share_http_cookie_jars(self):
        first = _get_bridge_http_client("tenant-a")
        second = _get_bridge_http_client("tenant-b")
        self.assertIsNot(first, second)

        first.cookies.set("bridge-session", "tenant-a-cookie")
        second.cookies.set("bridge-session", "tenant-b-cookie")

        self.assertEqual(first.cookies.get("bridge-session"), "tenant-a-cookie")
        self.assertEqual(second.cookies.get("bridge-session"), "tenant-b-cookie")
        self.assertNotEqual(first.cookies, second.cookies)


if __name__ == "__main__":
    unittest.main()
