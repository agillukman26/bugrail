/* ==========================================================
   reportqa.js — "Report QA": what a QA did in a date range,
   parsed from the Activity Log labels (ActivityLog.record call
   sites in testcase.js / bugreport.js). Module comes from the
   current test case / bug with that code. Built for a manager:
   a plain-language summary first, numbers next, raw log folded.
   ========================================================== */

const ReportQAModule = {
  filters: { fileId: '', user: '', dateFrom: '', dateTo: '' },
  NO_MODULE: '(tanpa module)',
  STATUS_KEY: { Passed: 'passed', Failed: 'failed', Blocked: 'blocked', Retest: 'retest' },
  KIND_LABEL: { create: 'Buat Test Case', edit: 'Edit Test Case', run: 'Run Test Case', approve: 'Approve', reject: 'Reject', bug: 'Bug Dibuat', bugStatus: 'Update Status Bug' },

  // Activity ts is a full ISO time, so the day can be the user's local day (WIB), not UTC.
  localDay(iso){ return iso ? new Date(iso).toLocaleDateString('sv-SE') : ''; },

  /* One activity label -> { kind, code?, count?, status? } or null.
     Must match the label texts in ActivityLog.record() calls. */
  parse(label){
    let m;
    if ((m = /^Test Case (\S+) dibuat$/.exec(label))) return { kind: 'create', code: m[1] };
    if ((m = /^(\d+) (?:test case di-import|Test Case digenerate via AI)/.exec(label))) return { kind: 'create', count: +m[1] };
    if ((m = /^Test Case (\S+) diperbarui$/.exec(label))) return { kind: 'edit', code: m[1] };
    if ((m = /^(\d+) test case diperbarui dari import/.exec(label))) return { kind: 'edit', count: +m[1] };
    if ((m = /^Test Case (\S+) di-approve$/.exec(label))) return { kind: 'approve', code: m[1] };
    if ((m = /^Test Case (\S+) di-reject:/.exec(label))) return { kind: 'reject', code: m[1] };
    if ((m = /^Test Case (\S+) status diubah dari \S+ ke (\S+) \(Run\)$/.exec(label))) return { kind: 'run', code: m[1], status: m[2] };
    // Re-run with the same result only logs the new evidence.
    if ((m = /^Test Case (\S+) evidence diubah \(Run\)$/.exec(label))) return { kind: 'run', code: m[1] };
    if ((m = /^(\d+) test case status diubah menjadi (\S+) \(bulk\)$/.exec(label))) return { kind: 'run', count: +m[1], status: m[2] };
    if ((m = /^Bug (\S+) dibuat( dari draft)?$/.exec(label))) return { kind: 'bug', code: m[1] };
    if ((m = /^(\d+) bug report di-import/.exec(label))) return { kind: 'bug', count: +m[1] };
    if ((m = /^Bug (\S+) (status diubah dari|diperbarui \(status)/.exec(label))) return { kind: 'bugStatus', code: m[1] };
    if ((m = /^(\d+) bug status diubah menjadi .+? \(bulk\)/.exec(label))) return { kind: 'bugStatus', count: +m[1] };
    return null;
  },

  entries(){
    const { user, dateFrom, dateTo } = this.filters;
    const ws = Auth.currentWorkspaceId();
    return (App.state.activityLog || []).filter(e => {
      if (user && e.actorEmail !== user) return false;
      if (ws && e.workspaceId && e.workspaceId !== ws) return false;
      const day = this.localDay(e.ts);
      return (!dateFrom || day >= dateFrom) && (!dateTo || day <= dateTo);
    }).sort((a, b) => a.ts.localeCompare(b.ts));
  },

  blank(){ return { create: 0, edit: 0, run: 0, passed: 0, failed: 0, blocked: 0, retest: 0, approve: 0, reject: 0, bug: 0, bugStatus: 0 }; },
  // Total work = every action once. Passed/Failed/... are a breakdown of run, so not added again.
  work(m){ return m.create + m.edit + m.run + m.approve + m.reject + m.bug + m.bugStatus; },

  // One pass over the log: totals, per module and per user share the same counting.
  build(){
    /* code -> item. With a file filter only that file's items are mapped, so a log
       line whose code isn't in the file (or has no code: bulk / import) is skipped.
       ponytail: without a file filter, a code used in two files picks the first. */
    const { fileId } = this.filters;
    const index = (list, codeOf) => {
      const m = new Map();
      list.forEach(x => { if ((!fileId || x.fileId === fileId) && !m.has(codeOf(x))) m.set(codeOf(x), x); });
      return m;
    };
    const tcBy = index(App.state.testcases, tcCode), bugBy = index(App.state.bugs, bugCode);

    const total = this.blank(), modules = {}, users = {};
    const add = (moduleName, email, kind, n, status) => {
      [total, modules[moduleName] = modules[moduleName] || this.blank(), users[email] = users[email] || this.blank()].forEach(b => {
        b[kind] += n;
        const k = kind === 'run' && this.STATUS_KEY[status];
        if (k) b[k] += n;
      });
    };
    const lastRun = new Map(); // kind|user|code -> latest run/edit in range: a test case run or edited 3x counts once
    const rows = [];

    this.entries().forEach(e => {
      const p = this.parse(e.label || '');
      if (!p) return;
      const item = p.code ? (p.kind === 'bug' || p.kind === 'bugStatus' ? bugBy : tcBy).get(p.code) : null;
      if (fileId && !item) return;
      const moduleName = (item && item.module) || this.NO_MODULE;
      const email = e.actorEmail || '-';
      rows.push({ e, p, moduleName });
      if ((p.kind === 'run' || p.kind === 'edit') && p.code) lastRun.set(`${p.kind}|${email}|${p.code}`, { kind: p.kind, moduleName, email, status: p.status || (item && item.status) });
      else add(moduleName, email, p.kind, p.count || 1, p.status);
    });
    lastRun.forEach(r => add(r.moduleName, r.email, r.kind, 1, r.status));

    const sorted = obj => Object.entries(obj).sort((a, b) => this.work(b[1]) - this.work(a[1]) || a[0].localeCompare(b[0]));
    return { total, modules: sorted(modules), users: sorted(users), rows };
  },

  /* "Login (10), Checkout (5), +3 lainnya" — top entries by one counter. */
  topList(list, key, max = 5){
    const hit = list.filter(([, m]) => m[key]);
    const shown = hit.slice(0, max).map(([name, m]) => `${name} (${m[key]})`);
    if (hit.length > max) shown.push(`+${hit.length - max} lainnya`);
    return shown.join(', ');
  },

  /* Plain-language lines for the manager, shared by the page and the copied text. */
  summaryLines({ total: t, modules }){
    const lines = [];
    if (this.work(t)) lines.push(`Total ${this.work(t)} aktivitas: ${t.create} test case dibuat, ${t.edit} test case diedit, ${t.run} run test case, ${t.approve} approve, ${t.reject} reject, ${t.bug} bug dibuat, ${t.bugStatus} update bug.`);
    if (t.create) lines.push(`Membuat ${t.create} test case baru — ${this.topList(modules, 'create')}.`);
    if (t.edit) lines.push(`Mengedit ${t.edit} test case — ${this.topList(modules, 'edit')}.`);
    if (t.run){
      const res = [['Passed', t.passed], ['Failed', t.failed], ['Blocked', t.blocked], ['Retest', t.retest]]
        .filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(', ');
      const modCount = modules.filter(([, m]) => m.run).length;
      lines.push(`Menjalankan ${t.run} test case di ${modCount} module${res ? ` — ${res}` : ''} (pass rate ${Math.round(t.passed / t.run * 100)}%).`);
      lines.push(`Module: ${this.topList(modules, 'run')}.`);
    }
    if (t.approve || t.reject) lines.push(`Validasi hasil testing: ${t.approve} approved, ${t.reject} rejected.`);
    if (t.bug) lines.push(`Membuat ${t.bug} bug baru — ${this.topList(modules, 'bug')}.`);
    if (t.bugStatus) lines.push(`Memperbarui status ${t.bugStatus} bug.`);
    if (!lines.length) lines.push('Tidak ada aktivitas QA tercatat pada rentang ini.');
    return lines;
  },

  rangeLabel(){
    const { dateFrom, dateTo } = this.filters;
    const f = d => d ? formatDate(d) : '…';
    return dateFrom === dateTo ? f(dateFrom) : `${f(dateFrom)} s/d ${f(dateTo)}`;
  },

  /* Count table as plain arrays (page, Excel and PDF all use it): columns that are
     0 everywhere are dropped, last row is the Total. */
  tableData(firstCol, list){
    const cols = [['create','TC Dibuat'], ['edit','TC Diedit'], ['run','Run'], ['passed','Passed'], ['failed','Failed'], ['blocked','Blocked'], ['retest','Retest'],
      ['approve','Approved'], ['reject','Rejected'], ['bug','Bug Dibuat'], ['bugStatus','Update Bug']]
      .filter(([k]) => list.some(([, m]) => m[k]));
    return {
      head: [firstCol, ...cols.map(([, l]) => l), 'Total Aktivitas'],
      body: list.map(([name, m]) => [name, ...cols.map(([k]) => m[k] || 0), this.work(m)]),
      foot: ['Total', ...cols.map(([k]) => list.reduce((s, [, m]) => s + (m[k] || 0), 0)), list.reduce((s, [, m]) => s + this.work(m), 0)]
    };
  },
  table(firstCol, list){
    const { head, body, foot } = this.tableData(firstCol, list);
    const cell = (v, i, tag = 'td') => `<${tag}${i ? ' class="center"' : ''}>${i ? (v || '-') : escapeHtml(v)}</${tag}>`;
    return `<div class="table-wrap"><table class="data-table" style="min-width:0;">
      <thead><tr>${head.map((h, i) => cell(h, i, 'th')).join('')}</tr></thead>
      <tbody>${body.map(r => `<tr>${r.map((v, i) => cell(v, i)).join('')}</tr>`).join('')}
        <tr style="font-weight:700; background:var(--surface-alt);">${foot.map((v, i) => cell(v, i)).join('')}</tr></tbody>
    </table></div>`;
  },

  filterLabel(){
    const f = App.state.files.find(x => x.id === this.filters.fileId);
    return [f ? `File: ${f.name}` : 'Semua File', this.filters.user ? `QA: ${userName(this.filters.user)}` : 'Semua QA', this.rangeLabel()].join(' | ');
  },

  exportExcel(){
    const data = this._last || this.build();
    const sheet = rows => XLSX.utils.aoa_to_sheet(rows);
    const t = ({ head, body, foot }) => sheet([head, ...body, foot]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet([['Report QA'], [this.filterLabel()], [], ...this.summaryLines(data).map(l => [l])]), 'Rangkuman');
    XLSX.utils.book_append_sheet(wb, t(this.tableData('Module', data.modules)), 'Per Module');
    XLSX.utils.book_append_sheet(wb, t(this.tableData('QA', data.users.map(([e, m]) => [userName(e), m]))), 'Per QA');
    XLSX.utils.book_append_sheet(wb, sheet([['Waktu', 'User', 'Jenis', 'Module', 'Detail'],
      ...data.rows.map(({ e, p, moduleName }) => [formatDateTime(e.ts), e.actorEmail || '', this.KIND_LABEL[p.kind], moduleName, e.label])]), 'Rincian');
    XLSX.writeFile(wb, `Report_QA_${this.filters.dateFrom || todayISO()}.xlsx`);
    Toast.show('Export Excel Report QA berhasil.', 'success');
  },

  exportPDF(){
    const data = this._last || this.build();
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();
    const pageW = doc.internal.pageSize.getWidth();
    const ink = [31, 41, 55], dim = [107, 114, 128], line = [222, 226, 232];
    const theme = {
      theme: 'grid', styles: { fontSize: 9 }, margin: { left: 14, right: 14 },
      headStyles: { fillColor: [246, 247, 249], textColor: ink, fontStyle: 'bold', lineColor: line, lineWidth: .3 },
      bodyStyles: { textColor: ink, lineColor: line, lineWidth: .3 },
      footStyles: { fillColor: [246, 247, 249], textColor: ink, fontStyle: 'bold', lineColor: line, lineWidth: .3 },
      columnStyles: { 0: { halign: 'left' } }
    };
    const title = (text, y) => { doc.setFont('helvetica', 'bold'); doc.setFontSize(11.5); doc.setTextColor(...ink); doc.text(text, 14, y); doc.setFont('helvetica', 'normal'); return y + 4; };

    doc.setFont('helvetica', 'bold'); doc.setFontSize(16); doc.setTextColor(...ink);
    doc.text('Report QA', 14, 18);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9); doc.setTextColor(...dim);
    doc.text(this.filterLabel(), 14, 25);
    doc.setDrawColor(...ink); doc.line(14, 28, pageW - 14, 28);

    let y = title('Rangkuman', 37) + 2;
    doc.setFontSize(10); doc.setTextColor(...ink);
    this.summaryLines(data).forEach(l => {
      const wrapped = doc.splitTextToSize(`•  ${l}`, pageW - 28);
      doc.text(wrapped, 14, y); y += wrapped.length * 5 + 1.5;
    });

    const tables = [['Per Module', this.tableData('Module', data.modules)]];
    if (data.users.length > 1) tables.push(['Per QA', this.tableData('QA', data.users.map(([e, m]) => [userName(e), m]))]);
    tables.forEach(([name, td]) => {
      if (!td.body.length) return;
      y = title(name, y + 6);
      doc.autoTable({ startY: y, head: [td.head], body: td.body, foot: [td.foot], showFoot: 'lastPage', ...theme });
      y = doc.lastAutoTable.finalY;
    });

    doc.save(`Report_QA_${this.filters.dateFrom || todayISO()}.pdf`);
    Toast.show('Export PDF Report QA berhasil.', 'success');
  },

  render(){
    const body = document.getElementById('rqaBody');
    if (!this._init){
      this._init = true;
      this.filters.user = Auth.currentEmail() || '';
      this.filters.dateFrom = this.filters.dateTo = this.localDay(nowISO());
    }
    const users = [...new Set((App.state.activityLog || []).map(e => e.actorEmail).filter(Boolean))].sort();
    if (this.filters.user && !users.includes(this.filters.user)) users.unshift(this.filters.user);
    const data = this.build();
    this._last = data;
    const { total: t, modules, rows } = data;
    const who = this.filters.user ? userName(this.filters.user) : 'Semua QA';
    const card = (icon, label, value, sub, color) => Summary.sumCard(icon, label, value, sub, 100, color);
    const userRows = data.users.map(([email, m]) => [userName(email), m]);

    body.innerHTML = `
      <div class="toolbar">
        <select class="filter-select" id="rqaFile">
          <option value="">Semua File</option>
          ${Auth.visibleFiles(App.state.files).map(f => `<option value="${f.id}" ${f.id === this.filters.fileId ? 'selected' : ''}>${escapeHtml(f.name)}</option>`).join('')}
        </select>
        <select class="filter-select" id="rqaUser">
          <option value="">Semua User</option>
          ${users.map(u => `<option value="${escapeHtml(u)}" ${u === this.filters.user ? 'selected' : ''}>${escapeHtml(u)}</option>`).join('')}
        </select>
        <input type="date" class="filter-select" id="rqaDateFrom" value="${this.filters.dateFrom}">
        <span class="text-faint">s/d</span>
        <input type="date" class="filter-select" id="rqaDateTo" value="${this.filters.dateTo}">
        <div class="spacer"></div>
        <button class="btn sm" id="rqaCopyBtn">📋 Salin Rangkuman</button>
        <button class="btn sm" id="rqaExcelBtn">⇩ Export Excel</button>
        <button class="btn sm primary" id="rqaPdfBtn">⇧ Export PDF</button>
      </div>

      <div class="sum-section">
        <div class="sum-section-head"><span class="icon">📝</span><h2 style="color:var(--primary);">RANGKUMAN — ${escapeHtml(who.toUpperCase())}</h2></div>
        <p class="sum-hint">${this.rangeLabel()}</p>
        <ul style="margin:6px 0 0; padding-left:20px; display:flex; flex-direction:column; gap:6px; font-size:14px; line-height:1.5;">
          ${this.summaryLines(data).map(l => `<li>${escapeHtml(l)}</li>`).join('')}
        </ul>
      </div>

      <div class="sum-section">
        <div class="sum-card-grid">
          ${card('📊','Total Aktivitas', this.work(t), 'buat TC + edit TC + run + approve + reject + bug + update bug', 'var(--text)')}
          ${card('📝','Test Case Dibuat', t.create, 'test case baru (manual / import / AI)', 'var(--primary)')}
          ${card('✏️','Test Case Diedit', t.edit, 'test case diubah (dihitung sekali per TC)', 'var(--primary)')}
          ${card('▶️','Test Case Dijalankan', t.run, t.run ? `pass rate ${Math.round(t.passed / t.run * 100)}%` : '-', 'var(--primary)')}
          ${card('🟢','Passed', t.passed, t.run ? `dari ${t.run} run` : '-', 'var(--status-passed)')}
          ${card('✅','Approved', t.approve, 'hasil testing disetujui', 'var(--status-passed)')}
          ${card('❌','Rejected', t.reject, 'hasil testing ditolak', 'var(--status-failed)')}
          ${card('🐞','Bug Dibuat', t.bug, 'bug report baru', 'var(--status-failed)')}
          ${card('🔄','Update Status Bug', t.bugStatus, 'verifikasi / perubahan status', 'var(--status-retest)')}
        </div>
      </div>

      ${!this.filters.user && userRows.length > 1 ? `<div class="card" style="margin-top:18px;">
        <div class="card-head"><h3>Per QA</h3></div>${this.table('QA', userRows)}
      </div>` : ''}

      ${modules.length ? `<div class="card" style="margin-top:18px;">
        <div class="card-head"><h3>Per Module</h3></div>${this.table('Module', modules)}
      </div>` : ''}

      ${rows.length ? `<details class="card" style="margin-top:18px;">
        <summary style="cursor:pointer; font-weight:600;">Lihat rincian aktivitas (${rows.length})</summary>
        <div class="table-wrap" style="margin-top:12px;"><table class="data-table" style="min-width:0;">
          <thead><tr><th>Waktu</th><th>User</th><th>Jenis</th><th>Module</th><th>Detail</th></tr></thead>
          <tbody>${rows.slice().reverse().map(({ e, p, moduleName }) => `<tr>
            <td class="text-dim" style="white-space:nowrap;">${formatDateTime(e.ts)}</td>
            <td>${escapeHtml(userName(e.actorEmail) || '-')}</td>
            <td><span class="badge st-notrun">${this.KIND_LABEL[p.kind]}</span></td>
            <td>${escapeHtml(moduleName)}</td>
            <td class="truncate" style="max-width:420px;" title="${escapeHtml(e.label)}">${escapeHtml(e.label)}</td>
          </tr>`).join('')}</tbody>
        </table></div>
      </details>` : ''}

      <p class="sum-hint" style="margin-top:14px;">Sumber: Activity Log (${ActivityLog.MAX_ENTRIES} aktivitas terakhir). Test case yang di-run / diedit berkali-kali dihitung sekali (run pakai hasil terakhir).${this.filters.fileId ? ' Dengan filter file, aksi bulk / import (tanpa kode test case/bug) tidak ikut terhitung.' : ''}</p>
    `;

    document.getElementById('rqaFile').onchange = e => { this.filters.fileId = e.target.value; this.render(); };
    document.getElementById('rqaUser').onchange = e => { this.filters.user = e.target.value; this.render(); };
    document.getElementById('rqaExcelBtn').onclick = () => this.exportExcel();
    document.getElementById('rqaPdfBtn').onclick = () => this.exportPDF();
    ['rqaDateFrom', 'rqaDateTo'].forEach(id => {
      const el = document.getElementById(id);
      el.onchange = () => { this.filters[id === 'rqaDateFrom' ? 'dateFrom' : 'dateTo'] = el.value; this.render(); };
      el.onclick = () => { if (el.showPicker) el.showPicker(); };
    });
    document.getElementById('rqaCopyBtn').onclick = () => this.copyText();
  },

  // Plain text for chat (WA/Slack): same lines as the page.
  text(){
    const data = this._last || this.build();
    const who = this.filters.user ? userName(this.filters.user) : 'Semua QA';
    const out = [`*Report QA — ${who}*`, this.filterLabel(), '', ...this.summaryLines(data).map(l => `• ${l}`)];
    if (!this.filters.user && data.users.length > 1){
      out.push('', 'Per QA:');
      data.users.forEach(([email, m]) => out.push(`• ${userName(email)}: total ${this.work(m)} — buat TC ${m.create}, edit TC ${m.edit}, run ${m.run} (Passed ${m.passed}, Failed ${m.failed}), approve ${m.approve}, reject ${m.reject}, bug ${m.bug}, update bug ${m.bugStatus}`));
    }
    return out.join('\n');
  },

  async copyText(){
    try {
      await navigator.clipboard.writeText(this.text());
      Toast.show('Rangkuman disalin.', 'success');
    } catch (err) {
      Toast.show('Gagal menyalin teks.', 'error');
    }
  }
};
