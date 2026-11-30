/**
 * 精力打卡弹窗（全应用，不管在哪个页面）：
 * - 早上第一次打开：早安卡（睡了多久、手环睡眠得分、静息心率、起床后清醒程度）
 * - 每段计时结束（10 分钟以上）：累不累、专注吗
 * 打完马上按此刻精力重新排今天（低就把费脑的往后挪，高就往前提）。
 */
import React, { useEffect, useState } from 'react';
import { Modal, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';

import { BLOCK_ENDED_EVENT } from './gap';
import { FATIGUE, FOCUS, KSS, needMorning, saveBlockCheck, saveMorning, skipMorning } from './energy-check';
import { afterEnergyLogged, allTasks, loadPlanState } from './plan-store';

type Block = { taskId: string; title: string; minutes: number };

function Chips<T extends number>({ items, value, onPick, wide }: { items: { v: T; label: string }[]; value?: T; onPick: (v: T) => void; wide?: boolean }) {
  return (
    <View style={styles.chips}>
      {items.map(i => (
        <TouchableOpacity key={i.v} style={[styles.chip, wide && styles.chipWide, value === i.v && styles.chipOn]} onPress={() => onPick(i.v)}>
          <Text style={[styles.chipText, value === i.v && styles.chipTextOn]}>
            {i.v} {i.label}
          </Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

export default function EnergyCheckHost() {
  const [mode, setMode] = useState<'morning' | 'block' | null>(null);
  const [block, setBlock] = useState<Block | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  // 早安卡
  const [hours, setHours] = useState('');
  const [sleepScore, setSleepScore] = useState('');
  const [hr, setHr] = useState('');
  const [kss, setKss] = useState<number | undefined>();
  // 做完一段
  const [fatigue, setFatigue] = useState<number | undefined>();
  const [focus, setFocus] = useState<number | undefined>();

  useEffect(() => {
    const check = async () => {
      if (await needMorning()) setMode(m => m ?? 'morning');
    };
    check();
    const id = setInterval(check, 10 * 60000);
    const onBlock = (e: Event) => {
      const d = (e as CustomEvent<Block>).detail;
      if (!d?.taskId) return;
      setBlock(d);
      setFatigue(undefined);
      setFocus(undefined);
      setMsg('');
      setMode('block');
    };
    window.addEventListener(BLOCK_ENDED_EVENT, onBlock);
    return () => {
      clearInterval(id);
      window.removeEventListener(BLOCK_ENDED_EVENT, onBlock);
    };
  }, []);

  if (!mode) return null;

  const finish = async (save: () => Promise<number>) => {
    setBusy(true);
    try {
      const score = await save();
      const note = await afterEnergyLogged();
      setMsg(`已记下（此刻精力约 ${score} 分）。${note}`);
      setTimeout(() => setMode(null), note ? 4500 : 1500);
    } catch (e: any) {
      setMsg(`出错了：${e?.message || e}`);
    } finally {
      setBusy(false);
    }
  };

  const num = (s: string) => {
    const n = Number(s.replace(/[^0-9.]/g, ''));
    return s.trim() && isFinite(n) ? n : undefined;
  };

  return (
    <Modal transparent visible animationType="fade" onRequestClose={() => setMode(null)}>
      <View style={styles.mask}>
        <View style={styles.card}>
          {mode === 'morning' ? (
            <>
              <Text style={styles.title}>☀️ 早安，先看看今天的状态</Text>
              <Text style={styles.sub}>今天排多少、什么时候做难的，会按这个来。手环上的数可以照抄，不知道的空着。</Text>
              <View style={styles.inRow}>
                <Text style={styles.label}>昨晚睡了</Text>
                <TextInput style={styles.input} value={hours} onChangeText={setHours} placeholder="7.5" placeholderTextColor="#B0BEC5" keyboardType="decimal-pad" />
                <Text style={styles.label}>小时</Text>
                <Text style={[styles.label, { marginLeft: 12 }]}>睡眠得分</Text>
                <TextInput style={styles.input} value={sleepScore} onChangeText={setSleepScore} placeholder="0–100" placeholderTextColor="#B0BEC5" keyboardType="number-pad" />
                <Text style={[styles.label, { marginLeft: 12 }]}>静息心率</Text>
                <TextInput style={styles.input} value={hr} onChangeText={setHr} placeholder="次/分" placeholderTextColor="#B0BEC5" keyboardType="number-pad" />
              </View>
              <Text style={styles.q}>起床后现在有多清醒？</Text>
              <Chips items={KSS} value={kss} onPick={setKss} wide />
              {msg ? <Text style={styles.msg}>{msg}</Text> : null}
              <View style={styles.btnRow}>
                <TouchableOpacity
                  style={[styles.primary, (!kss || busy) && styles.disabled]}
                  disabled={!kss || busy}
                  onPress={() =>
                    finish(() =>
                      saveMorning({
                        kss: kss as number,
                        sleepHours: num(hours),
                        sleepScore: num(sleepScore) !== undefined ? Math.min(100, num(sleepScore) as number) : undefined,
                        restingHr: num(hr),
                      })
                    )
                  }
                >
                  <Text style={styles.primaryText}>记下，开始今天</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.skip}
                  onPress={async () => {
                    await skipMorning();
                    setMode(null);
                  }}
                >
                  <Text style={styles.skipText}>今天跳过</Text>
                </TouchableOpacity>
              </View>
            </>
          ) : (
            <>
              <Text style={styles.title}>✅ 这段做完了</Text>
              <Text style={styles.sub}>
                「{block?.title}」做了 {block?.minutes} 分钟。现在感觉怎么样？（用来判断接下来排难的还是轻松的）
              </Text>
              <Text style={styles.q}>累不累</Text>
              <Chips items={FATIGUE} value={fatigue} onPick={setFatigue} />
              <Text style={styles.q}>刚才专注吗（可不选）</Text>
              <Chips items={FOCUS} value={focus} onPick={setFocus} />
              {msg ? <Text style={styles.msg}>{msg}</Text> : null}
              <View style={styles.btnRow}>
                <TouchableOpacity
                  style={[styles.primary, (!fatigue || busy) && styles.disabled]}
                  disabled={!fatigue || busy}
                  onPress={() =>
                    finish(async () => {
                      const st = await loadPlanState();
                      const cost = allTasks(st.goals).find(r => r.task.id === block?.taskId)?.task.energyCost;
                      return saveBlockCheck({
                        taskId: block?.taskId as string,
                        title: block?.title ?? '',
                        minutes: block?.minutes ?? 0,
                        fatigue: fatigue as number,
                        focus,
                        cost,
                      });
                    })
                  }
                >
                  <Text style={styles.primaryText}>记下</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.skip} onPress={() => setMode(null)}>
                  <Text style={styles.skipText}>跳过</Text>
                </TouchableOpacity>
              </View>
            </>
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  mask: { flex: 1, backgroundColor: 'rgba(20, 16, 40, 0.35)', justifyContent: 'center', alignItems: 'center', padding: 20 },
  card: { width: 560, maxWidth: '100%' as unknown as number, backgroundColor: '#fff', borderRadius: 16, padding: 20 },
  title: { fontSize: 18, fontWeight: '700', color: '#4A2E7A', marginBottom: 6 },
  sub: { fontSize: 13, color: '#607D8B', lineHeight: 19, marginBottom: 8 },
  q: { fontSize: 13, color: '#37474F', fontWeight: '600', marginTop: 12, marginBottom: 6 },
  inRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  label: { fontSize: 13, color: '#37474F' },
  input: { width: 64, borderWidth: 1, borderColor: '#D6E0EE', borderRadius: 8, paddingVertical: 5, paddingHorizontal: 8, fontSize: 14, textAlign: 'center' },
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
});
