import type { CanvasDeps, ResultWriter } from './board.ts';
import { boardTools } from './tools/board.ts';
import { generateTools } from './tools/generate.ts';
import { inspectTools } from './tools/inspect.ts';
import { panelTools } from './tools/panel.ts';
import type { CanvasTool, ToolHost } from './tools/types.ts';

export type { CanvasTool, CritiqueRequest, Json, ToolContext, ToolHost, ToolOutput } from './tools/types.ts';
export { promptHint } from './tools/generate.ts';
export { runCut } from './tools/board.ts';

export function canvasTools(deps: CanvasDeps, writer: ResultWriter, host: ToolHost = 'panel'): CanvasTool[] {
  return [
    ...inspectTools(deps),
    ...generateTools(deps, writer, host),
    ...boardTools(deps, host),
    // In the panel only: outside agents have their own to-do lists, questions and plan modes.
    ...(host === 'panel' ? panelTools() : []),
  ];
}
