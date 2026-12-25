// 清醒度模型（双过程模型）+ 早安卡三档 + 累的三种细分
const assert=require('assert');const O='/tmp/b/out';
const C=require(O+'/app/utils/circadian.js');const EP=require(O+'/components/assistant/energy-plan.js');const P=require(O+'/components/assistant/plan-store.js');const PL=require(O+'/app/utils/planning.js');const EC=require(O+'/components/assistant/energy-check.js');
const today=PL.todayStr();
const mk=(date,bed,wake,score=6,time='08:00')=>({id:date+time,date,slot:'morning',score,sleepQuality:6,physical:6,emotional:6,cognitive:6,meaning:6,source:'morning',bedMin:bed,wakeMin:wake,createdAt:new Date(date+'T'+time+':00').toISOString()});
const days=[-6,-5,-4,-3,-2,-1,0].map(k=>PL.addDays(today,k));
const opt={dayStartMin:480,now:new Date('2000-01-01')};
// 1) 睡得少 → 整条曲线更低；夜猫子 → 晚上更高
const good=days.map(d=>mk(d,23*60,7*60));
const short=[...good.slice(0,6),mk(today,2*60,7*60)];
const g=C.dayCurve(good,today,opt),s=C.dayCurve(short,today,opt);
assert(g.at(10*60)-s.at(10*60)>0.8,'少睡 3 小时上午应明显更低');
assert(g.at(10*60)>g.at(14*60+30)&&g.at(18*60)>g.at(14*60+30),'午后低谷');
const late=C.dayCurve(good,today,{...opt,shift:1.5});assert(late.at(22*60)>g.at(22*60));
console.log('peak',C.hm(g.peakMin),'dip',C.hm(g.dipMin),'10点',g.at(600),'少睡10点',s.at(600));
// 2) 校准：总说累 → 曲线往下
const tired=days.flatMap(d=>[mk(d,23*60,7*60,3,'10:00'),mk(d,23*60,7*60,3,'15:00')]);
const cal=C.calibrate(tired,today,480,0);assert(cal.bias<-1.5,'bias '+cal.bias);
// 3) 今天的打分把此刻拉过去，之后慢慢回到模型
const now=new Date(today+'T10:00:00');
const q={...mk(today,23*60,7*60,2,'09:55'),source:'quick'};
const a=C.dayCurve([...good,q],today,{dayStartMin:480,now});
assert(a.at(600)<4&&a.at(600+300)>a.at(600)+1.5,'anchor 衰减 '+a.at(600)+' '+a.at(900));
// 4) rMEQ
assert.equal(C.chronotypeFromAnswers([5,4,5,5,6]).shift<0,true);assert(C.chronotypeFromAnswers([1,1,1,1,0]).shift>=1.9);
// 5) 时间解析
assert.equal(EC.parseClock('23:30'),1410);assert.equal(EC.parseClock('7'),420);assert.equal(EC.parseClock('0715'),435);assert.equal(EC.parseClock('23.5'),1410);assert.equal(EC.parseClock('abc'),undefined);
// 6) 排程用模型：上午优先放费脑的
const T=(id,title,e,extra={})=>({id,title,estimateMin:60,energyCost:e,deps:[],done:false,createdAt:'x',...extra});
const tasks=[T('h','写论文','high',{notBefore:PL.addDays(today,1),onDay:true}),T('l','回邮件','low',{notBefore:PL.addDays(today,1),onDay:true,estimateMin:60})];
const st={goals:[{id:'g',title:'G',milestones:[{id:'m',title:'m',tasks}]}],fixed:[],energyLogs:good,timeLogs:[],memories:[],settings:{dayStartMin:480,dayEndMin:1380,maxFocusMin:90,minFocusMin:20,breakMin:10,playMinPerDay:0,days:5,bufferRatio:0,maxHighMinPerDay:600}};
const sch=P.replan(st,new Date(today+'T08:00:00'));
const ih=sch.items.find(i=>i.taskId==='h'),il=sch.items.find(i=>i.taskId==='l');console.log('high',ih.startMin,'low',il.startMin);
assert(ih.startMin<12*60,'费脑的应在上午');
// 7) 性能：600 条记录
const many=[];for(let k=0;k<200;k++){const d=PL.addDays(today,-k%40);many.push(mk(d,23*60,7*60,5,'09:00'),{...mk(d,0,0,6,'14:00'),bedMin:undefined,wakeMin:undefined,source:'block'},{...mk(d,0,0,4,'20:00'),bedMin:undefined,wakeMin:undefined,source:'quick'});}
let t0=Date.now();P.replan({...st,energyLogs:many},new Date(today+'T08:00:00'));console.log('replan 600 logs ms',Date.now()-t0);
t0=Date.now();P.curveOfDay({energyLogs:many,settings:st.settings},today);console.log('curveOfDay ms',Date.now()-t0);
// 8) 累的三种
const t2=[T('x','背单词','low',{estimateMin:30,notBefore:today}),T('y','做数学题','high',{estimateMin:90,notBefore:today}),T('z','写报告','high',{estimateMin:60,notBefore:today})];
const st3={...st,goals:[{id:'g',title:'G',milestones:[{id:'m',title:'m',tasks:t2}]}]};const n9=new Date(today+'T09:00:00');
const s3=P.replan(st3,n9);
for(const k of [undefined,'sleepy','mental','unmotivated']){const pl=EP.energyPlan(st3,s3,'low',n9,undefined,k);console.log('--',k,'\n'+pl.lines.join('\n'));const r=P.applyActions(st3,pl.actions);assert(r.changes.every(c=>c.ok),JSON.stringify(r.changes));}
assert.equal(EP.tiredKindOf('🧠 其实是脑子累'),'mental');assert.equal(EP.tiredKindOf('😶 其实是不想动'),'unmotivated');assert.equal(EP.tiredKindOf('😪 其实是困'),'sleepy');
console.log('ok');
