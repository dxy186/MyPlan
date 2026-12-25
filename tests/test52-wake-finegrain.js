// 早安卡跳过时只记起床时间 → 今天从起床 + 30 分钟开始排、曲线按它算；排程按每半小时的清醒度避开午后低谷
const assert=require('assert');const O='/tmp/b/out';
const C=require(O+'/app/utils/circadian.js');const P=require(O+'/components/assistant/plan-store.js');const PL=require(O+'/app/utils/planning.js');const S=require(O+'/app/utils/scheduler.js');
const today=PL.todayStr();
const T=(id,title,e,extra={})=>({id,title,estimateMin:60,energyCost:e,deps:[],done:false,createdAt:'x',...extra});
const base={fixed:[],energyLogs:[],timeLogs:[],memories:[],settings:{dayStartMin:480,dayEndMin:1380,maxFocusMin:90,minFocusMin:20,breakMin:10,playMinPerDay:0,days:3,bufferRatio:0,maxHighMinPerDay:600}};
// 1) 只记了 10:00 起床：今天不早于 10:30 排；曲线 10 点前是「还没起」
const st={...base,goals:[{id:'g',title:'G',milestones:[{id:'m',title:'m',tasks:[T('a','回邮件','low',{notBefore:today,onDay:true})]}]}],sleepTimes:{[today]:{bedMin:150,wakeMin:600}}};
const sch=P.replan(st,new Date(today+'T06:00:00'));const it=sch.items.find(i=>i.taskId==='a');console.log('start',it.startMin);assert(it.startMin>=630,'应在 10:30 以后');
const dc=P.curveOfDay(st,today,new Date(today+'T06:00:00'));assert.equal(dc.night.source,'log');assert.equal(dc.night.wake,10);
// sleep 记录不参与校准
assert.equal(C.calibrate(C.curveLogs(st),today,480,0).n,0);
// 2) 早上起得早：今天也能从起床 + 30 分钟开始
const st2={...st,sleepTimes:{[today]:{bedMin:1320,wakeMin:360}}};const s2=P.replan(st2,new Date(today+'T05:00:00'));console.log('early start',s2.items.find(i=>i.taskId==='a').startMin);assert(s2.items.find(i=>i.taskId==='a').startMin<480);
// 3) 细到每半小时：下午 13:00–17:00 有空，费脑的 60 分钟应避开 14–15 点的低谷，放在 16 点左右（傍晚回升）或 13 点
const fixed=[{id:'f',title:'上课',date:today,startMin:420,endMin:780}];
const st3={...base,fixed,goals:[{id:'g',title:'G',milestones:[{id:'m',title:'m',tasks:[T('h','写论文','high',{notBefore:today,onDay:true})]}]}],sleepTimes:{[today]:{bedMin:1380,wakeMin:420}},settings:{...base.settings,dayEndMin:1020}};
const s3=P.replan(st3,new Date(today+'T07:00:00'));const h=s3.items.find(i=>i.taskId==='h');
const cv=P.curvesForState(st3,new Date(today+'T07:00:00'));const at=cv.at(today);
console.log('high at',PL.minutesToHM(h.startMin),'curve 13/14:30/16',at(780).toFixed(2),at(870).toFixed(2),at(960).toFixed(2));
assert(!(h.startMin>=810&&h.startMin<=870),'不该正好压在低谷');
// 4) 性能
let t0=Date.now();for(let k=0;k<20;k++)P.replan(st3,new Date(today+'T07:00:00'));console.log('20 replans ms',Date.now()-t0);
console.log('ok');
