# Device acknowledgement proposal

## Protocol

Extend the authenticated WebSocket protocol at `/api/device-gateway`.
Firmware that supports acknowledgements advertises `openAckV1: true`
in its existing authentication message. The server adds a unique
`commandId` to an `open` message only on a connection that advertises
support.

```json
{
  "type": "open",
  "commandId": "bfb690ac-1eba-4cf8-ab3f-7d41050f68cf",
  "openMs": 1000,
  "side": "in"
}
```

The device acknowledges after it attempts relay actuation. It sends
`"actuated"` when the controller confirms the relay action and
`"failed"` when it detects an actuation failure. A successful response
confirms the relay action. Confirmation of a person passing would require
separate hardware.

```json
{
  "type": "open_ack",
  "commandId": "bfb690ac-1eba-4cf8-ab3f-7d41050f68cf",
  "result": "actuated"
}
```

The server accepts an acknowledgement only from the authenticated connection
that received the command. Correlation is single-use. Duplicate, unknown, and
expired IDs are ignored. A failed or timed-out command is surfaced to staff
without automatically pulsing the relay again.

## Compatibility and records

Existing firmware receives the current `{ type, openMs, side }` message.
For an acknowledged-capable device, record `actuation: "pending"` once the
open command is dispatched. Update that event to `"actuated"` or `"failed"`
when the matching acknowledgement arrives. With no acknowledgement before
the deadline, record `"unconfirmed"` and the server deadline. A disconnect
may finalize the event as unconfirmed sooner. Legacy firmware records
`"unsupported"` after dispatch. The existing `allowed` and refusal
fields continue to describe the API decision. Acknowledgement updates contain
only command correlation, outcome and timestamps.

## Exit safety

Dispatch exit commands immediately and track acknowledgements asynchronously.
An acknowledgement timeout, disconnect after dispatch, or failed status write
cannot turn an authorized exit into a refusal or delay the relay command.
The device's local egress and emergency release remain independent of API
connectivity, acknowledgements, and event storage. Apply the same asynchronous
recording to entries during rollout so mixed firmware keeps the existing
passage behavior.
