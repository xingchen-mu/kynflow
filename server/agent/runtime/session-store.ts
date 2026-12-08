import type { AgentMessage } from '@earendil-works/pi-agent-core';
import { copyFile, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import type { AgentCommand } from '../../../shared/types.ts';
import { t } from '../../i18n.ts';
import { RequestError } from '../../workflows/index.ts';
import { emptyTaskGraph, recoverTaskGraph } from '../task-graph.ts';
import { writeJson } from '../write.ts';
import { checkCommands, sessionTitle, usageOf, withoutImages } from './messages.ts';
import { type SavedSession, type Session, SESSION_ID, type SessionIndex, type Watch } from './types.ts';

export class SessionStore {
  readonly commandsFile: string;
  readonly watchFile: string;

  constructor(readonly dir: string) {
    this.commandsFile = join(dir, 'commands.json');
    this.watchFile = join(dir, 'watches.json');
  }

  async initDir() {
    await mkdir(this.dir, { recursive: true });
  }

  file(projectId: string) {
    return join(this.dir, `${projectId}.json`);
  }

  indexFile(projectId: string) {
    return join(this.dir, `${projectId}.sessions.json`);
  }

  /** A conversation kept for the history list; the open one lives in `file()`. */
  archiveFile(projectId: string, sessionId: string) {
    return join(this.dir, `${projectId}.${sessionId}.json`);
  }

  async readWatches(): Promise<Watch[]> {
    try {
      return JSON.parse(await readFile(this.watchFile, 'utf8')) as Watch[];
    } catch {
      return [];
    }
  }

  /** Never rejects: callers fire and forget, and an unhandled rejection would stop the server. */
  saveWatches(watches: Watch[]) {
    return writeJson(this.watchFile, () => watches).catch((err) => console.error('agent: could not save the watches', err));
  }

  async readCommands(): Promise<AgentCommand[]> {
    try {
      return checkCommands(JSON.parse(await readFile(this.commandsFile, 'utf8')));
    } catch {
      return [];
    }
  }

  async saveCommands(list: unknown): Promise<AgentCommand[]> {
    const commands = checkCommands(list);
    await writeJson(this.commandsFile, () => commands);
    return commands;
  }

  async readCurrent(projectId: string): Promise<SavedSession> {
    try {
      return JSON.parse(await readFile(this.file(projectId), 'utf8')) as SavedSession;
    } catch {
      return {};
    }
  }

  async readArchive(projectId: string, sessionId: string): Promise<SavedSession> {
    try {
      return JSON.parse(await readFile(this.archiveFile(projectId, sessionId), 'utf8')) as SavedSession;
    } catch {
      throw new RequestError(t('这段对话已经不在磁盘上了'));
    }
  }

  async archiveCurrent(projectId: string, sessionId: string) {
    await copyFile(this.file(projectId), this.archiveFile(projectId, sessionId)).catch(() => undefined);
  }

  async removeCurrent(projectId: string) {
    await rm(this.file(projectId), { force: true });
  }

  async removeArchive(projectId: string, sessionId: string) {
    await rm(this.archiveFile(projectId, sessionId), { force: true });
  }

  async removeProjectFiles(projectId: string) {
    const files = await readdir(this.dir).catch(() => [] as string[]);
    await Promise.all(files.filter((name) => name.startsWith(`${projectId}.`)).map((name) => rm(join(this.dir, name), { force: true })));
  }

  /**
   * The board's conversations. Older builds kept one conversation in `<projectId>.json`; that becomes the
   * first session the first time this is read, so nothing is lost on upgrade.
   */
  async readIndex(projectId: string): Promise<SessionIndex> {
    try {
      const raw = JSON.parse(await readFile(this.indexFile(projectId), 'utf8')) as Partial<SessionIndex>;
      if (
        raw.version === 1 &&
        raw.current &&
        typeof raw.current.id === 'string' &&
        SESSION_ID.test(raw.current.id) &&
        Array.isArray(raw.items)
      ) {
        const items = raw.items
          .filter((item) => item && typeof item.id === 'string' && SESSION_ID.test(item.id))
          .map((item) => ({
            id: item.id,
            title: typeof item.title === 'string' && item.title ? item.title : t('新对话'),
            createdAt: Number(item.createdAt) || Date.now(),
            updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
          }));
        return {
          version: 1,
          current: {
            id: raw.current.id,
            title: typeof raw.current.title === 'string' && raw.current.title ? raw.current.title : t('新对话'),
            createdAt: Number(raw.current.createdAt) || Date.now(),
          },
          items,
        };
      }
    } catch {
      /* first time: build it below */
    }
    const now = Date.now();
    let messages: AgentMessage[] = [];
    const createdAt = now;
    try {
      const legacy = JSON.parse(await readFile(this.file(projectId), 'utf8')) as { messages?: AgentMessage[] };
      messages = Array.isArray(legacy.messages) ? legacy.messages : [];
    } catch {
      /* no conversation yet */
    }
    const title = sessionTitle(messages);
    const id = messages.length ? 'main' : `s${nanoid(8)}`;
    const index: SessionIndex = {
      version: 1,
      current: { id, title, createdAt },
      items: messages.length ? [{ id, title, createdAt, updatedAt: createdAt }] : [],
    };
    await this.writeIndex(projectId, index);
    return index;
  }

  async writeIndex(projectId: string, index: SessionIndex) {
    await mkdir(this.dir, { recursive: true });
    await writeJson(this.indexFile(projectId), () => index);
  }

  /** In line behind any save still running (a run's last save can overlap the next run's first). */
  save(s: Session) {
    const messages = s.agent.state.messages.filter((m) => m.role !== 'system').map(withoutImages);
    return writeJson(this.file(s.projectId), () => ({
      // 3: usage.tokens leaves out cache reads.
      version: 3,
      messages,
      usage: s.usage,
      generationReservations: s.generationReservations,
      archived: s.archived,
      todos: s.todos,
      taskGraph: s.taskGraph,
      activeSkills: s.activeSkills,
      activeSkillsScope: s.activeSkillsScope,
      trace: s.trace,
      traceDropped: s.traceDropped,
      plan: s.plan,
      checkpoints: s.checkpoints,
    })).then(async () => {
      const index = await this.readIndex(s.projectId);
      const title = s.title || sessionTitle(messages);
      index.current = { id: s.sessionId, title, createdAt: s.createdAt };
      // An empty conversation is not a history entry yet; it becomes one with the first user message.
      if (messages.some((m) => m.role === 'user')) {
        const item = { id: s.sessionId, title, createdAt: s.createdAt, updatedAt: Date.now() };
        index.items = [item, ...index.items.filter((old) => old.id !== s.sessionId)];
      }
      await this.writeIndex(s.projectId, index);
    });
  }
}

export function hasUserMessage(s: Session): boolean {
  return s.agent.state.messages.some((m) => m.role === 'user');
}

/** Session fields that belong to the conversation, not to the agent instance. */
export function resetSessionState(s: Session, id: string, createdAt: number) {
  s.sessionId = id;
  s.createdAt = createdAt;
  s.title = '';
  s.archived = [];
  s.usage = { tokens: 0, cost: 0 };
  s.todos = [];
  s.taskGraph = emptyTaskGraph();
  s.activeSkills = [];
  s.activeSkillsScope = undefined;
  s.trace = [];
  s.traceDropped = 0;
  s.generationClaims = new Set();
  s.controller = undefined;
  s.approvalControllers = new Set();
  s.toolFailures = new Map();
  s.generationReservations = 0;
  s.runId = undefined;
  s.plan = false;
  s.planOff = false;
  s.checkpoints = {};
  s.contextStale = false;
  s.harnessMemoryCache = undefined;
  s.lastTaskGraphJson = undefined;
  s.autoRuns = 0;
  s.calls = [];
}

export function applySavedSession(s: Session, saved: SavedSession, metaTitle: string, messages: AgentMessage[]) {
  s.title = metaTitle === t('新对话') ? '' : metaTitle;
  s.usage = saved.usage ?? usageOf(messages);
  s.archived = saved.archived ?? [];
  s.todos = saved.todos ?? [];
  s.taskGraph = recoverTaskGraph(saved.taskGraph);
  s.activeSkills = saved.activeSkills ?? [];
  s.activeSkillsScope = saved.activeSkillsScope;
  s.generationReservations = Math.max(0, saved.generationReservations ?? 0);
  s.trace = saved.trace ?? [];
  s.traceDropped = saved.traceDropped ?? 0;
  s.plan = saved.plan === true;
  s.checkpoints = saved.checkpoints ?? {};
}
