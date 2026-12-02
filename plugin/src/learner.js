import {
  DEFAULT_WORKFLOW_ROOT,
  DEFAULT_TACIT_ROOT,
  saveWorkflowCandidate,
  loadBlackboard,
} from './store.js';
import { mineDiagSessions, mineSessionJsonlZstd } from '../../scripts/mine-workflows.mjs';

const NEGATIVE_ANTI_ROUTE_PATTERN =
  /\b(don't|do not|never|avoid|prohibit|instead of|stop using)\b|不要|禁止|别用|切勿/i;
const WORKFLOW_SPINE_PATTERN =
  /\b(workflow rule|first\b.*\bthen\b|step 1\b|pipeline|before profiling)\b|先.*再.*然后|流程规则/i;

export async function autoStageFromTurn(input = {}, options = {}) {
  const wfRoot = options.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const tacitRoot = options.tacitRoot || DEFAULT_TACIT_ROOT;
  const userText = String(input.userText || '').trim();
  const staged = [];

  if (!userText || userText.length < 15) {
    return staged;
  }

  // 1. Negative correction / anti-route -> stage directly into @local/dsh-tacit-knowledge candidates
  if (NEGATIVE_ANTI_ROUTE_PATTERN.test(userText)) {
    const stopWords = new Set([
      'dont',
      'never',
      'avoid',
      'prohibit',
      'instead',
      'always',
      'before',
      'after',
      'check',
      'first',
      'push',
      'read',
      'from',
      'with',
      'that',
      'this',
      'device',
    ]);
    const keywords = [
      ...new Set(
        (userText.toLowerCase().match(/[a-z0-9][a-z0-9._-]{3,30}/g) || []).filter(
          (w) => !stopWords.has(w),
        ),
      ),
    ].slice(0, 6);
    const receipt = await saveWorkflowCandidate(
      {
        kind: 'anti_route',
        title: userText.slice(0, 80),
        domain: 'agent-workflow',
        summary: userText,
        prohibit: [userText],
        prefer: [],
        keywords,
        source_type: 'operator_turn_correction',
      },
      wfRoot,
      tacitRoot,
    );
    staged.push(receipt);
    return staged;
  }

  // 2. Positive multi-step workflow ordering -> stage into workflow candidates
  if (WORKFLOW_SPINE_PATTERN.test(userText)) {
    const receipt = await saveWorkflowCandidate(
      {
        kind: 'workflow_spine',
        title: userText.slice(0, 80),
        description: userText,
        source_session: input.sessionId || 'live-turn',
        checkpoints: [],
      },
      wfRoot,
      tacitRoot,
    );
    staged.push(receipt);
  }

  return staged;
}

/**
 * JAZ-style Continual Self-Improvement (arXiv:2609.26891 Section 4.2):
 * Programmatically inspects a session's interaction trajectory (`__history__` / `session.v4.jsonl.zstd`),
 * cross-session skill chains, and Blackboard checkpoints to synthesize:
 *  - Tacit anti-route candidates from high-step detour clusters
 *  - Workflow spine / Basic Op candidates from recurring skill chains or unfulfilled Blackboard checkpoints
 */
export async function evolveFromTrajectory(input = {}, options = {}) {
  const wfRoot = options.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const tacitRoot = options.tacitRoot || DEFAULT_TACIT_ROOT;
  const sessionId = input.sessionId || 'default-session';

  const stagedWorkflowCandidates = [];
  const stagedTacitCandidates = [];
  const unfulfilledCheckpoints = [];

  // 1. Inspect session Blackboard for unfulfilled checkpoints or logged gaps
  const blackboard = await loadBlackboard(sessionId, wfRoot);
  if (blackboard) {
    for (const cp of blackboard.checkpoints || []) {
      if (cp.status !== 'completed') {
        unfulfilledCheckpoints.push(cp.opId);
      }
    }
  }

  // 2. Inspect raw session trajectory (`__history__` / JSONL.zstd) for detour clusters
  if (input.zstdFilePath) {
    const trace = await mineSessionJsonlZstd(input.zstdFilePath);
    for (const detour of trace.detourClusters || []) {
      const receipt = await saveWorkflowCandidate(
        {
          id: `cand-evolve-${detour.kind}`,
          kind: 'anti_route',
          title: `Avoid ${detour.kind} (${detour.stepCount} steps in ${trace.sessionId})`,
          domain: 'agent-workflow',
          summary: detour.suggestedAntiRoute,
          prohibit: detour.sampleCommands.slice(0, 2),
          prefer: [detour.suggestedAntiRoute],
          keywords: [detour.kind.split('-')[0]],
          source_type: 'jaz_trajectory_evolution',
        },
        wfRoot,
        tacitRoot,
      );
      stagedTacitCandidates.push(receipt);
    }
  }

  // 3. Inspect cross-session skill trajectories to synthesize reusable workflow spines
  if (input.diagJsonPath) {
    const diag = await mineDiagSessions(input.diagJsonPath);
    for (const chainEntry of diag.skillChains.slice(0, 3)) {
      const id = `wf-cand-evolved-${chainEntry.chain.slice(0, 2).join('-')}`.slice(0, 60);
      const receipt = await saveWorkflowCandidate(
        {
          id,
          kind: 'workflow_spine',
          title: `Evolved Spine: ${chainEntry.chain.join(' -> ')}`,
          description: `Synthesized from ${chainEntry.count} historical session(s): ${chainEntry.sessions.join(', ')}`,
          checkpoints: chainEntry.chain.map((sk, idx) => ({
            step: idx + 1,
            skill: sk,
          })),
        },
        wfRoot,
        tacitRoot,
      );
      stagedWorkflowCandidates.push(receipt);
    }
  }

  return {
    sessionId,
    stagedWorkflowCandidates,
    stagedTacitCandidates,
    unfulfilledCheckpoints,
  };
}
