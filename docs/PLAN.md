# Multica tasks in Orca — plugin plan

Goal: manage Multica tickets from Orca, with Multica issues displayed like Linear tickets and
GitHub issues are today (the Tasks view in the screenshot), and eventually driven by agents.

## 1. The constraint that shapes this plan

Orca's Tasks view (GitHub / Linear / GitLab / Jira) is fed by Orca's built-in **task sources**.
In the plugin manifest these are a contribution point called `taskSources`, and the plugin docs
say it plainly:

> These `contributes` keys are reserved: a manifest may list them only as empty arrays until
> their format ships. … `taskSources`: issue and task providers such as Asana, Linear or Jira,
> filled by a worker.

(Orca docs, "Planned contribution points"; validated against the running Orca 1.4.305, which
also carries an internal `task-source-context.v1` capability that is not exposed to plugins.)

So **a plugin cannot add a provider to the built-in Tasks view yet.** Same for `connections`
(host-run sign-ins). Everything else we need *is* buildable today. The plan therefore has two
tracks:

- **Track A (now):** a `trusted-worker` plugin with a sidebar panel that mirrors the Tasks view
  for Multica as closely as the current API allows — same grouping by status, same filters,
  same row affordances (open the workspace that came from an issue, launch an agent, open in
  Multica), plus a status bar item, commands, and settings.
- **Track B (later):** the same plugin adopts `taskSources` the day Orca ships it, so Multica
  issues appear natively in the Tasks drawer (with "Has Workspace", the workspace composer,
  issue linking, and status sync). We keep the Multica data layer isolated so Track B is a
  manifest + wiring change, not a rewrite.

Track A is not throwaway work: the panel keeps working as a focused Multica view even after
`taskSources` ships (it can add richer views than the drawer), and the worker logic is exactly
what the task source needs.

## 2. What we verified (ground truth)

**Orca plugin API (installed version 1.4.305, host API 1.10):**

- Panels: `components` panels are TSX with no build step; the panel has **no network** and talks
  to its own worker with typed `plugin.request` / `plugin.on` (`src/protocol.ts` contract).
- Workers: out-of-process Node, full access (it is explicitly "not a sandbox"), so it can call
  Multica over HTTPS with `fetch`; `storage`/`settings`/`secrets` are shared with panels.
- Useful worker-only host methods: `workspace.list`, `project.list`, `workspace.create`
  (creates branch + worktree, optional `agent` + `prompt`), `agent.launch`, `terminal.*`,
  `workspace.open`, `editor.open`, `commands.run` (incl. `view.tasks` to switch to the Tasks
  view), `statusBar.update`, `notifications.show`, `agents.list`.
- Worker life: a plugin with status bar items stays running while enabled → polling is viable
  without hooks. Idle workers otherwise stop and restart on demand.
- Events available to panels/workers: `workspace.created/removed/changed`,
  `agent.status.changed`, `editor.typography.changed`. Nothing task-related yet.
- `contributes.mcpServers` (since 1.4.276): a plugin can hand Multica's MCP server to every
  agent Orca launches — this is the piece that makes agents Multica-aware.
- Approval: `trusted-worker` needs explicit user approval with a listed capability set.
- Reserved ids: plugin ids may not start with `orca-` → use id `multica` (installs as
  `kaichenqu.multica`, publisher derived from the repo owner `KaichenQu`).

**Multica (multica.ai, source-available at `multica-ai/multica`):**

- Public **MCP server** (Streamable HTTP, workspace-locked URL `https://api.multica.ai/w/<slug>/mcp`):
  13 curated tools — `list_workspaces`, `search`, `get_project_context`, `list_issues`,
  `get_issue`, `list_docs`, `get_doc`, `list_agents_and_squads` (read);
  `create_issue`, `update_issue`, `add_comment`, `create_doc`, `edit_doc` (write). Read-only
  resources: `multica://w/{slug}/issues/{identifier}`, docs, projects. Auth: OAuth 2.1 or a
  workspace-scoped static token (`mul_…`, `mcp:read` / `mcp:read+mcp:write`).
- **REST API** (`https://api.multica.ai/api/...`, `Authorization: Bearer mul_…` PAT, workspace
  via `X-Workspace-ID` header): richer filtering and pagination than the MCP tools
  (`/api/issues` accepts `statuses`, `status_categories`, `assignee_ids`, `project_ids`,
  `label_ids`, `q`, `limit/offset`, …), plus comments, moves, batch ops. Caveat: the docs call
  `/api/*` an internal, undocumented API — no compatibility SLA.
- Statuses: built-ins `backlog, todo, in_progress, in_review, blocked, done, cancelled`,
  grouped into lifecycle categories `unstarted / started / done / closed`; projects can define
  workflows. Issue numbering `MUL-123`-style.
- Multica itself ships agents, so the Orca plugin must define how Orca agents relate to Multica
  agents (see §5.4).

## 3. Recommended architecture

```
multica/                         (this repo; plugin at repo root)
├── orca-plugin.json             execution: trusted-worker, pluginApi 1, engines.orca >=1.4.300
├── src/
│   ├── protocol.ts              typed panel↔worker contract (PluginRequests / PluginPanelEvents)
│   ├── multica/
│   │   ├── types.ts             Issue, Project, Status, Assignee, Comment (normalized)
│   │   ├── client.ts            REST adapter: list/get/update/move/comment/create (fetch + PAT)
│   │   ├── mcp.ts               optional MCP adapter (same interface, static-token auth)
│   │   └── mapper.ts            Multica statuses/projects → Orca display model
│   ├── worker/
│   │   ├── main.ts              activate(orca): registers handlers, poll loop, status bar
│   │   ├── poll.ts              interval refresh, change diff → panels.post('multica.changed')
│   │   └── actions.ts           createWorkspaceForIssue, launchAgentOnIssue, updateIssue
│   └── panel/
│       ├── board.tsx            the Tasks-view mirror (entry)
│       ├── detail.tsx           issue detail (Markdown description, comments, activity)
│       └── filters.ts           assignee / project / status / search state (persisted atoms)
├── plugin.test.ts + *.test.ts   orca/testing unit tests (mount, mountWorker, mockHost)
└── docs/PLAN.md                 this file
```

Execution profile `trusted-worker` (the panel needs the worker for network + actions anyway).
Capabilities to request, kept minimal: `storage:own`, `secrets:own`, `settings:own`,
`workspace:read`, `workspace:write`, `workspace:create`, `agent:launch`, `terminal:send`,
`agent:read`, `notifications:show`. (Trim to what a milestone actually uses — approval lists
exactly these, so each addition re-prompts the user.)

### Manifest sketch

```json
{
  "manifestVersion": 2,
  "id": "multica",
  "name": "Multica",
  "version": "0.1.0",
  "execution": "trusted-worker",
  "pluginApi": 1,
  "engines": { "orca": ">=1.4.300" },
  "main": "src/worker/main.ts",
  "contributes": {
    "panels": [{ "id": "multica", "title": "Multica", "icon": "book", "entry": "src/panel/board.tsx", "ui": "components" }],
    "statusBarItems": [{ "id": "multica-inbox", "text": "", "icon": "book", "command": "multica.openPanel" }],
    "commands": [
      { "id": "multica.refresh", "title": "Multica: Refresh issues" },
      { "id": "multica.openMultica", "title": "Multica: Open workspace in browser" },
      { "id": "multica.takeIssue", "title": "Multica: Start work on an issue…" }
    ],
    "settings": [
      { "key": "baseUrl", "title": "Multica URL", "type": "string", "default": "https://api.multica.ai" },
      { "key": "workspaceSlug", "title": "Workspace slug", "type": "string" },
      { "key": "refreshSeconds", "title": "Refresh interval (seconds)", "type": "integer", "default": 60, "minimum": 15, "maximum": 900 }
    ]
  },
  "capabilities": [ "storage:own", "secrets:own", "settings:own", "workspace:read", "workspace:write", "workspace:create", "agent:launch", "terminal:send", "agent:read", "notifications:show" ]
}
```

(The token lives in `secrets` — never in settings — set once from a panel "Connect…" form or
Settings; the panel shows a not-connected empty state until then.)

## 4. The panel: mirroring the Tasks view

The built-in drawer (screenshot) shows: a source picker, tabs Issues/Projects/Views/Has
Workspace, filter chips ("Assignee: aitor"), a provider section header, status-grouped
sections with counts ("In Review — 2"), and rows `key · title` with workspace/external links.
The Multica panel copies that shape with Orca components (Table/List/Stack/Badge/RelativeTime):

- **Header row:** workspace picker (Select; from the worker's `workspaces.list`), filter chips
  (assignee = me, project, status, label), search Input, refresh IconButton, layout toggle
  (list ⇄ board via Tabs).
- **Issues tab:** sections grouped by status category (`unstarted` → Backlog/Todo,
  `started` → In Progress/In Review/Blocked, `done`, `closed`) with counts, rows showing
  `MUL-123`, title, status Badge, assignee, project, priority, `RelativeTime` for updated-at.
  A "Has workspace" filter chip mirrors the drawer; rows with a linked workspace get the
  arrow affordance that opens that workspace.
- **Projects tab:** Multica projects with issue counts and progress; selecting one filters
  the Issues tab.
- **Detail:** pressing a row opens the issue in-place (worker `get_issue` + comments):
  Markdown description, comments, runs/activity summary, and quick actions (status move,
  reassign, comment via `add_comment` with write token).
- Render-budget care: the components catalog caps 5000 nodes / 512 KiB per render — paginate
  ("Load more" via `Table.onLoadMore`), collapse done/closed groups by default.

Panel state (filters, last-selected workspace) persists via keyed atoms `persist: 'plugin'`
or `'storage'`; issue data lives in the worker (fetched, cached in storage with ETag-ish
`updatedAt` checks) and reaches the panel through `multica.listIssues` requests and
`multica.changed` posts — the standard worker-panel pattern.

## 5. Actions (the "manage" part)

1. **Read:** list/search/get issues, projects, docs (MCP read tools or REST).
2. **Write:** move status, reassign, comment, create issue from the panel
   (`create_issue` / `update_issue` / `add_comment`), gated on the token scope.
3. **Take an issue into Orca:** the drawer's worktree-from-issue flow, reimplemented:
   - resolve a Multica project resource (GitHub repo or local dir) to an Orca project
     (`project.list` match by path/remote; fall back to asking via panel);
   - `workspace.create({ projectId, name, baseBranch, agent, prompt })` with
     branch `mul-<n>-<slug>` and a prompt assembled from title + description + acceptance
     criteria (Multica blocks are Markdown, so the prompt is Markdown too);
   - record `issueId ↔ workspaceId` in storage (the drawer's linking is Orca-internal and not
     reachable from plugins, so we keep our own map; heuristic match on branch name covers
     hand-made worktrees);
   - best-effort status sync: comment "Started in Orca workspace <name>" on the issue
     (matches Linear's opt-in "In Progress on worktree create" behavior).
4. **Agent round-trip:** when `agent.status.changed` reports a launched agent reached `done`,
   optionally comment the outcome on the issue / move to `in_review` (opt-in setting).
5. **Open in Multica:** `shell.openExternal` from a row's external-link control (needs a user
   press — fine, it's a control).
6. **Palette commands + keybindings:** refresh, new issue, take-issue, open Multica; a command
   can also call `commands.run({ action: 'view.tasks' })` to land the user in Orca's Tasks view.

### Agents see Multica too

Two options, not mutually exclusive:
- Ship `contributes.mcpServers: [{ name: "multica", url: "https://api.multica.ai/w/<slug>/mcp" }]`.
  The URL is per-workspace, so it must come from settings: the plugin writes/updates its own
  MCP entry on activation… actually plugins can't rewrite their manifest at runtime — so v1
  ships the URL-less `/mcp` endpoint (workspace chosen at sign-in) and the user connects once
  in Orca's sign-in UI; self-hosted users set their URL in settings before enabling. The static
  `mul_` token variant (headless) is pasted by the user in Orca's MCP settings.
- Keep the plugin's own agent bridge: "Take issue" prompts already inline all issue context,
  and `agent.tool.before/after` hooks stay available later (out of scope for v1).

## 6. Data-layer decision (the one real fork)

| | MCP-first (recommended default) | REST-first |
| --- | --- | --- |
| Stability | Documented, supported surface; curated 13 tools | `/api/*` is internal; fields may change without SLA |
| Filters | Limited to tool params (need to verify per-tool params) | Full: statuses, assignees, labels, projects, q, paging |
| Detail richness | `get_issue` returns description + pinned comments as Markdown | Comments, timelines, batch ops, raw fields |
| Write scope | Same `mul_` token family; `mcp:read`/`mcp:read+mcp:write` | PAT (broader account scope — bigger blast radius) |

Recommendation: build `MulticaSource` as an interface and ship **REST-first** (the panel wants
drawer-grade filtering, and we can read the client code since Multica is source-available) but
with the MCP adapter implemented in parallel for `list_issues`/`get_issue`/writes as the
documented fallback — then if `/api/*` breaks on an upgrade, flipping to MCP is a config
change. Both adapters go through `mapper.ts` so nothing downstream cares.

## 7. Testing and development loop

- `orca plugin create . --template worker-panel` scaffolding → keep its protocol/tests layout.
- `orca plugin dev watch . --check --shot ./.orca/shots` on the **desktop Orca machine** (this
  runtime is a headless `orca serve`, where the plugin service is unavailable — dev/shot/open
  commands need the desktop app; `validate`/`test`/`check` run offline anywhere).
- `orca plugin test .` for unit tests (`mockHost`, `mountWorker`); scenarios in
  `board.check.ts` for `plugin shot --scenario`.
- `npx tsc -p .` in CI (transpile doesn't type-check) and `orca plugin validate .`.
- Never log the token; mask in error messages; handle 401 with a "reconnect" banner.

## 8. Milestones

### Delivered

- **0.2.3** — review hardening: the panel shows a quiet notice if the worker will not answer (instead of a bare skeleton), and sub-issue progress guards a zero total.
- **M1, as 0.3.0 — the read-only board** (landed in the existing plugin; no new scaffold was needed): a third tab that shows every status at once, one group per status in the catalog's order with a count by each title, sharing the search and assignee/label filters with the issues tab. Rows reuse the inbox tree (children nest under parents); pressing a row opens the same detail. The worker's `board.query` fetches all statuses in parallel (newest 100 per group) and tolerates one failing group by naming it above the others.
- **0.3.1 — the Tasks-page source, pre-built and dormant** (`src/source.ts`): the worker registers a `multica` task source when the host offers `orca.tasks` (`list`/`get` handlers, status/assignee/label filters, start recipe prefilling the workspace name and the issue description as the agent prompt draft). On every Orca released so far the API is absent and this is a quiet no-op. **The flip, once stablyai/orca#26282 merges and a release carries it:** add `"taskSources": [{ "id": "multica", "title": "Multica", "icon": "star" }]` to `contributes`, add `{ "kind": "tasks:provide" }` to `capabilities`, raise `engines.orca` past the release that ships it, and bump the version. Contract source: `src/main/plugins/tasks/plugin-task-source.ts` on the PR branch (item fields `id/title/status{label,tone}/owner/labels/updatedAt/summary/url/start`, ≤100 items, kebab-case single-select filters with ≤100 options each, ≤8 sources).

- **M0 — Scaffold (½ day):** worker-panel template, manifest above, settings/secrets form,
  not-connected empty state, `validate` green.
- **M1 — Read-only board (the visible win):** REST client, poll → status bar + panel, Issues/
  Projects tabs, status grouping, filters, detail view, open-in-Multica. Demo parity with the
  screenshot minus writes.
- **M2 — Manage:** status move, reassign, comment, create issue; take-issue (workspace.create +
  agent.launch + status sync comment); "Has workspace" via our link map.
- **M3 — Parity & polish:** search across docs (`search` tool), notifications for assigned
  issue changes, per-workspace defaults, agent done → comment, self-hosted URL support,
  board layout polish (drag → status move would be nice but components Table/Tree don't
  support DnD; use a status picker per row instead).
- **M4 — taskSources migration (blocked on Orca):** when Orca ships the format, move the
  worker's fetch/normalize logic into the task source contribution; the panel stays as the
  power view. Watch the release notes / `docs/reference/plugin-manifest.md#planned-contribution-points`.

## 9. Open questions

1. Cloud (`api.multica.ai`) or self-hosted Multica? (sets default `baseUrl`).
2. REST-first OK? (Token is a PAT; MCP-only is safer but filters are poorer.)
3. Write token in the panel: full `mcp:read+mcp:write`, or read-only first (M1) before writes?
4. Should agents Orca launches get the Multica MCP server by default?
5. Priority for M2's "take issue" flow: create-new-worktree-per-issue, or reuse the focused
   workspace when one is active?
