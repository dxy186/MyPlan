/**
 * 全应用的计时弹窗（不管在哪个页面）：
 * - 正在做的任务超过这段计划的时间 → 弹出来问「还要多久？」，不会自动顺延；
 * - 点任何地方的「进行中」→ 弹出来选「这段先停 / 整个做完了 / 继续做」。
 */
import React, { useEffect, useRef, useState } from 'react';
import { Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { GapTimer, loadGapTimer } from './gap';
import { TIMER_ASK_EVENT, elapsedMin, extendTimer, stopTimer, useRunningTimer } from './timer-actions';

const MORE = [
  { label: '再 15 分钟', min: 15 },
  { label: '再 30 分钟', min: 30 },
  { label: '再 1 小时', min: 60 },
  { label: '再 2 小时', min: 120 },
];

export default function TimerWatcher() {
  const timer = useRunningTimer();
  const [mode, setMode] = useState<'over' | 'ask' | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  // 同一段计划（开始时间 + 计划分钟）只自动问一次；「稍后再问」推迟 10 分钟
  const askedRef = useRef<string>('');
  const snoozeRef = useRef<number>(0);

  useEffect(() => {
    const check = async () => {
      const t = await loadGapTimer();
      if (!t) return;
      const key = `${t.startAt}|${t.plannedMin}`;
      if (askedRef.current === key || Date.now() < snoozeRef.current) return;
      if (elapsedMin(t) >= t.plannedMin) {
        askedRef.current = key;
        setMsg('');
        setMode('over');
        (window as unknown as { myplanDesktop?: { flash?: () => void } }).myplanDesktop?.flash?.();
      }
    };
    check();
    const id = setInterval(check, 15000);
    const onAsk = () => {
      setMsg('');
      setMode('ask');
    };
    window.addEventListener(TIMER_ASK_EVENT, onAsk);
    return () => {
      clearInterval(id);
      window.removeEventListener(TIMER_ASK_EVENT, onAsk);
    };
  }, []);

  useEffect(() => {
    if (!timer) setMode(null);
  }, [timer]);

  if (!timer || !mode) return null;
  const t: GapTimer = timer;
  const el = elapsedMin(t);

  const run = async (fn: () => Promise<unknown>, after?: string) => {
    setBusy(true);
    try {
      await fn();
      (window as unknown as { myplanDesktop?: { flashStop?: () => void } }).myplanDesktop?.flashStop?.();
      if (after) setMsg(after);
      else setMode(null);
    } catch (e: any) {
      setMsg(`出错了：${e?.message || e}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal transparent visible animationType="fade" onRequestClose={() => setMode(null)}>
      <View style={styles.mask}>
        <View style={styles.card}>
          <Text style={styles.title}>{mode === 'over' ? '⏰ 计划的时间到了' : '⏱ 进行中'}</Text>
          <Text style={styles.body}>
            「{t.title}」已经做了 {el} 分钟{mode === 'over' ? `（这段计划 ${t.plannedMin} 分钟）` : `，这段计划 ${t.plannedMin} 分钟`}。
            {mode === 'over' ? '\n还需要多久？' : ''}
          </Text>
          {msg ? <Text style={styles.msg}>{msg}</Text> : null}
          <Text style={styles.section}>还没做完，继续做</Text>
          <View style={styles.row}>
            {MORE.map(o => (
              <TouchableOpacity key={o.min} style={styles.chip} disabled={busy} onPress={() => run(() => extendTimer(t, o.min))}>
                <Text style={styles.chipText}>{o.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={[styles.row, { marginTop: 14 }]}>
            <TouchableOpacity style={[styles.btn, styles.btnDone]} disabled={busy} onPress={() => run(() => stopTimer(t, true))}>
              <Text style={styles.btnText}>✅ 整个做完了</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.btn, styles.btnStop]} disabled={busy} onPress={() => run(() => stopTimer(t, false))}>
              <Text style={styles.btnText}>■ 先停下，剩下的往后排</Text>
            </TouchableOpacity>
          </View>
          <TouchableOpacity
            style={styles.later}
            disabled={busy}
            onPress={() => {
              if (mode === 'over') snoozeRef.current = Date.now() + 10 * 60000;
              askedRef.current = mode === 'over' ? '' : askedRef.current;
              setMode(null);
            }}
          >
            <Text style={styles.laterText}>{mode === 'over' ? '10 分钟后再问我' : '继续计时'}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  mask: { flex: 1, backgroundColor: 'rgba(20, 16, 40, 0.35)', justifyContent: 'center', alignItems: 'center', padding: 20 },
  card: { width: 420, maxWidth: '100%' as unknown as number, backgroundColor: '#fff', borderRadius: 16, padding: 20 },
  title: { fontSize: 18, fontWeight: '700', color: '#4A2E7A', marginBottom: 8 },
  body: { fontSize: 14, color: '#37474F', lineHeight: 21 },
  msg: { fontSize: 13, color: '#D84315', marginTop: 6 },
  section: { fontSize: 12, color: '#90A4AE', marginTop: 14, marginBottom: 6 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: 1, borderColor: '#B39DDB', backgroundColor: '#F3EEFB', borderRadius: 16, paddingVertical: 6, paddingHorizontal: 12 },
  chipText: { fontSize: 13, color: '#5E35B1', fontWeight: '600' },
  btn: { borderRadius: 10, paddingVertical: 9, paddingHorizontal: 14 },
  btnDone: { backgroundColor: '#2E7D32' },
  btnStop: { backgroundColor: '#78909C' },
  btnText: { color: '#fff', fontWeight: '700', fontSize: 13 },
  later: { alignSelf: 'center', marginTop: 14, padding: 4 },
  laterText: { fontSize: 13, color: '#90A4AE' },
});
