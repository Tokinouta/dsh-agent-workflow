import {
  DEFAULT_WORKFLOW_ROOT,
  DEFAULT_TACIT_ROOT,
  loadBlackboard,
  loadAllOps,
  loadAllWorkflows,
  saveWorkflowCandidate,
  loadAllWorkflowCandidates,
  approveWorkflowCandidate,
} from './store.js';
import { planWorkflow, recordBlackboardProgress } from './planner.js';
import { evolveFromTrajectory } from './learner.js';

const TEXT_SUMMARY_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      summary: { type: 'string' },
    },
    required: ['summary'],
    additionalProperties: true,
  },
  render(_args, value) {
    return [{ type: 'text', text: value.summary || JSON.stringify(value, null, 2) }];
  },
};

export function registerWorkflowTools(ctx, options = {}) {
  const wfRoot = options.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const tacitRoot = options.tacitRoot || DEFAULT_TACIT_ROOT;
  const disposers = [];

  if (!ctx?.tools?.register) return disposers;

  disposers.push(
    ctx.tools.register({
      name: 'workflow_plan_wave',
      description:
        'Plan or replan the current multi-step task against the World Map and Workflow Spines. Returns the matched Spine, typed checkpoints, and the immediate next Wave of Basic Ops.',
      input: {
        schema: {
          type: 'object',
          properties: {
            task_description: { type: 'string' },
            known_artifacts: { type: 'object' },
            goal_artifacts: { type: 'array', items: { type: 'string' } },
            session_id: { type: 'string' },
          },
          required: ['task_description'],
          additionalProperties: false,
        },
      },
      output: TEXT_SUMMARY_OUTPUT,
      async execute(args) {
        const res = await planWorkflow(
          {
            sessionId: args.session_id || 'default-session',
            taskDescription: args.task_description,
            knownArtifacts: args.known_artifacts || {},
            targetArtifacts: args.goal_artifacts || [],
          },
          { wfRoot, tacitRoot },
        );

        const nextWave = res.activeOp ? [res.activeOp] : [];
        const waveText = nextWave
          .map(
            (w) =>
              `  - \`${w.opId}\` (${w.title}) (skill: ${w.skill || 'native'})`,
          )
          .join('\n');

        const cpText = (res.checkpoints || [])
          .map((c) => `  - [${c.status === 'completed' ? 'x' : ' '}] \`${c.opId}\` -> ${c.requiredArtifact}`)
          .join('\n');

        const summary = [
          `## Workflow Wave Plan`,
          `- **Matched Spine**: \`${res.matchedSpine?.id || 'world-map-bfs'}\` (${res.matchedSpine?.title || 'Dynamic World-Map Synthesis'})`,
          `- **Checkpoints**:\n${cpText || '  (none)'}`,
          `- **Next Wave (${nextWave.length} Basic Op(s))**:\n${waveText || '  (all checkpoints satisfied)'}`,
        ].join('\n');

        return { summary, ...res, nextWave };
      },
    }),
  );

  disposers.push(
    ctx.tools.register({
      name: 'workflow_blackboard',
      description:
        'Read or update the session Workflow Blackboard: record completed Basic Ops, register discovered typed artifacts, set the active Basic Op, or log a workflow gap.',
      input: {
        schema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['status', 'record', 'set_active_op', 'log_gap'],
            },
            session_id: { type: 'string' },
            completed_op_id: { type: 'string' },
            active_op_id: { type: 'string' },
            new_artifacts: { type: 'object' },
            gap_reason: { type: 'string' },
          },
          required: ['action'],
          additionalProperties: false,
        },
      },
      output: TEXT_SUMMARY_OUTPUT,
      async execute(args) {
        const sessionId = args.session_id || 'default-session';
        if (args.action === 'status') {
          const bb = (await loadBlackboard(sessionId, wfRoot)) || {
            sessionId,
            artifacts: {},
            completedOpIds: [],
            checkpoints: [],
          };
          return {
            summary: `### Workflow Blackboard (${sessionId})\n- Completed Ops: ${(bb.completedOpIds || []).join(', ') || 'none'}\n- Artifacts: ${Object.keys(bb.artifacts || {}).join(', ') || 'none'}\n- Active Op: ${bb.activeOp?.opId || 'none'}`,
            blackboard: bb,
          };
        }

        const res = await recordBlackboardProgress(
          {
            sessionId,
            completedOpId: args.completed_op_id,
            activeOpId: args.active_op_id,
            newArtifacts: args.new_artifacts,
            gapReason: args.gap_reason,
          },
          { wfRoot, tacitRoot },
        );

        const nextWave = res.nextActiveOp ? [res.nextActiveOp] : [];
        const nextNames = nextWave.map((w) => `\`${w.opId}\``).join(', ') || 'none (complete)';
        return {
          summary: `Updated Blackboard (${sessionId}). Completed: ${(res.blackboard.completedOpIds || []).join(', ') || 'none'}. Next Wave: ${nextNames}`,
          ...res,
          nextWave,
        };
      },
    }),
  );

  disposers.push(
    ctx.tools.register({
      name: 'workflow_propose_candidate',
      description:
        'Propose a new Basic Op, Workflow Spine, or Tacit Anti-Route candidate discovered during execution.',
      input: {
        schema: {
          type: 'object',
          properties: {
            kind: {
              type: 'string',
              enum: ['basic_op', 'workflow_spine', 'anti_route'],
            },
            id: { type: 'string' },
            title: { type: 'string' },
            domain: { type: 'string' },
            summary: { type: 'string' },
            requires: { type: 'array', items: { type: 'string' } },
            produces: { type: 'array', items: { type: 'string' } },
            backing_skills: { type: 'array', items: { type: 'string' } },
            prohibit: { type: 'array', items: { type: 'string' } },
            prefer: { type: 'array', items: { type: 'string' } },
            keywords: { type: 'array', items: { type: 'string' } },
          },
          required: ['kind', 'title'],
          additionalProperties: true,
        },
      },
      output: TEXT_SUMMARY_OUTPUT,
      async execute(args) {
        const receipt = await saveWorkflowCandidate(args, wfRoot, tacitRoot);
        return {
          summary: `Staged ${args.kind} candidate \`${receipt.id}\` into ${receipt.destination} store (${receipt.path}).`,
          ...receipt,
        };
      },
    }),
  );

  disposers.push(
    ctx.tools.register({
      name: 'workflow_manage',
      description:
        'Inspect World Map & Basic Ops catalog, list or approve staged workflow candidates, or run JAZ-style trajectory self-improvement (`evolve`).',
      input: {
        schema: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['status', 'list_candidates', 'approve_candidate', 'evolve'],
            },
            id: { type: 'string' },
            session_id: { type: 'string' },
            zstd_file_path: { type: 'string' },
            diag_json_path: { type: 'string' },
          },
          required: ['action'],
          additionalProperties: false,
        },
      },
      output: TEXT_SUMMARY_OUTPUT,
      async execute(args) {
        if (args.action === 'status') {
          const [ops, wfs, cands] = await Promise.all([
            loadAllOps(wfRoot),
            loadAllWorkflows(wfRoot),
            loadAllWorkflowCandidates(wfRoot),
          ]);
          return {
            summary: `Workflow Store Status: ${ops.length} Basic Ops, ${wfs.length} Workflow Spines, ${cands.length} Staged Candidates.`,
            opsCount: ops.length,
            workflowsCount: wfs.length,
            candidatesCount: cands.length,
          };
        }
        if (args.action === 'list_candidates') {
          const cands = await loadAllWorkflowCandidates(wfRoot);
          return {
            summary:
              cands.length === 0
                ? 'No staged workflow candidates.'
                : cands.map((c) => `- \`${c.id}\` (${c.kind}): ${c.title}`).join('\n'),
            candidates: cands,
          };
        }
        if (args.action === 'approve_candidate') {
          const res = await approveWorkflowCandidate(args.id, wfRoot);
          return {
            summary: `Approved candidate \`${res.id}\` -> ${res.targetPath}`,
            ...res,
          };
        }
        if (args.action === 'evolve') {
          const res = await evolveFromTrajectory(
            {
              sessionId: args.session_id || 'default-session',
              zstdFilePath: args.zstd_file_path,
              diagJsonPath: args.diag_json_path,
            },
            { wfRoot, tacitRoot },
          );
          return {
            summary: `Evolved from trajectory (${res.sessionId}): ${res.stagedWorkflowCandidates.length} workflow candidate(s), ${res.stagedTacitCandidates.length} tacit anti-route candidate(s), ${res.unfulfilledCheckpoints.length} unfulfilled checkpoint(s).`,
            ...res,
          };
        }
        throw new Error(`Unsupported action: ${args.action}`);
      },
    }),
  );

  return disposers;
}
