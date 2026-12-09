/**
 * 时长预估模型：从你自己做完的任务里学「这类事你实际要多久」。
 *
 * 1. 分类：任务自己的 kind（AI 建任务时给、你可以改）→ 没有就按标题关键词兜底。
 * 2. 倍数：每个做完的任务记一个「实际 ÷ 最初预估」，在对数尺度上算（耗时偏差是右偏的，
 *    慢 2 倍和快一半是对称的）。
 *    - 整体倍数先向 1 靠拢，再算每一类；样本少的类向整体靠拢（越多越信自己这一类）。
 *    - 你估的和 AI 估的分开校准（两边偏差常常不一样）。
 *    - 越近的数据越重要：60 天前的样本权重减半。
 * 3. 范围：给一般情况（P50）和不顺的情况（P80）。排日程用 P50，检查能不能赶上截止用 P80。
 * 4. 按单位算：标题里能数出「第 1–8 页」「20 道题」「3000 字」的，按你同类任务的
 *    每页 / 每题 / 每千字用时来算，和倍数法按样本多少加权合起来。
 * 5. 数据质量：实际 / 预估超过 3 倍或不到 1/3 的先不计入（常见原因：忘了停表、没计时就打勾），
 *    你确认「确实这么久」才算；你也可以手动把任何一条排除。
 * 6. 时段：样本够多（≥30）以后，看看「在哪个时段开工」会不会让你变快 / 变慢（只给你和 AI 参考）。
 */
import { PlanTask, TimeLog } from './planning';

export const TASK_KINDS = ['学习复习', '写作', '编程', '阅读', '作业练习', '整理杂事', '其他'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

const KIND_RULES: [TaskKind, RegExp][] = [
  ['编程', /代码|编程|程序|debug|调试|开发|实现|bug|接口|脚本|部署/i],
  ['作业练习', /作业|习题|练习|刷题|题目|做题|真题|quiz|homework|assignment/i],
  ['学习复习', /学|复习|背|记忆|单词|默写|考前|错题|课件|lecture|笔记|网课|听课|预习|看.{0,4}(ppt|PPT|课)/i],
  ['写作', /写|报告|论文|作文|文章|初稿|改稿|润色|大纲|骨架|演讲稿|essay|做.{0,3}(ppt|PPT)|准备.{0,6}(pre|PPT|ppt|展示)/i],
  ['阅读', /读|阅读|文献|看书|看论文|reading/i],
  ['整理杂事', /整理|收拾|回复|邮件|消息|买|取|交|打印|报名|缴费|洗|打扫|预约/],
];

/** 只看标题猜类型（兜底用） */
export function guessKind(title: string): TaskKind {
  for (const [k, re] of KIND_RULES) if (re.test(title)) return k;
  return '其他';
}

export function kindOf(t: Pick<PlanTask, 'title'> & { kind?: string }): TaskKind {
  return (TASK_KINDS as readonly string[]).includes(t.kind ?? '') ? (t.kind as TaskKind) : guessKind(t.title);
}

export function isKind(x: unknown): x is TaskKind {
  return typeof x === 'string' && (TASK_KINDS as readonly string[]).includes(x);
}

// ---------------------------------------------------------------------------
// 单位：从标题里数出工作量
// ---------------------------------------------------------------------------
export type Units = { n: number; unit: '页' | '题' | '千字' | '章' };
const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : CN_NUM[s] ?? NaN);

export function unitsOf(title: string): Units | null {
  const t = title;
  const unitName = (u: string): Units['unit'] | null =>
    /页|p|slide/i.test(u) ? '页' : /题|道/.test(u) ? '题' : /章|节|课|讲|单元|lecture/i.test(u) ? '章' : null;
  // 第 1–8 页 / 1-8页 / p1-8
  let m = t.match(/(?:第\s*|p)?(\d+)\s*[-–—~～到至]\s*(\d+)\s*(页|p|题|道|章|节|课|讲|单元)?/i);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const u = m[3] ? unitName(m[3]) : /页|ppt|slide|课件/i.test(t) ? '页' : null;
    if (u && b >= a && b - a < 500) return { n: b - a + 1, unit: u };
  }
  // 3000 字 / 3k 字
  m = t.match(/(\d+(?:\.\d+)?)\s*(k|千)?\s*字/i);
  if (m) {
    const n = Number(m[1]) * (m[2] ? 1000 : 1);
    if (n >= 100) return { n: Math.round((n / 1000) * 10) / 10, unit: '千字' };
  }
  // 49 页 / 20 道题 / 3 章
  m = t.match(/(?<![A-Za-z\d])(\d+|[一二两三四五六七八九十])\s*(页|道题|道|题|章|节|讲|单元)/);
  if (m) {
    const n = num(m[1]);
    const u = unitName(m[2]);
    if (u && n > 0 && n < 1000) return { n, unit: u };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 样本
// ---------------------------------------------------------------------------
export type Sample = {
  taskId: string;
  title: string;
  kind: TaskKind;
  by: 'ai' | 'me';
  est: number;
  actual: number;
  ratio: number;
  doneAt: string;
  /** 开工的时段（第一次计时的开始时间） */
  startHour?: number;
  units?: Units | null;
  /** 不计入统计（离谱值没确认 / 你手动排除） */
  excluded: boolean;
  /** 离谱值（>3 倍或 <1/3） */
  outlier: boolean;
};

export type EstTask = PlanTask & {
  kind?: string;
  estimateBy?: 'ai' | 'me';
  statsExcluded?: boolean;
  statsConfirmed?: boolean;
};

export function isOutlier(ratio: number) {
  return ratio > 3 || ratio < 1 / 3;
}

export function collectSamples(tasks: EstTask[], logs: TimeLog[]): Sample[] {
  const spent = new Map<string, number>();
  const firstStart = new Map<string, string>();
  for (const l of logs) {
    if (!l.taskId || !(l.minutes > 0)) continue;
    spent.set(l.taskId, (spent.get(l.taskId) ?? 0) + l.minutes);
    const f = firstStart.get(l.taskId);
    if (!f || l.startAt < f) firstStart.set(l.taskId, l.startAt);
  }
  const out: Sample[] = [];
  for (const t of tasks) {
    if (!t.done || t.split || t.exact) continue;
    const actual = spent.get(t.id) ?? 0;
    const est = t.originalEstimateMin ?? t.estimateMin;
    if (actual < 5 || !est || est < 5) continue;
    const ratio = actual / est;
    const outlier = isOutlier(ratio);
    const fs = firstStart.get(t.id);
    out.push({
      taskId: t.id,
      title: t.title,
      kind: kindOf(t),
      by: t.estimateBy === 'ai' ? 'ai' : 'me',
      est,
      actual,
      ratio,
      doneAt: t.doneAt ?? t.createdAt,
      startHour: fs ? new Date(fs).getHours() : undefined,
      units: unitsOf(t.title),
      outlier,
      excluded: !!t.statsExcluded || (outlier && !t.statsConfirmed),
    });
  }
  return out.sort((a, b) => b.doneAt.localeCompare(a.doneAt));
}

// ---------------------------------------------------------------------------
// 模型
// ---------------------------------------------------------------------------
const HALF_LIFE_DAYS = 60;
const K_GLOBAL = 2; // 整体倍数向 1 靠拢的强度（相当于 2 个「刚好准」的虚拟样本）
const K_KIND = 3; // 每一类向整体靠拢的强度
const K_BY = 3; // 你 / AI 的偏差向 0 靠拢的强度
const K_UNIT = 2; // 单位法和倍数法的混合：单位样本 n 个时权重 n/(n+2)
const Z80 = 0.8416;

export type KindStat = { kind: TaskKind; n: number; p50: number; p80: number };
export type UnitStat = { kind: TaskKind; unit: Units['unit']; n: number; minPerUnit: number };
export type EstimateModel = {
  n: number;
  /** 整体倍数（P50） */
  global: number;
  sigma: number;
  kinds: KindStat[];
  /** 你估的 / AI 估的，相对同类平均要再乘的倍数 */
  by: { ai: { n: number; factor: number }; me: { n: number; factor: number } };
  units: UnitStat[];
  /** 开工时段 → 相对平均的倍数（样本 ≥30 才有） */
  slots: { label: string; n: number; factor: number }[];
  samples: Sample[];
  muKind: Record<string, number>;
  muBy: { ai: number; me: number };
};

const r2 = (x: number) => Math.round(x * 100) / 100;

function weightOf(doneAt: string, now: Date) {
  const ms = new Date(doneAt).getTime();
  if (!Number.isFinite(ms)) return 1;
  const age = Math.max(0, (now.getTime() - ms) / 86400000);
  return Math.pow(0.5, age / HALF_LIFE_DAYS);
}

export function buildModel(tasks: EstTask[], logs: TimeLog[], now = new Date()): EstimateModel {
  const samples = collectSamples(tasks, logs);
  const used = samples.filter(s => !s.excluded);
  const xs = used.map(s => ({ s, x: Math.log(s.ratio), w: weightOf(s.doneAt, now) }));
  const sw = xs.reduce((a, b) => a + b.w, 0);
  const muG = xs.reduce((a, b) => a + b.w * b.x, 0) / (sw + K_GLOBAL);

  const muKind: Record<string, number> = {};
  const kinds: KindStat[] = [];
  for (const k of TASK_KINDS) {
    const g = xs.filter(v => v.s.kind === k);
    const w = g.reduce((a, b) => a + b.w, 0);
    muKind[k] = (g.reduce((a, b) => a + b.w * b.x, 0) + K_KIND * muG) / (w + K_KIND);
  }

  // 你 / AI：在「同类平均」之上的偏差
  const muBy = { ai: 0, me: 0 };
  const byN = { ai: 0, me: 0 };
  for (const who of ['ai', 'me'] as const) {
    const g = xs.filter(v => v.s.by === who);
    byN[who] = g.length;
    const w = g.reduce((a, b) => a + b.w, 0);
    muBy[who] = g.reduce((a, b) => a + b.w * (b.x - muKind[b.s.kind]), 0) / (w + K_BY);
  }

  // 波动：残差的加权标准差（样本少时用 0.4，最低 0.15）
  let sigma = 0.4;
  if (xs.length >= 4) {
    const v = xs.reduce((a, b) => a + b.w * (b.x - muKind[b.s.kind] - muBy[b.s.by]) ** 2, 0) / Math.max(1e-9, sw);
    const n = xs.length;
    // 样本少时向 0.4 靠拢
    sigma = Math.max(0.15, Math.sqrt((v * n + 0.16 * 4) / (n + 4)));
  }

  for (const k of TASK_KINDS) {
    const n = xs.filter(v => v.s.kind === k).length;
    if (!n) continue;
    kinds.push({ kind: k, n, p50: r2(Math.exp(muKind[k])), p80: r2(Math.exp(muKind[k] + Z80 * sigma)) });
  }

  // 单位速度：同类 + 同单位，对数平均的「分钟 / 单位」
  const units: UnitStat[] = [];
  const ukey = new Map<string, { kind: TaskKind; unit: Units['unit']; v: { x: number; w: number }[] }>();
  for (const { s, w } of xs) {
    if (!s.units) continue;
    const key = `${s.kind}|${s.units.unit}`;
    const g = ukey.get(key) ?? { kind: s.kind, unit: s.units.unit, v: [] };
    g.v.push({ x: Math.log(s.actual / s.units.n), w });
    ukey.set(key, g);
  }
  for (const g of ukey.values()) {
    const w = g.v.reduce((a, b) => a + b.w, 0);
    units.push({ kind: g.kind, unit: g.unit, n: g.v.length, minPerUnit: Math.round(Math.exp(g.v.reduce((a, b) => a + b.w * b.x, 0) / w) * 10) / 10 });
  }

  // 时段（只做参考）
  const slots: EstimateModel['slots'] = [];
  if (xs.length >= 30) {
    const slotOf = (h: number) => (h >= 5 && h < 12 ? '上午' : h >= 12 && h < 18 ? '下午' : '晚上');
    for (const label of ['上午', '下午', '晚上']) {
      const g = xs.filter(v => v.s.startHour !== undefined && slotOf(v.s.startHour) === label);
      if (g.length < 5) continue;
      const res = g.reduce((acc, v) => acc + (v.x - muKind[v.s.kind] - muBy[v.s.by]), 0) / (g.length + 3);
      slots.push({ label, n: g.length, factor: r2(Math.exp(res)) });
    }
  }

  return {
    n: used.length,
    global: r2(Math.exp(muG)),
    sigma: Math.round(sigma * 100) / 100,
    kinds,
    by: { ai: { n: byN.ai, factor: r2(Math.exp(muBy.ai)) }, me: { n: byN.me, factor: r2(Math.exp(muBy.me)) } },
    units,
    slots,
    samples,
    muKind,
    muBy,
  };
}

const clampRatio = (x: number) => Math.min(2.5, Math.max(0.5, x));

export type Prediction = { p50: number; p80: number; how: string };

/**
 * 这个任务一共大概要多久（分钟，含已经做了的部分）。
 * 精确（你亲口说的时长）不校准；设了手动系数就只乘手动系数。
 */
export function predictTask(t: EstTask, m: EstimateModel, override?: number): Prediction {
  const est = Math.max(5, t.estimateMin);
  if (t.exact) return { p50: est, p80: est, how: '你给的时长' };
  if (override && override > 0) {
    const v = Math.max(5, Math.round(est * override));
    return { p50: v, p80: Math.round(v * Math.exp(Z80 * m.sigma)), how: `手动系数 ×${override}` };
  }
  const kind = kindOf(t);
  const by: 'ai' | 'me' = t.estimateBy === 'ai' ? 'ai' : 'me';
  const mu = (m.muKind[kind] ?? 0) + (m.muBy[by] ?? 0);
  let logP50 = Math.log(est) + Math.log(clampRatio(Math.exp(mu)));
  let how = m.n ? `${kind} ×${r2(clampRatio(Math.exp(mu)))}` : '还没有数据，按预估';
  const u = unitsOf(t.title);
  const us = u ? m.units.find(x => x.kind === kind && x.unit === u.unit) : undefined;
  if (u && us && us.n >= 1) {
    const w = us.n / (us.n + K_UNIT);
    const byUnit = Math.log(Math.max(5, u.n * us.minPerUnit));
    logP50 = w * byUnit + (1 - w) * logP50;
    how = `${u.n}${u.unit} × ${us.minPerUnit} 分钟/${u.unit}（${us.n} 个样本）和倍数法合算`;
  }
  const p50 = Math.max(5, Math.round(Math.exp(logP50)));
  return { p50, p80: Math.max(p50, Math.round(Math.exp(logP50 + Z80 * m.sigma))), how };
}

/** 给 AI 看的几行 */
export function modelForAi(m: EstimateModel): string[] {
  const out: string[] = [];
  if (!m.n) return out;
  out.push(`时长统计：${m.n} 个做完的任务，整体实际 ≈ 预估 × ${m.global}，波动 σ=${m.sigma}（App 排程时已自动按这些校准，你给的 estimateMin 写「正常估计」就好，不要自己再乘）`);
  const ks = m.kinds.filter(k => k.n >= 2).map(k => `${k.kind} ×${k.p50}（不顺 ×${k.p80}，${k.n} 个）`);
  if (ks.length) out.push(`各类型：${ks.join('；')}`);
  const us = m.units.filter(u => u.n >= 2).map(u => `${u.kind}约 ${u.minPerUnit} 分钟/${u.unit}（${u.n} 个）`);
  if (us.length) out.push(`按单位：${us.join('；')}（App 已自动用上，标题写清页数 / 题数就行）`);
  if (m.by.ai.n >= 3) out.push(`AI 估的时长：实际 ≈ 同类平均 × ${m.by.ai.factor}（${m.by.ai.n} 个）`);
  if (m.slots.length) out.push(`开工时段：${m.slots.map(s => `${s.label} ×${s.factor}`).join('、')}（>1 = 这个时段做同样的事更慢）`);
  return out;
}
