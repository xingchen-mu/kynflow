import type { AgentRunTrace } from '../../../shared/types.ts';
import { redactTraceText } from '../trace/redact.ts';
import type { AgentBenchmarkCase, BenchmarkCheck, CapabilityDimension } from './types.ts';

function inferDimension(trace: AgentRunTrace): CapabilityDimension {
  if (trace.outcome.agentReview.some((r) => r.verdict === 'fail')) return 'visual';
  if (trace.events.some((e) => e.error && ['CONNECTION_UNAVAILABLE', 'OUT_OF_MEMORY', 'TIMEOUT'].includes(e.error.code ?? ''))) {
    return 'recovery';
  }
  if (trace.events.some((e) => e.type === 'tool_end' && e.ok === false)) return 'tool_selection';
  if (/记住|偏好|设定|人物|画风/.test(trace.userIntent)) return 'memory';
  return 'intent';
}

/** Converts a real run trace (typically a user-rejected failure) into a regression eval case draft. */
export function exportTraceToEvalCase(
  trace: AgentRunTrace,
  opts?: { id?: string; dimension?: CapabilityDimension },
): AgentBenchmarkCase {
  const id = (opts?.id?.trim() || `trace-${trace.runId}`).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 64);
  const dimension = opts?.dimension ?? inferDimension(trace);
  const request = redactTraceText(trace.userIntent || '按用户反馈重现并修复该问题', 1000).trim() || '按用户反馈重现并修复该问题';

  const checks: BenchmarkCheck[] = [];
  const failedTool = trace.events.find((e) => e.type === 'tool_end' && e.ok === false && e.tool)?.tool;
  const succeededTool = trace.events.find((e) => e.type === 'tool_end' && e.ok === true && e.tool)?.tool;
  if (failedTool) {
    checks.push({ kind: 'tool', tools: [failedTool], min: 0, max: 2, outcome: 'error' });
  } else if (succeededTool) {
    checks.push({ kind: 'tool', tools: [succeededTool], min: 1, outcome: 'success' });
  }
  if (trace.usage.generations > 0) {
    checks.push({ kind: 'generation', min: 1, max: Math.max(2, trace.usage.generations + 2) });
  }
  if (!checks.length) {
    checks.push({ kind: 'response', pattern: '.+' });
  }

  const durationMs = Math.max(30_000, Math.min(300_000, ((trace.finishedAt ?? trace.startedAt) - trace.startedAt) * 2 || 60_000));
  return {
    id,
    dimension,
    request,
    selection: [],
    checks,
    script: [],
    scriptedAnswer: redactTraceText(trace.outcome.userFeedback?.comment || '已完成处理并修复问题。', 300),
    budget: {
      toolCalls: Math.max(8, trace.usage.toolCalls + 4),
      modelCalls: Math.max(6, trace.usage.modelCalls + 4),
      tokens: Math.max(12_000, (trace.usage.inputTokens + trace.usage.outputTokens) * 2),
      durationMs,
      generations: Math.max(2, trace.usage.generations + 2),
    },
  };
}
