/**
 * 「✓ 已应用」卡片里的小列表：这次方案动到的任务，现在排在哪天几点；
 * 每个都能直接改「哪天做」（放在那天的日历格子里），改完马上重排。
 */
import { addDays, KEYS, loadJSON, minutesToHM, todayStr } from '@/app/utils/planning';
import type { ScheduleResult } from '@/app/utils/scheduler';
import DateField from '@/components/ui/DateField';
import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { allTasks, applyActions, commitState, loadPlanState } from './plan-store';

type Row = { id: string; title: string; done: boolean; when: string; day?: string; onDay?: boolean };
const WK = ['日', '一', '二', '三', '四', '五', '六'];
const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))} 周${WK[new Date(`${d}T12:00:00`).getDay()]}`;

export default function AppliedDays({ ids }: { ids: string[] }) {
  const [rows, setRows] = useState<Row[]>([]);
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<string | null>(null);
  const [val, setVal] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const st = await loadPlanState();
    const sch = await loadJSON<ScheduleResult | null>(KEYS.schedule, null);
    const byId = new Map(allTasks(st.goals).map(r => [r.task.id, r.task]));
    const out: Row[] = [];
    for (const id of ids) {
      const t = byId.get(id);
      if (!t || t.split) continue;
      const its = (sch?.items ?? []).filter(i => i.taskId === id).sort((a, b) => a.date.localeCompare(b.date) || a.startMin - b.startMin);
      const first = its[0];
      out.push({
        id,
        title: t.title,
        done: t.done,
        day: first?.date ?? t.notBefore,
        onDay: t.onDay,
        when: t.done ? '已完成' : first ? `${md(first.date)} ${minutesToHM(first.startMin)}${its.length > 1 ? ` 起（共 ${its.length} 段）` : ''}` : '还没排上',
      });
    }
    setRows(out);
  }, [ids]);

  useEffect(() => {
    if (!open) return;
    load();
    const on = () => load();
    window.addEventListener('myplan:data-changed', on);
    return () => window.removeEventListener('myplan:data-changed', on);
  }, [open, load]);

  const setDay = async (id: string, iso: string | null) => {
    setBusy(true);
    try {
      const st = await loadPlanState();
      // 「哪天做」= 就放在那天的格子里；截止比那天早的，截止跟着挪到那天
      const t = allTasks(st.goals).find(r => r.task.id === id)?.task;
      const due = iso && t?.due && t.due < iso ? { due: iso } : {};
      const { next } = applyActions(st, [{ type: 'update_task', taskId: id, notBefore: iso, onDay: !!iso, ...due }]);
      await commitState(next);
      setEdit(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (!ids.length) return null;
  if (!open)
    return (
      <TouchableOpacity onPress={() => setOpen(true)}>
        <Text style={styles.toggle}>📅 看看 / 调整这些任务哪天做（{ids.length} 个）</Text>
      </TouchableOpacity>
    );
  const today = todayStr();
  return (
    <View style={styles.box}>
      {rows.length === 0 ? <Text style={styles.muted}>这些任务已经删掉或拆开了。</Text> : null}
      {rows.map(r => (
        <View key={r.id} style={styles.row}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.title, r.done && styles.done]} numberOfLines={1}>
              {r.title}
            </Text>
            <Text style={styles.when}>
              {r.when}
              {r.onDay ? ' · 定在这天' : ''}
            </Text>
          </View>
          {!r.done &&
            (edit === r.id ? (
              <View style={styles.editRow}>
                {[
                  { l: '今天', v: today },
                  { l: '明天', v: addDays(today, 1) },
                ].map(q => (
                  <TouchableOpacity key={q.l} style={styles.chip} disabled={busy} onPress={() => setDay(r.id, q.v)}>
                    <Text style={styles.chipText}>{q.l}</Text>
                  </TouchableOpacity>
                ))}
                <DateField
                  style={styles.date}
                  value={val}
                  onChange={setVal}
                  onPick={iso => setDay(r.id, iso)}
                  onSubmit={() => {
                    const m = val.trim().match(/^(?:(\d{4})[-/.])?(\d{1,2})[-/.月](\d{1,2})日?$/);
                    if (m) setDay(r.id, `${m[1] ?? today.slice(0, 4)}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`);
                  }}
                  placeholder="12-13"
                  autoFocus
                />
                {r.onDay ? (
                  <TouchableOpacity disabled={busy} onPress={() => setDay(r.id, null)}>
                    <Text style={styles.link}>自动排</Text>
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity onPress={() => setEdit(null)}>
                  <Text style={styles.cancel}>✕</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <TouchableOpacity
                onPress={() => {
                  setEdit(r.id);
                  setVal(r.day ? r.day.slice(5) : '');
                }}
              >
                <Text style={styles.link}>改哪天做</Text>
              </TouchableOpacity>
            ))}
        </View>
      ))}
      <TouchableOpacity onPress={() => setOpen(false)}>
        <Text style={styles.muted}>收起</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  toggle: { fontSize: 12, color: '#1976D2', marginTop: 6 },
  box: { marginTop: 6, gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4, borderTopWidth: 0.6, borderColor: '#eef0f4' },
  title: { fontSize: 13, color: '#283147' },
  done: { color: '#9aa4b2', textDecorationLine: 'line-through' },
  when: { fontSize: 12, color: '#6b7685', marginTop: 1 },
  editRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  chip: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 12, backgroundColor: '#EDF3FD' },
  chipText: { fontSize: 12, color: '#1976D2' },
  date: { width: 84, borderWidth: 1, borderColor: '#D6E0EE', borderRadius: 8, paddingVertical: 3, paddingHorizontal: 6, fontSize: 12, backgroundColor: '#fff' },
  link: { fontSize: 12, color: '#1976D2', fontWeight: '600' },
  cancel: { fontSize: 13, color: '#9aa4b2', paddingHorizontal: 4 },
  muted: { fontSize: 12, color: '#9aa4b2', marginTop: 4 },
});
