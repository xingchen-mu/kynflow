import { msg } from '../../../shared/i18n.ts';
import { type AgentTodo, ENTITY_WIKI_CHARS, ENTRY_CHARS, MAX_ENTITY_LINKS, MEMORY_LIMIT } from '../../../shared/types.ts';
import { t } from '../../i18n.ts';
import type { EntityOp, MemoryHit, MemoryOp } from '../memory.ts';
import { type CanvasTool, clip, tool } from './types.ts';

const TODO_STATES = ['pending', 'in_progress', 'completed'] as const;
const MAX_TODOS = 30;
const MAX_OPTIONS = 6;

/** The to-do list, asking the user, and handing in a plan: what the panel shows and answers. */
export function panelTools(): CanvasTool[] {
  return [
    tool<{ todos: { content: string; status: AgentTodo['status'] }[] }>({
      name: 'update_todos',
      readOnly: true,
      label: msg('待办'),
      description:
        '多步的任务（三步以上，比如做一部短剧、整理一整块画布）开始时，把步骤列成待办清单，用户在面板顶部能看到进度。每次传完整的清单，会整个替换。' +
        '同一时间只有一项 in_progress；做完一项马上标 completed，不要攒着一起标；计划变了就改清单。一两步就能做完的事不用列。',
      parameters: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            maxItems: MAX_TODOS,
            items: {
              type: 'object',
              properties: { content: { type: 'string', description: '这一步做什么，一句话' }, status: { type: 'string', enum: TODO_STATES } },
              required: ['content', 'status'],
            },
          },
        },
        required: ['todos'],
      },
      describe: (a) => t('{done}/{total} 完成', { done: a.todos?.filter((x) => x.status === 'completed').length ?? 0, total: a.todos?.length ?? 0 }),
      async run(args, ctx) {
        const list: AgentTodo[] = (args.todos ?? [])
          .map((x) => ({ content: String(x.content ?? '').trim().slice(0, 120), status: TODO_STATES.includes(x.status) ? x.status : 'pending' }))
          .filter((x) => x.content)
          .slice(0, MAX_TODOS);
        ctx.todos?.(list);
        const done = list.filter((x) => x.status === 'completed').length;
        const now = list.find((x) => x.status === 'in_progress');
        return {
          text: `待办已更新：${done}/${list.length} 完成${now ? `，正在做「${now.content}」` : ''}`,
          summary: t('{done}/{total} 完成', { done, total: list.length }),
        };
      },
    }),

    tool<{ question: string; options: { label: string; description?: string }[]; multiple?: boolean }>({
      name: 'ask_user',
      readOnly: true,
      label: msg('提问'),
      description:
        `需要用户拍板时（画风、比例、几个镜头、两个方案选哪个），在面板上给出 2–${MAX_OPTIONS} 个可以直接点的选项，用户也可以自己填。用户的回答会作为下一条消息发来。` +
        '调用后告诉用户你在等他选，然后结束这一轮。一次只问一个问题；能自己定的小事不要问，不要用它确认生成（批量视频自带确认卡）。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: '问题，一句话' },
          options: {
            type: 'array',
            minItems: 2,
            maxItems: MAX_OPTIONS,
            items: {
              type: 'object',
              properties: { label: { type: 'string', description: '选项，几个字' }, description: { type: 'string', description: '选这个会怎样（可选）' } },
              required: ['label'],
            },
          },
          multiple: { type: 'boolean', description: '可以多选，默认单选' },
        },
        required: ['question', 'options'],
      },
      describe: (a) => clip(a.question ?? ''),
      async run(args) {
        const text = String(args.question ?? '').trim().slice(0, 300);
        const options = (args.options ?? [])
          .map((o) => ({ label: String(o.label ?? '').trim().slice(0, 60), ...(o.description?.trim() ? { description: o.description.trim().slice(0, 200) } : {}) }))
          .filter((o) => o.label)
          .slice(0, MAX_OPTIONS);
        if (!text || options.length < 2) throw new Error(t('要有一个问题和至少两个选项'));
        return {
          text: `已在面板上问用户「${text}」（选项：${options.map((o) => o.label).join(' / ')}）。用户的回答会作为下一条消息发来。现在告诉用户在等他选，然后结束这一轮。`,
          summary: text,
          question: { text, options, ...(args.multiple ? { multiple: true } : {}) },
        };
      },
    }),

    tool<{
      changes: {
        action: MemoryOp['action'];
        scope: MemoryOp['scope'];
        id?: string;
        type?: MemoryOp['type'];
        text?: string;
        why?: string;
        entity_id?: string;
        requested_by_user?: boolean;
      }[];
    }>({
      name: 'remember',
      label: msg('记忆'),
      description:
        '把值得长期记住的事写进记忆，或者改掉、删掉旧的（id 见系统提示词最后的「记忆」）。scope board 只对这块画布有效（type：setting 人物、画风、世界设定；decision 定下来的事，包括否掉的方案；preference 这部作品的偏好），' +
        `scope series 对这个系列的所有画布都有效（同一部作品的不同画布共享人物、世界观和画风设定），scope user 对所有画布都有效（type：preference 用户的长期偏好；feedback 用户纠正过的做法）。每条一句话，写清楚是什么，原因写在 why。一条不超过 ${ENTRY_CHARS} 字；画布记忆最多 ${MEMORY_LIMIT.board} 字，系列设定最多 ${MEMORY_LIMIT.series} 字，用户偏好最多 ${MEMORY_LIMIT.user} 字，满了会自动归档最旧的非置顶条目。` +
        'update 会保留旧条目作为历史，不会覆盖；用户改了主意就 update 或 delete。用户关掉了自动记忆的作用域，只有用户明确要求时才能写，这时把 requested_by_user 设为 true；delete 总是可以。' +
        '不要记画布上已有的内容（剧本、分镜、提示词）、临时进度和一次性的要求。',
      parameters: {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['add', 'update', 'delete'] },
                scope: { type: 'string', enum: ['series', 'board', 'user'], description: 'series：整个系列共享；board：这块画布；user：所有画布' },
                id: { type: 'string', description: 'update / delete 时：记忆的 id' },
                type: { type: 'string', enum: ['setting', 'decision', 'preference', 'feedback'] },
                text: { type: 'string' },
                why: { type: 'string', description: '原因（可选）' },
                entity_id: { type: 'string', description: '挂到某个设定条目下时填它的 id（可选，见提示词里的设定条目）' },
                requested_by_user: { type: 'boolean', description: '用户明确要求记下来时设 true（可选）' },
              },
              required: ['action', 'scope'],
            },
          },
        },
        required: ['changes'],
      },
      describe: (a) => t('{n} 处改动', { n: a.changes?.length ?? 0 }),
      async run(args, ctx) {
        if (!ctx.remember) throw new Error(t('这里不能写记忆'));
        const ops = (args.changes ?? []).slice(0, 10).map((c) => ({
          action: c.action,
          scope: c.scope === 'user' ? ('user' as const) : c.scope === 'series' ? ('series' as const) : ('board' as const),
          ...(c.id ? { id: c.id } : {}),
          ...(c.type ? { type: c.type } : {}),
          ...(c.text ? { text: c.text } : {}),
          ...(c.why ? { why: c.why } : {}),
          ...(c.entity_id ? { entityId: c.entity_id } : {}),
          ...(c.requested_by_user ? { requestedByUser: true } : {}),
        }));
        const { done, refused } = await ctx.remember(ops);
        return {
          text: [...done, ...refused.map((reason) => t('没写入：{reason}', { reason }))].join('\n') || t('没有变化'),
          summary: done.length ? done.join(t('；')) : refused.length ? t('没写入：{reason}', { reason: refused[0] }) : t('没有变化'),
        };
      },
    }),

    tool<{
      changes: {
        action: EntityOp['action'];
        scope?: 'series' | 'board';
        id?: string;
        kind?: EntityOp['kind'];
        name?: string;
        summary?: string;
        wiki?: string;
        links?: string[];
        refs?: { item_id?: string; asset_id?: string }[];
        requested_by_user?: boolean;
      }[];
    }>({
      name: 'remember_entity',
      label: msg('设定条目'),
      description:
        '把长期设定记成一个条目：人物、场景、道具或画风。条目只有名字和一句简介会进提示词索引，详细档案写进 wiki（Markdown，支持用 [[e_xxx]] 交叉引用其它设定条目）或挂在条目下的细节记忆（remember 的 entity_id），需要时用 read_memory 按需读取。' +
        'scope board（默认）只属于这块画布；人物、世界观、画风这类整个系列通用的设定用 scope series，系列里每块画布都能看到。' +
        '已经有同名的同类条目就用 update（id 见提示词里的设定条目）；用户改了主意就 update，不要新建。关联的画布节点或素材放 refs。' +
        '用户关掉了自动记忆时，只有用户明确要求才能写，把 requested_by_user 设为 true。不要记画布上已有的内容。\n' +
        '示例：{"changes":[{"action":"add","scope":"series","kind":"character","name":"林晚","summary":"22岁女主，短发，深蓝风衣","wiki":"## 外观\\n短发，常在 [[e_scene1]] 出现。"}]}',
      parameters: {
        type: 'object',
        properties: {
          changes: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            items: {
              type: 'object',
              properties: {
                action: { type: 'string', enum: ['add', 'update', 'delete'] },
                scope: { type: 'string', enum: ['series', 'board'], description: 'series：整个系列共享（人物、世界观、画风）；默认 board：这块画布' },
                id: { type: 'string', description: 'update / delete 时：条目的 id' },
                kind: { type: 'string', enum: ['character', 'scene', 'prop', 'style'], description: '人物 / 场景 / 道具 / 画风' },
                name: { type: 'string', description: '名字，几个字' },
                summary: { type: 'string', description: '一句简介：一眼能认出它是什么' },
                wiki: { type: 'string', description: `可选：结构化 Markdown 详细档案（不超过 ${ENTITY_WIKI_CHARS} 字，可用 [[实体id]] 交叉链接其它设定）` },
                links: {
                  type: 'array',
                  maxItems: MAX_ENTITY_LINKS,
                  description: '可选：关联的其它设定条目 id 列表',
                  items: { type: 'string' },
                },
                refs: {
                  type: 'array',
                  maxItems: 20,
                  description: '关联的画布节点或素材（可选）',
                  items: {
                    type: 'object',
                    properties: {
                      item_id: { type: 'string', description: '画布节点 id' },
                      asset_id: { type: 'string', description: '素材库里的 id' },
                    },
                  },
                },
                requested_by_user: { type: 'boolean', description: '用户明确要求时设 true（可选）' },
              },
              required: ['action'],
            },
          },
        },
        required: ['changes'],
      },
      describe: (a) => t('{n} 个设定条目', { n: a.changes?.length ?? 0 }),
      async run(args, ctx) {
        if (!ctx.rememberEntity) throw new Error(t('这里不能写记忆'));
        const ops = (args.changes ?? []).slice(0, 10).map((c) => ({
          action: c.action,
          ...(c.scope ? { scope: c.scope } : {}),
          ...(c.id ? { id: c.id } : {}),
          ...(c.kind ? { kind: c.kind } : {}),
          ...(c.name ? { name: c.name } : {}),
          ...(c.summary ? { summary: c.summary } : {}),
          ...(c.wiki !== undefined ? { wiki: c.wiki } : {}),
          ...(c.links ? { links: c.links } : {}),
          ...(c.refs
            ? {
                refs: c.refs
                  .map((r) => ({ ...(r.item_id ? { itemId: r.item_id } : {}), ...(r.asset_id ? { assetId: r.asset_id } : {}) }))
                  .filter((r) => r.itemId || r.assetId),
              }
            : {}),
          ...(c.requested_by_user ? { requestedByUser: true } : {}),
        }));
        const { done, refused } = await ctx.rememberEntity(ops);
        return {
          text: [...done, ...refused.map((reason) => t('没写入：{reason}', { reason }))].join('\n') || t('没有变化'),
          summary: done.length ? done.join(t('；')) : refused.length ? t('没写入：{reason}', { reason: refused[0] }) : t('没有变化'),
        };
      },
    }),

    tool<{
      query?: string;
      scope?: 'all' | 'series' | 'board' | 'user';
      entity_id?: string;
      include_history?: boolean;
      limit?: number;
    }>({
      name: 'search_memory',
      readOnly: true,
      parallelSafe: true,
      label: msg('检索记忆'),
      description:
        '在记忆里找东西：按关键词、按挂在哪个设定条目下、按作用域。提示词里只有设定条目的索引，细节和挂在上面的事实要用这个工具或 read_memory 读。' +
        '不传 query 就列出最近的记忆；include_history=true 连已失效、已归档的也找。结果里有 id，可以接着 read_memory 看详情。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词，空格分开多个（可选）' },
          scope: { type: 'string', enum: ['all', 'series', 'board', 'user'], description: '默认 all' },
          entity_id: { type: 'string', description: '只看挂在某个设定条目下的（可选）' },
          include_history: { type: 'boolean', description: '连历史一起找，默认 false' },
          limit: { type: 'number', description: '最多几条，默认 20' },
        },
      },
      describe: (a) => clip(a.query ?? ''),
      async run(args, ctx) {
        if (!ctx.searchMemory) throw new Error(t('这里不能读取记忆'));
        const kinds: Record<string, string> = { character: '人物', scene: '场景', prop: '道具', style: '风格' };
        const hits: MemoryHit[] = await ctx.searchMemory({
          ...(args.query?.trim() ? { text: args.query.trim() } : {}),
          scope: args.scope ?? 'all',
          ...(args.entity_id ? { entityId: args.entity_id } : {}),
          includeHistory: Boolean(args.include_history),
          limit: args.limit,
        });
        if (!hits.length) {
          return { text: '没有找到相关的记忆。试试更短的关键词，或把 include_history 设为 true。', summary: t('没有找到') };
        }
        const lines = hits.map((h) => {
          const what = h.kind === 'entity' ? (h.entityKind ? kinds[h.entityKind] : '设定条目') : '记忆';
          const when = new Date(h.at).toISOString().slice(5, 10);
          const where = h.scope === 'board' ? '画布' : h.scope === 'series' ? '系列' : '偏好';
          return `- [${h.id} · ${what} · ${where} · ${when}${h.active ? '' : ' · 已失效'}${h.pinned ? ' · 置顶' : ''}] ${h.text}${h.entityName ? `（挂在「${h.entityName}」下）` : ''}`;
        });
        return {
          text: `找到 ${hits.length} 条：\n${lines.join('\n')}\n详情用 read_memory <id> 读。`,
          summary: t('找到 {n} 条', { n: hits.length }),
        };
      },
    }),

    tool<{ id: string }>({
      name: 'read_memory',
      readOnly: true,
      label: msg('读取记忆'),
      description:
        '按 id 读一条记忆或设定条目的全文：内容、原因、来源、挂在哪个条目下、关联的节点，以及它替换过的旧条目。id 来自提示词里的「记忆」或 search_memory。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '记忆或设定条目的 id' } },
        required: ['id'],
      },
      describe: (a) => a.id ?? '',
      async run(args, ctx) {
        if (!ctx.readMemory) throw new Error(t('这里不能读取记忆'));
        const id = String(args.id ?? '').trim();
        const text = id ? await ctx.readMemory(id) : undefined;
        if (!text) throw new Error(t('没有 id 为 {id} 的记忆', { id }));
        return { text, summary: t('读取 {id}', { id }) };
      },
    }),

    tool<{ plan: string }>({
      name: 'present_plan',
      readOnly: true,
      label: msg('方案'),
      description:
        '计划模式下，把想好的完整方案交给用户确认：要做什么、分几步、每一步出什么（几张图、几段视频）、大概要多久、还有什么要用户定。用 Markdown 写，写具体，不写空话。' +
        '调用后告诉用户方案在等他确认，然后结束这一轮。用户点「按这个做」后计划模式关闭，你会收到通知再动手；用户不同意时会告诉你要改哪里。',
      parameters: {
        type: 'object',
        properties: { plan: { type: 'string', description: '方案全文（Markdown）' } },
        required: ['plan'],
      },
      describe: () => '',
      async run(args) {
        const plan = String(args.plan ?? '').trim().slice(0, 8000);
        if (!plan) throw new Error(t('方案是空的'));
        return {
          text: '方案已经放在面板上等用户确认。现在告诉用户方案在等他确认，然后结束这一轮。',
          summary: t('等待确认'),
          approval: { title: t('按这个方案做吗？'), detail: '', body: plan, payload: {}, confirm: t('按这个做'), reject: t('再改改') },
        };
      },
      approve: async () => ({ text: '用户确认了方案。', summary: t('已确认方案') }),
    }),
  ];
}
