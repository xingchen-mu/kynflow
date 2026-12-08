import { Hono } from 'hono';
import { isLang } from '../../shared/i18n.ts';
import { APPROVAL_MODES, type ApprovalMode } from '../../shared/types.ts';
import { ComfyClient } from '../comfy/client.ts';
import { CONTEXT_WINDOW, isContextWindow, isModelSource, normalizeComfyUrl } from '../settings.ts';
import { normalizeEndpoint } from '../models/sources.ts';
import { RequestError } from '../workflows/index.ts';
import { t } from '../i18n.ts';
import type { Services } from '../services.ts';

function normalizeHttpUrl(raw: unknown): string {
  if (typeof raw !== 'string') throw new RequestError(t('地址格式不对：{message}', { message: t('只支持 http / https 地址') }));
  const input = raw.trim();
  if (!input) return '';
  try {
    const u = new URL(input);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(t('只支持 http / https 地址'));
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
  } catch (err) {
    throw new RequestError(t('地址格式不对：{message}', { message: (err as Error).message }));
  }
}

export function registerSettingsRoutes(app: Hono, { settings, comfy, assets, capabilities, agent, models }: Pick<Services, 'settings' | 'comfy' | 'assets' | 'capabilities' | 'agent' | 'models'>) {
  app.get('/api/settings', (c) => c.json(settings.value));

  /** Checks an address without saving it. */
  app.post('/api/settings/test', async (c) => {
    const { comfyUrl } = await c.req.json<{ comfyUrl: string }>();
    let url: string;
    try {
      url = normalizeComfyUrl(comfyUrl);
    } catch (err) {
      return c.json({ ok: false, error: t('地址格式不对：{message}', { message: (err as Error).message }) });
    }
    try {
      const probe = new ComfyClient(url, 'probe');
      const stats = await probe.systemStats();
      return c.json({ ok: true, url, version: stats.system.comfyui_version, gpu: stats.devices[0]?.name });
    } catch (err) {
      return c.json({ ok: false, url, error: (err as Error).message });
    }
  });

  app.put('/api/settings', async (c) => {
    const body = await c.req.json<{
      comfyUrl?: string;
      commercialOnly?: boolean;
      language?: unknown;
      agentModel?: string;
      agentBaseUrl?: unknown;
      agentApiKey?: string;
      clearAgentApiKey?: boolean;
      agentThinking?: string;
      agentApprovalMode?: ApprovalMode;
      /** null: back to the default. */
      agentContextWindow?: number | null;
      agentReasoning?: boolean;
      agentVision?: boolean;
      agentEmbeddingModel?: string;
      agentEmbeddingBaseUrl?: unknown;
      agentEmbeddingApiKey?: string;
      clearAgentEmbeddingApiKey?: boolean;
      agentAuxModel?: string;
      agentAuxBaseUrl?: unknown;
      agentAuxApiKey?: string;
      clearAgentAuxApiKey?: boolean;
      agentAuxVision?: boolean;
      modelSource?: unknown;
      modelEndpoint?: string;
      hfToken?: string;
      clearHfToken?: boolean;
    }>();
    if (isLang(body.language) && body.language !== settings.value.language) {
      await settings.save({ language: body.language });
      capabilities.invalidate(); // its notes are in the old language
    }
    if (typeof body.commercialOnly === 'boolean' && body.commercialOnly !== Boolean(settings.value.commercialOnly)) {
      await settings.save({ commercialOnly: body.commercialOnly });
      capabilities.invalidate();
    }
    if (body.comfyUrl !== undefined) {
      let url: string;
      try {
        url = normalizeComfyUrl(body.comfyUrl);
      } catch (err) {
        throw new RequestError(t('地址格式不对：{message}', { message: (err as Error).message }));
      }
      if (url !== comfy.baseUrl) {
        await settings.save({ comfyUrl: url });
        assets.forgetComfyNames();
        comfy.setBaseUrl(url);
        capabilities.invalidate();
        models.invalidate();
      }
    }
    if (body.modelSource !== undefined || body.modelEndpoint !== undefined || body.hfToken !== undefined || body.clearHfToken === true) {
      if (body.modelSource !== undefined && !isModelSource(body.modelSource)) throw new RequestError(t('未知的下载源'));
      let endpoint: string | undefined;
      if (typeof body.modelEndpoint === 'string') {
        try {
          endpoint = body.modelEndpoint.trim() ? normalizeEndpoint(body.modelEndpoint) : '';
        } catch (err) {
          throw new RequestError(t('地址格式不对：{message}', { message: (err as Error).message }));
        }
      }
      if (body.modelSource === 'custom' && !(endpoint ?? settings.value.modelEndpoint)) throw new RequestError(t('请填写自定义下载地址'));
      await settings.saveModelConfig({
        source: body.modelSource as typeof settings.value.modelSource,
        endpoint,
        hfToken: typeof body.hfToken === 'string' ? body.hfToken : undefined,
        clearHfToken: body.clearHfToken === true,
      });
    }
    const agentChanged =
      body.agentModel !== undefined ||
      body.agentBaseUrl !== undefined ||
      body.agentApiKey !== undefined ||
      body.clearAgentApiKey === true ||
      body.agentThinking !== undefined ||
      body.agentApprovalMode !== undefined ||
      body.agentContextWindow !== undefined ||
      body.agentReasoning !== undefined ||
      body.agentVision !== undefined ||
      body.agentEmbeddingModel !== undefined ||
      body.agentEmbeddingBaseUrl !== undefined ||
      body.agentEmbeddingApiKey !== undefined ||
      body.clearAgentEmbeddingApiKey === true ||
      body.agentAuxModel !== undefined ||
      body.agentAuxBaseUrl !== undefined ||
      body.agentAuxApiKey !== undefined ||
      body.clearAgentAuxApiKey === true ||
      body.agentAuxVision !== undefined;
    if (agentChanged) {
      if (body.agentContextWindow !== undefined && body.agentContextWindow !== null && !isContextWindow(body.agentContextWindow)) {
        throw new RequestError(t('上下文长度要填 {min}–{max} 之间的整数（单位 token）', { min: CONTEXT_WINDOW.min, max: CONTEXT_WINDOW.max }));
      }
      const baseUrl = body.agentBaseUrl !== undefined ? normalizeHttpUrl(body.agentBaseUrl) : undefined;
      const embeddingBaseUrl = body.agentEmbeddingBaseUrl !== undefined ? normalizeHttpUrl(body.agentEmbeddingBaseUrl) : undefined;
      const auxBaseUrl = body.agentAuxBaseUrl !== undefined ? normalizeHttpUrl(body.agentAuxBaseUrl) : undefined;
      // A different model, endpoint or key means reopening conversations; approval and thinking apply in place.
      const model = () => {
        const { approvalMode: _a, thinking: _t, ...rest } = settings.agentConfig();
        return JSON.stringify(rest);
      };
      const before = model();
      await settings.saveAgentConfig({
        model: typeof body.agentModel === 'string' ? body.agentModel : undefined,
        baseUrl,
        apiKey: typeof body.agentApiKey === 'string' ? body.agentApiKey : undefined,
        clearApiKey: body.clearAgentApiKey === true,
        thinking: typeof body.agentThinking === 'string' ? body.agentThinking : undefined,
        approvalMode: APPROVAL_MODES.includes(body.agentApprovalMode as ApprovalMode) ? body.agentApprovalMode : undefined,
        contextWindow: body.agentContextWindow,
        reasoning: typeof body.agentReasoning === 'boolean' ? body.agentReasoning : undefined,
        vision: typeof body.agentVision === 'boolean' ? body.agentVision : undefined,
        embeddingModel: typeof body.agentEmbeddingModel === 'string' ? body.agentEmbeddingModel : undefined,
        embeddingBaseUrl,
        embeddingApiKey: typeof body.agentEmbeddingApiKey === 'string' ? body.agentEmbeddingApiKey : undefined,
        clearEmbeddingApiKey: body.clearAgentEmbeddingApiKey === true,
        auxModel: typeof body.agentAuxModel === 'string' ? body.agentAuxModel : undefined,
        auxBaseUrl,
        auxApiKey: typeof body.agentAuxApiKey === 'string' ? body.agentAuxApiKey : undefined,
        clearAuxApiKey: body.clearAgentAuxApiKey === true,
        auxVision: typeof body.agentAuxVision === 'boolean' ? body.agentAuxVision : undefined,
      });
      if (model() === before) agent.refreshRuntime();
      else await agent.reconfigure();
    }
    return c.json({ settings: settings.value, capabilities: await capabilities.get(true) });
  });
}
