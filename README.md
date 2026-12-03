# @local/dsh-agent-workflow

Single-Loop Workflow Spine, World Map, Referee & Self-Evolving Learner for **DeepSeek Harness (DSH)**.

**New here? Read the [tutorial](docs/tutorial.md) — install, first plan, execution loop, teaching your own domain, and the learning loop.**

## Overview

Stateless agents struggle to decompose complex multi-domain engineering tasks into basic operations because they lack:
1. **A Typed World Map** connecting artifact types (`requires` -> `produces`) across skills and tools.
2. **A Single-Loop Workflow Spine** that sequences operations inside the main agent loop without losing raw context across subagent handoffs.
3. **A Trajectory Referee** that enforces precondition checkpoints, step-leases (`max_steps`), and negative anti-routes as teaching errors (`<workflow-referee-nudge>`).
4. **A Self-Evolving Learner** that mines real session trajectories and turns operator corrections into durable workflow spines or Tacit Knowledge anti-routes.

## Architecture

### 1. World Map & Typed Basic Ops (`~/.dsh/workflow/`)
- **`world-map.yaml`**: Artifact ontology (`SpecDocUrl`, `BenchmarkSpec`, `BuildArtifact`, `TargetDevice`, `VerifiedTargetEnv`, `ProfileReport`, `HotspotSymbolMap`, `ReportDocUrl`, etc.).
- **`ops/*.yaml`**: Macro-primitives (`execution: "main_loop"`) declaring `backing_skills`, `backing_tools`, `requires`, `produces`, and `max_steps`.
- **`workflows/*.yaml`**: Composable single-loop workflow spines (`op_chain`) triggered by initial/goal artifacts and domain keywords.

### 2. Single-Loop Spine Planner & Blackboard (`plugin/src/planner.js`)
- **`workflow_plan_wave`**: Matches a saved workflow spine or synthesizes a forward/backward chain over the World Map, automatically splicing missing precondition ops.
- **`workflow_blackboard`**: Tracks discovered artifacts and completed checkpoints in `~/.dsh/workflow/blackboards/<sessionId>.json`. Dynamically splices newly satisfied precondition ops as intermediate artifacts are recorded.

### 3. Trajectory Referee (`plugin/src/referee.js`)
- Hooks `tools/pre-execute` and `agent/pre-step` (`order` after `@local/dsh-tacit-knowledge`).
- Emits `<workflow-referee-nudge>` teaching errors with concrete recovery recipes when:
  - A downstream operation is invoked before its required checkpoint artifact is recorded.
  - A tool call matches a negative anti-route policy from `~/.dsh/tacit/policies/`.
  - An active Basic Op exceeds its `max_steps` lease without recording its checkpoint.

### 4. Self-Evolving Learner (`plugin/src/learner.js` & `scripts/mine-workflows.mjs`)
- **`autoStageFromTurn`**: Routes negative anti-route corrections (`"never push lldb-server before..."`) to `~/.dsh/tacit/candidates/` and positive multi-step sequencing rules to `~/.dsh/workflow/candidates/`.
- **`workflow_manage(action="evolve")`**: Mines `.jsonl.zstd` session logs and multi-session diagnostics for detour clusters and recurring skill chains.

## Running Tests

```bash
npm test
```
