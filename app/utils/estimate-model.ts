/**
 * 时长预估模型：从你自己做完的任务里学「这类事你实际要多久」。
 *
 * 骨架是参考类预测（Kahneman / Flyvbjerg）：把任务归到「估错方式相似」的一类，
 * 用这一类过去的实际偏差来校准。参考类由两个维度切出来：
 *   - 布鲁姆认知层级（AI 判断，你可以改）：记忆 → 理解 → 应用 → 分析 → 评价 → 创造；
 *     不怎么需要动脑的整理 / 杂事 / 交东西算「执行」
 *   - 明确度：明确（有可数的终点）/ 开放（做到「够好」为止）
 * 在这之上叠几个从你数据里学的修正（研究上低估最严重的情况）：
 *   - 第一次做（以前没做完过类似的）
 *   - 规模（预估越长，往往低估越多）：按「预估每翻一倍」算
 *   - AI 估的（和你自己估的偏差常常不一样）
 * 耗能（高 / 中 / 低）不参与估时：它管的是「什么时候做、一天放多少」，和动脑层级不是一回事
 * （背 200 个单词是记忆层级但很累，随手写个想法是创造层级但不累）。
 *
 * 统计做法：
 *   - 在对数尺度上算「实际 ÷ 最初预估」（慢 2 倍和快一半对称）
 *   - 分层收缩：每一格向同一层级靠拢，层级向整体靠拢，整体向「刚好准」靠拢；
 *     修正项向 1 靠拢（岭回归），样本少时自动回到 1，并且都有上下限
 *   - 越近的数据越重要：60 天前的样本权重减半
 *   - 波动分明确 / 开放两档；给一般（P50）和不顺（P80）
 *   - 能数页 / 题 / 字的，按你同层级任务的每页 / 每题用时算，和倍数法按样本多少加权合起来
 *   - 离谱值（>3 倍或 <1/3）你确认了才计入
 */
import { PlanTask, TimeLog } from './planning';

export const TASK_KINDS = ['记忆', '理解', '应用', '分析', '评价', '创造', '执行'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];
export type Clarity = 'clear' | 'open';
export const CLARITY_CN: Record<Clarity, string> = { clear: '明确', open: '开放' };
/** 每一层在做什么（给 AI 判断用，也显示给你看） */
export const KIND_HINT: Record<TaskKind, string> = {
  记忆: '记住、背下来、能复述：背单词、背公式、记概念、默写',
  理解: '弄懂意思、能用自己的话讲：学课件、听课、读教材 / 文献、预习',
  应用: '用学过的方法做题或照着步骤做：刷题、写作业、练琴、按教程操作、考试',
  分析: '拆开看结构和关系、找原因：分析数据、写实验结果分析、比较几个理论、debug 找原因',
  评价: '按标准判断好坏并给理由：写评论 / 审稿、批改、权衡方案、复盘、辩论立场',
  创造: '做出新的东西：写论文 / 文章、做 PPT、设计方案、写代码实现功能、做作品',
  执行: '基本不用动脑：整理、交东西、回消息、买东西、打印、杂事',
};

/** 旧版分类 → 布鲁姆层级（只在 AI 还没判断过时临时用） */
const LEGACY: Record<string, TaskKind> = {
  学习复习: '理解',
  阅读: '理解',
  作业练习: '应用',
  写作: '创造',
  编程: '创造',
  整理杂事: '执行',
  输入: '理解',
  练习: '应用',
  产出: '创造',
  解决问题: '分析',
};

const KIND_RULES: [TaskKind, RegExp][] = [
  ['执行', /^(交|提交|上传|打印|缴费|报名|预约)|整理|收拾|回复|邮件|消息|买|取快递|打扫|洗/],
  ['记忆', /背|默写|单词|记忆|记住|闪卡|anki/i],
  ['评价', /评价|评论|审稿|批改|评审|review|复盘|辩论|权衡|比较.{0,4}方案/i],
  ['分析', /分析|debug|调试|排查|找原因|数据处理|结果讨论|对比|比较/i],
  ['创造', /写|报告|论文|作文|文章|初稿|改稿|润色|大纲|骨架|演讲稿|essay|做.{0,3}(ppt|PPT|海报|视频)|准备.{0,6}(pre|PPT|ppt|展示|演讲)|设计|剪辑|开发|实现|编程|代码|创作/i],
  ['应用', /作业|习题|练习|刷.{0,6}题|道题|题目|做题|真题|quiz|homework|assignment|错题|练琴|练字|考试|测验|模考|实验/i],
  ['理解', /学|复习|课件|lecture|笔记|网课|听课|预习|看.{0,4}(ppt|PPT|课|书|论文|视频)|读|阅读|文献|reading/i],
  ['执行', /交|提交|上传|打印/],
];

/** 只看标题猜层级（AI 还没判断时兜底）；猜不出返回 null */
export function guessKindOrNull(title: string): TaskKind | null {
  for (const [k, re] of KIND_RULES) if (re.test(title.trim())) return k;
  return null;
}
export function guessKind(title: string): TaskKind {
  return guessKindOrNull(title) ?? '执行';
}

export function normalizeKind(x: unknown): TaskKind | undefined {
  if (typeof x !== 'string') return undefined;
  if ((TASK_KINDS as readonly string[]).includes(x)) return x as TaskKind;
  return LEGACY[x];
}
export function isKind(x: unknown): boolean {
  return normalizeKind(x) !== undefined;
}

export function kindOf(t: Pick<PlanTask, 'title'> & { kind?: string }): TaskKind {
  return normalizeKind(t.kind) ?? guessKind(t.title);
}

/** 明确度：自己设了就用；没设时——能数出页 / 题 / 字的算明确，分析 / 评价 / 创造算开放，理解看有没有「弄懂 / 研究」 */
export function clarityOf(t: Pick<PlanTask, 'title'> & { kind?: string; clarity?: string }): Clarity {
  if (t.clarity === 'clear' || t.clarity === 'open') return t.clarity;
  if (unitsOf(t.title)) return 'clear';
  const k = kindOf(t);
  if (k === '分析' || k === '评价' || k === '创造') return 'open';
  if (k === '理解' && /弄懂|研究|探索|深入/.test(t.title)) return 'open';
  return 'clear';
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
  let m = t.match(/(?:第\s*|p)?(\d+)\s*[-–—~～到至]\s*(\d+)\s*(页|p|题|道|章|节|课|讲|单元)?/i);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    const u = m[3] ? unitName(m[3]) : /页|ppt|slide|课件/i.test(t) ? '页' : null;
    if (u && b >= a && b - a < 500) return { n: b - a + 1, unit: u };
  }
  m = t.match(/(\d+(?:\.\d+)?)\s*(k|千)?\s*字/i);
  if (m) {
    const n = Number(m[1]) * (m[2] ? 1000 : 1);
    if (n >= 100) return { n: Math.round((n / 1000) * 10) / 10, unit: '千字' };
  }
  m = t.match(/(?<![A-Za-z\d])(\d+|[一二两三四五六七八九十])\s*(页|道题|道|题|章|节|讲|单元)/);
  if (m) {
    const n = num(m[1]);
    const u = unitName(m[2]);
    if (u && n > 0 && n < 1000) return { n, unit: u };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 「做过类似的吗」：去掉页码 / 数字 / 标点后，标题的二字片段重合度
// ---------------------------------------------------------------------------
function stem(title: string) {
  return title
    .replace(/第?\s*\d+\s*[-–—~～到至]\s*\d+\s*(页|题|道|章|节|课|讲)?/g, '')
    .replace(/\d+(\.\d+)?/g, '')
    .replace(/[\s，,。.、:：（）()【】「」"'!！?？~～—–\-#*]/g, '')
    .toLowerCase();
}
function bigrams(s: string) {
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
  if (s.length === 1) out.add(s);
  return out;
}
export function similarTitles(a: string, b: string) {
  const x = stem(a);
  const y = stem(b);
  if (x.length < 2 || y.length < 2) return false;
  if (x.includes(y) || y.includes(x)) return true;
  const A = bigrams(x);
  const B = bigrams(y);
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter) >= 0.4;
}

// ---------------------------------------------------------------------------
// 样本
// ---------------------------------------------------------------------------
export type EstTask = PlanTask & {
  kind?: string;
  clarity?: string;
  estimateBy?: 'ai' | 'me';
  statsExcluded?: boolean;
  statsConfirmed?: boolean;
};

export type Sample = {
  taskId: string;
  title: string;
  kind: TaskKind;
  clarity: Clarity;
  by: 'ai' | 'me';
  novel: boolean;
  est: number;
  actual: number;
  ratio: number;
  doneAt: string;
  startHour?: number;
  units?: Units | null;
  excluded: boolean;
  outlier: boolean;
};

export function isOutlier(ratio: number) {
  return ratio > 3 || ratio < 1 / 3;
}

/** 子任务标题常常只有「第 9–16 页」：带上父任务标题再比 */
function fullTitle(t: EstTask, byId: Map<string, EstTask>) {
  const p = t.parentId ? byId.get(t.parentId) : undefined;
  return p ? `${p.title} ${t.title}` : t.title;
}

/** 在 before 之前有没有做完过类似的（同一层级、标题相似） */
function hasDoneSimilar(t: EstTask, tasks: EstTask[], byId: Map<string, EstTask>, before?: string) {
  const me = fullTitle(t, byId);
  const k = kindOf(t);
  return tasks.some(
    o =>
      o.id !== t.id &&
      o.done &&
      !o.split &&
      (!before || (o.doneAt ?? o.createdAt) < before) &&
      kindOf(o) === k &&
      similarTitles(fullTitle(o, byId), me)
  );
}

export function collectSamples(tasks: EstTask[], logs: TimeLog[]): Sample[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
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
    const doneAt = t.doneAt ?? t.createdAt;
    out.push({
      taskId: t.id,
      title: t.title,
      kind: kindOf(t),
      clarity: clarityOf(t),
      by: t.estimateBy === 'ai' ? 'ai' : 'me',
      novel: !hasDoneSimilar(t, tasks, byId, fs ?? doneAt),
      est,
      actual,
      ratio,
      doneAt,
      startHour: fs ? new Date(fs).getHours() : undefined,
      units: unitsOf(t.title) ?? unitsOf(fullTitle(t, byId)),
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
const K_GLOBAL = 2; // 整体向「刚好准」靠拢（相当于 2 个虚拟样本）
const K_KIND = 3; // 层级向整体靠拢
const K_CELL = 3; // 每一格（层级 × 明确度）向层级靠拢
const K_UNIT = 2; // 单位法权重 n/(n+2)
const LAMBDA = 3; // 修正项的岭惩罚（向 1 靠拢）
const Z80 = 0.8416;
const SIGMA_PRIOR: Record<Clarity, number> = { clear: 0.3, open: 0.5 };
const CLARITIES: Clarity[] = ['clear', 'open'];

export type Cov = 'novel' | 'scale' | 'ai';
const COVS: Cov[] = ['novel', 'scale', 'ai'];
/** 修正项的上下限（乘数） */
const COV_BOUNDS: Record<Cov, [number, number]> = {
  novel: [0.8, 1.8],
  scale: [0.85, 1.3], // 预估每翻一倍
  ai: [0.6, 1.8],
};
export const COV_CN: Record<Cov, string> = {
  novel: '第一次做',
  scale: '规模（预估每翻一倍）',
  ai: 'AI 估的',
};

type Feat = { kind: TaskKind; clarity: Clarity; z: Record<Cov, number> };
function featuresOf(s: { kind: TaskKind; clarity: Clarity; novel: boolean; by: 'ai' | 'me'; est: number }): Feat {
  return {
    kind: s.kind,
    clarity: s.clarity,
    z: {
      novel: s.novel ? 1 : 0,
      scale: Math.log2(Math.max(10, s.est) / 60),
      ai: s.by === 'ai' ? 1 : 0,
    },
  };
}

export type CellStat = { kind: TaskKind; clarity: Clarity; n: number; p50: number; p80: number };
export type CovStat = { key: Cov; name: string; n: number; factor: number };
export type UnitStat = { kind: TaskKind; unit: Units['unit']; n: number; minPerUnit: number };
export type EstimateModel = {
  n: number;
  global: number;
  sigma: Record<Clarity, number>;
  cells: CellStat[];
  /** 每个层级（两档明确度合起来）：给习惯档案 / AI 看 */
  kinds: { kind: TaskKind; n: number; p50: number; p80: number }[];
  covs: CovStat[];
  units: UnitStat[];
  slots: { label: string; n: number; factor: number }[];
  samples: Sample[];
  /** 内部参数 */
  mu: { global: number; kind: Record<string, number>; cell: Record<string, number>; b: Record<Cov, number> };
  tasks: EstTask[];
};

const r2 = (x: number) => Math.round(x * 100) / 100;
const cellKey = (k: string, c: string) => `${k}|${c}`;

function weightOf(doneAt: string, now: Date) {
  const ms = new Date(doneAt).getTime();
  if (!Number.isFinite(ms)) return 1;
  const age = Math.max(0, (now.getTime() - ms) / 86400000);
  return Math.pow(0.5, age / HALF_LIFE_DAYS);
}

const clampB = (c: Cov, b: number) => {
  const [lo, hi] = COV_BOUNDS[c];
  return Math.min(Math.log(hi), Math.max(Math.log(lo), b));
};

export function buildModel(tasks: EstTask[], logs: TimeLog[], now = new Date()): EstimateModel {
  const samples = collectSamples(tasks, logs);
  const used = samples.filter(s => !s.excluded);
  const xs = used.map(s => ({ s, f: featuresOf(s), x: Math.log(s.ratio), w: weightOf(s.doneAt, now) }));

  const b: Record<Cov, number> = { novel: 0, scale: 0, ai: 0 };
  let muG = 0;
  const muK: Record<string, number> = {};
  const muC: Record<string, number> = {};
  for (const k of TASK_KINDS) {
    muK[k] = 0;
    for (const c of CLARITIES) muC[cellKey(k, c)] = 0;
  }
  const covPart = (f: Feat) => COVS.reduce((a, c) => a + b[c] * f.z[c], 0);

  // 交替估计：先算分层均值（扣掉修正项），再算修正项（扣掉分层均值）
  for (let it = 0; it < (xs.length ? 8 : 0); it++) {
    const y = xs.map(v => ({ ...v, y: v.x - covPart(v.f) }));
    const sw = y.reduce((a, v) => a + v.w, 0);
    muG = y.reduce((a, v) => a + v.w * v.y, 0) / (sw + K_GLOBAL);
    for (const k of TASK_KINDS) {
      const g = y.filter(v => v.f.kind === k);
      muK[k] = (g.reduce((a, v) => a + v.w * v.y, 0) + K_KIND * muG) / (g.reduce((a, v) => a + v.w, 0) + K_KIND);
      for (const c of CLARITIES) {
        const h = g.filter(v => v.f.clarity === c);
        muC[cellKey(k, c)] = (h.reduce((a, v) => a + v.w * v.y, 0) + K_CELL * muK[k]) / (h.reduce((a, v) => a + v.w, 0) + K_CELL);
      }
    }
    for (const c of COVS) {
      let nume = 0;
      let den = LAMBDA;
      for (const v of xs) {
        const z = v.f.z[c];
        if (!z) continue;
        const partial = v.x - muC[cellKey(v.f.kind, v.f.clarity)] - COVS.reduce((a, o) => (o === c ? a : a + b[o] * v.f.z[o]), 0);
        nume += v.w * partial * z;
        den += v.w * z * z;
      }
      b[c] = clampB(c, nume / den);
    }
  }

  // 波动：明确 / 开放分开，样本少时向先验靠拢
  const sigma = { ...SIGMA_PRIOR };
  for (const c of CLARITIES) {
    const g = xs.filter(v => v.f.clarity === c);
    if (!g.length) continue;
    const sw = g.reduce((a, v) => a + v.w, 0);
    const v2 = g.reduce((a, v) => a + v.w * (v.x - muC[cellKey(v.f.kind, c)] - covPart(v.f)) ** 2, 0) / Math.max(1e-9, sw);
    const n = g.length;
    sigma[c] = Math.round(Math.max(0.15, Math.sqrt((v2 * n + SIGMA_PRIOR[c] ** 2 * 4) / (n + 4))) * 100) / 100;
  }

  const cells: CellStat[] = [];
  const kinds: EstimateModel['kinds'] = [];
  for (const k of TASK_KINDS) {
    const nk = xs.filter(v => v.f.kind === k).length;
    if (nk) kinds.push({ kind: k, n: nk, p50: r2(Math.exp(muK[k])), p80: r2(Math.exp(muK[k] + Z80 * ((sigma.clear + sigma.open) / 2))) });
    for (const c of CLARITIES) {
      const n = xs.filter(v => v.f.kind === k && v.f.clarity === c).length;
      if (!n) continue;
      const m = muC[cellKey(k, c)];
      cells.push({ kind: k, clarity: c, n, p50: r2(Math.exp(m)), p80: r2(Math.exp(m + Z80 * sigma[c])) });
    }
  }

  const covs: CovStat[] = COVS.map(c => ({
    key: c,
    name: COV_CN[c],
    n: xs.filter(v => (c === 'scale' ? Math.abs(v.f.z.scale) >= 0.5 : v.f.z[c] !== 0)).length,
    factor: r2(Math.exp(b[c])),
  }));

  // 单位速度：同一层级 + 同单位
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
    const w = g.v.reduce((a, v) => a + v.w, 0);
    units.push({ kind: g.kind, unit: g.unit, n: g.v.length, minPerUnit: Math.round(Math.exp(g.v.reduce((a, v) => a + v.w * v.x, 0) / w) * 10) / 10 });
  }

  // 开工时段（只做参考）
  const slots: EstimateModel['slots'] = [];
  if (xs.length >= 30) {
    const slotOf = (h: number) => (h >= 5 && h < 12 ? '上午' : h >= 12 && h < 18 ? '下午' : '晚上');
    for (const label of ['上午', '下午', '晚上']) {
      const g = xs.filter(v => v.s.startHour !== undefined && slotOf(v.s.startHour) === label);
      if (g.length < 5) continue;
      const res = g.reduce((acc, v) => acc + (v.x - muC[cellKey(v.f.kind, v.f.clarity)] - covPart(v.f)), 0) / (g.length + 3);
      slots.push({ label, n: g.length, factor: r2(Math.exp(res)) });
    }
  }

  return {
    n: used.length,
    global: r2(Math.exp(muG)),
    sigma,
    cells,
    kinds,
    covs,
    units,
    slots,
    samples,
    mu: { global: muG, kind: muK, cell: muC, b },
    tasks,
  };
}

const clampRatio = (x: number) => Math.min(3, Math.max(0.5, x));

export type Prediction = { p50: number; p80: number; how: string; novel: boolean };

/**
 * 这个任务一共大概要多久（分钟，含已经做了的部分）。
 * 精确（你亲口说的时长）不校准；设了手动系数就只乘手动系数。
 */
export function predictTask(t: EstTask, m: EstimateModel, override?: number): Prediction {
  const est = Math.max(5, t.estimateMin);
  const clarity = clarityOf(t);
  if (t.exact) return { p50: est, p80: est, how: '你给的时长', novel: false };
  if (override && override > 0) {
    const v = Math.max(5, Math.round(est * override));
    return { p50: v, p80: Math.round(v * Math.exp(Z80 * m.sigma[clarity])), how: `手动系数 ×${override}`, novel: false };
  }
  const kind = kindOf(t);
  const byId = new Map(m.tasks.map(x => [x.id, x]));
  if (!byId.has(t.id)) byId.set(t.id, t);
  const novel = !hasDoneSimilar(t, m.tasks, byId);
  const f = featuresOf({ kind, clarity, novel, by: t.estimateBy === 'ai' ? 'ai' : 'me', est });
  const mu = (m.mu.cell[cellKey(kind, clarity)] ?? 0) + COVS.reduce((a, c) => a + m.mu.b[c] * f.z[c], 0);
  const ratio = clampRatio(Math.exp(mu));
  let logP50 = Math.log(est * ratio);
  const bits = [`${kind}·${CLARITY_CN[clarity]}`];
  for (const c of COVS) {
    const fac = Math.exp(m.mu.b[c] * f.z[c]);
    if (Math.abs(fac - 1) >= 0.05) bits.push(`${c === 'scale' ? '规模' : COV_CN[c]} ×${r2(fac)}`);
  }
  let how = m.n ? `${bits.join('，')} → ×${r2(ratio)}` : `${bits[0]}，还没有数据，按预估`;
  const u = unitsOf(t.title) ?? unitsOf(fullTitle(t, byId));
  const us = u ? m.units.find(x => x.kind === kind && x.unit === u.unit) : undefined;
  if (u && us) {
    const w = us.n / (us.n + K_UNIT);
    logP50 = w * Math.log(Math.max(5, u.n * us.minPerUnit)) + (1 - w) * logP50;
    how += `；并按 ${u.n}${u.unit} × ${us.minPerUnit} 分钟/${u.unit}（${us.n} 个样本）合算`;
  }
  // 第一次做的，不顺那一档再放宽一点（不确定性更大）
  const sig = m.sigma[clarity] * (novel ? 1.25 : 1);
  const p50 = Math.max(5, Math.round(Math.exp(logP50)));
  return { p50, p80: Math.max(p50, Math.round(Math.exp(logP50 + Z80 * sig))), how, novel };
}

/** 给 AI 看的几行 */
export function modelForAi(m: EstimateModel): string[] {
  const out: string[] = [];
  if (!m.n) return out;
  out.push(`时长统计：${m.n} 个做完的任务，整体实际 ≈ 预估 × ${m.global}（App 排程时已经按下面这些自动校准，你给 estimateMin 写「正常估计」就好，不要自己再乘）`);
  const cs = m.cells.filter(c => c.n >= 2).map(c => `${c.kind}·${CLARITY_CN[c.clarity]} ×${c.p50}（不顺 ×${c.p80}，${c.n} 个）`);
  if (cs.length) out.push(`各类：${cs.join('；')}`);
  const cv = m.covs.filter(c => c.n >= 2 && Math.abs(c.factor - 1) >= 0.08).map(c => `${c.name} ×${c.factor}（${c.n} 个）`);
  if (cv.length) out.push(`修正：${cv.join('；')}`);
  const us = m.units.filter(u => u.n >= 2).map(u => `${u.kind}约 ${u.minPerUnit} 分钟/${u.unit}（${u.n} 个）`);
  if (us.length) out.push(`按单位：${us.join('；')}（App 已自动用上，标题写清页数 / 题数就行）`);
  if (m.slots.length) out.push(`开工时段：${m.slots.map(s => `${s.label} ×${s.factor}`).join('、')}（>1 = 这个时段做同样的事更慢）`);
  return out;
}
