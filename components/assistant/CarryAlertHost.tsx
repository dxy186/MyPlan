/**
 * 日程变动弹窗（在哪个页面都会弹）：
 * - 前几天没做完的顺延到了今天
 * - 今天到点没开始的任务被往后挪了（挪到了哪里）
 * - 因此有任务在截止前排不下了
 * 每 5 分钟从现在起重排一次再检查；别处改了任务也会检查。
 */
import { minutesToHM } from '@/app/utils/planning';
import { ScheduleResult } from '@/app/utils/scheduler';
import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { openAi } from './ask-bridge';
import { CarryAlert, detectAlert, isEmptyAlert, loadSavedSchedule } from './carry-alert';
import { fmtWhen } from './followup';
import { commitState, loadPlanState } from './plan-store';

const EMPTY: CarryAlert = { carried: [], missed: [], late: [] };
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

function merge(a: CarryAlert, b: CarryAlert): CarryAlert {
  const uniq = <T,>(xs: T[], key: (x: T) => string) => [...new Map(xs.map(x => [key(x), x])).values()];
  return {
    carried: uniq([...a.carried, ...b.carried], x => x.taskId),
    missed: uniq([...a.missed, ...b.missed], x => x.item.id),
    late: uniq([...a.late, ...b.late], x => x.taskId),
  };
}

export default function CarryAlertHost() {
  const [alert, setAlert] = useState<CarryAlert>(EMPTY);
  const snap = useRef<ScheduleResult | null>(null);
  const busy = useRef(false);

  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = async (recommit: boolean) => {
      if (busy.current) return;
      busy.current = true;
      try {
        const saved = await loadSavedSchedule();
        if (!snap.current) snap.current = saved;
        const state = await loadPlanState();
        const cur = recommit ? await commitState(state) : saved;
        if (!cur) return;
        const a = await detectAlert(snap.current, cur, state);
        snap.current = cur;
        if (alive && !isEmptyAlert(a)) setAlert(prev => merge(prev, a));
      } catch {
        // 检查失败不打扰
      } finally {
        busy.current = false;
      }
    };
    const t0 = setTimeout(() => check(true), 4000);
    const iv = setInterval(() => check(true), 5 * 60000);
    const onChanged = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => check(false), 1500);
    };
    window.addEventListener('myplan:data-changed', onChanged);
    return () => {
      alive = false;
      clearTimeout(t0);
      clearInterval(iv);
      if (timer) clearTimeout(timer);
      window.removeEventListener('myplan:data-changed', onChanged);
    };
  }, []);

  if (isEmptyAlert(alert)) return null;
  const close = () => setAlert(EMPTY);
  const askAi = () => {
    const parts: string[] = [];
    if (alert.late.length) parts.push(`这些在截止前排不下了：${alert.late.map(l => `「${l.title}」（${md(l.due)} 截止）`).join('、')}`);
    if (alert.carried.length || alert.missed.length)
      parts.push(`顺延了：${[...alert.carried.map(c => c.title), ...alert.missed.map(m => m.item.title)].map(t => `「${t}」`).join('、')}`);
    openAi(`${parts.join('；')}。帮我看看怎么调整比较好？`);
    close();
  };

  return (
    <View style={styles.backdrop}>
      <View style={styles.card}>
        <Text style={styles.title}>{alert.late.length ? '⚠️ 有任务要赶不上了' : '🔁 日程顺延了'}</Text>
        <ScrollView style={{ maxHeight: 380 }}>
          {alert.carried.length > 0 && (
            <View style={styles.sec}>
              <Text style={styles.secTitle}>前几天没做完，顺延到今天（排在今天最前面）</Text>
              {alert.carried.map(c => (
                <Text key={c.taskId} style={styles.row}>
                  • {c.title}
                  {c.next ? <Text style={styles.strong}>　→ {fmtWhen(c.next)}</Text> : <Text style={styles.warn}>　→ 截止前排不下了</Text>}
                </Text>
              ))}
            </View>
          )}
          {alert.missed.length > 0 && (
            <View style={styles.sec}>
              <Text style={styles.secTitle}>到点没开始，已经往后挪</Text>
              {alert.missed.map(m => (
                <Text key={m.item.id} style={styles.row}>
                  • {m.item.title}（原 {minutesToHM(m.item.startMin)}–{minutesToHM(m.item.endMin)}）
                  {m.movedTo ? <Text style={styles.strong}>　→ {fmtWhen(m.movedTo)}</Text> : <Text style={styles.warn}>　→ 截止前排不下了</Text>}
                </Text>
              ))}
            </View>
          )}
          {alert.late.length > 0 && (
            <View style={[styles.sec, styles.lateBox]}>
              <Text style={[styles.secTitle, { color: '#B71C1C' }]}>截止前排不下了</Text>
              {alert.late.map(l => (
                <Text key={l.taskId} style={styles.row}>
                  • <Text style={styles.strong}>{l.title}</Text>（{md(l.due)} 截止）
                  {l.causes.length ? (
                    <Text style={styles.muted}>　因为前面的「{l.causes.join('」「')}」往后挪了</Text>
                  ) : l.crowded ? (
                    <Text style={styles.muted}>　时间被顺延过来的任务占掉了</Text>
                  ) : null}
                </Text>
              ))}
              <Text style={styles.muted}>可以加时间、把别的往后放、调低要求，或者跟 AI 商量一下。</Text>
            </View>
          )}
        </ScrollView>
        <View style={styles.btnRow}>
          {(alert.late.length > 0 || alert.missed.length + alert.carried.length >= 3) && (
            <TouchableOpacity style={styles.primary} onPress={askAi}>
              <Text style={styles.primaryText}>💬 让 AI 帮我调整</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={styles.ghost} onPress={close}>
            <Text style={styles.ghostText}>知道了</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(20,20,40,0.25)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 9990,
  },
  card: {
    width: 460,
    maxWidth: '92%',
    backgroundColor: '#fff',
    borderRadius: 16,
    padding: 18,
    shadowColor: '#101523',
    shadowOpacity: 0.2,
    shadowOffset: { width: 0, height: 8 },
    shadowRadius: 24,
    elevation: 8,
  },
  title: { fontSize: 17, fontWeight: '700', color: '#1a1a2e', marginBottom: 8 },
  sec: { marginTop: 8 },
  secTitle: { fontSize: 13, fontWeight: '700', color: '#5f6b7a', marginBottom: 4 },
  row: { fontSize: 14, color: '#283147', lineHeight: 22 },
  strong: { fontWeight: '700', color: '#1976D2' },
  warn: { color: '#C62828', fontWeight: '600' },
  muted: { fontSize: 12, color: '#7b8ba2', lineHeight: 18 },
  lateBox: { backgroundColor: '#FFF5F5', borderRadius: 10, padding: 10, borderWidth: 1, borderColor: '#F5C2C2' },
  btnRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 14 },
  primary: { backgroundColor: '#1976D2', borderRadius: 10, paddingVertical: 9, paddingHorizontal: 14 },
  primaryText: { color: '#fff', fontWeight: '700', fontSize: 14 },
  ghost: { borderRadius: 10, paddingVertical: 9, paddingHorizontal: 14, backgroundColor: '#EDF3FD' },
  ghostText: { color: '#1976D2', fontWeight: '700', fontSize: 14 },
});
