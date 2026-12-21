/* ==========================================================
   utils.js — shared helpers used across all modules.
   Kept framework-free and dependency-free so it can be reused
   if this app is ever wired up to a real backend later:
   just swap the Storage.* implementations for API calls.
   ========================================================== */

const STORAGE_KEYS = {
  TESTCASES: 'qa_testcases',
  BUGS: 'qa_bugs',
  FILES: 'qa_files', // Test Case grouping ("file"/folder)
  SETTINGS: 'qa_settings',
  COUNTERS: 'qa_counters',
  TRASH: 'qa_trash', // holds last deleted item(s) for Undo
  ACTIVITY_LOG: 'qa_activity_log' // audit trail: login/logout + CRUD, capped at 1000 entries
};

/* ---------- MySQL-backed storage (via server/), with a localStorage
   fallback so the app still works (e.g. for an offline demo/presentation)
   when the API server is off ----------
   Data lives in the `kv_store` table on the API in server/, one JSON blob
   per key — same shape this app used to keep in localStorage.
   `hydrate()` loads every key once into `cache` on app boot (awaited
   before Auth.init() runs — see auth.js) from the API only: if the server
   is down, a blocking popup waits for it (showServerDown) — the app never
   runs on browser data. After
   hydrate, get()/set() stay perfectly synchronous against `cache` (so the
   rest of the app never has to become async). set() always writes
   localStorage immediately (so data survives a reload even with the
   server off) and fires the same write to MySQL in the background
   best-effort. */
// The server serves this frontend too, so the API is same-origin ("/api") on
// localhost, a LAN IP, or the deployed VM. Only index.html opened straight from
// disk (file://) needs an absolute URL — the local server.
const API_BASE = location.protocol === 'file:' ? 'http://localhost:3001/api' : '/api';
// Every /api call needs the session token (sessionStorage qa_sid, set at login).
function authHeaders(extra = {}){ return { ...extra, Authorization: 'Bearer ' + sessionStorage.getItem('qa_sid') }; }

const Storage = {
  cache: {},
  serverOnline: true,
  inflight: 0,  // PUTs not answered yet
  seq: {},      // per-key write counter, so an older reply can't clear a newer pending write
  /* True when hydrate() fell back to localStorage. That data may be stale or a
     fresh seed (new browser/origin), so this session never writes to the server —
     re-sending it later once wiped the real qa_settings (users, workspaces, roles). */
  offlineBoot: false,
  /* Keys whose latest local change hasn't been confirmed by the server (server
     down, network cut, tab closed mid-request) during an online session. Kept in
     localStorage so it survives a reload; flushPending() re-sends them instead of
     letting the older server copy overwrite them. "_v2": markers left by the old
     offline-boot behaviour are ignored instead of re-sent. */
  UNSYNCED_KEY: 'qa_unsynced_v2',
  unsynced(){
    try{ return JSON.parse(localStorage.getItem(this.UNSYNCED_KEY)) || []; }catch(e){ return []; }
  },
  markUnsynced(key, on){
    const keys = new Set(this.unsynced());
    if (on) keys.add(key); else keys.delete(key);
    try{ localStorage.setItem(this.UNSYNCED_KEY, JSON.stringify([...keys])); }catch(e){}
    if (on) this.saveBase(key); else try{ localStorage.removeItem(key + this.BASE_SUFFIX); }catch(e){}
  },
  /* The server copy a pending change was made on, kept next to it: after a reload hydrate()
     needs it to tell which rows this browser really edited. Without it every stale row
     looked edited and overwrote newer server data (test case runs reverted to Open). */
  BASE_SUFFIX: '__base',
  saveBase(key){
    if (this.base[key] === undefined) return;
    try{ localStorage.setItem(key + this.BASE_SUFFIX, this.base[key]); }catch(e){}
  },
  hasUnsynced(){ return this.inflight > 0 || this.unsynced().length > 0; },
  // Resolves once every PUT in flight has been answered (or after maxMs).
  async settle(maxMs = 5000){
    const end = Date.now() + maxMs;
    while (this.inflight > 0 && Date.now() < end) await new Promise(r => setTimeout(r, 100));
  },
  leaving: false, // set by an intentional reload (logout) — skip the "unsaved changes" prompt

  /* Optimistic lock (see PUT /api/kv in server/app.js): rev = server version of
     each key as last read/written; base = JSON of that same server copy, the
     common ancestor for a 3-way merge when the server refuses a stale write. */
  revs: {},
  base: {},
  chain: {},    // per-key promise chain: one PUT per key at a time (each carries the rev the previous one got)
  onMerged: null, // set by App: called after a key was merged with newer server data
  lastError: {}, // key -> server message of the last refused PUT (shown by callers)

  // Takes the server's data (+ _revs) as the new synced state.
  adopt(data){
    this.revs = data._revs || {};
    delete data._revs;
    delete data._auth;
    this.cache = data;
    this.base = {};
    Object.keys(data).forEach(k => { this.base[k] = JSON.stringify(data[k]); });
  },

  OLD_SERVER_MSG: 'Server versi lama terdeteksi — perubahan tidak dikirim. Muat ulang nanti.',
  /* A 2xx GET without `_auth` came from a server build that predates server-side auth: it
     would store our password-less users and wipe every password. Stop writing (local only,
     unsynced markers kept) for the rest of this page load. */
  oldServer(){
    if (!this.offlineBoot) Toast.show(this.OLD_SERVER_MSG, 'error');
    this.offlineBoot = true;
    return false;
  },

  /* Server down (any cause): a blocking popup — the app never runs on browser data instead.
     Polls every 10s (or "Coba lagi"); once the server answers, onBack() runs and it closes.
     Own class (no .active), so closing modals on Back doesn't hide it. */
  downEl: null,
  showServerDown(desc, onBack){
    if (this.downEl) return;
    const el = this.downEl = document.createElement('div');
    el.className = 'modal-overlay server-down-modal';
    el.style.cssText = 'display:flex; z-index:1000;';
    el.innerHTML = `
      <div class="modal" style="max-width:420px; text-align:center;">
        <div style="font-size:34px; line-height:1;">⚠️</div>
        <h2 style="margin:10px 0 8px; font-size:17px;">Server tidak terhubung</h2>
        <p style="margin:0 0 6px; font-size:13.5px;">${escapeHtml(desc)}</p>
        <p class="text-faint" style="margin:0 0 16px; font-size:12.5px;" id="serverDownStatus">Mengecek ulang otomatis tiap 10 detik…</p>
        <button class="btn primary" id="serverDownRetry">Coba lagi sekarang</button>
      </div>`;
    document.body.appendChild(el);
    const status = el.querySelector('#serverDownStatus'), btn = el.querySelector('#serverDownRetry');
    let checking = false;
    const check = async () => {
      if (checking) return;
      checking = true; btn.disabled = true; status.textContent = 'Mengecek server…';
      let up = false;
      try{
        const res = await fetch(`${API_BASE}/kv/${STORAGE_KEYS.COUNTERS}`, { headers: authHeaders(), signal: AbortSignal.timeout(10000) });
        // 401 = server is up, the session just ended (onBack's reload / flush shows the login).
        up = res.status === 401 || (res.ok && !!(await res.json())._auth);
      }catch(e){}
      checking = false; btn.disabled = false;
      if (!up){ status.textContent = 'Server masih belum bisa dihubungi. Mengecek ulang otomatis tiap 10 detik…'; return; }
      clearInterval(timer);
      el.remove(); this.downEl = null;
      onBack();
    };
    const timer = setInterval(check, 10000);
    btn.onclick = check;
  },

  // A save failed mid-session (server down / 5xx): block until the server is back, then send it.
  sessionServerDown(){
    this.showServerDown('Perubahan terakhir belum tersimpan ke server. Akan dikirim otomatis begitu server kembali — jangan tutup halaman ini.', async () => {
      this.serverOnline = true;
      await this.flushPending();
    });
  },

  // Resolves 'ok' | 'unauthorized' (401: token missing/expired — local data untouched) | 'offline'.
  // Merges unsynced local changes into the cache but doesn't send them: flushPending() does,
  // once a workspace is chosen (x-workspace decides what a non-admin may write).
  async hydrate(){
    let data, msg = 'Data tidak bisa dimuat dari server. Aplikasi akan terbuka otomatis begitu server kembali.';
    try{
      // A restart or a MongoDB Atlas hiccup lasts seconds: retry before giving up.
      // ~4 tries over ~15s + timeouts.
      for (let attempt = 1; ; attempt++){
        try{
          const res = await fetch(`${API_BASE}/kv`, { headers: authHeaders(), signal: AbortSignal.timeout(60000) }); // 60s: right after a server restart the ~10 MB may still be loading from Atlas
          if (res.status === 401) return 'unauthorized';
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          data = await res.json();
          break;
        }catch(e){
          if (attempt >= 4) throw e;
          console.warn(`Storage.hydrate: attempt ${attempt} failed, retrying`, e);
          if (attempt === 1) Toast.show('Menghubungkan ke server…', 'info');
          await new Promise(r => setTimeout(r, attempt * 2500));
        }
      }
      if (!data || !data._auth){ msg = this.OLD_SERVER_MSG; throw new Error('server without _auth (old build)'); }
      this.serverOnline = true;
    }catch(e){
      // No fallback to browser data: block with a popup and load once the server is back.
      console.error('Storage.hydrate: API unreachable', e);
      this.serverOnline = false;
      this.offlineBoot = true; // nothing may be written this page load
      this.cache = {};
      this.showServerDown(msg, () => { this.leaving = true; location.reload(); });
      return 'offline';
    }
    this.adopt(data);
    const pending = this.unsynced();
    pending.forEach(key => {
      try{
        const raw = localStorage.getItem(key);
        if (!raw) return;
        // 3-way merge against the server copy the change was made on: only rows this
        // browser edited/added win. Never re-send the old copy whole — that is exactly
        // how other people's changes got wiped.
        const savedBase = localStorage.getItem(key + this.BASE_SUFFIX);
        const mine = JSON.parse(raw), theirs = this.cache[key];
        this.cache[key] = (savedBase !== null
          ? KvMerge.merge(JSON.parse(savedBase), mine, theirs)
          : KvMerge.keepTheirs(mine, theirs)) ?? theirs;
        this.base[key] = JSON.stringify(theirs);
        this.saveBase(key);
      }catch(err){ console.error('Storage.hydrate: bad unsynced value', key, err); }
    });
    // Passwords must not linger in the browser: the server checks them now. newPassword stays:
    // it is an unsynced password change still waiting for flushPending().
    const st = this.cache.qa_settings;
    if (st && Array.isArray(st.users)){
      st.users.forEach(u => { delete u.password; });
      try{ localStorage.setItem('qa_settings', JSON.stringify(st)); }catch(e){}
    }
    return 'ok';
  },

  // Re-sends the changes hydrate() merged in. Call once the workspace is set. Resolves how many reached the server.
  async flushPending(){
    if (this.offlineBoot) return 0;
    const pending = this.unsynced();
    const pw = this.newPasswords();
    const sent = (await Promise.all(pending.map(key => this.push(key)))).filter(Boolean).length;
    if (pending.includes('qa_settings') && !this.unsynced().includes('qa_settings')) this.forgetNewPasswords(pw);
    if (sent) Toast.show(`${sent} perubahan yang belum tersimpan sudah dikirim ke server.`, 'success');
    return sent;
  },

  // [[email, newPassword]] currently waiting in qa_settings.
  newPasswords(){
    const users = (this.cache.qa_settings && this.cache.qa_settings.users) || [];
    return users.filter(u => u && u.newPassword !== undefined).map(u => [u.email, u.newPassword]);
  },
  /* The server confirmed a qa_settings write carrying these: it holds them hashed now. Drop them
     locally (no PUT) only where still unchanged, so an edit made meanwhile isn't lost — else the
     next settings save re-sends them and could revert a later password change. */
  forgetNewPasswords(sent){
    const st = this.cache.qa_settings;
    const users = (st && st.users) || [];
    sent.forEach(([email, pw]) => {
      const u = users.find(x => x && x.email === email);
      if (u && u.newPassword === pw) delete u.newPassword;
    });
    if (st) try{ localStorage.setItem('qa_settings', JSON.stringify(st)); }catch(e){}
  },

  /* Re-read every key from the server (another user / tab may have changed it).
     Skipped while a local change is still unsynced, so it can't be overwritten. */
  async refresh(){
    if (this.offlineBoot || this.hasUnsynced()) return false;
    try{
      // Versions first (tiny), then only the keys that changed — not all ~10 MB every time.
      const res = await fetch(`${API_BASE}/kv-revs`, { headers: authHeaders(), signal: AbortSignal.timeout(10000) });
      if (res.status === 401){ Auth.sessionExpired(); return false; }
      if (!res.ok) return false;
      const data = await res.json();
      if (!data || !data._auth) return this.oldServer(); // e.g. rolled back, SSE reconnected
      const changed = Object.keys(data._revs || {}).filter(k => data._revs[k] !== (this.revs[k] || 0));
      if (!changed.length) return false;
      const rows = await Promise.all(changed.map(async key => {
        const r = await fetch(`${API_BASE}/kv/${key}`, { headers: authHeaders(), signal: AbortSignal.timeout(30000) });
        if (r.status === 401){ Auth.sessionExpired(); throw new Error('401'); }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const body = await r.json();
        if (!body._auth) throw new Error('old server');
        return [key, body];
      }));
      if (this.hasUnsynced()) return false; // a save started while we were waiting
      rows.forEach(([key, { value, rev }]) => {
        this.cache[key] = value;
        this.revs[key] = rev;
        this.base[key] = JSON.stringify(value);
      });
      return true;
    }catch(e){ return false; }
  },
  // Same, for one key (cheap poll — live bug chat). True only when the server had a newer rev.
  async refreshKey(key){
    if (this.offlineBoot || this.hasUnsynced()) return false;
    try{
      const res = await fetch(`${API_BASE}/kv/${key}`, { headers: authHeaders(), signal: AbortSignal.timeout(10000) });
      if (res.status === 401){ Auth.sessionExpired(); return false; }
      if (!res.ok) return false;
      const { value, rev, _auth } = await res.json();
      if (!_auth) return this.oldServer();
      if (rev === (this.revs[key] || 0) || this.hasUnsynced()) return false;
      this.cache[key] = value;
      this.revs[key] = rev;
      this.base[key] = JSON.stringify(value);
      return true;
    }catch(e){ return false; }
  },

  get(key, fallback){
    const value = this.cache[key];
    return value === undefined || value === null ? fallback : value;
  },

  set(key, value){
    this.cache[key] = value;
    try{ localStorage.setItem(key, JSON.stringify(value)); }catch(e){ console.error('Storage.set: localStorage write failed', key, e); }
    if (this.offlineBoot) return Promise.resolve(false); // local only — see offlineBoot
    this.markUnsynced(key, true);
    return this.push(key);
  },

  /* PUT the cached value; resolves true once the server confirmed it (2xx).
     Queued per key, so each PUT is based on the rev the previous one returned. */
  push(key){
    const mySeq = this.seq[key] = (this.seq[key] || 0) + 1;
    this.inflight++;
    const run = () => this.sendWithMerge(key, mySeq);
    const p = (this.chain[key] || Promise.resolve()).then(run, run);
    this.chain[key] = p;
    return p.finally(() => { this.inflight--; });
  },

  async sendWithMerge(key, mySeq){
    for (let attempt = 0; attempt < 3; attempt++){
      if (this.offlineBoot) return false; // old server detected after this PUT was queued: keep it unsynced
      let res, sent;
      try{
        sent = JSON.stringify(this.cache[key]);
        res = await fetch(`${API_BASE}/kv/${key}`, {
          method: 'PUT',
          headers: authHeaders({
            'Content-Type': 'application/json',
            'x-workspace': Auth.currentWorkspaceId() || ''
          }),
          body: `{"value":${sent},"rev":${this.revs[key] || 0}}`
        });
      }catch(e){
        this.serverOnline = false;
        console.error('Storage.push: server sync failed, kept as unsynced', key, e);
        this.sessionServerDown();
        return false;
      }
      this.serverOnline = true;
      const body = await res.json().catch(() => ({}));
      if (res.ok){
        this.revs[key] = body.rev;
        this.base[key] = sent;
        if (this.seq[key] === mySeq) this.markUnsynced(key, false);
        return true;
      }
      if (res.status === 401){
        // Keep the unsynced marker + localStorage copy: flushPending() re-sends them after re-login.
        Auth.sessionExpired();
        return false;
      }
      if (res.status === 409 && body.stale && attempt < 2){
        if (await this.mergeFromServer(key)) continue;
        if (Auth._expiring || this.offlineBoot) return false; // merge GET got 401 / old server: keep the unsynced marker
      }
      if (res.status >= 400 && res.status < 500){
        // Rejected (no permission / stale and unmergeable) — retrying as-is won't help.
        if (this.seq[key] === mySeq) this.markUnsynced(key, false);
        this.lastError[key] = body.error || `ditolak server (HTTP ${res.status})`;
        Toast.show(`Gagal menyimpan: ${body.error || `ditolak server (HTTP ${res.status})`}`, 'error');
        return false;
      }
      console.error('Storage.push: server error, kept as unsynced', key, res.status);
      this.sessionServerDown();
      return false;
    }
    return false;
  },

  // Someone saved this key first: fold their version into ours, then the caller re-sends.
  async mergeFromServer(key){
    try{
      const res = await fetch(`${API_BASE}/kv/${key}`, { headers: authHeaders() });
      if (res.status === 401){ Auth.sessionExpired(); return false; }
      if (!res.ok) return false;
      const { value, rev, _auth } = await res.json();
      if (!_auth) return this.oldServer();
      const base = this.base[key] === undefined ? undefined : JSON.parse(this.base[key]);
      const merged = KvMerge.merge(base, this.cache[key], value);
      if (merged === null) return false;
      this.cache[key] = merged;
      this.revs[key] = rev;
      this.base[key] = JSON.stringify(value);
      this.saveBase(key);
      try{ localStorage.setItem(key, JSON.stringify(merged)); }catch(e){}
      if (this.onMerged) this.onMerged(key);
      return true;
    }catch(e){ return false; }
  }
};

/* 3-way merge for a whole-value KV write. base = common ancestor (undefined when
   unknown), mine = this tab's value, theirs = the newer server value.
   - Arrays of {id}: per row. A row only I changed takes mine, otherwise theirs;
     my new rows are appended; a row deleted on one side stays deleted unless the
     other side edited it. Same row edited on both sides: per field, mine
     where I changed it, theirs otherwise.
   - Plain objects (settings): per top-level key, same rule.
   Returns null when the values can't be merged (other shapes). */
const KvMerge = {
  merge(base, mine, theirs){
    if (theirs === undefined || theirs === null) return mine;
    if (Array.isArray(mine) && Array.isArray(theirs)) return this.rows(Array.isArray(base) ? base : [], mine, theirs);
    const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
    if (isObj(mine) && isObj(theirs)){
      const b = isObj(base) ? base : {};
      const out = { ...theirs };
      Object.keys(mine).forEach(k => {
        if (JSON.stringify(mine[k]) !== JSON.stringify(b[k]) || !(k in theirs)) out[k] = mine[k];
      });
      return out;
    }
    return null;
  },
  rows(base, mine, theirs){
    if (![...mine, ...theirs].every(r => r && r.id != null)) return null;
    const B = new Map(base.map(r => [r.id, JSON.stringify(r)]));
    const M = new Map(mine.map(r => [r.id, r]));
    const T = new Set(theirs.map(r => r.id));
    const out = [];
    theirs.forEach(t => {
      const m = M.get(t.id);
      if (!m){
        // Not in mine: I deleted it (dropped unless they edited it since), or it's their new row.
        if (B.has(t.id) && B.get(t.id) === JSON.stringify(t)) return;
        out.push(t);
        return;
      }
      const b = B.get(t.id);
      if (b === JSON.stringify(m)) return out.push(t); // I didn't touch it
      if (b === undefined) return out.push(m);
      // Both may have edited it: per field, mine where I changed it, theirs otherwise
      // (a validator's approval must survive another user's edit of the same row).
      const br = JSON.parse(b), row = { ...t };
      new Set([...Object.keys(br), ...Object.keys(m)]).forEach(k => {
        if (JSON.stringify(m[k]) === JSON.stringify(br[k])) return;
        if (k in m) row[k] = m[k]; else delete row[k];
      });
      out.push(row);
    });
    // My new rows. A row they deleted stays deleted unless I edited it.
    mine.forEach(m => { if (!T.has(m.id) && (!B.has(m.id) || B.get(m.id) !== JSON.stringify(m))) out.push(m); });
    return out;
  },
  /* No known ancestor (pending copy saved before bases were kept). Rows (test cases, bugs...):
     the server wins on every row it has; only rows it never saw are added. Objects (settings)
     keep the old per-key merge, so a pending password change still goes through. */
  keepTheirs(mine, theirs){
    if (Array.isArray(mine) && Array.isArray(theirs)){
      const ids = new Set(theirs.map(r => r && r.id));
      return [...theirs, ...mine.filter(r => r && r.id != null && !ids.has(r.id))];
    }
    return this.merge(undefined, mine, theirs);
  }
};

// Leaving (Back / close tab) while a save hasn't reached the server: let the browser ask first.
if (typeof window !== 'undefined') window.addEventListener('beforeunload', e => {
  if (Storage.leaving || !Storage.hasUnsynced()) return;
  e.preventDefault();
  e.returnValue = '';
});


/* ---------- Auto-increment ID generator (TC-0001 / BUG-0001) ---------- */
/* "Tampilkan 10/25/50/100" next to a list's pagination. The module needs
   ui.page / ui.pageSize and a render() — same shape Test Case, Bug Report
   and Activity Log already use. */
function bindPageSize(selectId, module){
  const el = document.getElementById(selectId);
  if (!el) return;
  el.value = String(module.ui.pageSize);
  el.addEventListener('change', () => {
    module.ui.pageSize = Number(el.value);
    module.ui.page = 1;
    module.render();
  });
}

/* Bugs carry two ids: `id` = internal unique key (lookups, delete, selection —
   never shown) and `code` = the BUG-0001 number people see, counted per
   workspace, so two workspaces may both have BUG-0001 without colliding. */
function bugCode(b){ return (b && (b.code || b.id)) || ''; }
/* Bug report form options + rules (ISO/IEC/IEEE 29119-3 / ISTQB defect report).
   Pure — see qa-app/test/bugform.check.js. */
const BUG_FORM = {
  PLATFORMS: ['Web', 'Mobile App', 'Desktop', 'API'],
  ENVIRONMENTS: ['Local', 'Development', 'Staging', 'UAT', 'Production'],
  PRIORITIES: ['Urgent', 'High', 'Medium', 'Low'],
  // Fix deadline per Priority, in days from Report Date (same table as ReportCalc.SLA_DAYS).
  SLA_DAYS: { Urgent: 1, High: 3, Medium: 7, Low: 14 },
  /* Due Date = only what PM filled in the form (bug.dueDate: YYYY-MM-DDTHH:mm local, or
     legacy YYYY-MM-DD = end of that day), and only once Priority is set too. No Priority or
     no Due Date = no SLA reminder. Returns ISO string or ''. */
  dueDate(bug){
    if (!bug || bug.status === 'Entry' || !bug.priority) return ''; // draft / Priority not set: no SLA
    if (/^\d{4}-\d{2}-\d{2}$/.test(bug.dueDate || '')) return new Date(`${bug.dueDate}T23:59:59`).toISOString();
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(bug.dueDate || '')) return new Date(bug.dueDate).toISOString();
    return '';
  },
  /* Suggested Due Date from the Priority SLA = reportDate + master slaHours (unknown
     priority counts as Medium). Only pre-fills the form when PM picks Priority. */
  slaDue(bug){
    if (!bug || !bug.priority || !bug.reportDate || isNaN(new Date(bug.reportDate))) return '';
    // Settings > Master > Severity & Priority wins; built-in table for legacy names / outside the app.
    const lvl = typeof BUG_LEVELS !== 'undefined' && BUG_LEVELS.find('priority', bug.priority);
    const hours = (lvl && BUG_LEVELS.slaHours(lvl)) || (this.SLA_DAYS[normPriority(bug.priority)] || this.SLA_DAYS.Medium) * 24;
    return new Date(new Date(bug.reportDate).getTime() + hours * 36e5).toISOString();
  },
  // Overdue = past due date and not finished (Closed / Rejected, same as Report page).
  isOverdue(bug, now = Date.now()){
    const due = this.dueDate(bug);
    return !!due && !['Closed', 'Rejected'].includes(bug.status) && new Date(due).getTime() < now;
  },
  // Browser only matters on Web, Device only on Mobile App.
  conditionalFields(platform){ return { browser: platform === 'Web', device: platform === 'Mobile App' }; },
  /* d: form values as plain text. full = create (every required field);
     edit keeps the old minimum so legacy bugs can still be saved.
     Returns { fieldName: message } — empty when valid. */
  errors(d, full = true){
    const e = {};
    const len = v => String(v || '').trim().length;
    const title = len(d.title);
    if (title < 5 || title > 225) e.title = 'Bug Title wajib diisi, 5–225 karakter.';
    if (len(d.actualResult) < 5) e.actualResult = 'Actual Result wajib diisi, minimal 5 karakter.';
    if (len(d.description) > 2000) e.description = 'Maksimal 2000 karakter.';
    const bad = String(d.attachments || '').split('\n').map(s => s.trim()).filter(Boolean).find(l => {
      try{ return !/^https?:$/.test(new URL(l).protocol); }catch(err){ return true; }
    });
    if (bad) e.attachments = `Bukan URL http/https yang valid: ${bad.slice(0, 80)}`;
    if (!full) return e;
    if (!len(d.module)) e.module = 'Module wajib diisi.';
    if (len(d.steps) < 10) e.steps = 'Steps to Reproduce wajib diisi, minimal 10 karakter.';
    if (len(d.expectedResult) < 5) e.expectedResult = 'Expected Result wajib diisi, minimal 5 karakter.';
    if (!len(d.severity)) e.severity = 'Pilih Severity.';
    // Environment section (environment, build, platform, OS, browser, device) is optional.
    return e;
  },
  /* Open bugs whose title looks like `title`: word overlap ≥ 60% of the shorter
     title (words of 3+ letters), or one title contains the other. */
  similar(title, bugs, closedStatuses = ['Closed']){
    const words = s => new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3));
    const norm = s => String(s || '').trim().toLowerCase();
    const t = norm(title), tw = words(title);
    if (t.length < 5) return [];
    return bugs.filter(b => !closedStatuses.includes(b.status)).filter(b => {
      const o = norm(b.title);
      if (!o) return false;
      if (o.includes(t) || t.includes(o)) return true;
      const ow = words(b.title), min = Math.min(tw.size, ow.size);
      return min > 0 && [...tw].filter(w => ow.has(w)).length / min >= 0.6;
    });
  }
};
/* Severity / Priority levels from Settings > Master > Severity & Priority
   (js/masterlevel.js). Bugs store the level *name*; `code` is the master's
   immutable id. Priority also carries the SLA (slaHours) BUG_FORM.dueDate uses.
   No colour in the master: badges/charts colour by position in the order. */
const BUG_LEVELS = {
  KEYS: { severity: 'bugSeverityMaster', priority: 'bugPriorityMaster' },
  PALETTE: ['#B0203A', '#D64550', '#D98A2B', '#4E88C7'], // 1st..4th level; the rest grey
  OTHER: '#6B7280',
  DEFAULTS: {
    severity: [
      { code: 'CRITICAL', name: 'Critical', order: 1 },
      { code: 'HIGH', name: 'High', order: 2 },
      { code: 'MEDIUM', name: 'Medium', order: 3 },
      { code: 'LOW', name: 'Low', order: 4 }
    ],
    priority: [
      { code: 'URGENT', name: 'Urgent', order: 1, slaHours: 24 },
      { code: 'HIGH', name: 'High', order: 2, slaHours: 72 },
      { code: 'MEDIUM', name: 'Medium', order: 3, slaHours: 168 },
      { code: 'LOW', name: 'Low', order: 4, slaHours: 336 }
    ]
  },
  // Sorted by order; built-in defaults until the master has been saved.
  list(kind){
    const settings = typeof App !== 'undefined' && App.state && App.state.settings;
    const stored = settings && settings[this.KEYS[kind]];
    return (stored && stored.length ? stored : this.DEFAULTS[kind]).slice().sort((a, b) => a.order - b.order);
  },
  names(kind){ return this.list(kind).map(l => l.name); },
  find(kind, name){ return this.list(kind).find(l => l.name === name) || null; },
  // Rows saved before SLA had hours only carry slaDays.
  slaHours(l){ return Number(l.slaHours) || Number(l.slaDays) * 24 || 0; },
  slaLabel(hours){
    const d = Math.floor(hours / 24), h = hours % 24;
    return [d ? `${d} hari` : '', h ? `${h} jam` : ''].filter(Boolean).join(' ') || '-';
  },
  color(kind, name){
    const i = this.list(kind).findIndex(l => l.name === name);
    return this.PALETTE[i] || this.OTHER;
  },
  // Donut data per master level (legacy priority names counted under normPriority).
  distribution(kind, bugs){
    const list = this.list(kind);
    const value = b => kind === 'priority' ? normPriority(b.priority) : b.severity;
    return { labels: list.map(l => l.name), counts: list.map(l => bugs.filter(b => value(b) === l.name).length), colors: list.map((l, i) => this.PALETTE[i] || this.OTHER) };
  },
  badge(kind, name){
    if (!name) return '-';
    const color = this.color(kind, kind === 'priority' ? normPriority(name) : name);
    return `<span class="badge" style="color:${color}; background:color-mix(in srgb, ${color} 14%, transparent);"><span class="dot"></span>${escapeHtml(name)}</span>`;
  }
};
// Legacy priority values (form used "Critical", dashboard "Highest") read as the current top level.
/* Test case import. Headers are compared lowercase, letters/digits only, so
   "Pre-Kondisi", "pre kondisi *" and "PreKondisi" all match an alias. */
const TC_IMPORT = {
  ALIASES: {
    module: ['module', 'modul', 'fitur', 'feature', 'menu'],
    roleUser: ['roleuser', 'role', 'userrole', 'aktor', 'actor'],
    scenario: ['scenario', 'skenario', 'testscenario', 'scenarioname', 'judul', 'title'],
    testCase: ['testcase', 'testcasename', 'testcasedescription', 'deskripsi', 'description', 'kasusuji'],
    preconditions: ['prekondisi', 'precondition', 'preconditions', 'prasyarat', 'kondisiawal'],
    steps: ['teststep', 'teststeps', 'step', 'steps', 'langkah', 'langkahlangkah', 'langkahpengujian'],
    testData: ['testdata', 'data', 'datauji'],
    expectedResult: ['expectedresult', 'expectedresults', 'expected', 'hasilyangdiharapkan', 'hasildiharapkan', 'ekspektasi'],
    typeTest: ['typetest', 'testtype', 'type', 'tipe', 'tipetest', 'jenistest'],
    evidence: ['evidence', 'bukti', 'evidencelink', 'linkevidence', 'buktilink', 'linkbukti', 'attachment', 'attachments', 'lampiran', 'screenshot'],
    status: ['status', 'statustest', 'statuseksekusi'],
    actualResult: ['actualresult', 'actual', 'hasilaktual'],
    // Known columns that are never imported (ids are renumbered, date set on Run).
    _skip: ['testcaseid', 'id', 'no', 'executiondate']
  },
  field(header){
    const n = String(header).toLowerCase().replace(/[^a-z0-9]/g, '');
    return Object.keys(this.ALIASES).find(k => this.ALIASES[k].includes(n)) || null;
  },
  // Same test case = same Module + Scenario + Test Case (case / spacing ignored). Bug import passes its own fields.
  dupKey(tc, fields = ['module', 'scenario', 'testCase']){
    return fields.map(k => String(tc[k] || '').trim().replace(/\s+/g, ' ').toLowerCase()).join('|');
  },
  // Rows already in `existing` (or repeated earlier in the file) are split off as duplicates.
  splitDuplicates(rows, existing){
    const seen = new Set(existing.map(t => this.dupKey(t)));
    const fresh = [], dup = [];
    rows.forEach(r => { const k = this.dupKey(r); (seen.has(k) ? dup : fresh).push(r); seen.add(k); });
    return { fresh, dup };
  },
  /* rawRows: XLSX sheet_to_json(..., { defval: '' }) output. Returns
     { rows: [test case fields], errors: ['Sheet "x" baris n: ...'], unknown: [header], failed: rows rejected }. */
  parseSheet(sheetName, rawRows, sheetModule, typeTests, statuses = []){
    const headers = rawRows.length ? Object.keys(rawRows[0]) : [];
    const map = {}, unknown = [], errors = [], rows = [];
    headers.forEach(h => {
      const f = this.field(h);
      if (!f){ if (!/^__EMPTY/.test(h)) unknown.push(h); }
      else if (f !== '_skip' && !map[f]) map[f] = h;
    });
    if (!rawRows.length) return { rows, errors, unknown, failed: 0 };
    const filled = rawRows.filter(raw => Object.values(raw).some(v => String(v).trim())).length;
    // Bug Report template (has "Bug Title *") shares Module / Scenario columns — refuse it outright.
    if (headers.some(h => /^bugtitle$/.test(String(h).toLowerCase().replace(/[^a-z0-9]/g, '')))){
      errors.push(`${sheetName}: ini template Bug Report, bukan Test Case`);
      return { rows, errors, unknown, failed: filled };
    }
    if (!map.scenario){
      errors.push(`${sheetName}: kolom Scenario tidak ada`);
      return { rows, errors, unknown, failed: filled };
    }
    const byProblem = {}; // problem -> sheet rows, so one line per problem
    rawRows.forEach((raw, i) => {
      if (!Object.values(raw).some(v => String(v).trim())) return; // blank row
      const tc = {};
      Object.keys(map).forEach(k => { tc[k] = String(raw[map[k]] ?? '').trim(); });
      tc.module = tc.module || sheetModule;
      const problems = [];
      if (!tc.module) problems.push('Module kosong');
      if (!tc.scenario) problems.push('Scenario kosong');
      if (tc.typeTest){
        const t = typeTests.find(x => x.toLowerCase() === tc.typeTest.toLowerCase());
        if (t) tc.typeTest = t; else problems.push(`Type Test harus ${typeTests.join('/')}`);
      }
      if (tc.status){
        const v = tc.status.toLowerCase() === 'not run' ? 'open' : tc.status.toLowerCase(); // old exports
        const st = statuses.find(x => x.toLowerCase() === v);
        if (st) tc.status = st; else problems.push(`Status harus ${statuses.join('/')}`);
      }
      // __rowNum__ is SheetJS's 0-based sheet row (survives skipped blank rows).
      problems.forEach(p => (byProblem[p] = byProblem[p] || []).push((raw.__rowNum__ ?? i + 1) + 1));
      if (!problems.length) rows.push(tc);
    });
    Object.entries(byProblem).forEach(([p, nums]) => {
      errors.push(`${sheetName} baris ${nums.slice(0, 5).join(', ')}${nums.length > 5 ? ` (+${nums.length - 5})` : ''}: ${p}`);
    });
    return { rows, errors, unknown, failed: filled - rows.length };
  }
};

function normPriority(p){ return p === 'Highest' || p === 'Critical' ? 'Urgent' : p; }

/* Bug status rules, by status code (Master Status). Dev flow Open / In Progress /
   Retest moves freely without a note. QA (permission bugreport_statusQA) may only
   take a bug out of Retest — to Open/Blocked/Resolved/Closed — always with a note.
   Moving into Retest always needs a note (evidence attachment enforced in bugreport.js).
   Any other move needs a note. Returns { ok, needNote }. */
function statusTransitionRule(from, to, isQA){
  const DEV_FLOW = ['OPEN', 'IN_PROGRESS', 'RETEST'], QA_TARGETS = ['OPEN', 'BLOCKED', 'RESOLVED', 'CLOSED', 'REJECTED'];
  if (isQA) return { ok: from === 'RETEST' && QA_TARGETS.includes(to), needNote: true };
  return { ok: true, needNote: to === 'RETEST' || !(DEV_FLOW.includes(from) && DEV_FLOW.includes(to)) };
}
// Same split for test cases: `id` = internal key, `code` = LOG-0001 shown, numbered per workspace + module prefix.
/* List sorting: the "id" column sorts by the number people see (not the random
   internal key), and numbers compare naturally so LOG-0002 < LOG-0010. */
function compareRows(a, b, sortKey, sortDir, codeOf){
  const val = r => (sortKey === 'id' ? codeOf(r) : r[sortKey]) ?? '';
  const cmp = String(val(a)).localeCompare(String(val(b)), 'id', { numeric: true, sensitivity: 'base' });
  return sortDir === 'asc' ? cmp : -cmp;
}
function tcCode(t){ return (t && (t.code || t.id)) || ''; }
// Workspace a file belongs to — the scope for per-workspace numbering (null = shared file).
function fileWorkspace(fileId){ const f = (App.state.files || []).find(x => x.id === fileId); return (f && f.workspaceId) || null; }
/* Approval on/off is per workspace (admin sets it on the Workspace form). Workspace of the
   file, or the active one when no file; files without a workspace and old workspaces = on. */
function approvalEnabled(fileId){
  const ws = Auth.findWorkspace(fileId ? fileWorkspace(fileId) : Auth.currentWorkspaceId());
  return !ws || ws.approval !== false;
}

const IdGen = {
  /* Next display number in a workspace = highest number still in use there + 1.
     Computed from live data (no stored counter), so deleting test cases / bugs
     frees their numbers: delete all -> back to 0001. Gaps in the middle stay
     (nothing is renumbered — people refer to these numbers). */
  nextInScope(prefix, codesInScope){
    const re = new RegExp(`^${prefix}-(\\d+)$`);
    const max = (codesInScope || []).reduce((m, c) => {
      const hit = String(c).match(re);
      return hit ? Math.max(m, parseInt(hit[1], 10)) : m;
    }, 0);
    return `${prefix}-${String(max + 1).padStart(4, '0')}`;
  },
  /* Same display number twice in one workspace (file moved in, or two users saving at
     once) -> later copies get the next free number. Only `code` changes; rows are never
     removed and the internal id (used by links) stays. Rows of `lastFileId` (a file just
     moved) give way first, so the target workspace keeps its numbers. */
  dedupe(items, codeOf, scopeOf, lastFileId){
    const used = {}, seen = {}, changes = [];
    items.forEach(x => (used[scopeOf(x) || ''] ||= new Set()).add(codeOf(x)));
    const moved = x => lastFileId != null && x.fileId === lastFileId;
    items.filter(x => !moved(x)).concat(items.filter(moved)).forEach(x => {
      const scope = scopeOf(x) || '', code = codeOf(x), s = (seen[scope] ||= new Set());
      const m = String(code).match(/^([A-Z]+)-\d+$/);
      if (m && s.has(code)){
        const to = this.nextInScope(m[1], [...used[scope]]);
        used[scope].add(to); s.add(to); x.code = to;
        changes.push({ from: code, to });
      } else s.add(code);
    });
    return changes;
  },
  uid(prefix){ return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`; },
  next(prefix){
    const counters = Storage.get(STORAGE_KEYS.COUNTERS, {});
    const current = (counters[prefix] || 0) + 1;
    counters[prefix] = current;
    Storage.set(STORAGE_KEYS.COUNTERS, counters);
    return `${prefix}-${String(current).padStart(4, '0')}`;
  },
  // Keeps counters in sync with imported data so new IDs never collide.
  syncFromExisting(prefix, existingIds){
    const counters = Storage.get(STORAGE_KEYS.COUNTERS, {});
    let max = counters[prefix] || 0;
    existingIds.forEach(id => {
      const m = String(id).match(new RegExp(`^${prefix}-(\\d+)$`));
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    counters[prefix] = max;
    Storage.set(STORAGE_KEYS.COUNTERS, counters);
  },
  // Test Case IDs use a per-module prefix (e.g. LOG-0001), so sync each
  // distinct prefix found in existing IDs instead of one fixed prefix.
  syncAllFromExisting(existingIds){
    const byPrefix = {};
    existingIds.forEach(id => {
      const m = String(id).match(/^([A-Z]+)-(\d+)$/);
      if (!m) return;
      (byPrefix[m[1]] ||= []).push(id);
    });
    Object.keys(byPrefix).forEach(prefix => this.syncFromExisting(prefix, byPrefix[prefix]));
  }
};

/* Abbreviates a Module name into a 3-letter Test Case ID prefix.
   "Login" -> "LOG", "User Management" -> initials "UM" + extra letters -> "UMS". */
function moduleAbbrev(module){
  const words = String(module || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return 'TC';
  const initials = words.map(w => w[0].toUpperCase());
  if (initials.length >= 3) return initials.slice(0, 3).join('');
  const extra = words.flatMap(w => w.slice(1).toUpperCase().split(''));
  return initials.concat(extra).slice(0, 3).join('').padEnd(3, 'X');
}

/* ---------- Toast notifications ---------- */
const Toast = {
  container(){
    let el = document.getElementById('toastStack');
    if(!el){
      el = document.createElement('div');
      el.id = 'toastStack';
      el.className = 'toast-stack';
      document.body.appendChild(el);
    }
    return el;
  },
  show(message, type = 'info', opts = {}){
    const stack = this.container();
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    const icon = { success:'✓', error:'⚠', info:'ℹ' }[type] || 'ℹ';
    toast.innerHTML = `<span>${icon}</span><span>${escapeHtml(message)}</span>`;
    if(opts.undo){
      const undoBtn = document.createElement('span');
      undoBtn.className = 'undo';
      undoBtn.textContent = 'UNDO';
      undoBtn.onclick = () => { opts.undo(); toast.remove(); };
      toast.appendChild(undoBtn);
    }
    stack.appendChild(toast);
    setTimeout(() => {
      toast.style.transition = 'opacity .25s';
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 250);
    }, opts.duration || 4000);
  }
};

/* Close a dialog on backdrop click — but only when the click actually
   started AND ended on the backdrop. A plain `click` listener alone closes
   the modal if the user drags to select text inside it and the drag ends
   up releasing the mouse outside (over the backdrop), silently discarding
   whatever they'd typed. */
function bindBackdropClose(overlay, onClose){
  let downOnBackdrop = false;
  overlay.addEventListener('mousedown', e => { downOnBackdrop = e.target === overlay; });
  overlay.addEventListener('click', e => { if (downOnBackdrop && e.target === overlay) onClose(); });
}

/* Makes a filter <select> searchable: the select stays (hidden) as the source of
   truth — modules keep rebuilding its options and listening to its 'change' —
   and a trigger + inline search list is shown instead. Inline (not a .dropdown)
   so it works inside the Filter dropdown panel without closing it. */
function searchableSelect(select, placeholder = 'Cari...'){
  const wrap = document.createElement('div');
  wrap.className = 'combobox filter-combo';
  wrap.innerHTML = `
    <button type="button" class="combobox-trigger filter-select"><span class="filter-combo-label"></span><span class="arrow">▾</span></button>
    <div class="filter-combo-panel" hidden>
      <div class="search-box"><span>🔎</span><input type="text" placeholder="${escapeHtml(placeholder)}"></div>
      <div class="combobox-list"></div>
    </div>`;
  select.style.display = 'none';
  select.after(wrap);
  const trigger = wrap.querySelector('.combobox-trigger');
  const panel = wrap.querySelector('.filter-combo-panel');
  const input = panel.querySelector('input');
  const list = panel.querySelector('.combobox-list');
  const sync = () => {
    const opt = select.options[select.selectedIndex];
    wrap.querySelector('.filter-combo-label').textContent = opt ? opt.textContent : '';
  };
  const close = () => { panel.hidden = true; wrap.classList.remove('open'); };
  const pick = value => {
    select.value = value;
    close(); sync();
    select.dispatchEvent(new Event('change'));
  };
  // Keyboard: ↑/↓ moves the highlighted option, Enter picks it.
  let active = -1;
  const options = () => [...list.querySelectorAll('.combobox-option')];
  const setActive = i => {
    const all = options();
    if (!all.length){ active = -1; return; }
    active = (i + all.length) % all.length;
    all.forEach((o, n) => { o.classList.toggle('active', n === active); o.setAttribute('aria-selected', n === active); });
    all[active].scrollIntoView({ block: 'nearest' });
  };
  const renderList = () => {
    const q = input.value.trim().toLowerCase();
    const opts = [...select.options].filter(o => !q || o.value === '' || o.textContent.toLowerCase().includes(q));
    const hasMatch = opts.some(o => o.value !== '');
    list.innerHTML = opts.map(o => `<button type="button" class="combobox-option" role="option" tabindex="-1" data-value="${escapeHtml(o.value)}">${escapeHtml(o.textContent)}</button>`).join('') +
      (q && !hasMatch ? `<div class="combobox-empty"><p>Tidak ditemukan.</p></div>` : '');
    // Searching -> first match; otherwise start on the current selection.
    const idx = q ? opts.findIndex(o => o.value !== '') : opts.findIndex(o => o.value === select.value);
    setActive(idx < 0 ? 0 : idx);
  };
  trigger.addEventListener('click', () => {
    if (!panel.hidden) return close();
    panel.hidden = false; wrap.classList.add('open');
    input.value = ''; renderList(); input.focus();
  });
  input.addEventListener('input', renderList);
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape'){ e.stopPropagation(); close(); trigger.focus(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp'){
      e.preventDefault();
      setActive(active + (e.key === 'ArrowDown' ? 1 : -1));
    }
    if (e.key === 'Enter'){
      e.preventDefault();
      const o = options()[active];
      if (o) pick(o.dataset.value);
    }
  });
  list.addEventListener('click', e => { const o = e.target.closest('.combobox-option'); if (o) pick(o.dataset.value); });
  list.addEventListener('mousemove', e => {
    const o = e.target.closest('.combobox-option');
    if (o){ const i = options().indexOf(o); if (i !== active) setActive(i); }
  });
  document.addEventListener('click', e => { if (!wrap.contains(e.target)) close(); });
  // Options are rebuilt on every render (and reset sets .value): keep the label current.
  new MutationObserver(sync).observe(select, { childList: true });
  select.addEventListener('change', sync);
  select.addEventListener('sync', sync); // programmatic reset without firing the page's change handler
  sync();
  return { sync };
}

// Read-only notice with a bullet list (e.g. import errors). Closes via ✕ or backdrop.
function listDialog(title, items, message = '', ok = false){
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay confirm-modal active';
  overlay.innerHTML = `
    <div class="modal">
      <button class="close-x" style="float:right;">✕</button>
      ${ok ? '<div class="icon-warn icon-ok">✓</div>' : '<div class="icon-warn">!</div>'}
      <h2 style="margin:0 0 6px;">${escapeHtml(title)}</h2>
      ${items.length ? `<ul class="confirm-list">${items.map(x => `<li>${escapeHtml(x)}</li>`).join('')}</ul>` : ''}
      ${message ? `<p class="text-dim" style="font-size:13px;">${escapeHtml(message)}</p>` : ''}
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('.close-x').onclick = () => overlay.remove();
  bindBackdropClose(overlay, () => overlay.remove());
}

// Import outcome: three cards (same data skipped / imported / failed) + the failure reasons.
function importResultDialog({ same, added, failed, errors = [], updated = null }){
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay confirm-modal active';
  const card = (cls, n, label) => `<div class="import-card ${cls}"><b>${n}</b><span>${label}</span></div>`;
  overlay.innerHTML = `
    <div class="modal">
      <button class="close-x" style="float:right;">✕</button>
      <h2 style="margin:0 0 12px;">Hasil Import</h2>
      <div class="import-cards">
        ${card('same', same, 'Data sama')}
        ${updated != null ? card('ok', updated, 'Diperbarui') : ''}
        ${card('ok', added, 'Berhasil di-import')}
        ${card('fail', failed, 'Gagal')}
      </div>
      ${errors.length ? `<ul class="confirm-list">${errors.map(x => `<li>${escapeHtml(x)}</li>`).join('')}</ul>
        <p class="text-dim" style="font-size:13px;">Perbaiki baris yang gagal lalu import ulang file yang sama — data yang sudah masuk otomatis di-skip.</p>` : ''}
    </div>`;
  document.body.appendChild(overlay);
  overlay.querySelector('.close-x').onclick = () => overlay.remove();
  bindBackdropClose(overlay, () => overlay.remove());
}

/* ---------- Confirm dialog (returns a Promise<boolean>) ---------- */
function confirmDialog(title, message, confirmLabel = 'Hapus'){
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay confirm-modal active';
    overlay.innerHTML = `
      <div class="modal">
        <div class="icon-warn">!</div>
        <h2 style="margin:0 0 6px;">${escapeHtml(title)}</h2>
        <p class="text-dim" style="font-size:13px;">${escapeHtml(message)}</p>
        <div class="modal-footer" style="justify-content:center;">
          <button class="btn" id="cancelConfirm">Batal</button>
          <button class="btn danger" id="okConfirm">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    overlay.querySelector('#cancelConfirm').onclick = () => { overlay.remove(); resolve(false); };
    overlay.querySelector('#okConfirm').onclick = () => { overlay.remove(); resolve(true); };
    bindBackdropClose(overlay, () => { overlay.remove(); resolve(false); });
  });
}

/* Form closed with unsaved edits -> Promise<'save'|'discard'|'stay'>.
   Backdrop / ✕ / Esc = 'stay' (keep editing), the safe default. */
function unsavedChangesDialog(){
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay confirm-modal active';
    overlay.innerHTML = `
      <div class="modal">
        <div class="icon-warn">!</div>
        <h2 style="margin:0 0 6px;">Perubahan belum disimpan</h2>
        <p class="text-dim" style="font-size:13px;">Simpan perubahan, buang, atau lanjut mengedit?</p>
        <div class="modal-footer" style="justify-content:center; flex-wrap:wrap;">
          <button class="btn" data-choice="stay">Lanjut Edit</button>
          <button class="btn danger" data-choice="discard">Buang</button>
          <button class="btn primary" data-choice="save">Simpan</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const done = choice => { overlay.remove(); document.removeEventListener('keydown', onKey, true); resolve(choice); };
    const onKey = e => { if (e.key === 'Escape'){ e.stopPropagation(); done('stay'); } };
    document.addEventListener('keydown', onKey, true);
    overlay.querySelectorAll('[data-choice]').forEach(btn => { btn.onclick = () => done(btn.dataset.choice); });
    bindBackdropClose(overlay, () => done('stay'));
    overlay.querySelector('[data-choice="save"]').focus();
  });
}

/* ---------- Prompt dialog (returns a Promise<string|null>) ----------
   Optional `validate(value)` returns an error string to block closing and
   show it inline under the input, or falsy to accept. */
function promptDialog(title, placeholder = '', defaultValue = '', confirmLabel = 'Simpan', validate = null){
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay confirm-modal active';
    overlay.innerHTML = `
      <div class="modal">
        <h2 style="margin:0 0 14px;">${escapeHtml(title)}</h2>
        <div class="field">
          <input type="text" id="promptDialogInput" placeholder="${escapeHtml(placeholder)}" value="${escapeHtml(defaultValue)}">
          <p class="combobox-error" id="promptDialogError" style="display:none;"></p>
        </div>
        <div class="modal-footer" style="justify-content:center;">
          <button class="btn" id="cancelPrompt">Batal</button>
          <button class="btn primary" id="okPrompt">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const input = overlay.querySelector('#promptDialogInput');
    const errorEl = overlay.querySelector('#promptDialogError');
    input.focus(); input.select();
    const close = (value) => { overlay.remove(); resolve(value); };
    const showError = (msg) => {
      errorEl.textContent = msg;
      errorEl.style.display = 'block';
      input.classList.add('input-invalid');
    };
    const submit = () => {
      const value = input.value.trim() || null;
      if (value && validate){
        const err = validate(value);
        if (err){ showError(err); return; }
      }
      close(value);
    };
    input.addEventListener('input', () => { errorEl.style.display = 'none'; input.classList.remove('input-invalid'); });
    overlay.querySelector('#cancelPrompt').onclick = () => close(null);
    overlay.querySelector('#okPrompt').onclick = submit;
    input.addEventListener('keydown', e => { if (e.key === 'Enter'){ e.preventDefault(); submit(); } });
    bindBackdropClose(overlay, () => close(null));
  });
}

/* ---------- New-file dialog for Admin (name + target workspace) ----------
   workspaces: [{ id, name }]. Returns Promise<{name, workspaceId}|null>. */
function fileCreateDialog(workspaces){
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay confirm-modal active';
    overlay.innerHTML = `
      <div class="modal" style="text-align:left;">
        <h2 style="margin:0 0 14px;">File Baru</h2>
        <div class="field">
          <label>Nama File</label>
          <input type="text" id="fileCreateName" placeholder="misal: Sprint 12">
          <p class="combobox-error" id="fileCreateError" style="display:none;"></p>
        </div>
        <div class="field">
          <label>Workspace</label>
          <select id="fileCreateWorkspace">
            <option value="">(Semua / Shared)</option>
            ${workspaces.map(w => `<option value="${escapeHtml(w.id)}">${escapeHtml(w.name)}</option>`).join('')}
          </select>
        </div>
        <div class="modal-footer" style="justify-content:center;">
          <button class="btn" id="cancelFileCreate">Batal</button>
          <button class="btn primary" id="okFileCreate">Buat File</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const nameInput = overlay.querySelector('#fileCreateName');
    const wsSelect = overlay.querySelector('#fileCreateWorkspace');
    const errorEl = overlay.querySelector('#fileCreateError');
    nameInput.focus();
    const close = (value) => { overlay.remove(); resolve(value); };
    const submit = () => {
      const name = nameInput.value.trim();
      if (!name){ errorEl.textContent = 'Nama file wajib diisi.'; errorEl.style.display = 'block'; nameInput.classList.add('input-invalid'); return; }
      close({ name, workspaceId: wsSelect.value || null });
    };
    nameInput.addEventListener('input', () => { errorEl.style.display = 'none'; nameInput.classList.remove('input-invalid'); });
    nameInput.addEventListener('keydown', e => { if (e.key === 'Enter'){ e.preventDefault(); submit(); } });
    overlay.querySelector('#cancelFileCreate').onclick = () => close(null);
    overlay.querySelector('#okFileCreate').onclick = submit;
    bindBackdropClose(overlay, () => close(null));
  });
}

/* ---------- File edit dialog: rename + share in one modal ----------
   Returns Promise<{name, sharedWith}|null>. The sharing section is only
   rendered when `canShare` is true — otherwise sharedWith passes through
   unchanged (rename-only, e.g. a workspace member editing their own file
   without share permission, or a legacy/shared file with no single owner). */
/* Admin also picks the owning workspace: '' = Semua workspace (visible to everyone),
   or move the file — and its test cases / bugs — into one workspace. */
function fileEditDialog(file, canShare, workspaces){
  return new Promise(resolve => {
    const canMove = Auth.isAdmin();
    const shared = new Set(file.sharedWith || []);
    const others = canShare ? workspaces.filter(w => w.id !== file.workspaceId) : [];
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay confirm-modal active';
    overlay.innerHTML = `
      <div class="modal" style="text-align:left; max-width:380px;">
        <h2 style="margin:0 0 14px;">Edit File</h2>
        <div class="field">
          <label>Nama File</label>
          <input type="text" id="fileEditName" value="${escapeHtml(file.name)}">
          <p class="combobox-error" id="fileEditError" style="display:none;"></p>
        </div>
        ${canMove ? `
        <div class="field">
          <label>Workspace Pemilik</label>
          <select id="fileEditWorkspace">
            <option value="">Semua workspace</option>
            ${workspaces.map(w => `<option value="${escapeHtml(w.id)}" ${w.id === file.workspaceId ? 'selected' : ''}>${escapeHtml(w.name)}</option>`).join('')}
          </select>
        </div>` : ''}
        ${canShare ? `
        <div class="field" style="margin-bottom:0;">
          <label>Share ke Workspace</label>
          <div class="checklist-dialog-list" style="margin-bottom:0;">
            ${others.length ? others.map(w => `
              <label class="checklist-dialog-item">
                <input type="checkbox" class="checkbox" data-share-id="${escapeHtml(w.id)}" ${shared.has(w.id) ? 'checked' : ''}>
                <span>${escapeHtml(w.name)}</span>
              </label>`).join('') : `<p class="text-faint" style="font-size:13px; padding:8px 0; margin:0;">Belum ada workspace lain.</p>`}
          </div>
        </div>` : ''}
        <div class="modal-footer" style="justify-content:center;">
          <button class="btn" id="cancelFileEdit">Batal</button>
          <button class="btn primary" id="okFileEdit">Simpan</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const nameInput = overlay.querySelector('#fileEditName');
    const errorEl = overlay.querySelector('#fileEditError');
    nameInput.focus(); nameInput.select();
    const close = (value) => { overlay.remove(); resolve(value); };
    nameInput.addEventListener('input', () => { errorEl.style.display = 'none'; nameInput.classList.remove('input-invalid'); });
    overlay.querySelector('#cancelFileEdit').onclick = () => close(null);
    overlay.querySelector('#okFileEdit').onclick = () => {
      const name = nameInput.value.trim();
      if (!name){ errorEl.textContent = 'Nama file wajib diisi.'; errorEl.style.display = 'block'; nameInput.classList.add('input-invalid'); return; }
      const sharedWith = canShare
        ? [...overlay.querySelectorAll('[data-share-id]:checked')].map(el => el.dataset.shareId)
        : (file.sharedWith || []);
      const workspaceId = canMove ? (overlay.querySelector('#fileEditWorkspace').value || null) : (file.workspaceId || null);
      close({ name, sharedWith: sharedWith.filter(id => id !== workspaceId), workspaceId });
    };
    bindBackdropClose(overlay, () => close(null));
  });
}

/* ---------- Checklist dialog (returns a Promise<string[]|null>) ----------
   options: [{ id, label, checked }] */
function checklistDialog(title, options, confirmLabel = 'Simpan'){
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'modal-overlay checklist-modal active';
    overlay.innerHTML = `
      <div class="modal">
        <h2 style="margin:0 0 14px;">${escapeHtml(title)}</h2>
        <div class="checklist-dialog-list">
          ${options.length ? options.map(o => `
            <label class="checklist-dialog-item">
              <input type="checkbox" class="checkbox" data-share-id="${escapeHtml(o.id)}" ${o.checked ? 'checked' : ''}>
              <span>${escapeHtml(o.label)}</span>
            </label>`).join('') : `<p class="text-faint" style="font-size:13px; padding:8px 0;">Belum ada workspace lain.</p>`}
        </div>
        <div class="modal-footer">
          <button class="btn" id="cancelChecklist">Batal</button>
          <button class="btn primary" id="okChecklist">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const close = (value) => { overlay.remove(); resolve(value); };
    overlay.querySelector('#cancelChecklist').onclick = () => close(null);
    overlay.querySelector('#okChecklist').onclick = () => {
      const ids = [...overlay.querySelectorAll('[data-share-id]:checked')].map(el => el.dataset.shareId);
      close(ids);
    };
    bindBackdropClose(overlay, () => close(null));
  });
}

/* ---------- Small helpers ---------- */
// Login name shown in the UI; data keeps the full email (notifications match on it).
function userName(email){ return String(email || '').split('@')[0]; }

function escapeHtml(str){
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

/* Escape then turn http(s) URLs into clickable links (opens in a new tab). */
function linkify(str){
  return escapeHtml(str).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
}

/* Dev team quality metric: how fast bugs go from reported (Open) to Closed,
   based on the status-change activity log recorded in bugreport.js. Only
   bugs currently Closed with a logged "-> Closed" transition count — bugs
   without activity (imported/seeded data) can't be measured and are skipped. */
function computeBugResolutionStats(bugs){
  const durations = [];
  (bugs || []).forEach(b => {
    if (b.status !== 'Closed' || !b.reportDate) return;
    const closedEntries = (b.activity || []).filter(a => a.to === 'Closed');
    if (!closedEntries.length) return;
    const ms = new Date(closedEntries[closedEntries.length - 1].at) - new Date(b.reportDate);
    if (ms > 0) durations.push(ms);
  });
  const avgHours = durations.length ? (durations.reduce((a, b) => a + b, 0) / durations.length) / 3600000 : 0;
  return { resolvedCount: durations.length, avgHours };
}

function formatDuration(hours){
  if (!hours) return '-';
  if (hours < 24) return `${hours.toFixed(1)} jam`;
  return `${(hours / 24).toFixed(1)} hari`;
}

/* Turns a plain-text "Test Step" cell from an imported Excel/CSV file into the
   HTML the Steps rich-text editor (Quill) expects. If most lines already start
   with a number ("1.", "2)", ...), it becomes a real <ol> so imported steps
   show up numbered without the user having to reformat them by hand. */
function textToStepsHtml(raw){
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (/<[a-z][\s\S]*>/i.test(text)) return text; // already HTML (e.g. re-imported export)
  const lines = text.split(/\r\n|\r|\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return '';
  const numberedRe = /^\d+[.\)]\s*/;
  const numberedCount = lines.filter(l => numberedRe.test(l)).length;
  if (numberedCount >= Math.ceil(lines.length * 0.6)){
    return '<ol>' + lines.map(l => `<li>${escapeHtml(l.replace(numberedRe, ''))}</li>`).join('') + '</ol>';
  }
  return lines.map(l => `<p>${escapeHtml(l)}</p>`).join('');
}

/* Steps HTML is shown as HTML, and textToStepsHtml passes text that already looks
   like HTML straight through — so render it through an allowlist: only list /
   paragraph / basic formatting tags survive, and every attribute except Quill's
   list/indent markers is dropped (no on*=, href=javascript:, style...). Anything
   else keeps just its text. */
function safeStepsHtml(html){
  const ALLOWED = new Set(['P', 'OL', 'UL', 'LI', 'BR', 'B', 'STRONG', 'I', 'EM', 'U']);
  const KEEP_ATTRS = new Set(['class', 'data-list']);
  const tpl = document.createElement('template');
  tpl.innerHTML = String(html || '');
  const clean = node => [...node.childNodes].forEach(child => {
    if (child.nodeType === 3) return;
    if (child.nodeType !== 1 || ['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'TEMPLATE'].includes(child.tagName)){ child.remove(); return; }
    clean(child);
    if (!ALLOWED.has(child.tagName)){ child.replaceWith(...child.childNodes); return; }
    [...child.attributes].forEach(a => { if (!KEEP_ATTRS.has(a.name)) child.removeAttribute(a.name); });
  });
  clean(tpl.content);
  return tpl.innerHTML;
}

function stripHtml(html){
  const d = document.createElement('div');
  d.innerHTML = html || '';
  return d.textContent || '';
}

/* Reverse of textToStepsHtml — for export. Plain stripHtml() drops <ol>/<ul>
   numbering (textContent has no idea it was a list), so a numbered Steps
   field would export blank of numbers. Walk top-level <li>/<p>/<br> blocks
   and re-number them as plain text lines instead. */
function stepsHtmlToText(html){
  if (!html) return '';
  const d = document.createElement('div');
  d.innerHTML = html;
  const lists = d.querySelectorAll('ol, ul');
  lists.forEach(list => {
    const ordered = list.tagName === 'OL';
    [...list.children].forEach((li, i) => {
      li.textContent = `${ordered ? `${i + 1}. ` : '- '}${li.textContent}`;
    });
  });
  [...d.querySelectorAll('p, li, br')].forEach(el => el.after(document.createTextNode('\n')));
  return (d.textContent || '').replace(/\n{2,}/g, '\n').trim();
}

/* Heuristic ID/EN detection via common stopword counting — good enough to
   pick a translate direction without a paid language-detection API. */
const ID_STOPWORDS = ['yang','dan','atau','tidak','untuk','dengan','adalah','ini','itu','pada','akan','dari','ke','di','sudah','belum','harus','bisa','dapat','maka'];
const EN_STOPWORDS = ['the','and','or','not','for','with','is','are','this','that','on','will','from','to','in','already','must','can','should','then'];
function detectLang(text){
  const words = String(text || '').toLowerCase().split(/\W+/).filter(Boolean);
  let idScore = 0, enScore = 0;
  words.forEach(w => { if (ID_STOPWORDS.includes(w)) idScore++; if (EN_STOPWORDS.includes(w)) enScore++; });
  return enScore > idScore ? 'en' : 'id';
}

/* Row action kebab menu: wraps a list of `<button data-...>` action items
   (rendered exactly as before) behind a single "⋮" toggle so dense action
   columns (Bug Report, Master Status, User Management, Role Permission,
   Workspace) don't show every action inline. */
function actionMenu(itemsHtml){
  return `<div class="action-menu">
    <button type="button" class="action-menu-btn" title="Aksi">⋮</button>
    <div class="action-menu-list">${itemsHtml}</div>
  </div>`;
}

function positionActionMenu(menu){
  const btn = menu.querySelector('.action-menu-btn');
  const list = menu.querySelector('.action-menu-list');
  const r = btn.getBoundingClientRect();
  list.style.top = `${r.bottom + 4}px`;
  list.style.left = 'auto';
  list.style.right = `${window.innerWidth - r.right}px`;
  const listRect = list.getBoundingClientRect();
  if (listRect.bottom > window.innerHeight){
    list.style.top = `${r.top - listRect.height - 4}px`;
  }
}

document.addEventListener('click', e => {
  const btn = e.target.closest('.action-menu-btn');
  document.querySelectorAll('.action-menu.open').forEach(m => {
    if (!btn || m !== btn.closest('.action-menu')) m.classList.remove('open');
  });
  if (btn){
    const menu = btn.closest('.action-menu');
    const wasOpen = menu.classList.contains('open');
    menu.classList.toggle('open');
    if (!wasOpen) positionActionMenu(menu);
  } else if (e.target.closest('.action-menu-list')) {
    document.querySelectorAll('.action-menu.open').forEach(m => m.classList.remove('open'));
  }
});
window.addEventListener('scroll', () => {
  document.querySelectorAll('.action-menu.open').forEach(m => m.classList.remove('open'));
}, true);

async function translateText(text, langpair){
  const trimmed = String(text || '').trim();
  if (!trimmed) return '';
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(trimmed)}&langpair=${langpair}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Translate API error');
  const data = await res.json();
  return data?.responseData?.translatedText || trimmed;
}

function debounce(fn, wait = 250){
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), wait); };
}

function formatDate(iso){
  if(!iso) return '-';
  const d = new Date(iso);
  if(isNaN(d)) return iso;
  return d.toLocaleDateString('id-ID', { day:'2-digit', month:'short', year:'numeric' });
}

function formatDateTime(iso){
  if(!iso) return '-';
  const d = new Date(iso);
  if(isNaN(d)) return iso;
  return d.toLocaleString('id-ID', { day:'2-digit', month:'short', year:'numeric', hour:'2-digit', minute:'2-digit' });
}

function todayISO(){ return new Date().toISOString().slice(0,10); }

function nowISO(){ return new Date().toISOString(); }

/* Export file name: <Workspace>_<File>_<kind>_<date>.<ext>. Workspace comes from the open
   file (else the active workspace); no open file (search across files / Export page) = "Semua File". */
function exportFileName(kind, fileId, ext){
  const file = fileId && (App.state.files || []).find(f => f.id === fileId);
  const wsId = (file && file.workspaceId) || WorkspacePicker.activeRaw();
  const clean = v => String(v || '').replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim();
  return [clean(wsId ? WorkspacePicker.nameOf(wsId) : ''), clean(file ? file.name : 'Semua File'), kind, todayISO()]
    .filter(Boolean).join('_') + '.' + ext;
}

function downloadBlob(content, filename, mime){
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

/* Convert an array of objects to CSV text (handles quoting/commas). */
function arrayToCSV(rows, columns){
  const header = columns.map(c => c.label).join(',');
  const lines = rows.map(row => columns.map(c => {
    let v = row[c.key];
    if (v === null || v === undefined) v = '';
    v = String(v).replace(/"/g,'""');
    return `"${v}"`;
  }).join(','));
  return [header, ...lines].join('\r\n');
}

/* Simple highlight for realtime search matches (used in a couple tables). */
function highlight(text, term){
  if(!term) return escapeHtml(text ?? '');
  const t = escapeHtml(String(text ?? ''));
  const safeTerm = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return t.replace(new RegExp(safeTerm, 'ig'), m => `<mark>${m}</mark>`);
}
