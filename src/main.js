import {
  Plugin, ItemView, PluginSettingTab, Setting, TFile, Notice, debounce, MarkdownView, setIcon, moment,
} from 'obsidian';
import { EditorView } from '@codemirror/view';
import { extractSentences, sentenceAtCursor, cleanText, wordCount, planLink, nextFootnoteNumber, footnoteAppend, trailingSpace } from './sentences.js';
// Bundled by build.mjs (see the inline-assets plugin there).
import WORKER_SRC from 'inline:worker';
import ORT_MJS from 'inline:ort-mjs';
import ORT_WASM_BR from 'inline:ort-wasm-br'; // brotli-compressed; the worker unpacks it

const VIEW_TYPE = 'deja-vu-view';
// Bump when sentence extraction changes. An index from an older version is
// still loaded (vectors for unchanged sentences are reused), but every note is
// re-read, so only sentences whose cleaned text changed get re-embedded.
const INDEX_VERSION = 2;

const DEFAULTS = {
  model: 'Xenova/all-MiniLM-L6-v2',
  minWords: 4,
  maxResults: 20,
  minScore: 0.35,
  contextSentences: 1,
  includeCurrentNote: false,
  excludeFolders: '',
};

// ---------------------------------------------------------------- embedder

class Embedder {
  constructor(plugin) {
    this.plugin = plugin;
    this.worker = null;
    this.ready = null;
    this.dims = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.queue = [];
    this.busy = false;
  }

  async start() {
    if (this.ready) return this.ready;
    this.ready = (async () => {
      // Copy the compressed WASM each start: the buffer is transferred to the worker.
      const wasmBr = ORT_WASM_BR.slice().buffer;
      this.urls = [
        URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' })),
        URL.createObjectURL(new Blob([ORT_MJS], { type: 'text/javascript' })),
      ];
      const [workerUrl, mjsUrl] = this.urls;
      this.worker = new Worker(workerUrl, { type: 'module' });
      await new Promise((resolve, reject) => {
        this.worker.onmessage = (e) => {
          const m = e.data;
          if (m.type === 'ready') { this.dims = m.dims; resolve(); }
          else if (m.type === 'timing') console.debug(`Deja Vu: unpacked ONNX Runtime in ${m.unpackMs} ms`);
          else if (m.type === 'progress') this.plugin.setStatus(`downloading model ${Math.round((100 * m.loaded) / (m.total || 1))}%`);
          else if (m.type === 'error' && !m.id) reject(new Error(m.message));
          else this.onMessage(m);
        };
        this.worker.onerror = (e) => { e.preventDefault?.(); reject(new Error(`worker: ${e.message || 'failed to start'} (${e.filename || ''}:${e.lineno || ''})`)); };
        this.worker.postMessage({ type: 'init', model: this.plugin.settings.model, mjsUrl, wasmBr }, [wasmBr]);
      });
      this.worker.onmessage = (e) => this.onMessage(e.data);
    })();
    try {
      await this.ready;
    } catch (e) {
      this.ready = null;
      throw e;
    }
    return this.ready;
  }

  onMessage(m) {
    const p = this.pending.get(m.id);
    if (!p) return;
    this.pending.delete(m.id);
    this.busy = false;
    if (m.type === 'error') p.reject(new Error(m.message));
    else {
      const vecs = [];
      for (let i = 0; i < m.data.length / m.dims; i++) vecs.push(m.data.subarray(i * m.dims, (i + 1) * m.dims));
      p.resolve(vecs);
    }
    this.pump();
  }

  // priority requests (live queries) jump the indexing queue
  embed(texts, priority = false) {
    return new Promise((resolve, reject) => {
      const job = { id: this.nextId++, texts, resolve, reject };
      if (priority) {
        this.queue = this.queue.filter((j) => {
          if (j.priority) { j.resolve(null); return false; }
          return true;
        });
        job.priority = true;
        this.queue.unshift(job);
      }
      else this.queue.push(job);
      this.pump();
    });
  }

  pump() {
    if (this.busy || !this.queue.length || !this.worker) return;
    const job = this.queue.shift();
    this.busy = true;
    this.pending.set(job.id, job);
    this.worker.postMessage({ type: 'embed', id: job.id, texts: job.texts });
  }

  stop() {
    if (this.worker) this.worker.terminate();
    this.worker = null;
    this.ready = null;
    for (const u of this.urls || []) URL.revokeObjectURL(u);
    this.urls = [];
    this.dims = 0;
    for (const p of this.pending.values()) p.reject(new Error('stopped'));
    for (const p of this.queue) p.reject(new Error('stopped'));
    this.pending.clear();
    this.queue = [];
    this.busy = false;
  }
}

// Vectors are normalized, then stored as int8 with one float scale each.
function quantize(vec) {
  let max = 0;
  for (let i = 0; i < vec.length; i++) max = Math.max(max, Math.abs(vec[i]));
  const scale = max / 127 || 1e-9;
  const q = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) q[i] = Math.round(vec[i] / scale);
  return { q, scale };
}

// ---------------------------------------------------------------- index

class SentenceIndex {
  constructor(plugin) {
    this.plugin = plugin;
    this.files = new Map(); // path -> { mtime, sents: [{t,l}], vecs: Int8Array, scales: Float32Array }
    this.dims = 0;
    this.model = '';
    this.dirty = false;
  }

  get metaPath() { return `${this.plugin.manifest.dir}/index.json`; }
  get binPath() { return `${this.plugin.manifest.dir}/index.bin`; }

  count() {
    let n = 0;
    for (const f of this.files.values()) n += f.sents.length;
    return n;
  }

  async load() {
    const a = this.plugin.app.vault.adapter;
    if (!(await a.exists(this.metaPath)) || !(await a.exists(this.binPath))) return;
    try {
      const meta = JSON.parse(await a.read(this.metaPath));
      if (meta.model !== this.plugin.settings.model || !(meta.v <= INDEX_VERSION)) return;
      const stale = meta.v !== INDEX_VERSION;
      const buf = await a.readBinary(this.binPath);
      const dims = meta.dims;
      let off = 0;
      for (const [path, f] of meta.files) {
        const n = f.s.length;
        const vecs = new Int8Array(buf, off, n * dims).slice();
        off += n * dims;
        off = Math.ceil(off / 4) * 4;
        const scales = new Float32Array(buf, off, n).slice();
        off += n * 4;
        this.files.set(path, { mtime: stale ? -1 : f.m, sents: f.s.map(([t, l]) => ({ t, l })), vecs, scales });
      }
      this.dims = dims;
      this.model = meta.model;
      if (stale) this.dirty = true;
    } catch (e) {
      console.error('Deja Vu: index load failed, rebuilding', e);
      this.files.clear();
    }
  }

  async save() {
    if (!this.dirty) return;
    this.dirty = false;
    const dims = this.dims;
    const entries = [...this.files.entries()];
    let size = 0;
    for (const [, f] of entries) {
      size += f.sents.length * dims;
      size = Math.ceil(size / 4) * 4;
      size += f.sents.length * 4;
    }
    const buf = new ArrayBuffer(size);
    let off = 0;
    const metaFiles = [];
    for (const [path, f] of entries) {
      const n = f.sents.length;
      new Int8Array(buf, off, n * dims).set(f.vecs);
      off += n * dims;
      off = Math.ceil(off / 4) * 4;
      new Float32Array(buf, off, n).set(f.scales);
      off += n * 4;
      metaFiles.push([path, { m: f.mtime, s: f.sents.map((s) => [s.t, s.l]) }]);
    }
    const a = this.plugin.app.vault.adapter;
    await a.writeBinary(this.binPath, buf);
    await a.write(this.metaPath, JSON.stringify({ v: INDEX_VERSION, model: this.model, dims, files: metaFiles }));
  }

  remove(path) {
    if (this.files.delete(path)) this.dirty = true;
  }

  rename(oldPath, newPath) {
    const f = this.files.get(oldPath);
    if (!f) return;
    this.files.delete(oldPath);
    this.files.set(newPath, f);
    this.dirty = true;
  }

  // Embed a file's sentences, reusing vectors of sentences we already have
  // (most edits only touch a line or two).
  async indexFile(file, content) {
    const embedder = this.plugin.embedder;
    const sents = extractSentences(content, this.plugin.settings.minWords);
    const prev = this.files.get(file.path);
    const known = new Map();
    if (prev) prev.sents.forEach((s, i) => known.set(s.t, i));

    const dims = embedder.dims;
    const vecs = new Int8Array(sents.length * dims);
    const scales = new Float32Array(sents.length);
    const todo = [];
    sents.forEach((s, i) => {
      const k = known.get(s.t);
      if (prev && k !== undefined) {
        vecs.set(prev.vecs.subarray(k * dims, (k + 1) * dims), i * dims);
        scales[i] = prev.scales[k];
      } else todo.push(i);
    });
    for (let b = 0; b < todo.length; b += 16) {
      const batch = todo.slice(b, b + 16);
      const out = await embedder.embed(batch.map((i) => sents[i].t));
      batch.forEach((i, j) => {
        const { q, scale } = quantize(out[j]);
        vecs.set(q, i * dims);
        scales[i] = scale;
      });
    }
    this.dims = dims;
    this.model = this.plugin.settings.model;
    this.files.set(file.path, { mtime: file.stat.mtime, sents, vecs, scales });
    this.dirty = true;
  }

  search(qvec, { limit, minScore, excludePath, excludeLine }) {
    const dims = this.dims;
    const results = [];
    let floor = minScore;
    for (const [path, f] of this.files) {
      const { vecs, scales, sents } = f;
      for (let i = 0; i < sents.length; i++) {
        let dot = 0;
        const o = i * dims;
        for (let d = 0; d < dims; d++) dot += qvec[d] * vecs[o + d];
        const score = dot * scales[i];
        if (score < floor) continue;
        if (path === excludePath && (excludeLine === null || sents[i].l === excludeLine)) continue;
        results.push({ path, i, score });
        if (results.length > limit * 6) {
          results.sort((a, b) => b.score - a.score);
          results.length = limit * 3;
          floor = Math.max(floor, results[results.length - 1].score);
        }
      }
    }
    results.sort((a, b) => b.score - a.score);
    // collapse identical sentences (templates, repeated headings)
    const seen = new Map();
    const out = [];
    for (const r of results) {
      const t = this.files.get(r.path).sents[r.i].t.toLowerCase();
      if (seen.has(t)) { seen.get(t).dupes++; continue; }
      r.dupes = 0;
      seen.set(t, r);
      out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  }
}

// ---------------------------------------------------------------- view

class SimilarView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }
  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'Deja Vu'; }
  getIcon() { return 'quote'; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('ss-view');
    const head = root.createDiv('ss-head');
    head.createDiv({ cls: 'ss-title', text: 'Deja Vu' });
    this.statusEl = head.createDiv('ss-status');
    this.queryEl = head.createDiv('ss-query');
    this.listEl = root.createDiv('ss-list');
    this.renderStatus();
    this.renderEmpty('Click into or start typing a sentence to see similar ones from the vault.');
  }

  renderStatus() {
    if (this.statusEl) this.statusEl.setText(this.plugin.statusText());
  }

  renderEmpty(msg) {
    this.listEl.empty();
    this.listEl.createDiv({ cls: 'ss-empty', text: msg });
  }

  render(query, results) {
    this.queryEl.setText(query ? `“${query}”` : '');
    this.listEl.empty();
    this.contentEl.scrollTo({ top: 0, left: 0 });
    if (!results.length) return this.renderEmpty('No similar sentences above the threshold.');
    const idx = this.plugin.index;
    const ctxN = this.plugin.settings.contextSentences;
    for (const r of results) {
      const f = idx.files.get(r.path);
      const s = f.sents[r.i];
      const card = this.listEl.createDiv('ss-card');
      const top = card.createDiv('ss-top');
      top.createSpan({ cls: 'ss-score', text: `${Math.round(r.score * 100)}%` });
      const tfile = this.app.vault.getAbstractFileByPath(r.path);
      const name = r.path.replace(/\.md$/, '').split('/').pop();
      top.createSpan({ cls: 'ss-file', text: name });
      if (tfile instanceof TFile) top.createSpan({ cls: 'ss-age', text: moment(tfile.stat.mtime).fromNow() });
      if (r.dupes) top.createSpan({ cls: 'ss-dupes', text: `+${r.dupes} more` });

      const ctx = card.createDiv('ss-ctx');
      const draw = (n) => {
        ctx.empty();
        for (let j = Math.max(0, r.i - n); j < Math.min(f.sents.length, r.i + n + 1); j++) {
          if (j === r.i) ctx.createEl('mark', { cls: 'ss-hit', text: f.sents[j].t });
          else ctx.createSpan({ cls: 'ss-around', text: f.sents[j].t });
          ctx.appendText(' ');
        }
      };
      let expanded = false;
      draw(ctxN);

      const actions = card.createDiv('ss-actions');
      const btn = (icon, label, fn) => {
        const b = actions.createEl('button', { cls: 'ss-btn', attr: { 'aria-label': label } });
        setIcon(b.createSpan(), icon);
        b.createSpan({ text: label });
        b.onclick = (e) => { e.stopPropagation(); fn(e); };
      };
      btn('arrow-up-right', 'Open', (e) => this.plugin.openAt(r.path, s.l, s.t, e.metaKey || e.ctrlKey));
      btn('chevrons-up-down', 'Context', () => { expanded = !expanded; draw(expanded ? 4 : ctxN); });
      btn('link', 'Insert link', () => this.plugin.insertLink(r.path, s.t));
      actions.lastElementChild?.setAttr('aria-label', 'Insert link. Selected words become the link text; selected lines get a footnote.');
      card.onclick = (e) => this.plugin.openAt(r.path, s.l, s.t, e.metaKey || e.ctrlKey);
    }
  }
}

// ---------------------------------------------------------------- plugin

export default class SimilarSentencesPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.embedder = new Embedder(this);
    this.index = new SentenceIndex(this);
    this.status = 'starting';
    this.lastQuery = '';
    this.lastEditor = null;
    this.indexQueue = new Set();
    this.indexing = false;

    this.statusBar = this.addStatusBarItem();
    this.registerView(VIEW_TYPE, (leaf) => new SimilarView(leaf, this));
    this.addRibbonIcon('quote', 'Open Deja Vu', () => this.activateView());
    this.addSettingTab(new SettingsTab(this.app, this));

    // Obsidian already prefixes command names with the plugin name.
    this.addCommand({ id: 'open', name: 'Open panel', callback: () => this.activateView() });
    this.addCommand({
      id: 'search-selection',
      name: 'Find sentences like the selection',
      editorCallback: async (editor) => {
        await this.activateView(false);
        this.lastQuery = '';
        await this.runQuery(cleanText(editor.getSelection() || ''), null, null);
      },
    });
    this.addCommand({ id: 'rebuild', name: 'Rebuild index', callback: () => this.rebuild() });

    this.scheduleQuery = debounce(() => {
      Promise.resolve().then(() => this.queryFromCursor()).catch((e) => this.logError('query', e));
    }, 300, false);
    this.saveSoon = debounce(() => this.index.save(), 15000, true);
    this.registerEditorExtension(
      EditorView.updateListener.of((u) => {
        if (u.docChanged || u.selectionSet) this.scheduleQuery();
      })
    );

    this.registerDomEvent(document, 'selectionchange', () => this.scheduleQuery());
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.scheduleQuery()));

    this.app.workspace.onLayoutReady(() => this.boot());
  }

  async boot() {
    try {
      await this.index.load();
      this.setStatus('loading model');
      await this.embedder.start();
      this.setStatus('checking notes');
      if (this.index.dims && this.index.dims !== this.embedder.dims) this.index.files.clear();
      this.registerEvent(this.app.vault.on('modify', (f) => this.queueFile(f)));
      this.registerEvent(this.app.vault.on('create', (f) => this.queueFile(f)));
      this.registerEvent(this.app.vault.on('delete', (f) => { this.index.remove(f.path); this.saveSoon(); }));
      this.registerEvent(this.app.vault.on('rename', (f, old) => { this.index.rename(old, f.path); this.queueFile(f); }));
      await this.syncAll();
    } catch (e) {
      console.error('Deja Vu failed to start', e);
      try {
        await this.app.vault.adapter.write(`${this.manifest.dir}/error.log`, `${new Date().toISOString()}\n${(e && e.stack) || e}\n`);
      } catch (_) { /* ignore */ }
      this.setStatus('error, see console');
      new Notice(`Deja Vu: ${e.message}`);
    }
  }

  async logError(where, e) {
    console.error(`Deja Vu (${where})`, e);
    try {
      await this.app.vault.adapter.append(`${this.manifest.dir}/error.log`, `${new Date().toISOString()} ${where}\n${(e && e.stack) || e}\n`);
    } catch (_) { /* ignore */ }
  }

  excluded(path) {
    if (!path.endsWith('.md')) return true;
    const folders = this.settings.excludeFolders.split('\n').map((s) => s.trim()).filter(Boolean);
    return folders.some((f) => path.startsWith(f));
  }

  queueFile(f) {
    if (!(f instanceof TFile) || this.excluded(f.path)) return;
    this.indexQueue.add(f.path);
    if (!this.drainTimer) this.drainTimer = window.setTimeout(() => { this.drainTimer = null; this.drain(); }, 3000);
  }

  async syncAll() {
    const files = this.app.vault.getMarkdownFiles().filter((f) => !this.excluded(f.path))
      .sort((a, b) => b.stat.mtime - a.stat.mtime); // recent notes first
    const live = new Set(files.map((f) => f.path));
    for (const p of [...this.index.files.keys()]) if (!live.has(p)) this.index.remove(p);
    for (const f of files) {
      const have = this.index.files.get(f.path);
      if (!have || have.mtime !== f.stat.mtime) this.indexQueue.add(f.path);
    }
    await this.drain();
  }

  async drain() {
    if (this.indexing) return;
    this.indexing = true;
    const total = this.indexQueue.size;
    let done = 0;
    let lastSave = Date.now();
    try {
      while (this.indexQueue.size) {
        const path = this.indexQueue.values().next().value;
        this.indexQueue.delete(path);
        const f = this.app.vault.getAbstractFileByPath(path);
        if (f instanceof TFile && !this.excluded(path)) {
          try {
            await this.index.indexFile(f, await this.app.vault.cachedRead(f));
          } catch (e) {
            if (String(e.message) === 'stopped') return;
            console.warn('Deja Vu: could not index', path, e);
          }
        }
        done++;
        if (total > 3) this.setStatus(`indexing ${done}/${Math.max(total, done)}`);
        if (Date.now() - lastSave > 60000) { await this.index.save(); lastSave = Date.now(); }
      }
    } finally {
      this.indexing = false;
    }
    await this.index.save();
    this.setStatus('ready');
  }

  async rebuild() {
    this.index.files.clear();
    this.index.dirty = true;
    await this.syncAll();
    new Notice('Deja Vu: index rebuilt');
  }

  statusText() {
    return `${this.index.count().toLocaleString()} sentences · ${this.status}`;
  }

  setStatus(s) {
    this.status = s;
    this.statusBar.setText(s === 'ready' ? '' : `Deja Vu: ${s}`);
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) leaf.view.renderStatus?.();
  }

  getView() {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    return leaf ? leaf.view : null;
  }

  async queryFromCursor() {
    // Use the most recent note pane in the main area, so clicking the panel
    // itself doesn't make us lose track of the note being written.
    const leaf = this.app.workspace.getMostRecentLeaf();
    const mv = leaf && leaf.view instanceof MarkdownView ? leaf.view : this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!mv || !this.getView()) return;
    const editor = mv.editor;
    this.lastEditor = editor;
    this.lastFilePath = mv.file?.path || '';
    const cur = editor.getCursor('head');
    const text = sentenceAtCursor(editor.getLine(cur.line), cur.ch);
    // Unfinished sentences count: start matching after a few words.
    if (wordCount(text) < 3) return;
    return this.runQuery(text, mv.file?.path, cur.line);
  }

  async runQuery(text, path, line) {
    const view = this.getView();
    if (!view || !text || text === this.lastQuery) return;
    if (!this.embedder.dims) return;
    this.lastQuery = text;
    const seq = (this.querySeq = (this.querySeq || 0) + 1);
    const out = await this.embedder.embed([text], true);
    if (!out || seq < (this.renderedSeq || 0)) return; // superseded
    this.renderedSeq = seq;
    const [vec] = out;
    const results = this.index.search(vec, {
      limit: this.settings.maxResults,
      minScore: this.settings.minScore,
      excludePath: path || null,
      excludeLine: this.settings.includeCurrentNote ? line : null,
    });
    view.render(text, results);
  }

  async openAt(path, line, sentence, newTab) {
    const f = this.app.vault.getAbstractFileByPath(path);
    if (!(f instanceof TFile)) return;
    const leaf = this.app.workspace.getLeaf(newTab ? 'tab' : false);
    await leaf.openFile(f, { active: true });
    const mv = leaf.view;
    if (!(mv instanceof MarkdownView)) return;
    const ed = mv.editor;
    const raw = ed.getLine(line) || '';
    const probe = sentence.slice(0, 24);
    const at = raw.indexOf(probe);
    const from = { line, ch: at >= 0 ? at : 0 };
    const to = { line, ch: at >= 0 ? Math.min(raw.length, at + sentence.length) : raw.length };
    ed.setSelection(from, to);
    ed.scrollIntoView({ from, to }, true);
  }

  // No selection: a plain link at the cursor. A few words selected: they become
  // the link text ([[Note|your words]]). Lines or paragraphs selected: a footnote
  // marker after them, with the link and the matching sentence at the bottom.
  insertLink(path, sentence) {
    const f = this.app.vault.getAbstractFileByPath(path);
    const ed = this.lastEditor;
    if (!(f instanceof TFile) || !ed) return;
    const source = this.lastFilePath || '';
    const sel = ed.getSelection();
    const plan = planLink(sel);
    if (plan.mode === 'footnote') {
      const doc = ed.getValue();
      const n = nextFootnoteNumber(doc);
      const marker = `[^${n}]`;
      const link = this.app.fileManager.generateMarkdownLink(f, source);
      const quote = sentence ? ` "${sentence.length > 200 ? `${sentence.slice(0, 197)}...` : sentence}"` : '';
      const tail = footnoteAppend(doc, `${marker}: ${link}${quote}`);
      const at = ed.posToOffset(ed.getCursor('to')) - trailingSpace(sel);
      // One transaction, so a single undo removes both the marker and the footnote.
      ed.transaction({
        changes: [
          { from: ed.offsetToPos(at), text: marker },
          { from: ed.offsetToPos(tail.from), to: ed.offsetToPos(tail.to), text: tail.text },
        ],
      });
      ed.setCursor(ed.offsetToPos(at + marker.length));
    } else {
      const alias = plan.alias && plan.alias !== f.basename ? plan.alias : undefined;
      const link = this.app.fileManager.generateMarkdownLink(f, source, undefined, alias);
      ed.replaceSelection(plan.before + link + plan.after);
    }
    ed.focus();
  }

  async activateView(query = true) {
    const ws = this.app.workspace;
    let leaf = ws.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = ws.getRightLeaf(false) || ws.getLeaf('split');
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await ws.revealLeaf(leaf);
    if (query) {
      this.lastQuery = '';
      await this.queryFromCursor();
    }
  }

  async onunload() {
    this.embedder.stop();
    await this.index.save();
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }
  display() {
    const { containerEl } = this;
    const p = this.plugin;
    containerEl.empty();
    containerEl.createEl('p', { text: p.statusText() });
    const num = (name, desc, key, parse = Number) =>
      new Setting(containerEl).setName(name).setDesc(desc).addText((t) =>
        t.setValue(String(p.settings[key])).onChange(async (v) => {
          const n = parse(v);
          if (!Number.isNaN(n)) { p.settings[key] = n; await p.saveSettings(); }
        })
      );
    num('Minimum words', 'Shorter sentences are not indexed or searched. Rebuild after changing.', 'minWords', parseInt);
    num('Results', 'How many similar sentences to show.', 'maxResults', parseInt);
    num('Minimum similarity', '0 to 1. Lower shows looser matches.', 'minScore', parseFloat);
    num('Context sentences', 'Sentences shown before and after each match.', 'contextSentences', parseInt);
    new Setting(containerEl)
      .setName('Include current note')
      .setDesc('Also show matches from the note you are editing (other lines only).')
      .addToggle((t) => t.setValue(p.settings.includeCurrentNote).onChange(async (v) => {
        p.settings.includeCurrentNote = v; await p.saveSettings();
      }));
    new Setting(containerEl)
      .setName('Excluded folders')
      .setDesc('One folder prefix per line.')
      .addTextArea((t) => t.setValue(p.settings.excludeFolders).onChange(async (v) => {
        p.settings.excludeFolders = v; await p.saveSettings();
      }));
    new Setting(containerEl)
      .setName('Model')
      .setDesc('A transformers.js feature-extraction model on Hugging Face. Press Rebuild after changing it.')
      .addText((t) => t.setValue(p.settings.model).onChange(async (v) => {
        p.settings.model = v.trim(); await p.saveSettings();
      }));
    new Setting(containerEl)
      .setName('Rebuild index')
      .addButton((b) => b.setButtonText('Rebuild').onClick(async () => {
        p.embedder.stop();
        await p.embedder.start();
        await p.rebuild();
        this.display();
      }));
  }
}
