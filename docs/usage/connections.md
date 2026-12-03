# Find a Codex and choose its interface

Use this guide before the first native operation, or after a connector restart invalidates previously discovered runtime IDs.

## Discover the target

1. Call `list_connections` and select the Codex device you want to use. If it is pending, offline or incompatible, follow [troubleshooting](../troubleshooting/device.md) before sending work.
2. Select the interface that owns the operation:

| Interface | Purpose |
| --- | --- |
| `app_tools` | Invoke the Codex desktop's tools, including creating or continuing desktop conversations |
| `app_server` | Use an independent local App Server and its native methods |
| `client_coordination` | Follow desktop turn state, change supported settings and receive interactions. Discovery lists the capabilities available on this computer |

3. Call `describe_methods` for that connection/interface. Read the method's current input/output schema and use the returned runtime identity. Do not substitute the independent App Server for a desktop-owned operation.
4. Use `call` with the discovered connection, interface, runtime and method. Follow [conversations](conversations.md) for task dispatch or [results](results.md) for request IDs and completion checks.

For example, these are `describe_methods` arguments; replace `DEVICE_ID` with the actual `connection_id`:

```json
{
  "connection_id": "DEVICE_ID",
  "interface": "app_tools",
  "method": "codex_app.send_message_to_thread"
}
```

`connection_id` selects the DotX entry point. Native `hostId` and `threadId` parameters select the target within that interface; they are not interchangeable with the device ID. After a connector restart, rediscover runtime IDs. For an unavailable `client_coordination` transport, `describe_methods` explicitly attempts reconnection; it does not restore native follows or subscriptions.

When the native owner connection is unavailable, `describe_methods` can report `LOCAL_COORDINATION_FALLBACK` with a smaller method catalog. Use the listed methods to [change permissions on an idle local chat](settings.md) or [receive and reply to async questions](answers.md) in the original chat. No extra installation or desktop accessibility permission is required. Blocking inputs and approvals remain in the desktop.

## Interpret additional connection information

`record_retention_days` is the Server's current lifetime for receipts, answer deduplication and response routes. See [receipt expiry](results.md#when-a-receipt-expires).

`updates` is an optional release hint cached across the service. If `updates.status` is `unavailable`, such as `GITHUB_HTTP_403`, continue ordinary use based on connection and interface states. This establishes neither installation failure nor that the version is current. Do not repeatedly query or reinstall to repair a hint; follow [update coordination](../maintenance/update.md) when the user wants an update.
