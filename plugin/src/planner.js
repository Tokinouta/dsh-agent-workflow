import {
  DEFAULT_WORKFLOW_ROOT,
  DEFAULT_TACIT_ROOT,
  loadWorldMap,
  loadAllOps,
  loadAllWorkflows,
  loadBlackboard,
  saveBlackboard,
  queryMatchingTacitPolicies,
  normalizeArtifactType,
} from './store.js';

function normalizeKnownArtifacts(rawKnown, worldMap) {
  const normalized = {};
  const unmapped = [];
  if (!rawKnown) return { normalized, unmapped };

  if (Array.isArray(rawKnown)) {
    for (const item of rawKnown) {
      const canon = normalizeArtifactType(item, worldMap);
      if (worldMap?.artifact_types?.[canon]) {
        normalized[canon] = 'provided';
      } else if (canon) {
        unmapped.push(canon);
      }
    }
    return { normalized, unmapped };
  }

  if (typeof rawKnown === 'object') {
    for (const [key, val] of Object.entries(rawKnown)) {
      const canon = normalizeArtifactType(key, worldMap);
      if (worldMap?.artifact_types?.[canon]) {
        normalized[canon] = val;
      } else if (canon) {
        unmapped.push(canon);
        normalized[canon] = val;
      }
    }
  }
  return { normalized, unmapped };
}

function normalizeTargetList(rawTargets, worldMap) {
  const targets = [];
  const unmapped = [];
  for (const raw of rawTargets || []) {
    const canon = normalizeArtifactType(raw, worldMap);
    if (worldMap?.artifact_types?.[canon]) {
      if (!targets.includes(canon)) targets.push(canon);
    } else if (canon) {
      unmapped.push(canon);
    }
  }
  return { targets, unmapped };
}

function scoreWorkflowSpine(spine, taskDescription, knownSet, targetSet) {
  let score = 0;
  const textLower = String(taskDescription || '').toLowerCase();

  for (const kw of spine.trigger_keywords || []) {
    if (kw && textLower.includes(String(kw).toLowerCase())) {
      score += 3;
    }
  }

  const initArts = spine.initial_artifacts || [];
  let matchedInit = 0;
  for (const art of initArts) {
    if (knownSet.has(art)) {
      matchedInit += 1;
      score += 4;
    }
  }

  if (initArts.length > 0 && matchedInit === initArts.length) {
    score += 4;
  }

  for (const t of spine.target_artifacts || []) {
    if (targetSet.has(t)) {
      score += 4;
    }
  }

  return score;
}

function forwardChainOps(ops, initialKnownSet, targetArtifacts) {
  const opById = new Map(ops.map((o) => [o.id, o]));
  const available = new Set(initialKnownSet);
  const selectedIds = [];
  const targets = new Set(targetArtifacts);

  // Iteratively pick ops whose requirements are satisfied and that advance toward targets
  let progress = true;
  let guard = 0;
  while (progress && guard < 30) {
    guard += 1;
    progress = false;

    const allTargetsMet =
      targets.size > 0 && [...targets].every((t) => available.has(t));
    if (allTargetsMet) break;

    // Prefer ops that directly produce an unmet target and whose requires are met
    let candidate = ops.find(
      (op) =>
        !selectedIds.includes(op.id) &&
        (op.requires || []).every((r) => available.has(r)) &&
        (op.produces || []).some((p) => targets.has(p) && !available.has(p)),
    );

    if (!candidate) {
      // Otherwise pick an op whose requires are met and produces a new artifact needed by a downstream op
      candidate = ops.find(
        (op) =>
          !selectedIds.includes(op.id) &&
          (op.requires || []).every((r) => available.has(r)) &&
          (op.produces || []).some((p) => !available.has(p)),
      );
    }

    if (candidate) {
      selectedIds.push(candidate.id);
      for (const p of candidate.produces || []) {
        available.add(p);
      }
      progress = true;
    }
  }

  // Generic precondition splicing: for any selected op whose required artifact is not yet in
  // knownArtifactsMap, splice the producer op ahead of it if all of that producer's inputs are available.
  for (let i = 0; i < selectedIds.length; i += 1) {
    const op = opById.get(selectedIds[i]);
    if (!op) continue;
    for (const req of op.requires || []) {
      const producer = ops.find(
        (cand) =>
          cand.id !== op.id &&
          !selectedIds.includes(cand.id) &&
          (cand.produces || []).includes(req),
      );
      if (producer) {
        selectedIds.splice(i, 0, producer.id);
        i += 1;
      }
    }
  }

  return selectedIds.map((id) => opById.get(id)).filter(Boolean);
}

function buildCheckpoints(plannedOps, knownArtifactsMap, completedOpIds = new Set()) {
  const knownSet = new Set(Object.keys(knownArtifactsMap || {}));
  return plannedOps.map((op, idx) => {
    const isCompleted = completedOpIds.has(op.id);
    if (isCompleted) {
      for (const p of op.produces || []) knownSet.add(p);
    }
    const reqsMet = (op.requires || []).every((r) => knownSet.has(r));
    const status = isCompleted ? 'completed' : reqsMet ? 'ready' : 'pending';
    const primarySkill = Array.isArray(op.backing_skills) && op.backing_skills.length > 0
      ? op.backing_skills[0]
      : null;
    const precondText = Array.isArray(op.preconditions) ? op.preconditions.join('; ') : '';
    return {
      step: idx + 1,
      opId: op.id,
      title: op.title || op.id,
      skill: primarySkill,
      backingSkills: op.backing_skills || [],
      backingTools: op.backing_tools || [],
      execution: op.execution || 'main_loop',
      requires: op.requires || [],
      produces: op.produces || [],
      maxSteps: op.max_steps || 8,
      status,
      procedure_hint: precondText,
    };
  });
}

export async function planWorkflow(input = {}, options = {}) {
  const wfRoot = options.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const tacitRoot = options.tacitRoot || DEFAULT_TACIT_ROOT;

  const [worldMap, ops, workflows] = await Promise.all([
    loadWorldMap(wfRoot),
    loadAllOps(wfRoot),
    loadAllWorkflows(wfRoot),
  ]);

  const opById = new Map(ops.map((o) => [o.id, o]));
  const { normalized: knownMap, unmapped: unmappedKnown } = normalizeKnownArtifacts(
    input.knownArtifacts,
    worldMap,
  );
  const { targets: explicitTargets, unmapped: unmappedTargets } = normalizeTargetList(
    input.targetArtifacts,
    worldMap,
  );
  const unmappedArtifacts = [...new Set([...unmappedKnown, ...unmappedTargets])];

  const knownSet = new Set(Object.keys(knownMap));
  const targetSet = new Set(explicitTargets);

  // Match against saved Workflow Spines unless explicit targets diverge from spine targets
  let bestSpine = null;
  let bestScore = 0;
  for (const wf of workflows) {
    const s = scoreWorkflowSpine(wf, input.taskDescription, knownSet, targetSet);
    if (s > bestScore) {
      bestScore = s;
      bestSpine = wf;
    }
  }

  // Only commit to a saved spine when score >= 7 and (if explicit targets were given) the spine covers them
  const spineCoversTargets =
    bestSpine &&
    (targetSet.size === 0 ||
      [...targetSet].every((t) =>
        (bestSpine.target_artifacts || []).includes(t) ||
        (bestSpine.checkpoints || []).some((c) => c.required_artifact === t),
      ));

  let matchedSpine = bestScore >= 7 && spineCoversTargets ? bestSpine : null;
  let plannedOps = [];

  if (matchedSpine) {
    const spineOpIds = (matchedSpine.checkpoints || []).map((c) => c.op_id || c.op);
    plannedOps = spineOpIds.map((id) => opById.get(id)).filter(Boolean);
  } else {
    matchedSpine = null;
    plannedOps = forwardChainOps(ops, knownSet, explicitTargets);
  }

  const checkpoints = buildCheckpoints(plannedOps, knownMap, new Set());
  const firstOpen = checkpoints.find((c) => c.status !== 'completed') || null;
  const activeOp = firstOpen
    ? {
        opId: firstOpen.opId,
        title: firstOpen.title,
        skill: firstOpen.skill,
        startedAtStep: 0,
        stepsUsed: 0,
        maxSteps: firstOpen.maxSteps || 8,
      }
    : null;

  // Query Tacit Knowledge for matching anti-route policies
  const plannedSkills = plannedOps.flatMap((o) => o.backing_skills || []);
  const plannedTools = plannedOps.flatMap((o) => o.backing_tools || []);
  const tacitTextSignal = [
    input.taskDescription || '',
    ...plannedOps.map((o) => `${o.id} ${o.title} ${(o.preconditions || []).join(' ')}`),
  ].join(' ');

  const matchingTacitPolicies = await queryMatchingTacitPolicies(
    {
      text: tacitTextSignal,
      tools: plannedTools,
      skills: plannedSkills,
      artifacts: [...knownSet],
    },
    tacitRoot,
  );

  const sessionId = input.sessionId || 'default-session';
  const blackboard = await saveBlackboard(
    sessionId,
    {
      sessionId,
      goal: input.taskDescription || '',
      matchedSpineId: matchedSpine ? matchedSpine.id : null,
      artifacts: knownMap,
      targetArtifacts: explicitTargets.length > 0
        ? explicitTargets
        : matchedSpine?.target_artifacts || [],
      completedOpIds: [],
      checkpoints,
      activeOp,
      gaps: [],
    },
    wfRoot,
  );

  return {
    matchedSpine,
    plannedOps,
    checkpoints,
    activeOp,
    matchingTacitPolicies,
    unmappedArtifacts,
    blackboard,
  };
}

export async function recordBlackboardProgress(input = {}, options = {}) {
  const wfRoot = options.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const sessionId = input.sessionId || 'default-session';
  const [worldMap, ops, existing] = await Promise.all([
    loadWorldMap(wfRoot),
    loadAllOps(wfRoot),
    loadBlackboard(sessionId, wfRoot),
  ]);

  if (!existing) {
    throw new Error(`No active Blackboard found for session: ${sessionId}`);
  }

  const opById = new Map(ops.map((o) => [o.id, o]));
  const { normalized: addedArtifacts } = normalizeKnownArtifacts(input.newArtifacts, worldMap);
  const mergedArtifacts = { ...(existing.artifacts || {}), ...addedArtifacts };
  const completedSet = new Set(existing.completedOpIds || []);

  if (input.completedOpId) {
    completedSet.add(input.completedOpId);
    const completedOp = opById.get(input.completedOpId);
    if (completedOp) {
      for (const prod of completedOp.produces || []) {
        if (!(prod in mergedArtifacts)) {
          mergedArtifacts[prod] = `produced_by:${input.completedOpId}`;
        }
      }
    }
  }

  // Reconstruct current planned op sequence and dynamically splice missing preconditions
  const currentOpIds = (existing.checkpoints || []).map((c) => c.opId);
  const splicedOps = [];

  // Generic dynamic precondition splicing: for any pending op in currentOpIds whose required
  // artifact is missing from mergedArtifacts, splice the producer op ahead of it when all of the
  // producer's required inputs are now present in mergedArtifacts.
  for (let i = 0; i < currentOpIds.length; i += 1) {
    const opId = currentOpIds[i];
    if (completedSet.has(opId)) continue;
    const op = opById.get(opId);
    if (!op) continue;
    for (const req of op.requires || []) {
      if (mergedArtifacts[req]) continue;
      const producer = ops.find(
        (cand) =>
          cand.id !== opId &&
          !currentOpIds.includes(cand.id) &&
          !completedSet.has(cand.id) &&
          (cand.produces || []).includes(req) &&
          (cand.requires || []).every((r) => Boolean(mergedArtifacts[r])),
      );
      if (producer) {
        currentOpIds.splice(i, 0, producer.id);
        splicedOps.push(producer.id);
        i += 1;
      }
    }
  }

  const plannedOps = currentOpIds.map((id) => opById.get(id)).filter(Boolean);
  const checkpoints = buildCheckpoints(plannedOps, mergedArtifacts, completedSet);
  const nextCheckpoint = checkpoints.find((c) => c.status !== 'completed') || null;
  const nextActiveOp = nextCheckpoint
    ? {
        opId: nextCheckpoint.opId,
        title: nextCheckpoint.title,
        skill: nextCheckpoint.skill,
        startedAtStep: input.stepCount || 0,
        stepsUsed: 0,
        maxSteps: nextCheckpoint.maxSteps || 8,
      }
    : null;

  const targetArtifacts = existing.targetArtifacts || [];
  const allTargetsMet =
    targetArtifacts.length > 0
      ? targetArtifacts.every((t) => Boolean(mergedArtifacts[t]))
      : nextActiveOp === null;

  const updatedBlackboard = await saveBlackboard(
    sessionId,
    {
      ...existing,
      artifacts: mergedArtifacts,
      completedOpIds: [...completedSet],
      checkpoints,
      activeOp: nextActiveOp,
    },
    wfRoot,
  );

  return {
    blackboard: updatedBlackboard,
    splicedOps,
    nextActiveOp,
    allTargetsMet,
  };
}

export async function renderWorldMapPromptSection(options = {}) {
  const wfRoot = options.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const [worldMap, ops, workflows] = await Promise.all([
    loadWorldMap(wfRoot),
    loadAllOps(wfRoot),
    loadAllWorkflows(wfRoot),
  ]);

  const artifactNames = Object.keys(worldMap.artifact_types || {});
  const spineLines = workflows.map(
    (w) =>
      `- \`${w.id}\`: ${w.title} (checkpoints: ${(w.checkpoints || []).map((c) => c.op_id || c.op).join(' -> ')})`,
  );
  const opLines = ops.map(
    (o) =>
      `- \`${o.id}\` [${(o.requires || []).join(', ')} -> ${(o.produces || []).join(', ')}] (skills: ${(o.backing_skills || []).join(', ') || 'native'})`,
  );

  return [
    '## AGENT WORKFLOW CONSTITUTION & WORLD MAP',
    'For complex multi-step engineering tasks spanning 2+ domains or tools:',
    '1. Call `workflow_plan_wave` first to commit to a Workflow Spine or synthesize a checkpoint chain on the Blackboard.',
    '2. Execute each Basic Op in the single main agent loop by loading its `backing_skills` with `skill` and calling `workflow_blackboard(action="record")` after producing each checkpoint artifact.',
    '3. Respect step leases and Referee teaching signals; negative anti-routes are enforced via Tacit Knowledge.',
    '',
    '### Saved Workflow Spines',
    ...spineLines,
    '',
    `### Typed Basic Ops (${ops.length} ops across ${artifactNames.length} Artifact Types)`,
    ...opLines,
  ].join('\n');
}
