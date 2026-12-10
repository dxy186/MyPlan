/**
 * AI 方案里每一项的细节编辑：名字、哪天、几点、多久；拆成几步的可以改每一步、删一步、加一步。
 * 改完（离开输入框 / 回车）就更新方案预览，点「确认」才真正生效。
 */
import DateField from '@/components/ui/DateField';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';

import { todayStr } from '@/app/utils/planning';
import { parseDateInput, parseTimeInput } from './plan-rules';

type Any = Record<string, any>;
const WK = ['日', '一', '二', '三', '四', '五', '六'];

function dateLabel(d?: string) {
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return '';
  return `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
}
function weekLabel(d?: string) {
  if (!d || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return '';
  return `周${WK[new Date(`${d}T12:00:00`).getDay()]}`;
}

/** 输入框：自己管草稿，离开 / 回车时才提交；不合法就恢复原值 */
function Field({
  value,
  placeholder,
  width,
  onCommit,
  flex,
}: {
  value: string;
  placeholder?: string;
  width?: number;
  flex?: boolean;
  onCommit: (v: string) => boolean | void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft === value) return;
    if (onCommit(draft) === false) setDraft(value);
  };
  return (
    <TextInput
      style={[styles.input, width ? { width } : null, flex ? { flex: 1, minWidth: 120 } : null]}
      value={draft}
      placeholder={placeholder}
      placeholderTextColor="#B0BEC5"
      onChangeText={setDraft}
      onBlur={commit}
      onSubmitEditing={commit}
    />
  );
}

/** 日期格：可以打字，也可以点 📅 选；回车 / 选好 / 离开时提交 */
function DateCell({ value, placeholder, onCommit }: { value: string; placeholder?: string; onCommit: (v: string) => boolean | void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = (v = draft) => {
    if (v === value) return;
    if (onCommit(v) === false) setDraft(value);
  };
  return (
    <DateField
      style={[styles.input, { width: 58 }]}
      value={draft}
      onChange={setDraft}
      onPick={d => commit(d)}
      onSubmit={() => commit()}
      onBlur={() => commit()}
      placeholder={placeholder}
    />
  );
}

/** 一行：名字 / 哪天 / 几点 / 多少分钟 [/ 删除] */
function Row({
  title,
  date,
  time,
  minutes,
  onChange,
  onDelete,
  dateHint = '哪天',
  dateLabelText,
}: {
  title: string;
  date?: string;
  time?: string;
  minutes?: number;
  onChange: (p: Any) => void;
  onDelete?: () => void;
  dateHint?: string;
  /** 日期前面的小字，比如「哪天做」 */
  dateLabelText?: string;
}) {
  const today = todayStr();
  return (
    <View style={styles.row}>
      <Field value={title} flex onCommit={v => (v.trim() ? onChange({ title: v.trim() }) : false)} />
      {dateLabelText ? <Text style={styles.label}>{dateLabelText}</Text> : null}
      <DateCell
        value={dateLabel(date)}
        placeholder={dateHint}
        onCommit={v => {
          if (!v.trim()) return onChange({ date: undefined, onDay: undefined });
          const d = parseDateInput(v, today);
          if (!d) return false;
          // 在方案里亲手改的日子 = 就放在那天做
          onChange({ date: d, onDay: true });
        }}
      />
      <Text style={styles.week}>{weekLabel(date)}</Text>
      <Field
        value={time ?? ''}
        placeholder="几点"
        width={56}
        onCommit={v => {
          const t = parseTimeInput(v);
          if (t === null) return false;
          onChange({ startTime: t || undefined });
        }}
      />
      <Field
        value={minutes ? String(minutes) : ''}
        placeholder="分钟"
        width={50}
        onCommit={v => {
          const n = Number(v.replace(/[^0-9]/g, ''));
          if (!n) return false;
          onChange({ estimateMin: n });
        }}
      />
      <Text style={styles.unit}>分</Text>
      {onDelete ? (
        <TouchableOpacity onPress={onDelete} style={styles.del} accessibilityLabel="删掉这一步">
          <Text style={styles.delText}>✕</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

export default function ProposalEdit({ action, onPatch, base }: { action: Any; onPatch: (patch: Any) => void; base?: Any }) {
  // 调整已有任务：哪天做 · 几点 · 截止（没改的显示原来的）
  if (action.type === 'update_task') {
    const today = todayStr();
    const has = (k: string) => Object.prototype.hasOwnProperty.call(action, k);
    const day: string | undefined = has('notBefore') ? action.notBefore ?? undefined : base?.notBefore;
    const time: string = has('startTime') ? action.startTime ?? '' : base?.startMin !== undefined ? `${String(Math.floor(base.startMin / 60)).padStart(2, '0')}:${String(base.startMin % 60).padStart(2, '0')}` : '';
    const due: string | undefined = has('due') ? action.due ?? undefined : base?.due;
    return (
      <View style={styles.box}>
        <View style={styles.row}>
          <Text style={styles.label}>哪天做</Text>
          <DateCell
            value={dateLabel(day)}
            placeholder="自动排"
            onCommit={v => {
              if (!v.trim()) return onPatch({ notBefore: null, onDay: undefined });
              const d = parseDateInput(v, today);
              if (!d) return false;
              onPatch({ notBefore: d, onDay: true });
            }}
          />
          <Text style={styles.week}>{weekLabel(day)}</Text>
          <Field
            value={time}
            placeholder="几点"
            width={56}
            onCommit={v => {
              const t = parseTimeInput(v);
              if (t === null) return false;
              onPatch({ startTime: t || null });
            }}
          />
          <Text style={styles.label}>　截止</Text>
          <DateCell
            value={dateLabel(due)}
            placeholder="无"
            onCommit={v => {
              if (!v.trim()) return onPatch({ due: null });
              const d = parseDateInput(v, today);
              if (!d) return false;
              onPatch({ due: d });
            }}
          />
          <Text style={styles.week}>{weekLabel(due)}</Text>
        </View>
      </View>
    );
  }
  if (action.type === 'split_task' && Array.isArray(action.steps)) {
    const steps: Any[] = action.steps;
    const setStep = (i: number, p: Any) => {
      const q = { ...p };
      onPatch({ steps: steps.map((s, j) => (j === i ? { ...s, ...q } : s)) });
    };
    return (
      <View style={styles.box}>
        {action.title !== undefined && !action.taskId ? (
          <View style={styles.row}>
            <Text style={styles.label}>大任务</Text>
            <Field value={String(action.title ?? '')} flex onCommit={v => (v.trim() ? onPatch({ title: v.trim() }) : false)} />
            <Text style={styles.label}>截止</Text>
            <DateCell
              value={dateLabel(action.due)}
              placeholder="无"
              onCommit={v => {
                if (!v.trim()) return onPatch({ due: undefined });
                const d = parseDateInput(v, todayStr());
                if (!d) return false;
                onPatch({ due: d });
              }}
            />
          </View>
        ) : null}
        <Text style={styles.hint}>每一步：名字 · 哪天做（如 11/30，就放在那天）· 几点（如 14:00，空着 = 自动排）· 分钟</Text>
        {steps.map((s, i) => (
          <Row
            key={i}
            title={String(s.title ?? '')}
            date={s.date}
            time={s.startTime}
            minutes={Number(s.estimateMin) || undefined}
            onChange={p => setStep(i, p)}
            onDelete={steps.length > 1 ? () => onPatch({ steps: steps.filter((_, j) => j !== i) }) : undefined}
          />
        ))}
        <TouchableOpacity
          style={styles.add}
          onPress={() => {
            const last = steps[steps.length - 1] ?? {};
            onPatch({ steps: [...steps, { title: `第 ${steps.length + 1} 步`, estimateMin: Number(last.estimateMin) || 60, energyCost: last.energyCost ?? 'medium', date: last.date }] });
          }}
        >
          <Text style={styles.addText}>＋ 加一步</Text>
        </TouchableOpacity>
      </View>
    );
  }
  if (action.type === 'add_task' || action.type === 'add_subtask') {
    const dateKey = action.type === 'add_task' ? 'notBefore' : 'date';
    return (
      <View style={styles.box}>
        <Row
          title={String(action.title ?? '')}
          date={action[dateKey]}
          time={action.startTime}
          minutes={Number(action.estimateMin) || undefined}
          dateHint="哪天做"
          dateLabelText="哪天做"
          onChange={p => {
            const { date, ...rest } = p;
            onPatch('date' in p ? { ...rest, [dateKey]: date } : rest);
          }}
        />
        {action.type === 'add_task' ? (
          <View style={styles.row}>
            <Text style={styles.label}>截止</Text>
            <DateCell
              value={dateLabel(action.due)}
              placeholder="无"
              onCommit={v => {
                if (!v.trim()) return onPatch({ due: undefined });
                const d = parseDateInput(v, todayStr());
                if (!d) return false;
                onPatch({ due: d });
              }}
            />
            <Text style={styles.week}>{weekLabel(action.due)}</Text>
          </View>
        ) : null}
      </View>
    );
  }
  return null;
}

const styles = StyleSheet.create({
  box: { marginLeft: 28, marginTop: 4, marginBottom: 6, gap: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  input: {
    borderWidth: 1,
    borderColor: '#D6E0EE',
    borderRadius: 6,
    paddingVertical: 3,
    paddingHorizontal: 6,
    fontSize: 13,
    color: '#263238',
    backgroundColor: 'rgba(255,255,255,0.7)',
  },
  week: { fontSize: 12, color: '#90A4AE', width: 26 },
  unit: { fontSize: 12, color: '#90A4AE' },
  label: { fontSize: 12, color: '#78909C' },
  hint: { fontSize: 11, color: '#90A4AE' },
  del: { paddingHorizontal: 6, paddingVertical: 2 },
  delText: { fontSize: 13, color: '#B0BEC5' },
  add: { alignSelf: 'flex-start', paddingVertical: 2 },
  addText: { fontSize: 12, color: '#1976D2' },
});
