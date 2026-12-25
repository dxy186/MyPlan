// 「只做了一部分」：话里写了完成多少就自动算；每次的进展都留着
const assert=require('assert');const O='/tmp/b/out';
const P=require(O+'/components/assistant/plan-store.js');const PL=require(O+'/app/utils/planning.js');const PP=require(O+'/components/assistant/progress-parse.js');
for(const [s,r] of [['7 页学了 2 页',0.29],['共10题做了3题',0.3],['做了3题，一共10题',0.3],['3/10 题',0.3],['30%',0.3],['三分之一',0.33],['一半',0.5],['十二页看了四页',0.33]]) assert.equal(PP.parseProgressRatio(s),r,s);
assert.equal(PP.parseProgressRatio('学完第 1–7 页'),undefined);
const T=(id,extra={})=>({id,title:'学 PPT',estimateMin:60,energyCost:'high',deps:[],done:false,createdAt:'x',...extra});
const st={fixed:[],energyLogs:[],memories:[],goals:[{id:'g',title:'G',milestones:[{id:'m',title:'m',tasks:[T('a')]}]}],timeLogs:[{id:'l',taskId:'a',startAt:new Date().toISOString(),minutes:20}],settings:{dayStartMin:480,dayEndMin:1380,maxFocusMin:90,minFocusMin:20,breakMin:10,playMinPerDay:0,days:3,bufferRatio:0,maxHighMinPerDay:600}};
const r=P.applyActions(st,[{type:'log_progress',taskId:'a',note:'7 页学了 2 页'}]);console.log(r.changes[0].summary);
const t=r.next.goals[0].milestones[0].tasks[0];assert.equal(t.progressLog.length,1);assert.equal(t.progressLog[0].ratio,0.29);assert(t.estimateMin>60,'按速度重估 '+t.estimateMin);
const r2=P.applyActions(r.next,[{type:'log_progress',taskId:'a',note:'又学了 2 页',doneRatio:0.5}]);assert.equal(r2.next.goals[0].milestones[0].tasks[0].progressLog.length,2);
console.log('ok');
