# Phone transport status

CounselDesk currently uses the browser Pipecat WebSocket tester. It does **not** implement inbound or outbound PSTN calling, SIP trunking, telephone-number provisioning, call forwarding or live telephone handoff.

The Integrations UI retains optional Twilio credential fields for future development. When entered, those credentials are encrypted at application level and stored in the private Platform Supabase integration table under the firm's tenant ID. They are not sent to a Vercel environment variable, a separate service or the browser after submission.

Saving Twilio credentials does not connect Twilio or enable phone transport. The application does not currently call Twilio APIs, create webhooks, validate a phone number, route calls, bridge a browser voice session to a phone network, or transfer a live telephone call. The UI must continue to label this integration as not connected.

A production phone feature would require a separately scoped implementation and validation of number ownership, webhook signatures, inbound/outbound routing, consent and recording notices, call transfer behavior, provider failover, emergency handling, tenant isolation, data retention and legal/privacy requirements. Do not represent the current browser voice tester as a telephone receptionist.
