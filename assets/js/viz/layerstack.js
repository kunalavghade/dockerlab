// The image as a 3D stack: each FROM/RUN/COPY/ADD in the Dockerfile becomes a slab. Build it,
// rebuild it (cached layers turn green), change app code or a line (that layer and everything
// above rebuild), and run a container (a thin writable layer on top). Lines and slabs are linked.
import { h, wait, escapeHtml } from '../dom.js';

const NS = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs = {}, ...kids) => {
  const el = document.createElementNS(NS, tag);
  Object.entries(attrs).forEach(([k, v]) => { if (v != null && v !== false) el.setAttribute(k, v); });
  kids.flat().forEach((k) => k != null && el.append(typeof k === 'string' ? document.createTextNode(k) : k));
  return el;
};
const U = 30;
const C30 = Math.cos(Math.PI / 6);
const iso = (x, y, z = 0) => [(x - y) * C30 * U, ((x + y) * 0.5 - z) * U];
const pts = (list) => list.map(([x, y, z]) => iso(x, y, z).map((n) => n.toFixed(1)).join(',')).join(' ');
const slab = (w, d, hgt) => [
  svg('polygon', { class: 'f-left', points: pts([[0, d, 0], [w, d, 0], [w, d, hgt], [0, d, hgt]]) }),
  svg('polygon', { class: 'f-right', points: pts([[w, 0, 0], [w, d, 0], [w, d, hgt], [w, 0, hgt]]) }),
  svg('polygon', { class: 'f-top', points: pts([[0, 0, hgt], [w, 0, hgt], [w, d, hgt], [0, d, hgt]]) }),
];

// Rough sizes so the stack looks right; real numbers come from `docker history`.
const BASE_MB = { alpine: 7.8, 'node:22-alpine': 158, 'node:22': 1100, 'python:3.13-slim': 125, 'nginx:1.27': 188, 'nginx:alpine': 48, ubuntu: 78, 'golang:1.23': 830, scratch: 0 };
const sizeOf = (inst, arg) => {
  if (inst === 'FROM') return BASE_MB[arg.split(/\s+/)[0]] ?? 80;
  if (inst === 'COPY' || inst === 'ADD') return /package|requirements|go\.mod/.test(arg) ? 0.1 : 2.4;
  if (/apk add|apt-get|pip install|npm (ci|install)|go build|yarn/.test(arg)) return /nodejs|npm/.test(arg) ? 62 : 38;
  return 0.6;
};
const LAYER_INST = new Set(['FROM', 'RUN', 'COPY', 'ADD']);
const COLORS = ['#94a3b8', '#326ce5', '#10b981', '#f59e0b', '#8b5cf6', '#ef4444', '#0ea5a4', '#d946ef'];
const HELP = {
  FROM: 'The base image: its layers become the bottom of your image. Downloaded once, shared by every image built on it.',
  RUN: 'Runs a command at build time and saves the files it changed as a new layer.',
  COPY: 'Copies files from your project into the image as a new layer. If those files change, this layer and every layer above it are rebuilt.',
  ADD: 'Like COPY, but can also fetch URLs and unpack archives. Prefer COPY.',
  WORKDIR: 'Sets the working folder. Metadata only — no files, no layer of real size.',
  ENV: 'Sets an environment variable for later steps and the container. Metadata only.',
  EXPOSE: 'Documents the port the app listens on. Metadata only — it publishes nothing.',
  CMD: 'The default command when a container starts. Metadata only.',
  ENTRYPOINT: 'The executable a container always runs. Metadata only.',
  USER: 'Which user later steps and the container run as. Metadata only.',
  ARG: 'A build-time variable. Metadata only.',
  LABEL: 'Key/value metadata on the image.',
};

const parse = (text) => text.split('\n').map((raw, line) => {
  const m = /^\s*([A-Za-z]+)\s+(.*)$/.exec(raw);
  if (!m || raw.trim().startsWith('#')) return null;
  const inst = m[1].toUpperCase();
  return { line, inst, arg: m[2].trim(), raw: raw.trim(), layer: LAYER_INST.has(inst), mb: LAYER_INST.has(inst) ? sizeOf(inst, m[2].trim()) : 0 };
}).filter(Boolean);

const fmtMB = (mb) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : mb >= 1 ? `${Math.round(mb)} MB` : `${Math.max(1, Math.round(mb * 1000))} kB`);
const paint = (text) => escapeHtml(text).split('\n').map((l) => l.replace(/^(\s*#.*)$/, '<span class="ls-c">$1</span>').replace(/^(\s*)([A-Za-z]+)(\s)/, '$1<span class="ls-k">$2</span>$3')).join('\n');

/** spec: { title, intro, dockerfile } */
export const createLayerLab = (spec) => {
  const original = spec.dockerfile.trim();
  let built = null; // [{ key, step }] from the last build
  let lastStates = []; // how each layer came out of the last build
  let srcVersion = 1;
  let container = null;
  let busy = false;

  const pre = h('pre', { class: 'ls-paint', 'aria-hidden': 'true' });
  const area = h('textarea', { class: 'ls-text', spellcheck: 'false', 'aria-label': 'Dockerfile' });
  const root = svg('svg', { class: 'ls-svg', role: 'img', 'aria-label': 'Image layers' });
  const log = h('div', { class: 'ls-log' });
  const help = h('div', { class: 'ls-help' }, 'Click a line of the Dockerfile to see its layer.');
  const total = h('span', { class: 'ls-total' });
  const btn = (label, fn, cls = '') => h('button', { type: 'button', class: `btn btn-sm ${cls}`, onclick: () => !busy && fn() }, label);

  const sync = () => { pre.innerHTML = `${paint(area.value)}\n`; pre.scrollTop = area.scrollTop; };
  const steps = () => parse(area.value);
  // A step's cache key: its own text, its parent's key, and (for COPY of app code) the source version.
  const keysOf = (list) => {
    let parent = '';
    return list.filter((s) => s.layer).map((s) => {
      const src = (s.inst === 'COPY' || s.inst === 'ADD') && !/package|requirements|go\.mod/.test(s.arg) ? `@v${srcVersion}` : '';
      parent = `${parent}|${s.raw}${src}`;
      return { step: s, key: parent };
    });
  };

  // ---------- drawing ----------
  const W = 5, D = 3.4;
  const LABEL_GAP = 34; // px between callout labels
  const draw = ({ building = -1, states = [] } = {}) => {
    const list = keysOf(steps());
    root.replaceChildren();
    let z = 0;
    const groups = [];
    const callouts = []; // { anchorY, title, sub, cls, line }
    const slabsLayer = svg('g');
    list.forEach(({ step }, i) => {
      const hgt = Math.max(0.3, Math.min(1.5, Math.log10(step.mb + 1) * 0.55 + 0.2));
      const g = svg('g', { class: `ls-slab ${states[i] || (built ? 'cached' : 'idle')} ${i === building ? 'building' : ''}`, 'data-line': step.line });
      g.append(...slab(W, D, hgt));
      g.style.setProperty('--c', COLORS[i % COLORS.length]);
      const wrap = svg('g', { transform: `translate(0, ${-z * U})`, opacity: states[i] === 'pending' ? 0.12 : 1 }, g);
      wrap.addEventListener('click', () => select(step.line));
      wrap.addEventListener('pointerenter', () => mark(step.line));
      slabsLayer.append(wrap);
      groups.push(wrap);
      callouts.push({ anchorY: iso(W, D / 2, z + hgt / 2)[1], title: `${step.inst} ${step.arg.length > 30 ? `${step.arg.slice(0, 28)}…` : step.arg}`, sub: `${fmtMB(step.mb)}${states[i] === 'cached' ? ' · CACHED' : states[i] === 'rebuilt' ? ' · rebuilt' : ''}`, cls: states[i] || '', line: step.line });
      z += hgt + 0.12;
    });
    if (container) {
      const g = svg('g', { class: 'ls-slab writable' }, ...slab(W, D, 0.3));
      slabsLayer.append(svg('g', { transform: `translate(0, ${-z * U})` }, g));
      callouts.push({ anchorY: iso(W, D / 2, z + 0.15)[1], title: `✏️ writable layer (container ${container.name})`, sub: container.files ? `${container.files} file(s) written · gone with the container` : 'empty until the container writes files', cls: 'writable', line: -1 });
      z += 0.5;
    }
    root.append(slabsLayer);
    // Callout labels in a column to the right, spaced so they never overlap, each with a leader line.
    const [edgeX] = iso(W, 0, 0);
    const labelX = edgeX + 46;
    let lastY = Infinity;
    callouts.forEach((c) => {
      const y = Math.min(c.anchorY, lastY - LABEL_GAP);
      lastY = y;
      const anchorX = iso(W, D / 2, 0)[0];
      root.append(
        svg('path', { class: `ls-leader ${c.cls}`, d: `M${anchorX + 4},${c.anchorY} L${labelX - 22},${y} L${labelX - 6},${y}` }),
        svg('circle', { class: 'ls-anchor', cx: anchorX + 4, cy: c.anchorY, r: 3 }),
        svg('text', { class: 'ls-label', x: labelX, y: y + 1 }, c.title),
        svg('text', { class: `ls-size ${c.cls}`, x: labelX, y: y + 14 }, c.sub));
    });
    const meta = steps().filter((s) => !s.layer);
    if (meta.length) {
      const [mx] = iso(0, D, 0);
      const [, my] = iso(W, D, 0);
      root.append(svg('text', { class: 'ls-meta', x: mx, y: my + 26 }, `📋 metadata only, no layer: ${meta.map((m) => m.inst).join(', ')}`));
    }
    const sum = list.reduce((s, { step }) => s + step.mb, 0);
    total.textContent = `${list.length} layers · ≈ ${fmtMB(sum)}`;
    const b = root.getBBox?.();
    if (b && b.width) root.setAttribute('viewBox', `${b.x - 20} ${b.y - 20} ${b.width + 40} ${b.height + 40}`);
    return groups;
  };

  const mark = (line) => {
    root.querySelectorAll('.ls-slab').forEach((g) => g.classList.toggle('hl', Number(g.dataset.line) === line));
    const s = steps().find((x) => x.line === line);
    help.innerHTML = s ? `<b>${escapeHtml(s.inst)}</b> — ${HELP[s.inst] || 'An instruction.'}${s.layer ? ` <span class="ls-pill">layer · ${fmtMB(s.mb)}</span>` : ' <span class="ls-pill meta">no layer</span>'}` : 'Click a line of the Dockerfile to see its layer.';
  };
  const select = (line) => {
    const lines = area.value.split('\n');
    const start = lines.slice(0, line).join('\n').length + (line ? 1 : 0);
    area.focus();
    area.setSelectionRange(start, start + (lines[line] || '').length);
    mark(line);
  };
  const cursorLine = () => area.value.slice(0, area.selectionStart).split('\n').length - 1;

  // ---------- build ----------
  const out = (html, cls = '') => { log.append(h('div', { class: cls, html })); log.scrollTop = log.scrollHeight; };
  const build = async () => {
    busy = true;
    container = null;
    log.replaceChildren();
    const list = keysOf(steps());
    const prev = new Set((built || []).map((b) => b.key));
    const states = list.map(() => 'pending');
    out('<span class="p">$</span> docker build -t myapp .');
    out(`[+] Building · ${list.length} layer steps`, 'dim');
    let broke = false;
    for (let i = 0; i < list.length; i++) {
      const { step, key } = list[i];
      const hit = !broke && prev.has(key);
      if (!hit) broke = true;
      states[i] = hit ? 'cached' : 'building';
      draw({ building: hit ? -1 : i, states });
      mark(step.line);
      out(`#${i + 2} [${i + 1}/${list.length}] ${escapeHtml(step.raw)}${hit ? ' <span class="ok">CACHED</span>' : ''}`);
      await wait(hit ? 260 : 600 + Math.min(900, step.mb * 6));
      if (!hit) { states[i] = built ? 'rebuilt' : 'fresh'; out(`#${i + 2} DONE ${(Math.min(9, step.mb / 20) + 0.2).toFixed(1)}s`, 'dim'); }
      draw({ states });
    }
    out(`<span class="ok">=> naming to docker.io/library/myapp:latest</span>`);
    const reused = states.filter((s) => s === 'cached').length;
    help.innerHTML = built ? `<b>Rebuilt.</b> ${reused} layer${reused === 1 ? '' : 's'} came from cache (green); ${list.length - reused} had to be rebuilt (orange) — everything from the first changed step upward.` : '<b>Built.</b> Every layer was created for the first time. Build again without changes and they all come from cache.';
    built = list.map(({ key, step }) => ({ key, step }));
    lastStates = states;
    busy = false;
  };

  const changeCode = () => {
    srcVersion += 1;
    help.innerHTML = '✏️ You edited your app\'s source files. The next build must redo the <code>COPY</code> of your code — and every layer above it. Put rarely-changing steps (installing dependencies) <b>before</b> copying your code.';
    out('# you changed a source file (app.js)', 'dim');
  };
  const runContainer = () => {
    if (!built) { help.innerHTML = 'Build the image first.'; return; }
    container = container ? { ...container, files: container.files + 1 } : { name: 'web', files: 0 };
    out(container.files ? '<span class="p">$</span> docker exec web sh -c "echo hi > /tmp/note"' : '<span class="p">$</span> docker run -d --name web myapp');
    help.innerHTML = container.files ? 'The new file lands in the container\'s <b>writable layer</b>. The image layers below are read-only and shared — other containers never see it.' : 'A container adds one thin <b>writable layer</b> on top of the read-only image layers. Ten containers from this image share the same layers below.';
    draw({ states: lastStates });
  };
  const reset = () => { area.value = original; built = null; container = null; srcVersion = 1; log.replaceChildren(h('div', { class: 'dim' }, 'Press docker build.')); sync(); draw(); mark(-1); };

  area.addEventListener('input', () => { sync(); draw(built ? { states: keysOf(steps()).map(({ key }) => (built.some((b) => b.key === key) ? 'cached' : 'pending')) } : {}); });
  area.addEventListener('scroll', sync);
  ['click', 'keyup'].forEach((ev) => area.addEventListener(ev, () => mark(cursorLine())));

  const el = h('section', { class: 'layer-lab' },
    h('div', { class: 'layer-lab-head' }, h('span', { class: 'scene-dot' }), h('b', {}, `🧱 ${spec.title || 'Your image, layer by layer'}`), total, h('span', { class: 'scene-tag' }, 'Interactive')),
    h('p', { class: 'layer-lab-intro', html: spec.intro || 'Each <code>FROM</code>, <code>RUN</code>, <code>COPY</code> and <code>ADD</code> adds a layer. Build, change something, build again — and watch which layers come from cache. Edit the Dockerfile freely.' }),
    h('div', { class: 'layer-lab-grid' },
      h('div', { class: 'ls-left' },
        h('div', { class: 'ls-editor' }, h('div', { class: 'ls-tab' }, '📄 Dockerfile'), h('div', { class: 'ls-code' }, pre, area)),
        help),
      h('div', { class: 'ls-right' }, h('div', { class: 'ls-stage' }, root), log)),
    h('div', { class: 'layer-lab-controls' },
      btn('▶ docker build', build, 'btn-primary'),
      btn('✏️ Change app code', changeCode),
      btn('📦 docker run / write a file', runContainer),
      btn('↺ Reset', reset)));
  queueMicrotask(reset);
  return el;
};
