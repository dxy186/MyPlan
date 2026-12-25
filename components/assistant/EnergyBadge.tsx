/**
 * 顶部的精力小标：「⚡ 现在 6.2 · 收工 3.8」，点开看今天的精力走势（每半小时一格）。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { KEYS, loadJSON, minutesToHM } from '@/app/utils/planning';
import type { ScheduleResult } from '@/app/utils/scheduler';
import { DATA_CHANGED_EVENT } from './breakdown';
import { EnergyForecast, forecastToday } from './energy-model';
import { highCapToday, loadPlanState } from './plan-store';
import { ENERGY_LEVELS, openEnergyPlan } from './energy-plan';
import { openChronoQuiz } from './energy-check';
import { hm } from '@/app/utils/circadian';

const color = (v: number) => (v >= 7 ? '#2E7D32' : v >= 4.5 ? '#F9A825' : '#E53935');

export default function EnergyBadge() {
  const [fc, setFc] = useState<EnergyForecast | null>(null);
  const [cap, setCap] = useState<number | undefined>();
  const [open, setOpen] = useState(false);
  const load = useCallback(async () => {
    try {
      const st = await loadPlanState();
      const sch = await loadJSON<ScheduleResult | null>(KEYS.schedule, null);
      setFc(forecastToday(st, sch));
      setCap(highCapToday(st) ?? (st.settings.maxHighMinPerDay || undefined));
    } catch {}
  }, []);
  useEffect(() => {
    load();
    const id = setInterval(load, 5 * 60000);
    const on = () => setTimeout(load, 300);
    window.addEventListener(DATA_CHANGED_EVENT, on);
    window.addEventListener('myplan:schedule-updated', on);
    return () => {
      clearInterval(id);
      window.removeEventListener(DATA_CHANGED_EVENT, on);
      window.removeEventListener('myplan:schedule-updated', on);
    };
  }, [load]);
  if (!fc) return null;
  return (
    <>
      <TouchableOpacity style={styles.badge} onPress={() => setOpen(true)} accessibilityLabel="今天的精力走势">
        <Text style={styles.text}>
          ⚡ 现在 <Text style={{ color: color(fc.now), fontWeight: '800' }}>{fc.now}</Text>
          <Text style={styles.dim}> · 收工 </Text>
          <Text style={{ color: color(fc.end), fontWeight: '700' }}>{fc.end}</Text>
        </Text>
      </TouchableOpacity>
      {open && (
        <Modal transparent visible animationType="fade" onRequestClose={() => setOpen(false)}>
          <TouchableOpacity style={styles.mask} activeOpacity={1} onPress={() => setOpen(false)}>
            <View style={styles.card}>
              <Text style={styles.title}>⚡ 今天的清醒曲线</Text>
              <View style={styles.nowRow}>
                <Text style={styles.sub}>你现在：</Text>
                {ENERGY_LEVELS.map(e => (
                  <TouchableOpacity
                    key={e.v}
                    style={styles.nowChip}
                    onPress={() => {
                      setOpen(false);
                      openEnergyPlan(e.v);
                    }}
                  >
                    <Text style={styles.nowChipText}>{e.label}</Text>
                  </TouchableOpacity>
                ))}
                <Text style={styles.legend}>　点了会出一个调整接下来子任务的方案</Text>
              </View>
              <Text style={styles.sub}>
                现在约 {fc.now} 分。今天最清醒约 {hm(fc.peakMin)}，午后低谷约 {hm(fc.dipMin)}，{minutesToHM(fc.endMin)} 收工时约 {fc.end} 分。{'\n'}
                依据：昨晚睡 {fc.sleepH} 小时{fc.sleepFromLog ? '' : '（没填，按平时估）'}；作息类型 {fc.chrono}；{fc.basis}
                {fc.calN ? `；已用你的 ${fc.calN} 次打分校准` : ''}。{'\n'}费脑的任务今天共 {fc.highMin} 分钟{cap ? `（上限 ${cap} 分钟）` : ''}。
              </Text>
              <View style={styles.chart}>
                {fc.points.map(p => (
                  <View key={p.min} style={styles.col}>
                    <View style={styles.barBox}>
                      <View
                        style={[
                          styles.bar,
                          { height: `${Math.max(4, p.v * 10)}%` as unknown as number, backgroundColor: color(p.v), opacity: p.past ? 0.45 : 0.9 },
                        ]}
                      />
                    </View>
                    {p.min % 120 === 0 ? <Text style={styles.tick}>{Math.floor(p.min / 60)}</Text> : <Text style={styles.tick}> </Text>}
                  </View>
                ))}
              </View>
              <Text style={styles.legend}>浅色 = 已经过去；绿 ≥7 状态好，黄 4.5–7 一般，红 &lt;4.5 偏低。</Text>
              <Text style={styles.legend}>
                怎么算的：睡眠科学的「双过程模型」——醒得越久睡眠压力越大（睡少了一早就偏高），再加上生物钟本身的起伏（午饭后有个低谷、傍晚会回升）。你每次说「累 / 还行 / 有劲」都会和预测对比，用来校准这条线。
              </Text>
              <TouchableOpacity
                onPress={() => {
                  setOpen(false);
                  openChronoQuiz();
                }}
              >
                <Text style={[styles.legend, { color: '#7E57C2', textDecorationLine: 'underline' }]}>
                  {fc.chrono.startsWith('还没测') ? '🧭 测一下作息类型（5 道题）' : '🧭 重做作息类型小测'}
                </Text>
              </TouchableOpacity>
            </View>
          </TouchableOpacity>
        </Modal>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  badge: { marginLeft: 'auto', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.55)' },
  text: { fontSize: 13, color: '#37474F' },
  dim: { color: '#90A4AE' },
  mask: { flex: 1, backgroundColor: 'rgba(20,16,40,0.3)', justifyContent: 'center', alignItems: 'center', padding: 20 },
  card: { width: 640, maxWidth: '100%' as unknown as number, backgroundColor: '#fff', borderRadius: 16, padding: 20 },
  title: { fontSize: 17, fontWeight: '700', color: '#4A2E7A', marginBottom: 6 },
  sub: { fontSize: 13, color: '#546E7A', lineHeight: 20, marginBottom: 12 },
  chart: { flexDirection: 'row', alignItems: 'flex-end', height: 150, gap: 2 },
  col: { flex: 1, alignItems: 'center' },
  barBox: { height: 130, width: '100%' as unknown as number, justifyContent: 'flex-end' },
  bar: { width: '100%' as unknown as number, borderTopLeftRadius: 3, borderTopRightRadius: 3 },
  tick: { fontSize: 10, color: '#90A4AE', marginTop: 2 },
  nowRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginBottom: 10 },
  nowChip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 14, backgroundColor: '#F1ECFB' },
  nowChipText: { fontSize: 14, color: '#4A2E7A', fontWeight: '600' },
  legend: { fontSize: 12, color: '#90A4AE', marginTop: 8, lineHeight: 18 },
});
