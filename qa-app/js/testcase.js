/* ==========================================================
   testcase.js — Test Case module (TestRail/Zephyr-style table)
   ========================================================== */

let stepsEditor = null;

/* Row-action dropdown lives inside .table-wrap (overflow-x:auto), which
   clips any absolutely-positioned child that overflows it — so a panel
   near the bottom of the table got cut off. Escape that by switching the
   panel to viewport-fixed coords anchored to its trigger button. */
function positionRowActionsPanel(btn, panel){
  const r = btn.getBoundingClientRect();
  panel.classList.add('dropdown-panel-fixed');
  panel.style.top = `${r.bottom + 6}px`;
  panel.style.left = 'auto';
  panel.style.right = `${window.innerWidth - r.right}px`;
  const panelHeight = panel.offsetHeight;
  if (r.bottom + 6 + panelHeight > window.innerHeight){
    panel.style.top = `${r.top - panelHeight - 6}px`;
  }
}

const TestCaseModule = {
  STATUS: ['Open', 'Passed', 'Failed', 'Blocked', 'Retest'],
  TYPE_TEST: ['Negative', 'Positive'],

  ui: {
    search: '',
    filters: { module:'', typeTest:'', status:'', approval:'' },
    sortKey: '', sortDir: 'asc', // '' = stored order (creation / import sheet order) until a header is clicked
    page: 1, pageSize: 10,
    selected: new Set(),
    editingId: null,
    executingId: null,
    activeFileId: null
  },

  setSearch(term){ this.ui.search = term; this.ui.page = 1; this.render(); },

  // Display number: module prefix + counter per workspace of the file (LOG-0001 in each workspace).
  nextCode(module, fileId){
    const ws = fileWorkspace(fileId);
    const codes = App.state.testcases.filter(t => fileWorkspace(t.fileId) === ws).map(tcCode);
    return IdGen.nextInScope(moduleAbbrev(module), codes);
  },

  /* ---- files (grouping) ---- */
  files(){ return Auth.visibleFiles(App.state.files); },
  fileCounts(){
    const counts = {};
    App.state.testcases.forEach(t => { if (t.fileId) counts[t.fileId] = (counts[t.fileId] || 0) + 1; });
    return counts;
  },
  fileCount(fileId){ return App.state.testcases.filter(t => t.fileId === fileId).length; },
  openFile(fileId){
    this.ui.activeFileId = fileId; this.ui.page = 1; this.ui.selected.clear();
    this.render();
  },
  backToFiles(){
    this.ui.activeFileId = null; this.ui.search = '';
    const globalSearch = document.getElementById('globalSearch');
    if (globalSearch) globalSearch.value = '';
    this.render();
  },
  createFile(name, workspaceId = Auth.currentWorkspaceId()){
    name = (name || '').trim();
    if (!name) return;
    const file = { id: 'FILE-' + Date.now(), name, workspaceId, createdBy: Auth.currentEmail() || '', createdAt: nowISO() };
    App.state.files.push(file);
    App.saveFiles();
    ActivityLog.record('tc_file_create', `File Test Case "${name}" dibuat`);
    this.renderFileList();
    Toast.show(`File "${name}" dibuat.`, 'success');
  },
  async editFile(fileId){
    const file = this.files().find(f => f.id === fileId);
    if (!file) return;
    const canShare = Auth.canShareFile(file);
    const result = await fileEditDialog(file, canShare, Auth.workspaces());
    if (!result) return;
    const oldName = file.name;
    const oldShared = (file.sharedWith || []).slice().sort();
    const oldWs = file.workspaceId || null;
    file.name = result.name;
    if (canShare || result.workspaceId !== oldWs) file.sharedWith = result.sharedWith;
    file.workspaceId = result.workspaceId;
    if (oldWs !== file.workspaceId) App.fixDuplicateCodes(file.id);
    App.saveFiles();
    if (oldWs !== file.workspaceId) ActivityLog.record('tc_file_move', `File Test Case "${file.name}" dipindah dari ${WorkspacePicker.nameOf(oldWs || WorkspaceCalc.ALL)} ke ${WorkspacePicker.nameOf(file.workspaceId || WorkspaceCalc.ALL)}`);
    if (oldName !== file.name) ActivityLog.record('tc_file_rename', `File Test Case "${oldName}" diganti nama jadi "${file.name}"`);
    const newShared = (file.sharedWith || []).slice().sort();
    if (canShare && JSON.stringify(oldShared) !== JSON.stringify(newShared)){
      ActivityLog.record('tc_file_share', newShared.length
        ? `File Test Case "${file.name}" dibagikan ke ${newShared.length} workspace`
        : `Sharing File Test Case "${file.name}" dihapus`);
    }
    this.render();
    Toast.show(`File "${file.name}" diperbarui.`, 'success');
  },
  async deleteFile(fileId){
    if (!Auth.isAdmin()){ Toast.show('Hanya Admin yang dapat menghapus file.', 'error'); return; }
    const file = this.files().find(f => f.id === fileId);
    const tcCount = App.state.testcases.filter(t => t.fileId === fileId).length;
    const bugCount = App.state.bugs.filter(b => b.fileId === fileId).length;
    const ok = await confirmDialog('Hapus File?', `File "${file.name}" beserta ${tcCount} test case dan ${bugCount} bug di dalamnya akan dihapus permanen.`, 'Hapus');
    if (!ok) return;
    App.deleteFileCascade(fileId);
    ActivityLog.record('tc_file_delete', `File Test Case "${file.name}" dihapus`);
    if (this.ui.activeFileId === fileId) this.ui.activeFileId = null;
    this.render();
    Toast.show(`File "${file.name}" dihapus.`, 'info');
  },

  /* ---- data access ---- */
  all(){
    if (Auth.seesAllWorkspaces()) return App.state.testcases;
    const visibleIds = new Set(this.files().map(f => f.id));
    return App.state.testcases.filter(tc => !tc.fileId || visibleIds.has(tc.fileId));
  },

  filtered(){
    const { search, filters, sortKey, sortDir, activeFileId } = this.ui;
    let rows = this.all().filter(tc => {
      if (activeFileId && tc.fileId !== activeFileId) return false;
      if (search){
        const hay = `${tcCode(tc)} ${tc.module} ${tc.roleUser||''} ${tc.scenario} ${tc.testCase||''} ${tc.preconditions||''} ${stripHtml(tc.steps||'')} ${tc.testData||''} ${tc.expectedResult||''} ${tc.actualResult||''} ${tc.evidence||''} ${tc.approval?.note||''}`.toLowerCase();
        const words = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
        if (!words.every(w => hay.includes(w))) return false;
      }
      if (filters.module && tc.module !== filters.module) return false;
      if (filters.typeTest && tc.typeTest !== filters.typeTest) return false;
      if (filters.status && tc.status !== filters.status) return false;
      // approval filter only counts while its field is shown (approval on for the workspace)
      if (filters.approval && approvalEnabled(activeFileId) && (tc.approval ? tc.approval.result : 'none') !== filters.approval) return false;
      return true;
    });
    if (sortKey) rows.sort((a, b) => compareRows(a, b, sortKey, sortDir, tcCode));
    return rows;
  },

  uniqueValues(field){ return [...new Set(this.all().map(t => t[field]).filter(Boolean))].sort(); },
  // Module filter: modules of the open file, in stored order = import sheet order (not A–Z).
  fileModules(){
    const { activeFileId } = this.ui;
    return [...new Set(this.all().filter(t => !activeFileId || t.fileId === activeFileId).map(t => t.module).filter(Boolean))];
  },

  /* ---- render ---- */
  render(){
    // If the open file was deleted or is no longer shared with this user,
    // fall back to the file list instead of a stuck empty detail view.
    if (this.ui.activeFileId && !this.files().some(f => f.id === this.ui.activeFileId)) this.ui.activeFileId = null;
    const searching = !!this.ui.search;
    const inFile = !!this.ui.activeFileId || searching;
    document.getElementById('tcFileListView').style.display = inFile ? 'none' : 'block';
    document.getElementById('tcFileDetailView').style.display = inFile ? 'block' : 'none';
    document.getElementById('tcNewFileBtn').style.display = Auth.can('testcase_create') ? '' : 'none';
    if (!inFile){ this.renderFileList(); return; }

    const activeFile = this.files().find(f => f.id === this.ui.activeFileId);
    document.getElementById('tcActiveFileName').textContent = activeFile
      ? `📁 ${activeFile.name}`
      : `🔎 Hasil pencarian "${this.ui.search}" (semua file)`;
    this.renderFilterOptions();
    const rows = this.filtered();
    const total = rows.length;
    // Follows search / filter like Excel's status bar: "(25 dari 439 data ditemukan)" while narrowed.
    const fileTotal = activeFile ? this.fileCount(this.ui.activeFileId) : 0;
    document.getElementById('tcActiveFileHint').textContent = activeFile
      ? (total === fileTotal ? `(${fileTotal} test case)` : `(${total} dari ${fileTotal} data ditemukan)`)
      : `${total} hasil ditemukan`;
    const totalPages = Math.max(1, Math.ceil(total / this.ui.pageSize));
    if (this.ui.page > totalPages) this.ui.page = totalPages;
    const start = (this.ui.page - 1) * this.ui.pageSize;
    const pageRows = rows.slice(start, start + this.ui.pageSize);

    const canCreate = Auth.can('testcase_create');
    const canUpdate = Auth.can('testcase_update');
    const canDelete = Auth.can('testcase_delete');
    const canCreateBug = Auth.can('bugreport_create');
    document.getElementById('tcAddBtn').style.display = canCreate ? '' : 'none';
    document.getElementById('tcEmptyAddBtn').style.display = canCreate ? '' : 'none';
    const canImport = canCreate && Auth.can('testcase_import'), canExport = Auth.can('testcase_export');
    document.getElementById('tcImportBtn').style.display = canImport ? '' : 'none';
    document.getElementById('tcImportTemplateMenuBtn').style.display = canImport ? '' : 'none';
    document.getElementById('tcExportExcelBtn').style.display = canExport ? '' : 'none';
    document.getElementById('tcExportCsvBtn').style.display = canExport ? '' : 'none';
    document.getElementById('tcExportDropdown').style.display = canImport || canExport ? '' : 'none';

    const body = document.getElementById('tcTableBody');
    const bulkBar = document.getElementById('tcBulkBar');
    bulkBar.style.display = this.ui.selected.size ? 'flex' : 'none';
    bulkBar.querySelector('.count').textContent = this.ui.selected.size;
    document.getElementById('tcBulkDeleteBtn').style.display = canDelete ? '' : 'none';
    document.getElementById('tcBulkStatusSelect').style.display = canUpdate ? '' : 'none';

    if (!total){
      document.getElementById('tcEmptyState').style.display = 'flex';
      document.getElementById('tcTableWrap').style.display = 'none';
    } else {
      document.getElementById('tcEmptyState').style.display = 'none';
      document.getElementById('tcTableWrap').style.display = 'block';
    }

    const canApprove = Auth.can('testcase_approve');
    const showApproval = approvalEnabled(this.ui.activeFileId);
    document.getElementById('tcApprovalTh').hidden = !showApproval;
    document.getElementById('tcFilterApprovalField').hidden = !showApproval;
    body.innerHTML = pageRows.map(tc => `
      <tr>
        <td><input type="checkbox" class="checkbox tc-row-check" data-id="${tc.id}" ${this.ui.selected.has(tc.id) ? 'checked':''}></td>
        <td class="mono tc-id-link" data-view="${tc.id}" style="cursor:pointer; text-decoration:underline;" title="${escapeHtml(tc.steps ? `Test Step:\n${stripHtml(tc.steps)}` : 'Belum ada Test Step')}">${escapeHtml(tcCode(tc))}</td>
        <td class="truncate" title="${escapeHtml(tc.module)}">${escapeHtml(tc.module)}</td>
        <td class="truncate" title="${escapeHtml(tc.roleUser)}">${escapeHtml(tc.roleUser || '-')}</td>
        <td class="truncate" title="${escapeHtml(tc.scenario)}">${escapeHtml(tc.scenario)}</td>
        <td class="truncate" title="${escapeHtml(tc.testCase)}">${escapeHtml(tc.testCase || '-')}</td>
        <td class="center">${tc.typeTest ? `<span class="badge type-${tc.typeTest === 'Negative' ? 'neg' : 'pos'}">${escapeHtml(tc.typeTest)}</span>` : '-'}</td>
        <td>${this.statusBadge(tc.status)}</td>
        ${showApproval ? `<td class="center">${this.approvalCell(tc.approval)}</td>` : ''}
        <td>${this.evidenceCell(tc.evidence)}</td>
        <td class="col-hidden">${formatDate(tc.executionDate)}</td>
        <td class="cell-actions">
          <div class="dropdown">
            <button class="row-actions-btn" type="button" title="Aksi">⋮</button>
            <div class="dropdown-panel right">
              ${canUpdate ? `<button class="dropdown-item" data-act="run" data-id="${tc.id}">▶ Run</button>` : ''}
              ${canUpdate ? `<button class="dropdown-item" data-act="edit" data-id="${tc.id}">✎ Edit</button>` : ''}
              ${canCreate ? `<button class="dropdown-item" data-act="dup" data-id="${tc.id}">⧉ Duplicate</button>` : ''}
              ${canApprove && approvalEnabled(tc.fileId) && tc.status && tc.status !== 'Open' && String(tc.evidence || '').trim() ? `<button class="dropdown-item" data-act="approval" data-id="${tc.id}">${tc.approval ? '✎ Edit Approval' : '☑ Approval'}</button>` : ''}
              ${canDelete ? `<button class="dropdown-item" data-act="del" data-id="${tc.id}">🗑 Hapus</button>` : ''}
              ${(tc.status === 'Failed' || tc.status === 'Blocked') && canCreateBug ? `<button class="dropdown-item" data-act="bug" data-id="${tc.id}">🐞 Create Bug</button>` : ''}
            </div>
          </div>
        </td>
      </tr>
    `).join('');

    document.getElementById('tcResultInfo').textContent = `Menampilkan ${pageRows.length} dari ${total} test case`;
    this.renderPagination(totalPages);
    this.bindRowEvents();
    document.getElementById('tcSelectAll').checked = pageRows.length > 0 && pageRows.every(r => this.ui.selected.has(r.id));
  },

  renderFileList(){
    App.ensureDefaultFile(); // self-heal: bucket any orphan test case (fileId missing) without needing a reload
    const wrap = document.getElementById('tcFileListGrid');
    const files = this.files();
    if (!files.length){
      wrap.innerHTML = `<p class="text-faint" style="font-size:13.5px; grid-column:1/-1; padding:24px 0; text-align:center;">📁 Belum ada file test case.<br>Ketik nama di kolom atas lalu klik <b>+ File Baru</b> untuk mulai.</p>`;
      return;
    }
    const counts = this.fileCounts();
    wrap.innerHTML = files.map(f => {
      const shareCount = (f.sharedWith || []).length;
      return `
      <div class="card tc-file-card ${f.workspaceId ? 'ws-colored' : ''}" data-open="${f.id}" style="--ws-fg:${WorkspaceCalc.colorFor(Auth.workspaces(), f.workspaceId)[1]};">
        <div class="flex-between">
          <h3 style="margin:0; font-size:14.5px; cursor:pointer; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" data-open="${f.id}">📁 ${escapeHtml(f.name)}</h3>
          <div class="file-card-actions"><button class="file-info-btn" type="button" data-info="${f.id}" title="Detail file" aria-label="Detail file"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg></button>${actionMenu(`
            <button data-act="edit" data-id="${f.id}">✎ Edit</button>
            <button class="danger" data-act="del" data-id="${f.id}">🗑 Hapus</button>
          `)}</div>
        </div>
        <div class="flex-between" style="margin-top:8px;">
          <p class="text-faint" style="font-size:12.5px; margin:0;">${App.state.testcases.filter(t => t.fileId === f.id).length} test case · ${App.state.bugs.filter(b => b.fileId === f.id).length} bug</p>
          ${shareCount ? `<span class="badge st-notrun" title="Dibagikan ke ${shareCount} workspace">📤 ${shareCount}</span>` : ''}
        </div>
      </div>
    `;
    }).join('') + (Auth.can('testcase_create') ? `<button class="card tc-file-card tc-file-add" type="button" id="tcNewFileAddCard">+ Tambah file</button>` : '');
    wrap.querySelectorAll('[data-open]').forEach(el => el.addEventListener('click', (e) => {
      if (e.target.closest('.action-menu, .file-info-btn')) return;
      this.openFile(el.dataset.open);
    }));
    const addCard = document.getElementById('tcNewFileAddCard');
    if (addCard) addCard.onclick = () => document.getElementById('tcNewFileBtn').click();
    wrap.querySelectorAll('.file-info-btn').forEach(btn => { btn.onclick = () => App.showFileDetail(btn.dataset.info); });
    wrap.querySelectorAll('.action-menu button[data-act]').forEach(btn => {
      btn.onclick = async () => {
        const { act, id } = btn.dataset;
        if (act === 'edit') this.editFile(id);
        if (act === 'del') this.deleteFile(id);
      };
    });
  },

  statusBadge(status){
    const map = { 'Open':'notrun', 'Passed':'passed', 'Failed':'failed', 'Blocked':'blocked', 'Retest':'retest' };
    return `<span class="badge st-${map[status]}"><span class="dot"></span>${status}</span>`;
  },

  /* Validator (testcase_approve) checks a vendor's result: tc.approval = { result:
     'approved'|'rejected', by, at, note }. Reject needs a reason. Never cleared
     by a re-run / edit: it stays as history until the validator approves/rejects again. */
  async setApproval(id, result){
    const tc = App.state.testcases.find(t => t.id === id);
    if (!tc || !Auth.can('testcase_approve') || !approvalEnabled(tc.fileId)) return;
    let note = '';
    if (result === 'rejected'){
      // Edit Approval: prefill the previous reason so the validator can tweak it
      note = await promptDialog(`Reject ${tcCode(tc)}`, 'Alasan reject (wajib)', tc.approval?.note || '', 'Reject');
      if (!note) return;
    }
    // Keep every earlier decision (e.g. Rejected -> bug fixed -> Approved) as history.
    if (tc.approval) tc.approvalHistory = [...(tc.approvalHistory || []), tc.approval];
    tc.approval = { result, by: Auth.currentEmail(), at: nowISO(), note };
    App.saveTestcases();
    this.closeExecute();
    ActivityLog.record('testcase_update', `Test Case ${tcCode(tc)} ${result === 'approved' ? 'di-approve' : `di-reject: ${note}`}`);
    Toast.show(`Test case ${tcCode(tc)} ${result === 'approved' ? 'di-approve' : 'di-reject'}.`, result === 'approved' ? 'success' : 'info');
    this.render();
  },
  // Earlier approval decisions, newest first ('' when none).
  approvalHistoryHtml(tc){
    const h = tc.approvalHistory || [];
    if (!h.length) return '';
    return `<div style="font-size:12px; margin-top:6px;"><div class="text-faint" style="font-weight:600;">Riwayat approval</div>
      ${h.slice().reverse().map(a => `<div style="margin-top:3px; white-space:pre-wrap; word-break:break-word;"><span style="color:var(--status-${a.result === 'approved' ? 'passed' : 'failed'}); font-weight:700;">${a.result === 'approved' ? '✓ Approved' : '✗ Rejected'}</span> <span class="text-faint">oleh ${escapeHtml(userName(a.by) || a.by || '-')} · ${formatDateTime(a.at)}</span>${a.note ? `<br>Alasan: ${this.noteWithLinkIcons(a.note)}` : ''}</div>`).join('')}</div>`;
  },
  approvalCell(a){
    if (!a) return '-';
    const tip = escapeHtml(`${a.result === 'approved' ? 'Approved' : 'Rejected'} oleh ${userName(a.by) || a.by} · ${formatDateTime(a.at)}${a.note ? `
Alasan: ${a.note}` : ''}`);
    return a.result === 'approved'
      ? `<span title="${tip}" aria-label="Approved" style="color:var(--status-passed); font-weight:700; font-size:16px;">✓</span>`
      : `<span title="${tip}" aria-label="Rejected" style="color:var(--status-failed); font-weight:700; font-size:16px;">✗</span>`;
  },

  /* Table cell: one link icon per URL in the evidence text; a note icon
     (full text in the tooltip) when there's evidence but no URL. */
  evidenceCell(evidence){
    if (!evidence) return '-';
    evidence = String(evidence); // imported cells can be numbers
    const urls = evidence.match(/https?:\/\/[^\s<>"']+/g);
    if (!urls) return `<span class="evidence-icon" title="${escapeHtml(evidence)}" aria-label="Evidence (teks)"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M16 13H8M16 17H8"/></svg></span>`;
    return urls.map(url => `<a class="evidence-icon" href="${escapeHtml(url)}" target="_blank" rel="noopener" title="${escapeHtml(url)}" aria-label="Buka evidence"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></a>`).join('');
  },

  /* Reject reason in Detail: each URL becomes a clickable link icon (full URL in tooltip). */
  noteWithLinkIcons(note){
    return escapeHtml(String(note)).replace(/https?:\/\/[^\s<>"']+/g, url => `<a class="evidence-icon" href="${url}" target="_blank" rel="noopener" title="${url}" aria-label="Buka link" style="vertical-align:middle;"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg></a>`);
  },

  renderFilterOptions(){
    const build = (id, field) => {
      const el = document.getElementById(id);
      const current = this.ui.filters[field];
      const values = this.fileModules();
      if (current && !values.includes(current)) values.push(current); // keep an active filter visible
      el.innerHTML = `<option value="">${el.dataset.label}</option>` +
        values.map(v => `<option value="${escapeHtml(v)}" ${v===current?'selected':''}>${escapeHtml(v)}</option>`).join('');
    };
    build('tcFilterModule', 'module');
  },

  resetFilters(){
    this.ui.filters = { module:'', typeTest:'', status:'', approval:'' };
    this.ui.page = 1;
    document.getElementById('tcFilterTypeTest').value = '';
    document.getElementById('tcFilterStatus').value = '';
    document.getElementById('tcFilterApproval').value = '';
    this.render();
  },

  renderPagination(totalPages){
    const el = document.getElementById('tcPagination');
    let html = `<button ${this.ui.page===1?'disabled':''} data-pg="prev">‹</button>`;
    for (let i=1;i<=totalPages;i++){
      if (totalPages > 7 && Math.abs(i-this.ui.page) > 2 && i!==1 && i!==totalPages){
        if (i === 2 || i === totalPages-1) html += `<span>…</span>`;
        continue;
      }
      html += `<button class="${i===this.ui.page?'active':''}" data-pg="${i}">${i}</button>`;
    }
    html += `<button ${this.ui.page===totalPages?'disabled':''} data-pg="next">›</button>`;
    el.innerHTML = html;
    el.querySelectorAll('button[data-pg]').forEach(b => b.addEventListener('click', () => {
      const v = b.dataset.pg;
      if (v === 'prev') this.ui.page--;
      else if (v === 'next') this.ui.page++;
      else this.ui.page = parseInt(v,10);
      this.render();
    }));
  },

  bindRowEvents(){
    document.querySelectorAll('.tc-id-link').forEach(td => {
      td.onclick = () => this.openDetail(td.dataset.view);
    });
    document.querySelectorAll('.tc-row-check').forEach(cb => {
      cb.onchange = () => {
        cb.checked ? this.ui.selected.add(cb.dataset.id) : this.ui.selected.delete(cb.dataset.id);
        this.render();
      };
    });
    document.querySelectorAll('#tcTableBody .row-actions-btn').forEach(btn => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const dd = btn.closest('.dropdown');
        document.querySelectorAll('.dropdown.open').forEach(o => { if (o !== dd) o.classList.remove('open'); });
        const opening = dd.classList.toggle('open');
        if (opening) positionRowActionsPanel(btn, dd.querySelector('.dropdown-panel'));
      };
    });
    document.querySelectorAll('#tcTableBody button[data-act]').forEach(btn => {
      btn.onclick = () => {
        const { act, id } = btn.dataset;
        btn.closest('.dropdown').classList.remove('open');
        if (act === 'run') this.openExecute(id);
        if (act === 'edit') this.openForm(id);
        if (act === 'dup') this.duplicate(id);
        if (act === 'del') this.remove(id);
        if (act === 'bug') this.createBugFromTestCase(id);
        if (act === 'approval') this.openExecute(id, true);
      };
    });
  },

  /* ---- CRUD ---- */
  openForm(id = null){
    const tc = id ? this.all().find(t => t.id === id) : null;
    if (!tc && !Auth.can('testcase_create')){ Toast.show('Tidak punya izin menambah Test Case.', 'error'); return; }
    if (tc && !Auth.can('testcase_update')){ Toast.show('Tidak punya izin mengedit Test Case.', 'error'); return; }
    this.ui.editingId = id;
    const f = document.getElementById('tcForm');
    f.reset();
    this.showModuleError('');
    document.getElementById('tcModalTitle').textContent = tc ? `Edit Test Case — ${tcCode(tc)}` : 'Tambah Test Case';
    document.getElementById('tcFieldId').value = tc ? tcCode(tc) : '(auto generate, prefix dari Module, nomor per workspace)';
    if (tc){
      this.setModule(tc.module); f.roleUser.value = tc.roleUser || ''; f.scenario.value = tc.scenario;
      f.testCase.value = tc.testCase || '';
      f.preconditions.value = tc.preconditions || ''; stepsEditor.root.innerHTML = tc.steps || '';
      f.testData.value = tc.testData || '';
      f.expectedResult.value = tc.expectedResult || ''; f.actualResult.value = tc.actualResult || '';
      f.typeTest.value = tc.typeTest || 'Positive'; f.status.value = tc.status;
      f.evidence.value = tc.evidence || '';
      f.executionDate.value = tc.executionDate || '';
    }
    if (!tc){
      this.setModule('');
      f.status.value = 'Open'; f.typeTest.value = 'Positive';
      stepsEditor.root.innerHTML = '';
    }
    this.renderCustomFields(tc ? tc.customFields : null);
    document.getElementById('tcModalOverlay').classList.add('active');
    // After Quill has normalised the steps HTML (its observer runs async), so an untouched form isn't "dirty".
    setTimeout(() => { this.ui.formSnapshot = this.formSnapshot(); }, 0);
  },

  /* ---- Module combobox (searchable select over existing Module values) ---- */
  setModule(name){
    const f = document.getElementById('tcForm');
    f.module.value = name || '';
    const label = document.getElementById('tcModuleTriggerText');
    label.textContent = name || 'Select Module';
    label.classList.toggle('text-faint', !name);
    if (name) this.showModuleError('');
  },
  renderModuleList(query){
    const listEl = document.getElementById('tcModuleList');
    const all = this.uniqueValues('module');
    const q = query.trim().toLowerCase();
    const filtered = q ? all.filter(m => m.toLowerCase().includes(q)) : all;
    this.ui.moduleActive = -1;
    if (!filtered.length){
      listEl.innerHTML = `<div class="combobox-empty">
        <div class="combobox-empty-icon">📥</div>
        <p>Belum ada module.</p>
        <span>Silakan tambahkan module baru untuk melanjutkan.</span>
      </div>`;
      return;
    }
    listEl.innerHTML = filtered.map(m => `<div class="dropdown-item combobox-option" data-module="${escapeHtml(m)}">${escapeHtml(m)}</div>`).join('');
    listEl.querySelectorAll('[data-module]').forEach(el => {
      el.addEventListener('click', () => {
        this.setModule(el.dataset.module);
        document.getElementById('tcModuleDropdown').classList.remove('open');
      });
      el.addEventListener('mousemove', () => this.setModuleActive([...listEl.children].indexOf(el)));
    });
    // Searching -> first match; otherwise the current module.
    const cur = filtered.indexOf(document.getElementById('tcForm').module.value);
    this.setModuleActive(q || cur < 0 ? 0 : cur);
  },
  setModuleActive(i){
    const all = [...document.querySelectorAll('#tcModuleList [data-module]')];
    if (!all.length) return;
    this.ui.moduleActive = (i + all.length) % all.length;
    all.forEach((o, n) => o.classList.toggle('active', n === this.ui.moduleActive));
    all[this.ui.moduleActive].scrollIntoView({ block: 'nearest' });
  },
  // Keyboard on the search box: ↑/↓ highlight, Enter picks (no match = add the typed module), Esc closes.
  onModuleSearchKey(e){
    const dd = document.getElementById('tcModuleDropdown');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp'){
      e.preventDefault();
      this.setModuleActive(this.ui.moduleActive + (e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter'){
      e.preventDefault();
      const o = document.querySelectorAll('#tcModuleList [data-module]')[this.ui.moduleActive];
      if (o){ this.setModule(o.dataset.module); dd.classList.remove('open'); document.getElementById('tcModuleTrigger').focus(); }
      else if (e.target.value.trim()) this.addNewModule();
    } else if (e.key === 'Escape'){
      e.preventDefault(); e.stopPropagation();
      dd.classList.remove('open'); document.getElementById('tcModuleTrigger').focus();
    }
  },
  // Typing on the focused (closed) trigger opens it and starts the search with that key.
  onModuleTriggerKey(e){
    const dd = document.getElementById('tcModuleDropdown');
    const printable = e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (dd.classList.contains('open') || !(printable || e.key === 'ArrowDown')) return;
    e.preventDefault();
    dd.classList.add('open');
    this.openModuleCombobox(printable ? e.key : '');
  },
  showModuleError(msg){
    const el = document.getElementById('tcModuleError');
    el.textContent = msg;
    el.style.display = msg ? 'block' : 'none';
    document.getElementById('tcModuleDropdown').classList.toggle('invalid', !!msg);
  },
  openModuleCombobox(seed = ''){
    const search = document.getElementById('tcModuleSearch');
    search.value = seed;
    this.showModuleError('');
    this.renderModuleList(seed);
    setTimeout(() => search.focus(), 0); // after the shared dropdown toggle
  },
  moduleExists(name){
    return this.uniqueValues('module').some(m => m.toLowerCase() === name.toLowerCase());
  },
  async addNewModule(){
    const typed = document.getElementById('tcModuleSearch').value.trim();
    let name;
    if (typed){
      if (this.moduleExists(typed)){ this.showModuleError('Nama module sudah ada.'); return; }
      name = typed;
    } else {
      name = await promptDialog('Module Baru', 'Nama module', '', 'Tambah',
        (value) => this.moduleExists(value) ? 'Nama module sudah ada.' : null);
      if (!name) return;
    }
    this.showModuleError('');
    this.setModule(name);
    document.getElementById('tcModuleDropdown').classList.remove('open');
  },

  /* ---- Custom Fields (Settings > Custom Fields Test Case, per-project flexible columns) ---- */
  customFieldDefs(){ return App.state.settings.customFieldDefs || []; },
  renderCustomFields(values){
    const wrap = document.getElementById('tcCustomFieldsWrap');
    const defs = this.customFieldDefs();
    wrap.innerHTML = defs.map(d => `
      <div class="field">
        <label>${escapeHtml(d.label)}</label>
        <textarea data-custom-field="${escapeHtml(d.label)}">${escapeHtml(values && values[d.label] || '')}</textarea>
      </div>
    `).join('');
  },
  readCustomFields(){
    const values = {};
    document.querySelectorAll('#tcCustomFieldsWrap [data-custom-field]').forEach(el => {
      values[el.dataset.customField] = el.value.trim();
    });
    return values;
  },
  closeForm(){ document.getElementById('tcModalOverlay').classList.remove('active'); },
  // Everything the form would save, as one string — compared to detect unsaved edits.
  formSnapshot(){
    const f = document.getElementById('tcForm');
    const fields = [...f.elements].filter(el => el.name).map(el => [el.name, el.value]);
    return JSON.stringify([fields, stepsEditor.root.innerHTML, this.readCustomFields()]);
  },
  isFormDirty(){ return this.ui.formSnapshot !== undefined && this.formSnapshot() !== this.ui.formSnapshot; },
  /* Click outside the modal: close only if nothing changed; otherwise ask, so a
     stray click doesn't lose the edit and an unwanted edit isn't saved silently.
     ✕ / Batal stay a deliberate discard. */
  async onBackdropClick(){
    if (!this.isFormDirty()){ this.closeForm(); return; }
    const choice = await unsavedChangesDialog();
    if (choice === 'discard') this.closeForm();
    else if (choice === 'save') document.getElementById('tcForm').requestSubmit();
  },

  /* ---- Translate whole file (ID<->EN) — direction auto-detected per test case ---- */
  async translateActiveFile(){
    if (!this.ui.activeFileId){ Toast.show('Buka salah satu file test case dulu.', 'error'); return; }
    if (!Auth.can('testcase_update')){ Toast.show('Tidak punya izin mengedit Test Case.', 'error'); return; }
    const rows = App.state.testcases.filter(t => t.fileId === this.ui.activeFileId);
    if (!rows.length){ Toast.show('File ini belum punya test case.', 'error'); return; }
    const ok = await confirmDialog('Translate File?', `${rows.length} test case di file ini akan diterjemahkan (ID⇄EN otomatis) dan langsung disimpan.`, 'Translate');
    if (!ok) return;

    const textFields = ['scenario', 'testCase', 'preconditions', 'testData', 'expectedResult', 'actualResult'];
    const btn = document.getElementById('tcTranslateFileBtn');
    btn.disabled = true;
    btn.textContent = '🌐 Translating...';
    try {
      for (const tc of rows){
        const from = detectLang([tc.scenario, tc.testCase].filter(Boolean).join(' '));
        const to = from === 'id' ? 'en' : 'id';
        const langpair = `${from}|${to}`;
        const stepsText = stepsHtmlToText(tc.steps || '');
        const [translatedFields, translatedSteps] = await Promise.all([
          Promise.all(textFields.map(name => translateText(tc[name], langpair))),
          stepsText ? translateText(stepsText, langpair) : Promise.resolve('')
        ]);
        textFields.forEach((name, i) => { tc[name] = translatedFields[i]; });
        if (translatedSteps) tc.steps = textToStepsHtml(translatedSteps);
      }
      App.saveTestcases();
      this.render();
      Toast.show(`${rows.length} test case diterjemahkan.`, 'success');
    } catch (err) {
      console.error(err);
      Toast.show('Gagal menerjemahkan. Coba lagi.', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '🌐 Translate';
    }
  },

  submitForm(e){
    e.preventDefault();
    const f = e.target;
    f.steps.value = stepsEditor.getText().trim() ? stepsEditor.root.innerHTML : '';
    const data = {
      module: f.module.value.trim(), roleUser: f.roleUser.value.trim(), scenario: f.scenario.value.trim(),
      testCase: f.testCase.value.trim(),
      preconditions: f.preconditions.value.trim(), steps: f.steps.value.trim(), testData: f.testData.value.trim(),
      expectedResult: f.expectedResult.value.trim(), actualResult: f.actualResult.value.trim(),
      typeTest: f.typeTest.value, status: f.status.value,
      evidence: f.evidence.value.trim(),
      executionDate: f.executionDate.value,
      customFields: this.readCustomFields()
    };
    this.showModuleError(data.module ? '' : 'Module wajib diisi.');
    if (!data.module || !data.scenario || !data.testCase){
      Toast.show('Module, Scenario, dan Test Case wajib diisi.', 'error'); return;
    }
    // Executed (anything but Open) needs proof.
    if (data.status !== 'Open' && !data.evidence){
      Toast.show('Evidence wajib diisi untuk test case berstatus selain Open.', 'error'); f.evidence.focus(); return;
    }
    const newlyFailed = [];
    if (this.ui.editingId){
      const idx = App.state.testcases.findIndex(t => t.id === this.ui.editingId);
      if (data.status !== App.state.testcases[idx].status && data.status !== 'Open') data.lastRunAt = nowISO();
      if (data.status === 'Failed' && App.state.testcases[idx].status !== 'Failed') newlyFailed.push(this.ui.editingId);
      const evidence = { from: App.state.testcases[idx].evidence || '', to: data.evidence };
      App.state.testcases[idx] = { ...App.state.testcases[idx], ...data };
      ActivityLog.record('testcase_update', `Test Case ${tcCode(App.state.testcases[idx])} diperbarui`, evidence);
      Toast.show(`Test case ${tcCode(App.state.testcases[idx])} diperbarui.`, 'success');
    } else {
      if (data.status !== 'Open') data.lastRunAt = nowISO();
      const tc = { id: IdGen.uid('TC'), code: this.nextCode(data.module, this.ui.activeFileId), ...data, fileId: this.ui.activeFileId, createdBy: Auth.currentEmail() || '', createdAt: nowISO() };
      App.state.testcases.push(tc);
      if (tc.status === 'Failed') newlyFailed.push(tc.id);
      ActivityLog.record('testcase_create', `Test Case ${tc.code} dibuat`);
      Toast.show(`Test case ${tc.code} dibuat.`, 'success');
    }
    App.saveTestcases();
    BugReportModule.draftFromTestCases(App.state.testcases.filter(t => newlyFailed.includes(t.id)));
    this.closeForm();
    // New row: open the table page it landed on (stored order puts it last).
    if (!this.ui.editingId){
      const idx = this.filtered().findIndex(t => t.id === App.state.testcases[App.state.testcases.length - 1].id);
      if (idx >= 0) this.ui.page = Math.floor(idx / this.ui.pageSize) + 1;
    }
    this.render();
  },

  /* "Run" quick-execute modal — tester only edits Actual Result + Status, per spec. */
  openDetail(id){
    const tc = this.all().find(t => t.id === id);
    if (!tc) return;
    document.getElementById('tcDetailTitle').textContent = `Detail Test Case — ${tcCode(tc)}`;
    const block = (label, value) => `
      <div class="bug-detail-block">
        <div class="bug-detail-block-label">${label}</div>
        <div class="bug-detail-block-body">${value}</div>
      </div>`;
    const sideField = (label, value) => `
      <div class="bug-side-field">
        <div class="bug-side-label">${label}</div>
        <div class="bug-side-value">${value}</div>
      </div>`;
    document.getElementById('tcDetailBody').innerHTML = `
      <div class="bug-detail-grid">
        <div class="bug-detail-main">
          <h3 class="bug-detail-title">${escapeHtml(tc.scenario || '-')}</h3>
          ${block('Test Case', escapeHtml(tc.testCase || '-'))}
          ${block('Pre Kondisi', escapeHtml(tc.preconditions || '-'))}
          ${block('Test Step', safeStepsHtml(tc.steps) || '-')}
          ${block('Test Data', escapeHtml(tc.testData || '-'))}
          ${block('Expected Result', escapeHtml(tc.expectedResult || '-'))}
          ${block('Actual Result', escapeHtml(tc.actualResult || '-'))}
          ${block('Evidence', tc.evidence ? linkify(tc.evidence) : '-')}
        </div>
        <div class="bug-detail-side">
          <div class="bug-side-heading">Details</div>
          ${sideField('Module', escapeHtml(tc.module || '-'))}
          ${sideField('Role User', escapeHtml(tc.roleUser || '-'))}
          ${sideField('Type Test', escapeHtml(tc.typeTest || '-'))}
          ${sideField('Status', this.statusBadge(tc.status))}
          ${tc.approval && approvalEnabled(tc.fileId) ? sideField('Approval', `<span style="color:var(--status-${tc.approval.result === 'approved' ? 'passed' : 'failed'}); font-weight:700;">${tc.approval.result === 'approved' ? '✓ Approved' : '✗ Rejected'}</span>
            <div class="text-faint" style="font-size:12px; margin-top:2px;">oleh ${escapeHtml(userName(tc.approval.by) || '-')} · ${formatDateTime(tc.approval.at)}</div>
            ${tc.approval.note ? `<div style="font-size:12.5px; margin-top:2px; white-space:pre-wrap; word-break:break-word;">Alasan: ${this.noteWithLinkIcons(tc.approval.note)}</div>` : ''}
            ${this.approvalHistoryHtml(tc)}`) : ''}
          ${sideField('Execution Date', tc.executionDate ? formatDate(tc.executionDate) : '-')}
          ${sideField('Dibuat oleh', escapeHtml(tc.createdBy || '-'))}
        </div>
      </div>`;
    document.getElementById('tcDetailModalOverlay').classList.add('active');
  },

  /* approval = validator view: same Run modal, every field read-only, Approve / Reject instead of Simpan. */
  openExecute(id, approval = false){
    this.ui.executingId = id;
    this.ui.approving = approval;
    const tc = this.all().find(t => t.id === id);
    document.getElementById('runModalTitle').textContent = `${approval ? (tc.approval ? 'Edit Approval' : 'Approval') : 'Execute'} — ${tcCode(tc)}`;
    // Edit Approval: show the current decision so the validator knows what they're changing
    const cur = document.getElementById('runApprovalCurrent');
    cur.hidden = !(approval && tc.approval);
    cur.innerHTML = approval && tc.approval ? `Saat ini: <b style="color:var(--status-${tc.approval.result === 'approved' ? 'passed' : 'failed'});">${tc.approval.result === 'approved' ? '✓ Approved' : '✗ Rejected'}</b> oleh ${escapeHtml(userName(tc.approval.by) || '-')} · ${formatDateTime(tc.approval.at)}${tc.approval.note ? `<br>Alasan: ${this.noteWithLinkIcons(tc.approval.note)}` : ''}${this.approvalHistoryHtml(tc)}` : '';
    document.getElementById('runScenario').textContent = tc.scenario;
    document.getElementById('runExpected').textContent = tc.expectedResult || '-';
    const f = document.getElementById('runForm');
    f.actualResult.value = tc.actualResult || '';
    f.evidence.value = tc.evidence || '';
    f.status.value = tc.status;
    [f.actualResult, f.evidence, f.status].forEach(el => { el.disabled = approval; });
    // Approval: Evidence as clickable links (read-only) instead of the textarea.
    const evView = document.getElementById('runEvidenceView');
    evView.innerHTML = approval ? (tc.evidence ? linkify(tc.evidence) : '-') : '';
    evView.hidden = !approval; f.evidence.hidden = approval;
    document.getElementById('runSubmitBtn').hidden = approval;
    document.getElementById('runApproveBtn').hidden = document.getElementById('runRejectBtn').hidden = !approval;
    document.getElementById('runModalOverlay').classList.add('active');
  },
  closeExecute(){ document.getElementById('runModalOverlay').classList.remove('active'); },
  submitExecute(e){
    e.preventDefault();
    if (this.ui.approving) return; // read-only approval view: only Approve / Reject save
    const f = e.target;
    if (!f.evidence.value.trim()){ Toast.show('Evidence wajib diisi.', 'error'); f.evidence.focus(); return; }
    const idx = App.state.testcases.findIndex(t => t.id === this.ui.executingId);
    const from = App.state.testcases[idx].status;
    const evidence = { from: App.state.testcases[idx].evidence || '', to: f.evidence.value.trim() };
    const id = tcCode(App.state.testcases[idx]);
    App.state.testcases[idx].actualResult = f.actualResult.value.trim();
    App.state.testcases[idx].evidence = f.evidence.value.trim();
    App.state.testcases[idx].status = f.status.value;
    App.state.testcases[idx].executionDate = todayISO();
    App.state.testcases[idx].lastRunAt = nowISO();
    App.state.testcases[idx].executedBy = Auth.currentEmail() || ''; // gets the Approve/Reject notification
    App.saveTestcases();
    if (from !== f.status.value) ActivityLog.record('testcase_update', `Test Case ${id} status diubah dari ${from} ke ${f.status.value} (Run)`, evidence);
    else if (evidence.from !== evidence.to) ActivityLog.record('testcase_update', `Test Case ${id} evidence diubah (Run)`, evidence);
    this.closeExecute();
    this.render();
    if (from !== 'Failed') BugReportModule.draftFromTestCases([App.state.testcases[idx]]);
    Toast.show('Hasil eksekusi test case berhasil disimpan.', 'success');
  },

  duplicate(id){
    if (!Auth.can('testcase_create')) return;
    const tc = this.all().find(t => t.id === id);
    const newId = this.nextCode(tc.module, tc.fileId);
    App.state.testcases.push({ ...tc, id: IdGen.uid('TC'), code: newId, fileId: tc.fileId, status:'Open', actualResult:'', evidence:'', executionDate:'', approval: undefined, approvalHistory: undefined, createdBy: Auth.currentEmail() || '', createdAt: nowISO() });
    App.saveTestcases();
    this.render();
    Toast.show(`Duplikat dibuat sebagai ${newId}.`, 'success');
  },

  async remove(id){
    if (!Auth.can('testcase_delete')) return;
    const code = tcCode(App.state.testcases.find(t => t.id === id));
    const ok = await confirmDialog('Hapus Test Case?', `${code} akan dihapus. Tindakan ini dapat di-undo sebentar.`);
    if (!ok) return;
    const idx = App.state.testcases.findIndex(t => t.id === id);
    const removed = App.state.testcases.splice(idx, 1)[0];
    ActivityLog.record('testcase_delete', `Test Case ${code} dihapus`);
    App.saveTestcases();
    this.ui.selected.delete(id);
    this.render();
    Toast.show(`${code} dihapus.`, 'info', { undo: () => {
      App.state.testcases.splice(idx, 0, removed); App.saveTestcases(); this.render();
    }});
  },

  async bulkDelete(){
    if (!this.ui.selected.size || !Auth.can('testcase_delete')) return;
    const ids = [...this.ui.selected];
    const ok = await confirmDialog('Hapus Test Case Terpilih?', `${ids.length} test case akan dihapus.`);
    if (!ok) return;
    const removed = App.state.testcases.filter(t => ids.includes(t.id));
    App.state.testcases = App.state.testcases.filter(t => !ids.includes(t.id));
    ActivityLog.record('testcase_delete', `${ids.length} test case dihapus (bulk)`);
    App.saveTestcases();
    this.ui.selected.clear();
    this.render();
    Toast.show(`${ids.length} test case dihapus.`, 'info', { undo: () => {
      App.state.testcases.push(...removed); App.saveTestcases(); this.render();
    }});
  },

  bulkUpdateStatus(status){
    if (!this.ui.selected.size || !status || !Auth.can('testcase_update')) return;
    let changed = 0, skipped = 0;
    const moved = [];
    App.state.testcases.forEach(t => {
      if (!this.ui.selected.has(t.id) || t.status === status) return;
      // Same rule as the form: no evidence, can't leave Open.
      if (status !== 'Open' && !String(t.evidence || '').trim()){ skipped++; return; }
      t.status = status; changed++; moved.push(t);
      if (status !== 'Open'){ t.lastRunAt = nowISO(); t.executedBy = Auth.currentEmail() || ''; }
    });
    App.saveTestcases();
    BugReportModule.draftFromTestCases(moved);
    if (changed) ActivityLog.record('testcase_update', `${changed} test case status diubah menjadi ${status} (bulk)`);
    this.render();
    if (skipped) Toast.show(`${changed} test case diubah menjadi ${status}. ${skipped} dilewati karena Evidence kosong.`, changed ? 'info' : 'error');
    else Toast.show(`Status ${changed} test case diubah menjadi ${status}.`, 'success');
  },

  /* ---- Integration: Test Case (Failed) -> Bug Report ---- */
  createBugFromTestCase(id){
    App.goTo('bugreport');
    // Auto-made draft for this test case: finish that one instead of a second bug.
    const draft = App.state.bugs.find(b => b.testCaseId === id && BugReportModule.isDraft(b));
    setTimeout(() => draft ? BugReportModule.openForm(draft.id) : BugReportModule.openForm(null, id), 50);
  },

  /* Evidence cells often show text ("Lihat bukti") with the real link only as an Excel
     hyperlink, which sheet_to_json drops. Put the link into the cell text (Evidence column only). */
  useEvidenceHyperlinks(ws){
    if (!ws || !ws['!ref']) return;
    const range = XLSX.utils.decode_range(ws['!ref']);
    for (let c = range.s.c; c <= range.e.c; c++){
      const head = ws[XLSX.utils.encode_cell({ r: range.s.r, c })];
      if (!head || TC_IMPORT.field(head.v) !== 'evidence') continue;
      for (let r = range.s.r + 1; r <= range.e.r; r++){
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        const url = cell && cell.l && cell.l.Target;
        if (!url || url.startsWith('#') || String(cell.v ?? '').includes(url)) continue;
        const text = String(cell.v ?? '').trim();
        cell.v = cell.w = text ? `${text} ${url}` : url; cell.t = 's';
      }
    }
  },

  /* Re-import of test cases already in this file (same Module + Scenario + Test Case):
     update them from the file instead of adding a copy. Never deletes or blanks
     anything: empty cells keep the app's value, "Open" in the file never undoes a
     result, and a non-Open status without any evidence keeps the old status. Returns { changed, rerun (status changed) }. */
  IMPORT_UPDATE_FIELDS: ['roleUser', 'preconditions', 'testData', 'expectedResult', 'typeTest', 'actualResult', 'evidence'],
  applyImportedResults(dupRows, existing){
    const byKey = new Map(existing.map(t => [TC_IMPORT.dupKey(t), t]));
    const changed = [], rerun = [], repeats = [], done = new Set();
    dupRows.forEach(r => {
      const tc = byKey.get(TC_IMPORT.dupKey(r));
      if (!tc) return;
      /* Only the first row per test case counts. Before, a later repeat with other results
         updated it whenever the first row matched, so re-importing the same file flipped it every time. */
      if (done.has(tc)){ repeats.push(`${r.module} / ${r.scenario}${r.testCase ? ` / ${r.testCase}` : ''}`); return; }
      done.add(tc);
      // Excel line breaks (\r\n) and spaces at line ends don't count as an edit.
      const same = (a, b) => String(a ?? '').replace(/[ \t]*\r?\n[ \t]*/g, '\n').trim() === String(b ?? '').replace(/[ \t]*\r?\n[ \t]*/g, '\n').trim();
      const next = {};
      this.IMPORT_UPDATE_FIELDS.forEach(k => { if (r[k] && !same(r[k], tc[k])) next[k] = r[k]; });
      // Steps are stored as HTML: compare as text so an unchanged export doesn't count as an edit.
      if (r.steps && !same(r.steps, stepsHtmlToText(tc.steps || ''))) next.steps = textToStepsHtml(r.steps);
      const evidence = next.evidence || tc.evidence || '';
      let status = r.status && r.status !== 'Open' ? r.status : tc.status;
      if (status !== 'Open' && !String(evidence).trim()) status = tc.status;
      if (status !== tc.status){ next.status = status; tc.executionDate = todayISO(); tc.lastRunAt = nowISO(); rerun.push(tc); }
      if (!Object.keys(next).length) return;
      Object.assign(tc, next);
      changed.push(tc);
    });
    return { changed, rerun, repeats };
  },

  /* ---- Import (Excel/CSV) ---- */
  importFile(file){
    if (!Auth.can('testcase_create') || !Auth.can('testcase_import')) return;
    // Rows go into the open file — without one they'd be orphaned (invisible in every file list).
    if (!this.ui.activeFileId){ Toast.show('Buka salah satu file test case dulu, lalu import dari sana.', 'error'); return; }
    const reader = new FileReader();
    reader.onload = async (e) => {
      let sheets;
      try{
        const wb = XLSX.read(e.target.result, { type: 'array' });
        // Read every sheet — Export Excel writes one sheet per module. A row with an
        // empty Module takes the sheet's name (unless it's a generic "Sheet1"/"Template").
        sheets = wb.SheetNames.map(name => {
          const sheetModule = /^(sheet\s*\d*|template)$/i.test(name.trim()) ? '' : name.trim();
          this.useEvidenceHyperlinks(wb.Sheets[name]);
          return TC_IMPORT.parseSheet(name, XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '' }), sheetModule, this.TYPE_TEST, this.STATUS);
        });
      }catch(err){
        console.error(err);
        Toast.show('Gagal membaca file. Pastikan file Excel/CSV yang valid.', 'error');
        return;
      }
      const errors = sheets.flatMap(s => s.errors);
      const failed = sheets.reduce((n, s) => n + (s.failed || 0), 0);
      const errorList = errors.slice(0, 8).concat(errors.length > 8 ? [`+${errors.length - 8} lainnya`] : []);
      // Valid rows go in; ones already in this file (or repeated in the sheet) are skipped.
      const existing = App.state.testcases.filter(t => t.fileId === this.ui.activeFileId);
      const { fresh: rows, dup } = TC_IMPORT.splitDuplicates(sheets.flatMap(s => s.rows), existing);
      if (!rows.length && !dup.length && !errors.length){ Toast.show('Tidak ada test case di file.', 'info'); return; }
      const { changed: updated, rerun, repeats } = this.applyImportedResults(dup, existing);
      if (repeats.length) errorList.push(`Baris dobel di file (pakai baris pertama, sisanya diabaikan): ${repeats.slice(0, 3).join('; ')}${repeats.length > 3 ? ` +${repeats.length - 3} lainnya` : ''}`);
      rerun.forEach(t => { t.executedBy = Auth.currentEmail() || ''; });
      const result = { same: dup.length - updated.length, updated: updated.length, added: rows.length, failed, errors: errorList };
      if (updated.length){
        App.saveTestcases();
        BugReportModule.draftFromTestCases(rerun); // only test cases whose status just changed
        ActivityLog.record('testcase_update', `${updated.length} test case diperbarui dari import: ${updated.slice(0, 20).map(tcCode).join(', ')}${updated.length > 20 ? `, +${updated.length - 20} lainnya` : ''}`);
        this.render();
      }
      if (!rows.length){ importResultDialog(result); return; }
      const added = [];
      rows.forEach(r => {
        // Always number imported rows fresh, in file order, per workspace — a
        // "Test Case ID" in the file (often from another workspace/export) is ignored.
        App.state.testcases.push({
          id: IdGen.uid('TC'), code: this.nextCode(r.module, this.ui.activeFileId), module: r.module, roleUser: r.roleUser || '',
          scenario: r.scenario, testCase: r.testCase || '', preconditions: r.preconditions || '',
          steps: textToStepsHtml(r.steps || ''), testData: r.testData || '', expectedResult: r.expectedResult || '',
          actualResult: r.actualResult || '', evidence: r.evidence || '', status: r.status || 'Open', typeTest: r.typeTest || 'Positive',
          executionDate: '', customFields: {}, fileId: this.ui.activeFileId, createdBy: Auth.currentEmail() || '', createdAt: nowISO()
        });
        added.push(App.state.testcases[App.state.testcases.length - 1]);
      });
      const sheetsUsed = sheets.filter(s => s.rows.length).length;
      App.ensureDefaultFile();
      App.saveTestcases();
      BugReportModule.draftFromTestCases(added);
      ActivityLog.record('testcase_create', `${rows.length} test case di-import dari ${sheetsUsed} sheet${dup.length ? `, ${dup.length} data sama di-skip` : ''}${failed ? `, ${failed} gagal` : ''}`);
      this.render();
      importResultDialog(result);
    };
    reader.readAsArrayBuffer(file);
  },

  /* ---- Export ---- */
  exportColumns(){
    const cols = [
      { key:'code', label:'Test Case ID', width:14 },
      { key:'module', label:'Module', width:16 },
      { key:'roleUser', label:'Role User', width:14 },
      { key:'scenario', label:'Scenario', width:30 },
      { key:'testCase', label:'Test Case', width:30 },
      { key:'preconditions', label:'Pre Kondisi', width:24 },
      { key:'steps', label:'Test Step', width:30 },
      { key:'testData', label:'Test Data', width:24 },
      { key:'typeTest', label:'Type Test', width:12, list:this.TYPE_TEST },
      { key:'expectedResult', label:'Expected Result', width:26 },
      { key:'actualResult', label:'Actual Result', width:26 },
      { key:'status', label:'Status', width:12, list:this.STATUS },
      { key:'evidence', label:'Evidence', width:26 },
      { key:'executionDate', label:'Execution Date', width:14 }
    ];
    this.customFieldDefs().forEach(d => cols.push({ key: d.label, label: d.label, width: 20 }));
    return cols;
  },

  /* Excel sheet name: max 31 chars, can't contain \ / ? * [ ] : ; dedup
     with a numeric suffix if two modules sanitize to the same name. */
  safeSheetName(name, used){
    let base = String(name || 'Tanpa Module').replace(/[\\/?*[\]:]/g, '-').trim().slice(0, 31) || 'Module';
    let candidate = base;
    let n = 2;
    while (used.has(candidate)){
      const suffix = ` (${n++})`;
      candidate = base.slice(0, 31 - suffix.length) + suffix;
    }
    used.add(candidate);
    return candidate;
  },

  /* One styled sheet: header fill, borders + wrap text on every cell, and a
     dropdown (data validation) on the Type Test / Status columns. */
  buildSheet(wb, sheetName, cols, rows){
    const ws = wb.addWorksheet(sheetName);
    ws.columns = cols.map(c => ({ header: c.label, key: c.key, width: c.width }));

    const headerRow = ws.getRow(1);
    headerRow.eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF2F5496' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    });

    rows.forEach(r => ws.addRow(cols.map(c => r[c.key] ?? '')));

    const thin = { style: 'thin', color: { argb: 'FFB0B7C3' } };
    ws.eachRow(row => {
      row.eachCell(cell => {
        cell.border = { top: thin, left: thin, bottom: thin, right: thin };
        if (cell.row !== 1) cell.alignment = { vertical: 'top', wrapText: true };
      });
    });

    cols.forEach((c, i) => {
      if (!c.list) return;
      const colLetter = ws.getColumn(i + 1).letter;
      for (let r = 2; r <= rows.length + 1; r++){
        ws.getCell(`${colLetter}${r}`).dataValidation = {
          type: 'list', allowBlank: true, formulae: [`"${c.list.join(',')}"`]
        };
      }
    });

    ws.views = [{ state: 'frozen', ySplit: 1 }];
  },

  /* One sheet per Module (respects current search/filter via this.filtered()). */
  async exportExcel(){
    if (!Auth.can('testcase_export')) return;
    const cols = [{ key:'no', label:'No', width:6 }, ...this.exportColumns()];
    const rows = this.filtered().map(t => ({ ...t, ...(t.customFields || {}), steps: stepsHtmlToText(t.steps || ''), code: tcCode(t) }));

    const byModule = new Map();
    rows.forEach(r => {
      const key = r.module || 'Tanpa Module';
      if (!byModule.has(key)) byModule.set(key, []);
      byModule.get(key).push(r);
    });

    const wb = new ExcelJS.Workbook();
    const usedNames = new Set();
    byModule.forEach((moduleRows, moduleName) => {
      // Numbering restarts per sheet (one sheet per module).
      this.buildSheet(wb, this.safeSheetName(moduleName, usedNames), cols, moduleRows.map((r, i) => ({ ...r, no: i + 1 })));
    });

    const buf = await wb.xlsx.writeBuffer();
    downloadBlob(buf, exportFileName('TestCase', this.ui.activeFileId, 'xlsx'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    ActivityLog.record('testcase_export', `${rows.length} test case di-export ke Excel`);
    Toast.show('Export Excel Test Case berhasil.', 'success');
  },
  exportCSV(){
    if (!Auth.can('testcase_export')) return;
    const cols = [{ key:'no', label:'No' }, ...this.exportColumns()];
    const rows = this.filtered().map((t, i) => ({ ...t, ...(t.customFields || {}), steps: stepsHtmlToText(t.steps || ''), no: i + 1, code: tcCode(t) }));
    downloadBlob(arrayToCSV(rows, cols), exportFileName('TestCase', this.ui.activeFileId, 'csv'), 'text/csv');
    ActivityLog.record('testcase_export', `${rows.length} test case di-export ke CSV`);
    Toast.show('Export CSV Test Case berhasil (siap import ke Google Spreadsheet).', 'success');
  },
  printList(){
    window.print();
  },

  bindStaticEvents(){
    bindBackdropClose(document.getElementById('tcModalOverlay'), () => this.onBackdropClick());
    bindPageSize('tcPageSize', this);
    stepsEditor = new Quill('#tcStepsEditor', {
      theme: 'snow',
      modules: {
        toolbar: [
          [{ header: [1, 2, 3, false] }],
          ['bold', 'italic', 'underline', 'strike'],
          [{ list: 'ordered' }, { list: 'bullet' }, { list: 'check' }],
          ['blockquote', 'code-block'],
          ['link', 'code'],
          ['clean']
        ]
      }
    });
    document.getElementById('tcAddBtn').addEventListener('click', () => this.openForm());
    document.getElementById('tcEmptyAddBtn').addEventListener('click', () => this.openForm());
    document.getElementById('tcForm').addEventListener('submit', e => this.submitForm(e));
    document.getElementById('runForm').addEventListener('submit', e => this.submitExecute(e));
    document.getElementById('runApproveBtn').addEventListener('click', () => this.setApproval(this.ui.executingId, 'approved'));
    document.getElementById('runRejectBtn').addEventListener('click', () => this.setApproval(this.ui.executingId, 'rejected'));
    document.getElementById('tcTranslateFileBtn').addEventListener('click', () => this.translateActiveFile());
    document.getElementById('tcModuleTrigger').addEventListener('click', () => this.openModuleCombobox());
    document.getElementById('tcModuleTrigger').addEventListener('keydown', e => this.onModuleTriggerKey(e));
    document.getElementById('tcModuleSearch').addEventListener('keydown', e => this.onModuleSearchKey(e));
    document.getElementById('tcModuleSearch').addEventListener('input', e => { this.showModuleError(''); this.renderModuleList(e.target.value); });
    document.getElementById('tcModuleAddBtn').addEventListener('click', () => this.addNewModule());
    document.getElementById('tcSearchInput').addEventListener('input', debounce(e => this.setSearch(e.target.value), 200));
    document.getElementById('tcSelectAll').addEventListener('change', e => {
      const rows = this.filtered().slice((this.ui.page-1)*this.ui.pageSize, this.ui.page*this.ui.pageSize);
      rows.forEach(r => e.target.checked ? this.ui.selected.add(r.id) : this.ui.selected.delete(r.id));
      this.render();
    });
    searchableSelect(document.getElementById('tcFilterModule'), 'Cari module...');
    ['tcFilterModule','tcFilterTypeTest','tcFilterStatus','tcFilterApproval'].forEach(id => {
      document.getElementById(id).addEventListener('change', e => {
        const map = { tcFilterModule:'module', tcFilterTypeTest:'typeTest', tcFilterStatus:'status', tcFilterApproval:'approval' };
        this.ui.filters[map[id]] = e.target.value; this.ui.page = 1; this.render();
      });
    });
    document.getElementById('tcFilterResetBtn').addEventListener('click', () => this.resetFilters());
    document.querySelectorAll('#tcTable thead th.sortable').forEach(th => {
      th.addEventListener('click', () => {
        const key = th.dataset.key;
        this.ui.sortDir = (this.ui.sortKey === key && this.ui.sortDir === 'asc') ? 'desc' : 'asc';
        this.ui.sortKey = key;
        this.render();
      });
    });
    document.getElementById('tcBulkDeleteBtn').addEventListener('click', () => this.bulkDelete());
    document.getElementById('tcBulkStatusSelect').addEventListener('change', e => { this.bulkUpdateStatus(e.target.value); e.target.value=''; });
    const importOverlay = document.getElementById('tcImportModalOverlay');
    const importDz = document.getElementById('tcImportDropzone');
    const importInput = document.getElementById('tcImportFileInput');
    const importPending = document.getElementById('tcImportPending');
    const importConfirmBtn = document.getElementById('tcImportConfirmBtn');
    let pendingFile = null;

    const stageFile = (file) => {
      if (!file) return;
      pendingFile = file;
      document.getElementById('tcImportFileName').textContent = file.name;
      document.getElementById('tcImportFileSize').textContent = `${(file.size / 1024).toFixed(1)} KB`;
      importDz.style.display = 'none';
      importPending.style.display = 'block';
      importConfirmBtn.style.display = 'inline-flex';
    };
    const resetImportModal = () => {
      pendingFile = null;
      importDz.style.display = 'flex';
      importPending.style.display = 'none';
      importConfirmBtn.style.display = 'none';
    };

    document.getElementById('tcImportBtn').addEventListener('click', () => { resetImportModal(); importOverlay.classList.add('active'); });
    document.getElementById('tcImportTemplateBtn').addEventListener('click', () => ImportPage.downloadTemplate());
    document.getElementById('tcImportTemplateMenuBtn').addEventListener('click', () => ImportPage.downloadTemplate());
    document.getElementById('tcImportCancelBtn').addEventListener('click', resetImportModal);
    importDz.addEventListener('click', () => importInput.click());
    importInput.addEventListener('change', e => { stageFile(e.target.files[0]); e.target.value = ''; });
    ['dragenter','dragover'].forEach(evt => importDz.addEventListener(evt, e => { e.preventDefault(); importDz.classList.add('dragover'); }));
    ['dragleave','drop'].forEach(evt => importDz.addEventListener(evt, e => { e.preventDefault(); importDz.classList.remove('dragover'); }));
    importDz.addEventListener('drop', e => stageFile(e.dataTransfer.files[0]));
    importConfirmBtn.addEventListener('click', () => {
      if (!pendingFile) return;
      this.importFile(pendingFile);
      importOverlay.classList.remove('active');
      resetImportModal();
    });
    document.getElementById('tcBackToFilesBtn').addEventListener('click', () => this.backToFiles());
    document.getElementById('tcNewFileBtn').addEventListener('click', async () => {
      if (Auth.isAdmin()){
        const result = await fileCreateDialog(Auth.workspaces());
        if (result) this.createFile(result.name, result.workspaceId);
      } else {
        const name = await promptDialog('File Baru', 'Nama file, misal: Sprint 12', '', 'Buat File');
        if (name) this.createFile(name);
      }
    });
  }
};

document.addEventListener('DOMContentLoaded', () => TestCaseModule.bindStaticEvents());
