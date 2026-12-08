import type { VisualCritique, VisualCriterionCheck, VisualDimension } from '../../shared/types';
import { t } from '../i18n';

export function dimensionLabel(dimension: VisualDimension): string {
  switch (dimension) {
    case 'instruction':
      return t('指令匹配');
    case 'identity':
      return t('身份一致');
    case 'composition':
      return t('构图');
    case 'spatial':
      return t('空间站位');
    case 'style':
      return t('风格一致');
    case 'quality':
      return t('画质渲染');
    case 'temporal':
      return t('时序连贯');
    case 'text':
      return t('文字准确');
  }
}

function visibilityLabel(visibility: VisualCriterionCheck['visibility']): string {
  switch (visibility) {
    case 'observed':
      return t('可观测');
    case 'uncertain':
      return t('存疑');
    case 'unobservable':
      return t('无法观测');
  }
}

interface ScoreRow {
  id: string;
  dimension: VisualDimension;
  description?: string;
  score: number;
  threshold: number;
  verdict: 'pass' | 'fail';
  visibility: VisualCriterionCheck['visibility'];
  evidence: string;
}

function rowsOf(critic: VisualCritique): ScoreRow[] {
  if (critic.checks?.length) {
    return critic.checks.map((c) => ({
      id: c.id,
      dimension: c.dimension,
      description: c.description,
      score: c.score,
      threshold: c.threshold,
      verdict: c.verdict,
      visibility: c.visibility,
      evidence: c.evidence,
    }));
  }
  return Object.entries(critic.scores ?? {}).flatMap(([dim, entry]) => {
    if (!entry) return [];
    const dimension = dim as VisualDimension;
    const threshold = critic.thresholds?.[dimension] ?? 80;
    return [
      {
        id: dimension,
        dimension,
        score: entry.score,
        threshold,
        verdict: entry.score >= threshold ? 'pass' : 'fail',
        visibility: 'observed',
        evidence: entry.evidence,
      },
    ];
  });
}

export function CriticSummary({ critic, compact = false }: { critic: VisualCritique; compact?: boolean }) {
  const rows = rowsOf(critic);
  const repairs = critic.repairPlan?.map((step) => step.instruction).filter(Boolean) ?? [];
  const hasDetails = Boolean(critic.defects?.length || repairs.length || critic.repair);

  return (
    <div className={`critic-box ${compact ? 'compact' : ''}`}>
      <div className="critic-head">
        <span className="critic-title">{t('独立视觉审查')}</span>
        <span className={`critic-pill ${critic.verdict}`}>{critic.verdict === 'pass' ? t('通过') : t('不通过')}</span>
        {critic.coverage === 'sampled_video' && <span className="critic-pill muted">{t('首中尾抽样')}</span>}
      </div>
      {critic.diagnosis && <p className="critic-diagnosis">{critic.diagnosis}</p>}
      {rows.length > 0 && (
        <div className="critic-checks">
          {rows.map((row) => (
            <div key={row.id} className={`critic-check ${row.verdict}`} title={row.evidence || row.description || ''}>
              <div className="critic-check-top">
                <span>{dimensionLabel(row.dimension)}</span>
                {row.visibility !== 'observed' && <span className="critic-vis">{visibilityLabel(row.visibility)}</span>}
                <strong className={`critic-score ${row.verdict}`}>
                  {Math.round(row.score)}/{Math.round(row.threshold)}
                </strong>
              </div>
              {!compact && (row.description || row.evidence) && (
                <div className="critic-check-note">
                  {row.description ? <b>{row.description}</b> : null}
                  {row.description && row.evidence ? ' — ' : ''}
                  {row.evidence}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {hasDetails && (
        <details className="critic-details" open={!compact}>
          <summary>{t('缺陷与修复建议')}</summary>
          {critic.defects && critic.defects.length > 0 && (
            <ul className="critic-list">
              {critic.defects.map((defect, i) => (
                <li key={`${defect.criterionId}-${i}`}>{defect.evidence}</li>
              ))}
            </ul>
          )}
          {repairs.length > 0 ? (
            <ul className="critic-list repair">
              {repairs.map((text, i) => (
                <li key={i}>{text}</li>
              ))}
            </ul>
          ) : (
            critic.repair && <p className="critic-repair">{critic.repair}</p>
          )}
        </details>
      )}
    </div>
  );
}
