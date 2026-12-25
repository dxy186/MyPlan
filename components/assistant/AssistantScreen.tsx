import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';

import { AiFormatError, ChatMessage, callChatJSON, extractReplyLoosely, getAiConfig, lastJSONRaw } from '@/app/utils/ai';
import { EnergyCost, KEYS, PlanTask, TaskWindow, addDays, loadJSON, minutesToHM, toDateStr, todayStr } from '@/app/utils/planning';
import { ScheduleItem, ScheduleResult } from '@/app/utils/scheduler';

import {
  AppliedChange,
  AssistantAction,
  OVERRUN_OPTIONS,
  OverrunChoice,
  PlanState,
  SYSTEM_PROMPT,
  applyActions,
  buildContext,
  commitState,
  loadPlanState,
  allTasks,
  overrunTasks,
  celebrate,
  replan,
  resolveOverrun,
  spentByTask,
} from './plan-store';
import GapPanel from './GapPanel';
import StreakBadge from './StreakBadge';
import { appendDiaryText, loadDiaryDays, saveDiaryDays } from '@/components/data/diary';
import { loadUndo, saveUndo, clearUndo } from './undo';
import { DDL_LIKE, addEvent, eventsOn, loadEvents, looksYearly, saveEvents } from '@/components/data/events';
import { AttachedImage, IMAGE_PROMPT, visionOpts, MAX_IMAGES, fileToImage, imagesFromClipboardFallback, imagesFromTransfer, pickImageFiles } from './image-attach';
import { PriDot } from '@/components/data/priority';
import WeeklyCard from './WeeklyCard';
import { EnergyQuick, EveningCard, MorningCard, NowNextCard } from './FollowUp';
import { ASK_AI_EVENT, askAi, openAi, takePendingAsk, takePendingPrefill } from './ask-bridge';
import { BREAKDOWN_EVENT, BreakdownStep, DATA_CHANGED_EVENT, openBreakdown, requestBreakdown, takePendingBreakdown } from './breakdown';
import { parseDdlLine } from '@/components/data/quick-parse';
import ChatThread, { ChatMsg } from './ChatThread';
import { chatPersonaPrompt, loadPersona } from './coach';
import { startTaskTimer } from './gap';
import HabitsCard from './HabitsCard';
import PhraseCard from './PhraseCard';
import { appendBlockLog, buildInsights, habitsForAi, loadBlockLog } from './habits';
import { SCHEDULE_STALE_EVENT, endedBlocks, loadReviews, reasonSummary } from './followup';
import { confirmAsync } from '@/components/ui/confirm';
import { saveScheduleSettings } from '@/components/data/settings';
import { HAS_CLOCK, mergeIntoExisting, recordProgressLogs, scheduleSummary, stripUnaskedTimes, todayFreeSlots } from './plan-store';
import { HISTORY_APPENDED_EVENT } from './briefing';
import { ENERGY_LEVELS, ENERGY_PLAN_EVENT, EnergyPlanRequest, TIRED_KINDS, energyPlan, mustActions, takePendingEnergyPlan, tiredKindOf } from './energy-plan';
import { recordQuickEnergy } from './energy-check';
import { DOC_PROMPT, DocAttach, MAX_DOCS, docBlock, docLabel, isDocFile, pickDocFiles, readDoc } from './doc-attach';
import { allowedRestDays, dateMeansDoDay, moveOffRestDays, pinToStatedDay, planViolations, stepOrderViolations, stripReplyTimes, unsplitUnlessAsked } from './plan-rules';
import ProposalEdit from './ProposalEdit';

export const ASSISTANT_HISTORY_KEY = '@myplan_assistant_history';
export const FOCUS_ASSISTANT_EVENT = 'myplan:focus-assistant';

/** proposal：这条回复带的调整方案后来有没有被确认 */
type Msg = ChatMsg;
const AI_DRAFT_KEY = '@myplan__ai_draft';

/** 把还没确认的方案标记为某个状态 */
function markPending(h: Msg[], to: 'applied' | 'dismissed'): Msg[] {
  return h.map(m => (m.proposal === 'pending' ? { ...m, proposal: to } : m));
}

/** 发给 AI 的历史：没确认的方案要注明「没有生效」，免得 AI 以为已经加过了 */
function historyForAi(h: Msg[]) {
  // 带文档的消息：只把最近那份文档的文字带上（接着问同一份文档时用），更早的只留个名字
  const lastDocAt = [...h].reverse().find(m => m.docs?.length)?.at;
  // App 自己写的「没给出内容 / 没听懂」提示不发回给 AI，免得它照着学
  return h.filter(m => !(m.role === 'assistant' && (m.raw !== undefined || /^AI 这次没给出内容|^我没太理解/.test(m.content)))).map(m => {
    const base =
      m.role === 'assistant' && m.proposal && m.proposal !== 'applied'
        ? `${m.content}\n（系统注：这个方案用户没有确认，没有生效，当前数据里没有这些改动。）`
        : m.quote
          ? `${m.content}\n（引用了之前的这段：${m.quote.text}）`
          : m.content;
    const docs = m.docs?.length
      ? m.at === lastDocAt
        ? m.docs.map(d => `\n\n【当时上传的文档：${d.label}】\n${d.text.slice(0, 12000)}\n【文档结束】`).join('')
        : `\n（当时上传了文档：${m.docs.map(d => d.label).join('、')}）`
      : '';
    return { role: m.role, content: base + docs };
  });
}
/** workDates：这次说了「那天不休息」的休息日，应用时记进设置 */
type Proposal = { reply: string; actions: AssistantAction[]; changes: AppliedChange[]; enabled: boolean[]; workDates?: string[] };
/** 预览 / 应用时带上「临时不休息」的日子 */
const withWorkDates = (st: PlanState, dates?: string[]): PlanState =>
  dates?.length && st.settings
    ? { ...st, settings: { ...st.settings, workDates: [...new Set([...(st.settings.workDates ?? []), ...dates])].filter(d => d >= todayStr()).sort() } }
    : st;


const TYPE_STYLE: Record<string, { color: string; bg: string; label: string }> = {
  task: { color: '#1976D2', bg: '#E8F1FC', label: '任务' },
  fixed: { color: '#5f6b7a', bg: '#EEF0F4', label: '固定' },
  play: { color: '#2E7D32', bg: '#E7F6E9', label: '玩' },
  rest: { color: '#8e5bd0', bg: '#F2EBFB', label: '休息日' },
  buffer: { color: '#B07800', bg: '#FDF3DC', label: '缓冲' },
  chore: { color: '#0a7ea4', bg: '#E3F2F8', label: '琐事' },
};
const COST_CN: Record<string, string> = { high: '高耗能', medium: '中耗能', low: '低耗能' };

function nowMin() {
  const d = new Date();
  return d.getHours() * 60 + d.getMinutes();
}

const COST_OPTS: { key: EnergyCost; label: string; color: string }[] = [
  { key: 'high', label: '高', color: '#D84315' },
  { key: 'medium', label: '中', color: '#F9A825' },
  { key: 'low', label: '低', color: '#2E7D32' },
];
const WINDOW_OPTS: { key: TaskWindow | null; label: string }[] = [
  { key: null, label: '不限' },
  { key: 'morning', label: '上午' },
  { key: 'afternoon', label: '下午' },
  { key: 'evening', label: '晚上' },
];

function CostPicker({ value, onChange }: { value?: EnergyCost; onChange: (c: EnergyCost) => void }) {
  return (
    <View style={styles.pickRow}>
      <Text style={styles.pickLabel}>耗能</Text>
      {COST_OPTS.map(c => (
        <TouchableOpacity
          key={c.key}
          style={[styles.pick, value === c.key && { backgroundColor: c.color, borderColor: c.color }]}
          onPress={() => onChange(c.key)}
        >
          <Text style={[styles.pickText, value === c.key && styles.pickTextOn]}>{c.label}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );
}

function MinutesInput({ value, onChange, label = '时长' }: { value: string; onChange: (v: string) => void; label?: string }) {
  return (
    <View style={styles.pickRow}>
      <Text style={styles.pickLabel}>{label}</Text>
      <TextInput
        style={styles.minInput}
        value={value}
        onChangeText={t => onChange(t.replace(/[^0-9]/g, ''))}
        keyboardType="number-pad"
      />
      <Text style={styles.pickLabel}>分钟</Text>
    </View>
  );
}

/** 点开已排任务后的编辑面板 */
function TaskEditor({
  task,
  spent,
  busy,
  onSave,
  onDone,
  onClose,
  onStart,
  onDelete,
  onBreakdown,
}: {
  task: PlanTask;
  spent: number;
  busy: boolean;
  onSave: (patch: { energyCost: EnergyCost; estimateMin: number; window: TaskWindow | null }) => void;
  onDone: () => void;
  onClose: () => void;
  onStart: () => void;
  onDelete: () => void;
  onBreakdown: () => void;
}) {
  const [cost, setCost] = useState<EnergyCost>(task.energyCost);
  const [minutes, setMinutes] = useState(String(task.estimateMin));
  const [win, setWin] = useState<TaskWindow | null>(task.window ?? null);
  const min = Number(minutes);
  const valid = min >= 5;
  return (
    <View style={styles.editor}>
      <CostPicker value={cost} onChange={setCost} />
      <MinutesInput value={minutes} onChange={setMinutes} label="总时长" />
      {spent > 0 && <Text style={styles.mutedSmall}>已经做了 {spent} 分钟，排程只排剩下的部分。</Text>}
      <View style={styles.pickRow}>
        <Text style={styles.pickLabel}>时段</Text>
        {WINDOW_OPTS.map(w => (
          <TouchableOpacity key={w.label} style={[styles.pick, win === w.key && styles.pickOnBlue]} onPress={() => setWin(w.key)}>
            <Text style={[styles.pickText, win === w.key && styles.pickTextOn]}>{w.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <View style={styles.btnRow}>
        <TouchableOpacity
          style={[styles.smallPrimary, (!valid || busy) && styles.btnDisabled]}
          disabled={!valid || busy}
          onPress={() => onSave({ energyCost: cost, estimateMin: min, window: win })}
        >
          <Text style={styles.smallPrimaryText}>保存</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.smallSecondary, busy && styles.btnDisabled]} disabled={busy} onPress={onStart}>
          <Text style={styles.smallSecondaryText}>▶ 计时</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.smallSecondary, busy && styles.btnDisabled]} disabled={busy} onPress={onBreakdown}>
          <Text style={styles.smallSecondaryText}>🧩 拆分</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.smallSecondary, busy && styles.btnDisabled]} disabled={busy} onPress={onDone}>
          <Text style={styles.smallSecondaryText}>✅ 完成</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[styles.smallDanger, busy && styles.btnDisabled]} disabled={busy} onPress={onDelete}>
          <Text style={styles.smallDangerText}>🗑️ 删除</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function DayTimeline({
  schedule,
  date,
  title,
  fromNow,
  selectedId,
  onSelect,
  renderEditor,
}: {
  schedule: ScheduleResult;
  date: string;
  title: string;
  fromNow?: boolean;
  selectedId?: string | null;
  onSelect?: (item: ScheduleItem | null) => void;
  renderEditor?: (item: ScheduleItem) => React.ReactNode;
}) {
  const cur = nowMin();
  const items = schedule.items
    .filter(i => i.date === date && (!fromNow || i.endMin > cur))
    .sort((a, b) => a.startMin - b.startMin);
  return (
    <View style={styles.day}>
      <Text style={styles.dayTitle}>{title}</Text>
      {items.length === 0 ? (
        <Text style={styles.muted}>（没有安排）</Text>
      ) : (
        items.map((it: ScheduleItem) => {
          const st = TYPE_STYLE[it.type] || TYPE_STYLE.task;
          const isNow = fromNow && it.startMin <= cur && it.endMin > cur;
          const editable = !!onSelect && it.type === 'task' && !!it.taskId;
          const open = editable && selectedId === it.id;
          return (
            <View key={it.id}>
              <TouchableOpacity
                disabled={!editable}
                onPress={() => onSelect?.(open ? null : it)}
                style={[styles.item, { backgroundColor: st.bg }, isNow && styles.itemNow, open && styles.itemOpen]}
              >
                <Text style={styles.itemTime}>
                  {minutesToHM(it.startMin)}–{minutesToHM(it.endMin)}
                </Text>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.itemTitle, { color: st.color }]}>
                    {isNow ? '▶ ' : ''}
                    {it.type === 'task' && <PriDot q={it.quadrant} size={13} />}
                    {it.title}
                  </Text>
                  <Text style={styles.itemMeta}>
                    {st.label}
                    {it.energyCost ? ` · ${COST_CN[it.energyCost]}` : ''}
                    {it.note ? ` · ⚠️ ${it.note}` : ''}
                    {editable ? (open ? '' : ' · 点击修改') : ''}
                  </Text>
                </View>
              </TouchableOpacity>
              {open && renderEditor?.(it)}
            </View>
          );
        })
      )}
    </View>
  );
}

/** 聊天记录全存，但设个上限：最多 3000 条、约 1.5 MB（太旧的先删） */
function capHistory(h: Msg[]): Msg[] {
  let out = h.slice(-3000);
  while (out.length > 50 && JSON.stringify(out).length > 1_500_000) out = out.slice(Math.ceil(out.length / 10));
  return out;
}

/** 输入框上方的提问示例：让人知道除了加任务，还能找 AI 商量事情 */
const IDEAS = [
  '假期有 4 天，想玩游戏、写点作业、练琴，还想出去玩，帮我规划一下',
  '这周事情太多了，帮我看看哪些可以往后放',
  '我总是拖着不写论文，有什么办法？',
  '今天还剩什么？先做哪个比较好？',
];

/** 新回答和最近几条 AI 回答的相似度（三字片段重合率）超过 80%：多半是照抄 */
function sameAsBefore(reply: string, h: Msg[]): boolean {
  const norm = (x: string) => x.replace(/[\s\p{P}\p{S}]/gu, '');
  const grams = (x: string) => {
    const g = new Set<string>();
    for (let i = 0; i + 3 <= x.length; i++) g.add(x.slice(i, i + 3));
    return g;
  };
  const a = grams(norm(reply));
  if (a.size < 40) return false;
  return h
    .filter(m => m.role === 'assistant')
    .slice(-8)
    .some(m => {
      const b = grams(norm(m.content));
      if (b.size < 40) return false;
      let n = 0;
      for (const g of a) if (b.has(g)) n++;
      return n / Math.min(a.size, b.size) > 0.8;
    });
}

/** 只回了「好的 / 收到 / 明白」这类话 */
const HOLLOW_RE = /^(好的?|好嘞|好哒|收到|明白了?|了解|知道了|没问题|ok|okay|嗯+|行|可以)[，,。.!！~～\s]*(?:♪)?$/i;
/** 用户自己只是在应答（谢谢 / 好的 / 嗯）：这时 AI 回「好的」是正常的 */
const ACK_RE = /^(好的?|好嘞|嗯+|ok|okay|谢谢|多谢|thanks|thx|收到|知道了|没事了?|算了|不用了?|行)[，,。.!！~～\s]*$/i;
function isHollow(r: { reply: string; actions: unknown[] }): boolean {
  if (r.actions.length) return false;
  const t = r.reply.trim();
  return !t || HOLLOW_RE.test(t) || t.replace(/[\s，,。.!！~～♪]/g, '').length <= 3;
}

/** AI 回的 JSON 字段名不一定规范：reply / message / response…、actions / operations…，甚至直接是一个数组或单个操作 */
/** AI 整理出来的「我理解成」：一行条件 */
function understoodOf(r: unknown): string {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return '';
  const u = (r as Record<string, unknown>).understood;
  return typeof u === 'string' ? u.trim().replace(/\s+/g, ' ').slice(0, 160) : '';
}

/** 这句话像不像要排程 / 拆任务（用排程模型），还是普通聊天（用快的模型） */
// 只有真的要「重新排 / 拆 / 规划」时才用排程模型（慢但准）；「做完了」「加个任务」这类日常更新用快的
const PLAN_RE = /排一下|排程|重新排|帮我排|怎么排|安排|计划|规划|拆|日程|顺延|推迟|提前|来不及|赶不上|ddl|DDL|截止|这周|下周|周末|假期|考试周/;

/** AI 追问时给的可点选项（「问一个关键问题」） */
function askOptionsOf(r: unknown): string[] {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return [];
  const o = r as Record<string, unknown>;
  const a = o.ask ?? o.question;
  const opts = a && typeof a === 'object' ? (a as Record<string, unknown>).options : o.options;
  return Array.isArray(opts) ? opts.map(x => String(x ?? '').trim()).filter(x => x && x.length <= 40).slice(0, 4) : [];
}

function normalizeAiResult(r: unknown): { reply: string; actions: AssistantAction[] } {
  const isAction = (x: unknown) => !!x && typeof x === 'object' && typeof (x as { type?: unknown }).type === 'string';
  if (Array.isArray(r)) return { reply: '', actions: r.filter(isAction) as AssistantAction[] };
  if (!r || typeof r !== 'object') return { reply: typeof r === 'string' ? r : '', actions: [] };
  const o = r as Record<string, unknown>;
  if (isAction(o) && !('reply' in o)) return { reply: '', actions: [o as unknown as AssistantAction] };
  const actKey = ['actions', 'operations', 'ops', 'action', 'changes', '操作'].find(k => Array.isArray(o[k]) || isAction(o[k]));
  const rawActs = actKey ? o[actKey] : [];
  const actions = (Array.isArray(rawActs) ? rawActs : [rawActs]).filter(isAction) as AssistantAction[];
  // reply 可能是字符串，也可能被写成了段落数组、或者 {text: …} 这样的对象
  const asText = (v: unknown): string => {
    if (typeof v === 'string') return v;
    if (Array.isArray(v)) return v.map(asText).filter(Boolean).join('\n');
    if (v && typeof v === 'object') {
      const ob = v as Record<string, unknown>;
      for (const k of ['text', 'content', 'reply', 'message', 'answer']) if (typeof ob[k] === 'string') return ob[k] as string;
    }
    return '';
  };
  const replyKey = ['reply', 'message', 'response', 'answer', 'text', 'content', '回复', '回答', 'msg'].find(k => asText(o[k]).trim());
  let reply = replyKey ? asText(o[replyKey]) : '';
  if (!reply) {
    // 字段名完全不认识：拿最长的一段文字当回复
    const strs = Object.entries(o)
      .filter(([k]) => k !== actKey)
      .map(([, v]) => asText(v))
      .filter(t => t.trim().length > 1)
      .sort((a, b) => b.length - a.length);
    reply = strs[0] ?? '';
  }
  return { reply, actions };
}

export default function AssistantScreen({ mode = 'today', visible = true }: { mode?: 'today' | 'ai'; visible?: boolean }) {
  // AI 页一直挂着（切到别的页面也不卸载）：AI 想着的时候切走也会继续，输入框里的字也还在
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const [state, setState] = useState<PlanState | null>(null);
  const [schedule, setSchedule] = useState<ScheduleResult | null>(null);
  const [history, setHistory] = useState<Msg[]>([]);
  const [input, setInput] = useState('');
  // 草稿也存一份到本机：刷新页面 / 重开 App 后还在
  const draftLoaded = useRef(false);
  useEffect(() => {
    if (mode !== 'ai') return;
    AsyncStorage.getItem(AI_DRAFT_KEY)
      .then(v => {
        if (v) setInput(cur => cur || v);
      })
      .catch(() => {})
      .finally(() => {
        draftLoaded.current = true;
      });
  }, [mode]);
  useEffect(() => {
    if (mode !== 'ai' || !draftLoaded.current) return;
    const t = setTimeout(() => void AsyncStorage.setItem(AI_DRAFT_KEY, input).catch(() => {}), 400);
    return () => clearTimeout(t);
  }, [input, mode]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [saving, setSaving] = useState(false);
  // 最近一次应用的快照 id（还能撤销的那次）
  const [undoableId, setUndoableId] = useState<string | null>(null);
  useEffect(() => {
    loadUndo().then(u => setUndoableId(u?.id ?? null));
  }, []);
  const undoApply = async (m: ChatMsg) => {
    const snap = await loadUndo();
    if (!snap || snap.id !== m.undoId) return;
    const ok = await confirmAsync(
      '撤销这次应用？任务、日历、重要日子和日记会恢复到应用之前。\n注意：应用之后你做的其他改动（比如勾完成、手动加的任务）也会一起撤回。',
      { okText: '撤销', danger: true }
    );
    if (!ok) return;
    try {
      await saveEvents(snap.events as never);
      await saveDiaryDays(snap.diary as never);
      const sch = await commitState(snap.state);
      setState(snap.state);
      setSchedule(sch);
      await clearUndo();
      setUndoableId(null);
      saveHistory(
        history.map(x => (x === m ? { ...x, undoId: undefined, content: `${x.content}\n（已撤销，恢复到应用前。）` } : x))
      );
    } catch (e: any) {
      setError('撤销失败：' + (e?.message || e));
    }
  };
  const inputRef = useRef<TextInput>(null);
  // 附带的图片（任务要求截图）
  const [images, setImages] = useState<AttachedImage[]>([]);
  // 上传的文档（已经读出文字）
  const [docs, setDocs] = useState<DocAttach[]>([]);
  const [docBusy, setDocBusy] = useState('');
  const addDocs = useCallback(async (files: File[]) => {
    const list = files.filter(isDocFile).slice(0, MAX_DOCS);
    if (!list.length) {
      if (files.length) setError('支持 PDF、Word（.docx）、PPT（.pptx）、Excel（.xlsx）和文本文件。');
      return;
    }
    setError('');
    for (const f of list) {
      setDocBusy(`正在读「${f.name}」…`);
      try {
        const d = await readDoc(f);
        setDocs(prev => [...prev.filter(x => x.name !== d.name), d].slice(-MAX_DOCS));
      } catch (e: any) {
        setError(e?.message || String(e));
      }
    }
    setDocBusy('');
  }, []);
  const [dragOver, setDragOver] = useState(false);
  const addFiles = useCallback(async (files: File[]) => {
    if (!files.length) return;
    try {
      const all = await Promise.all(files.slice(0, MAX_IMAGES).map(f => fileToImage(f)));
      // 读出来太小的（几个像素，基本是空白）不要，免得 AI 说「图是空白的」
      const list = all.filter(im => im.w === undefined || (im.w >= 16 && (im.h ?? 16) >= 16));
      if (list.length < all.length) setError('有图片读出来几乎是空白的，已经去掉了；换成截图（PNG / JPG）或者另存为图片再上传试试。');
      setImages(prev => [...prev, ...list].slice(0, MAX_IMAGES));
      setError('');
    } catch (e: any) {
      setError(e?.message || String(e));
    }
  }, []);
  // 在 AI 页任何地方 Ctrl+V 粘贴截图，都会附到输入框；也可以把图片 / 文档拖进来
  useEffect(() => {
    if (typeof window === 'undefined' || !window.addEventListener || mode !== 'ai') return;
    const onPaste = (e: ClipboardEvent) => {
      if (!visibleRef.current) return;
      const files = imagesFromTransfer(e.clipboardData);
      if (files.length) {
        e.preventDefault();
        addFiles(files);
        return;
      }
      // 粘贴的东西里没有文字（多半是微信 / QQ 截图）：换几种办法再找图片
      const txt = e.clipboardData?.getData('text/plain') || '';
      if (!txt.trim()) {
        const dt = e.clipboardData;
        imagesFromClipboardFallback(dt).then(more => {
          if (more.length) addFiles(more);
          else setError('剪贴板里没找到图片。微信截图可以先点「完成」或「复制」再粘贴；还不行就把截图另存为图片，点「🖼️ 图片」上传。');
        });
      }
    };
    const onDragOver = (e: DragEvent) => {
      if (!visibleRef.current) return;
      if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
        e.preventDefault();
        setDragOver(true);
      }
    };
    const onDragLeave = (e: DragEvent) => {
      if (!e.relatedTarget) setDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!visibleRef.current) return;
      const files = imagesFromTransfer(e.dataTransfer);
      // 拖进来的文档（PDF / Word / PPT …）
      const docFiles = Array.from(e.dataTransfer?.files ?? []).filter(isDocFile);
      setDragOver(false);
      if (files.length || docFiles.length) e.preventDefault();
      if (files.length) addFiles(files);
      if (docFiles.length) addDocs(docFiles);
    };
    window.addEventListener('paste', onPaste);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [addFiles, addDocs]);


  const reload = useCallback(async () => {
    const old = await loadJSON<ScheduleResult | null>(KEYS.schedule, null);
    const s = await loadPlanState();
    setState(s);
    const sch = await commitState(s); // 打开页面时从现在开始刷新一次排程
    setSchedule(sch);
    // 自动补排：错过的任务块已经被重新排进后面的空档，告诉用户挪到了哪里
    // 习惯档案：记下每个已结束的任务块有没有按时开始
    await appendBlockLog(endedBlocks(old, s));
    // 错过 / 顺延 / 赶不上截止的提醒统一由 CarryAlertHost 弹窗（在哪个页面都能看到）
  }, []);

  // 别处改了数据（比如拆解、在日历上改）：只重新读一遍显示，不再重排保存。
  // （以前这里会重排 → 保存 → 又发出「数据变了」→ 又重排…… 一直空转，整个 App 变卡，日历格子点不开）
  const reloadView = useCallback(async () => {
    setState(await loadPlanState());
    setSchedule(await loadJSON<ScheduleResult | null>(KEYS.schedule, null));
  }, []);
  // 有任务块刚结束（后台提醒服务发出的信号）：从现在起重排一次
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const onStale = () => reload();
    window.addEventListener(SCHEDULE_STALE_EVENT, onStale);
    window.addEventListener(DATA_CHANGED_EVENT, reloadView);
    return () => {
      window.removeEventListener(SCHEDULE_STALE_EVENT, onStale);
      window.removeEventListener(DATA_CHANGED_EVENT, reloadView);
    };
  }, [reload, reloadView]);

  useEffect(() => {
    reload();
    const loadHist = async () => {
      try {
        const raw = await AsyncStorage.getItem(ASSISTANT_HISTORY_KEY);
        if (raw) setHistory(JSON.parse(raw));
      } catch {}
    };
    loadHist();
    // 早晚简报等从别处加进对话的消息：重新读一下
    window.addEventListener(HISTORY_APPENDED_EVENT, loadHist);
    return () => window.removeEventListener(HISTORY_APPENDED_EVENT, loadHist);
  }, [reload]);

  // Ctrl+K 聚焦输入框
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const focus = () => visibleRef.current && inputRef.current?.focus();
    window.addEventListener(FOCUS_ASSISTANT_EVENT, focus);
    const t = setTimeout(focus, 300);
    return () => {
      window.removeEventListener(FOCUS_ASSISTANT_EVENT, focus);
      clearTimeout(t);
    };
  }, []);

  const histRef = useRef<Msg[]>([]);
  histRef.current = history;
  const saveHistory = (h: Msg[]) => {
    const trimmed = capHistory(h);
    histRef.current = trimmed;
    setHistory(trimmed);
    void AsyncStorage.setItem(ASSISTANT_HISTORY_KEY, JSON.stringify(trimmed));
  };
  /** 复盘、空档建议这类卡片往对话里加一句 */
  // 从卡片（复盘、记精力、空档…）往对话里加一条：按存着的那份加，并通知 AI 页重新读
  // （AI 页一直挂着，不通知的话它看不到，下次保存还会把这条盖掉）
  const appendNote = (text: string) => {
    const msg = { role: 'assistant' as const, content: text, at: new Date().toISOString() };
    setHistory(prev => capHistory([...prev, msg]));
    void (async () => {
      let stored: Msg[] = [];
      try {
        const raw = await AsyncStorage.getItem(ASSISTANT_HISTORY_KEY);
        if (raw) stored = JSON.parse(raw);
      } catch {}
      const h = capHistory([...stored, msg]);
      await AsyncStorage.setItem(ASSISTANT_HISTORY_KEY, JSON.stringify(h)).catch(() => {});
      if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new Event(HISTORY_APPENDED_EVENT));
    })();
  };
  // 引用之前的一条消息
  const [quote, setQuote] = useState<Msg | null>(null);

  // 预览：只应用勾选的操作，算出新排程
  const preview = useMemo(() => {
    if (!proposal || !state) return null;
    const chosen = proposal.actions.filter((_, i) => proposal.enabled[i] && proposal.changes[i]?.ok);
    const { next } = applyActions(withWorkDates(state, proposal.workDates), chosen);
    return { next, schedule: replan(next), count: chosen.length, chosen };
  }, [proposal, state]);

  /** 「#ES pre 12/8」：直接加成 DDL。处理了返回 true；没写日期等情况返回 false，交给 AI */
  const addDdlLocally = async (text: string, userMsg: Msg): Promise<boolean> => {
    const pre = text.match(/^关于\s*(\d{4}-\d{2}-\d{2})\s*这天[：:]\s*/);
    const body = pre ? text.slice(pre[0].length) : text;
    const lines = body.split(/\n+/).map(l => l.trim()).filter(Boolean);
    if (!lines.length || !lines.every(l => /^[#＃]/.test(l))) return false;
    const today = todayStr();
    const items = lines.map(l => {
      const p = parseDdlLine(l, today);
      return p ? { title: p.title, date: p.date ?? pre?.[1], split: /^[#＃]+\s*[?？]|^[?？]+\s*[#＃]/.test(l) } : null;
    });
    if (items.some(x => !x || !x.date)) return false;
    const fresh = await loadPlanState();
    const existing = allTasks(fresh.goals).map(r => r.task);
    const todo = (items as { title: string; date: string; split: boolean }[]).filter(
      x => !existing.some(t => !t.done && t.title === x.title && t.due === x.date)
    );
    const dup = items.length - todo.length;
    const { next, changes } = applyActions(
      fresh,
      todo.map(x => ({ type: 'add_task' as const, title: x.title, due: x.date, estimateMin: 30, energyCost: 'medium' as const }))
    );
    const ok = changes.filter(c => c.ok).length;
    if (ok) await commitState(next);
    setState(ok ? next : fresh);
    const list = todo.map(x => `「${x.title}」${x.date.slice(5)} 截止`).join('、');
    const reply = [
      ok ? `🔴 已记成 DDL：${list}。日历上那天显示红字，不会自动排时间。` : '',
      dup ? `有 ${dup} 条和现有的 DDL 同名同日，没有重复加。` : '',
      ok ? `要拆成几步提前做，就说「拆一下 ${todo[0].title}」，子任务会排在截止日之前。` : '',
    ]
      .filter(Boolean)
      .join('\n');
    saveHistory([...markPending(history, 'dismissed'), userMsg, { role: 'assistant', content: reply, at: new Date().toISOString() }]);
    setProposal(null);
    setInput('');
    const splitOne = todo.find(x => x.split);
    if (ok && splitOne) {
      const added = allTasks(next.goals).find(r => r.task.title === splitOne.title && r.task.due === splitOne.date);
      if (added) openBreakdown(added.task.id);
    }
    return true;
  };

  // ---------- 「🧩 帮我拆」：在对话里进行 ----------
  const md = (d?: string) => (d ? `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}` : '');
  /** 拆好的步骤做成一个方案（和平时的方案一样：每格能改，点确认才生效） */
  const showBreakdownProposal = async (taskId: string, steps: BreakdownStep[], summary: string | undefined, base: Msg[]) => {
    const fresh = await loadPlanState();
    setState(fresh);
    const action = {
      type: 'split_task' as const,
      taskId,
      steps: steps.map(st => ({ title: st.title, estimateMin: st.estimateMin, energyCost: st.energyCost, date: st.date, note: st.note })),
      by: 'ai' as const,
    } as AssistantAction;
    const { next, changes } = applyActions(fresh, [action]);
    let reply = summary?.trim() || `拆成了 ${steps.length} 步，第一步很小，现在就能开始。`;
    try {
      const sum = scheduleSummary(fresh, next, [action]);
      if (sum) reply += `\n\n${sum}`;
    } catch {}
    reply += '\n👉 每一步都能在下面直接改，满意就点「确认」；想调整也可以接着跟我说，比如「第二步放到周五」。';
    saveHistory([...base, { role: 'assistant', content: reply, at: new Date().toISOString(), proposal: 'pending' }]);
    setProposal({ reply, actions: [action], changes, enabled: changes.map(c => c.ok) });
  };
  const startBreakdown = async (taskId: string) => {
    const fresh = await loadPlanState();
    const t = allTasks(fresh.goals).find(r => r.task.id === taskId)?.task;
    if (!t) return;
    setError('');
    const userMsg: Msg = { role: 'user', content: `🧩 帮我拆：${t.title}${t.due ? `（${md(t.due)} 截止）` : ''}`, at: new Date().toISOString() };
    const h1 = [...markPending(histRef.current, 'dismissed'), userMsg];
    saveHistory(h1);
    setProposal(null);
    setLoading(true);
    try {
      const r = await requestBreakdown(taskId);
      if (r.questions?.length) {
        const qs = r.questions;
        const content = [
          `好呀，我们来拆「${t.title}」${t.due ? `（${md(t.due)} 截止）` : ''}。先问你${qs.length > 1 ? '两' : '一'}个问题，拆得会更准：`,
          ...qs.map((q, i) => `${qs.length > 1 ? `${i + 1}. ` : ''}${q}`),
          '直接在下面回答就好，几个字也行；不想答就点「跳过，直接拆」。',
        ].join('\n');
        saveHistory([...h1, { role: 'assistant', content, at: new Date().toISOString(), options: ['跳过，直接拆'], breakdownFor: taskId, breakdownQs: qs }]);
      } else {
        await showBreakdownProposal(taskId, r.steps ?? [], r.summary, h1);
      }
    } catch (e: any) {
      const msg = e?.message || String(e);
      setError(/key|Key|密钥|401/.test(msg) ? '还没有配置 AI Key：到「⚙️ 设置 → 🤖 AI」填入 API Key。' : msg);
    } finally {
      setLoading(false);
    }
  };
  /** 回答了拆分前的问题：拿去拆 */
  const answerBreakdown = async (q: Msg, text: string) => {
    const taskId = q.breakdownFor as string;
    setInput('');
    setError('');
    const h1 = [...histRef.current, { role: 'user' as const, content: text, at: new Date().toISOString() }];
    if (/^(算了|不拆了|取消|先不拆)/.test(text)) {
      saveHistory([...h1, { role: 'assistant', content: '好，那先不拆了，想拆的时候再叫我。', at: new Date().toISOString() }]);
      return;
    }
    saveHistory(h1);
    setLoading(true);
    try {
      const skip = /^跳过|直接拆/.test(text);
      const qs = q.breakdownQs ?? [];
      const r = await requestBreakdown(taskId, [{ q: qs.join('；') || '补充说明', a: skip ? '' : text }]);
      await showBreakdownProposal(taskId, r.steps ?? [], r.summary, h1);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setLoading(false);
    }
  };

  // ---------- 精力 → 排程：「累 / 还行 / 有劲」出一个调整子任务的方案 ----------
  const startEnergyPlan = async (req: EnergyPlanRequest) => {
    setError('');
    const info = ENERGY_LEVELS.find(x => x.v === req.level) ?? ENERGY_LEVELS[1];
    const kindInfo = req.kind ? TIRED_KINDS.find(k => k.v === req.kind) : undefined;
    if (req.log) await recordQuickEnergy(info.score, `一键：${info.label}${kindInfo ? `（${kindInfo.label}）` : ''}`, req.kind);
    const fresh = await loadPlanState();
    const sch = await commitState(fresh);
    setState(fresh);
    setSchedule(sch);
    const running = await loadJSON<{ taskId?: string } | null>('@myplan__gap_timer', null);
    const plan = energyPlan(fresh, sch, req.level, new Date(), running?.taskId, req.kind);
    const userMsg: Msg = { role: 'user', content: kindInfo?.say ?? info.say, at: new Date().toISOString() };
    const h1 = [...markPending(histRef.current, 'dismissed'), userMsg];
    let reply = plan.lines.join('\n');
    if (plan.actions.length) {
      try {
        const sum = scheduleSummary(fresh, applyActions(fresh, plan.actions).next, plan.actions);
        if (sum) reply += `\n\n${sum}`;
      } catch {}
      reply += '\n👉 每一项都能在下面改，点「确认」才生效。';
    }
    // 累：下面给「其实是困 / 脑子累 / 不想动」，点了按那种累重新出方案
    const kindOpts = req.level === 'low' ? TIRED_KINDS.filter(k => k.v !== req.kind).map(k => k.label) : [];
    if (req.level === 'low' && !req.kind) reply += '\n\n（如果说得出是哪种累，点下面的选项，方案会不一样）';
    const ask = plan.must.length
      ? { options: ['拆成小段（每段约 30 分钟）', '晚点再做（1 小时后）', '照原样', ...kindOpts], energyMust: plan.must, ...(kindOpts.length ? { energyKind: true } : {}) }
      : kindOpts.length
      ? { options: kindOpts, energyKind: true }
      : {};
    saveHistory([...h1, { role: 'assistant', content: reply, at: new Date().toISOString(), ...(plan.actions.length ? { proposal: 'pending' as const } : {}), ...ask }]);
    if (plan.actions.length) {
      const { changes } = applyActions(fresh, plan.actions);
      setProposal({ reply, actions: plan.actions, changes, enabled: changes.map(c => c.ok) });
    } else setProposal(null);
  };
  /** 回答「今天必须做完的费脑子任务怎么处理」 */
  const answerEnergyMust = async (q: Msg, text: string) => {
    setInput('');
    const choice = /拆/.test(text) ? 'split' : /晚|等|歇/.test(text) ? 'later' : 'keep';
    const extra = mustActions(q.energyMust ?? [], choice);
    const fresh = await loadPlanState();
    const base = proposal?.actions ?? [];
    const actions = [...base, ...extra];
    const h1 = [...histRef.current, { role: 'user' as const, content: text, at: new Date().toISOString() }];
    if (!actions.length) {
      saveHistory([...h1, { role: 'assistant', content: '好，那几个照原样留在今天。累了记得中间歇一歇。', at: new Date().toISOString() }]);
      return;
    }
    const { next, changes } = applyActions(fresh, actions);
    let reply = choice === 'split' ? '好，今天必须做完的拆成了小段，每段之间会自然留出休息。' : choice === 'later' ? '好，先歇一会儿，一小时后再开始那几个。' : '好，那几个照原样。';
    try {
      const sum = scheduleSummary(fresh, next, actions);
      if (sum) reply += `\n\n${sum}`;
    } catch {}
    reply += '\n👉 点「确认」才生效。';
    saveHistory([...markPending(h1, 'dismissed'), { role: 'assistant', content: reply, at: new Date().toISOString(), proposal: 'pending' }]);
    setProposal({ reply, actions, changes, enabled: changes.map(c => c.ok) });
  };

  const send = async (raw?: string) => {
    // 记住 AI 最后一次给的原始 JSON（里面可能有追问的选项 ask.options）
    let lastParsed: unknown = null;
    const norm = (r: unknown) => {
      lastParsed = r;
      return normalizeAiResult(r);
    };
    // 只发有效的图片（防止空的 data URL 让 AI 报 Unsupported image_url format）
    const pics = raw === undefined ? images.filter(im => /^data:image\/[\w.+-]+;base64,/.test(im.dataUrl)) : [];
    if (raw === undefined && images.length > pics.length) setError(`有 ${images.length - pics.length} 张图片没读出来，已经跳过；可以重新截图再发。`);
    const ds = raw === undefined ? docs : [];
    const text =
      (raw ?? input).trim() ||
      (pics.length ? '这是任务要求的截图，帮我拆成子任务并排进日程。' : ds.length ? '根据这份文档帮我分析一下要做什么，拆成任务排进日程。' : '');
    if (!text || loading || !state) return;
    // 上一条是「帮我拆」时 AI 问的问题：这句就是回答，拿去拆
    const lastMsg = histRef.current[histRef.current.length - 1];
    if (lastMsg?.role === 'assistant' && lastMsg.breakdownFor && !pics.length && !ds.length) {
      await answerBreakdown(lastMsg, text);
      return;
    }
    if (lastMsg?.role === 'assistant' && lastMsg.energyKind && text.length < 30 && tiredKindOf(text)) {
      setInput('');
      await startEnergyPlan({ level: 'low', log: false, kind: tiredKindOf(text) });
      return;
    }
    if (lastMsg?.role === 'assistant' && lastMsg.energyMust?.length && /拆|晚|等|歇|照原样|不用|算了/.test(text) && text.length < 30) {
      await answerEnergyMust(lastMsg, text);
      return;
    }
    setError('');
    setInput('');
    const q = raw === undefined ? quote : null;
    const userMsg: Msg = {
      role: 'user',
      content: `${ds.length ? `📄 [${ds.map(d => d.name).join('、')}] ` : ''}${pics.length ? `🖼️ [${pics.length} 张图片] ` : ''}${text}`,
      at: new Date().toISOString(),
      ...(ds.length ? { docs: ds.map(d => ({ name: d.name, label: docLabel(d), text: d.text.slice(0, 16000) })) } : {}),
      ...(q ? { quote: { at: q.at, text: q.content.replace(/\s+/g, ' ').slice(0, 120) } } : {}),
    };
    if (q) setQuote(null);
    // 引用的原文整段发给 AI（历史里只留一小段）
    const quoteNote = q
      ? `\n\n（我引用了${q.role === 'assistant' ? '你' : '我'}在 ${q.at.slice(0, 10)} 说的这段，请以它为依据来做我这次说的事，比如把细化后的任务放进这个安排里对应的时间段：\n【引用开始】\n${q.content.slice(0, 4000)}\n【引用结束】）`
      : '';
    // # 开头 = DDL：有日期就直接记上，不用等 AI（日历「问 AI」带过来的「关于 某天 这天：#…」用那天）
    if (!pics.length && !ds.length && !q && (await addDdlLocally(text, userMsg))) return;
    if (pics.length) setImages([]);
    if (ds.length) setDocs([]);
    // 文档的文字和读文档的要求，跟这句话一起发给 AI
    const docNote = ds.length ? docBlock(ds) + DOC_PROMPT : '';
    // 发新消息时，上一个还没点「应用」的方案不丢：把它勾选的操作并进这次的新方案里
    const carried = proposal ? proposal.actions.filter((_, i) => proposal.enabled[i] && proposal.changes[i]?.ok) : [];
    const h1 = [...markPending(history, 'dismissed'), userMsg];
    saveHistory(h1);
    setLoading(true);
    try {
      const cfg = await getAiConfig();
      if (!cfg.apiKey) throw new Error('还没有配置 AI Key：到「⚙️ 设置 → 🤖 AI」里填入 API Key（可以选 DeepSeek、Kimi、智谱等任一家）。');
      const fresh = await loadPlanState();
      setState(fresh);
      const insights = buildInsights(fresh.timeLogs, fresh.goals, await loadBlockLog(), reasonSummary(await loadReviews()));
      const evs = await loadEvents();
      const today0 = todayStr();
      const upcoming = Array.from({ length: 30 }, (_, k) => addDays(today0, k))
        .flatMap(d => eventsOn(evs, d).map(e => `${d}${e.time ? ' ' + e.time : ''} ${e.title}${e.yearly ? '（每年）' : ''}`));
      const context =
        buildContext(fresh, schedule, new Date(), habitsForAi(insights, fresh.memories ?? [])) +
        `\n\n## 接下来 30 天的重要事件（只是标记，不是任务）\n${upcoming.length ? upcoming.join('\n') : '（没有）'}`;
      const pendingNote = carried.length
        ? `\n\n（注意：上一个方案用户还没点「应用」，里面是这些操作：${JSON.stringify(carried)}。如果这次要调整安排，请输出一份**完整的最新方案**：上一个方案里还需要的操作照抄进来、要改的改好、不要的直接不写——系统会用你这次的方案整个替换上一个，只给用户看最新这一版。如果这次只是提问、不改安排，actions 留空，上一个方案会原样保留。）`
        : '';
      const personaTone = chatPersonaPrompt(await loadPersona());
      // 作息限制每次都贴在这句话后面（放在最后，AI 最不容易忽略；也防止它照抄以前的方案）
      const se = fresh.settings;
      const WK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
      // 休息日例外：这次的话、引用的那段、最近几条消息里明确说了要在那天做的（「明天也想学」「周日也排上」）
      let workDates: string[] = [];
      let mergedNote = '';
      const restOk = allowedRestDays(
        se,
        [
          { text: text + quoteNote, day: todayStr() },
          ...h1
            .slice(0, -1)
            .filter(m => m.role === 'user')
            .slice(-4)
            .map(m => ({ text: `${m.content} ${(m as { quote?: { text?: string } }).quote?.text ?? ''}`, day: m.at ? toDateStr(new Date(m.at)) : todayStr() })),
        ],
        todayStr(),
        se?.days ?? 14
      );
      const restOkNote = restOk.size
        ? `；但用户已经明确要在 ${[...restOk].map(d => `${d.slice(5)}（${WK[new Date(`${d}T12:00:00`).getDay()]}）`).join('、')} 安排事情，这几天照常排，不要再挪走`
        : '';
      const rulesNote = se
        ? `\n\n（系统提醒，必须遵守：每天只能在 ${minutesToHM(se.dayStartMin)}–${minutesToHM(se.dayEndMin)} 之间安排任务，startTime 不能早于 ${minutesToHM(se.dayStartMin)}；一次最多专注 ${se.maxFocusMin} 分钟、块之间休息 ${se.breakMin} 分钟${se.playMinPerDay > 0 ? `；每天最后 ${se.playMinPerDay} 分钟（${minutesToHM(Math.max(0, se.dayEndMin - se.playMinPerDay))} 以后）是玩的时间，不排任务` : ''}${se.restDayWeekday !== null && se.restDayWeekday !== undefined ? `；${WK[se.restDayWeekday]}是休息日（用户明确要的除外）${restOkNote}` : ''}。如果对话历史里你以前给过不符合这些的方案，这次不要照抄，按这些限制重新排，reply 里写的时间也要符合。）`
        : '';
      const msgs: ChatMessage[] = [
        { role: 'system', content: SYSTEM_PROMPT + personaTone },
        { role: 'system', content: `当前数据：\n${context}` },
        ...historyForAi(h1.slice(-9, -1)),
        pics.length
          ? {
              role: 'user',
              content: [
                { type: 'text', text: `${text}${docNote}${quoteNote}\n\n${IMAGE_PROMPT}${pendingNote}${rulesNote}` },
                ...pics.map(p => ({ type: 'image_url' as const, image_url: { url: p.dataUrl } })),
              ],
            }
          : { role: 'user', content: text + docNote + quoteNote + pendingNote + rulesNote },
      ];
      // 看图用看图模型；排程 / 拆任务 / 读文档用「排程模型」（比如 deepseek-reasoner，设置里可选）；闲聊用平常的模型
      const aiOpts = pics.length
        ? visionOpts(cfg.visionModel)
        : cfg.planModel && (ds.length || PLAN_RE.test(text + quoteNote))
          ? { model: cfg.planModel, think: cfg.planThink ?? 'low' }
          : undefined;
      let result = norm(await callChatJSON<unknown>(msgs, aiOpts));
      // 回了个空的、或者只回「好的 / 收到」却什么都没做（多半是没听懂）：让它认真理解后再答一次
      const userJustAcks = ACK_RE.test(text.trim());
      for (let attempt = 0; attempt < 2 && !userJustAcks && isHollow(result); attempt++) {
        const empty = !result.reply.trim();
        result = norm(
          await callChatJSON<unknown>(
            [
              ...msgs,
              { role: 'assistant', content: lastJSONRaw.slice(0, 2000) || '{}' },
              {
                role: 'user',
                content: empty
                  ? '你刚才的回复是空的，我看不到任何内容。请重新回答上一条：要改数据就在 actions 里写出操作；觉得不用改，就在 reply 里说明当前数据里对应的是哪一条、在哪天。reply 不能为空。'
                  : `你只回了「${result.reply.trim()}」，但什么都没做，我不知道你理解成了什么。请重新理解我上一条话「${text.slice(0, 300)}」：` +
                    '先按最可能的意思直接给出操作（actions）并在 reply 里说清楚你理解成了什么、做了什么；' +
                    '如果确实有两种以上理解，就在 reply 里列出 2–3 个具体选项问我（比如「你是想 ① 加一个 12/8 截止的 DDL，还是 ② 记进 12/8 的日记？」）。' +
                    '不要只回「好的」「收到」这类话。',
              },
            ],
            aiOpts
          )
        );
      }
      // 回答和以前的某次几乎一模一样（照抄了旧方案，新的限制没管）：去掉对话历史，要求它重新排
      if (result.reply.trim() && sameAsBefore(result.reply, h1)) {
        result = norm(
          await callChatJSON<unknown>(
            [
              msgs[0],
              msgs[1],
              msgs[msgs.length - 1],
              {
                role: 'user',
                content: `（你刚才差点把以前的回答原样又发了一遍。不要参考以前的方案，只按「当前数据」和上面的限制重新安排这件事：${text.slice(0, 300)}）`,
              },
            ],
            aiOpts
          )
        );
      }
      // 方案违反作息设置（休息日、一段太长、太早太晚、没留休息）：把问题列给 AI，让它改一次
      // （先把没要求的拆分合回去再检查，免得为了拆出来的步骤白白重问一次）
      {
        const acts0 = unsplitUnlessAsked(result.actions as any[], text + quoteNote).actions;
        const bad = planViolations(acts0, se, text, todayStr(), restOk);
        // 今天还有空档却全推到以后（用户没说今天不做了）：提醒 AI 先用今天剩下的时间
        try {
          const st0 = await loadPlanState();
          const sch0 = await loadJSON<ScheduleResult | null>(KEYS.schedule, null);
          const touched = new Set<string>();
          for (const a of acts0 as any[]) if (a?.taskId) touched.add(a.taskId);
          for (const r of allTasks(st0.goals)) if (r.task.parentId && touched.has(r.task.parentId)) touched.add(r.task.id);
          const timed = (acts0 as any[]).flatMap(a =>
            a?.type === 'split_task' && Array.isArray(a.steps) ? a.steps.map((s: any) => s?.date) : [a?.notBefore ?? a?.date]
          );
          const plansDates = timed.filter(Boolean).length > 0;
          const usesToday = timed.includes(todayStr());
          const free = todayFreeSlots(st0, sch0, new Date(), 30, touched);
          const freeMin = free.reduce((n, f) => n + f.end - f.start, 0);
          if (plansDates && !usesToday && freeMin >= 60 && !/今天(不|别|先不|就不|算了)|累|明天(再|开始)|休息/.test(text))
            bad.push(
              `今天还有 ${free.map(f => `${minutesToHM(f.start)}–${minutesToHM(f.end)}`).join('、')}（共 ${freeMin} 分钟）空着，方案却全排到以后了：截止近的事先用今天剩下的空档，再往后排（用户没说今天不做）`
            );
        } catch {}
        // 子任务的先后顺序不能被改乱（第 8–14 页不能跑到第 15–21 页后面）
        try {
          const before = await loadPlanState();
          const after = applyActions(before, acts0 as AssistantAction[]).next;
          // 只管这次改出来的问题，原来就有的不算
          const old = new Set(stepOrderViolations([], allTasks(before.goals).map(r => r.task)));
          bad.push(...stepOrderViolations(acts0, allTasks(after.goals).map(r => r.task)).filter(v => !old.has(v)));
        } catch {}
        if (bad.length) {
          const fixed = norm(
            await callChatJSON<unknown>(
              [
                ...msgs,
                { role: 'assistant', content: lastJSONRaw.slice(0, 4000) || '{}' },
                {
                  role: 'user',
                  content:
                    `（系统检查：你的方案不符合用户的「作息与排程」设置——\n${bad.map(b => `· ${b}`).join('\n')}\n` +
                    '请改正后重新输出完整的 JSON：actions 和 reply 里写的日期、时间都要改成符合设置的。不要提「系统检查」，直接给改好的方案。）',
                },
              ],
              aiOpts
            )
          );
          if (fixed.reply.trim() || fixed.actions.length) result = fixed;
        }
      }
      // 用户没说要拆，AI 却拆成了子任务：合回一个任务
      const unsplit = unsplitUnlessAsked(result.actions as any[], text + quoteNote);
      // 他没说几点，就不用 AI 编的几点：交给排程程序算
      const noTimes0 = stripUnaskedTimes(unsplit.actions as AssistantAction[], text + quoteNote);
      // 说了「放到某天 / 那天做完」：那天就是截止（不会被每天费脑上限挤到第二天）
      // 又建了一遍已有的任务：改成挪已有的那个，不留两份
      // 你说的日子默认是「哪天做」不是截止；说了「放到某天」就定在那天
      const doDay = dateMeansDoDay(noTimes0.actions, text, todayStr()).actions;
      const merged = mergeIntoExisting(pinToStatedDay(doDay, text, todayStr()).actions as AssistantAction[], fresh);
      const noTimes = { ...noTimes0, actions: merged.actions };
      if (merged.merged.length) mergedNote = `（「${merged.merged.slice(0, 3).join('」「')}」${merged.merged.length > 3 ? '等' : ''}已经有了，这次是把原来那份挪过去，不会多出一份。）`;
      // 说了「那天不休息 / 都放到那天」：这些休息日这次照常排（应用时记进设置）
      const recentUser = [text + quoteNote, ...h1.slice(0, -1).filter(m => m.role === 'user').slice(-4).map(m => m.content)].join(' ');
      const usedDates = new Set(JSON.stringify(merged.actions).match(/\d{4}-\d{2}-\d{2}/g) ?? []);
      workDates = /不休息|不放假|照常|也排|也要|也学|也做|加班|放到|都放|全放|全部放|全都/.test(recentUser) ? [...restOk].filter(d => usedDates.has(d)) : [];
      // AI 方案里的预估标成「AI 估的」（统计时和你自己估的分开校准）
      result = {
        ...result,
        actions: noTimes.actions.map(a =>
          a.type === 'add_task' || a.type === 'split_task' || a.type === 'add_subtask' || (a.type === 'update_task' && a.estimateMin)
            ? ({ ...a, by: 'ai' } as AssistantAction)
            : a
        ),
      };
      const fresh2 = result.actions.map(a =>
        // 保险：AI 把 DDL / 作业 / 考试这类记成了重要事件 → 改回 DDL 任务
        a.type === 'add_event' && DDL_LIKE.test(String((a as any).title || ''))
          ? ({ type: 'add_task', title: String((a as any).title), due: String((a as any).date), estimateMin: 30, energyCost: 'medium' } as AssistantAction)
          : a
      );
      // 兜底：还排在休息日（用户没说那天）的，挪到下一天（先挪，再检查和固定日程撞不撞）
      const movedRest = moveOffRestDays(fresh2, se, text, todayStr(), restOk);
      // 兜底：AI 定的开始时间早于作息，直接改成作息开始的时间，并在回复里说明
      const fixedTimes: string[] = [];
      // AI 自己挑的时间早于作息：挪到「一天从」；你这句话里亲口说了的照你说的来
      const saidTime = (hm: string) => {
        const [h, m] = hm.split(':').map(Number);
        return text.includes(hm) || text.includes(`${h}点${m ? (m === 30 ? '半' : `${m}`) : ''}`) || text.includes(`${h}:${String(m).padStart(2, '0')}`);
      };
      if (se) {
        const early = (t: unknown) => {
          const m = typeof t === 'string' ? t.match(/^(\d{1,2})[:：](\d{2})$/) : null;
          return m ? Number(m[1]) * 60 + Number(m[2]) < se.dayStartMin && !saidTime(`${Number(m[1])}:${m[2]}`) && !saidTime(t as string) : false;
        };
        const startHM = minutesToHM(se.dayStartMin);
        for (const a of fresh2 as any[]) {
          if ((a.type === 'add_task' || a.type === 'update_task' || a.type === 'split_task') && early(a.startTime)) {
            fixedTimes.push(`${a.startTime}`);
            a.startTime = startHM;
          }
          if (a.type === 'split_task' && Array.isArray(a.steps))
            for (const st of a.steps)
              if (early(st.startTime)) {
                fixedTimes.push(`${st.startTime}`);
                st.startTime = startHM;
              }
        }
      }
      // 兜底：AI 自己挑的时间压在固定日程（上课、开会）上，挪到那节课结束之后。
      // 用户这句话里亲口说了这个时间的，照他说的来（他要的就是那个时间）
      {
        const said = (hm: string) => {
          const [h, m] = hm.split(':').map(Number);
          return text.includes(hm) || text.includes(`${h}点${m ? (m === 30 ? '半' : `${m}`) : ''}`) || text.includes(`${h}:${String(m).padStart(2, '0')}`);
        };
        const toMin = (t: string) => {
          const m = t.match(/^(\d{1,2})[:：](\d{2})$/);
          return m ? Number(m[1]) * 60 + Number(m[2]) : null;
        };
        const shift = (date: string | undefined, hm: string | undefined, len: number): string | undefined => {
          if (!date || !hm || said(hm)) return undefined;
          let st = toMin(hm);
          if (st === null) return undefined;
          const wd = new Date(`${date}T12:00:00`).getDay();
          const evs = fresh.fixed.filter(e => (e.date ? e.date === date : e.weekday === wd));
          const orig = st;
          for (let g = 0; g < 10; g++) {
            const hit = evs.find(e => e.startMin < (st as number) + Math.min(len, 90) && e.endMin > (st as number));
            if (!hit) break;
            st = hit.endMin + (se?.breakMin ?? 10);
          }
          if (st === orig) return undefined;
          fixedTimes.push(`${hm}（和固定日程冲突）`);
          return minutesToHM(st);
        };
        for (const a of fresh2 as any[]) {
          if (a.type === 'add_task' || a.type === 'update_task') {
            const n = shift(a.notBefore, a.startTime, Number(a.estimateMin) || 60);
            if (n) a.startTime = n;
          }
          if (a.type === 'split_task' && Array.isArray(a.steps))
            for (const st of a.steps) {
              const n = shift(st.date, st.startTime, Number(st.estimateMin) || 60);
              if (n) st.startTime = n;
            }
        }
      }
      // 去掉和上次方案重复的操作（AI 有时会把上一个方案再写一遍）
      // 每次只给最新的一版：这次有新方案就整个替换上一个；只是提问没给方案，就保留上一个
      const actions = fresh2.length ? fresh2 : carried;
      let reply = result.reply.trim() || (actions.length ? '我拟了一个调整方案，请确认。' : '');
      // 你没说几点：AI 话里自己编的钟点删掉（几点只看下面 App 排的那份，免得两边对不上）
      const timeStrip = actions.length ? stripReplyTimes(reply, text + quoteNote, HAS_CLOCK) : { text: reply, stripped: 0 };
      if (timeStrip.stripped && timeStrip.text) reply = timeStrip.text;
      if (mergedNote && actions.length) reply += `\n${mergedNote}`;
      if (workDates.length && actions.length) reply += `\n（${workDates.map(d => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`).join('、')} 这次不休息，照常排；应用后在「设置 → 作息」里能看到、能取消。）`;
      if (reply && fixedTimes.length)
        reply += `\n\n（App 提示：AI 定的 ${[...new Set(fixedTimes)].join('、')} 不符合你的作息或和固定日程撞了，已经自动挪开；具体几点以日历上显示的为准。）`;
      if (reply && unsplit.notes.length)
        reply += `\n\n（App 提示：${unsplit.notes.join('；')}。系统会按「一次最多专注」自动分段排进日程；要拆成具体步骤就跟我说「拆一下」。）`;
      if (reply && movedRest.length)
        reply += `\n\n（App 提示：休息日不排任务，${movedRest.join('、')}。要在休息日做就直接说那天。）`;
      {
        const still = planViolations(fresh2, se, text, todayStr(), restOk).filter(v => !v.includes('休息日'));
        if (reply && still.length && se)
          reply += `\n\n（App 提示：超过 ${se.maxFocusMin} 分钟的会自动切块、中间留 ${se.breakMin} 分钟休息，撞上的会顺延；具体几点以日历为准。也可以在下面的方案里直接改。）`;
      }
      let usedFallback = false;
      if (!reply) {
        usedFallback = true;
        const raw = lastJSONRaw.trim();
        const loose = extractReplyLoosely(raw);
        reply = loose
          ? loose
          : raw && !raw.startsWith('{') && !raw.startsWith('[')
            ? raw.slice(0, 3000)
            : 'AI 这次没给出内容（什么也没改）。换个说法再试一次，比如「ES pre 12/8 截止，加成 DDL」。';
      } else if (!userJustAcks && isHollow({ reply, actions })) {
        usedFallback = true;
        // 重试了还是只有一句「好的」：别假装做了，直接说没听懂，给几个能直接照抄的说法
        reply =
          `我没太理解「${text.slice(0, 40)}${text.length > 40 ? '…' : ''}」想让我做什么，这次什么都没改。你是想：\n` +
          '① 加任务 / DDL：比如「#ES pre 12/8」「明天下午写报告 2 小时」\n' +
          '② 改已有的：比如「把写报告挪到周五」「写报告做完了」\n' +
          '③ 记进日记：比如「记进日记：今天状态不错」\n' +
          '④ 问问题：比如「今天还剩什么」「帮我拆一下期末论文」\n' +
          '换个说法再发一次就行。';
      }
      // 只是写日记：不用确认，直接写进去
      if (actions.length > 0 && actions.every(a => a.type === 'add_diary')) {
        const ok = applyActions(fresh, actions).changes.filter(c => c.ok);
        for (const a of actions as { type: 'add_diary'; text: string; date?: string }[]) {
          if (String(a.text || '').trim()) await appendDiaryText(/^\d{4}-\d{2}-\d{2}$/.test(String(a.date)) ? String(a.date) : todayStr(), String(a.text));
        }
        saveHistory([
          ...h1,
          { role: 'assistant', content: `${reply}\n📔 已写进日记（${ok.length} 条），在「复盘 → 今日记录」的日记簿里能看到。`, at: new Date().toISOString() },
        ]);
        setProposal(null);
        return;
      }
      // 「我理解成」放在最前面，理解错了一眼能看出来
      const und0 = understoodOf(lastParsed);
      const und = actions.length ? stripReplyTimes(und0, text + quoteNote, HAS_CLOCK).text : und0;
      if (und && (actions.length || askOptionsOf(lastParsed).length)) reply = `🧭 **我理解成**：${und}\n\n${reply}`;
      // 具体几点由排程程序算好，接在后面给他看（AI 自己不编时间）
      if (actions.length) {
        try {
          const sum = scheduleSummary(withWorkDates(fresh, workDates), applyActions(withWorkDates(fresh, workDates), actions).next, actions);
          if (sum) reply += `\n\n${sum}`;
        } catch {}
      }
      if (carried.length && fresh2.length) reply += `\n（这是改好的最新一版，替换了上一个还没应用的方案。）`;
      // AI 自己写了这句就不再重复加
      reply = reply.replace(/^[ \t]*👉?[ \t]*点下面的「应用」后才会生效。?[ \t]*$/gm, '').trimEnd();
      if (actions.length) reply += '\n👉 点下面的「应用」后才会生效。';
      // AI 问了一个关键问题：把它给的选项做成可以直接点的按钮
      const askOpts = askOptionsOf(lastParsed);
      saveHistory([
        ...h1,
        {
          role: 'assistant',
          content: reply,
          at: new Date().toISOString(),
          ...(askOpts.length ? { options: askOpts } : {}),
          ...(actions.length ? { proposal: 'pending' as const } : {}),
          ...(usedFallback ? { raw: lastJSONRaw.slice(0, 4000) } : {}),
        },
      ]);
      if (actions.length > 0) {
        const { changes } = applyActions(fresh, actions);
        setProposal({ reply, actions, changes, enabled: changes.map(c => c.ok), workDates });
      } else {
        setProposal(null);
      }
    } catch (e: any) {
      // 格式实在解析不了：别报错，把 AI 的原话当普通回复显示出来
      if (e instanceof AiFormatError && e.raw.trim()) {
        const h2 = [...h1, { role: 'assistant' as const, content: e.raw.trim().slice(0, 3000), at: new Date().toISOString() }];
        saveHistory(h2);
        setProposal(null);
        return;
      }
      let msg = e instanceof SyntaxError ? 'AI 这次没回好，请再发一次。' : e?.message || String(e);
      if (pics.length && /image|vision|model/i.test(msg)) {
        msg = `看图失败：${msg}。可以到「⚙️ 设置 → 🤖 AI」检查「看图模型」（要选支持图片的模型），或者把图里的要求打成文字发给我。`;
        setImages(pics);
      }
      setError(msg);
    } finally {
      setLoading(false);
    }
  };

  // 从日历弹窗「问 AI」过来的话：页面数据就绪后自动发送
  const askedRef = useRef(false);
  useEffect(() => {
    if (!state || askedRef.current) return;
    askedRef.current = true;
    // 别的页面交过来的话：只在 AI 页取走（发送 / 填进输入框）
    if (mode === 'ai') {
      const bd = takePendingBreakdown();
      if (bd) startBreakdown(bd);
      const ep = takePendingEnergyPlan();
      if (ep) startEnergyPlan(ep);
      const pendingAsk = takePendingAsk();
      if (pendingAsk) send(pendingAsk);
      const pre = takePendingPrefill();
      if (pre !== null) {
        setInput(pre);
        setTimeout(() => inputRef.current?.focus(), 50);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  // 已经在 AI 页时，别的地方又交过来一句话：直接取走
  useEffect(() => {
    if (mode !== 'ai') return;
    const on = () =>
      setTimeout(() => {
        const a = takePendingAsk();
        if (a) send(a);
        const pre = takePendingPrefill();
        if (pre !== null) {
          setInput(pre);
          inputRef.current?.focus();
        }
      }, 80);
    window.addEventListener(ASK_AI_EVENT, on);
    // 已经在 AI 页时点了「🧩 帮我拆」
    const onBd = () =>
      setTimeout(() => {
        const id = takePendingBreakdown();
        if (id) startBreakdown(id);
      }, 80);
    window.addEventListener(BREAKDOWN_EVENT, onBd);
    // 已经在 AI 页时说了「累 / 有劲」
    const onEp = () =>
      setTimeout(() => {
        const r = takePendingEnergyPlan();
        if (r) startEnergyPlan(r);
      }, 80);
    window.addEventListener(ENERGY_PLAN_EVENT, onEp);
    return () => {
      window.removeEventListener(ASK_AI_EVENT, on);
      window.removeEventListener(BREAKDOWN_EVENT, onBd);
      window.removeEventListener(ENERGY_PLAN_EVENT, onEp);
    };
  });

  const confirm = async () => {
    if (!preview) return;
    setSaving(true);
    try {
      // 先存一份应用前的快照（任务、日程、重要日子、日记），「撤销这次应用」用
      const undoId = `u${Date.now()}`;
      await saveUndo({
        id: undoId,
        state: await loadPlanState(),
        events: await loadEvents(),
        diary: await loadDiaryDays(),
      });
      setUndoableId(undoId);
      // 这次说了「那天不休息」：记进设置（作息里能看到、能取消）
      if (proposal?.workDates?.length && preview.next.settings) await saveScheduleSettings(preview.next.settings);
      const sch = await commitState(preview.next);
      // 「记录进展」写进时间记录（复盘里能看到这段只做了多少）
      await recordProgressLogs(preview.chosen);
      for (const a of preview.chosen) {
        if (a.type === 'add_event' && String(a.title || '').trim() && /^\d{4}-\d{2}-\d{2}$/.test(String(a.date))) {
          await addEvent({ date: String(a.date), title: String(a.title), yearly: !!a.yearly || looksYearly(String(a.title)), time: a.time ? String(a.time) : undefined });
        }
        if (a.type === 'add_diary' && String(a.text || '').trim()) {
          await appendDiaryText(/^\d{4}-\d{2}-\d{2}$/.test(String(a.date)) ? String(a.date) : todayStr(), String(a.text));
        }
      }
      setState(preview.next);
      setSchedule(sch);
      setProposal(null);
      // 这次动到的任务（新加的、改了的、拆出来的步骤）：卡片里能看排在哪天、改哪天做
      const beforeIds = new Set(state ? allTasks(state.goals).map(r => r.task.id) : []);
      const touched = new Set<string>();
      for (const a of preview.chosen as Record<string, any>[]) if (a.taskId) touched.add(a.taskId);
      const after = allTasks(preview.next.goals).map(r => r.task);
      for (const t of after) if (!beforeIds.has(t.id) || (t.parentId && touched.has(t.parentId))) touched.add(t.id);
      const appliedIds = after.filter(t => touched.has(t.id) && !t.split).map(t => t.id);
      saveHistory([
        ...markPending(history, 'applied'),
        { role: 'assistant', content: `✔ 已应用 ${preview.count} 项调整，排程已更新。`, at: new Date().toISOString(), undoId, ...(appliedIds.length ? { appliedIds } : {}) },
      ]);
    } catch (e: any) {
      setError('保存失败：' + (e?.message || e));
    } finally {
      setSaving(false);
    }
  };

  // 直接改方案里某一项的耗能 / 时长，并刷新说明和预览
  const editAction = (i: number, patch: Record<string, unknown>) => {
    if (!proposal || !state) return;
    // 你在方案里亲手改了时长：这个预估算你的
    const p2 = 'estimateMin' in patch || 'steps' in patch ? { ...patch, by: 'me' } : patch;
    const actions = proposal.actions.map((a, j) => (j === i ? ({ ...a, ...p2 } as AssistantAction) : a));
    const { changes } = applyActions(state, actions);
    setProposal({ ...proposal, actions, changes });
  };
  const taskById = useMemo(() => new Map((state ? allTasks(state.goals) : []).map(r => [r.task.id, r.task])), [state]);
  const spentMap = useMemo(() => spentByTask(state?.timeLogs ?? []), [state]);

  // 时间轴上点开的任务块
  const [selected, setSelected] = useState<string | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const runQuickAction = async (action: AssistantAction) => {
    if (!state) return;
    setEditBusy(true);
    setError('');
    try {
      const fresh = await loadPlanState();
      const { next, changes } = applyActions(fresh, [action]);
      if (!changes[0]?.ok) throw new Error(changes[0]?.summary || '操作失败');
      const sch = await commitState(next);
      setState(next);
      setSchedule(sch);
      setSelected(null);
      saveHistory([...history, { role: 'assistant', content: `${changes[0].summary}，已重新排程。`, at: new Date().toISOString() }]);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setEditBusy(false);
    }
  };

  const toggle = (i: number) => {
    if (!proposal || !proposal.changes[i]?.ok) return;
    const enabled = proposal.enabled.slice();
    enabled[i] = !enabled[i];
    setProposal({ ...proposal, enabled });
  };

  const overruns = useMemo(() => (state ? overrunTasks(state) : []), [state]);
  const [overBusy, setOverBusy] = useState(false);
  const answerOverrun = async (taskId: string, choice: OverrunChoice) => {
    setOverBusy(true);
    setError('');
    try {
      const r = await resolveOverrun(taskId, choice);
      setState(r.state);
      setSchedule(r.schedule);
      setProposal(null);
      saveHistory([...history, { role: 'assistant', content: `${r.summary}，已从现在起重新排程。`, at: new Date().toISOString() }]);
    } catch (e: any) {
      setError(e?.message || String(e));
    } finally {
      setOverBusy(false);
    }
  };

  const today = todayStr();
  const shown = preview?.schedule ?? schedule;

  // AI 的调整方案：放在对话最后，跟着对话一起滚动
  const proposalCard = (
    <>
      {/* 改动预览 */}
      {proposal && (
        <View style={styles.proposal}>
          <Text style={styles.proposalTitle}>📝 方案（点确认才生效，下面每格都能直接改）</Text>
          {proposal.changes.map((c, i) => {
            const a = proposal.actions[i];
            const isTask = c.ok && (a.type === 'add_task' || a.type === 'update_task');
            const base = a.type === 'update_task' ? taskById.get(a.taskId) : undefined;
            const cost = isTask ? (a as { energyCost?: EnergyCost }).energyCost ?? base?.energyCost ?? 'medium' : undefined;
            const est = isTask ? (a as { estimateMin?: number }).estimateMin ?? base?.estimateMin ?? 60 : undefined;
            return (
              <View key={i} style={styles.changeBlock}>
                <TouchableOpacity style={styles.changeRow} onPress={() => toggle(i)} disabled={!c.ok}>
                  <View style={[styles.checkbox, proposal.enabled[i] && styles.checkboxOn, !c.ok && styles.checkboxOff]}>
                    {proposal.enabled[i] && <Text style={styles.checkMark}>✓</Text>}
                  </View>
                  <Text style={[styles.changeText, !c.ok && styles.changeSkipped]}>
                    {/* 拆开的步骤下面有可编辑的列表，这里不再把每一步再写一遍 */}
                    {c.ok && a.type === 'split_task' && proposal.enabled[i] ? c.summary.replace(/：\s*\d{2}-\d{2} [\s\S]*$/, '') : c.summary}
                  </Text>
                </TouchableOpacity>
                {isTask && proposal.enabled[i] && (
                  <View style={styles.changeEdit}>
                    <CostPicker value={cost} onChange={v => editAction(i, { energyCost: v })} />
                    {a.type === 'update_task' && (
                      <MinutesInput
                        value={String(est ?? '')}
                        onChange={v => v && editAction(i, { estimateMin: Number(v) })}
                      />
                    )}
                  </View>
                )}
                {c.ok && proposal.enabled[i] && <ProposalEdit action={a as any} base={base} onPatch={p => editAction(i, p)} />}
              </View>
            );
          })}
          {preview && preview.schedule.unscheduled.length > 0 && (
            <Text style={styles.warn}>
              ⚠️ 截止前排不下：{preview.schedule.unscheduled.map(t => t.title).join('、')}
            </Text>
          )}
          <Text style={styles.mutedSmall}>不满意也可以直接在下面接着说，比如「写报告放到上午」。</Text>
          <View style={styles.btnRow}>
            <TouchableOpacity
              style={[styles.primaryBtn, (saving || !preview?.count) && styles.btnDisabled]}
              disabled={saving || !preview?.count}
              onPress={confirm}
            >
              <Text style={styles.primaryText}>确认（{preview?.count ?? 0} 项）</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={() => {
                setProposal(null);
                saveHistory(markPending(history, 'dismissed'));
              }}
              disabled={saving}
            >
              <Text style={styles.secondaryText}>不用了</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

    </>
  );
  const isAi = mode === 'ai';
  const openAiWith = (t: string) => openAi(t);
  // 「今天」页：今天的卡片；对话、方案、输入框都在「AI」页
  if (!isAi)
    return (
      <ScrollView style={styles.container} contentContainerStyle={{ paddingBottom: 48 }} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>🏠 今天</Text>
        <View style={{ marginBottom: 6 }}>
          <StreakBadge />
        </View>
        <TouchableOpacity style={styles.goAi} onPress={() => openAiWith('')}>
          <Text style={styles.goAiText}>💬 跟 AI 说说今天的安排、上传文档拆任务 →（Ctrl+K）</Text>
        </TouchableOpacity>
      <NowNextCard schedule={schedule} />
      {state && (
        <EnergyQuick
          state={state}
          onLogged={logs => setState({ ...state, energyLogs: logs })}
          onNote={appendNote}
        />
      )}
      {state && <WeeklyCard state={state} />}
      {state && (
        <EveningCard
          state={state}
          schedule={schedule}
          onChanged={(s, sch) => {
            setState(s);
            setSchedule(sch);
          }}
          onNote={appendNote}
        />
      )}
      {!proposal && (
        <MorningCard
          schedule={schedule}
          onAdjust={() => openAiWith('今天我想调整一下：')}
        />
      )}

      {/* 今天 / 明天 */}
      {shown && (
        <View style={styles.planCard}>
          <View style={styles.planHeader}>
            <Text style={styles.cardTitle}>{preview ? '👀 预览：调整后的安排' : '📅 接下来的安排'}</Text>
            <TouchableOpacity onPress={reload}>
              <Text style={styles.link}>刷新</Text>
            </TouchableOpacity>
          </View>
          {!preview && shown.unscheduled.length > 0 && (
            <Text style={styles.warn}>
              ⚠️ 截止前排不下：{shown.unscheduled.map(t => t.title).join('、')}（已尽量排在截止后最早的空档，标了 ⚠️）
            </Text>
          )}
          <Text style={styles.mutedSmall}>
            {shown.risk.message}
            {!preview ? '  点任务块可以改耗能、时长、时段，开始计时、让 AI 帮你拆、标记完成或删除。' : ''}
          </Text>
          <View style={styles.days}>
            {[
              { date: today, title: '今天（从现在起）', fromNow: true },
              { date: addDays(today, 1), title: '明天', fromNow: false },
            ].map(d => (
              <DayTimeline
                key={d.date}
                schedule={shown}
                date={d.date}
                title={d.title}
                fromNow={d.fromNow}
                selectedId={selected}
                onSelect={preview ? undefined : it => setSelected(it ? it.id : null)}
                renderEditor={it => {
                  const t = it.taskId ? taskById.get(it.taskId) : undefined;
                  if (!t) return null;
                  return (
                    <TaskEditor
                      key={t.id + t.estimateMin + t.energyCost}
                      task={t}
                      spent={spentMap.get(t.id) ?? 0}
                      busy={editBusy}
                      onClose={() => setSelected(null)}
                      onStart={async () => {
                        await startTaskTimer(t, it.endMin - it.startMin);
                        setSelected(null);
                        if (Platform.OS === 'web') window.scrollTo?.({ top: 0, behavior: 'smooth' });
                      }}
                      onDone={async () => {
                        await runQuickAction({ type: 'complete_task', taskId: t.id });
                        celebrate(t.title);
                      }}
                      onBreakdown={() => {
                        setSelected(null);
                        openBreakdown(t.id);
                      }}
                      onDelete={async () => {
                        const ok = await confirmAsync(`删除任务「${t.title}」？删除后不能恢复（日历和任务列表里也会一起删掉）。`);
                        if (ok) runQuickAction({ type: 'delete_task', taskId: t.id });
                      }}
                      onSave={p =>
                        runQuickAction({
                          type: 'update_task',
                          taskId: t.id,
                          energyCost: p.energyCost,
                          estimateMin: p.estimateMin,
                          window: p.window,
                        })
                      }
                    />
                  );
                }}
              />
            ))}
          </View>
        </View>
      )}
      {state && !proposal && (
        <GapPanel
          state={state}
          schedule={schedule}
          onChanged={(s, sch) => {
            setState(s);
            setSchedule(sch);
          }}
          onNote={appendNote}
        />
      )}

      {/* 超时跟进 */}
      {overruns.length > 0 && !proposal && (
        <View style={styles.overCard}>
          <Text style={styles.cardTitle}>⏰ 这些任务超出预估了，还要多久？</Text>
          {overruns.map(o => (
            <View key={o.task.id} style={styles.overRow}>
              <Text style={styles.overTitle}>
                {o.task.title}
                <Text style={styles.overMeta}>
                  {'  '}预估 {o.task.estimateMin} 分钟 · 已做 {o.spent} 分钟{o.over > 0 ? ` · 超出 ${o.over} 分钟` : ''}
                </Text>
              </Text>
              <View style={styles.overBtns}>
                {OVERRUN_OPTIONS.map(opt => (
                  <TouchableOpacity
                    key={opt.label}
                    style={[styles.overBtn, overBusy && styles.btnDisabled]}
                    disabled={overBusy}
                    onPress={() => answerOverrun(o.task.id, opt.choice)}
                  >
                    <Text style={styles.overBtnText}>{opt.label}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </View>
          ))}
          <Text style={styles.mutedSmall}>点一下就会把剩下的时间排进后面的空档。也可以直接在上面跟我说具体情况。</Text>
        </View>
      )}

      {state && (
        <HabitsCard
          state={state}
          onMemoriesChanged={m => setState({ ...state, memories: m })}
          onAsk={text => askAi(text)}
        />
      )}
        {!state && <ActivityIndicator style={{ marginTop: 24 }} />}
      </ScrollView>
    );
  // 「AI」页：上面是对话（占满），方案在对话下面，输入框固定在最底下
  return (
    <View style={styles.aiPage}>
      <View style={styles.aiHeader}>
        <Text style={styles.aiTitle}>💬 对话</Text>
        <Text style={styles.aiSub}>说要做什么、做完了什么、想怎么调整；可以粘贴截图，或把 PDF / Word / PPT 拖进来让它拆任务。</Text>
      </View>
      {/* 对话 */}
      <ChatThread
        fill={isAi}
        footer={proposal ? proposalCard : null}
        history={history}
        loading={loading}
        undoableId={undoableId}
        onUndo={undoApply}
        onOption={t => send(t)}
        onQuote={m => {
          setQuote(m);
          setTimeout(() => window.dispatchEvent(new Event(FOCUS_ASSISTANT_EVENT)), 30);
        }}
        onDiary={async m => {
          const d = new Date(m.at);
          const day = isNaN(d.getTime()) ? todayStr() : toDateStr(d);
          await appendDiaryText(day, m.content);
          return `📔 已记进 ${day.slice(5)} 的日记（复盘 → 今日记录 → 日记簿）`;
        }}
        onClear={() => saveHistory([])}
        onDelete={m => saveHistory(history.filter(x => !(x.at === m.at && x.role === m.role && x.content === m.content)))}
      />

      {error ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{error}</Text>
        </View>
      ) : null}

      {/* 输入 */}
      <View style={[styles.inputCard, dragOver && { borderColor: '#1976D2', borderStyle: 'dashed', backgroundColor: '#F3F8FF' }]}>
        {dragOver && <Text style={styles.dropHint}>松开鼠标，把图片 / 文档附给 AI</Text>}
        {(docs.length > 0 || docBusy) && (
          <View style={styles.docRow}>
            {docs.map(d => (
              <View key={d.id} style={styles.docChip}>
                <Text style={styles.docChipText} numberOfLines={1}>
                  📄 {docLabel(d)}
                  {d.truncated ? ' · 太长，只读前面一部分' : ''}
                </Text>
                <TouchableOpacity onPress={() => setDocs(prev => prev.filter(x => x.id !== d.id))}>
                  <Text style={styles.docChipX}>✕</Text>
                </TouchableOpacity>
              </View>
            ))}
            {docBusy ? <Text style={styles.docBusy}>{docBusy}</Text> : null}
          </View>
        )}
        {images.length > 0 && (
          <View style={styles.thumbRow}>
            {images.map(im => (
              <View key={im.id} style={styles.thumbBox}>
                <Image source={{ uri: im.dataUrl }} style={styles.thumb} resizeMode="cover" />
                {im.w ? <Text style={styles.thumbSize}>{im.w}×{im.h}</Text> : null}
                <TouchableOpacity style={styles.thumbDel} onPress={() => setImages(prev => prev.filter(x => x.id !== im.id))}>
                  <Text style={styles.thumbDelText}>✕</Text>
                </TouchableOpacity>
              </View>
            ))}
          </View>
        )}
        {quote && (
          <View style={styles.quoteBar}>
            <Text style={styles.quoteBarText} numberOfLines={2}>
              ↪ 引用{quote.role === 'assistant' ? ' AI ' : '我'}的话：{quote.content.replace(/\s+/g, ' ').slice(0, 120)}
            </Text>
            <TouchableOpacity onPress={() => setQuote(null)}>
              <Text style={styles.quoteBarX}>✕</Text>
            </TouchableOpacity>
          </View>
        )}
        {!quote && !input.trim() && images.length === 0 && !loading && history.length === 0 && (
          <View style={styles.ideaRow}>
            <Text style={styles.ideaLabel}>也可以这样问：</Text>
            {IDEAS.map(q => (
              <TouchableOpacity key={q} style={styles.ideaChip} onPress={() => setInput(q)}>
                <Text style={styles.ideaText}>{q}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}
        <View style={styles.composeRow}>
          <TouchableOpacity
            style={styles.iconBtn}
            disabled={loading || images.length >= MAX_IMAGES}
            onPress={async () => addFiles(await pickImageFiles())}
            accessibilityLabel="附图片"
          >
            <Text style={styles.iconBtnText}>🖼️</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.iconBtn}
            disabled={loading || !!docBusy || docs.length >= MAX_DOCS}
            onPress={async () => addDocs(await pickDocFiles())}
            accessibilityLabel="附文档"
          >
            <Text style={styles.iconBtnText}>📄</Text>
          </TouchableOpacity>
          <TextInput
            ref={inputRef}
            style={styles.inputFlat}
            value={input}
            onChangeText={setInput}
            placeholder={
              docs.length
                ? '说说要怎么用这份文档（比如：周三前学完，每天两段）；不填直接发送就按文档拆任务'
                : images.length
                  ? '说说要怎么安排（可不填，直接发送就会按截图拆分并排程）'
                  : '跟 AI 说要做什么、做完了什么、想怎么调整…（可粘贴截图，或拖入 PDF / Word / PPT）'
            }
            placeholderTextColor="#9AA4B2"
            multiline
            editable={!loading}
            onKeyPress={(e: any) => {
              if (e.nativeEvent.key === 'Enter' && !e.nativeEvent.shiftKey) {
                e.preventDefault?.();
                send();
              }
            }}
          />
          <TouchableOpacity
            style={[styles.sendBtn, ((!input.trim() && !images.length && !docs.length) || loading || !!docBusy) && styles.btnDisabled]}
            disabled={(!input.trim() && !images.length && !docs.length) || loading || !!docBusy}
            onPress={() => send()}
          >
            {loading ? <ActivityIndicator color="#fff" size="small" /> : <Text style={styles.sendText}>发送</Text>}
          </TouchableOpacity>
        </View>
        <View style={styles.composeFoot}>
          <Text style={styles.hint}>Enter 发送 · Shift+Enter 换行 · 🖼️ 图片 · 📄 文档（也可以直接拖进来）</Text>
        </View>
        <PhraseCard
          onPick={text => {
            setInput(text);
            inputRef.current?.focus();
          }}
        />
      </View>

    </View>
  );
}

const styles = StyleSheet.create({
  composeRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  inputFlat: { flex: 1, minHeight: 40, maxHeight: 140, fontSize: 15, color: '#1a1a2e', textAlignVertical: 'top', paddingVertical: 9, paddingHorizontal: 10, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.6)', borderWidth: 1, borderColor: '#E0E6EF' },
  iconBtn: { width: 36, height: 40, borderRadius: 10, backgroundColor: '#EEF1F5', alignItems: 'center', justifyContent: 'center' },
  iconBtnText: { fontSize: 17 },
  composeFoot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 4 },
  aiPage: { flex: 1, minHeight: 0 },
  aiHeader: { marginBottom: 6 },
  aiTitle: { fontSize: 17, fontWeight: '700', color: '#263238', marginBottom: 2 },
  aiSub: { fontSize: 12, color: '#78909C' },
  aiProposalScroll: { maxHeight: '42vh' as unknown as number, flexGrow: 0, marginTop: 6 },
  goAi: { alignSelf: 'flex-start', backgroundColor: 'rgba(126,87,194,0.12)', borderRadius: 12, paddingVertical: 7, paddingHorizontal: 12, marginBottom: 10 },
  goAiText: { color: '#5E35B1', fontSize: 13, fontWeight: '600' },
  dropHint: { fontSize: 13, color: '#1976D2', fontWeight: '600', marginBottom: 4 },
  docRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 6, alignItems: 'center' },
  docChip: { flexDirection: 'row', alignItems: 'center', maxWidth: 420, backgroundColor: '#EEF3FB', borderRadius: 10, paddingVertical: 4, paddingHorizontal: 8, gap: 6 },
  docChipText: { fontSize: 12, color: '#37474F', flexShrink: 1 },
  docChipX: { fontSize: 12, color: '#90A4AE' },
  docBusy: { fontSize: 12, color: '#7E57C2' },
  quoteBar: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, backgroundColor: '#F1F6FD', borderLeftWidth: 3, borderLeftColor: '#64B5F6', borderRadius: 6, paddingVertical: 6, paddingHorizontal: 10, marginBottom: 8 },
  quoteBarText: { flex: 1, fontSize: 12, color: '#546E7A', lineHeight: 17 },
  quoteBarX: { fontSize: 13, color: '#90A4AE', paddingHorizontal: 4 },
  ideaRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginBottom: 8 },
  ideaLabel: { fontSize: 12, color: '#90A4AE' },
  ideaChip: { borderWidth: 1, borderColor: '#D6E0EE', borderRadius: 14, paddingVertical: 4, paddingHorizontal: 10, backgroundColor: '#F7F9FC' },
  ideaText: { fontSize: 12, color: '#546E7A' },
  container: { flex: 1, backgroundColor: '#F8FAFC' },
  title: { fontSize: 24, fontWeight: '700', color: '#1a1a2e', marginBottom: 6 },
  subtitle: { fontSize: 14, color: '#666', marginBottom: 16, lineHeight: 20 },
  muted: { fontSize: 14, color: '#888' },
  mutedSmall: { fontSize: 12, color: '#888', marginBottom: 10, lineHeight: 18 },
  inputCard: {
    backgroundColor: '#fff',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#D6E0EE',
    padding: 10,
    marginBottom: 4,
  },
  input: { minHeight: 64, fontSize: 16, color: '#1a1a2e', textAlignVertical: 'top' },
  inputBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 },
  hint: { fontSize: 12, color: '#9AA4B2' },
  sendBtn: { backgroundColor: '#1976D2', borderRadius: 8, paddingVertical: 8, paddingHorizontal: 22, minWidth: 72, alignItems: 'center' },
  sendText: { color: '#fff', fontSize: 15, fontWeight: '600' },
  attachBtn: { backgroundColor: '#EEF1F5', borderRadius: 6, paddingVertical: 5, paddingHorizontal: 10, marginRight: 10 },
  attachText: { fontSize: 13, color: '#37474F', fontWeight: '600' },
  thumbRow: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 8 },
  thumbSize: { position: 'absolute', left: 0, right: 0, bottom: 0, fontSize: 9, color: '#fff', backgroundColor: 'rgba(0,0,0,0.45)', textAlign: 'center' },
  thumbBox: { width: 76, height: 76, borderRadius: 8, overflow: 'hidden', marginRight: 8, marginBottom: 6, borderWidth: 1, borderColor: '#D6E0EE' },
  thumb: { width: '100%', height: '100%' },
  thumbDel: { position: 'absolute', top: 2, right: 2, backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 10, width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  thumbDelText: { color: '#fff', fontSize: 11, fontWeight: '700' },
  btnDisabled: { opacity: 0.45 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 10 },
  chip: { backgroundColor: '#EEF4FC', borderRadius: 14, paddingVertical: 5, paddingHorizontal: 10, marginRight: 8, marginBottom: 8 },
  chipText: { fontSize: 13, color: '#1976D2' },
  errorBox: { backgroundColor: '#FFEBEE', borderRadius: 8, padding: 10, marginBottom: 12, maxWidth: 820 },
  errorText: { color: '#C62828', fontSize: 14 },
  thread: { maxWidth: 820, marginBottom: 12 },
  bubble: { borderRadius: 10, paddingVertical: 8, paddingHorizontal: 12, marginBottom: 6, maxWidth: '85%' as unknown as number },
  bubbleUser: { backgroundColor: '#1976D2', alignSelf: 'flex-end' },
  bubbleAi: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#E5E9F0', alignSelf: 'flex-start' },
  bubbleUserText: { color: '#fff', fontSize: 14, lineHeight: 20 },
  bubbleAiText: { color: '#1a1a2e', fontSize: 14, lineHeight: 20 },
  // 方案：和 AI 的消息一样是一条气泡，跟在对话后面一起滑
  proposal: {
    alignSelf: 'flex-start',
    backgroundColor: 'rgba(255,255,255,0.96)',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#E3E8EF',
    borderLeftWidth: 3,
    borderLeftColor: '#F2C94C',
    paddingVertical: 10,
    paddingHorizontal: 13,
    marginVertical: 4,
    maxWidth: 760,
  },
  proposalTitle: { fontSize: 13, fontWeight: '700', color: '#5f6b7a', marginBottom: 6 },
  cardTitle: { fontSize: 17, fontWeight: '700', color: '#1a1a2e', marginBottom: 10 },
  changeRow: { flexDirection: 'row', alignItems: 'flex-start', paddingVertical: 4 },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: '#90A4AE',
    marginRight: 8,
    marginTop: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxOn: { backgroundColor: '#1976D2', borderColor: '#1976D2' },
  checkboxOff: { borderColor: '#ddd' },
  checkMark: { color: '#fff', fontSize: 12, fontWeight: '700' },
  changeText: { flex: 1, fontSize: 14, color: '#333', lineHeight: 20 },
  changeSkipped: { color: '#B07800' },
  warn: { fontSize: 13, color: '#BF360C', marginVertical: 6 },
  btnRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' },
  primaryBtn: { backgroundColor: '#1976D2', borderRadius: 8, paddingVertical: 10, paddingHorizontal: 18, marginRight: 10 },
  primaryText: { color: '#fff', fontSize: 15, fontWeight: '600' },
  secondaryBtn: { backgroundColor: '#EEF1F5', borderRadius: 8, paddingVertical: 10, paddingHorizontal: 18 },
  secondaryText: { color: '#555', fontSize: 15, fontWeight: '600' },
  overCard: {
    backgroundColor: '#FFF6F2',
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#F5C6B5',
    padding: 16,
    marginBottom: 14,
    maxWidth: 820,
  },
  overRow: { marginBottom: 10 },
  overTitle: { fontSize: 15, fontWeight: '600', color: '#1a1a2e', marginBottom: 6 },
  overMeta: { fontSize: 13, fontWeight: '400', color: '#8D6E63' },
  overBtns: { flexDirection: 'row', flexWrap: 'wrap' },
  overBtn: { backgroundColor: '#fff', borderWidth: 1, borderColor: '#F0B29A', borderRadius: 14, paddingVertical: 5, paddingHorizontal: 10, marginRight: 8, marginBottom: 6 },
  overBtnText: { fontSize: 13, color: '#BF360C' },
  changeBlock: { marginBottom: 4 },
  changeEdit: { marginLeft: 26, marginBottom: 6, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center' },
  pickRow: { flexDirection: 'row', alignItems: 'center', marginRight: 14, marginVertical: 3 },
  pickLabel: { fontSize: 13, color: '#666', marginRight: 6 },
  pick: { borderWidth: 1, borderColor: '#CFD8DC', borderRadius: 12, paddingVertical: 3, paddingHorizontal: 10, marginRight: 6, backgroundColor: '#fff' },
  pickOnBlue: { backgroundColor: '#1976D2', borderColor: '#1976D2' },
  pickText: { fontSize: 13, color: '#455A64' },
  pickTextOn: { color: '#fff', fontWeight: '600' },
  minInput: { width: 64, borderWidth: 1, borderColor: '#CFD8DC', borderRadius: 6, paddingVertical: 3, paddingHorizontal: 6, fontSize: 14, backgroundColor: '#fff', marginRight: 6 },
  editor: { backgroundColor: '#F7FAFF', borderRadius: 8, borderWidth: 1, borderColor: '#C9DCF5', padding: 10, marginTop: -2, marginBottom: 8 },
  itemOpen: { borderWidth: 2, borderColor: '#90CAF9' },
  smallPrimary: { backgroundColor: '#1976D2', borderRadius: 6, paddingVertical: 6, paddingHorizontal: 12, marginRight: 8, marginTop: 6 },
  smallPrimaryText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  smallSecondary: { backgroundColor: '#EEF1F5', borderRadius: 6, paddingVertical: 6, paddingHorizontal: 12, marginRight: 8, marginTop: 6 },
  smallDanger: { backgroundColor: '#FFEBEE', borderRadius: 6, paddingVertical: 6, paddingHorizontal: 12, marginRight: 8, marginTop: 6 },
  smallDangerText: { color: '#C62828', fontSize: 13, fontWeight: '600' },
  smallSecondaryText: { color: '#455A64', fontSize: 13, fontWeight: '600' },
  planCard: { backgroundColor: '#fff', borderRadius: 12, borderWidth: 1, borderColor: '#E5E9F0', padding: 16, marginBottom: 14, maxWidth: 820 },
  planHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  link: { color: '#1976D2', fontSize: 14 },
  days: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -6 },
  day: { flexGrow: 1, flexBasis: 300, marginHorizontal: 6, marginBottom: 8 },
  dayTitle: { fontSize: 15, fontWeight: '700', color: '#333', marginBottom: 8 },
  item: { flexDirection: 'row', borderRadius: 8, padding: 8, marginBottom: 6 },
  itemNow: { borderWidth: 2, borderColor: '#1976D2' },
  itemTime: { width: 96, fontSize: 13, color: '#555', fontVariant: ['tabular-nums'] },
  itemTitle: { fontSize: 14, fontWeight: '600' },
  itemMeta: { fontSize: 12, color: '#888', marginTop: 2 },
});
