#!/usr/bin/env node
'use strict';
// driftcheck - lint agent instruction files (AGENTS.md, CLAUDE.md, ...)
// against the actual repository: dead paths, dead commands, risky size.
const fs = require('fs');
const path = require('path');
const VERSION = '0.1.4';

const BASENAMES = new Set(['AGENTS.md','CLAUDE.md','GEMINI.md','.cursorrules','.windsurfrules','.clinerules','.roorules']);
const RULE_DIRS = new Set(['.clinerules', '.roorules']);
const SKIP_DIRS = new Set(['node_modules','.git','.hg','.svn','dist','build','out','vendor','.next','.venv','venv','target','coverage','__pycache__']);
const PATH_EXTS = new Set(('js mjs cjs ts tsx jsx mts cts py pyi rb go rs java kt kts swift c h cc cpp hpp cs php pl r jl lua sh bash zsh ps1 bat cmd md mdx markdown rst txt json jsonc yaml yml toml ini cfg conf xml html css scss sql graphql gql proto env example lock gradle svg png jpg pdf csv tsv ipynb').split(' '));
const PATH_NAMES = new Set(['makefile','gnumakefile','dockerfile','justfile','rakefile','gemfile','pipfile','procfile','cmakelists.txt','license','readme','contributing','changelog']);
const SHELL_LANGS = new Set(['','sh','bash','shell','zsh','console','terminal','shellscript']);
const SIZE_LIMITS = { 'AGENTS.md': 32768, 'CLAUDE.md': 40960 };
const SIZE_DEFAULT = 32768;

function lineOf(text, idx) { let n = 1; for (let i = 0; i < idx && i < text.length; i++) if (text[i] === '\n') n++; return n; }
function stripHtmlComments(md) { return md.replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, ' ')); }
function extractBlocks(md) {
  const out = []; const re = /```([^\n`]*)\n([\s\S]*?)```/g; let m;
  while ((m = re.exec(md)) !== null) {
    const nl = m[0].indexOf('\n');
    out.push({ lang: (m[1] || '').trim().toLowerCase(), body: m[2], start: m.index, bodyStart: m.index + nl + 1, end: m.index + m[0].length });
  }
  return out;
}
function maskRanges(text, ranges) {
  const c = text.split('');
  for (const r of ranges) for (let i = r[0]; i < r[1] && i < c.length; i++) if (c[i] !== '\n') c[i] = ' ';
  return c.join('');
}
function cleanToken(tok) {
  let t = tok.trim().replace(/^['"]+|['"]+$/g, '').replace(/[;,)]+$/, '').replace(/^\(+/, '');
  t = t.replace(/:\d+(:\d+)?$/, '').replace(/#.*$/, '').replace(/\?.*$/, '');
  while (t.length > 1 && t.endsWith('.') && !t.endsWith('..')) t = t.slice(0, -1);
  return t;
}

function looksLikePath(tok) {
  if (!tok || tok.length > 300 || tok.indexOf(' ') !== -1) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) return false;
  if (/^[a-z0-9._%+-]+@/i.test(tok)) return false;
  if ('$~-<'.indexOf(tok[0]) !== -1) return false;
  if (tok.indexOf('${') !== -1 || tok.indexOf('`') !== -1 || tok.indexOf('$(') !== -1) return false;
  if (/^\d+(\.\d+)*$/.test(tok) || /^\*+$/.test(tok)) return false;
  const firstSeg = tok.split('/')[0];
  if (firstSeg.indexOf('.') > 0 && /^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,}$/.test(firstSeg)) return false; // domain
  const base = tok.split('/').pop().toLowerCase();
  if (tok.indexOf('/') !== -1) {
    if (base === '' || base === '.' || base === '..') return true;
    if (base.indexOf('.') > 0 || tok.indexOf('*') !== -1) return true;
    return tok.split('/').length > 2;
  }
  if (PATH_NAMES.has(base)) return true;
  const dot = base.lastIndexOf('.');
  return dot > 0 && PATH_EXTS.has(base.slice(dot + 1));
}
function isAmbiguousRepoRef(tok) {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(tok) &&
    tok.indexOf('.') === -1 && tok.split('/').length === 2;
}
function globToRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') { if (glob[i + 1] === '*') { out += '.*'; i++; } else out += '[^/]*'; }
    else if (c === '?') out += '[^/]';
    else if ('.+^${}()|[]\\'.indexOf(c) !== -1) out += '\\' + c;
    else out += c;
  }
  return new RegExp('^' + out + '$');
}
function listAllFiles(root, limit) {
  const out = []; const stack = [root];
  while (stack.length && out.length < limit) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name) && ent.name[0] !== '.') stack.push(full); }
      else if (ent.isFile()) out.push(full);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function makeRepo(root) {
  const cache = {};
  const readIf = p => { try { return fs.readFileSync(p, 'utf8'); } catch (e) { return null; } };
  return {
    root,
    packageJson() {
      if (!('pkg' in cache)) { const r = readIf(path.join(root, 'package.json')); cache.pkg = r ? safeJson(r) : null; }
      return cache.pkg;
    },
    targetsFile(names) {
      for (const n of names) { const r = readIf(path.join(root, n)); if (r) return r; }
      return null;
    },
    exists(rel) {
      return this.existsFrom(root, rel);
    },
    existsFrom(baseDir, rel) {
      if (!rel || rel[0] === '/') return true;
      const rootR = path.resolve(root);
      const cands = [path.resolve(baseDir, rel), path.resolve(root, rel)];
      for (const p of cands) {
        if (p !== rootR && p.indexOf(rootR + path.sep) !== 0) continue;
        if (fs.existsSync(p)) return true;
      }
      return false;
    },
    globHasMatch(rel) {
      if (!this._all) this._all = listAllFiles(root, 20000).map(f => path.relative(root, f).split(path.sep).join('/'));
      let g = rel.replace(/^\.\//, '');
      if (g.indexOf('/') === -1) g = '**/' + g;
      const rx = globToRegex(g);
      return this._all.some(f => rx.test(f));
    }
  };
}
function safeJson(raw) { try { return JSON.parse(raw); } catch (e) { return null; } }

function makeTargets(content) {
  const t = new Set(); const re = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)\s*:(?!=)/gm; let m;
  while ((m = re.exec(content)) !== null) if (m[1].indexOf('%') === -1) t.add(m[1]);
  return t;
}
function justRecipes(content) {
  const t = new Set(); const re = /^([A-Za-z0-9_][A-Za-z0-9_-]*)\s*(:=|[^:=]*)$/gm; let m;
  while ((m = re.exec(content)) !== null) { const line = m[0]; if (/^\S+\s*:/.test(line) && line.indexOf(':=') === -1) t.add(m[1]); }
  return t;
}
function pkgBins(pkg) {
  const b = new Set();
  if (pkg && pkg.scripts) for (const s of Object.keys(pkg.scripts)) {
    b.add('npm run ' + s); b.add('pnpm run ' + s); b.add('yarn run ' + s); b.add('yarn ' + s);
  }
  if (pkg && pkg.bin) for (const k of Object.keys(pkg.bin)) b.add(k);
  if (pkg && pkg.name) b.add(pkg.name);
  return b;
}
const COMMON = new Set(['test','build','lint','dev','start','install','run','check','format','fmt','ci','clean','watch','deploy','docs','serve','bench','typecheck','coverage','git','node','python','python3']);
const CONFIG_FILES = ['package.json','Makefile','makefile','GNUmakefile','justfile','Justfile','.justfile','pyproject.toml','requirements.txt','setup.py','Cargo.toml','go.mod','Gemfile','composer.json','deno.json','tox.ini'];
function collectConfigs(root) {
  const found = [];
  const walk = (dir, depth) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { if (depth < 3 && !SKIP_DIRS.has(ent.name)) walk(full, depth + 1); }
      else if (ent.isFile() && CONFIG_FILES.indexOf(ent.name) !== -1) {
        found.push(full);
        if (found.length >= 200) return;
      }
    }
  };
  walk(root, 0);
  return found;
}
function knownCommands(root) {
  const k = new Set(COMMON);
  for (const cfg of collectConfigs(root)) {
    const base = path.basename(cfg);
    let raw; try { raw = fs.readFileSync(cfg, 'utf8'); } catch (e) { continue; }
    if (base === 'package.json') {
      k.add('npm'); k.add('npx'); k.add('yarn'); k.add('pnpm');
      const pkg = safeJson(raw); if (pkg) for (const c of pkgBins(pkg)) k.add(c);
    } else if (/^[Mm]akefile$|^GNUmakefile$/.test(base)) {
      k.add('make'); for (const t of makeTargets(raw)) k.add('make ' + t);
    } else if (/justfile$/i.test(base)) {
      k.add('just'); for (const t of justRecipes(raw)) k.add('just ' + t);
    } else if (base === 'pyproject.toml') { for (const c of ['pytest','poetry','pdm','hatch','uv','ruff','mypy','python','pip']) k.add(c); }
    else if (base === 'requirements.txt') { k.add('pip'); k.add('pytest'); }
    else if (base === 'setup.py') { k.add('pytest'); k.add('python'); }
    else if (base === 'Cargo.toml') k.add('cargo');
    else if (base === 'go.mod') k.add('go');
    else if (base === 'Gemfile') { k.add('bundle'); k.add('rake'); }
    else if (base === 'composer.json') k.add('composer');
    else if (base === 'deno.json') k.add('deno');
    else if (base === 'tox.ini') k.add('tox');
  }
  return k;
}

// ---------- checks ----------
const OUTPUT_DIRS = new Set(['target','dist','build','out','.next','node_modules','coverage','.turbo','.output']);
const STALE_MARK = /\b(deleted|removed|replaced|no longer|never re-add|dropped)\b/i;
// Indented tree listings: a child path is resolved against the nearest
// less-indented path above it (e.g. `src/HIR/` nested under `packages/x/`).
function treeBases(md) {
  const bases = new Map(); const stack = [];
  md.split('\n').forEach((line, i) => {
    const m = line.match(/^(\s*)(?:[-*]|\d+\.)\s+`([^`]+)`/);
    if (!m) return;
    const indent = m[1].length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (stack.length) bases.set(i + 1, [stack[stack.length - 1].resolved]);
    const tok = cleanToken(m[2]);
    if (looksLikePath(tok) && tok.indexOf('<') === -1 && tok.indexOf('*') === -1) {
      const rel = tok.replace(/^\.\//, '').replace(/\/+$/, '');
      stack.push({ indent, resolved: (stack.length ? stack[stack.length - 1].resolved.replace(/\/$/, '') + '/' : '') + rel });
    }
  });
  return bases;
}
function checkPaths(md, blocks, filePath, fileDir, repo) {
  const issues = [];
  const masked = maskRanges(md, blocks.map(b => [b.start, b.end]));
  const mdLines = md.split('\n');
  const bases = treeBases(md);
  const seen = new Set();
  const consider = (raw, idx, source) => {
    const tok = cleanToken(raw);
    if (!looksLikePath(tok) || isAmbiguousRepoRef(tok)) return;
    if (tok.indexOf('<') !== -1 || tok.indexOf('>') !== -1) return;          // placeholder
    if (tok.indexOf('[') !== -1 || tok.indexOf(']') !== -1) return;          // markdown link artifact
    if (tok[0] === '@') return;                                              // npm scope / path alias
    if (tok.indexOf('../') === 0) return;                                    // sibling checkout reference
    if (tok[0] === '.' && tok.indexOf('/') === -1) return;                   // extension suffix
    if (!/[A-Za-z0-9]/.test(tok)) return;                                    // punctuation only
    if (/^([a-z]{2,12}\/){2,}[a-z]{2,12}\/?$/.test(tok)) return;            // slash enumeration
    const rel = tok.replace(/^\.\//, '').replace(/\/+$/, '');
    if (OUTPUT_DIRS.has(rel.split('/')[0]) && tok.indexOf('*') === -1) return; // build output
    if (seen.has(tok)) return;
    const ln = lineOf(md, idx);
    const srcLine = (mdLines[ln - 1] || '').toLowerCase();
    if (STALE_MARK.test(srcLine)) return;                                    // marked deleted/removed/replaced
    seen.add(tok);
    let ok;
    if (tok.indexOf('*') !== -1 || tok.indexOf('?') !== -1) ok = repo.globHasMatch(rel);
    else {
      ok = repo.existsFrom(fileDir, rel);
      const extra = bases.get(ln);
      if (!ok && extra) ok = extra.some(b => repo.existsFrom(fileDir, b.replace(/\/$/, '') + '/' + rel));
    }
    if (!ok) {
      let severity = 'error';
      if (tok.indexOf('/') === -1) severity = 'warning';                     // bare filename
      if (/\b(do not|don't|never|avoid|instead of)\b/.test(srcLine)) severity = 'info'; // anti-example
      issues.push({ rule: 'dead-path', severity, file: filePath, line: ln, token: tok,
        message: 'path not found in repo: ' + tok + (source === 'code' ? ' (in fenced code block)' : '') +
          (severity === 'info' ? ' (mentioned as something to avoid)' : '') });
    }
  };
  // inline code
  { const re = /`([^`\n]+)`/g; let m;
    while ((m = re.exec(masked)) !== null) {
      for (const part of m[1].split(/\s+/)) consider(part, m.index, 'inline');
    } }
  // plain text tokens with slashes (skip lines that are mostly prose URLs)
  { const re = /(?:^|[\s("'])((?:\.{0,2}\/)?[A-Za-z0-9_@+][A-Za-z0-9_@+.,*?\/-]*\/[A-Za-z0-9_@+.,*?\/-]+)/gm; let m;
    while ((m = re.exec(masked)) !== null) consider(m[1], m.index, 'text'); }
  // fenced code blocks: path-like tokens outside shell blocks
  for (const b of blocks) {
    if (SHELL_LANGS.has(b.lang)) continue;
    if (!/^(json|yaml|yml|toml|ini|text|txt|tree|)$/.test(b.lang)) continue;
    const re = /([A-Za-z0-9_@+.,*?\/-]*\/[A-Za-z0-9_@+.,*?\/-]+)/g; let m;
    while ((m = re.exec(b.body)) !== null) consider(m[1], b.bodyStart + m.index, 'code');
  }
  return issues;
}

function checkCommands(md, blocks, filePath, known) {
  const issues = []; const seen = new Set();
  for (const b of blocks) {
    if (!SHELL_LANGS.has(b.lang)) continue;
    for (const rawLine of b.body.split('\n')) {
      let line = rawLine.trim();
      if (!line || line[0] === '#') continue;
      line = line.replace(/^\$\s+/, '').replace(/^>\s+/, '');
      if (!line || line[0] === '#') continue;
      if (/^[│├└─|+*]/.test(line)) continue;                 // tree art
      if (/:$/.test(line) && line.indexOf(' ') !== -1) continue; // prose label
      if (/^(export|cd|echo|set|alias|source|\.|if|for|while|exit|return)\b/.test(line)) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) continue; // assignment
      const words = line.split(/\s+/);
      let i = 0;
      while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++; // env prefix
      const sudo = words[i] === 'sudo'; if (sudo) i++;
      const cmd = words[i]; if (!cmd || cmd.indexOf('/') !== -1 || cmd.indexOf('.') !== -1) continue;
      if (!/^[a-z0-9]/.test(cmd)) continue;                                  // prose, placeholders, output
      const sub = words[i + 1] && !/^[|-]/.test(words[i + 1]) ? words[i + 1] : null;
      const subClean = sub ? sub.replace(/[^A-Za-z0-9_:@.-].*$/, '') : null;
      let twoWord = subClean ? cmd + ' ' + subClean : cmd;
      if ((cmd === 'npm' || cmd === 'yarn' || cmd === 'pnpm') && sub === 'run' && words[i + 2])
        twoWord = cmd + ' run ' + words[i + 2].replace(/[^A-Za-z0-9_:@.-].*$/, '');
      if (seen.has(twoWord)) continue; seen.add(twoWord);
      let ok;
      if ((cmd === 'make' || cmd === 'just') && subClean) ok = known.has(twoWord);
      else if (twoWord.indexOf(' run ') !== -1) ok = known.has(twoWord);
      else ok = known.has(twoWord) || known.has(cmd);
      if (!ok) issues.push({ rule: 'unknown-command', severity: 'warning', file: filePath,
        line: lineOf(md, b.bodyStart) + rawLineOffset(b.body, rawLine),
        token: twoWord,
        message: 'cannot verify command `' + twoWord + '` against package.json scripts, Makefile/justfile targets, or detected tooling' });
    }
  }
  return issues;
}
function rawLineOffset(body, line) { const i = body.split('\n').indexOf(line); return i === -1 ? 0 : i; }

function checkSize(content, filePath) {
  const bytes = Buffer.byteLength(content, 'utf8');
  const limit = SIZE_LIMITS[path.basename(filePath)] || SIZE_DEFAULT;
  if (bytes > limit) return [{ rule: 'oversize', severity: 'warning', file: filePath, line: 1,
    token: bytes + ' bytes',
    message: 'file is ' + (bytes / 1024).toFixed(1) + ' KB; agents may truncate instruction files around ' + Math.round(limit / 1024) + ' KB, dropping the tail' }];
  return [];
}
function checkDupes(md, blocks, filePath) {
  const issues = []; const seen = new Map();
  const masked = maskRanges(md, blocks.map(b => [b.start, b.end]));
  const lines = masked.split('\n');
  lines.forEach((raw, i) => {
    const t = raw.trim().replace(/^[-*#>\d.)\s]+/, '').replace(/\s+/g, ' ').toLowerCase();
    if (t.length < 40) return;
    if (seen.has(t)) issues.push({ rule: 'duplicate', severity: 'info', file: filePath, line: i + 1,
      token: t.slice(0, 60), message: 'duplicate of line ' + seen.get(t) + ' (wasted context tokens)' });
    else seen.set(t, i + 1);
  });
  return issues;
}
function findFiles(root) {
  const found = [];
  const walk = dir => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(full);
      } else if (ent.isFile() &&
        (BASENAMES.has(ent.name) ||
          (ent.name.endsWith('.md') && RULE_DIRS.has(path.basename(dir))))) found.push(full);
    }
  };
  walk(root);
  return found.sort();
}

function reportText(results) {
  let errs = 0, warns = 0;
  for (const r of results) {
    for (const i of r.issues) {
      if (i.severity === 'error') errs++; else if (i.severity === 'warning') warns++;
      const tag = i.severity.toUpperCase().padEnd(7);
      console.log(r.file + ':' + i.line + '  ' + tag + ' [' + i.rule + '] ' + i.message);
    }
  }
  const files = results.length;
  if (errs === 0 && warns === 0) console.log('driftcheck: ' + files + ' file(s) clean');
  else console.log('driftcheck: ' + errs + ' error(s), ' + warns + ' warning(s) in ' + files + ' file(s)');
  return errs > 0 ? 1 : 0;
}
function reportJson(results) {
  console.log(JSON.stringify({ version: VERSION, files: results.map(r => ({ file: r.file, issues: r.issues })) }, null, 2));
  return results.some(r => r.issues.some(i => i.severity === 'error')) ? 1 : 0;
}

function main(argv) {
  const args = argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('driftcheck ' + VERSION + ' - check agent instruction files against the repo\n' +
      'usage: driftcheck [path] [--json]\n' +
      '  path   repo root or instruction file (default: current directory)\n' +
      '  exit   1 if any error-severity issue, else 0');
    return 0;
  }
  if (args.includes('--version')) { console.log(VERSION); return 0; }
  const json = args.includes('--json');
  const target = args.find(a => a[0] !== '-') || '.';
  const stat = fs.statSync(target, { throwIfNoEntry: false });
  if (!stat) { console.error('driftcheck: no such path: ' + target); return 2; }
  let files, root;
  if (stat.isDirectory()) { root = path.resolve(target); files = findFiles(root); }
  else { files = [path.resolve(target)]; root = path.dirname(path.resolve(target)); }
  if (files.length === 0) {
    console.log('driftcheck: no AGENTS.md / CLAUDE.md / GEMINI.md / .cursorrules / .windsurfrules / .clinerules / .roorules found under ' + root + ' - nothing to check, skipping');
    return 0;
  }
  const repo = makeRepo(root);
  const known = knownCommands(root);
  const results = [];
  for (const f of files) {
    const raw = fs.readFileSync(f, 'utf8');
    const md = stripHtmlComments(raw);
    const blocks = extractBlocks(md);
    const issues = []
      .concat(checkSize(raw, f))
      .concat(checkPaths(md, blocks, f, path.dirname(f), repo))
      .concat(checkCommands(md, blocks, f, known))
      .concat(checkDupes(md, blocks, f));
    issues.sort((a, b) => a.line - b.line);
    results.push({ file: path.relative(process.cwd(), f) || f, issues });
  }
  return json ? reportJson(results) : reportText(results);
}
process.exit(main(process.argv));
