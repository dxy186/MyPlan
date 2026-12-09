/**
 * 后台让 AI 判断任务的布鲁姆认知层级（记忆 / 理解 / 应用 / 分析 / 评价 / 创造 / 执行）和明确度。
 * - 你在任务页 / 日历上手动加的任务、以前的旧任务，都会在几秒内被判断好
 * - AI 方案里新建的任务已经带了层级，不会再判断；你自己改过的也不会动
 * - 没配 AI、或者 AI 出错时，先按标题关键词猜，下次再试
 */
import { callChatJSON, getAiConfig } from '@/app/utils/ai';
import { KIND_HINT, TASK_KINDS, normalizeKind } from '@/app/utils/estimate-model';
import { KEYS, PlanTask, TimeLog, loadJSON } from '@/app/utils/planning';

import { allTasks, commitState, loadPlanState } from './plan-store';

const MAX_PER_CALL = 25;
/** 这次打开 App 里已经试过的（失败的不反复请求） */
const tried = new Set<string>();
let busy = false;

/** 要判断的：还没人定过层级的未完成任务，以及最近 120 天做完、有计时的（统计要用） */
export function pendingForClassify(tasks: PlanTask[], logs: TimeLog[], now = new Date()): PlanTask[] {
  const timed = new Set(logs.filter(l => l.taskId && l.minutes > 0).map(l => l.taskId as string));
  const since = new Date(now.getTime() - 120 * 86400000).toISOString();
  return tasks.filter(
    t =>
      !t.kindBy &&
      !tried.has(t.id) &&
      t.title.trim() &&
      (!t.done || (timed.has(t.id) && (t.doneAt ?? t.createdAt) >= since))
  );
}

export const CLASSIFY_PROMPT = `你帮用户给任务判断「布鲁姆认知层级」：看这件事主要需要他的脑子做什么，不看科目。
${TASK_KINDS.map(k => `- ${k}：${KIND_HINT[k]}`).join('\n')}
同时判断 open：做到「够好」为止、没有可数终点的（写文章、设计、想方案、开放式分析）= true；有页数 / 题数 / 明确交付物的 = false。
子任务会带上父任务名（「父任务 › 这一步」），按这一步本身判断。
只输出 JSON：{"items":[{"id":"…","kind":"记忆|理解|应用|分析|评价|创造|执行","open":true|false}]}，每个任务一条，不要漏。`;

export async function runClassify(): Promise<number> {
  if (busy) return 0;
  busy = true;
  try {
    const cfg = await getAiConfig();
    if (!cfg.apiKey) return 0;
    const state = await loadPlanState();
    const refs = allTasks(state.goals);
    const titleOf = new Map(refs.map(r => [r.task.id, r.task.title]));
    const todo = pendingForClassify(refs.map(r => r.task), await loadJSON<TimeLog[]>(KEYS.timeLogs, [])).slice(0, MAX_PER_CALL);
    if (!todo.length) return 0;
    todo.forEach(t => tried.add(t.id));
    const lines = todo.map(t => {
      const p = t.parentId ? titleOf.get(t.parentId) : undefined;
      return `${t.id} | ${p ? `${p} › ` : ''}${t.title}${t.note ? `（${t.note.slice(0, 40)}）` : ''}`;
    });
    const raw = await callChatJSON<{ items?: { id?: string; kind?: string; open?: boolean }[] }>(
      [
        { role: 'system', content: CLASSIFY_PROMPT },
        { role: 'user', content: `任务（id | 名称）：\n${lines.join('\n')}` },
      ],
      { model: cfg.model }
    );
    const got = new Map<string, { kind: string; open?: boolean }>();
    for (const it of raw?.items ?? []) {
      const k = normalizeKind(it?.kind);
      if (it?.id && k) got.set(String(it.id), { kind: k, open: typeof it.open === 'boolean' ? it.open : undefined });
    }
    if (!got.size) return 0;
    // 重新读一次：判断期间你可能改过任务
    const fresh = await loadPlanState();
    let n = 0;
    for (const r of allTasks(fresh.goals)) {
      const g = got.get(r.task.id);
      if (!g || r.task.kindBy) continue;
      r.task.kind = g.kind;
      r.task.kindBy = 'ai';
      if (g.open !== undefined && !r.task.clarity) r.task.clarity = g.open ? 'open' : 'clear';
      n++;
    }
    if (n) await commitState(fresh);
    return n;
  } catch {
    return 0;
  } finally {
    busy = false;
  }
}
