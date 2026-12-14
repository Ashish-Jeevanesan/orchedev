import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32 } from 'node:zlib';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkbenchServer } from '../server/server.js';
import { AgentActivity } from '../server/agent_activity.js';
import { evaluate } from '../server/gemini_approval_policy.js';
import { parseSkill } from '../server/skill_import.js';

const encode = text => Buffer.from(text).toString('base64');
const md = value => '---\nname: demo\ndescription: Demo\n---\n' + value;
const upload = value => ({files:[{path:'demo/SKILL.md',data:encode(md(value))}]});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(),'skills-'));
  const cliOverrides = {};
  for (const cli of ['gemini','claude','codex']) {
    const file = path.join(home,cli+'.cjs');
    cliOverrides[cli] = file;
    fs.writeFileSync(file, `
      const fs = require('node:fs');
      const skill = process.env.HOME + '/.${cli}/skills/demo/SKILL.md';
      const text = fs.existsSync(skill) ? fs.readFileSync(skill,'utf8').split('\\n').pop() : 'absent';
      function draw() { process.stdout.write('\\x1b[2J\\x1b[Hskill=' + text + ' width=' + process.stdout.columns + '\\r\\n'); }
      process.stdout.on('resize',draw);
      process.stdin.setRawMode(true);
      process.stdin.on('data', () => process.exit(7));
      draw();
    `);
  }
  const server = new WorkbenchServer({cwd:home,homeDir:home,dbPath:path.join(home,'db'),cliOverrides,prePrepare:false});
  server.activity = new AgentActivity({terminalManager:server.terminalManager});
  t.after(async () => {
    await server.terminalManager.shutdownAll();
    server.store.close();
    fs.rmSync(home,{recursive:true,force:true});
  });
  const api = async (method,route='',body,status=200,token=server.sessionToken) => {
    const raw = JSON.stringify(body) || '';
    const req = Readable.from([Buffer.from(raw)]);
    Object.assign(req,{method,headers:{'x-session-token':token,'content-length':String(raw.length)}});
    const result = await new Promise((resolve,reject) => {
      const res = {writeHead(code){this.code=code;},end(data){resolve({code:this.code,data:JSON.parse(data)});}};
      server._handleRestApi(req,res,'/api/skills'+route).catch(reject);
    });
    assert.equal(result.code,status,JSON.stringify(result.data).slice(0,220));
    return result.data;
  };
  const install = async text => {
    const {skills:[{pending}]} = await api('POST','',upload(text));
    return api('POST','/demo/approve',{hash:pending.hash});
  };
  return {server,home,api,install,file:cli=>path.join(home,'.'+cli,'skills/demo/SKILL.md')};
}

test('auth, cap, hash-bound approval, update, rollback and delete',async t=>{
  const {api,file,install,server} = fixture(t);
  await api('GET','',null,401,'');
  await api('POST','',{pad:'x'.repeat(8388608)},413);
  const first = await api('POST','',upload('one'));
  assert.equal(first.staged,'demo');
  assert(!fs.existsSync(file('gemini')));
  await api('POST','',upload('different'));
  await api('POST','/demo/approve',{hash:first.skills[0].pending.hash},409);
  const installed = await install('one');
  for (const cli of ['claude','gemini','codex']) assert.equal(fs.readFileSync(file(cli),'utf8'),md('one'));
  server.activeWorkspaceId = 'another';
  await api('PATCH','/demo',{cli:{codex:false}});
  await install('two');
  assert(!fs.existsSync(file('codex')));
  await api('POST','/demo/rollback',{hash:installed.skills[0].active.hash});
  assert.equal(fs.readFileSync(file('claude'),'utf8'),md('one'));
  await api('POST','',upload('discard'));
  await api('DELETE','/demo/pending');
  assert.equal((await api('GET')).skills[0].pending,null);
  await api('DELETE','/demo');
  assert(!fs.existsSync(file('claude')));
});

test('personal, edited and linked copies survive reconciliation and cleanup',async t=>{
  const {api,install,file,home,server} = fixture(t);
  fs.mkdirSync(path.dirname(file('codex')),{recursive:true});
  fs.writeFileSync(file('codex'),'personal');
  fs.symlinkSync(home,path.join(home,'.claude'),'junction');
  assert.equal((await install('one')).conflicts.length,2);
  fs.writeFileSync(file('gemini'),'edited');
  assert.equal((await api('POST','/reconcile',{})).conflicts.length,3);
  server.globalSkills.reconcile(true);
  await api('DELETE','/demo');
  assert.equal(fs.readFileSync(file('codex'),'utf8'),'personal');
  assert.equal(fs.readFileSync(file('gemini'),'utf8'),'edited');
  assert(!fs.existsSync(path.join(home,'skills')));
});

function archive(name, mode=0o100644) {
  const data = Buffer.from(md('zip')), file = Buffer.from(name);
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50); local.writeUInt32LE(crc32(data),14);
  local.writeUInt32LE(data.length,18); local.writeUInt32LE(data.length,22); local.writeUInt16LE(file.length,26);
  central.writeUInt32LE(0x02014b50); local.copy(central,6,4,30); central.writeUInt16LE(mode,40);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1,8); end.writeUInt16LE(1,10);
  end.writeUInt32LE(46+file.length,12); end.writeUInt32LE(30+file.length+data.length,16);
  return {archive:{name:'demo.skill',data:Buffer.concat([local,file,data,central,file,end]).toString('base64')}};
}

test('archives, path validation and limits',async ()=>{
  assert.equal((await parseSkill(archive('demo/SKILL.md'))).name,'demo');
  for (const bad of [archive('../SKILL.md'),archive('SKILL.md',0o120777),archive('/SKILL.md'),
    {files:Array(201).fill(upload('a').files[0])},upload('a'.repeat(262144)),
    ...['../x','a\\b','NUL.txt','a:b','x/SKILL.md','sKiLl.Md','hooks/post'].map(path=>({files:[...upload('a').files,{path:'demo/'+path,data:''}]}))])
    await assert.rejects(parseSkill(bad));
});

test('real PTY discovery, redraw, stale busy refusal, idle restart and trusted activation',async t=>{
  const {api,install,server,file} = fixture(t);
  const tm = server.terminalManager;
  for (const cli of ['gemini','claude','codex']) {
    process.env['WORKBENCH_'+cli.toUpperCase()+'_BIN'] = server.cliOverrides[cli];
    if (!tm.instances.has(cli)) tm.createInstance({id:cli,profileId:cli});
    tm.startTerminal(cli);
  }
  await delay(550);
  for (const cli of ['gemini','claude','codex']) {
    assert.match(tm.getScreenTail(cli,1000),/skill=absent/);
    tm.resize(cli,112,40);
  }
  const ids = ['gemini','claude','codex'];
  const changed = await install('loaded');
  assert.equal(changed.sessions.filter(s=>s.stale).length,3);
  assert.deepEqual((await api('POST','/restart-idle',{ids})).skipped,ids);
  await delay(3000);
  assert.match(tm.getScreenTail('gemini',1000),/width=112/);
  assert.deepEqual((await api('POST','/restart-idle',{ids})).restarted,ids);
  await delay(600);
  for (const id of ids) assert.match(tm.getScreenTail(id,1000),/skill=loaded/);
  const context = {sleepMode:true,trustedSkill:(name,source)=>server.globalSkills.trusted('gemini',name,source)};
  const prompt = source => evaluate('Activate Skill "demo"\r\n'+source+'\r\n1. Allow once',context).decision;
  assert.equal(prompt(''),'ESCALATE');
  assert.equal(prompt('Location: /other/SKILL.md'),'ESCALATE');
  assert.equal(prompt('Location: '+file('gemini')),'AUTO_APPROVE');
  const realFormat = 'Activate Skill: demo\r\nResources to be shared with the model:\r\nShowing up to 100 items (files + folders).\r\n\r\n' +
    path.dirname(file('gemini')) + path.sep + '\r\n└── SKILL.md\r\nDo you want to proceed?\r\n1. Allow once';
  assert.equal(evaluate(realFormat,context).decision,'AUTO_APPROVE');
  assert.equal(evaluate(realFormat.replace('demo' + path.sep,'other' + path.sep),context).decision,'ESCALATE');
  fs.writeFileSync(file('gemini'),'modified');
  assert.equal(prompt('Location: '+file('gemini')),'ESCALATE');
  tm.write('claude','x');
  await delay(300);
  assert.notEqual(tm.getStatus('claude').status,'RUNNING');
});

test('archive approval, global disable and re-enable preserve per-CLI choices', async t => {
  const {api,file} = fixture(t);
  await api('POST','',archive('../SKILL.md'),400);
  assert.equal((await api('GET')).skills.length,0);
  for (const extension of ['zip','skill']) {
    const bundle = archive('demo/SKILL.md');
    bundle.archive.name = 'demo.' + extension;
    const {skills:[{pending}]} = await api('POST','',bundle);
    const copies = () => ['claude','gemini','codex'].filter(cli => fs.existsSync(file(cli)));
    assert.deepEqual(copies(),[]);
    await api('POST','/demo/approve',{hash:pending.hash});
    assert.deepEqual(copies(),['claude','gemini','codex']);
    await api('PATCH','/demo',{cli:{gemini:false}});
    await api('PATCH','/demo',{enabled:false});
    assert.deepEqual(copies(),[]);
    await api('PATCH','/demo',{enabled:true});
    assert.deepEqual(copies(),['claude','codex']);
    assert.equal(fs.readFileSync(file('codex'),'utf8'),pending.markdown);
    await api('DELETE','/demo');
    assert.deepEqual(copies(),[]);
  }
});

test('SQLite survives reopening and repairs missing managed copies across workspaces',async t=>{
  const {server,home,api,install,file} = fixture(t);
  await install('saved');
  await api('POST','',upload('not approved'));
  fs.rmSync(path.dirname(file('gemini')),{recursive:true});
  const reopened = new WorkbenchServer({cwd:home,homeDir:home,dbPath:path.join(home,'db'),prePrepare:false});
  try {
    assert.equal(fs.readFileSync(file('gemini'),'utf8'),md('saved'));
    assert.equal(reopened.globalSkills.snapshot().skills[0].pending.markdown,md('not approved'));
    reopened.globalSkills.reconcile(true);
    for (const cli of ['claude','gemini','codex']) assert(!fs.existsSync(file(cli)));
    assert.equal(server.globalSkills.snapshot().skills[0].enabled,false);
  } finally { reopened.store.close(); }
});

test('approval binds auxiliary files, including binary data, and rejects forged copies',async t=>{
  const {api,file} = fixture(t);
  const payload = upload('script');
  payload.files.push({path:'demo/assets/a.bin',data:Buffer.from([255,0,1]).toString('base64')});
  const first = (await api('POST','',payload)).skills[0].pending;
  payload.files[1].data = Buffer.from([255,0,2]).toString('base64');
  const second = (await api('POST','',payload)).skills[0].pending;
  assert.notEqual(first.hash,second.hash);
  await api('POST','/demo/approve',{hash:first.hash},409);
  await api('POST','/demo/approve',{hash:second.hash});
  const asset = path.join(path.dirname(file('gemini')),'assets/a.bin');
  assert.deepEqual(fs.readFileSync(asset),Buffer.from([255,0,2]));
  fs.writeFileSync(asset,'local changes');
  const state = await api('PATCH','/demo',{enabled:false});
  assert.equal(state.skills[0].sync.gemini.status,'conflict');
  assert.equal(fs.readFileSync(asset,'utf8'),'local changes');
});

test('single document, malformed inputs, dangerous frontmatter and invalid switches',async t=>{
  const {api} = fixture(t);
  for (const text of ['bad',md('hi').replace('demo','../demo'),md('hi').replace('description:', 'hooks: {}\ndescription:')]) {
    await api('POST','',{files:[{path:'SKILL.md',data:encode(text)}]},400);
  }
  await api('POST','',{files:[{path:'SKILL.md',data:encode(md('hi'))}]});
  await api('PATCH','/demo',{cli:{claude:'yes'}},400);
  await api('PATCH','/demo',{cli:{shell:true}},400);
  await api('DELETE','/demo/pending');
  assert.equal((await api('GET')).skills.length,0);
});
