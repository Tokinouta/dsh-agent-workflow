# Tutorial: Teaching Agents to Decompose Complex Tasks

This tutorial shows you how to install and drive **@local/dsh-agent-workflow** — a DeepSeek Harness (DSH) plugin that helps a stateless agent break a complex, multi-domain task ("profile `init` memory on a device against a spec sheet, then find the source and report it") into a chain of small, verifiable **Basic Ops** — and get better at it over time.

---

## 1. The mental model (5 minutes)

The plugin is built on four ideas:

| Concept | What it is | Where it lives |
|---|---|---|
| **World Map** | A typed graph of *artifacts* (`SpecDocUrl`, `ProfileReport`, `ReportDocUrl`, …) | `~/.dsh/workflow/world-map.yaml` |
| **Basic Op** | A macro-primitive: "read the spec table", "verify the device build", "publish the report". Declares `requires` → `produces` artifact types, backing skills/tools, and a step budget | `~/.dsh/workflow/ops/*.yaml` |
| **Workflow Spine** | A saved `op_chain` for a recurring task shape, with checkpoints | `~/.dsh/workflow/workflows/*.yaml` |
| **Blackboard** | Per-session state: which artifacts you already hold, which checkpoints are done | `~/.dsh/workflow/blackboards/<session>.json` |

Two runtime components wrap around that:

- **Planner** (`workflow_plan_wave`): matches your task to a saved spine — or *synthesizes* a chain by searching the World Map from what you have to what you want — and returns only the **next wave** of ops.
- **Referee** (hooks, invisible): watches tool calls. If you start a downstream op before its required artifact exists on the Blackboard, or you wander into a known anti-route, or an op blows its step budget, it injects a `<workflow-referee-nudge>` teaching error with a concrete recovery recipe.
- **Learner** (`workflow_propose_candidate` + `workflow_manage`): turns corrections and mined session trajectories into *candidate* ops/spines/anti-routes, which you approve to make permanent.

The key property: **the agent stays in its main loop**. No subagent handoffs that lose context — the plan is just "what artifact do I need next, and which op produces it".

---

## 2. Install

The plugin is not on npm; link it into your DSH profile:

```bash
cd ~/code
git clone https://github.com/Tokinouta/dsh-agent-workflow.git
dsh plugin --profile myprofile add link:~/code/dsh-agent-workflow/plugin
# restart DSH so the plugin boots (e.g. for the superagent profile:
# systemctl --user restart dsh-superagent)
```

On boot the plugin will:

1. Create `~/.dsh/workflow/` (override with the `DSH_WORKFLOW_DIR` env var or the `wfRoot` config key) and `~/.dsh/tacit/` (`DSH_TACIT_DIR` / `tacitRoot`).
2. Seed the World Map, 10 generic Basic Ops, 3 workflow spines, and 3 anti-routes from the repo's `seed/` directory — **only copying files that don't already exist**, so your edits are never overwritten.
3. Register a `workflow:world-map` section in the system prompt (so the agent knows the catalog) and 4 tools.

Verify from a DSH session:

```text
workflow_manage(action="status")
→ Workflow Store Status: 10 Basic Ops, 3 Workflow Spines, 0 Staged Candidates.
```

---

## 3. Your first task: plan a wave

Give the agent a complex task. The system prompt tells it to call the planner on anything multi-step; you can also ask explicitly:

> "Break down this task: benchmark our service's memory against the spec table at https://docs.example/sheet (device `adb-17` attached), find the top allocation sites, and publish a report doc."

The agent calls:

```json
workflow_plan_wave({
  "task_description": "benchmark service memory vs spec sheet, find alloc sites, publish report",
  "known_artifacts": { "SpecDocUrl": "https://docs.example/sheet", "TargetDevice": "adb-17" },
  "goal_artifacts": ["ProfileReport", "ReportDocUrl"],
  "session_id": "bench-2026-12-03"
})
```

and gets back:

```text
## Workflow Wave Plan
- Matched Spine: `benchmark-profile-and-optimize`
- Checkpoints:
  - [ ] `spec-read-table` -> BenchmarkSpec
  - [ ] `env-verify-or-deploy-build` -> VerifiedTargetEnv
  - [ ] `env-profile-memory` -> ProfileReport
  - [ ] `source-lookup-index` -> HotspotSymbolMap
  - [ ] `doc-publish-report` -> ReportDocUrl
- Next Wave (1 Basic Op(s)):
  - `spec-read-table` (Read Benchmark Spec and Baseline Build Info) (skill: doc-reader)
```

Two things to note:

- **A saved spine matched** because the task keywords (`benchmark`, `memory`, `profile`) hit `benchmark-profile-and-optimize`. If nothing matches, the planner *synthesizes* a chain with forward/backward search over `requires`/`produces` — you'll see `world-map-bfs` as the matched spine.
- **Only the next op is actionable.** The agent loads the backing skill, does the work, records the artifact, and the next wave unlocks. That is the whole discipline.

---

## 4. Execute the loop

The agent works op → record → next op. Recording is the important part:

```json
workflow_blackboard({
  "action": "record",
  "session_id": "bench-2026-12-03",
  "completed_op_id": "spec-read-table",
  "new_artifacts": {
    "BenchmarkSpec": "Pss+SwapPss+GL+Dmabuf at boot+8min; settle window 8m",
    "BuildArtifact": "build-2026.11.30.1"
  }
})
```

```text
Updated Blackboard (bench-2026-12-03).
Completed: spec-read-table.
Next Wave: `env-verify-or-deploy-build`
```

Artifact type names are normalized (case/underscores/aliases), so `"pss_report"` still matches `ProfileReport` if an alias is defined. Everything is on the Blackboard, so a *new* session can pick up where an old one left off by passing the same `session_id` — that's how stateless agents stay stateless but not amnesiac.

Other blackboard actions:

- `action: "status"` — dump the current board.
- `action: "set_active_op"` — declare what you're starting (starts the step lease).
- `action: "log_gap"` — record "there's no op for X" so the Learner can mine it later.

### What the Referee does while you work

Nothing — until you misbehave. Then you'll see a `<workflow-referee-nudge>` message appear with a **Recovery Recipe**, e.g.:

- You start profiling before verifying the device build:
  ```text
  Precondition Violation (Teaching Signal): `env-profile-memory` was invoked before
  recording required checkpoint artifact `VerifiedTargetEnv`.
  Recovery Recipe: execute Basic Op `env-verify-or-deploy-build` first ...
  ```
- You push `lldb-server` onto the device before searching the code index (a seeded anti-route):
  ```text
  Recovery Recipe: switch to Basic Op `source-lookup-index` (backing skills: ...).
  ```
- An op exceeds its `max_steps` lease without producing its artifact — the nudge tells you to either record completion or `log_gap` and reroute.

You don't call the Referee; it hooks `tools/pre-execute` and `agent/pre-step` automatically.

---

## 5. Teach it your own domain

This is where the plugin earns its keep. Everything is YAML in `~/.dsh/workflow/`; nothing needs recompiling.

### 5.1 Add a Basic Op

`~/.dsh/workflow/ops/deploy-staging.yaml`:

```yaml
id: "deploy-staging"
title: "Deploy Service to Staging"
domain: "infra"
execution: "main_loop"
backing_skills: ["deploy-runbook"]     # your real skill names here
backing_tools: ["bash"]
requires: ["BuildArtifact"]
produces: ["VerifiedTargetEnv"]
max_steps: 6
preconditions:
  - "Run the pre-deploy checklist from the deploy-runbook skill before touching the cluster"
verification:
  - "Health endpoint returns 200 and version matches BuildArtifact"
```

Rules of thumb:

- `execution: "main_loop"` means the op runs in the agent's own loop (no subagent). That is currently the only mode.
- `max_steps` is the Referee's step lease — pick a number that's generous for the happy path, tight enough to catch a wander.
- `preconditions` are prose guardrails shown in the plan; `verification` is how the agent self-checks before recording the checkpoint.
- Point `backing_skills` at skills that actually exist in your profile — the planner names them when recommending the op.

### 5.2 Register a new artifact type (if needed)

`~/.dsh/workflow/world-map.yaml`:

```yaml
artifact_types:
  VerifiedTargetEnv:
    description: "Target environment whose build/version is confirmed against spec"
    aliases: ["verified_env", "staging_ready"]
    produced_by: ["env-verify-or-deploy-build", "deploy-staging"]
    consumed_by: ["env-profile-memory"]
```

### 5.3 Add a Workflow Spine

`~/.dsh/workflow/workflows/hotfix-to-release.yaml`:

```yaml
id: "hotfix-to-release"
title: "Hotfix: Inspect Change -> CI -> Deploy -> Verify"
trigger_keywords: ["hotfix", "rollout", "urgent fix"]
initial_artifacts: ["ChangeRef"]
target_artifacts: ["VerifiedTargetEnv"]
checkpoints:
  - op_id: "review-inspect-change"
    required_artifact: "ChangeMetadata"
    rationale: "Know what changed and where it must land."
  - op_id: "ci-trigger-build"
    required_artifact: "BuildArtifact"
    rationale: "Green build before any deploy."
  - op_id: "deploy-staging"
    required_artifact: "VerifiedTargetEnv"
    rationale: "Staging verified before the release call."
```

Reload is automatic: the system-prompt section and every plan call read from disk each turn, so a saved YAML is live on the next call.

---

## 6. The learning loop

### 6.1 During a session: propose candidates

When the agent (or you) discovers a missing op or a bad pattern:

```json
workflow_propose_candidate({
  "kind": "basic_op",
  "id": "alert-ack-runbook",
  "title": "Acknowledge and Classify On-call Alert",
  "domain": "ops",
  "requires": ["AlertPayload"],
  "produces": ["IssueTicketRef"],
  "backing_skills": ["alert-triage"]
})
```

Kinds: `basic_op`, `workflow_spine`, `anti_route`. `anti_route` candidates are written to the **Tacit** candidate store (`~/.dsh/tacit/candidates/`) as `decision_policy` documents with `prohibit`/`prefer` lists — that's the same store `@local/dsh-tacit-knowledge` reads, if you also run that plugin. `basic_op` and `workflow_spine` candidates land in `~/.dsh/workflow/candidates/` with `status: candidate`.

Negative corrections spoken in a normal turn ("never push lldb-server before checking source") are also auto-staged by the Learner at `agent/turn-stopping` — you don't have to do anything.

### 6.2 Review and approve

```json
workflow_manage({ "action": "list_candidates" })
```

```text
- `alert-ack-runbook` (basic_op): Acknowledge and Classify On-call Alert
```

Approving promotes the candidate to the live store:

```json
workflow_manage({ "action": "approve_candidate", "id": "alert-ack-runbook" })
```

```text
Approved candidate `alert-ack-runbook` -> ~/.dsh/workflow/ops/alert-ack-runbook.yaml
```

### 6.3 Mine history: evolve from trajectories

Point the miner at a DSH session log (`.jsonl.zstd`) or a multi-session diagnostics JSON:

```json
workflow_manage({
  "action": "evolve",
  "session_id": "bench-2026-12-03",
  "zstd_file_path": "~/.dsh/sessions/.../session.v4.jsonl.zstd"
})
```

```text
Evolved from trajectory (bench-2026-12-03): 1 workflow candidate(s),
2 tacit anti-route candidate(s), 1 unfulfilled checkpoint(s).
```

What it looks for:

- **Detour clusters** — long runs of low-signal shell commands (debugger pushing, hexdumps) between skill loads → staged as anti-route candidates.
- **Unfulfilled checkpoints** — ops the Blackboard says never completed → missing-op candidates.
- **Recurring skill chains** across sessions (`review-inspect-change` → `ci-trigger-build` → `deploy-staging` over and over) → a candidate spine.

There's also a standalone CLI for batch mining:

```bash
node scripts/mine-workflows.mjs <diag-sessions.json> <session.v4.jsonl.zstd>
```

Approve what's real, delete the rest (`~/.dsh/workflow/candidates/*.yaml`), and your agent just got measurably better at this task class.

---

## 7. Tool reference

| Tool | Key arguments | Returns |
|---|---|---|
| `workflow_plan_wave` | `task_description` (required), `known_artifacts`, `goal_artifacts`, `session_id` | Matched spine, checkpoint list, next wave |
| `workflow_blackboard` | `action`: `status` / `record` / `set_active_op` / `log_gap`; `completed_op_id`, `active_op_id`, `new_artifacts`, `gap_reason`, `session_id` | Updated board + next wave |
| `workflow_propose_candidate` | `kind`: `basic_op` / `workflow_spine` / `anti_route`; `title`, `id`, `requires`, `produces`, `backing_skills`, `prohibit`, `prefer`, `keywords` | Candidate id + destination path |
| `workflow_manage` | `action`: `status` / `list_candidates` / `approve_candidate` / `evolve`; `id`, `session_id`, `zstd_file_path`, `diag_json_path` | Varies by action |

Config keys (profile plugin config or env): `wfRoot` / `DSH_WORKFLOW_DIR`, `tacitRoot` / `DSH_TACIT_DIR`.

---

## 8. Troubleshooting

- **"Matched Spine: world-map-bfs"** — no saved spine fit; the planner synthesized one. If the synthesized chain is good, propose it as a `workflow_spine` candidate so next time it matches directly.
- **A nudge fires but you disagree** — anti-routes are just YAML in `~/.dsh/tacit/policies/`; edit `prohibit`/`prefer` or delete the file.
- **Seeds came back after I deleted them** — seeding only fills missing files, and it runs at plugin boot; deleting a seed file and restarting re-copies it. Replace (don't delete) seeds you disagree with.
- **Op never completes** — check the Referee's step-lease nudge; either the op is too big (split it, propose two candidates) or `max_steps` is too small.
- **Run the tests** after hacking on the store formats: `npm test` (11 tests).

---

*The plugin cooperates with, but does not require, `@local/dsh-tacit-knowledge`: anti-route candidates are written in its `decision_policy` format, and the Referee reads active policies from `~/.dsh/tacit/policies/`.*
