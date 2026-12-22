import { Hono } from 'hono';
import { RequestError } from '../workflows/index.ts';
import { t } from '../i18n.ts';
import type { Services } from '../services.ts';
import { isLocal } from '../http/local.ts';
import { isExtAgentId } from '../agent/ext-agents/providers.ts';
import { listExtAgentModels } from '../agent/ext-agents/models.ts';
import { getExtAgentQuota } from '../agent/ext-agents/quota.ts';
import type { ExtAgentEffort, ExtAgentMode } from '../../shared/types.ts';

function parseAgentId(raw: string) {
  if (!isExtAgentId(raw)) throw new RequestError(t('不支持的外部智能体'));
  return raw;
}

export function registerExtAgentRoutes(app: Hono, { extAgents }: Pick<Services, 'extAgents'>) {
  app.use('/api/ext-agents/*', async (c, next) => {
    if (!isLocal(c)) return c.json({ error: t('画布助手只能在运行服务的这台电脑上使用') }, 403);
    await next();
  });

  app.get('/api/ext-agents/status', (c) => c.json(extAgents.listAgents()));

  app.get('/api/ext-agents/:agentId/models', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    return c.json(await listExtAgentModels(agentId, c.req.query('refresh') === '1'));
  });

  app.get('/api/ext-agents/:agentId/quota', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    return c.json(await getExtAgentQuota(agentId, c.req.query('refresh') === '1'));
  });

  app.post('/api/ext-agents/:agentId/connect-mcp', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    return c.json(await extAgents.connectMcp(agentId));
  });

  app.get('/api/ext-agents/:projectId/:agentId', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    return c.json(await extAgents.view(c.req.param('projectId'), agentId));
  });

  app.post('/api/ext-agents/:projectId/:agentId/send', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    const body = await c.req.json<{ text?: unknown; selection?: unknown; mode?: unknown; effort?: unknown; model?: unknown }>();
    if (typeof body.text !== 'string' || !body.text.trim()) throw new RequestError(t('消息不能为空'));
    await extAgents.send(c.req.param('projectId'), agentId, {
      text: body.text,
      selection: Array.isArray(body.selection) ? body.selection.filter((id): id is string => typeof id === 'string') : [],
      mode: typeof body.mode === 'string' ? (body.mode as ExtAgentMode) : undefined,
      effort: typeof body.effort === 'string' ? (body.effort as ExtAgentEffort) : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
    });
    return c.json({ ok: true });
  });

  app.post('/api/ext-agents/:projectId/:agentId/abort', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    await extAgents.abort(c.req.param('projectId'), agentId);
    return c.json({ ok: true });
  });

  app.post('/api/ext-agents/:projectId/:agentId/sessions', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    return c.json(await extAgents.newSession(c.req.param('projectId'), agentId));
  });

  app.post('/api/ext-agents/:projectId/:agentId/sessions/:sessionId/open', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    return c.json(await extAgents.openSession(c.req.param('projectId'), agentId, c.req.param('sessionId')));
  });

  app.delete('/api/ext-agents/:projectId/:agentId/sessions/:sessionId', async (c) => {
    const agentId = parseAgentId(c.req.param('agentId'));
    return c.json(await extAgents.deleteSession(c.req.param('projectId'), agentId, c.req.param('sessionId')));
  });
}
