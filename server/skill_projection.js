import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { check, digest, LIMIT } from './skill_import.js';

export const clis = ['claude','gemini','codex'];
const marker = '.orchedev-managed';
const stat = file => fs.lstatSync(file, {throwIfNoEntry:false});

export function target(home, cli, name) {
  return path.join(home, '.' + cli, 'skills', name);
}

// Never traverse links or accept files added by another owner, even on uninstall.
function matches(root, receipt) {
  if (!receipt) return false;
  let remaining = LIMIT;
  const files = [];
  function walk(dir, prefix) {
    const entries = fs.readdirSync(dir);
    check(entries.length > 0 && entries.length <= 201 && prefix.length <= 201);
    for (const entry of entries) {
      const file = path.join(dir,entry);
      const s = stat(file);
      if (s.isDirectory()) {
        walk(file, prefix + entry + '/');
      } else {
        check(s.isFile() && s.nlink === 1);
        if (!prefix && entry === marker) {
          check(s.size === 36 && fs.readFileSync(file,'utf8') === receipt.id);
        } else {
          check((remaining -= s.size) >= 0 && files.length < 200);
          files.push({path:prefix + entry,data:fs.readFileSync(file,'base64')});
        }
      }
    }
  }
  try {
    if (!stat(root)?.isDirectory() || !stat(path.join(root,marker))) return false;
    walk(root,'');
    return digest(files) === receipt.hash;
  } catch { return false; }
}

function safeParents(home,cli) {
  for (const part of ['.' + cli, '.' + cli + '/skills']) {
    const s = stat(path.join(home,part));
    if (s && !s.isDirectory()) return false;
  }
  return true;
}

export function project(home, skill, cli, apply) {
  const {name,active,receipts} = skill;
  const dest = target(home,cli,name);
  const desired = skill.enabled && skill.cli[cli] && active;
  const receipt = receipts[cli];
  const conflict = {status:'conflict', message:'Existing personal, edited or linked skill preserved.'};
  const off = {status:active ? 'disabled' : 'pending',message:''};
  const synced = {status:'synced',message:''};
  try {
    if (!safeParents(home,cli)) return conflict;
    const exists = !!stat(dest);
    if (exists && !matches(dest,receipt)) return conflict;
    const shared = path.join(home,'.agents');
    const shadow = desired && (stat(shared)?.isSymbolicLink() ||
      stat(path.join(shared,'skills'))?.isSymbolicLink() || stat(path.join(shared,'skills',name)));
    if (exists && desired && !shadow && receipt.hash === active.hash) return synced;
    if (!exists && (!desired || shadow)) {
      if (apply) delete receipts[cli];
      return shadow ? conflict : off;
    }
    if (!apply) return shadow ? conflict : {status:'pending',message:'Retry sync to apply changes.'};
    const parent = path.dirname(dest);
    fs.mkdirSync(parent,{recursive:true,mode:0o700});
    const staging = fs.mkdtempSync(path.join(parent,'.orchedev-'));
    const old = path.join(staging,'old');
    const next = path.join(staging,'next');
    const id = randomUUID();
    try {
      if (desired && !shadow) {
        check(active.approvedAt && digest(active.content) === active.hash);
        fs.mkdirSync(next);
        for (const {path:relative,data} of active.content) {
          const file = path.join(next,relative);
          fs.mkdirSync(path.dirname(file),{recursive:true});
          fs.writeFileSync(file,data,{encoding:'base64',flag:'wx',mode:0o600});
        }
        fs.writeFileSync(path.join(next,marker),id);
      }
      if (exists) {
        fs.renameSync(dest,old);
        if (!matches(old,receipt)) {
          fs.renameSync(old,dest);
          return conflict;
        }
      }
      if (desired && !shadow) {
        check(!stat(dest));
        fs.renameSync(next,dest);
        receipts[cli] = {id,hash:active.hash};
      } else delete receipts[cli];
      if (exists) fs.rmSync(old,{recursive:true});
      return shadow ? conflict : desired ? synced : off;
    } catch (e) {
      if (stat(old) && !stat(dest)) fs.renameSync(old,dest);
      throw e;
    } finally {
      fs.rmSync(next,{recursive:true,force:true});
      if (!stat(old)) fs.rmdirSync(staging);
    }
  } catch {
    return {status:'error',message:'Cannot sync managed copy. Check directory permissions and retry.'};
  }
}
