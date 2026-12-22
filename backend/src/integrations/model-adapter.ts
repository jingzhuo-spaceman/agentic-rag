import {
  codexAgentDecision,
  codexAnswer,
  codexConversationTitle,
  codexPlanTurn,
  openRouterModel,
} from './models.ts';

export type AnswerTextSink = (text: string) => void;
export type ModelAdapter = {
  provider: string;
  model: string;
  answer: typeof codexAnswer;
  agentDecision: typeof codexAgentDecision;
  agentPlanner: typeof codexPlanTurn;
  conversationTitle: typeof codexConversationTitle;
};

export function createModelAdapter(options: {
  provider: string;
  model: string;
  apiKey?: string;
}): ModelAdapter | undefined {
  if (options.provider === 'off') return undefined;
  if (options.provider === 'codex') {
    return { provider: 'codex', model: options.model || 'codex', answer: codexAnswer,
      agentDecision: codexAgentDecision, agentPlanner: codexPlanTurn, conversationTitle: codexConversationTitle };
  }
  if (options.provider === 'openrouter') {
    if (!options.apiKey) throw new Error('LLM_PROVIDER=openrouter requires OPENROUTER_API_KEY');
    const model = openRouterModel({ apiKey: options.apiKey, model: options.model });
    return { provider: 'openrouter', model: options.model,
      answer: model.answer, agentDecision: model.decision, agentPlanner: model.plan, conversationTitle: model.title };
  }
  throw new Error(`Unsupported LLM_PROVIDER: ${options.provider}`);
}

export type ModelAdapterOverrides = Partial<Pick<ModelAdapter, 'answer' | 'agentDecision' | 'agentPlanner' | 'conversationTitle'>>;

export function withOverrides(adapter: ModelAdapter | undefined, overrides: ModelAdapterOverrides): ModelAdapter | undefined {
  if (!adapter && !Object.keys(overrides).length) return undefined;
  const base = adapter ?? { provider: 'custom', model: 'custom', answer: codexAnswer,
    agentDecision: codexAgentDecision, agentPlanner: codexPlanTurn, conversationTitle: codexConversationTitle };
  return { ...base, ...overrides };
}

