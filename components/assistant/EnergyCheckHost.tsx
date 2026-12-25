/**
 * 秘书式主动跟进（全应用弹窗，不管在哪个页面）：
 * - 早上第一次打开：早安卡（睡了多久、手环睡眠得分、静息心率、起床后清醒程度）
 * - 一段做完（计时结束），或者排好的一段时间过去了（没计时）：
 *   问「做得怎么样 / 做了多少」→ 记进展（写进时间记录和复盘，按实际速度改预估），
 *   顺便问「累不累 / 专注吗」→ 按此刻精力重排今天。
 */
import React, { useEffect, useRef, useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';

import { KEYS, TimeLog, loadJSON, minutesToHM, saveJSON, todayStr } from '@/app/utils/planning';
import type { ScheduleResult } from '@/app/utils/scheduler';
import { BLOCK_ENDED_EVENT, loadGapTimer } from './gap';
import {
  BLOCK_FEELS,
  BlockFeel,
  CHRONO_QUIZ_EVENT,
  WAKE_FEELS,
  WakeFeel,
  chronoQuizLater,
  clockText,
  needChronoQuiz,
  needMorning,
  parseClock,
  saveBlockCheck,
  saveChronotype,
  saveMorning,
  saveWakeOnly,
  skipMorning,
  usualSleepTimes,
} from './energy-check';
import { CHRONO_QUIZ, chronotypeLabel, hm } from '@/app/utils/circadian';
import { loadScheduleSettings } from '@/components/data/settings';
import { EnergyLevel, TIRED_KINDS, TiredKind, levelOfScore, openEnergyPlan } from './energy-plan';
import { parseProgressRatio } from './progress-parse';
import {
  AssistantAction,
  afterEnergyLogged,
  allTasks,
  applyActions,
  celebrate,
  commitState,
  curveOfDay,
  releaseToday,
  loadPlanState,
  recordProgressLogs,
  spentByTask,
} from './plan-store';

type Follow = {
  taskId: string;
  title: string;
  /** timer：刚计时结束（分钟已经记了）；schedule：排好的时间过去了、没计时 */
  source: 'timer' | 'schedule';
  minutes: number;
  /** 计时时已经点了「整个做完了」 */
  done?: boolean;
  startMin?: number;
  endMin?: number;
};
type Progress = 'done' | 'block' | 'part' | 'none';

const RATIOS = [
  { v: 0.1, label: '一点点' },
  { v: 0.25, label: '1/4' },
  { v: 0.33, label: '1/3' },
  { v: 0.5, label: '一半' },
  { v: 0.67, label: '2/3' },
  { v: 0.75, label: '3/4' },
  { v: 0.9, label: '快做完' },
];
const SPENT = [15, 30, 45, 60];

const WATCH_KEY = '@myplan__follow_watch';
type WatchItem = { id: string; taskId: string; title: string; startMin: number; endMin: number };
type Watch = { date: string; items: WatchItem[]; asked: string[] };

function Chips<T extends string | number>({
  items,
  value,
  onPick,
  wide,
}: {
  items: { v: T; label: string }[];
  value?: T;
  onPick: (v: T) => void;
  wide?: boolean;
}) {
  return (
    <View style={styles.chips}>
      {items.map(i => (
        <TouchableOpacity key={String(i.v)} style={[styles.chip, wide && styles.chipWide, value === i.v && styles.chipOn]} onPress={() => onPick(i.v)}>
          <Text style={[styles.chipText, value === i.v && styles.chipTextOn]}>{i.label}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

const nowMin = () => {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
};

/** 盯着今天排好的任务段：过了结束时间、没计时、没做完的，拿出来问一次 */
async function nextScheduleFollow(): Promise<Follow | null> {
  const today = todayStr();
  let w = await loadJSON<Watch | null>(WATCH_KEY, null);
  if (!w || w.date !== today) w = { date: today, items: [], asked: [] };
  const sch = await loadJSON<ScheduleResult | null>(KEYS.schedule, null);
  const cur = nowMin();
  const st = await loadPlanState();
  const alive = new Map(allTasks(st.goals).map(r => [r.task.id, r.task]));
  // 还没开始的段：以现在的排程为准（任务删了、改了时间、挪了位置，旧的时间就不再问）
  const curKeys = new Set(
    (sch?.items ?? []).filter(i => i.date === today && i.type === 'task' && i.taskId).map(i => `${i.taskId}|${i.startMin}|${i.endMin}`)
  );
  w.items = w.items.filter(x => {
    const t = alive.get(x.taskId);
    // 任务已经删掉 / 变成了父任务（拆开了）：不问
    if (!t || t.split) return false;
    if (x.startMin > cur && !curKeys.has(`${x.taskId}|${x.startMin}|${x.endMin}`)) return false;
    return true;
  });
  // 记下今天还没结束的段（之后重排会把错过的段挪走，所以要提前记住它原来的时间）
  for (const i of sch?.items ?? []) {
    if (i.date !== today || i.type !== 'task' || !i.taskId || i.endMin <= cur) continue;
    if (!w.items.some(x => x.id === i.id)) w.items.push({ id: i.id, taskId: i.taskId, title: i.title, startMin: i.startMin, endMin: i.endMin });
  }
  w.items = w.items.filter(x => x.endMin > cur - 120);
  await saveJSON(WATCH_KEY, w);

  const timer = await loadGapTimer();
  const doneIds = new Set(allTasks(st.goals).filter(r => r.task.done).map(r => r.task.id));
  const logs = await loadJSON<TimeLog[]>(KEYS.timeLogs, []);
  const loggedNear = (it: WatchItem) =>
    logs.some(l => {
      if (l.taskId !== it.taskId) return false;
      const s = new Date(l.startAt);
      const e = new Date(l.endAt || l.startAt);
      if (todayStr() !== today) return false;
      const sm = s.getHours() * 60 + s.getMinutes();
      const em = e.getHours() * 60 + e.getMinutes();
      return s.toDateString() === new Date().toDateString() && sm < it.endMin + 30 && em > it.startMin - 30;
    });
  for (const it of w.items) {
    if (it.endMin > cur || cur - it.endMin > 60) continue; // 刚结束 1 小时内的才问
    if (w.asked.includes(it.id)) continue;
    // 同一个任务今天已经问过就不重复问
    if (w.asked.some(id => w!.items.find(x => x.id === id)?.taskId === it.taskId)) continue;
    if (timer?.taskId === it.taskId || doneIds.has(it.taskId) || loggedNear(it)) {
      w.asked.push(it.id);
      continue;
    }
    w.asked.push(it.id);
    await saveJSON(WATCH_KEY, w);
    return { taskId: it.taskId, title: it.title, source: 'schedule', minutes: it.endMin - it.startMin, startMin: it.startMin, endMin: it.endMin };
  }
  await saveJSON(WATCH_KEY, w);
  return null;
}

export default function EnergyCheckHost() {
  const [mode, setMode] = useState<'morning' | 'follow' | 'quiz' | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [f, setF] = useState<Follow | null>(null);
  const [msg, setMsg] = useState('');
  // 弹窗关掉后在底部显示几秒的结果（「已记下」「✅ 已完成」）
  const [toast, setToast] = useState('');
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = (t: string) => {
    setToast(t);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), t.length > 40 ? 6000 : 3500);
  };
  const [busy, setBusy] = useState(false);
  // 打完分后：精力偏低 / 很好时，问要不要按此刻状态调一下接下来的子任务
  const [nudge, setNudge] = useState<{ level: EnergyLevel; text: string; kind?: TiredKind } | null>(null);
  const nudgeFor = (score: number, low: string, high: string, kind?: TiredKind) => {
    const lv = levelOfScore(score);
    if (lv === 'low') setNudge({ level: 'low', text: low, kind });
    else if (lv === 'high') setNudge({ level: 'high', text: high });
  };
  // 早安卡
  const [bedT, setBedT] = useState('');
  const [wakeT, setWakeT] = useState('');
  const [showBand, setShowBand] = useState(false);
  const [skipAsk, setSkipAsk] = useState(false);
  const [sleepScore, setSleepScore] = useState('');
  const [hr, setHr] = useState('');
  const [feel, setFeel] = useState<WakeFeel | undefined>();
  // 作息类型小测
  const [quizAns, setQuizAns] = useState<(number | undefined)[]>([]);
  const [quizThen, setQuizThen] = useState<'morning' | null>(null);
  const openMorning = async () => {
    try {
      const se = await loadScheduleSettings();
      const u = await usualSleepTimes(se.dayStartMin);
      setBedT(clockText(u.bedMin));
      setWakeT(clockText(u.wakeMin));
    } catch {}
    setFeel(undefined);
    setShowBand(false);
    setSkipAsk(false);
    setSleepScore('');
    setHr('');
    if (await needChronoQuiz()) {
      setQuizAns([]);
      setQuizThen('morning');
      setMode(m => m ?? 'quiz');
    } else setMode(m => m ?? 'morning');
  };
  // 跟进
  const [progress, setProgress] = useState<Progress | undefined>();
  const [ratio, setRatio] = useState<number | undefined>();
  const [note, setNote] = useState('');
  const [spent, setSpent] = useState<number | undefined>();
  const [feel2, setFeel2] = useState<BlockFeel | undefined>();
  const [tired, setTired] = useState<TiredKind | undefined>();

  // 正在问的任务被删掉了：弹窗直接关掉
  useEffect(() => {
    if (!f) return;
    const on = async () => {
      const st = await loadPlanState();
      if (!allTasks(st.goals).some(r => r.task.id === f.taskId) && modeRef.current === 'follow') {
        setMode(null);
        setF(null);
      }
    };
    window.addEventListener('myplan:data-changed', on);
    return () => window.removeEventListener('myplan:data-changed', on);
  }, [f]);

  const openFollow = (x: Follow) => {
    setF(x);
    setProgress(x.done ? 'done' : undefined);
    setRatio(undefined);
    setNote('');
    setSpent(undefined);
    setFeel2(undefined);
    setTired(undefined);
    setMsg('');
    setMode('follow');
  };

  useEffect(() => {
    const tick = async () => {
      if (modeRef.current) return;
      if (await needMorning()) {
        await openMorning();
        return;
      }
      const x = await nextScheduleFollow();
      if (x && !modeRef.current) openFollow(x);
    };
    tick();
    const id = setInterval(tick, 60000);
    const onBlock = (e: Event) => {
      const d = (e as CustomEvent<Follow>).detail;
      if (!d?.taskId) return;
      openFollow({ ...d, source: 'timer' });
    };
    window.addEventListener(BLOCK_ENDED_EVENT, onBlock);
    const onQuiz = () => {
      setQuizAns([]);
      setQuizThen(null);
      setMode('quiz');
    };
    window.addEventListener(CHRONO_QUIZ_EVENT, onQuiz);
    return () => {
      clearInterval(id);
      window.removeEventListener(BLOCK_ENDED_EVENT, onBlock);
      window.removeEventListener(CHRONO_QUIZ_EVENT, onQuiz);
    };
  }, []);

  const toastView = (
    <>
      {toast ? (
        <View pointerEvents="none" style={styles.toastWrap}>
          <View style={styles.toast}>
            <Text style={styles.toastText}>{toast}</Text>
          </View>
        </View>
      ) : null}
      {nudge ? (
        <View pointerEvents="box-none" style={[styles.toastWrap, { bottom: toast ? 90 : 28 }]}>
          <View style={[styles.toast, { flexDirection: 'row', alignItems: 'center', gap: 10 }]}>
            <Text style={styles.toastText}>{nudge.level === 'low' ? '😫' : '⚡'} {nudge.text}</Text>
            <TouchableOpacity
              onPress={() => {
                const { level: lv, kind } = nudge;
                setNudge(null);
                openEnergyPlan(lv, false, kind);
              }}
            >
              <Text style={[styles.toastText, { fontWeight: '800', textDecorationLine: 'underline' }]}>看调整方案</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => setNudge(null)}>
              <Text style={[styles.toastText, { opacity: 0.7 }]}>不用</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}
    </>
  );
  if (!mode) return toastView;

  const close = (delay = 0) => (delay ? setTimeout(() => setMode(null), delay) : setMode(null));

  const num = (s: string) => {
    const n = Number(s.replace(/[^0-9.]/g, ''));
    return s.trim() && isFinite(n) ? n : undefined;
  };

  const bedMin = parseClock(bedT);
  const wakeMin = parseClock(wakeT);
  const sleepH = bedMin !== undefined && wakeMin !== undefined ? (((wakeMin - bedMin + 1440) % 1440) / 60) : undefined;
  const sleepOk = sleepH === undefined || (sleepH >= 1 && sleepH <= 16);

  const finishQuiz = async () => {
    const pts = quizAns as number[];
    const then = quizThen;
    try {
      const c = await saveChronotype(pts);
      await commitState(await loadPlanState());
      showToast(`🧭 你是${chronotypeLabel(c)}（${c.score} 分）。清醒曲线已经按这个调好了，以后可以在 ⚡ 精力走势里重做。`);
    } catch (e: any) {
      showToast(`出错了：${e?.message || e}`);
    }
    setMode(then === 'morning' ? 'morning' : null);
  };

  const saveMorningCard = async () => {
    const input = {
      feel: feel as WakeFeel,
      bedMin,
      wakeMin,
      sleepScore: num(sleepScore) !== undefined ? Math.min(100, num(sleepScore) as number) : undefined,
      restingHr: num(hr),
    };
    // 点了马上关，后台记，记好了在底部提示
    setMode(null);
    try {
      const score = await saveMorning(input);
      await afterEnergyLogged();
      let curveTip = '';
      try {
        const st = await loadPlanState();
        const dc = curveOfDay(st, todayStr());
        curveTip = `按昨晚睡了 ${dc.sleepH} 小时算，今天最清醒约 ${hm(dc.peakMin)}，午后低谷约 ${hm(dc.dipMin)}，费脑的会优先排在清醒的时段。`;
      } catch {}
      showToast(`☀️ 已记下。${curveTip}`);
      nudgeFor(score, '今天起点精力偏低，要不要把今天费脑的子任务挪一挪？', '今天状态不错，要不要把后面几天费脑的提前一些？');
    } catch (e: any) {
      showToast(`出错了：${e?.message || e}`);
    }
  };

  const saveFollow = async () => {
    if (!f) return;
    // 点了马上关；下面用的都是这一刻的选择
    const sel = { progress, ratio: ratio ?? (progress === 'part' ? parseProgressRatio(note) : undefined), note, spent, feel: feel2, tired };
    setMode(null);
    const { progress: pg, ratio: rt, note: nt, spent: sp, feel: fe, tired: tk } = sel;
    try {
      const out: string[] = [];
      // 1) 进展
      const fromSchedule = f.source === 'schedule';
      const actions: AssistantAction[] = [];
      if (pg === 'done' && !f.done) {
        if (fromSchedule) actions.push({ type: 'log_progress', taskId: f.taskId, note: '按计划做完', minutes: f.minutes });
        actions.push({ type: 'complete_task', taskId: f.taskId });
      } else if (pg === 'block') {
        actions.push({ type: 'log_progress', taskId: f.taskId, note: nt.trim() || '这段按计划做完了', ...(fromSchedule ? { minutes: f.minutes } : {}) });
        // 这段做完后，这个任务剩下的不到 10 分钟（或一成）：就算整个做完了
        const st0 = await loadPlanState();
        const t0 = allTasks(st0.goals).find(r => r.task.id === f.taskId)?.task;
        if (t0 && !t0.done) {
          const spentAfter = (spentByTask(st0.timeLogs).get(t0.id) ?? 0) + (fromSchedule ? f.minutes : 0);
          if (t0.estimateMin - spentAfter <= Math.max(10, t0.estimateMin * 0.1)) actions.push({ type: 'complete_task', taskId: f.taskId });
        }
      } else if (pg === 'part') {
        actions.push({
          type: 'log_progress',
          taskId: f.taskId,
          note: nt.trim() || `只做了一部分（约 ${Math.round((rt ?? 0.5) * 100)}%）`,
          ...(rt ? { doneRatio: rt } : {}),
          ...(fromSchedule ? { minutes: sp ?? Math.round(f.minutes / 2) } : {}),
        });
      }
      if (actions.length) {
        const st = await loadPlanState();
        const { next, changes } = applyActions(st, actions);
        await commitState(next);
        await recordProgressLogs(actions);
        out.push(...changes.filter(c => c.ok).map(c => c.summary));
        const completed = actions.some(a => a.type === 'complete_task');
        if (completed) celebrate(f.title);
      } else if (pg === 'none') {
        out.push('好，这段没做，已经往后排了。');
        await releaseToday([f.taskId]);
        await commitState(await loadPlanState());
      }
      // 2) 精力
      if (fe) {
        const st = await loadPlanState();
        const cost = allTasks(st.goals).find(r => r.task.id === f.taskId)?.task.energyCost;
        await saveBlockCheck({ taskId: f.taskId, title: f.title, minutes: f.minutes, feel: fe, tiredKind: fe === 'low' ? tk : undefined, cost });
        await afterEnergyLogged();
        const kindText = tk && fe === 'low' ? { sleepy: '困', mental: '脑子累', unmotivated: '不想动' }[tk] : '';
        nudgeFor(
          BLOCK_FEELS.find(x => x.v === fe)?.score ?? 6,
          kindText ? `${kindText}了，要不要按这个调整一下接下来的子任务？` : '有点累了，要不要调整一下接下来的子任务？',
          '状态挺好，要不要趁现在把后面费脑的提前？',
          fe === 'low' ? tk : undefined
        );
      }
      showToast(out.join('\n') || '已记下。');
    } catch (e: any) {
      showToast(`出错了：${e?.message || e}`);
    }
  };

  const canSave =
    mode === 'follow' &&
    (progress !== undefined || feel2 !== undefined) &&
    !(progress === 'part' && !ratio && !note.trim());

  const progressItems: { v: Progress; label: string }[] = [
    { v: 'done', label: '✅ 这个任务做完了' },
    { v: 'block', label: '这段按计划做完了' },
    { v: 'part', label: '只做了一部分' },
    ...(f?.source === 'schedule' ? [{ v: 'none' as Progress, label: '没做，往后排' }] : []),
  ];

  return (
    <>
    {toastView}
    <Modal transparent visible animationType="fade" onRequestClose={() => setMode(null)}>
      <View style={styles.mask}>
        <View style={styles.card}>
          <ScrollView>
            {mode === 'quiz' ? (
              <>
                <Text style={styles.title}>🧭 先花 30 秒测一下作息类型</Text>
                <Text style={styles.sub}>只做一次。用来知道你是早上型还是夜猫子型，清醒曲线会按这个前后挪（简化版晨型-夜型问卷 rMEQ，5 道题）。</Text>
                {CHRONO_QUIZ.map((qq, qi) => (
                  <View key={qi}>
                    <Text style={styles.q}>
                      {qi + 1}. {qq.q}
                    </Text>
                    <Chips
                      items={qq.options.map((o, oi) => ({ v: oi, label: o.label }))}
                      value={quizAns[qi] === undefined ? undefined : qq.options.findIndex(o => o.pts === quizAns[qi])}
                      onPick={oi => setQuizAns(a => {
                        const n = [...a];
                        n[qi] = qq.options[oi].pts;
                        return n;
                      })}
                    />
                  </View>
                ))}
                <View style={styles.btnRow}>
                  <TouchableOpacity
                    style={[styles.primary, CHRONO_QUIZ.some((_, i) => quizAns[i] === undefined) && styles.disabled]}
                    disabled={CHRONO_QUIZ.some((_, i) => quizAns[i] === undefined)}
                    onPress={finishQuiz}
                  >
                    <Text style={styles.primaryText}>好了</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={styles.skip}
                    onPress={async () => {
                      await chronoQuizLater();
                      setMode(quizThen === 'morning' ? 'morning' : null);
                    }}
                  >
                    <Text style={styles.skipText}>以后再说（先按中间型算）</Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : mode === 'morning' ? (
              <>
                <Text style={styles.title}>☀️ 早安，先看看今天的状态</Text>
                <Text style={styles.sub}>几点睡、几点起决定今天的清醒曲线（什么时候适合做难的）。默认填的是你平时的时间，没变就不用改。</Text>
                <View style={styles.inRow}>
                  <Text style={styles.label}>昨晚</Text>
                  <TextInput style={styles.input} value={bedT} onChangeText={setBedT} placeholder="23:30" placeholderTextColor="#B0BEC5" />
                  <Text style={styles.label}>睡，今天</Text>
                  <TextInput style={styles.input} value={wakeT} onChangeText={setWakeT} placeholder="7:30" placeholderTextColor="#B0BEC5" />
                  <Text style={styles.label}>起</Text>
                  {sleepH !== undefined && sleepOk ? <Text style={styles.hint}>　共 {Math.round(sleepH * 10) / 10} 小时</Text> : null}
                </View>
                {!sleepOk ? <Text style={[styles.hint, { color: '#E53935' }]}>时间好像不对，写成 23:30、7:15 这样</Text> : null}
                <Text style={styles.q}>起床后现在：</Text>
                <Chips items={WAKE_FEELS.map(k => ({ v: k.v, label: k.label }))} value={feel} onPick={setFeel} wide />
                <TouchableOpacity onPress={() => setShowBand(x => !x)}>
                  <Text style={[styles.hint, { marginTop: 10 }]}>{showBand ? '▾' : '▸'} 手环数据（可选）</Text>
                </TouchableOpacity>
                {showBand ? (
                  <View style={styles.inRow}>
                    <Text style={styles.label}>睡眠得分</Text>
                    <TextInput style={styles.input} value={sleepScore} onChangeText={setSleepScore} placeholder="0–100" placeholderTextColor="#B0BEC5" keyboardType="number-pad" />
                    <Text style={[styles.label, { marginLeft: 12 }]}>静息心率</Text>
                    <TextInput style={styles.input} value={hr} onChangeText={setHr} placeholder="次/分" placeholderTextColor="#B0BEC5" keyboardType="number-pad" />
                  </View>
                ) : null}
                {msg ? <Text style={styles.msg}>{msg}</Text> : null}
                <View style={styles.btnRow}>
                  <TouchableOpacity style={[styles.primary, (!feel || !sleepOk || busy) && styles.disabled]} disabled={!feel || !sleepOk || busy} onPress={saveMorningCard}>
                    <Text style={styles.primaryText}>记下，开始今天</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.skip} onPress={() => setSkipAsk(true)}>
                    <Text style={styles.skipText}>今天跳过</Text>
                  </TouchableOpacity>
                </View>
                {skipAsk ? (
                  <View style={styles.skipBox}>
                    <Text style={styles.label}>那只记一下：今天几点起的？（今天从这个时间往后排，清醒曲线也按它算）</Text>
                    <View style={styles.inRow}>
                      <TextInput style={styles.input} value={wakeT} onChangeText={setWakeT} placeholder="7:30" placeholderTextColor="#B0BEC5" />
                      <TouchableOpacity
                        style={[styles.primary, { paddingVertical: 6 }, wakeMin === undefined && styles.disabled]}
                        disabled={wakeMin === undefined}
                        onPress={async () => {
                          setMode(null);
                          try {
                            const se = await loadScheduleSettings();
                            await saveWakeOnly(wakeMin as number, se.dayStartMin);
                            await skipMorning();
                            await commitState(await loadPlanState());
                            showToast(`☀️ 记下了，${clockText(wakeMin as number)} 起床，今天从 ${clockText((wakeMin as number) + 30)} 往后排。`);
                          } catch (e: any) {
                            showToast(`出错了：${e?.message || e}`);
                          }
                        }}
                      >
                        <Text style={styles.primaryText}>记下</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        style={styles.skip}
                        onPress={async () => {
                          await skipMorning();
                          setMode(null);
                        }}
                      >
                        <Text style={styles.skipText}>不填，按平时算</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ) : null}
              </>
            ) : (
              <>
                <Text style={styles.title}>{f?.source === 'schedule' ? '🕘 这段时间过去了' : '✅ 这段结束了'}</Text>
                <Text style={styles.sub}>
                  {f?.source === 'schedule'
                    ? `「${f?.title}」原定 ${minutesToHM(f?.startMin ?? 0)}–${minutesToHM(f?.endMin ?? 0)}，做得怎么样？`
                    : `「${f?.title}」做了 ${f?.minutes} 分钟${f?.done ? '，已经标成完成 🎉' : '，做得怎么样？'}`}
                </Text>
                {!f?.done && (
                  <>
                    <Chips items={progressItems} value={progress} onPick={setProgress} />
                    {progress === 'part' && (
                      <>
                        <Text style={styles.q}>做了什么 / 完成了多少？</Text>
                        <TextInput
                          style={[styles.input, styles.noteInput]}
                          value={note}
                          onChangeText={setNote}
                          placeholder="比如：7 页学了 2 页 / 做了 3/10 题 / 30% / 一半"
                          placeholderTextColor="#B0BEC5"
                        />
                        {(() => {
                          const pr = parseProgressRatio(note);
                          return pr !== undefined && ratio === undefined ? (
                            <Text style={styles.hint}>看出来了：大约完成 {Math.round(pr * 100)}%（不对的话点下面的选一个）</Text>
                          ) : note.trim() && ratio === undefined ? (
                            <Text style={styles.hint}>没看出完成了多少，点一个下面的比例（不点也能记下，只是不会按你的速度重新算）</Text>
                          ) : null;
                        })()}
                        <Chips items={RATIOS} value={ratio} onPick={v => setRatio(ratio === v ? undefined : v)} />
                        {f?.source === 'schedule' && (
                          <>
                            <Text style={styles.q}>大概做了多久？</Text>
                            <Chips items={SPENT.map(m => ({ v: m, label: `${m} 分钟` }))} value={spent} onPick={setSpent} />
                          </>
                        )}
                        <Text style={styles.hint}>会按你的实际速度重新算剩下要多久，并记进复盘。</Text>
                      </>
                    )}
                    {progress === 'block' && (
                      <TextInput
                        style={[styles.input, styles.noteInput]}
                        value={note}
                        onChangeText={setNote}
                        placeholder="做了什么（可不填），比如：学完第 1–7 页"
                        placeholderTextColor="#B0BEC5"
                      />
                    )}
                  </>
                )}
                {progress !== 'none' && (
                  <>
                    <Text style={styles.q}>现在感觉（可不选）</Text>
                    <Chips items={BLOCK_FEELS.map(x => ({ v: x.v, label: x.label }))} value={feel2} onPick={v => setFeel2(feel2 === v ? undefined : v)} />
                    {feel2 === 'low' ? (
                      <>
                        <Text style={styles.hint}>是哪种累？（可不选，选了调整方案会不一样）</Text>
                        <Chips
                          items={TIRED_KINDS.map(k => ({ v: k.v, label: k.label.replace('其实是', '') }))}
                          value={tired}
                          onPick={v => setTired(tired === v ? undefined : v)}
                        />
                      </>
                    ) : null}
                  </>
                )}
                {msg ? <Text style={styles.msg}>{msg}</Text> : null}
                <View style={styles.btnRow}>
                  <TouchableOpacity style={[styles.primary, (!canSave || busy) && styles.disabled]} disabled={!canSave || busy} onPress={saveFollow}>
                    <Text style={styles.primaryText}>记下</Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.skip} onPress={() => setMode(null)}>
                    <Text style={styles.skipText}>跳过</Text>
                  </TouchableOpacity>
                </View>
              </>
            )}
          </ScrollView>
        </View>
      </View>
    </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  mask: { flex: 1, backgroundColor: 'rgba(20, 16, 40, 0.35)', justifyContent: 'center', alignItems: 'center', padding: 20 },
  card: { width: 580, maxWidth: '100%' as unknown as number, maxHeight: '90%' as unknown as number, backgroundColor: '#fff', borderRadius: 16, padding: 20 },
  title: { fontSize: 18, fontWeight: '700', color: '#4A2E7A', marginBottom: 6 },
  sub: { fontSize: 13, color: '#607D8B', lineHeight: 19, marginBottom: 8 },
  q: { fontSize: 13, color: '#37474F', fontWeight: '600', marginTop: 12, marginBottom: 6 },
  hint: { fontSize: 12, color: '#90A4AE', marginTop: 6 },
  inRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  label: { fontSize: 13, color: '#37474F' },
  input: { width: 64, borderWidth: 1, borderColor: '#D6E0EE', borderRadius: 8, paddingVertical: 5, paddingHorizontal: 8, fontSize: 14, textAlign: 'center' },
  noteInput: { width: '100%' as unknown as number, textAlign: 'left', marginTop: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderWidth: 1, borderColor: '#D1C4E9', borderRadius: 14, paddingVertical: 5, paddingHorizontal: 10, backgroundColor: '#FAF7FF' },
  chipWide: { minWidth: 150 },
  chipOn: { backgroundColor: '#7E57C2', borderColor: '#7E57C2' },
  chipText: { fontSize: 12, color: '#5E35B1' },
  chipTextOn: { color: '#fff', fontWeight: '700' },
  msg: { fontSize: 13, color: '#2E7D32', marginTop: 10, lineHeight: 19 },
  btnRow: { flexDirection: 'row', alignItems: 'center', marginTop: 16, gap: 14 },
  primary: { backgroundColor: '#7E57C2', borderRadius: 10, paddingVertical: 9, paddingHorizontal: 18 },
  primaryText: { color: '#fff', fontWeight: '700' },
  disabled: { opacity: 0.4 },
  skip: { padding: 6 },
  skipText: { color: '#90A4AE', fontSize: 13 },
  skipBox: { marginTop: 12, padding: 10, borderRadius: 10, backgroundColor: '#F6F3FC', gap: 6 },
  toastWrap: { position: 'absolute', left: 0, right: 0, bottom: 28, alignItems: 'center', zIndex: 9999 },
  toast: { maxWidth: 520, backgroundColor: 'rgba(55, 40, 90, 0.92)', borderRadius: 12, paddingVertical: 10, paddingHorizontal: 16 },
  toastText: { color: '#fff', fontSize: 13, lineHeight: 19 },
});
