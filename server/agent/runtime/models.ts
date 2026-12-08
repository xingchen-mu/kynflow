import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  type Api,
  type ApiKeyAuth,
  type Model,
  type Models,
  type Provider,
  clampThinkingLevel,
  createProvider,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { type Vars, msg } from '../../../shared/i18n.ts';
import type { AgentStatus, ApprovalMode } from '../../../shared/types.ts';
import { t } from '../../i18n.ts';
import { parseEnvBool, type SettingsStore } from '../../settings.ts';
import type { CanvasTool } from '../tools/types.ts';
import { compactThreshold } from './messages.ts';
import { type AgentHubOptions, COMPACT_AT, CUSTOM_CONTEXT, DEFAULT_MODEL, type Session, THINKING } from './types.ts';

/**
 * AGENT_BASE_URL: any OpenAI-compatible endpoint (豆包、百炼、Ollama、vLLM…), with AGENT_MODEL naming the model there.
 * pi-ai trims each request's max tokens to what the context window leaves, so the window has to be the server's real one.
 */
function customProvider(
  baseUrl: string,
  modelId: string,
  apiKey: string | undefined,
  opts: { vision: boolean; reasoning: boolean; contextWindow?: number },
  providerId = 'custom',
): Provider {
  const model: Model<'openai-completions'> = {
    id: modelId,
    name: modelId,
    api: 'openai-completions',
    provider: providerId,
    baseUrl,
    reasoning: opts.reasoning,
    input: opts.vision ? ['text', 'image'] : ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: opts.contextWindow ?? CUSTOM_CONTEXT,
    // Thinking shares the output budget with the answer.
    maxTokens: opts.reasoning ? 32_768 : 8192,
  };
  return createProvider({
    id: providerId,
    name: modelId,
    baseUrl,
    auth: {
      apiKey: {
        name: 'API key',
        resolve: async ({ signal }) => {
          signal.throwIfAborted();
          return apiKey ? { auth: { apiKey }, source: 'settings' } : undefined;
        },
      } satisfies ApiKeyAuth,
    },
    models: [model],
    api: openAICompletionsApi(),
  });
}

export class ModelRuntime {
  private state!: Omit<AgentStatus, 'reason'> & { issue?: [string, Vars?] };
  models: Models;
  model?: Model<Api>;
  private auxModel?: Model<Api>;
  private auxVision = false;
  private auxReady = false;
  thinking!: ThinkingLevel;
  vision = false;
  approvalMode: ApprovalMode = 'risky';
  /** Context size (tokens of the last request) at which the early conversation is condensed. */
  compactAt = COMPACT_AT;
  clearAt = Math.floor(COMPACT_AT / 2);

  constructor(
    private readonly opts: AgentHubOptions,
    private readonly settings?: SettingsStore,
  ) {
    this.models = opts.models ?? builtinModels();
    this.configure();
    this.setModelState();
  }

  /** Whether the assistant can run, with the reason in the server's current language. */
  get status(): AgentStatus {
    const { issue, ...rest } = this.state;
    return { ...rest, ...(issue ? { reason: t(issue[0], issue[1]) } : {}) };
  }

  get modelName(): string {
    return this.state.model;
  }

  get criticModel(): Model<Api> | undefined {
    return this.auxModel && this.auxReady && this.auxVision ? this.auxModel : this.vision ? this.model : undefined;
  }

  get canCritique(): boolean {
    return Boolean(this.criticModel);
  }

  get summaryModel(): Model<Api> | undefined {
    return this.auxModel && this.auxReady ? this.auxModel : this.model;
  }

  toolAllowed(tool: CanvasTool): boolean {
    if (!tool.vision) return true;
    if (tool.name === 'visual_critic') return this.canCritique;
    return this.vision;
  }

  configure() {
    const cfg = this.settings?.agentConfig() ?? {
      model: this.opts.model ?? (process.env.AGENT_MODEL?.trim() || DEFAULT_MODEL),
      baseUrl: process.env.AGENT_BASE_URL?.trim() || undefined,
      apiKey: process.env.AGENT_API_KEY?.trim() || undefined,
      vision: parseEnvBool(process.env.AGENT_VISION, true),
      thinking: process.env.AGENT_THINKING?.trim() || 'low',
      approvalMode: 'risky' as const,
      contextWindow: Number(process.env.AGENT_CONTEXT_WINDOW) || undefined,
      reasoning: process.env.AGENT_REASONING === '1',
    };
    const models = this.opts.models ?? builtinModels();
    let name = cfg.model;
    if (cfg.baseUrl && !this.opts.models) {
      (models as ReturnType<typeof builtinModels>).setProvider(customProvider(cfg.baseUrl, name, cfg.apiKey, cfg));
      name = `custom/${name}`;
    }
    const auxCfg = cfg.aux ?? (this.opts.auxModel
      ? { model: this.opts.auxModel, vision: true }
      : process.env.AGENT_AUX_MODEL?.trim()
        ? {
            model: process.env.AGENT_AUX_MODEL.trim(),
            baseUrl: process.env.AGENT_AUX_BASE_URL?.trim() || undefined,
            apiKey: process.env.AGENT_AUX_API_KEY?.trim() || undefined,
            vision: parseEnvBool(process.env.AGENT_AUX_VISION, true),
          }
        : undefined);
    let auxName = auxCfg?.model;
    if (auxCfg?.baseUrl && !this.opts.models) {
      (models as ReturnType<typeof builtinModels>).setProvider(
        customProvider(auxCfg.baseUrl, auxName!, auxCfg.apiKey, { vision: auxCfg.vision, reasoning: false }, 'custom-aux'),
      );
      auxName = `custom-aux/${auxName}`;
    }
    this.models = models;
    const slash = name.indexOf('/');
    this.model = slash > 0 ? this.models.getModel(name.slice(0, slash), name.slice(slash + 1)) : undefined;
    this.vision = Boolean(cfg.vision) && Boolean(this.model?.input.includes('image'));
    const auxSlash = auxName ? auxName.indexOf('/') : -1;
    this.auxModel = auxName && auxSlash > 0 ? this.models.getModel(auxName.slice(0, auxSlash), auxName.slice(auxSlash + 1)) : undefined;
    this.auxVision = Boolean(auxCfg?.vision) && Boolean(this.auxModel?.input.includes('image'));
    this.auxReady = Boolean(this.auxModel);
    this.compactAt = this.opts.compactAt ?? compactThreshold(this.model?.contextWindow);
    // Halfway there: clearing keeps most conversations from ever needing a summary.
    this.clearAt = this.opts.clearAt ?? Math.floor(this.compactAt / 2);
    this.approvalMode = cfg.approvalMode;
    const wanted = cfg.thinking as ThinkingLevel;
    this.thinking = !this.model?.reasoning ? 'off' : (clampThinkingLevel(this.model, THINKING.has(wanted) ? wanted : 'low') as ThinkingLevel);
  }

  setModelState() {
    const name = this.model ? `${this.model.provider}/${this.model.id}` : this.settings?.agentConfig().model ?? this.opts.model ?? (process.env.AGENT_MODEL?.trim() || DEFAULT_MODEL);
    const auxName = this.auxModel && this.auxReady ? `${this.auxModel.provider}/${this.auxModel.id}` : undefined;
    const auxFields = { ...(auxName ? { auxModel: auxName } : {}), canCritique: this.canCritique };
    this.state = this.model
      ? { ready: false, model: name, vision: this.vision, ...auxFields, issue: [msg('正在检查模型配置')] }
      : { ready: false, model: name, vision: this.vision, ...auxFields, issue: [msg('找不到模型 {name}：AGENT_MODEL 的格式是 provider/model，比如 {example}'), { name, example: DEFAULT_MODEL }] };
  }

  /** Approval mode and thinking level changed in the panel: the next turn uses them. */
  refreshRuntime(sessions: Iterable<Session>) {
    const cfg = this.settings?.agentConfig();
    if (!cfg) return;
    this.approvalMode = cfg.approvalMode;
    const wanted = cfg.thinking as ThinkingLevel;
    this.thinking = !this.model?.reasoning ? 'off' : (clampThinkingLevel(this.model, THINKING.has(wanted) ? wanted : 'low') as ThinkingLevel);
    for (const s of sessions) s.agent.state.thinkingLevel = this.thinking;
  }

  async refreshAuth() {
    if (!this.model) return;
    const cfg = this.settings?.agentConfig();
    const auth = await this.models.checkAuth(this.model.provider).catch(() => undefined);
    const keylessCustom = this.model.provider === 'custom' && !cfg?.apiKey && !process.env.AGENT_API_KEY?.trim();
    const env = this.model.provider === 'custom' ? 'AGENT_API_KEY' : `${this.model.provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
    if (this.auxModel) {
      const auxAuth = await this.models.checkAuth(this.auxModel.provider).catch(() => undefined);
      const keylessAux = this.auxModel.provider === 'custom-aux' && !cfg?.aux?.apiKey && !process.env.AGENT_AUX_API_KEY?.trim();
      if (!auxAuth && !keylessAux) {
        this.auxReady = false;
        console.warn(`agent: auxiliary model ${this.auxModel.provider}/${this.auxModel.id} has no API key; falling back to main model`);
      } else {
        this.auxReady = true;
      }
    } else {
      this.auxReady = false;
    }
    const auxName = this.auxModel && this.auxReady ? `${this.auxModel.provider}/${this.auxModel.id}` : undefined;
    Object.assign(
      this.state,
      auth
        ? { ready: true, issue: undefined }
        : keylessCustom
          ? { ready: true, issue: undefined }
          : { ready: false, issue: [msg('还没有配置 {provider} 的 API key：在项目根目录的 .env 里加一行 {env}=你的key，然后重启服务'), { provider: this.model.provider, env }] },
      { auxModel: auxName, canCritique: this.canCritique },
    );
  }
}
