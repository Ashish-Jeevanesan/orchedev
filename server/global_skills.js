import path from 'node:path';
import { check, parseSkill } from './skill_import.js';
import { clis, project, target } from './skill_projection.js';

const versions = ['pending','active','previous'];
function visible(version) {
  if (!version) return null;
  const {content,...meta} = version;
  return {...meta, files:content.map(({path,size}) => ({path,size}))};
}

export class GlobalSkills {
  constructor(server) {
    this.server = server;
    this.home = server.homeDir;
    this.db = server.store.db;
    this.db.exec('CREATE TABLE IF NOT EXISTS global_skills(name TEXT PRIMARY KEY, record TEXT NOT NULL)');
    this.restarting = new Set();
    this.errors = new Map();
    this.reconcile();
  }

  rows() {
    return this.db.prepare('SELECT record FROM global_skills ORDER BY name').all().map(row => JSON.parse(row.record));
  }

  save(skill) {
    this.db.prepare('INSERT OR REPLACE INTO global_skills VALUES (?,?)').run(skill.name,JSON.stringify(skill));
  }

  reconcile(cleanup = false) {
    for (const skill of this.rows()) {
      const before = JSON.stringify(skill);
      if (cleanup) skill.enabled = false;
      for (const cli of clis) {
        const key = skill.name + '/' + cli;
        const result = project(this.home,skill,cli,true);
        if (result.status === 'error') this.errors.set(key,result);
        else this.errors.delete(key);
      }
      if (JSON.stringify(skill) !== before) this.save(skill);
    }
  }

  // Capture exactly which copies were available when the process started.
  signature(cli, rows = this.rows()) {
    return JSON.stringify(rows.filter(s => s.receipts[cli]).map(s => [s.name,s.receipts[cli].id]));
  }

  launch(cli) {
    if (!clis.includes(cli)) return;
    this.reconcile();
    return this.signature(cli);
  }

  trusted(id,name,source) {
    const term = this.server.terminalManager.terminals.get(id);
    const skill = this.rows().find(s => s.name === name);
    return !!(term && skill?.active?.approvedAt && source === target(this.home,'gemini',name) + path.sep + 'SKILL.md' &&
      term.skillSignature === this.signature('gemini') && project(this.home,skill,'gemini',false).status === 'synced');
  }

  sessions(rows) {
    const {terminalManager:tm,activity} = this.server;
    const sessions = [];
    for (const [id,term] of tm.terminals) {
      const {integration:cli,status} = tm.getStatus(id);
      if (!clis.includes(cli) || status !== 'RUNNING') continue;
      const stale = term.skillSignature !== this.signature(cli,rows);
      const quietSince = Math.max(term.startTime,term.lastUserInputAt || 0,term.lastInjectAt || 0);
      const idle = !this.server._geminiModeSwitching.has(id) && !!activity && !!term.lastOutputAt && (!term.geminiTitleState || term.geminiTitleState === 'ready') && !this.restarting.has(id) && Date.now() - quietSince >= 1500 &&
        tm.isIdle(id,1000) && this.server._geminiTerminalIsIdle(id);
      sessions.push({id,cli,stale,idle});
    }
    return sessions;
  }

  snapshot() {
    const rows = this.rows();
    const conflicts = [];
    const skills = rows.map(skill => {
      const {name,enabled,cli} = skill;
      const sync = {};
      for (const key of clis) {
        sync[key] = project(this.home,skill,key,false);
        if (sync[key].status === 'pending') sync[key] = this.errors.get(name + '/' + key) || sync[key];
        if (sync[key].status === 'conflict') conflicts.push({name,cli:key,message:sync[key].message});
      }
      return {name,enabled,cli,sync,...Object.fromEntries(versions.map(k => [k,visible(skill[k])]))};
    });
    return {skills,conflicts,sessions:this.sessions(rows)};
  }

  async restart(ids) {
    check(Array.isArray(ids) && ids.length <= 100 && ids.every(id => typeof id === 'string'),'Select terminal ids');
    const restarted = [], skipped = [];
    const tm = this.server.terminalManager;
    for (const id of new Set(ids)) {
      if (!this.sessions(this.rows()).some(s => s.id === id && s.idle && s.stale)) {
        skipped.push(id);
        continue;
      }
      this.restarting.add(id);
      try {
        const {cols,rows,cwd} = tm.getStatus(id);
        this.server._releaseAgentPeer(id,'User requested skills restart');
        this.server._recordSessionPairing();
        await tm.restartTerminal(id,{cols,rows,cwd});
        this.server._recordSessionPairing();
        this.server._scheduleWorkspaceAutoSave();
        this.server.broadcastEvent('terminal_status',tm.getAllStatuses());
        restarted.push(id);
      } catch { skipped.push(id); }
      finally { this.restarting.delete(id); }
    }
    return {restarted,skipped};
  }

  async mutate(method,route,body) {
    if (method === 'POST' && route === '/restart-idle') return this.restart(body.ids);
    if (method === 'POST' && route === '/reconcile') return {};
    if (method === 'POST' && !route) {
      const {name,version} = await parseSkill(body);
      const skill = this.rows().find(s => s.name === name) || {
        name, enabled:true, cli:{claude:true,gemini:true,codex:true},receipts:{}
      };
      skill.pending = version;
      this.save(skill);
      return {staged:name};
    }
    const match = /^\/([a-z0-9-]+)(?:\/(approve|rollback|pending))?$/.exec(route);
    const skill = match && this.rows().find(s => s.name === match[1]);
    check(skill,'Skill not found',404);
    const action = match[2];
    if (method === 'POST' && ['approve','rollback'].includes(action)) {
      const key = action === 'approve' ? 'pending' : 'previous';
      const next = skill[key];
      check(next && next.hash === body.hash,'Version changed. Refresh and review again.',409);
      next.approvedAt = Date.now();
      skill.previous = skill.active || null;
      skill.active = next;
      if (key === 'pending') skill.pending = null;
    } else if (method === 'PATCH' && !action) {
      check('enabled' in body || 'cli' in body,'Missing switch');
      if ('enabled' in body) {
        check(typeof body.enabled === 'boolean','Expected boolean');
        skill.enabled = body.enabled;
      }
      if ('cli' in body) {
        check(body.cli && typeof body.cli === 'object' && !Array.isArray(body.cli),'Invalid CLI switches');
        for (const [cli,value] of Object.entries(body.cli)) {
          check(clis.includes(cli) && typeof value === 'boolean','Invalid CLI switch');
          skill.cli[cli] = value;
        }
      }
    } else if (method === 'DELETE' && (!action || action === 'pending')) {
      skill.pending = null;
      if (!action || !skill.active) {
        skill.enabled = false;
        for (const cli of clis) {
          const sync = project(this.home,skill,cli,true);
          check(sync.status !== 'error',sync.message,500);
        }
        this.db.prepare('DELETE FROM global_skills WHERE name=?').run(skill.name);
        return {};
      }
    } else check(false,'Unknown operation',404);
    this.save(skill);
    return {};
  }

  async handle(req,res,route) {
    const server = this.server;
    try {
      let extra = {};
      if (req.method !== 'GET') {
        req.setEncoding('utf8');
        const raw = await server._readBody(req,res,8 * 1024 * 1024);
        const body = JSON.parse(raw || '{}');
        check(body && typeof body === 'object' && !Array.isArray(body),'Expected JSON object');
        extra = await this.mutate(req.method,route,body);
        this.reconcile();
        server.broadcastEvent('skills_changed',{});
      } else check(!route || route === '/conflicts','Unknown operation',404);
      server._json(res,200,{...this.snapshot(),...extra});
    } catch (e) {
      if (e.message === 'Payload Too Large' || res.headersSent) return;
      const status = e.status || (e instanceof SyntaxError ? 400 : 500);
      server._json(res,status,{
        error: status === 500 ? 'Skill storage failure' : e instanceof SyntaxError ? 'Invalid JSON' : e.message,
        code: ({400:'INVALID',404:'NOT_FOUND',409:'VERSION_CHANGED',413:'TOO_LARGE'})[status] || 'STORAGE'
      });
    }
  }
}
