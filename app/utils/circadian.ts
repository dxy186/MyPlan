/**
 * 清醒度模型：睡眠科学的「双过程模型」（Borbély 1982；Daan、Beersma & Borbély 1984）。
 *
 *   清醒度 = 生物钟信号 C − 睡眠压力 S
 *
 * - S（睡眠压力）：醒着时按指数慢慢涨（时间常数约 18.2 小时），睡着时按指数清掉（约 4.2 小时）。
 *   所以睡得少，第二天一起床 S 就偏高，整天的清醒度都会往下压；连着几晚少睡会累积。
 * - C（生物钟）：约 24 小时一个周期，傍晚最高、凌晨最低；再加一个 12 小时的小波动，
 *   形成午饭后的低谷（「午后低谷」）。早上型 / 夜猫子型的人，整条 C 往前 / 往后挪。
 * - 用你自己的打分校准：每次你说「累 / 还行 / 有劲」，都和模型在那个时刻的预测比一比，
 *   差多少记下来（越近的记录分量越重），整体偏差和每个时段的偏差分别修正曲线。
 *
 * 作息类型小测用的是简化版晨型-夜型问卷（rMEQ，Adan & Almirall 1991）的 5 道题。
 */
import { ENERGY_SLOTS, EnergyLog, EnergySlotKey, addDays } from './planning';

// ---------------------------------------------------------------------------
// 作息类型（rMEQ 5 题）
// ---------------------------------------------------------------------------
export type Chronotype = {
  /** rMEQ 总分 4–25：≤11 夜猫子型，12–17 中间型，≥18 早上型 */
  score: number;
  /** 生物钟相对中间型往前（负）/ 往后（正）挪几小时 */
  shift: number;
  takenAt: string;
};

export const CHRONO_QUIZ: { q: string; options: { label: string; pts: number }[] }[] = [
  {
    q: '如果第二天完全没安排、不用定闹钟，你自然会在几点醒？',
    options: [
      { label: '5:00–6:30', pts: 5 },
      { label: '6:30–7:45', pts: 4 },
      { label: '7:45–9:45', pts: 3 },
      { label: '9:45–11:00', pts: 2 },
      { label: '11:00 以后', pts: 1 },
    ],
  },
  {
    q: '早上起床后的头半小时，你一般感觉怎么样？',
    options: [
      { label: '很累，脑子转不动', pts: 1 },
      { label: '有点累', pts: 2 },
      { label: '还算清醒', pts: 3 },
      { label: '很清醒', pts: 4 },
    ],
  },
  {
    q: '晚上大概几点你会开始觉得累、想睡觉？',
    options: [
      { label: '20:00–21:00', pts: 5 },
      { label: '21:00–22:15', pts: 4 },
      { label: '22:15–00:45', pts: 3 },
      { label: '00:45–02:00', pts: 2 },
      { label: '02:00 以后', pts: 1 },
    ],
  },
  {
    q: '一天里哪段时间你感觉状态最好？',
    options: [
      { label: '5:00–8:00', pts: 5 },
      { label: '8:00–10:00', pts: 4 },
      { label: '10:00–17:00', pts: 3 },
      { label: '17:00–22:00', pts: 2 },
      { label: '22:00–5:00', pts: 1 },
    ],
  },
  {
    q: '你觉得自己是早上型还是夜猫子型？',
    options: [
      { label: '明显的早上型', pts: 6 },
      { label: '偏早上型', pts: 4 },
      { label: '偏夜猫子型', pts: 2 },
      { label: '明显的夜猫子型', pts: 0 },
    ],
  },
];

export function chronotypeFromAnswers(pts: number[]): Chronotype {
  const score = pts.reduce((s, x) => s + x, 0);
  // 中间型（约 15 分）不挪；每差 1 分挪约 12 分钟，最多 ±2 小时
  const shift = Math.max(-2, Math.min(2, (15 - score) * 0.2));
  return { score, shift: Math.round(shift * 100) / 100, takenAt: new Date().toISOString() };
}
export function chronotypeLabel(c?: Chronotype | null): string {
  if (!c) return '还没测（按中间型算）';
  return c.score >= 22 ? '明显的早上型' : c.score >= 18 ? '偏早上型' : c.score <= 7 ? '明显的夜猫子型' : c.score <= 11 ? '偏夜猫子型' : '中间型';
}

// ---------------------------------------------------------------------------
// 睡眠：几点睡、几点起
// ---------------------------------------------------------------------------
/** 时间都用「小时」，以那一天的 0 点为 0；前一晚 23:30 睡 = -0.5 */
export type Night = { bed: number; wake: number; source: 'log' | 'avg' | 'default' };

/** 早安卡里的入睡分钟（0–1439）→ 相对起床那天 0 点的小时：中午以后的算前一天晚上 */
export const bedHour = (bedMin: number) => (bedMin >= 12 * 60 ? bedMin / 60 - 24 : bedMin / 60);

/** 只记了几点睡 / 几点起、没打分的日子（早安卡点了跳过、只填了起床时间）：存在另一张表里，算曲线时并进来 */
export type SleepTimes = Record<string, { bedMin: number; wakeMin: number }>;
export const SLEEP_TIMES_KEY = '@myplan_sleep_times';
const isSleepLog = (l: EnergyLog) => l.source === 'morning' || l.source === 'sleep';
/** 算曲线用的记录：精力记录 + 只记了睡眠时间的日子（source 'sleep'，不参与校准） */
export function curveLogs(s: { energyLogs: EnergyLog[]; sleepTimes?: SleepTimes }): EnergyLog[] {
  const extra = Object.entries(s.sleepTimes ?? {})
    .filter(([d]) => !s.energyLogs.some(l => l.date === d && l.source === 'morning' && l.wakeMin !== undefined))
    .map(
      ([date, t]) =>
        ({ id: `sleep-${date}`, date, slot: 'dawn', sleepQuality: 0, physical: 0, emotional: 0, cognitive: 0, meaning: 0, score: NaN, source: 'sleep', bedMin: t.bedMin, wakeMin: t.wakeMin, createdAt: `${date}T00:00:00` }) as EnergyLog
    );
  return extra.length ? [...s.energyLogs, ...extra] : s.energyLogs;
}

function nightOfLog(l: EnergyLog): Night | null {
  if (l.bedMin === undefined || l.wakeMin === undefined) return null;
  const bed = bedHour(l.bedMin);
  const wake = l.wakeMin / 60;
  if (wake - bed < 1 || wake - bed > 16) return null;
  return { bed, wake, source: 'log' };
}

/** 平时几点睡、几点起：最近 14 次早安卡的平均；一次都没填过就按设置的一天开始时间、睡 7.5 小时 */
export function usualNight(logs: EnergyLog[], dayStartMin: number, before?: string): Night {
  const ns = logs
    .filter(l => isSleepLog(l) && (!before || l.date < before))
    .sort((a, b) => b.date.localeCompare(a.date))
    .map(nightOfLog)
    .filter((n): n is Night => !!n)
    .slice(0, 14);
  if (!ns.length) {
    const wake = Math.max(5, Math.min(11, dayStartMin / 60 - 0.5));
    return { bed: wake - 7.5, wake, source: 'default' };
  }
  const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  return { bed: avg(ns.map(n => n.bed)), wake: avg(ns.map(n => n.wake)), source: 'avg' };
}

export function nightOf(logs: EnergyLog[], date: string, dayStartMin: number): Night {
  const own = logs.find(l => l.date === date && isSleepLog(l) && l.wakeMin !== undefined) ?? logs.find(l => l.date === date && l.source === 'morning');
  const n = own && nightOfLog(own);
  return n ?? usualNight(logs, dayStartMin, date);
}

// ---------------------------------------------------------------------------
// 双过程模型
// ---------------------------------------------------------------------------
const TAU_WAKE = 18.2; // 醒着时睡眠压力上升的时间常数（小时）
const TAU_SLEEP = 4.2; // 睡着时睡眠压力清掉的时间常数（小时）
const sAwake = (s0: number, h: number) => 1 - (1 - s0) * Math.exp(-h / TAU_WAKE);
const sAsleep = (s0: number, h: number) => s0 * Math.exp(-h / TAU_SLEEP);

/** 起床那一刻的睡眠压力：从平时作息的稳定状态出发，依次过最近 3 晚（少睡会累积成「睡眠债」） */
export function sAtWake(logs: EnergyLog[], date: string, dayStartMin: number): number {
  const usual = usualNight(logs, dayStartMin, date);
  const sleepH = usual.wake - usual.bed;
  // 稳定状态：S_wake = sAsleep(sAwake(S_wake, 24 - sleepH), sleepH)，迭代求
  let s = 0.2;
  for (let i = 0; i < 30; i++) s = sAsleep(sAwake(s, 24 - sleepH), sleepH);
  // s 现在是 3 天前起床时的值；之后每天：从前一天起床醒到这晚入睡，再睡一觉
  for (let k = 2; k >= 0; k--) {
    const d = addDays(date, -k);
    const n = nightOf(logs, d, dayStartMin);
    const prev = nightOf(logs, addDays(d, -1), dayStartMin);
    const awakeH = Math.max(0, n.bed + 24 - prev.wake);
    s = sAsleep(sAwake(s, awakeH), Math.max(0, n.wake - n.bed));
  }
  return s;
}

/** 生物钟信号：中间型傍晚约 18 点最高，凌晨最低；12 小时的小波动让午后（约 14–15 点）有个低谷 */
export function cAt(hour: number, shift = 0): number {
  const t = hour - shift;
  return 0.17 * Math.cos((2 * Math.PI * (t - 18)) / 24) + 0.06 * Math.cos((4 * Math.PI * (t - 8.5)) / 24);
}

/** 原始清醒度（0–10，没校准）：wake / 当前时间都是相对那天 0 点的小时 */
export function rawAlertness(hour: number, wake: number, s0: number, shift = 0): number {
  if (hour < wake) return 2; // 还没起床
  const s = sAwake(s0, hour - wake);
  // 刚起床有约半小时的「睡眠惯性」，脑子还没完全转起来
  const inertia = hour - wake < 1 ? 0.12 * Math.exp(-(hour - wake) / 0.35) : 0;
  const a = cAt(hour, shift) - s - inertia;
  // 换算成 0–10：睡饱（约 8 小时）的上午约 8 分，午后低谷约 6.5，傍晚约 7，半夜约 3
  return Math.max(0, Math.min(10, 10.7 + 11.6 * a));
}

// ---------------------------------------------------------------------------
// 校准：用你的打分修正
// ---------------------------------------------------------------------------
export type Calibration = { bias: number; slotBias: Partial<Record<EnergySlotKey, number>>; n: number };

const hourOfIso = (iso: string) => {
  const d = new Date(iso);
  return d.getHours() + d.getMinutes() / 60;
};
const slotOfHour = (h: number): EnergySlotKey => {
  const x = ((h % 24) + 24) % 24;
  if (x >= 6 && x < 8) return 'dawn';
  if (x >= 8 && x < 11) return 'morning';
  if (x >= 11 && x < 13) return 'noon';
  if (x >= 13 && x < 17) return 'afternoon';
  if (x >= 17 && x < 19) return 'evening';
  if (x >= 19 && x < 23) return 'night';
  return 'late';
};

/** 最近 30 天的打分和模型预测比：整体偏差 + 每个时段的偏差（记录少时往 0 收，避免一两次就把曲线带偏） */
export function calibrate(logs: EnergyLog[], today: string, dayStartMin: number, shift = 0): Calibration {
  const from = addDays(today, -30);
  const res: { r: number; w: number; slot: EnergySlotKey }[] = [];
  const s0Cache = new Map<string, number>();
  for (const l of logs) {
    if (l.date < from || l.date > today || l.source === 'sleep' || typeof l.score !== 'number' || !isFinite(l.score)) continue;
    const n = nightOf(logs, l.date, dayStartMin);
    const h = hourOfIso(l.createdAt);
    if (h < n.wake) continue;
    if (!s0Cache.has(l.date)) s0Cache.set(l.date, sAtWake(logs, l.date, dayStartMin));
    const pred = rawAlertness(h, n.wake, s0Cache.get(l.date) as number, shift);
    const ageDays = (Date.parse(today) - Date.parse(l.date)) / 86400000;
    res.push({ r: l.score - pred, w: Math.pow(0.5, ageDays / 14), slot: slotOfHour(h) });
  }
  const K = 3; // 相当于先有 3 条「偏差为 0」的记录
  const sw = res.reduce((s, x) => s + x.w, 0);
  const bias = res.reduce((s, x) => s + x.r * x.w, 0) / (sw + K);
  const slotBias: Partial<Record<EnergySlotKey, number>> = {};
  for (const sl of ENERGY_SLOTS) {
    const xs = res.filter(x => x.slot === sl.key);
    if (!xs.length) continue;
    const w = xs.reduce((s, x) => s + x.w, 0);
    slotBias[sl.key] = Math.round((xs.reduce((s, x) => s + (x.r - bias) * x.w, 0) / (w + K)) * 100) / 100;
  }
  return { bias: Math.round(bias * 100) / 100, slotBias, n: res.length };
}

// ---------------------------------------------------------------------------
// 一天的清醒曲线
// ---------------------------------------------------------------------------
export type DayCurve = {
  date: string;
  night: Night;
  /** 睡了几小时 */
  sleepH: number;
  /** 起床时的睡眠压力（0–1，越高越缺觉） */
  s0: number;
  shift: number;
  cal: Calibration;
  /** 这天 m 分钟（0–1439）时的清醒度 0–10（已校准，含今天最近一次打分的修正） */
  at: (min: number) => number;
  /** 起床后到 23 点之间最清醒 / 最低谷（不算刚起床那半小时）的时刻（分钟） */
  peakMin: number;
  dipMin: number;
  /** 今天最近一次打分带来的修正（分），会在 2 小时左右慢慢淡掉 */
  anchor?: { min: number; delta: number; score: number };
};

export function dayCurve(logs: EnergyLog[], date: string, opts: { dayStartMin: number; shift?: number; now?: Date; cal?: Calibration }): DayCurve {
  const shift = opts.shift ?? 0;
  const night = nightOf(logs, date, opts.dayStartMin);
  const s0 = sAtWake(logs, date, opts.dayStartMin);
  const cal = opts.cal ?? calibrate(logs, date, opts.dayStartMin, shift);
  const base = (min: number) => {
    const h = min / 60;
    const raw = rawAlertness(h, night.wake, s0, shift);
    return Math.max(0, Math.min(10, raw + cal.bias + (cal.slotBias[slotOfHour(h)] ?? 0)));
  };
  // 今天：最近一次打分（5 小时内）说明「此刻」，和模型差多少，之后按 2 小时的半衰期慢慢回到模型
  let anchor: DayCurve['anchor'];
  const now = opts.now ?? new Date();
  const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  if (date === todayLocal) {
    const last = logs
      .filter(l => l.date === date && l.source !== 'sleep' && Date.parse(l.createdAt) <= now.getTime() && now.getTime() - Date.parse(l.createdAt) < 5 * 3600000)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (last) {
      const m = Math.round(hourOfIso(last.createdAt) * 60);
      anchor = { min: m, delta: Math.round((last.score - base(m)) * 10) / 10, score: last.score };
    }
  }
  const at = (min: number) => {
    let v = base(min);
    if (anchor && min >= anchor.min) v += anchor.delta * Math.pow(0.5, (min - anchor.min) / 120);
    return Math.round(Math.max(0, Math.min(10, v)) * 10) / 10;
  };
  let peakMin = 0;
  let dipMin = 0;
  let pv = -1;
  let dv = 11;
  const from = Math.round((night.wake + 1) * 60);
  for (let m = from; m <= 23 * 60; m += 15) {
    const v = base(m);
    if (v > pv) [pv, peakMin] = [v, m];
    // 低谷只看午饭后到傍晚（夜里越来越困是正常的，不算「低谷」）
    if (m >= 12 * 60 && m <= 17 * 60 && v < dv) [dv, dipMin] = [v, m];
  }
  return { date, night, sleepH: Math.round((night.wake - night.bed) * 10) / 10, s0, shift, cal, at, peakMin, dipMin, anchor };
}

/** 给排程用：每个时段（清晨 / 上午 / …）的平均清醒度 */
export function slotCurve(c: DayCurve): Record<EnergySlotKey, number> {
  const ranges: Record<EnergySlotKey, [number, number]> = {
    dawn: [6, 8],
    morning: [8, 11],
    noon: [11, 13],
    afternoon: [13, 17],
    evening: [17, 19],
    night: [19, 23],
    late: [23, 25],
  };
  const out = {} as Record<EnergySlotKey, number>;
  for (const k of Object.keys(ranges) as EnergySlotKey[]) {
    const [a, b] = ranges[k];
    let s = 0;
    let n = 0;
    for (let m = a * 60; m < b * 60; m += 15) {
      s += c.at(m);
      n++;
    }
    out[k] = Math.round((s / n) * 10) / 10;
  }
  return out;
}

/** 给排程用：每半小时一个值（0, 30, … 1440 分钟），中间线性插值；查一次是常数时间 */
export function halfHourLookup(c: DayCurve): (min: number) => number {
  const v: number[] = [];
  for (let m = 0; m <= 1440; m += 30) v.push(c.at(m));
  return (min: number) => {
    const x = Math.max(0, Math.min(1440, min)) / 30;
    const i = Math.min(47, Math.floor(x));
    return v[i] + (v[i + 1] - v[i]) * (x - i);
  };
}

export const hm = (min: number) => `${Math.floor(min / 60) % 24}:${String(Math.round(min % 60)).padStart(2, '0')}`;
