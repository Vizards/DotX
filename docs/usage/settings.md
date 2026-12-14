# Change conversation permissions, mode or speed

Complete: report the settings change and return to the task. Verify permission and mode changes before dispatch.

Use this guide when the user requests a settings change or requires a particular permission scope before work. Discover the current `app_tools` and `client_coordination` method schemas through [connections](connections.md).

## Change speed or Fast

Prefer native `app_tools` speed controls when discovered on the target computer:

- **New conversation:** pass `speed` (`standard`, `fast`, or `ultrafast`) to `app_tools/codex_app.create_thread` when its schema exposes `speed`.
- **Existing conversation:** call `app_tools/codex_app.set_thread_speed` with `threadId`, optional `hostId`, and `speed` (`standard`, `fast`, or `ultrafast`) when listed in `app_tools`. It updates subsequent turns without sending a message or interrupting a running turn.

Only when those `app_tools` speed controls are absent on an older desktop host, fall back to `client_coordination/thread-follower-update-thread-settings` with `serviceTier` (`"priority"` to enable Fast, `null` to clear it). On that fallback path, treat ordinary Fast preferences as best effort: `applied=true` confirms the saved preference, a later App Tools send may replace it with host preferences, and if it is unconfirmed or reverts, briefly report that and continue without interrupting or resending. If the user explicitly requires a specific speed (including `ultrafast` on a host without native speed controls) as a condition of starting work and the current host cannot confirm it, explain that limitation and resolve it before dispatch without interrupting or resending work that has already started.

## Apply and verify permissions or mode

1. Identify the target chat and host. Discover `thread-follower-update-thread-settings` and check the supported fields. Use a retained request ID for the change, following [results](results.md).
2. With the desktop owner available, follow the chat using `thread-stream-following-changed` with `following=true`. Read its current settings, apply the requested change, then verify the permission scope or mode in a fresh `latestThreadSettings` snapshot. After the next turn starts, `currentPermissions` describes that turn.
3. When discovery reports `LOCAL_COORDINATION_FALLBACK`, use the same settings method on the computer running the chat. Fallback mode supports the permission pairs (`permissions` and `approvalPolicy`), `approvalsReviewer`, `collaborationMode`, and legacy Fast (`serviceTier`) listed below when discovered on the local host. The chat and its unarchived descendants must be idle, and the chat must be unarchived; leave them idle until the call finishes.
4. In fallback mode, check `applied`, `verifiedSettings` and `returnedToDesktop` in the result. These confirm the saved selection and handoff for subsequent turns. The fallback follow cannot read live turn permissions. For a busy chat or descendant, wait for the turn to finish. If a handoff or visibility check fails, inspect the original chat and its descendants' archive states before sending work or repeating the change.

For example, when the user chooses Full Access, pass the original chat ID in this call's parameters.

```json
{
  "hostId": "local",
  "conversationId": "TARGET_THREAD_ID",
  "threadSettings": { "permissions": ":danger-full-access", "approvalPolicy": "never" }
}
```

## Choose the requested settings

| User choice | Fields and constraints |
| --- | --- |
| Workspace access with approvals | Tested combination: permission profile `:workspace`, approval policy `on-request` |
| Full Access without approvals | Tested combination: `:danger-full-access`, approval policy `never`; requires the user's choice of that scope |
| Approve for me | `threadSettings.approvalsReviewer="auto_review"`, `approvalPolicy="on-request"`, and a bounded profile such as `:workspace` |
| Human approval review | `threadSettings.approvalsReviewer="user"` |
| Switch Plan / Default mode | `threadSettings.collaborationMode={ "mode": "plan" \| "default", "settings": { "model": "...", "reasoning_effort": "...", "developer_instructions": null } }` |
| Change speed (`app_tools` available) | `codex_app.create_thread` (`speed`) or `codex_app.set_thread_speed` (`standard`, `fast`, or `ultrafast`) |
| Enable / clear Fast (legacy `client_coordination`) | Change only `threadSettings.serviceTier` to `"priority"` (enable) or `null` (clear) |

Automatic review preserves the sandbox boundary and can decline actions or require human input. `approvalPolicy="never"` leaves no approval request for it to review.
