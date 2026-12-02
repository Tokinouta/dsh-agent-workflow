import { randomUUID } from 'node:crypto';
import {
  DEFAULT_WORKFLOW_ROOT,
  DEFAULT_TACIT_ROOT,
  seedWorkflowStore,
  resolveDshModule,
} from './src/store.js';
import { renderWorldMapPromptSection } from './src/planner.js';
import { registerWorkflowTools } from './src/tools.js';
import {
  createSessionRefereeState,
  observeToolExecution,
  evaluateRefereeNudge,
} from './src/referee.js';
import { autoStageFromTurn } from './src/learner.js';

export const name = 'dsh-agent-workflow';
export const inject = ['tools', 'systemPrompt'];

const createUserMessage = resolveDshModule('@deepseek-ai/dsh-llm')?.createUserMessage;

function makeUserMessage(text) {
  if (typeof createUserMessage === 'function') {
    const msg = createUserMessage(text);
    if (!msg.id) msg.id = randomUUID();
    return msg;
  }
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
  };
}

function extractLatestUserText(messages = []) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m?.role !== 'user') continue;
    const text = Array.isArray(m.content)
      ? m.content
          .filter((p) => p?.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n')
      : typeof m.content === 'string'
        ? m.content
        : '';
    if (text && !text.includes('<workflow-referee-nudge>') && !text.includes('<tacit-context-packet>')) {
      return text;
    }
  }
  return '';
}

export function apply(ctx, config = {}) {
  const wfRoot = config.wfRoot || DEFAULT_WORKFLOW_ROOT;
  const tacitRoot = config.tacitRoot || DEFAULT_TACIT_ROOT;

  let cachedPromptSection =
    '## WORKFLOW DECOMPOSITION & WORLD MAP\nCall `workflow_plan_wave` on complex multi-step tasks.';

  // Seed store and refresh cached prompt section asynchronously
  seedWorkflowStore(wfRoot, tacitRoot)
    .then(() => renderWorldMapPromptSection(wfRoot))
    .then((text) => {
      cachedPromptSection = text;
    })
    .catch(() => {});

  // 1. Register system prompt section at order 158 (right after tacit:constitution at 155)
  if (ctx?.systemPrompt?.section) {
    ctx.systemPrompt.section({
      id: 'workflow:world-map',
      order: 158,
      render: () => cachedPromptSection,
    });
  }

  // 2. Register the 4 workflow_* tools
  registerWorkflowTools(ctx, { wfRoot, tacitRoot });

  // 3. Attach per-agent Referee & Learner hooks
  const attachedAgents = new WeakSet();

  function attachAgentHooks(agent) {
    if (!agent?.ctx?.on || attachedAgents.has(agent)) return;
    attachedAgents.add(agent);

    const refereeState = createSessionRefereeState();
    const sessionId = agent.sessionId || agent.id || 'default-session';

    agent.ctx.on('tools/pre-execute', async (event) => {
      await observeToolExecution(
        refereeState,
        {
          toolName: event?.toolName || event?.name,
          args: event?.args || event?.input || {},
          sessionId,
        },
        { wfRoot, tacitRoot },
      );
    });

    agent.ctx.on(
      'agent/pre-step',
      async (event) => {
        const decision = event?.decision;
        if (!decision || !Array.isArray(decision.messages)) return;

        const nudge = await evaluateRefereeNudge(refereeState, sessionId, { wfRoot });
        if (!nudge.shouldInject || !nudge.text) return;

        const msg = makeUserMessage(nudge.text);
        const lastIdx = decision.messages.length - 1;
        if (lastIdx >= 0 && decision.messages[lastIdx]?.role === 'user') {
          decision.messages.splice(lastIdx, 0, msg);
        } else {
          decision.messages.push(msg);
        }
      },
      { prepend: true },
    );

    agent.ctx.on('agent/turn-stopping', async (event) => {
      const messages = event?.messages || agent?.messages || [];
      const userText = extractLatestUserText(messages);
      if (userText) {
        await autoStageFromTurn({ userText, sessionId }, { wfRoot, tacitRoot });
      }
    });
  }

  if (ctx?.on) {
    ctx.on('agent/created', ({ agent }) => attachAgentHooks(agent));
  }
}

export default { name, inject, apply };
