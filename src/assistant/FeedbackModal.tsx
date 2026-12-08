import { Check, ClipboardCheck, History, Loader2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { boundsOf } from '../../shared/geometry';
import type { AgentExperience, AgentRunTrace, AgentTraceFeedback } from '../../shared/types';
import { ensureVisible } from '../canvas/view';
import { Modal } from '../components/Modal';
import { t } from '../i18n';
import { api } from '../lib/api';
import { select, toast, useStore } from '../store';

type Tab = 'experiences' | 'traces';

function trustLabel(exp: AgentExperience): string {
  if (exp.confirmation === 'user' || exp.trust === 'user-confirmed') return t('已用户确认');
  if (exp.trust === 'machine-verified') return t('机器已验证');
  return t('助手自评');
}

function traceStatusLabel(status: AgentRunTrace['execution']): string {
  switch (status) {
    case 'running':
      return t('执行中');
    case 'completed':
      return t('已完成');
    case 'failed':
      return t('失败');
    case 'aborted':
      return t('已停止');
    case 'interrupted':
      return t('已中断');
  }
}

function feedbackVerdictLabel(verdict: AgentTraceFeedback['verdict']): string {
  switch (verdict) {
    case 'accepted':
      return t('采纳');
    case 'mixed':
      return t('部分可用');
    case 'rejected':
      return t('不满意');
  }
}

const formatTime = (at: number) =>
  new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function FeedbackModal({ projectId, sessionId, onClose }: { projectId: string; sessionId: string; onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('experiences');
  const [loading, setLoading] = useState(true);
  const [experiences, setExperiences] = useState<AgentExperience[]>([]);
  const [traces, setTraces] = useState<AgentRunTrace[]>([]);
  const [comments, setComments] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    Promise.all([api.agentExperiences(projectId), api.agentTraces(projectId, sessionId || undefined)])
      .then(([exps, runs]) => {
        if (!active) return;
        setExperiences([...exps].sort((a, b) => b.at - a.at));
        setTraces([...runs].sort((a, b) => b.startedAt - a.startedAt));
      })
      .catch((err) => {
        if (active) toast((err as Error).message, 'error');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [projectId, sessionId]);

  const focusOnBoard = (ids: string[]) => {
    const items = useStore.getState().items.filter((i) => ids.includes(i.id));
    const bounds = boundsOf(items);
    if (!bounds) return toast(t('这些节点已经不在画布上了'), 'info');
    select(items.map((i) => i.id));
    ensureVisible(bounds);
    onClose();
  };

  const confirmExp = async (id: string, outcome: 'success' | 'failure') => {
    setBusyId(id);
    try {
      const updated = await api.confirmAgentExperience(projectId, id, outcome);
      setExperiences((all) => all.map((e) => (e.id === id ? updated : e)));
      toast(t('已确认经验并更新工作流质量权重'), 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const sendRunFeedback = async (runId: string, verdict: AgentTraceFeedback['verdict']) => {
    setBusyId(runId);
    try {
      const updated = await api.traceFeedback(projectId, runId, { verdict, comment: (comments[runId] ?? '').trim() });
      setTraces((all) => all.map((r) => (r.runId === runId ? updated : r)));
      setComments((prev) => {
        const next = { ...prev };
        delete next[runId];
        return next;
      });
      const exps = await api.agentExperiences(projectId);
      setExperiences([...exps].sort((a, b) => b.at - a.at));
      toast(t('运行反馈已保存'), 'success');
    } catch (err) {
      toast((err as Error).message, 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Modal wide title={t('经验与运行反馈')} onClose={onClose}>
      <div className="seg fb-tabs">
        <button className={tab === 'experiences' ? 'on' : ''} onClick={() => setTab('experiences')}>
          <ClipboardCheck /> {t('创作经验')} <small>{experiences.length}</small>
        </button>
        <button className={tab === 'traces' ? 'on' : ''} onClick={() => setTab('traces')}>
          <History /> {t('运行记录')} <small>{traces.length}</small>
        </button>
      </div>

      {loading ? (
        <div className="fb-empty">
          <Loader2 className="spin" /> {t('加载中…')}
        </div>
      ) : tab === 'experiences' ? (
        <>
          <p className="m-help fb-help">{t('用户确认后的经验会用于后续自定义工作流的质量排序，未确认的只作为参考。')}</p>
          {experiences.length === 0 ? (
            <div className="fb-empty">{t('当前画布还没有积累创作经验。任务完成或记录经验后会出现在这里。')}</div>
          ) : (
            <div className="fb-list">
              {experiences.map((exp) => {
                const confirmed = exp.confirmation === 'user' || exp.trust === 'user-confirmed';
                return (
                  <div key={exp.id} className="fb-card">
                    <div className="fb-card-top">
                      <span className={`fb-pill ${exp.outcome === 'success' ? 'ok' : 'fail'}`}>
                        {exp.outcome === 'success' ? t('成功') : t('失败')}
                      </span>
                      <span className={`fb-pill ${confirmed ? 'user' : 'muted'}`}>{trustLabel(exp)}</span>
                      {exp.workflowId && <code className="fb-wf">{exp.workflowId}</code>}
                      <span className="fb-time">{formatTime(exp.at)}</span>
                    </div>
                    <div className="fb-title">{exp.task}</div>
                    <div className="fb-strategy">{exp.strategy}</div>
                    <div className="fb-actions">
                      {exp.itemIds.length > 0 && (
                        <button className="btn ghost small" onClick={() => focusOnBoard(exp.itemIds)}>
                          {t('查看 {n} 个输出', { n: exp.itemIds.length })}
                        </button>
                      )}
                      <span className="fb-gap" />
                      <button
                        className={`review-action pass ${confirmed && exp.outcome === 'success' ? 'on' : ''}`}
                        disabled={busyId === exp.id}
                        onClick={() => void confirmExp(exp.id, 'success')}
                      >
                        <Check /> {t('确认有效')}
                      </button>
                      <button
                        className={`review-action fail ${confirmed && exp.outcome === 'failure' ? 'on' : ''}`}
                        disabled={busyId === exp.id}
                        onClick={() => void confirmExp(exp.id, 'failure')}
                      >
                        <X /> {t('标记无效')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <>
          <p className="m-help fb-help">{t('评价本次会话各轮运行的结果；采纳或不满意会自动确认关联的经验记录。')}</p>
          {traces.length === 0 ? (
            <div className="fb-empty">{t('当前对话还没有运行记录。')}</div>
          ) : (
            <div className="fb-list">
              {traces.map((trace) => {
                const current = trace.outcome.userFeedback;
                return (
                  <div key={trace.runId} className="fb-card">
                    <div className="fb-card-top">
                      <span className={`fb-pill ${trace.execution === 'completed' ? 'ok' : trace.execution === 'failed' ? 'fail' : 'muted'}`}>
                        {traceStatusLabel(trace.execution)}
                      </span>
                      {current && <span className="fb-pill user">{feedbackVerdictLabel(current.verdict)}</span>}
                      <span className="fb-time">{formatTime(trace.startedAt)}</span>
                    </div>
                    <div className="fb-title">{trace.userIntent || t('自动续跑')}</div>
                    <div className="fb-meta">
                      {t('{calls} 次工具 · {gens} 次生成 · {secs} 秒 GPU', {
                        calls: trace.usage.toolCalls,
                        gens: trace.usage.generations,
                        secs: Math.round(trace.usage.gpuSeconds),
                      })}
                      {trace.usage.retries > 0 ? ` · ${t('{n} 次重试', { n: trace.usage.retries })}` : ''}
                    </div>
                    {current?.comment && <div className="fb-strategy">{current.comment}</div>}
                    <div className="fb-run-bar">
                      {trace.outputs.length > 0 && (
                        <button className="btn ghost small" onClick={() => focusOnBoard(trace.outputs)}>
                          {t('查看 {n} 个输出', { n: trace.outputs.length })}
                        </button>
                      )}
                      <input
                        className="fb-input"
                        value={comments[trace.runId] ?? ''}
                        maxLength={2000}
                        placeholder={t('补充评价（可选）')}
                        disabled={busyId === trace.runId}
                        onChange={(e) => setComments((prev) => ({ ...prev, [trace.runId]: e.target.value }))}
                      />
                      <button
                        className={`review-action pass ${current?.verdict === 'accepted' ? 'on' : ''}`}
                        disabled={busyId === trace.runId}
                        onClick={() => void sendRunFeedback(trace.runId, 'accepted')}
                      >
                        {t('采纳')}
                      </button>
                      <button
                        className={`review-action ${current?.verdict === 'mixed' ? 'on' : ''}`}
                        disabled={busyId === trace.runId}
                        onClick={() => void sendRunFeedback(trace.runId, 'mixed')}
                      >
                        {t('部分可用')}
                      </button>
                      <button
                        className={`review-action fail ${current?.verdict === 'rejected' ? 'on' : ''}`}
                        disabled={busyId === trace.runId}
                        onClick={() => void sendRunFeedback(trace.runId, 'rejected')}
                      >
                        {t('不满意')}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
