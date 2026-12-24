const assert=require('assert');const O='/tmp/b/out';const EP=require(O+'/components/assistant/energy-plan.js');const P=require(O+'/components/assistant/plan-store.js');const PL=require(O+'/app/utils/planning.js');
const today=PL.todayStr();const tom=PL.addDays(today,1);
const T=(id,title,e,extra={})=>({id,title,estimateMin:60,energyCost:e,deps:[],done:false,createdAt:'x',...extra});
const tasks=[T('P','学 PPT','high',{split:true,estimateMin:240}),T('a','学 PPT 第 1–8 页','high',{parentId:'P'}),T('b','学 PPT 第 9–16 页','high',{parentId:'P',deps:['a']}),T('c','写报告','high',{due:today,notBefore:today,estimateMin:80}),T('d','整理笔记','low',{estimateMin:20,notBefore:PL.addDays(today,2)}),T('e','回邮件','low',{estimateMin:15})];
const st={goals:[{id:'g',title:'G',milestones:[{id:'m',title:'m',tasks}]}],fixed:[],energyLogs:[],timeLogs:[],memories:[],settings:{dayStartMin:0,dayEndMin:1439,maxFocusMin:90,minFocusMin:20,breakMin:10,playMinPerDay:0,days:5,bufferRatio:0,maxHighMinPerDay:600}};
const now=new Date(today+'T09:00:00');
const sch=P.replan(st,now);
console.log(sch.items.filter(i=>i.type==='task').map(i=>i.date.slice(5)+' '+i.startMin+' '+i.title).join('\n'));
const low=EP.energyPlan(st,sch,'low',now);console.log(low.lines.join('\n'));console.log(JSON.stringify(low.actions));
assert(low.must.some(m=>m.id==='c'));
const after=P.applyActions(st,low.actions).next;const s2=P.replan(after,now);
const todayHigh=s2.items.filter(i=>i.type==='task'&&i.date===today&&['a','b'].includes(i.taskId));console.log('today high left',todayHigh.length);assert.equal(todayHigh.length,0);
const split=EP.mustActions(low.must,'split',now);console.log(JSON.stringify(split[0].steps.map(s=>[s.title,s.estimateMin])));
const r=P.applyActions(after,split);assert(r.changes.every(c=>c.ok));
const later=EP.mustActions(low.must,'later',now);assert(later[0].startTime);
// high: pull tomorrow highs to today
const st2={...st,settings:{...st.settings,maxHighMinPerDay:60}};const schH=P.replan(st2,now);
const hi=EP.energyPlan(st2,schH,'high',now);console.log(hi.lines.join('\n'));
console.log('ok');
