/**
 * 做完任务后右下角问一句，让时长统计更准（不管在哪个页面打的勾）：
 * - 没计时就打勾 →「大概花了多久？」点一个时长补记（或跳过，不计入统计）
 * - 用时是预估的 3 倍以上 / 1/3 以下 →「算进统计吗？」（不答就先不算，可以在 复盘 → ⏱ 时间记录 里改）
 */
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';

import { ASK_ACTUAL_EVENT, ActualQuestion, recordActual, setStatsIncluded } from './plan-store';

const round5 = (x: number) => Math.max(5, Math.round(x / 5) * 5);

export default function ActualTimeHost() {
  const [queue, setQueue] = useState<ActualQuestion[]>([]);
  const [custom, setCustom] = useState('');
  const [done, setDone] = useState('');

  useEffect(() => {
    const on = (e: Event) => {
      const qs = (e as CustomEvent<ActualQuestion[]>).detail ?? [];
      setQueue(q => [...q, ...qs.filter(x => !q.some(y => y.taskId === x.taskId))]);
    };
    window.addEventListener(ASK_ACTUAL_EVENT, on);
    return () => window.removeEventListener(ASK_ACTUAL_EVENT, on);
  }, []);

  // 2 分钟没理就收起（没计时的就不计入，离谱值先不算）
  useEffect(() => {
    if (!queue.length) return;
    const t = setTimeout(() => setQueue(q => q.slice(1)), 120000);
    return () => clearTimeout(t);
  }, [queue]);

  const next = (msg: string) => {
    setCustom('');
    setDone(msg);
    setTimeout(() => setDone(''), 1800);
    setQueue(q => q.slice(1));
  };

  if (done && !queue.length)
    return (
      <View pointerEvents="none" style={styles.wrap}>
        <View style={styles.card}>
          <Text style={styles.title}>{done}</Text>
        </View>
      </View>
    );
  const q = queue[0];
  if (!q) return null;

  if (q.kind === 'untimed') {
    const opts = [...new Set([round5(q.est * 0.5), round5(q.est), round5(q.est * 1.5), round5(q.est * 2)])];
    const pick = async (min: number) => {
      await recordActual(q.taskId, min).catch(() => {});
      next(`✓ 记下了：${min} 分钟`);
    };
    return (
      <View pointerEvents="box-none" style={styles.wrap}>
        <View style={styles.card}>
          <Text style={styles.title} numberOfLines={2}>
            ✅「{q.title}」大概花了多久？
          </Text>
          <Text style={styles.sub}>没计时也能补一下，之后估这类任务会更准（预估 {q.est} 分钟）</Text>
          <View style={styles.row}>
            {opts.map(m => (
              <TouchableOpacity key={m} style={styles.chip} onPress={() => pick(m)}>
                <Text style={styles.chipText}>{m} 分</Text>
              </TouchableOpacity>
            ))}
            <TextInput
              style={styles.input}
              value={custom}
              onChangeText={t => setCustom(t.replace(/[^0-9]/g, ''))}
              onSubmitEditing={() => Number(custom) >= 5 && pick(Number(custom))}
              placeholder="其他"
              placeholderTextColor="#aaa"
              keyboardType="number-pad"
            />
          </View>
          <TouchableOpacity onPress={() => next('好，这条不计入统计')}>
            <Text style={styles.skip}>记不清了，跳过</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const ratio = Math.round((q.spent / Math.max(1, q.est)) * 10) / 10;
  const set = async (inc: boolean) => {
    await setStatsIncluded(q.taskId, inc).catch(() => {});
    next(inc ? '✓ 算进统计了' : '✓ 不算进统计');
  };
  return (
    <View pointerEvents="box-none" style={styles.wrap}>
      <View style={styles.card}>
        <Text style={styles.title} numberOfLines={2}>
          「{q.title}」计了 {q.spent} 分钟，是预估（{q.est} 分）的 {ratio} 倍
        </Text>
        <Text style={styles.sub}>差得有点多，算进时长统计吗？</Text>
        <View style={styles.row}>
          <TouchableOpacity style={styles.chip} onPress={() => set(true)}>
            <Text style={styles.chipText}>算，确实这么{ratio > 1 ? '久' : '快'}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.chip} onPress={() => set(false)}>
            <Text style={styles.chipText}>{ratio > 1 ? '不算（忘停表 / 中途干别的）' : '不算（没做完整 / 计时漏了）'}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', right: 20, bottom: 84, zIndex: 9997, alignItems: 'flex-end' },
  card: {
    width: 340,
    backgroundColor: '#fff',
    borderRadius: 14,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E3E8F0',
    shadowColor: '#101523',
    shadowOpacity: 0.16,
    shadowOffset: { width: 0, height: 6 },
    shadowRadius: 16,
    elevation: 6,
  },
  title: { fontSize: 14, fontWeight: '700', color: '#1a1a2e' },
  sub: { fontSize: 12, color: '#6b7685', marginTop: 4 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10, alignItems: 'center' },
  chip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 14, backgroundColor: '#EDF3FD' },
  chipText: { fontSize: 12, color: '#1976D2', fontWeight: '600' },
  input: { width: 64, borderWidth: 1, borderColor: '#D6E0EE', borderRadius: 8, paddingVertical: 4, paddingHorizontal: 8, fontSize: 12 },
  skip: { fontSize: 12, color: '#9aa4b2', marginTop: 8 },
});
