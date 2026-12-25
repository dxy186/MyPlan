// 今天锁定：排好的不自己挪（到点没做也留着），改了任务才重排；过了 12 点才顺延；「那天做」放不下就排在那天最后面，不挪到别的日子
const assert=require('assert');const O='/tmp/b/out';
const P=require(O+'/components/assistant/plan-store.js');const PL=require(O+'/app/utils/planning.js');
const today=PL.todayStr();const tom=PL.addDays(today,1);
const T=(id,title,e,extra={})=>({id,title,estimateMin:60,energyCost:e,deps:[],done:false,createdAt:'x',...extra});
const mk=tasks=>({fixed:[],energyLogs:[],timeLogs:[],memories:[],dayOrder:{},goals:[{id:'g',title:'G',milestones:[{id:'m',title:'m',tasks}]}],settings:{dayStartMin:480,dayEndMin:1380,maxFocusMin:90,minFocusMin:20,breakMin:10,playMinPerDay:60,days:5,bufferRatio:0,maxHighMinPerDay:600}});
const at=(s,id)=>s.items.filter(i=>i.taskId===id).map(i=>i.date.slice(5)+' '+PL.minutesToHM(i.startMin));
// 1) 9 点排好；到 11 点还没做 → 还在原来的时间
const st=mk([T('a','写作业','medium',{notBefore:today}),T('b','看书','low',{notBefore:today})]);
const s9=P.replan(st,new Date(today+'T09:00:00'));const a9=at(s9,'a');console.log('9点',a9,at(s9,'b'));
st.todayLock=P.buildTodayLock(st,s9,today);
const s11=P.replan(st,new Date(today+'T11:00:00'));console.log('11点',at(s11,'a'),at(s11,'b'));
assert.deepEqual(at(s11,'a'),a9,'没改的任务不该挪');
// 2) 改了 a 的时长 → a 放开重排；b 不动
const st2=JSON.parse(JSON.stringify(st));st2.goals[0].milestones[0].tasks[0].estimateMin=30;
const s11b=P.replan(st2,new Date(today+'T11:00:00'));console.log('改了a',at(s11b,'a'),at(s11b,'b'));
assert.notDeepEqual(at(s11b,'a'),a9);assert.deepEqual(at(s11b,'b'),at(s9,'b'));
// 3) 新加的任务只占空档，不动已有的
const st3=JSON.parse(JSON.stringify(st));st3.goals[0].milestones[0].tasks.push(T('c','新任务','low',{notBefore:today}));
const s3=P.replan(st3,new Date(today+'T11:00:00'));assert.deepEqual(at(s3,'a'),a9);console.log('新加',at(s3,'c'));
// 4) 过了 12 点（第二天）：锁失效，没做完的顺延
assert.equal(P.lockedToday(st,tom).length,0,'第二天锁失效');
// 5) 今天计过时 → 剩下的重新排
const st5=JSON.parse(JSON.stringify(st));st5.todayLock=st.todayLock;st5.timeLogs=[{id:'l',taskId:'a',startAt:new Date(today+'T10:00:00').toISOString(),endAt:new Date(today+'T10:20:00').toISOString(),minutes:20}];
const s5=P.replan(st5,new Date(today+'T11:00:00'));console.log('计过时',at(s5,'a'));
// 6) 「那天做」放不下：排在那天最后面，标出来，不挪到明天
const many=[];for(let k=0;k<12;k++)many.push(T('x'+k,'满'+k,'low',{notBefore:today,onDay:true,estimateMin:90}));
const st6=mk([...many,T('p','提交实验报告','medium',{notBefore:today,onDay:true,estimateMin:30})]);
const s6=P.replan(st6,new Date(today+'T09:00:00'));const tk=s6.items.filter(i=>i.type==='task');
const over=tk.filter(i=>(i.note||'').includes('排不下'));console.log('放不下',over.map(i=>i.title+' '+PL.minutesToHM(i.startMin)+' '+i.note));
assert(tk.every(i=>i.date===today),'都留在今天');assert(over.length&&s6.unscheduled.length);
console.log('ok');
