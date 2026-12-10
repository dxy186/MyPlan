/**
 * ⚙️ 设置：AI、作息与排程、提醒、数据备份。全应用共用这一份设置。
 */
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Linking, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';

import { AiConfig, callChat, getAiConfig, listModels, profileOf, saveAiProfile } from '@/app/utils/ai';
import { PROVIDERS, ProviderId, providerOf } from '@/app/utils/ai-providers';
import { KEYS, hmToMinutes, loadJSON, minutesToHM, todayStr } from '@/app/utils/planning';
import {
  ReminderSettings,
  loadReminderSettings,
  notificationSupported,
  requestNotificationPermission,
  saveReminderSettings,
} from '@/components/assistant/followup';
import { commitState, loadPlanState } from '@/components/assistant/plan-store';
import { PERSONAS, PersonaSetting, loadPersona, personaLabel, samplePersona, savePersona } from '@/components/assistant/coach';
import BackupScreen from '@/components/backup/BackupScreen';
import { DEFAULT_SETTINGS, ScheduleSettings, loadScheduleSettings, saveScheduleSettings } from '@/components/data/settings';
import SubTabBar from '@/components/secretary/SubTabBar';
import QuickSyntaxGuide from '@/components/data/QuickSyntaxGuide';
import CheerImagesCard from './CheerImagesCard';
import DesktopIconCard from './DesktopIconCard';
import AppearancePanel from './AppearancePanel';

const TABS = [
  { key: 'schedule', label: '🕘 作息与排程' },
  { key: 'ai', label: '🤖 AI' },
  { key: 'appearance', label: '🎨 外观' },
  { key: 'reminder', label: '🔔 提醒' },
  { key: 'backup', label: '💾 数据备份' },
  { key: 'help', label: '📖 说明' },
];
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const DOC_URL = 'https://github.com/dxy186/MyPlan/blob/main/docs/AI%E7%A7%91%E5%AD%A6%E8%AE%A1%E5%88%92%E7%A7%98%E4%B9%A6-%E4%BD%BF%E7%94%A8%E8%AF%B4%E6%98%8E.md';

function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.fieldBody}>
        {children}
        {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      </View>
    </View>
  );
}

function ScheduleSettingsPanel() {
  const [s, setS] = useState<ScheduleSettings | null>(null);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [msg, setMsg] = useState('');
  useEffect(() => {
    loadScheduleSettings().then(x => {
      setS(x);
      setStart(minutesToHM(x.dayStartMin));
      setEnd(minutesToHM(x.dayEndMin));
    });
  }, []);
  if (!s) return <ActivityIndicator />;
  const num = (v: string) => Math.max(0, Number(v.replace(/[^0-9]/g, '')) || 0);
  const hmOk = (v: string) => /^\d{1,2}:\d{2}$/.test(v.trim());
  const valid = hmOk(start) && hmOk(end) && hmToMinutes(end) > hmToMinutes(start) && s.maxFocusMin >= 15;

  const save = async () => {
    const next: ScheduleSettings = { ...s, speedOverride: (await loadScheduleSettings()).speedOverride, dayStartMin: hmToMinutes(start), dayEndMin: hmToMinutes(end) };
    await saveScheduleSettings(next);
    const st = await loadPlanState();
    await commitState(st);
    setS(next);
    setMsg('✅ 已保存，并按新的作息从现在起重新排程');
  };

  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 60 }}>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>🕘 作息与排程</Text>
        <Text style={styles.muted}>今天页、AI、日历、提醒全都按这里的设置排。</Text>
        <Field label="一天从" hint="早于这个时间不排任务">
          <TextInput style={[styles.input, styles.short]} value={start} onChangeText={setStart} placeholder="08:00" />
        </Field>
        <Field label="一天到" hint="晚于这个时间不排任务">
          <TextInput style={[styles.input, styles.short]} value={end} onChangeText={setEnd} placeholder="23:00" />
        </Field>
        <Field label="每天玩的时间" hint="排在一天最后，不会被任务占用；0 = 不留">
          <TextInput
            style={[styles.input, styles.short]}
            value={String(s.playMinPerDay)}
            onChangeText={v => setS({ ...s, playMinPerDay: num(v) })}
            keyboardType="number-pad"
          />
          <Text style={styles.unit}>分钟</Text>
        </Field>
        <Field label="每周休息日" hint="这一天不排任务">
          <View style={styles.chips}>
            <TouchableOpacity style={[styles.chip, s.restDayWeekday === null && styles.chipOn]} onPress={() => setS({ ...s, restDayWeekday: null })}>
              <Text style={[styles.chipText, s.restDayWeekday === null && styles.chipTextOn]}>不设</Text>
            </TouchableOpacity>
            {WEEK.map((w, i) => (
              <TouchableOpacity key={w} style={[styles.chip, s.restDayWeekday === i && styles.chipOn]} onPress={() => setS({ ...s, restDayWeekday: i })}>
                <Text style={[styles.chipText, s.restDayWeekday === i && styles.chipTextOn]}>{w}</Text>
              </TouchableOpacity>
            ))}
          </View>
          {(s.workDates ?? []).filter(d => d >= todayStr()).length ? (
            <View style={[styles.chips, { marginTop: 6 }]}>
              <Text style={styles.muted}>临时不休息：</Text>
              {(s.workDates ?? [])
                .filter(d => d >= todayStr())
                .map(d => (
                  <TouchableOpacity key={d} style={styles.chip} onPress={() => setS({ ...s, workDates: (s.workDates ?? []).filter(x => x !== d) })}>
                    <Text style={styles.chipText}>
                      {Number(d.slice(5, 7))}/{Number(d.slice(8, 10))} ✕
                    </Text>
                  </TouchableOpacity>
                ))}
            </View>
          ) : null}
        </Field>
        <Field label="一次最多专注" hint="大任务会被切成不超过这么长的块">
          <TextInput style={[styles.input, styles.short]} value={String(s.maxFocusMin)} onChangeText={v => setS({ ...s, maxFocusMin: num(v) })} keyboardType="number-pad" />
          <Text style={styles.unit}>分钟</Text>
        </Field>
        <Field label="每天费脑的最多" hint="高耗能任务一天最多排这么多，0 = 不限；精力低的日子自动再少一些（早安卡 / 精力打卡决定）">
          <TextInput style={[styles.input, styles.short]} value={String(s.maxHighMinPerDay ?? 180)} onChangeText={v => setS({ ...s, maxHighMinPerDay: num(v) })} keyboardType="number-pad" />
          <Text style={styles.unit}>分钟</Text>
        </Field>
        <Field label="一次至少" hint="比这短的空档，自动排程不放任务（「我现在有空」仍可用）">
          <TextInput style={[styles.input, styles.short]} value={String(s.minFocusMin)} onChangeText={v => setS({ ...s, minFocusMin: num(v) })} keyboardType="number-pad" />
          <Text style={styles.unit}>分钟</Text>
        </Field>
        <Field label="块之间休息">
          <TextInput style={[styles.input, styles.short]} value={String(s.breakMin)} onChangeText={v => setS({ ...s, breakMin: num(v) })} keyboardType="number-pad" />
          <Text style={styles.unit}>分钟</Text>
        </Field>
        <Field label="往后排几天">
          <TextInput style={[styles.input, styles.short]} value={String(s.days)} onChangeText={v => setS({ ...s, days: Math.min(60, Math.max(1, num(v))) })} keyboardType="number-pad" />
          <Text style={styles.unit}>天</Text>
        </Field>
        <View style={styles.row}>
          <TouchableOpacity style={[styles.btn, !valid && styles.disabled]} disabled={!valid} onPress={save}>
            <Text style={styles.btnText}>保存并重新排程</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.btnGhost}
            onPress={() => {
              setS(DEFAULT_SETTINGS);
              setStart(minutesToHM(DEFAULT_SETTINGS.dayStartMin));
              setEnd(minutesToHM(DEFAULT_SETTINGS.dayEndMin));
            }}
          >
            <Text style={styles.btnGhostText}>恢复默认</Text>
          </TouchableOpacity>
        </View>
        {msg ? <Text style={styles.ok}>{msg}</Text> : null}
        <Text style={styles.muted}>课程、会议这类固定时间，在「📅 日历」里点某一天添加，或直接跟 AI 说。</Text>
      </View>
    </ScrollView>
  );
}

function AiSettingsPanel() {
  const [pid, setPid] = useState<ProviderId>('deepseek');
  const [activeId, setActiveId] = useState<ProviderId>('deepseek');
  const [apiUrl, setApiUrl] = useState('');
  const [key, setKey] = useState('');
  const [model, setModel] = useState('');
  const [visionModel, setVisionModel] = useState('');
  const [planModel, setPlanModel] = useState('');
  const [planThink, setPlanThink] = useState<'off' | 'low' | 'high' | 'max'>('low');
  const [show, setShow] = useState(false);
  const [msg, setMsg] = useState('');
  const [testing, setTesting] = useState(false);
  const [models, setModels] = useState<string[] | null>(null);
  const [modelFilter, setModelFilter] = useState('');
  const [pickFor, setPickFor] = useState<'model' | 'vision'>('model');
  const prov = providerOf(pid);

  const loadProfile = async (id: ProviderId) => {
    const saved = (await loadJSON<Partial<AiConfig>>(KEYS.aiConfig, {})) || {};
    const p = profileOf(saved, id);
    setApiUrl(p.apiUrl);
    setKey(p.apiKey);
    setModel(p.model);
    setVisionModel(p.visionModel);
    setPlanModel(p.planModel ?? '');
    setPlanThink(p.planThink ?? 'low');
    setModels(null);
    setModelFilter('');
  };
  useEffect(() => {
    getAiConfig().then(c => {
      setPid(c.provider);
      setActiveId(c.provider);
      loadProfile(c.provider);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const profileNow = () => ({
    apiUrl: apiUrl.trim() || prov.apiUrl,
    apiKey: key.trim(),
    model: model.trim() || prov.model,
    visionModel: visionModel.trim() || prov.visionModel || model.trim(),
    planModel: planModel.trim(),
    planThink,
  });
  const save = async () => {
    if (pid === 'custom' && !apiUrl.trim()) {
      setMsg('❌ 自定义要填接口地址');
      return false;
    }
    await saveAiProfile(pid, profileNow());
    setActiveId(pid);
    setMsg(`✅ 已保存，现在用的是「${prov.name}」`);
    return true;
  };
  const test = async () => {
    setTesting(true);
    setMsg('');
    try {
      if (!(await save())) return;
      const r = await callChat([{ role: 'user', content: '只回复两个字：可以' }], { maxTokens: 50 });
      setMsg(`✅ 连接成功（${prov.name} · ${profileNow().model}），AI 回复：${String(r).slice(0, 30)}`);
    } catch (e: any) {
      setMsg('❌ 连接失败：' + (e?.message || e));
    } finally {
      setTesting(false);
    }
  };
  const fetchModels = async () => {
    setMsg('');
    try {
      const list = await listModels(pid, profileNow());
      setModels(list);
      if (!list.length) setMsg('这家没有返回模型列表，直接手动填模型名就行。');
    } catch (e: any) {
      setModels(null);
      setMsg('❌ 拿不到模型列表：' + (e?.message || e) + '（不是每家都支持，可以直接手动填）');
    }
  };
  const shown = (models ?? []).filter(m => !modelFilter || m.toLowerCase().includes(modelFilter.toLowerCase())).slice(0, 60);

  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 60 }}>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>🤖 AI 设置</Text>
        <Text style={styles.muted}>
          「🏠 今天」里的 AI、目标拆解、复盘点评都用这里选的服务商。每家的 Key 分开保存（只存在这台电脑上），切换时不用重填。现在在用：
          <Text style={{ fontWeight: '700', color: '#1976D2' }}>{providerOf(activeId).name}</Text>
        </Text>
        <Field label="服务商">
          <View style={styles.provWrap}>
            {PROVIDERS.map(p => (
              <TouchableOpacity
                key={p.id}
                style={[styles.provChip, pid === p.id && styles.provChipOn]}
                onPress={() => {
                  setPid(p.id);
                  setMsg('');
                  loadProfile(p.id);
                }}
              >
                <Text style={[styles.provText, pid === p.id && styles.provTextOn]}>
                  {p.name}
                  {activeId === p.id ? ' ✓' : ''}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </Field>
        {prov.note ? <Text style={[styles.muted, { marginBottom: 6 }]}>💡 {prov.note}</Text> : null}
        <Field label="接口地址" hint={pid === 'custom' ? '一般以 /v1/chat/completions 结尾' : '一般不用改'}>
          <TextInput
            style={[styles.input, { flex: 1, minWidth: 320 }]}
            value={apiUrl}
            onChangeText={setApiUrl}
            placeholder={prov.apiUrl || 'https://…/v1/chat/completions'}
            placeholderTextColor="#aaa"
            autoCapitalize="none"
          />
        </Field>
        <Field label="API Key" hint={prov.noKey ? '本机模型不用填' : prov.keyUrl ? `在 ${prov.keyUrl.replace(/^https?:\/\//, '').split('/')[0]} 申请` : undefined}>
          <TextInput
            style={[styles.input, { flex: 1, minWidth: 260 }]}
            value={key}
            onChangeText={setKey}
            secureTextEntry={!show}
            placeholder={prov.noKey ? '（不用填）' : prov.keyHint || '粘贴你的 Key'}
            placeholderTextColor="#aaa"
            autoCapitalize="none"
          />
          <TouchableOpacity onPress={() => setShow(!show)}>
            <Text style={styles.link}>{show ? '隐藏' : '显示'}</Text>
          </TouchableOpacity>
          {prov.keyUrl ? (
            <TouchableOpacity onPress={() => Linking.openURL(prov.keyUrl as string)}>
              <Text style={styles.link}>去申请 ↗</Text>
            </TouchableOpacity>
          ) : null}
        </Field>
        <Field label="模型" hint="平常聊天、记进展、加任务用的模型，要快。DeepSeek 推荐 deepseek-v4-flash（App 会让它不思考直接答）">
          <TextInput style={[styles.input, { width: 260 }]} value={model} onChangeText={setModel} placeholder={prov.model || '模型名'} placeholderTextColor="#aaa" autoCapitalize="none" />
          <TouchableOpacity onPress={() => { setPickFor('model'); fetchModels(); }}>
            <Text style={styles.link}>获取模型列表</Text>
          </TouchableOpacity>
        </Field>
        <Field label="排程模型" hint="可选：只在「帮我排 / 拆 / 规划 / 赶不上了」和读文档时用。DeepSeek 推荐 deepseek-v4-pro + 思考「低」：比平时慢一点，但想得更清楚；空着 = 都用上面那个">
          <TextInput style={[styles.input, { width: 260 }]} value={planModel} onChangeText={setPlanModel} placeholder={pid === 'deepseek' ? '比如 deepseek-v4-pro' : '可空'} placeholderTextColor="#aaa" autoCapitalize="none" />
          {pid === 'deepseek' && planModel !== 'deepseek-v4-pro' ? (
            <TouchableOpacity onPress={() => setPlanModel('deepseek-v4-pro')}>
              <Text style={styles.link}>用 deepseek-v4-pro</Text>
            </TouchableOpacity>
          ) : null}
        </Field>
        <Field label="排程时思考" hint="越高越准、越慢：不思考 ≈ 几秒；低 ≈ 十几秒；高 ≈ 半分钟到一分钟（只对 DeepSeek V4 这类能开关思考的模型有用）">
          <View style={{ flexDirection: 'row', gap: 6 }}>
            {(['off', 'low', 'high'] as const).map(v => (
              <TouchableOpacity key={v} style={[styles.chip, planThink === v && styles.chipOn]} onPress={() => setPlanThink(v)}>
                <Text style={[styles.chipText, planThink === v && styles.chipTextOn]}>{v === 'off' ? '不思考' : v === 'low' ? '低（推荐）' : '高'}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </Field>
        <Field label="看图模型" hint="给 AI 发截图时用，要选支持图片输入的模型">
          <TextInput style={[styles.input, { width: 260 }]} value={visionModel} onChangeText={setVisionModel} placeholder={prov.visionModel || '可以和上面一样'} placeholderTextColor="#aaa" autoCapitalize="none" />
          <TouchableOpacity onPress={() => { setPickFor('vision'); fetchModels(); }}>
            <Text style={styles.link}>从列表选</Text>
          </TouchableOpacity>
        </Field>
        {models && models.length > 0 && (
          <View style={styles.modelBox}>
            <View style={styles.row}>
              <Text style={styles.muted}>点一个填进「{pickFor === 'model' ? '模型' : '看图模型'}」（共 {models.length} 个）</Text>
              <TextInput style={[styles.input, { width: 180, marginTop: 0 }]} value={modelFilter} onChangeText={setModelFilter} placeholder="搜索…" placeholderTextColor="#aaa" autoCapitalize="none" />
              <TouchableOpacity onPress={() => setModels(null)}>
                <Text style={styles.link}>收起</Text>
              </TouchableOpacity>
            </View>
            <View style={styles.provWrap}>
              {shown.map(m => (
                <TouchableOpacity key={m} style={styles.modelChip} onPress={() => (pickFor === 'model' ? setModel(m) : setVisionModel(m))}>
                  <Text style={styles.modelText}>{m}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        )}
        <View style={styles.row}>
          <TouchableOpacity style={styles.btn} onPress={save}>
            <Text style={styles.btnText}>保存并使用</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.btnGhost, testing && styles.disabled]} disabled={testing || (!key.trim() && !prov.noKey)} onPress={test}>
            <Text style={styles.btnGhostText}>{testing ? '测试中…' : '测试连接'}</Text>
          </TouchableOpacity>
        </View>
        {msg ? <Text style={msg.startsWith('❌') ? styles.err : styles.ok}>{msg}</Text> : null}
        <Text style={[styles.muted, { marginTop: 10 }]}>
          小提示：AI 要按固定格式回复才能自动改任务和排程，太小的模型容易不听话；中文用 DeepSeek、Kimi、智谱、通义都不错。网页版连不上的服务（被浏览器拦下）可以用桌面版试试。
        </Text>
      </View>
      <PersonaCard />
    </ScrollView>
  );
}

/** 每晚复盘点评、每周小结用什么语气 */
function PersonaCard() {
  const [p, setP] = useState<PersonaSetting | null>(null);
  const [sample, setSample] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    loadPersona().then(setP);
  }, []);
  if (!p) return null;
  const pick = async (next: PersonaSetting) => {
    setP(next);
    setSample('');
    await savePersona(next);
  };
  const tryOne = async () => {
    setBusy(true);
    setSample('');
    const r = await samplePersona(p);
    setBusy(false);
    setSample(r ? `${personaLabel(p)}：${r}` : '❌ 没拿到回复：先在上面填好 AI Key 并测试连接');
  };
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>🎭 AI 的语气</Text>
      <Text style={styles.muted}>晚上复盘后的点评、每周小结{p.chat !== false ? '，还有「🏠 今天」里和 AI 的对话' : ''}都用这个语气。只改说话风格，数字、安排和建议照旧按你的真实数据来。</Text>
      <View style={[styles.row, { marginTop: 8 }]}>
        <Text style={[styles.label, { width: 'auto', paddingTop: 0, marginRight: 8 }]}>和 AI 聊天也用这个语气</Text>
        {[true, false].map(v => (
          <TouchableOpacity key={String(v)} style={[styles.chip, (p.chat !== false) === v && styles.chipOn]} onPress={() => pick({ ...p, chat: v })}>
            <Text style={[styles.chipText, (p.chat !== false) === v && styles.chipTextOn]}>{v ? '用' : '不用（只在点评里用）'}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <View style={[styles.row, { flexWrap: 'wrap', marginTop: 8 }]}>
        {(Object.keys(PERSONAS) as (keyof typeof PERSONAS)[]).map(id => (
          <TouchableOpacity key={id} style={[styles.chip, p.id === id && styles.chipOn]} onPress={() => pick({ ...p, id })}>
            <Text style={[styles.chipText, p.id === id && styles.chipTextOn]}>
              {PERSONAS[id].icon} {PERSONAS[id].name}
            </Text>
          </TouchableOpacity>
        ))}
        <TouchableOpacity style={[styles.chip, p.id === 'custom' && styles.chipOn]} onPress={() => pick({ ...p, id: 'custom' })}>
          <Text style={[styles.chipText, p.id === 'custom' && styles.chipTextOn]}>✏️ 自定义</Text>
        </TouchableOpacity>
      </View>
      {p.id !== 'custom' ? (
        <Text style={[styles.muted, { marginTop: 6 }]}>{PERSONAS[p.id].desc}</Text>
      ) : (
        <>
          <Field label="显示的名字">
            <TextInput
              style={[styles.input, { width: 200 }]}
              value={p.customName ?? ''}
              onChangeText={v => setP({ ...p, customName: v })}
              onBlur={() => savePersona(p)}
              placeholder="比如：学姐"
              placeholderTextColor="#aaa"
            />
          </Field>
          <TextInput
            style={[styles.input, { minHeight: 90, textAlignVertical: 'top', marginTop: 6 }]}
            multiline
            value={p.custom ?? ''}
            onChangeText={v => setP({ ...p, custom: v })}
            onBlur={() => savePersona(p)}
            placeholder="描述你想要的说话风格，比如：像一个毒舌但心软的学姐，先吐槽一句再认真鼓励…"
            placeholderTextColor="#aaa"
          />
        </>
      )}
      {p.id !== 'coach' ? (
        <>
          <Text style={[styles.label, { width: 'auto', marginTop: 10 }]}>参考台词（可选）</Text>
          <Text style={styles.muted}>把你整理的她说过的话贴在这里，一行一句就行。只存在这台设备上，AI 用来体会她的语气和口癖，回复时会结合你的事情重新写，不会整句照搬。</Text>
          <TextInput
            style={[styles.input, { minHeight: 120, textAlignVertical: 'top', marginTop: 6 }]}
            multiline
            value={p.refLines ?? ''}
            onChangeText={v => setP({ ...p, refLines: v })}
            onBlur={() => savePersona(p)}
            placeholder="一行一句，最多用前 4000 字"
            placeholderTextColor="#aaa"
          />
          {p.refLines?.trim() ? <Text style={styles.muted}>已填 {p.refLines.trim().split(/\n+/).length} 行 · {p.refLines.trim().length} 字</Text> : null}
        </>
      ) : null}
      <View style={[styles.row, { marginTop: 8 }]}>
        <TouchableOpacity style={[styles.btnGhost, busy && styles.disabled]} disabled={busy} onPress={tryOne}>
          <Text style={styles.btnGhostText}>{busy ? '正在想…' : '🎧 试一句看看'}</Text>
        </TouchableOpacity>
      </View>
      {sample ? <Text style={[styles.muted, { marginTop: 6, color: sample.startsWith('❌') ? '#C62828' : '#1a1a2e', lineHeight: 20 }]}>{sample}</Text> : null}
    </View>
  );
}

function ReminderPanel() {
  const [r, setR] = useState<ReminderSettings | null>(null);
  const [reviewAt, setReviewAt] = useState('');
  const [morningAt, setMorningAt] = useState('');
  const [msg, setMsg] = useState('');
  const perm = notificationSupported() ? Notification.permission : 'unsupported';
  useEffect(() => {
    loadReminderSettings().then(x => {
      setR(x);
      setReviewAt(minutesToHM(x.eveningReviewAt));
      setMorningAt(x.morningAt === null ? '' : minutesToHM(x.morningAt));
    });
  }, []);
  if (!r) return <ActivityIndicator />;
  const save = async (next: ReminderSettings) => {
    if (next.enabled && !r.enabled) await requestNotificationPermission();
    await saveReminderSettings(next);
    setR(next);
    setMsg('✅ 已保存');
  };
  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 60 }}>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>🔔 提醒</Text>
        <Field label="到点提醒">
          <TouchableOpacity style={[styles.chip, r.enabled && styles.chipOn]} onPress={() => save({ ...r, enabled: !r.enabled })}>
            <Text style={[styles.chipText, r.enabled && styles.chipTextOn]}>{r.enabled ? '已开启' : '已关闭'}</Text>
          </TouchableOpacity>
        </Field>
        <Text style={styles.muted}>
          {perm === 'granted'
            ? '系统通知可用：到点会弹系统通知，页面右上角也会提示。'
            : '这里不能弹系统通知（比如在 Claude 内置浏览器里），会改用页面内提醒：右上角提示 + 提示音 + 标签页标题闪烁，需要 MyPlan 开着。'}
        </Text>
        <Field label="任务提前几分钟提醒">
          <TextInput
            style={[styles.input, styles.short]}
            value={String(r.leadMin)}
            onChangeText={v => setR({ ...r, leadMin: Math.min(30, Number(v.replace(/[^0-9]/g, '')) || 0) })}
            keyboardType="number-pad"
          />
          <Text style={styles.unit}>分钟</Text>
        </Field>
        <Field label="早上提醒时间" hint="提醒你今天有几件事、第一件几点开始；点开直接打开日历里的今天。留空 = 不提醒">
          <TextInput style={[styles.input, styles.short]} value={morningAt} onChangeText={setMorningAt} placeholder="8:30" />
        </Field>
        <Field label="晚上复盘时间" hint="到这个时间提醒复盘，今天页也从这时起显示复盘卡片">
          <TextInput style={[styles.input, styles.short]} value={reviewAt} onChangeText={setReviewAt} placeholder="21:00" />
        </Field>
        <TouchableOpacity
          style={[styles.btn, (!/^\d{1,2}:\d{2}$/.test(reviewAt) || !/^(\d{1,2}:\d{2})?$/.test(morningAt.trim())) && styles.disabled]}
          disabled={!/^\d{1,2}:\d{2}$/.test(reviewAt) || !/^(\d{1,2}:\d{2})?$/.test(morningAt.trim())}
          onPress={() =>
            save({ ...r, eveningReviewAt: hmToMinutes(reviewAt), morningAt: morningAt.trim() ? hmToMinutes(morningAt.trim()) : null })
          }
        >
          <Text style={styles.btnText}>保存</Text>
        </TouchableOpacity>
        {msg ? <Text style={styles.ok}>{msg}</Text> : null}
      </View>
      <CheerImagesCard />
      <DesktopIconCard />
    </ScrollView>
  );
}

function HelpPanel() {
  return (
    <ScrollView contentContainerStyle={{ paddingBottom: 60 }}>
      <View style={styles.card}>
        <Text style={styles.cardTitle}>📖 MyPlan 怎么用</Text>
        {[
          '🏠 今天：每天的主页。看正在做什么、下一项；跟 AI 说要做什么、做完了什么（它会直接改计划，确认后生效）；有空时点「我现在有空」；早上确认计划、晚上复盘。',
          '📋 任务：所有任务都在这里，按目标分组。可以勾完成、改时长和耗能、设开始时间、优先级（彩色圆点）和分类，点 ▶ 计时、🧩 让 AI 拆成子任务；还有固定日程、任务池导入、WOOP。',
          '📅 日历（默认首页）：双击某天打开「这天的事项」：快捷添加（写法见下面）、看每项排在几点、▶ 开始、完整时间轴、晚上一键顺延。DDL 红字、固定日程绿字、做完的灰色划线沉底。',
          '📊 复盘：最近 7 天的数据、勋章、📖 今日记录（精力打卡 + 日记；日记簿是日历样式，双击日期看当天日记、AI 每日总结和每周小结；在今天页跟 AI 说「记进日记：…」也会写进来）、时间记录、已完成的任务、习惯档案。',
          '⚙️ 设置：作息时间、AI Key、提醒、数据备份。',
          '所有页面用的是同一份数据：在任何地方改了任务，排程都会从现在起自动重排。',
          '快捷键：任何页面按 Ctrl+K 回到「今天」并开始跟 AI 说话。',
        ].map(t => (
          <Text key={t} style={styles.helpLine}>
            {t}
          </Text>
        ))}
        <TouchableOpacity onPress={() => Linking.openURL(DOC_URL)}>
          <Text style={styles.link}>查看完整使用说明 ↗</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.card}>
        <QuickSyntaxGuide />
      </View>
    </ScrollView>
  );
}

export default function SettingsScreen() {
  const [tab, setTab] = useState('schedule');
  return (
    <View style={{ flex: 1 }}>
      <Text style={styles.title}>⚙️ 设置</Text>
      <SubTabBar tabs={TABS} active={tab} onChange={setTab} />
      <View style={{ flex: 1 }}>
        {tab === 'schedule' ? (
          <ScheduleSettingsPanel />
        ) : tab === 'ai' ? (
          <AiSettingsPanel />
        ) : tab === 'appearance' ? (
          <AppearancePanel />
        ) : tab === 'reminder' ? (
          <ReminderPanel />
        ) : tab === 'backup' ? (
          <BackupScreen />
        ) : (
          <HelpPanel />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 24, fontWeight: '700', color: '#1a1a2e', marginBottom: 8 },
  card: { backgroundColor: '#fff', borderRadius: 12, borderWidth: 1, borderColor: '#E5E9F0', padding: 16, maxWidth: 760, marginBottom: 12 },
  cardTitle: { fontSize: 18, fontWeight: '700', color: '#1a1a2e', marginBottom: 4 },
  muted: { fontSize: 13, color: '#888', lineHeight: 19, marginVertical: 6 },
  field: { flexDirection: 'row', alignItems: 'flex-start', marginVertical: 6, flexWrap: 'wrap' },
  label: { width: 130, fontSize: 14, color: '#333', paddingTop: 7 },
  fieldBody: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', flex: 1, minWidth: 240 },
  hint: { fontSize: 12, color: '#9AA4B2', marginLeft: 8, flexShrink: 1 },
  input: { borderWidth: 1, borderColor: '#D6E0EE', borderRadius: 8, paddingVertical: 6, paddingHorizontal: 10, fontSize: 14, backgroundColor: '#fff', marginRight: 6 },
  short: { width: 80, textAlign: 'center' },
  unit: { fontSize: 13, color: '#666' },
  chips: { flexDirection: 'row', flexWrap: 'wrap' },
  chip: { borderWidth: 1, borderColor: '#CFD8DC', borderRadius: 14, paddingVertical: 4, paddingHorizontal: 10, marginRight: 6, marginBottom: 4, backgroundColor: '#fff' },
  chipOn: { backgroundColor: '#1976D2', borderColor: '#1976D2' },
  chipText: { fontSize: 13, color: '#455A64' },
  chipTextOn: { color: '#fff', fontWeight: '600' },
  row: { flexDirection: 'row', alignItems: 'center', marginTop: 10, flexWrap: 'wrap', gap: 6 },
  provWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, flex: 1 },
  provChip: { borderWidth: 1, borderColor: '#CFD8DC', borderRadius: 16, paddingVertical: 5, paddingHorizontal: 12, backgroundColor: '#fff' },
  provChipOn: { backgroundColor: '#1976D2', borderColor: '#1976D2' },
  provText: { fontSize: 13, color: '#455A64' },
  provTextOn: { color: '#fff', fontWeight: '600' },
  modelBox: { backgroundColor: '#F7F9FC', borderRadius: 10, padding: 10, marginTop: 6, borderWidth: 1, borderColor: '#E3E8EF' },
  modelChip: { borderWidth: 1, borderColor: '#D6E0EE', borderRadius: 6, paddingVertical: 3, paddingHorizontal: 8, backgroundColor: '#fff' },
  modelText: { fontSize: 12, color: '#37474F' },
  btn: { backgroundColor: '#1976D2', borderRadius: 8, paddingVertical: 9, paddingHorizontal: 16, marginRight: 10, alignSelf: 'flex-start', marginTop: 6 },
  btnText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  btnGhost: { paddingVertical: 9, paddingHorizontal: 12, marginTop: 6 },
  btnGhostText: { color: '#1976D2', fontSize: 14, fontWeight: '600' },
  disabled: { opacity: 0.45 },
  link: { color: '#1976D2', fontSize: 14, marginLeft: 8, marginTop: 6 },
  ok: { color: '#2E7D32', fontSize: 14, marginTop: 8 },
  err: { color: '#C62828', fontSize: 14, marginTop: 8 },
  helpLine: { fontSize: 14, color: '#333', lineHeight: 22, marginBottom: 8 },
});
