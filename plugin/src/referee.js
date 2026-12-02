import {
  DEFAULT_WORKFLOW_ROOT,
  DEFAULT_TACIT_ROOT,
  loadBlackboard,
  saveBlackboard,
  loadAllOps,
  queryMatchingTacitPolicies,
} from './store.js';

export function createSessionRefereeState() {
  return {
    stepCount: 0,
    stepsSinceCheckpoint: 0,
    lastNudgedAtStep: -1,
    pendingWarnings: [],
    warningHistory: [],
    executedTools: [],
  };
}

function serializeArgsText(args) {
  if (!args || typeof args !== 'object') return '';
  try {
    return JSON.stringify(args);
  } catch {
    return '';
  }
}

export async function observeToolExecution(state, event, options = {}) {
  const wfRoot = options.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const tacitRoot = options.tacitRoot || DEFAULT_TACIT_ROOT;
  const toolName = String(event?.toolName || '');
  const args = event?.args || {};
  const sessionId = event?.sessionId || 'default-session';

  state.stepCount += 1;
  state.executedTools.push(toolName);

  // Reset step lease when workflow_blackboard or workflow_plan_wave is called
  if (toolName === 'workflow_blackboard' || toolName === 'workflow_plan_wave') {
    state.stepsSinceCheckpoint = 0;
    state.pendingWarnings = [];
    return { state, warnings: [] };
  }

  state.stepsSinceCheckpoint += 1;
  const argsText = serializeArgsText(args);
  const newWarnings = [];

  const [blackboard, ops] = await Promise.all([
    loadBlackboard(sessionId, wfRoot),
    loadAllOps(wfRoot),
  ]);
  const opById = new Map(ops.map((o) => [o.id, o]));

  if (blackboard && blackboard.activeOp) {
    blackboard.activeOp.stepsUsed = (blackboard.activeOp.stepsUsed || 0) + 1;
    await saveBlackboard(sessionId, blackboard, wfRoot);

    // Generic JAZ-style precondition teaching-error check across pending checkpoints
    const completedSet = new Set(blackboard.completedOpIds || []);
    for (const cp of blackboard.checkpoints || []) {
      if (cp.status === 'completed' || completedSet.has(cp.opId)) continue;
      const opDef = opById.get(cp.opId);
      if (!opDef) continue;

      const missingReqs = (opDef.requires || []).filter(
        (req) =>
          !blackboard.artifacts?.[req] &&
          !(blackboard.checkpoints || []).some(
            (prev) =>
              (prev.status === 'completed' || completedSet.has(prev.opId)) &&
              (prev.produces || []).includes(req),
          ),
      );
      if (missingReqs.length === 0) continue;

      // Detect if the agent is prematurely executing this downstream op's action signature
      const patternStr =
        opDef.action_signature ||
        (opDef.id.includes('profile-memory')
          ? 'smaps_rollup|smaps|showmap|dumpsys\\s+meminfo'
          : '');
      if (!patternStr) continue;

      const actionRegex = new RegExp(patternStr, 'i');
      if (!actionRegex.test(argsText)) continue;

      for (const missingReq of missingReqs) {
        const prereqOp = ops.find((o) => (o.produces || []).includes(missingReq));
        const prereqOpId = prereqOp?.id || `produce-${missingReq}`;
        const skillsList = (prereqOp?.backing_skills || []).join(', ') || 'native';
        const reqList = (prereqOp?.requires || []).join(', ') || 'none';
        newWarnings.push({
          kind: 'missing_checkpoint',
          opId: prereqOpId,
          message:
            `Precondition Violation (Teaching Signal): \`${opDef.id}\` was invoked before recording required checkpoint artifact \`${missingReq}\`. ` +
            `Recovery Recipe: execute Basic Op \`${prereqOpId}\` first (load skill: \`${skillsList}\`, requires: \`${reqList}\` -> produces: \`${missingReq}\`), then call \`workflow_blackboard(action="record", completed_op_id="${prereqOpId}", new_artifacts={"${missingReq}": ...})\`.`,
        });
      }
    }
  }

  // Check Tacit Knowledge anti-routes against current tool + args
  const matchingPolicies = await queryMatchingTacitPolicies(
    {
      text: argsText,
      tools: [toolName],
    },
    tacitRoot,
  );

  for (const policy of matchingPolicies) {
    // Only trigger when a keyword from the policy actually matched inside argsText
    const kwMatched = (policy.triggers?.keywords || []).some(
      (kw) => kw && argsText.toLowerCase().includes(String(kw).toLowerCase()),
    );
    if (!kwMatched) continue;

    const preferText = [
      policy.recommended_op || '',
      ...(policy.guidance?.prefer || []),
      ...(policy.behavioral_effect?.prefer || []),
    ]
      .join(' ')
      .toLowerCase();
    const matchedOp =
      ops.find((o) => preferText.includes(o.id.toLowerCase())) ||
      ops.find((o) =>
        (o.backing_skills || []).some((sk) => preferText.includes(sk.toLowerCase())),
      ) ||
      ops.find((o) => policy.id.toLowerCase().includes(o.domain?.toLowerCase() || '___')) ||
      ops[0];
    const recommendedOp = matchedOp?.id || 'workflow_plan_wave';
    const recOpObj = opById.get(recommendedOp);
    const recSkills = (recOpObj?.backing_skills || []).join(', ') || 'native';

    newWarnings.push({
      kind: 'anti_route',
      policyId: policy.id,
      recommendedOp,
      message:
        `Anti-Route Triggered [\`${policy.id}\`]: ${policy.guidance?.summary || policy.title}. ` +
        `Recovery Recipe: switch to Basic Op \`${recommendedOp}\` (backing skills: \`${recSkills}\`).`,
    });
  }

  state.pendingWarnings.push(...newWarnings);
  state.warningHistory.push(...newWarnings);
  return { state, warnings: newWarnings };
}

export async function evaluateRefereeNudge(state, sessionId = 'default-session', options = {}) {
  const wfRoot = options.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const [blackboard, ops] = await Promise.all([
    loadBlackboard(sessionId, wfRoot),
    loadAllOps(wfRoot),
  ]);
  const opById = new Map(ops.map((o) => [o.id, o]));

  const lines = [];

  // 1. Drain any pending warnings (anti-route or missing precondition checkpoint)
  if (state.pendingWarnings.length > 0) {
    for (const w of state.pendingWarnings) {
      lines.push(`- ${w.message}`);
    }
    state.pendingWarnings = [];
  }

  // 2. Check activeOp step lease expiration
  if (blackboard && blackboard.activeOp) {
    const { opId, stepsUsed = 0, maxSteps = 8 } = blackboard.activeOp;
    const dueForLeaseNudge =
      stepsUsed >= maxSteps &&
      (state.lastNudgedAtStep < 0 || state.stepCount - state.lastNudgedAtStep >= maxSteps);

    if (dueForLeaseNudge) {
      const opDef = opById.get(opId);
      const skills = (opDef?.backing_skills || []).join(', ') || 'none';
      const produces = (opDef?.produces || []).join(', ');
      lines.push(
        `- Step Lease Pullback: Active Basic Op \`${opId}\` has exceeded its step lease (${stepsUsed}/${maxSteps} steps) without recording checkpoint artifact(s) [\`${produces}\`]. ` +
          `Recovery Recipe: (a) if \`${opId}\` is already complete, call \`workflow_blackboard(action="record", completed_op_id="${opId}")\`; (b) if blocked on tactical commands, load backing skill(s) [\`${skills}\`] or call \`workflow_blackboard(action="log_gap", gap_reason="...")\` to reroute.`,
      );
    }
  }

  if (lines.length === 0) {
    return { shouldInject: false, text: '' };
  }

  state.lastNudgedAtStep = state.stepCount;
  const text = [
    '<workflow-referee-nudge>',
    'WORKFLOW REFEREE TEACHING SIGNAL:',
    ...lines,
    '</workflow-referee-nudge>',
  ].join('\n');

  return { shouldInject: true, text };
}
