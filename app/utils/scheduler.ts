/**
 * MyPlan · 双轨排程引擎
 *
 * 进度轨（硬约束）：DDL 倒推、依赖拓扑、关键路径、项目缓冲
 * 精力轨（软约束）：精力曲线匹配耗能、时间盒、强制恢复/玩的时间
 *
 * 纯函数实现，不依赖网络与 UI，便于测试与复用。
 */

import {
  EnergyCost,
  EnergySlotKey,
  ENERGY_SLOTS,
  FixedEvent,
  PlanTask,
  TaskWindow,
  addDays,
  calibrateEstimate,
  diffDays,
  energyLevel,
  hmToMinutes,
  minutesToHM,
  parseDate,
  predictCurve,
  EnergyLog,
  Quadrant,
  quadrantRank,
  weekdayOf,
} from './planning';

export type ScheduleItemType = 'task' | 'fixed' | 'play' | 'rest' | 'buffer' | 'chore';

export type ScheduleItem = {
  id: string;
  date: string;
  startMin: number;
  endMin: number;
  title: string;
  type: ScheduleItemType;
  taskId?: string;
  energyCost?: EnergyCost;
  slotKey?: EnergySlotKey;
  note?: string;
  /** 任务的优先级（四象限），界面上显示成彩色圆点 */
  quadrant?: Quadrant;
};

export type RiskLevel = 'low' | 'medium' | 'high';

export type ScheduleResult = {
  items: ScheduleItem[];
  unscheduled: PlanTask[];
  criticalPath: string[]; // PlanTask.id（关键链）
  risk: { probability: number; level: RiskLevel; message: string };
  bufferMin: number;
  capacityMin: number;
  requiredMin: number;
  golden: EnergySlotKey[];
  low: EnergySlotKey[];
  generatedAt: string;
};

export type ScheduleOptions = {
  /** 每天各时段的清醒度（双过程模型算的，见 circadian.ts）；不填就用历史打卡的平均 */
  curveFor?: (date: string) => Record<EnergySlotKey, number>;
  /** 每个时刻的清醒度（每半小时一个点）：有它时按任务实际占的那段时间打分，而不是只看开始时刻属于哪个大时段 */
  curveAtFor?: (date: string) => (min: number) => number;
  /** 今天从几点开始排（早安卡上的起床时间 + 半小时）；不填用 dayStartMin */
  todayStartMin?: number;
  /**
   * 今天已经定下来的任务段（「今天锁定」）：原样放回时间表，不挪、不重排（哪怕时间已经过去、还没做）；
   * 这些任务只再排剩下的部分。没做完的过了今晚 12 点才顺延。
   */
  preplaced?: ScheduleItem[];
  /** 今天刚打的精力分（几小时内）：今天剩下的时段按它来，不按历史平均 */
  todayEnergy?: number;
  /** 每天费脑（高耗能）任务最多排多少分钟；0 / 不填 = 不限 */
  maxHighMinPerDay?: number;
  /** 今天的费脑上限（按今天的精力算过的）；不填就用 maxHighMinPerDay */
  highCapToday?: number;
  /** 用户手动调过顺序的日子：日期 → 任务 id 的先后顺序 */
  dayOrder?: Record<string, string[]>;
  /** 顺延过来的任务 id：没手动调过顺序的日子里排在最前面 */
  firstIds?: string[];
  startDate: string; // YYYY-MM-DD
  days: number;
  dayStartMin: number; // 例如 8*60
  dayEndMin: number; // 例如 23*60
  bufferRatio: number; // 项目缓冲比例，推荐 0.2-0.3
  maxFocusMin: number; // 时间盒上限，推荐 90
  minFocusMin: number; // 时间盒下限，推荐 45
  breakMin: number; // 时间盒之间的休息，推荐 10
  playMinPerDay: number; // 每天强制"玩"的分钟数
  restDayWeekday?: number; // 每周缓冲日（0-6），当天不排任务
  /** 临时不休息的休息日：照常排 */
  workDates?: string[];
  speedFactor: number; // 速率校准系数（来自时间记录）
  /** 第一天从这个时刻（分钟）之后才排任务，用于「从现在开始重排」 */
  notBeforeMin?: number;
  /** 习惯规则：这个任务在这天只能排在哪些时间段（null = 不限）。定了几点的任务不受影响 */
  allowedFor?: (task: PlanTask, date: string) => Interval[] | null;
};

/** 偏好时段对应的分钟范围 */
const WINDOW_RANGE: Record<TaskWindow, Interval> = {
  morning: { start: 0, end: 12 * 60 },
  afternoon: { start: 12 * 60, end: 18 * 60 },
  evening: { start: 18 * 60, end: 24 * 60 },
};

export const DEFAULT_SCHEDULE_OPTIONS: ScheduleOptions = {
  startDate: '',
  days: 7,
  dayStartMin: 8 * 60,
  dayEndMin: 23 * 60,
  bufferRatio: 0.25,
  maxFocusMin: 90,
  minFocusMin: 45,
  breakMin: 10,
  playMinPerDay: 120,
  restDayWeekday: 0,
  speedFactor: 1,
};

export type Interval = { start: number; end: number };

function subtract(base: Interval[], busy: Interval[]): Interval[] {
  let free = base.slice();
  for (const b of busy) {
    const next: Interval[] = [];
    for (const f of free) {
      if (b.end <= f.start || b.start >= f.end) {
        next.push(f);
        continue;
      }
      if (b.start > f.start) next.push({ start: f.start, end: Math.min(b.start, f.end) });
      if (b.end < f.end) next.push({ start: Math.max(b.end, f.start), end: f.end });
    }
    free = next;
  }
  return free.filter(f => f.end - f.start > 0);
}

function slotKeyOfMinute(minute: number): EnergySlotKey {
  const hour = minute / 60;
  let best: EnergySlotKey = 'morning';
  let bestDist = Infinity;
  for (const s of ENERGY_SLOTS) {
    const h = s.key === 'late' ? hour < 6 ? hour + 24 : hour : hour;
    const target = s.key === 'late' ? 25 : s.hour;
    const dist = Math.abs(h - target);
    if (dist < bestDist) {
      bestDist = dist;
      best = s.key;
    }
  }
  return best;
}

/** 拓扑排序：依赖在前；有环时退化为按原顺序 */
export function topoSort(tasks: PlanTask[]): PlanTask[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const visited = new Set<string>();
  const out: PlanTask[] = [];
  const visit = (t: PlanTask, stack: Set<string>) => {
    if (visited.has(t.id) || stack.has(t.id)) return;
    stack.add(t.id);
    for (const d of t.deps) {
      const dep = byId.get(d);
      if (dep) visit(dep, stack);
    }
    stack.delete(t.id);
    if (!visited.has(t.id)) {
      visited.add(t.id);
      out.push(t);
    }
  };
  tasks.forEach(t => visit(t, new Set()));
  return out;
}

/** 关键链：依赖链上总耗时最长的一条 */
export function criticalPath(tasks: PlanTask[]): string[] {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const memo = new Map<string, { len: number; path: string[] }>();
  const solve = (t: PlanTask): { len: number; path: string[] } => {
    if (memo.has(t.id)) return memo.get(t.id) as { len: number; path: string[] };
    let best = { len: 0, path: [] as string[] };
    for (const d of t.deps) {
      const dep = byId.get(d);
      if (!dep) continue;
      const sub = solve(dep);
      if (sub.len > best.len) best = sub;
    }
    const res = { len: best.len + t.estimateMin, path: [...best.path, t.id] };
    memo.set(t.id, res);
    return res;
  };
  let overall = { len: 0, path: [] as string[] };
  tasks.forEach(t => {
    const r = solve(t);
    if (r.len > overall.len) overall = r;
  });
  return overall.path;
}

/** 精力匹配评分：任务耗能越接近时段精力越好 */
function matchScore(cost: EnergyCost, energy: number): number {
  const want = cost === 'high' ? 9 : cost === 'low' ? 2 : 5.5;
  return -Math.abs(energy - want);
}

function findGaps(
  date: string,
  opts: ScheduleOptions,
  fixed: FixedEvent[],
  extraBusy: Interval[],
  restDay: boolean
): Interval[] {
  const base: Interval[] = [{ start: opts.dayStartMin, end: opts.dayEndMin }];
  const busy: Interval[] = [];
  const wd = weekdayOf(date);
  for (const e of fixed) {
    const matches = e.date ? e.date === date : e.weekday === wd;
    if (matches) busy.push({ start: e.startMin, end: e.endMin });
  }
  busy.push(...extraBusy);
  if (restDay) return [];
  const gaps = subtract(base, busy);
  // 强制恢复期：每天晚上留出"玩"的固定时间，禁止侵占
  if (opts.playMinPerDay > 0) {
    const playStart = Math.max(opts.dayStartMin, opts.dayEndMin - opts.playMinPerDay);
    for (const g of subtract(gaps, [{ start: playStart, end: opts.dayEndMin }])) {
      // 保留
      void g;
    }
    return subtract(gaps, [{ start: playStart, end: opts.dayEndMin }]);
  }
  return gaps;
}

export function generateSchedule(
  tasks: PlanTask[],
  logs: EnergyLog[],
  fixed: FixedEvent[],
  options: ScheduleOptions
): ScheduleResult {
  const opts: ScheduleOptions = { ...DEFAULT_SCHEDULE_OPTIONS, ...options };
  const start = opts.startDate || new Date().toISOString().slice(0, 10);
  const days: string[] = [];
  for (let i = 0; i < opts.days; i++) days.push(addDays(start, i));

  const pending = tasks.filter(t => !t.done);
  const requiredMin = pending.reduce(
    (s, t) => s + (t.exact ? t.estimateMin : calibrateEstimate(t.estimateMin, opts.speedFactor)),
    0
  );
  const bufferMin = Math.round(requiredMin * opts.bufferRatio);

  const ordered = topoSort(pending).sort((a, b) => {
    // 先按优先级：重要紧急 → 不重要紧急 → 重要不紧急 → 不重要不紧急，优先级高的先挑时间
    const qa = quadrantRank(a.quadrant);
    const qb = quadrantRank(b.quadrant);
    if (qa !== qb) return qa - qb;
    const da = a.due ? diffDays(start, a.due) : 999;
    const db = b.due ? diffDays(start, b.due) : 999;
    if (da !== db) return da - db;
    const costRank = (c: EnergyCost) => (c === 'high' ? 0 : c === 'medium' ? 1 : 2);
    if (costRank(a.energyCost) !== costRank(b.energyCost)) return costRank(a.energyCost) - costRank(b.energyCost);
    return b.estimateMin - a.estimateMin;
  });

  // 排序后再保证依赖在前：一个任务被排之前，先把它依赖的（还没排的）任务排上
  {
    const byId = new Map(ordered.map(t => [t.id, t]));
    const placed = new Set<string>();
    const out: PlanTask[] = [];
    const place = (t: PlanTask, stack: Set<string>) => {
      if (placed.has(t.id) || stack.has(t.id)) return;
      stack.add(t.id);
      for (const d of t.deps) {
        const dep = byId.get(d);
        if (dep) place(dep, stack);
      }
      stack.delete(t.id);
      placed.add(t.id);
      out.push(t);
    };
    for (const t of ordered.slice()) place(t, new Set());
    ordered.splice(0, ordered.length, ...out);
  }

  const items: ScheduleItem[] = [];
  const unscheduled: PlanTask[] = [];

  // 每天剩余的可用空档（缓存）
  const dayGaps = new Map<string, Interval[]>();
  const curves = new Map<string, Record<EnergySlotKey, number>>();
  for (const d of days) curves.set(d, opts.curveFor ? opts.curveFor(d) : predictCurve(logs, d));
  // 今天刚打了精力卡：今天各时段都按此刻的状态算（低精力就别塞难的，高精力就趁现在）
  // （用清醒度模型时，此刻的打卡已经算进今天的曲线里了）
  if (opts.todayEnergy !== undefined && !opts.curveFor && curves.has(start)) {
    const c = { ...(curves.get(start) as Record<EnergySlotKey, number>) };
    for (const k of Object.keys(c) as EnergySlotKey[]) c[k] = opts.todayEnergy;
    curves.set(start, c);
  }

  const restBusy = new Map<string, Interval[]>();

  // 缓冲日（默认周日）本来不排任务；但用户明确说了「那天做」的任务（开始日正好是这天），照样排进去，别的任务不进来
  const isRestDay = (d: string) => opts.restDayWeekday !== undefined && weekdayOf(d) === opts.restDayWeekday && !opts.workDates?.includes(d);
  const openRest = new Set(tasks.filter(t => t.notBefore && isRestDay(t.notBefore)).map(t => t.notBefore as string));

  const gapsFor = (d: string): Interval[] => {
    if (!dayGaps.has(d)) {
      const isRest = isRestDay(d) && !openRest.has(d);
      const extra = restBusy.get(d) ?? [];
      let gaps = findGaps(d, d === start && opts.todayStartMin !== undefined ? { ...opts, dayStartMin: opts.todayStartMin } : opts, fixed, extra, isRest);
      if (d === start && opts.notBeforeMin !== undefined) {
        gaps = subtract(gaps, [{ start: 0, end: opts.notBeforeMin }]);
      }
      dayGaps.set(d, gaps);
      if (isRest) {
        items.push({
          id: `rest-${d}`,
          date: d,
          startMin: opts.dayStartMin,
          endMin: opts.dayEndMin,
          title: '缓冲日 / 玩（强制恢复期）',
          type: 'rest',
        });
      }
    }
    return dayGaps.get(d) as Interval[];
  };

  // 先把硬约束写进时间表
  for (const d of days) {
    const wd = weekdayOf(d);
    for (const e of fixed) {
      const matches = e.date ? e.date === d : e.weekday === wd;
      if (matches) {
        items.push({
          id: `fixed-${e.id}-${d}`,
          date: d,
          startMin: e.startMin,
          endMin: e.endMin,
          title: e.title,
          type: 'fixed',
        });
      }
    }
    // 恢复期写进时间表
    if (opts.playMinPerDay > 0) {
      const playStart = Math.max(opts.dayStartMin, opts.dayEndMin - opts.playMinPerDay);
      items.push({
        id: `play-${d}`,
        date: d,
        startMin: playStart,
        endMin: opts.dayEndMin,
        title: '玩的时间（不可侵犯）',
        type: 'play',
      });
    }
  }

  const consume = (d: string, chosen: Interval, need: number, from = chosen.start): Interval | null => {
    const gaps = gapsFor(d);
    const idx = gaps.indexOf(chosen);
    if (idx === -1) return null;
    const begin = Math.max(chosen.start, Math.min(from, chosen.end));
    const take = Math.min(need, chosen.end - begin);
    const used: Interval = { start: begin, end: begin + take };
    const rest = chosen.end - used.end;
    const remaining: Interval[] = [];
    if (begin > chosen.start) remaining.push({ start: chosen.start, end: begin });
    if (rest > 0) remaining.push({ start: used.end, end: chosen.end });
    const next = gaps.slice();
    next.splice(idx, 1, ...remaining);
    dayGaps.set(d, next);
    return used;
  };

  // 每个任务排到的最后一段：有依赖的任务必须排在依赖做完之后
  const lastEnd = new Map<string, { date: string; end: number }>();

  // 今天已经定下来的段：原样放回去，占住那段时间
  const lockedMin = new Map<string, number>();
  for (const it of opts.preplaced ?? []) {
    if (!it.taskId || !days.includes(it.date)) continue;
    items.push({ ...it });
    gapsFor(it.date);
    dayGaps.set(it.date, subtract(gapsFor(it.date), [{ start: it.startMin, end: Math.min(24 * 60, it.endMin + opts.breakMin) }]));
    lockedMin.set(it.taskId, (lockedMin.get(it.taskId) ?? 0) + it.endMin - it.startMin);
    const prev = lastEnd.get(it.taskId);
    if (!prev || diffDays(prev.date, it.date) > 0 || (prev.date === it.date && it.endMin > prev.end)) lastEnd.set(it.taskId, { date: it.date, end: it.endMin });
  }

  // 用户亲手定了「那天几点」的任务：以任务为主，就排在那个时间，哪怕和固定日程冲突（会标出冲突）；
  // 其他自动排的任务会避开它。时间已经过去的，退回自动排。
  const pinnedIds = new Set<string>();
  // 先钉早就定好的，后定的和它撞了再往后挪
  // 正在计时的任务最先钉（它占住从开始计时起的完整一段，后面撞上的定时任务往后顺延），其余按创建先后
  const byCreated = [...ordered].sort((a, b) => Number(!!b.running) - Number(!!a.running) || (a.createdAt || '').localeCompare(b.createdAt || ''));
  for (const task of byCreated) {
    const d = task.notBefore;
    if (task.startMin === undefined || !d || !days.includes(d)) continue;
    if (lockedMin.has(task.id)) continue; // 今天已经定下来了
    if (d === start && opts.notBeforeMin !== undefined && task.startMin < opts.notBeforeMin && !task.running) continue;
    const dur = Math.max(5, task.exact ? task.estimateMin : calibrateEstimate(task.estimateMin, opts.speedFactor));
    // 定了几点的任务也遵守「一次最多专注」：超过就从那个时间起切成几块，中间按「块之间休息」隔开
    const wd = weekdayOf(d);
    let at = task.startMin;
    // 早于作息的「一天从」/ 晚于「一天到」/ 压在玩的时间上：定了几点的是你亲口说的（AI 自己编的时间会被去掉），照你说的排，只标出来
    let earlyNote = '';
    if (at < opts.dayStartMin || at >= opts.dayEndMin - (opts.playMinPerDay || 0)) {
      earlyNote = at < opts.dayStartMin ? '你定的时间，比作息的「一天从」早' : at >= opts.dayEndMin ? '你定的时间，在作息的「一天到」之后' : '你定的时间，占了玩的时间';
    }
    // 和这天已经钉好的任务撞了（两个都定了同一个时间）：顺延到它后面，不叠在一起
    const pinnedThatDay = () => items.filter(i => i.type === 'task' && i.date === d && pinnedIds.has(i.taskId as string));
    let movedFrom: string | null = null;
    for (let guard = 0; guard < 20; guard++) {
      const hit = pinnedThatDay().find(i => i.startMin < at + Math.min(dur, opts.maxFocusMin || dur) && i.endMin > at);
      if (!hit) break;
      movedFrom = movedFrom ?? hit.title;
      at = hit.endMin + opts.breakMin;
    }
    let left = dur;
    let lastIv: Interval | null = null;
    while (left > 0 && at < 24 * 60) {
      const per = opts.maxFocusMin > 0 && left > opts.maxFocusMin ? Math.ceil(left / Math.ceil(left / opts.maxFocusMin)) : left;
      const len = Math.min(left, per, 24 * 60 - at);
      const iv: Interval = { start: at, end: at + len };
      const clash = fixed
        .filter(e => (e.date ? e.date === d : e.weekday === wd) && e.startMin < iv.end && e.endMin > iv.start)
        .map(e => `${e.title} ${fmtRange(e.startMin, e.endMin)}`);
      gapsFor(d);
      dayGaps.set(d, subtract(gapsFor(d), [{ start: iv.start, end: Math.min(24 * 60, iv.end + (left > len ? opts.breakMin : 0)) }]));
      items.push({
        id: `task-${task.id}-${iv.start}-${iv.end}-${d}`,
        date: d,
        startMin: iv.start,
        endMin: iv.end,
        title: task.title,
        type: 'task',
        taskId: task.id,
        energyCost: task.energyCost,
        slotKey: slotKeyOfMinute(iv.start),
        quadrant: task.quadrant,
        note: clash.length
          ? `你定的时间，和固定日程「${clash.join('、')}」冲突`
          : earlyNote
            ? earlyNote
            : movedFrom && iv.start !== task.startMin
            ? `原定 ${String(Math.floor((task.startMin as number) / 60)).padStart(2, '0')}:${String((task.startMin as number) % 60).padStart(2, '0')}，和「${movedFrom}」撞了，顺延到这里`
            : undefined,
      });
      lastIv = iv;
      left -= len;
      at = iv.end + opts.breakMin;
    }
    if (!lastIv) continue;
    const iv = lastIv;
    lastEnd.set(task.id, { date: d, end: iv.end });
    pinnedIds.add(task.id);
  }
  if (pinnedIds.size) ordered.splice(0, ordered.length, ...ordered.filter(t => !pinnedIds.has(t.id)));
  for (const id of lockedMin.keys()) pinnedIds.add(id);
  // 每天已经排了多少分钟费脑的（定了时间的先算进去）
  const highUsed = new Map<string, number>();
  for (const i of items) if (i.type === 'task' && i.energyCost === 'high') highUsed.set(i.date, (highUsed.get(i.date) ?? 0) + i.endMin - i.startMin);

  for (const task of ordered) {
    let remaining = (task.exact ? task.estimateMin : calibrateEstimate(task.estimateMin, opts.speedFactor)) - (lockedMin.get(task.id) ?? 0);
    if (lockedMin.has(task.id) && remaining < 10) continue; // 今天定下来的段已经够了
    let depAfter: { date: string; end: number } | null = null;
    for (const d of task.deps) {
      const e = lastEnd.get(d);
      if (e && (!depAfter || diffDays(depAfter.date, e.date) > 0 || (e.date === depAfter.date && e.end > depAfter.end))) depAfter = e;
    }
    // 找候选日：不晚于 DDL
    const candidates = days.filter(d => {
      if (!task.due) return true;
      const due = parseDate(task.due);
      const dd = parseDate(d);
      if (!due || !dd) return true;
      return dd.getTime() <= due.getTime();
    });
    const afterStart = candidates.filter(d => !task.notBefore || diffDays(task.notBefore, d) >= 0);
    // 「就放在这天做」：只排那天（那天放不下的部分才往后挪，并标出来）
    const dayPin = task.onDay && task.notBefore && days.includes(task.notBefore) ? task.notBefore : null;
    const searchDays = dayPin ? [dayPin] : afterStart.length > 0 ? afterStart : candidates.length > 0 ? candidates : days;
    const win = task.window ? WINDOW_RANGE[task.window] : null;

    // 截止前排不下的：仍然算「排不下」并提示，但把剩下的部分尽快排在截止之后，
    // 免得任务从时间轴上消失（比如今天截止、今晚已经没空了 → 明天一早补上）
    const overflowDays = task.due
      ? days.filter(d => diffDays(task.due as string, d) > 0 && (!task.notBefore || diffDays(task.notBefore, d) >= 0))
      : [];
    const passes: { list: string[]; late: boolean; spill?: boolean }[] = [{ list: searchDays, late: false }];
    // 「就放在这天做」那天放不下：不自己挪到别的日子（你说了哪天就是哪天），排在那天最后面并标出来，要调整你自己改或者问 AI
    if (overflowDays.length > 0 && !dayPin) passes.push({ list: overflowDays, late: true });

    let missedDeadline = false;
    for (const pass of passes) {
    if (pass.late) {
      if (remaining <= 0) break;
      missedDeadline = true;
    }
    let guard = 0;
    while (remaining > 0 && guard++ < 64) {
      // 每块最多「一次最多专注」；最后剩一点就只排剩下的（不会因为「一次至少」把时间凑长）
      // 超过上限就平均切（100 分钟切成 50+50，而不是 90+10）
      const box = remaining > opts.maxFocusMin ? Math.ceil(remaining / Math.ceil(remaining / opts.maxFocusMin)) : remaining;
      let best: { day: string; gap: Interval; from: number; until: number; score: number } | null = null;
      for (const d of pass.list) {
        // 依赖还没做完的日子不能排
        if (depAfter && diffDays(depAfter.date, d) < 0) continue;
        // 缓冲日只给明确说了「那天做」的任务用
        if (openRest.has(d) && task.notBefore !== d) continue;
        const depFloor = depAfter && depAfter.date === d ? depAfter.end + opts.breakMin : 0;
        // 用户指定了「那天几点开始」：那天不早于这个时间，并且优先正好从这个时间开始
        const timeFloor = task.startMin !== undefined && task.notBefore === d ? task.startMin : 0;
        const curve = curves.get(d) as Record<EnergySlotKey, number>;
        // 费脑任务每天有上限（截止就是这天的、定了这天几点的不受限；补截止的也不受限）
        if (task.energyCost === 'high' && !pass.late && task.due !== d && dayPin !== d && !(timeFloor && task.notBefore === d)) {
          const cap = d === start && opts.highCapToday !== undefined ? opts.highCapToday : opts.maxHighMinPerDay ?? 0;
          if (cap > 0 && (highUsed.get(d) ?? 0) + Math.min(box, 30) > cap) continue;
        }
        // 习惯规则（「晚上不做费脑的」「周末上午不学习」…）：只用允许的时间段；定了几点的不受影响
        const allowed = opts.allowedFor && !timeFloor ? opts.allowedFor(task, d) : null;
        for (const g of gapsFor(d)) {
        const pieces = allowed ? allowed.map(a => ({ start: Math.max(g.start, a.start), end: Math.min(g.end, a.end) })).filter(p => p.end > p.start) : [g];
        for (const pc of pieces) {
          // 有偏好时段时，只用空档与该时段重叠的部分
          const from0 = Math.max(win ? Math.max(pc.start, win.start) : pc.start, depFloor, timeFloor);
          const until = win ? Math.min(pc.end, win.end) : pc.end;
          // 疲劳：刚做完一段费脑的，紧接着不塞费脑的——可以在同一个空档里先歇 30 分钟再开始
          const tryFroms = [from0];
          if (task.energyCost === 'high' && opts.maxHighMinPerDay && !timeFloor) tryFroms.push(from0 + 30);
          for (const from of tryFroms) {
            const length = until - from;
            if (length < Math.min(box, opts.minFocusMin)) continue;
            const slot = slotKeyOfMinute(from);
            let score: number;
            const fine = opts.curveAtFor?.(d);
            if (fine) {
              // 看任务实际会占的这段时间（每半小时一个点）的平均清醒度；同样合适时，早一点的稍微优先
              const span = Math.min(box, length);
              let sum = 0;
              let n = 0;
              for (let m = from; m < from + span; m += 30) {
                sum += fine(Math.min(m + 15, from + span));
                n++;
              }
              score = matchScore(task.energyCost, n ? sum / n : fine(from)) - from / 1200;
            } else score = matchScore(task.energyCost, curve[slot]);
            if (task.energyCost !== 'low' && opts.maxHighMinPerDay) {
              const justHigh = items.some(
                i => i.date === d && i.type === 'task' && i.energyCost === 'high' && i.endMin <= from && from - i.endMin <= opts.breakMin + 20
              );
              if (justHigh) score -= task.energyCost === 'high' ? 3 : 1;
              else if (from !== from0) score -= 0.2; // 往后挪一点点的小代价
            }
            // 越早越好：轻微惩罚靠后的日期；已经超过截止的要尽快补，惩罚加重
            // 紧急的（重要紧急 / 不重要紧急）尽量排在最近的日子，并且越早越好
            const urgent = quadrantRank(task.quadrant) <= 1;
            const dayPenalty = -diffDays(start, d) * (pass.late ? 3 : urgent ? 3 : 0.25) - (urgent ? from / 600 : 0);
            const pinBonus = timeFloor && from === timeFloor ? 100 : timeFloor ? 20 - (from - timeFloor) / 60 : 0;
            if (!best || score + dayPenalty + pinBonus > best.score) {
              best = { day: d, gap: g, from, until, score: score + dayPenalty + pinBonus };
            }
          }
        }
        }
      }
      if (!best) break;
      const winEnd = best.until;
      const used = consume(best.day, best.gap, Math.min(box, winEnd - best.from), best.from);
      if (!used) break;
      const slot = slotKeyOfMinute(used.start);
      items.push({
        id: `task-${task.id}-${used.start}-${used.end}-${best.day}`,
        date: best.day,
        startMin: used.start,
        endMin: used.end,
        title: task.title,
        type: 'task',
        taskId: task.id,
        energyCost: task.energyCost,
        slotKey: slot,
        quadrant: task.quadrant,
        ...(pass.late ? { note: `已超过截止（${task.due}），尽快补上` } : pass.spill ? { note: `原定 ${dayPin?.slice(5)} 那天放不下，挪到这里` } : {}),
      });
      // 时间盒之间强制休息
      const gaps = gapsFor(best.day);
      const idx = gaps.findIndex(g => g.start === used.end);
      if (idx !== -1 && opts.breakMin > 0) {
        gaps[idx] = { start: gaps[idx].start + Math.min(opts.breakMin, gaps[idx].end - gaps[idx].start), end: gaps[idx].end };
        if (gaps[idx].end - gaps[idx].start <= 0) gaps.splice(idx, 1);
        dayGaps.set(best.day, gaps);
      }
      remaining -= used.end - used.start;
      if (task.energyCost === 'high') highUsed.set(best.day, (highUsed.get(best.day) ?? 0) + used.end - used.start);
      const prev = lastEnd.get(task.id);
      if (!prev || diffDays(prev.date, best.day) > 0 || (prev.date === best.day && used.end > prev.end)) {
        lastEnd.set(task.id, { date: best.day, end: used.end });
      }
    }
    }
    if (remaining > 0 && dayPin) {
      // 接在那天最后一个安排后面（可能占到玩的时间、甚至超过「一天到」），一直到半夜为止
      const lastOnDay = items
        .filter(i => i.date === dayPin && (i.type === 'task' || i.type === 'fixed'))
        .reduce((m, i) => Math.max(m, i.endMin + opts.breakMin), dayPin === start && opts.notBeforeMin !== undefined ? opts.notBeforeMin : opts.dayStartMin);
      let at = Math.max(lastOnDay, dayPin === start && opts.todayStartMin !== undefined ? opts.todayStartMin : opts.dayStartMin);
      while (remaining > 0 && at < 24 * 60 - 5) {
        const len = Math.min(remaining, opts.maxFocusMin || remaining, 24 * 60 - at);
        items.push({
          id: `task-${task.id}-${at}-${at + len}-${dayPin}`,
          date: dayPin,
          startMin: at,
          endMin: at + len,
          title: task.title,
          type: 'task',
          taskId: task.id,
          energyCost: task.energyCost,
          slotKey: slotKeyOfMinute(at),
          quadrant: task.quadrant,
          note: `⚠️ ${dayPin.slice(5)} 原本的时间排不下，先接在最后面${at + len > opts.dayEndMin - (opts.playMinPerDay || 0) ? '（占了玩的时间）' : ''}；不会自动挪走，要调整可以自己改日期或者问 AI`,
        });
        remaining -= len;
        at += len + opts.breakMin;
      }
      unscheduled.push(task);
      continue;
    }
    if (remaining > 0 || missedDeadline) unscheduled.push(task);
  }

  resequenceDays(items, days, pinnedIds, opts, new Map(tasks.map(t => [t.id, t])));

  // 项目缓冲：在最后一个有 DDL 的日子留出缓冲块（可视化）
  const lastDay = days[days.length - 1];
  if (bufferMin > 0) {
    const gaps = gapsFor(lastDay);
    let left = bufferMin;
    for (const g of gaps) {
      if (left <= 0) break;
      const take = Math.min(left, g.end - g.start);
      items.push({
        id: `buffer-${g.start}-${lastDay}`,
        date: lastDay,
        startMin: g.start,
        endMin: g.start + take,
        title: '项目缓冲（吸收低能量日延误）',
        type: 'buffer',
      });
      left -= take;
    }
  }

  // 容量与风险
  let capacityMin = 0;
  for (const d of days) {
    const isRest = opts.restDayWeekday !== undefined && weekdayOf(d) === opts.restDayWeekday && !opts.workDates?.includes(d);
    if (isRest) continue;
    const wd = weekdayOf(d);
    let busy = opts.playMinPerDay;
    for (const e of fixed) {
      const matches = e.date ? e.date === d : e.weekday === wd;
      if (matches) busy += Math.max(0, e.endMin - e.startMin);
    }
    capacityMin += Math.max(0, opts.dayEndMin - opts.dayStartMin - busy);
  }
  const effective = Math.max(0, capacityMin - bufferMin);
  const ratio = requiredMin / Math.max(1, effective);
  let probability = Math.max(0.05, Math.min(0.98, 1.15 - ratio * 0.55));
  if (unscheduled.length > 0) probability = Math.min(probability, 0.35);
  probability = Math.round(probability * 100) / 100;
  const level: RiskLevel = probability >= 0.8 ? 'low' : probability >= 0.6 ? 'medium' : 'high';
  const message =
    unscheduled.length > 0
      ? `有 ${unscheduled.length} 个任务在 DDL 前排不下，建议压缩质量等级或启用缓冲日。`
      : level === 'low'
      ? '进度健康，按计划执行即可，注意保护恢复期。'
      : level === 'medium'
      ? '有一定风险：优先做关键链任务，低优先任务可降到青铜档。'
      : '风险偏高：建议减少并行、把非关键任务后移，或使用缓冲日。';

  items.sort((a, b) => (a.date === b.date ? a.startMin - b.startMin : a.date < b.date ? -1 : 1));

  const curveToday = curves.get(days[0]) as Record<EnergySlotKey, number>;
  const sortedSlots = ENERGY_SLOTS.map(s => ({ k: s.key, v: curveToday[s.key] })).sort((a, b) => b.v - a.v);

  return {
    items,
    unscheduled,
    criticalPath: criticalPath(pending),
    risk: { probability, level, message },
    bufferMin,
    capacityMin,
    requiredMin,
    golden: sortedSlots.slice(0, 2).map(s => s.k),
    low: sortedSlots.slice(-2).map(s => s.k),
    generatedAt: new Date().toISOString(),
  };
}

/** 质量弹性：根据剩余时间占比给出建议完成等级 */
export function qualityTierFor(remainingMin: number, availableMin: number): 'gold' | 'silver' | 'bronze' {
  if (availableMin <= 0) return 'bronze';
  const r = remainingMin / availableMin;
  if (r <= 0.6) return 'gold';
  if (r <= 0.9) return 'silver';
  return 'bronze';
}

export function fmtRange(startMin: number, endMin: number): string {
  return `${minutesToHM(startMin)}-${minutesToHM(endMin)}`;
}

export { hmToMinutes, minutesToHM, energyLevel };

/**
 * 同一天里自动排的任务按指定顺序重新排开始 / 结束时间：
 * - 手动调过顺序的日子（dayOrder）按用户的顺序；
 * - 没调过的，顺延过来的任务（firstIds）排在最前面，其他保持原来的先后。
 * 只动自动排的任务块；固定日程、定了几点的任务、玩的时间都不动，空档里从原来最早那块的时间起依次排，块之间留休息。
 * 排不下（比如中间被固定日程隔开、放不进去）就保持原样。
 */
export function resequenceDays(
  items: ScheduleItem[],
  days: string[],
  pinnedIds: Set<string>,
  opts: ScheduleOptions,
  tasksById?: Map<string, { deps?: string[] }>
) {
  const first = new Set(opts.firstIds ?? []);
  for (const d of days) {
    const manual = opts.dayOrder?.[d];
    if (!manual?.length && !first.size) continue;
    const movable = items
      // 手动调过顺序的日子：定了几点的任务也跟着用户的顺序走（用户亲手调的顺序优先）
      .filter(i => i.type === 'task' && i.date === d && i.taskId && (manual?.length || !pinnedIds.has(i.taskId)))
      .sort((a, b) => a.startMin - b.startMin);
    if (movable.length < 2) continue;
    const groups: { taskId: string; blocks: ScheduleItem[]; pos: number }[] = [];
    for (const b of movable) {
      const g = groups.find(x => x.taskId === b.taskId);
      if (g) g.blocks.push(b);
      else groups.push({ taskId: b.taskId as string, blocks: [b], pos: groups.length });
    }
    if (groups.length < 2) continue;
    const rank = (g: (typeof groups)[number]) => {
      if (manual?.length) {
        const i = manual.indexOf(g.taskId);
        return i >= 0 ? i : 1000 + g.pos;
      }
      return (first.has(g.taskId) ? 0 : 1000) + g.pos;
    };
    const sorted = groups.slice().sort((a, b) => rank(a) - rank(b));
    // 有先后的（B 依赖 A）不能被排到 A 前面：按依赖关系修正一遍（用户手动调过顺序的日子例外，按他调的来）
    const depsOf = new Map(tasksById ? [...tasksById].map(([id, t]) => [id, t.deps ?? []] as [string, string[]]) : []);
    const desired: typeof groups = [];
    const pending = sorted.slice();
    while (pending.length) {
      if (manual?.length) {
        desired.push(...pending.splice(0));
        break;
      }
      const idx = pending.findIndex(g => !(depsOf.get(g.taskId) ?? []).some(dep => pending.some(p => p !== g && p.taskId === dep)));
      desired.push(...pending.splice(idx < 0 ? 0 : idx, 1));
    }
    if (desired.every((g, i) => g === groups[i])) continue;

    const floor = movable[0].startMin;
    const movableSet = new Set(movable);
    const busy: Interval[] = items
      .filter(i => i.date === d && i.type !== 'buffer' && !movableSet.has(i))
      .map(i => ({ start: i.startMin, end: i.endMin + (i.type === 'task' ? opts.breakMin : 0) }));
    // 原来排到多晚就最多排到多晚（不超过一天结束），不额外占用别的空档
    const ceil = Math.max(opts.dayEndMin, ...movable.map(b => b.endMin));
    let free = subtract([{ start: floor, end: ceil }], busy);
    const placed: { b: ScheduleItem; start: number; end: number }[] = [];
    let cursor = floor;
    let ok = true;
    // 第 k 块不早于原来第 k 块的开始时间：只换顺序，不把下午的整体挤到上午
    const slotStarts = movable.map(b => b.startMin);
    let k = 0;
    for (const g of desired) {
      for (const b of g.blocks) {
        const len = b.endMin - b.startMin;
        cursor = Math.max(cursor, slotStarts[k++] ?? cursor);
        const iv = free.find(f => Math.max(f.start, cursor) + len <= f.end);
        if (!iv) {
          ok = false;
          break;
        }
        const s = Math.max(iv.start, cursor);
        placed.push({ b, start: s, end: s + len });
        free = subtract(free, [{ start: s, end: s + len }]);
        cursor = s + len + opts.breakMin;
      }
      if (!ok) break;
    }
    if (!ok) continue;
    for (const p of placed) {
      p.b.startMin = p.start;
      p.b.endMin = p.end;
      p.b.id = `task-${p.b.taskId}-${p.start}-${p.end}-${d}`;
      p.b.slotKey = slotKeyOfMinute(p.start);
      if (pinnedIds.has(p.b.taskId as string) && p.b.note && !p.b.note.includes('截止')) p.b.note = '按你调的顺序重新排了时间';
    }
  }
}
