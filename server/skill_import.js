import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import yaml from 'js-yaml';
import yauzl from 'yauzl';

export const LIMIT = 5 * 1024 * 1024;
export function check(ok, message = 'Invalid skill', status = 400) {
  if (!ok) throw Object.assign(new Error(message), { status });
}

function decode(data) {
  check(typeof data === 'string', 'Expected base64');
  const bytes = Buffer.from(data, 'base64');
  check(bytes.toString('base64') === data, 'Invalid base64');
  return bytes;
}

function safePath(path) {
  check(typeof path === 'string' && path.length <= 200 && path.split('/').length <= 12 &&
    path.split('/').every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9_. -]*$/.test(part) &&
      !/[ .]$/.test(part) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)), 'Unsafe file path');
}

function unzip(bytes) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true, strictFileNames: true }, (error, zip) => {
      if (error) return reject(error);
      const files = [];
      let total = 0;
      zip.on('error', reject);
      zip.on('end', () => resolve(files));
      zip.on('entry', entry => {
        const path = entry.fileName;
        const dir = path.endsWith('/');
        const type = (entry.externalFileAttributes >>> 16) & 0xf000;
        try {
          safePath(dir ? path.slice(0,-1) : path);
          check(!entry.isEncrypted() && (!type || type === (dir ? 0x4000 : 0x8000)), 'Unsupported ZIP entry');
          check((total += entry.uncompressedSize) <= LIMIT, 'Skill exceeds 5 MiB', 413);
        } catch (err) { return reject(err); }
        if (dir) return zip.readEntry();
        zip.openReadStream(entry, (err, stream) => {
          if (err) return reject(err);
          const chunks = [];
          stream.on('error', reject);
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('end', () => {
            const data = Buffer.concat(chunks);
            if (crc32(data) !== entry.crc32) return reject(new Error('CRC mismatch'));
            files.push({path, data});
            zip.readEntry();
          });
        });
      });
      if (zip.entryCount > 400) return reject(Object.assign(new Error('Too many ZIP entries'), {status:413}));
      zip.readEntry();
    });
  });
}

// Canonical order and base64 encoding make file boundaries unambiguous.
export function digest(files) {
  return createHash('sha256').update(JSON.stringify(files.map(f => [f.path, f.data]).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex');
}

export async function parseSkill({archive, files}) {
  if (archive) {
    check(!files && /\.(zip|skill)$/i.test(archive.name), 'Expected .zip or .skill');
    try { files = await unzip(decode(archive.data)); }
    catch (e) { check(false, e.status ? e.message : 'Invalid ZIP', e.status || 400); }
  } else {
    check(Array.isArray(files) && files.length > 0, 'Files required');
    check(files.length <= 200, 'Too many files', 413);
    files = files.map(f => ({path:f?.path, data:decode(f?.data)}));
  }
  check(files.length <= 200 && files.reduce((sum,f) => sum + f.data.length,0) <= LIMIT, 'Limit 200 files and 5 MiB',413);
  for (const f of files) safePath(f.path);
  const manifests = files.filter(f => /(^|\/)SKILL\.md$/i.test(f.path));
  check(manifests.length === 1, 'Expected one SKILL.md');
  const manifest = manifests[0];
  check(manifest.data.length <= 256 * 1024, 'SKILL.md exceeds 256 KiB',413);
  let markdown, meta;
  try {
    markdown = new TextDecoder('utf-8',{fatal:true}).decode(manifest.data).replace(/\r\n/g,'\n');
    const header = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(markdown);
    meta = yaml.load(header[1], {schema:yaml.FAILSAFE_SCHEMA});
    check(!Object.keys(meta).some(k => /^(hooks|mcpServers|mcp|agents)$/i.test(k)));
  } catch { check(false,'Invalid YAML frontmatter or UTF-8'); }
  const {name,description} = meta || {};
  check(typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name), 'Invalid skill name');
  safePath(name);
  check(typeof description === 'string' && description.trim() && description.length <= 1024,'Description required (max 1024 characters)');
  const prefix = manifest.path === 'SKILL.md' ? '' : name + '/';
  check(manifest.path === prefix + 'SKILL.md','Folder must match skill name');
  manifest.data = Buffer.from(markdown);
  const seen = new Set();
  const content = files.map(f => {
    check(f.path.startsWith(prefix), 'Mixed folders');
    const path = f.path.slice(prefix.length);
    check(!seen.has(path.toLowerCase()) && !/(^|\/)(hooks|mcp\.json|gemini-extension\.json|plugin\.json)(\/|$)/i.test(path), 'Duplicate or unsupported path');
    seen.add(path.toLowerCase());
    return {path,data:f.data.toString('base64'),size:f.data.length};
  });
  for (const path of seen) check(![...seen].some(other => other.startsWith(path + '/')), 'File and folder collision');
  const warnings = Object.keys(meta).filter(k => !['name','description'].includes(k)).map(k => 'CLI support varies for ' + k);
  return {name, version:{hash:digest(content),description,markdown,content,warnings,createdAt:Date.now(),approvedAt:null}};
}
