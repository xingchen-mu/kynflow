import { ChevronDown, ChevronRight, Circle, CircleAlert, CircleCheck } from 'lucide-react';
import { useState } from 'react';
import { boundsOf } from '../../shared/geometry';
import type { AgentAcceptanceCriterion, AgentTask, AgentTaskGraph, AgentTaskStatus } from '../../shared/types';
import { ensureVisible } from '../canvas/view';
import { t } from '../i18n';
import { api } from '../lib/api';
import { dimensionLabel } from '../review/CriticSummary';
import { select, toast, useStore } from '../store';

function statusLabel(status: AgentTaskStatus): string {
  switch (status) {
    case 'pending':
      return t('待命');
    case 'ready':
      return t('就绪');
    case 'running':
      return t('执行中');
    case 'reviewing':
      return t('待验收');
    case 'completed':
      return t('已完成');
    case 'failed':
      return t('失败');
    case 'blocked':
      return t('受阻');
  }
}

function validatorLabel(kind: NonNullable<AgentAcceptanceCriterion['validator']>['kind']): string {
  switch (kind) {
    case 'asset':
      return t('文件检查');
    case 'schema':
      return t('结构检查');
    case 'media':
      return t('媒体规格');
    case 'user':
      return t('用户验收');
  }
}

function focusOutputs(ids: string[]) {
  const items = useStore.getState().items.filter((i) => ids.includes(i.id));
  const bounds = boundsOf(items);
  if (!bounds) return toast(t('这些节点已经不在画布上了'), 'info');
  select(items.map((i) => i.id));
  ensureVisible(bounds);
}

function currentUserValidation(task: AgentTask, criterionId: string) {
  const signature = task.reviewSignatures?.[criterionId];
  if (!signature) return undefined;
  return task.userValidation?.find((v) => v.criterionId === criterionId && v.signature === signature);
}

/** Task DAG progress plus local human acceptance feedback, folded once all tasks are complete. */
export function TaskAcceptance({
  graph,
  projectId,
  sessionId,
  running,
  changed,
}: {
  graph: AgentTaskGraph | null;
  projectId: string;
  sessionId: string;
  running: boolean;
  changed: (graph: AgentTaskGraph) => void;
}) {
  const [opened, setOpened] = useState<boolean | null>(null);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  if (!graph || !graph.tasks.length) return null;

  const done = graph.tasks.filter((x) => x.status === 'completed').length;
  const finished = done === graph.tasks.length;
  const pendingUserCount = graph.tasks
    .filter((task) => ['reviewing', 'completed'].includes(task.status))
    .reduce(
      (sum, task) =>
        sum +
        task.acceptanceCriteria.filter(
          (c) => c.validator?.kind === 'user' && Boolean(task.reviewSignatures?.[c.id]) && !currentUserValidation(task, c.id),
        ).length,
      0,
    );
  const open = opened ?? (!finished || pendingUserCount > 0);

  async function feedback(task: AgentTask, criterionId: string, verdict: 'pass' | 'fail') {
    if (!graph || pendingKey) return;
    const signature = task.reviewSignatures?.[criterionId];
    if (!signature) return;
    const key = `${task.id}:${criterionId}`;
    const note = (notes[key] ?? '').trim() || (verdict === 'pass' ? t('认可当前结果') : t('需要修改'));
    setPendingKey(key);
    try {
      changed(await api.taskFeedback(projectId, task.id, { sessionId, revision: graph.revision, criterionId, signature, verdict, note }));
      setNotes((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      toast(t('反馈已记录，发送消息继续'));
    } catch (error) {
      toast((error as Error).message, 'error');
      void api.agentTaskGraph(projectId).then(changed).catch(() => {});
    } finally {
      setPendingKey(null);
    }
  }

  return (
    <section className={`agent-acceptance ${finished ? 'finished' : ''}`} aria-label={t('任务图')}>
      <button className="agent-todos-head" onClick={() => setOpened(!open)}>
        {open ? <ChevronDown /> : <ChevronRight />}
        <b>{t('任务图')}</b>
        <span className="agent-todos-count">{t('{done}/{total} 完成', { done, total: graph.tasks.length })}</span>
        {pendingUserCount > 0 && <span className="agent-acceptance-badge">{t('{n} 项待验收', { n: pendingUserCount })}</span>}
        {!open && graph.objective && <span className="agent-todos-now">{graph.objective}</span>}
      </button>
      {open && (
        <div className="agent-acceptance-list" data-scrollable>
          {graph.tasks.map((task) => {
            const canAccept = ['reviewing', 'completed'].includes(task.status);
            return (
              <div key={task.id} className={`agent-task-card ${task.status}`}>
                <div className="agent-task-head">
                  <span className={`agent-task-status ${task.status}`}>{statusLabel(task.status)}</span>
                  <span className="agent-task-obj">{task.objective}</span>
                  <span className="agent-task-attempts">{t('尝试 {used}/{max}', { used: task.attempts, max: task.maxAttempts })}</span>
                </div>
                {(task.dependencies.length > 0 || task.outputs.length > 0) && (
                  <div className="agent-task-meta">
                    {task.dependencies.length > 0 && <span>{t('依赖：{deps}', { deps: task.dependencies.join(t('、')) })}</span>}
                    {task.outputs.length > 0 && (
                      <button className="agent-acceptance-target" onClick={() => focusOutputs(task.outputs)}>
                        {t('查看 {n} 个输出', { n: task.outputs.length })}
                      </button>
                    )}
                  </div>
                )}
                {task.error && <div className="agent-task-error">{task.error}</div>}
                {task.acceptanceCriteria.map((criterion) => {
                  const key = `${task.id}:${criterion.id}`;
                  const userCheck = criterion.validator?.kind === 'user';
                  const validation = userCheck
                    ? currentUserValidation(task, criterion.id)
                    : task.invalidated
                      ? undefined
                      : task.validation?.find((v) => v.criterionId === criterion.id);
                  const signature = task.reviewSignatures?.[criterion.id];
                  const tag = criterion.dimension
                    ? `${dimensionLabel(criterion.dimension)} ≥ ${criterion.threshold ?? 80}`
                    : criterion.validator
                      ? validatorLabel(criterion.validator.kind)
                      : '';
                  return (
                    <div className="agent-acceptance-row" key={criterion.id}>
                      <div className="agent-criterion-line">
                        {validation?.verdict === 'pass' ? (
                          <CircleCheck className="good" />
                        ) : validation?.verdict === 'fail' ? (
                          <CircleAlert className="bad" />
                        ) : (
                          <Circle />
                        )}
                        <span className="agent-criterion-desc">{criterion.description}</span>
                        {tag && <span className="agent-criterion-tag">{tag}</span>}
                      </div>
                      {userCheck && validation && (
                        <div className={`agent-criterion-verdict ${validation.verdict}`}>
                          {validation.verdict === 'pass' ? t('认可当前结果') : t('需要修改')}
                          {validation.evidence[0] ? ` · ${validation.evidence[0]}` : ''}
                        </div>
                      )}
                      {canAccept && userCheck && (
                        <div className="agent-acceptance-controls">
                          <input
                            aria-label={t('验收备注')}
                            placeholder={t('验收备注（可选）')}
                            maxLength={1000}
                            value={notes[key] ?? ''}
                            onChange={(event) => setNotes((prev) => ({ ...prev, [key]: event.target.value }))}
                            disabled={pendingKey !== null}
                          />
                          <button disabled={running || pendingKey !== null || !signature} onClick={() => void feedback(task, criterion.id, 'pass')}>
                            {t('认可当前结果')}
                          </button>
                          <button disabled={running || pendingKey !== null || !signature} onClick={() => void feedback(task, criterion.id, 'fail')}>
                            {t('需要修改')}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
