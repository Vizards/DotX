# Change conversation permissions or Fast

Complete: report the settings change and return to the task. Verify permission changes before dispatch; treat Fast as the best-effort preference described below.

Use this guide when the user requests a settings change or requires a particular permission scope before work. Discover the current `client_coordination` method schemas through [connections](connections.md).

## Apply and verify a change

1. Identify the target chat and host. Discover `thread-follower-update-thread-settings` and check the supported fields. Use a retained request ID for the change, following [results](results.md).
2. With the desktop owner available, follow the chat using `thread-stream-following-changed` with `following=true`. Read its current settings, apply the requested change, then verify the permission scope in a fresh `latestThreadSettings` snapshot. After the next turn starts, `currentPermissions` describes that turn.
3. When discovery reports `LOCAL_COORDINATION_FALLBACK`, use the same settings method on the computer running the chat. Fallback mode supports the permission pairs (`permissions` and `approvalPolicy`), `approvalsReviewer`, and Fast (`serviceTier`) listed below (not `collaborationMode`). The chat and its unarchived descendants must be idle, and the chat must be unarchived; leave them idle until the call finishes.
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
| Enable Fast | Change only `threadSettings.serviceTier` to `"priority"` |
| Clear Fast | Change only `threadSettings.serviceTier` to `null` |

Automatic review preserves the sandbox boundary and can decline actions or require human input. `approvalPolicy="never"` leaves no approval request for it to review.

## Fast is best effort

Apply the requested Fast setting once; `applied=true` confirms the saved preference, not a running turn's tier. A later App Tools send may replace it with host preferences. Repeated readback is unnecessary: if Fast is unconfirmed or reverts, briefly report that and continue the task without interrupting, restarting, resending or repeatedly reapplying Fast. If the user explicitly requires Fast as a condition of starting work, resolve that before dispatch.
