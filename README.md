# Multica Inbox for Orca

An [Orca](https://github.com/stablyai/orca) plugin for [Multica](https://multica.ai): your inbox as
a tree (project → parent issue → sub-issues), issues by status (the workspace's own statuses, custom ones included) with search and filters, issue detail
with comments, status and assignee changes, and batch changes. The UI follows Orca's language:
Simplified Chinese for a `zh` locale, English otherwise. Not affiliated with Multica.

## Install

A fork of [KaichenQu/orca-multica](https://github.com/KaichenQu/orca-multica) (the original plugin by
KelsonQu), MIT licensed. Requires Orca ≥ 1.4.259 with plugins turned on.

```sh
orca plugin install aitorpazos/orca-multica --json                              # prints the access it asks for and a fingerprint
orca plugin install aitorpazos/orca-multica --json --approve <fingerprint>
```

From a local clone:

```sh
orca plugin dev load . --json                                     # exits 3 (approval_required) the first time
orca plugin dev load . --json --approve <fingerprint>
orca plugin open local.multica-inbox --panel multica
```

## Connect

1. In Multica create a personal access token (`mul_…`).
2. Open the **Multica Inbox** panel, paste the token, press **Connect**. With one workspace on
   multica.ai nothing else is needed.

The token is kept only in Orca's encrypted plugin secrets, together with the server it was entered for: after
the Server URL changes it is not sent until it is entered again. The server must use https (loopback
addresses excepted).

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `serverUrl` | `https://api.multica.ai` | API base URL; a self-hosted server's own address |
| `workspace` | empty | Workspace slug or ID; empty = the token's only workspace |
| `appUrl` | empty | Web app base URL for links; empty = what the server's `/api/config` reports |
| `pollIntervalSec` | 60 | Poll interval while the realtime channel is down; 600 while it is up |
| `notifyInbox` | true | One desktop notification per sync that finds new unread inbox issues, never on the first |

## Behaviour

- Opening an unread inbox row marks that issue's notifications read in Multica; **Mark unread** on its
  detail undoes it.
- The **Board** tab shows every status at once, grouped in the workspace's order like Orca's Tasks
  view: a count by each title, the shared search and assignee/label filters, and the same rows as
  the inbox.
- Ready for Orca's plugin **task sources** (stablyai/orca#26282): once an Orca release ships them,
  Multica gets its own tab on the Tasks page — search, status/assignee/label filters, issue detail,
  and a start recipe that prefills Create workspace. Until then this stays dormant and the panel's
  Board tab is the same view.
- Comments are ordinary comments, as if typed in Multica, so they may start the assignee agent's run.
  A batch comment asks first and says so.
- A status or assignee change applies as soon as it is selected, with `suppress_run`. Writes are never
  retried.
- The server must use https; loopback addresses may use http. Redirects are refused, so the token
  never follows one.
- After a 401 or 403 the plugin stops polling until the token or server changes or **Refresh** is pressed.
- Updates arrive over Multica's realtime channel (`/ws`); polling is the fallback. The status bar shows
  the unread count; pressing it refreshes.
- An issue's detail has one open button: the Multica app on macOS (`multica://open/issue?url=…`),
  the browser elsewhere and when the app is not installed. It needs the web app's address, from `appUrl`, else from the server's
  `/api/config`; without one it is hidden.
- **Done** on a detail sets the issue to the workspace's first status in the done category.
- An unread inbox row is bold, a read one regular; a folded parent is bold while a sub-issue is unread.

## Development

```sh
orca plugin types .     # writes .orca/types
orca plugin test .
orca plugin check .
```

## License

MIT, see [LICENSE](LICENSE).
