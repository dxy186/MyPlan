/**
 * 检查 AI 给的方案有没有违反「作息与排程」设置：
 * - 休息日排了任务（用户这句话里没提那天）
 * - 单段超过「一次最多专注」
 * - 开始早于「一天从」、结束晚于「一天到」或者压进了「玩的时间」
 * 有问题就让 AI 改一次；还不对，App 自己兜底（休息日挪到下一天）。
 */
import { addDays, minutesToHM } from '@/app/utils/planning';

export type RuleSettings = {
  dayStartMin: number;
  dayEndMin: number;
  maxFocusMin: number;
  breakMin: number;
  playMinPerDay?: number;
  restDayWeekday?: number | null;
  workDates?: string[];
};

const WK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const WK_ALIASES: string[][] = [
  ['周日', '周天', '星期日', '星期天', '礼拜日', '礼拜天'],
  ['周一', '星期一', '礼拜一'],
  ['周二', '星期二', '礼拜二'],
  ['周三', '星期三', '礼拜三'],
  ['周四', '星期四', '礼拜四'],
  ['周五', '星期五', '礼拜五'],
  ['周六', '星期六', '礼拜六'],
];

const toMin = (t: unknown): number | null => {
  const m = typeof t === 'string' ? t.match(/^(\d{1,2})[:：](\d{2})$/) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const weekdayOf = (date: string) => new Date(`${date}T12:00:00`).getDay();
const isDate = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

/** 用户这句话里有没有明确提到这一天 */
export function mentionsDay(text: string, date: string, today: string): boolean {
  // 「周日」只算最近的那个周日（今天起 7 天内），不把以后每个周日都算上
  const ahead = Math.round((new Date(`${date}T12:00:00`).getTime() - new Date(`${today}T12:00:00`).getTime()) / 86400000);
  if (ahead >= 0 && ahead < 7 && WK_ALIASES[weekdayOf(date)].some(w => text.includes(w))) return true;
  if (date === today && /今天|今晚|今早/.test(text)) return true;
  if (date === addDays(today, 1) && /明天|明早|明晚/.test(text)) return true;
  if (date === addDays(today, 2) && /后天/.test(text)) return true;
  const m = Number(date.slice(5, 7));
  const d = Number(date.slice(8, 10));
  return (
    text.includes(date) ||
    new RegExp(`(^|[^\\d])${m}[/.-]${d}($|[^\\d])`).test(text) ||
    new RegExp(`${m}月${d}(日|号)`).test(text) ||
    new RegExp(`(^|[^\\d/月])${d}(号|日)`).test(text)
  );
}

type Slot = { label: string; date?: string; startTime?: string; minutes: number; ref: Record<string, unknown>; step?: boolean };

/** 把方案里每一个「哪天几点做多久」拿出来 */
function slotsOf(actions: unknown[]): Slot[] {
  const out: Slot[] = [];
  for (const a of actions as Record<string, any>[]) {
    if (!a || typeof a !== 'object') continue;
    if (a.type === 'add_task' || a.type === 'update_task')
      out.push({ label: String(a.title ?? '任务'), date: a.notBefore, startTime: a.startTime, minutes: Number(a.estimateMin) || 0, ref: a });
    if (a.type === 'add_subtask')
      out.push({ label: String(a.title ?? '子任务'), date: a.date, startTime: a.startTime, minutes: Number(a.estimateMin) || 0, ref: a });
    if (a.type === 'split_task' && Array.isArray(a.steps))
      for (const st of a.steps)
        out.push({ label: String(st?.title ?? '一步'), date: st?.date, startTime: st?.startTime, minutes: Number(st?.estimateMin) || 0, ref: st, step: true });
  }
  return out;
}

/**
 * 用户明确要在休息日做事的那些日子：看这次说的话、引用的内容、最近几条消息
 * （每条按它自己发的那天理解「明天」「周日」）。
 */
export function allowedRestDays(
  se: RuleSettings | null | undefined,
  sources: { text: string; day: string }[],
  today: string,
  horizon = 14
): Set<string> {
  const out = new Set<string>();
  const rd = se?.restDayWeekday;
  if (rd === null || rd === undefined) return out;
  for (let k = 0; k < horizon; k++) {
    const d = addDays(today, k);
    if (weekdayOf(d) !== rd) continue;
    if (se?.workDates?.includes(d)) {
      out.add(d);
      continue;
    }
    if (sources.some(s => s.text && mentionsDay(s.text, d, s.day))) out.add(d);
  }
  return out;
}

/** 这句话里有没有亲口说这个钟点（7:00、7点、7点半、19:30、晚上 7 点…） */
export function saidClock(text: string, min: number): boolean {
  const h = Math.floor(min / 60);
  const m = min % 60;
  const hs = [h, h > 12 ? h - 12 : h];
  for (const x of hs) {
    if (new RegExp(String.raw`(^|[^\d])${x}\s*[:：]\s*${String(m).padStart(2, '0')}`).test(text)) return true;
    if (m === 0 && new RegExp(String.raw`(^|[^\d])${x}\s*点(?!半|\d)`).test(text)) return true;
    if (m === 30 && new RegExp(String.raw`(^|[^\d])${x}\s*点半`).test(text)) return true;
    if (m && new RegExp(String.raw`(^|[^\d])${x}\s*点\s*${m}\s*分?`).test(text)) return true;
  }
  return false;
}

/** 方案违反了哪些作息设置（给 AI 看的话） */
export function planViolations(
  actions: unknown[],
  se: RuleSettings | null | undefined,
  userText: string,
  today: string,
  allowed: Set<string> = new Set()
): string[] {
  if (!se) return [];
  const out: string[] = [];
  const lastEnd = se.dayEndMin - Math.max(0, se.playMinPerDay ?? 0);
  for (const s of slotsOf(actions)) {
    if (se.restDayWeekday !== null && se.restDayWeekday !== undefined && isDate(s.date) && weekdayOf(s.date) === se.restDayWeekday && !allowed.has(s.date) && !mentionsDay(userText, s.date, today))
      out.push(`「${s.label}」排在 ${s.date.slice(5)}（${WK[se.restDayWeekday]}），${WK[se.restDayWeekday]}是休息日，用户没要求这天做`);
    // 整个任务（没拆）超过的系统会自动切块；拆出来的一步太长才要 AI 改
    if (s.step && s.minutes > se.maxFocusMin && s.startTime)
      out.push(`「${s.label}」一段 ${s.minutes} 分钟，超过一次最多专注 ${se.maxFocusMin} 分钟：拆成每步不超过 ${se.maxFocusMin} 分钟的几步，步与步之间至少隔 ${se.breakMin} 分钟`);
    const st = toMin(s.startTime);
    // 用户亲口说的时间：哪怕早于作息、压在玩的时间上，也照他说的来
    if (st !== null && !saidClock(userText, st)) {
      if (st < se.dayStartMin) out.push(`「${s.label}」${s.startTime} 开始，早于一天开始的 ${minutesToHM(se.dayStartMin)}`);
      const len = Math.min(s.minutes || 0, se.maxFocusMin);
      if (st + len > lastEnd)
        out.push(`「${s.label}」${s.startTime} 开始做 ${s.minutes} 分钟，超过了 ${minutesToHM(lastEnd)}（之后是${se.playMinPerDay ? '玩的时间' : '一天结束'}）`);
    }
  }
  // 同一天两段定了时间的挨得太近（没留休息）
  const timed = slotsOf(actions)
    .filter(s => isDate(s.date) && toMin(s.startTime) !== null)
    .map(s => ({ ...s, st: toMin(s.startTime) as number }))
    .sort((a, b) => (a.date as string).localeCompare(b.date as string) || a.st - b.st);
  for (let i = 1; i < timed.length; i++) {
    const p = timed[i - 1];
    const c = timed[i];
    if (p.date === c.date && p.st + Math.min(p.minutes, se.maxFocusMin) + se.breakMin > c.st)
      out.push(`${(c.date as string).slice(5)} 的「${p.label}」和「${c.label}」时间重叠或中间没留 ${se.breakMin} 分钟休息`);
  }
  return [...new Set(out)];
}

/** 兜底：休息日的（用户没提那天的）挪到下一天，返回挪了哪些 */
export function moveOffRestDays(
  actions: unknown[],
  se: RuleSettings | null | undefined,
  userText: string,
  today: string,
  allowed: Set<string> = new Set()
): string[] {
  const rd = se?.restDayWeekday;
  if (rd === null || rd === undefined) return [];
  const moved: string[] = [];
  for (const s of slotsOf(actions)) {
    if (!isDate(s.date) || weekdayOf(s.date) !== rd || allowed.has(s.date) || mentionsDay(userText, s.date, today)) continue;
    const next = addDays(s.date, 1);
    const key = s.ref.type === 'add_task' || s.ref.type === 'update_task' ? 'notBefore' : 'date';
    s.ref[key] = next;
    moved.push(`「${s.label}」${s.date.slice(5)} → ${next.slice(5)}`);
  }
  return moved;
}

/** 方案编辑里输入的日期：11/30、11-30、2026-11-30 → YYYY-MM-DD；不认识返回 null */
export function parseDateInput(v: string, today: string): string | null {
  const t = v.trim();
  if (!t) return null;
  let m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = t.match(/^(\d{1,2})[-/.月](\d{1,2})[日号]?$/);
  if (!m) return null;
  const mm = Number(m[1]);
  const dd = Number(m[2]);
  if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
  let y = Number(today.slice(0, 4));
  const cand = `${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  // 比今天早两个月以上的，当成明年
  if (cand < addDays(today, -60)) y += 1;
  return `${y}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

/** 输入的时间：9:30、0930、9点半 → HH:MM；空 = 不定时间（返回 ''）；不认识返回 null */
export function parseTimeInput(v: string): string | null {
  const t = v.trim().replace('：', ':');
  if (!t) return '';
  let m = t.match(/^(\d{1,2}):(\d{2})$/) || t.match(/^(\d{2})(\d{2})$/);
  if (!m) {
    const c = t.match(/^(\d{1,2})点(半|(\d{1,2})分?)?$/);
    if (c) m = [t, c[1], c[2] === '半' ? '30' : c[3] ?? '00'] as unknown as RegExpMatchArray;
  }
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 24 || mi > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

/** 用户这句话有没有要求拆分 */
export const ASKED_SPLIT = /拆|分步|细化|分解|步骤|分成.{0,4}(步|段|部分)|切成|规划|安排|排一下|排程|帮我排|计划/;

/**
 * 用户没要求拆，AI 却用了 split_task：新任务改回一个 add_task（总时长 = 各步相加，从第一步那天开始）；
 * 拆已有任务的直接去掉。返回去掉 / 合并了哪些。
 */
export function unsplitUnlessAsked(actions: Record<string, any>[], userText: string): { actions: Record<string, any>[]; notes: string[] } {
  if (ASKED_SPLIT.test(userText)) return { actions, notes: [] };
  // 有具体时间表（每一步都写了哪天几点）：照时间表拆成子任务，排在各自的时间段
  const isTimetable = (a: Record<string, any>) =>
    Array.isArray(a.steps) && a.steps.length >= 2 && a.steps.every((st: any) => isDate(st?.date) && toMin(st?.startTime) !== null);
  const notes: string[] = [];
  const out: Record<string, any>[] = [];
  for (const a of actions) {
    if (a?.type !== 'split_task' || !Array.isArray(a.steps) || isTimetable(a)) {
      out.push(a);
      continue;
    }
    if (a.taskId) {
      notes.push(`AI 想把一个已有任务拆成 ${a.steps.length} 步，没拆`);
      continue;
    }
    const steps = a.steps as Record<string, any>[];
    const total = steps.reduce((n, st) => n + (Number(st?.estimateMin) || 0), 0) || 60;
    const firstDate = a.notBefore ?? steps.map(st => st?.date).filter(isDate).sort()[0];
    const first = steps.find(st => st?.date === firstDate);
    out.push({
      type: 'add_task',
      title: String(a.title ?? steps[0]?.title ?? '任务'),
      estimateMin: total,
      energyCost: steps[0]?.energyCost ?? 'medium',
      ...(a.due ? { due: a.due } : {}),
      ...(firstDate ? { notBefore: firstDate } : {}),
      ...(a.startTime ?? first?.startTime ? { startTime: a.startTime ?? first?.startTime } : {}),
      ...(a.tag ? { tag: a.tag } : {}),
      ...(a.quadrant ? { quadrant: a.quadrant } : {}),
      ...(a.goal ? { goal: a.goal } : {}),
      ...(a.exact ? { exact: true } : {}),
    });
    notes.push(`「${a.title ?? '任务'}」没拆，作为一个任务（共 ${total} 分钟）`);
  }
  return { actions: out, notes };
}

type OrderTask = { id: string; title: string; parentId?: string; notBefore?: string; startMin?: number; done?: boolean };
const keyOf = (date?: string, min?: number) => (date ? `${date} ${String(min ?? 9999).padStart(4, '0')}` : '');

/**
 * 子任务的先后顺序（第 1–7 页 → 第 8–14 页 → …）有没有被打乱：
 * - 新拆的步骤：按步骤顺序，日期 / 时间不能倒着排；
 * - 已有的子任务（改完以后）：同一个父任务下，前面的一步不能排在后面那步之后。
 */
export function stepOrderViolations(actions: unknown[], tasksAfter: OrderTask[]): string[] {
  const out: string[] = [];
  for (const a of actions as Record<string, any>[]) {
    if (a?.type !== 'split_task' || !Array.isArray(a.steps)) continue;
    let prev: { k: string; t: string } | null = null;
    for (const st of a.steps) {
      const k = keyOf(st?.date, toMin(st?.startTime) ?? undefined);
      if (!k) continue;
      if (prev && k < prev.k) out.push(`「${st.title}」排在「${prev.t}」前面了，顺序反了：前面的步骤要先做`);
      prev = { k, t: String(st.title) };
    }
  }
  const byParent = new Map<string, OrderTask[]>();
  for (const t of tasksAfter) if (t.parentId && !t.done) (byParent.get(t.parentId) ?? byParent.set(t.parentId, []).get(t.parentId)!).push(t);
  for (const kids of byParent.values()) {
    let prev: { k: string; t: string } | null = null;
    for (const t of kids) {
      const k = keyOf(t.notBefore, t.startMin);
      if (!k || t.startMin === undefined) continue;
      if (prev && k < prev.k) out.push(`「${t.title}」排在了「${prev.t}」前面，顺序反了：要么把「${prev.t}」也往前挪，要么「${t.title}」往后放`);
      prev = { k, t: t.title };
    }
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------
// 用户明确说了「放到某天 / 那天做完」
// ---------------------------------------------------------------------------
const WEEK_CN: Record<string, number> = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 };

/** 这句话里明确说的日子：今天 / 明天 / 后天 / (这|下)周X / 星期X / 礼拜X / 12/13 / 12月13日 */
export function statedDays(text: string, today: string): string[] {
  const out = new Set<string>();
  const base = new Date(`${today}T12:00:00`);
  const wd = base.getDay();
  if (/今天|今晚/.test(text)) out.add(today);
  if (/明天|明早|明晚/.test(text)) out.add(addDays(today, 1));
  if (/后天/.test(text)) out.add(addDays(today, 2));
  for (const m of text.matchAll(/(下下|下|这|本)?(?:周|星期|礼拜)([日天一二三四五六])/g)) {
    const target = WEEK_CN[m[2]];
    // 这周的那天（周一开头）；已经过了就算下一个
    const monOffset = (wd + 6) % 7;
    const tgtOffset = (target + 6) % 7;
    let delta = tgtOffset - monOffset;
    if (m[1] === '下') delta += 7;
    else if (m[1] === '下下') delta += 14;
    else if (delta < 0) delta += 7;
    out.add(addDays(today, delta));
  }
  for (const m of text.matchAll(/(\d{1,2})\s*[/月]\s*(\d{1,2})\s*[日号]?/g)) {
    const d = parseDateInput(`${m[1]}/${m[2]}`, today);
    if (d) out.add(d);
  }
  return [...out];
}

/**
 * 用户说「全都放到周日」「明天做完」：AI 排在这天的任务 / 步骤，截止也设成这天——
 * 那天必须做完，不受每天费脑上限，也不会悄悄挪到第二天（真放不下会提示「截止前排不下」）。
 * 说的是「周日开始 / 周日之前 / 周日以后」就不管。
 */
export function pinToStatedDay(actions: any[], text: string, today: string): { actions: any[]; pinned: number } {
  if (/(今天|明天|后天|周.|星期.|礼拜.|\d+\s*[/月]\s*\d+\s*[日号]?)\s*(开始|起|以后|之后|之前|以前|前|再说)/.test(text)) return { actions, pinned: 0 };
  const days = new Set(statedDays(text, today));
  if (!days.size) return { actions, pinned: 0 };
  let pinned = 0;
  // 「就放在那天做」：排在那天的格子里，不受每天费脑上限；真正的截止日（DDL）不动
  const pin = (x: any, dateKey: string) => {
    const d = x[dateKey];
    if (typeof d !== 'string' || !days.has(d) || x.onDay) return x;
    pinned++;
    return { ...x, onDay: true };
  };
  const out = actions.map(a => {
    if (!a || typeof a !== 'object') return a;
    // 只写了「截止 = 那天」没写哪天做：放到那天就是那天做
    if ((a.type === 'add_task' || a.type === 'update_task') && !a.notBefore && typeof a.due === 'string' && days.has(a.due)) {
      pinned++;
      return { ...a, notBefore: a.due, onDay: true };
    }
    if (a.type === 'add_task' || a.type === 'update_task') return pin(a, 'notBefore');
    if (a.type === 'add_subtask') return pin(a, 'date');
    if (a.type === 'split_task' && Array.isArray(a.steps)) return { ...a, steps: a.steps.map((s: any) => pin(s, 'date')) };
    return a;
  });
  return { actions: out, pinned };
}

// ---------------------------------------------------------------------------
// AI 回复文字里自己编的钟点：你没说几点时删掉，几点只看 App 排的那一份
// ---------------------------------------------------------------------------
const T = String.raw`\d{1,2}\s*[:：]\s*\d{2}`;
const DAYPART = String.raw`(?:凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|今晚|明早|明晚)?\s*`;
// 「一点」也常是「一点点」的意思：汉字的钟点要带「上午 / 下午…」或「半 / 钟 / 整」才算
const CN_HOUR = String.raw`(?:\d{1,2}\s*点(?:半|一刻|三刻|\s*\d{1,2}\s*分)?|(?<=(?:凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|今晚|明早|明晚)\s*)[一二三四五六七八九十两]{1,3}点(?:半)?|[一二三四五六七八九十两]{1,3}点(?:半|钟|整))`;
/** 「09:30–10:50」「9:30 到 10:50」「下午 3 点到 5 点」这类时间段 */
const RANGE_RE = new RegExp(String.raw`\*{0,2}${DAYPART}(?:${T}|${CN_HOUR})\s*(?:[-–—~～至到]|-{1,2})\s*(?:${DAYPART})?(?:${T}|${CN_HOUR})\*{0,2}`, 'g');
/** 单个钟点：「09:30」「下午 3 点」「3 点半」 */
const POINT_RE = new RegExp(String.raw`${DAYPART}(?:${T}|${CN_HOUR})`);

export function stripReplyTimes(reply: string, userText: string, clockRe: RegExp): { text: string; stripped: number } {
  if (!reply || clockRe.test(userText)) return { text: reply, stripped: 0 };
  let stripped = 0;
  const lines = reply.split('\n').map(line => {
    // 时间段：去掉时间，留下做什么（「- **09:30–10:50** 第 21–24 页」→「- 第 21–24 页」）
    let l = line.replace(RANGE_RE, () => {
      stripped++;
      return '';
    });
    // 还剩单个钟点的句子：整句去掉（留半句话会读不通）
    if (POINT_RE.test(l)) {
      const parts = l.split(/(?<=[。！？!?；;])/);
      const kept = parts.filter(p => {
        if (!POINT_RE.test(p)) return true;
        stripped++;
        return false;
      });
      l = kept.join('');
    }
    // 收拾残留的标点 / 空 bullet
    if (l === line) return l;
    return l
      .replace(/^(\s*(?:[-•]|\*(?=\s)))\s*[，,：:\s]*/, '$1 ')
      .replace(/——\s+/g, '——')
      .replace(/\s{2,}/g, ' ')
      .replace(/（\s*）|\(\s*\)/g, '');
  });
  const out = lines
    .filter((l, i) => !(lines[i] !== reply.split('\n')[i] && /^\s*([-•*]\s*)?[，,。：:\s*]*$/.test(l)))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: out, stripped };
}

/**
 * 你给任务说的日子默认是「哪天做」，不是截止：
 * 「复习哲学考试 12/11」「明天写报告」→ 放在那天做；只有说了「截止 / DDL / 之前 / 前交 / 交」才算截止。
 * AI 把这种日子当成截止时，改回「哪天做」。
 */
export function dateMeansDoDay(actions: any[], text: string, today: string): { actions: any[]; fixed: number } {
  if (/截止|ddl|DDL|due|之前|以前|前交|前完成|前做完|交(作业|报告|稿)?|deadline/i.test(text)) return { actions, fixed: 0 };
  const days = new Set(statedDays(text, today));
  if (!days.size) return { actions, fixed: 0 };
  let fixed = 0;
  const out = actions.map(a => {
    if (!a || typeof a !== 'object') return a;
    if ((a.type === 'add_task' || a.type === 'update_task') && typeof a.due === 'string' && days.has(a.due) && (!a.notBefore || a.notBefore < a.due)) {
      fixed++;
      const { due, ...rest } = a;
      return { ...rest, notBefore: due, onDay: true, ...(a.type === 'update_task' ? { due: null } : {}) };
    }
    return a;
  });
  return { actions: out, fixed };
}
