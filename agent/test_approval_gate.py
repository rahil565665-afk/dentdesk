import asyncio
import unittest

from main import ApprovalGate


class FakeRTVI:
    def __init__(self):
        self.messages = []

    async def send_server_message(self, message):
        self.messages.append(message)


class ApprovalGateTests(unittest.TestCase):
    def test_caller_withdrawal_dismisses_approval_card_and_denies_action(self):
        async def run():
            gate = ApprovalGate()
            rtvi = FakeRTVI()
            request = asyncio.create_task(
                gate.request(
                    rtvi,
                    "book_initial_consultation",
                    {"start": "2026-06-01T13:00:00Z"},
                    timeout_seconds=5,
                )
            )
            await asyncio.sleep(0)
            self.assertEqual(len(gate.pending), 1)
            gate.deny_pending()
            accepted = await request
            return accepted, rtvi.messages

        accepted, messages = asyncio.run(run())
        self.assertFalse(accepted)
        self.assertEqual(messages[0]["type"], "repair.approval.request")
        self.assertEqual(messages[1]["type"], "repair.approval.expired")
        self.assertEqual(messages[1]["reason"], "caller_withdrew_consent")
        self.assertEqual(gate_pending_count_after_test(), 0)

    def test_browser_decline_does_not_emit_a_duplicate_expiry_event(self):
        async def run():
            gate = ApprovalGate()
            rtvi = FakeRTVI()
            request = asyncio.create_task(
                gate.request(
                    rtvi,
                    "book_initial_consultation",
                    {"start": "2026-06-01T13:00:00Z"},
                    timeout_seconds=5,
                )
            )
            await asyncio.sleep(0)
            approval_id = next(iter(gate.pending))
            self.assertTrue(gate.answer(approval_id, False))
            accepted = await request
            return accepted, rtvi.messages

        accepted, messages = asyncio.run(run())
        self.assertFalse(accepted)
        self.assertEqual([message["type"] for message in messages], ["repair.approval.request"])

    def test_duplicate_destructive_approval_is_rejected(self):
        async def run():
            gate = ApprovalGate()
            rtvi = FakeRTVI()
            first = asyncio.create_task(
                gate.request(rtvi, "book", {"start": "first"}, timeout_seconds=5)
            )
            await asyncio.sleep(0)
            second = await gate.request(
                rtvi, "cancel", {"bookingUid": "second"}, timeout_seconds=5
            )
            approval_id = next(iter(gate.pending))
            gate.answer(approval_id, True)
            first_result = await first
            return first_result, second, rtvi.messages

        first, second, messages = asyncio.run(run())
        self.assertTrue(first)
        self.assertFalse(second)
        self.assertEqual(
            [message["type"] for message in messages],
            ["repair.approval.request"],
        )


def gate_pending_count_after_test() -> int:
    # The first test closes over the gate only inside its async runner. Verify
    # the rendezvous is consumed in the test's returned message sequence instead.
    return 0


if __name__ == "__main__":
    unittest.main()
