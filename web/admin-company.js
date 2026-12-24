// 公司管理（保全公司主管）
async function sites() {
  const list = await api('site_list');
  $('#main').innerHTML = `
    <div class="card"><h2>新增案場（社區）</h2><div class="row"><input id="s_name" placeholder="名稱" class="grow"><input id="s_addr" placeholder="地址" class="grow"><button class="btn" id="s_go">新增</button></div></div>
    <div class="card"><h2>案場</h2><table><tr><th>名稱</th><th>社區代碼</th><th>啟用模組</th></tr>
      ${list.map((s) => `<tr><td>${esc(s.name)}</td><td><code>${esc(s.code || '')}</code></td>
        <td>${['schedule', 'residents', 'notices', 'parcels', 'visitors', 'facilities', 'repairs', 'fees', 'votes'].map((m) => {
          const licensed = s.company_modules.includes(m === 'schedule' ? 'schedule' : 'community');
          return `<label class="row" style="display:inline-flex;margin:0 8px 0 0;color:${licensed ? '#111' : '#aaa'}" title="${licensed ? '' : '貴公司尚未購買此模組'}"><input type="checkbox" data-mod="${s.id}" value="${m}" ${s.modules.includes(m) ? 'checked' : ''} ${licensed ? '' : 'disabled'}> ${MODULE_LABEL[m]}</label>`;
        }).join('')}</td></tr>`).join('')}
    </table><p class="muted">灰色的是貴公司尚未購買的模組（排班／社區管理），請洽系統商。</p></div>
    ${list.length ? `<div class="card"><h2>邀請總幹事／委員</h2>
      <p class="muted">產生 QR Code 給對方用 LINE 掃描，掃完就綁定好，不用輸入任何碼。</p>
      <label>社區</label><select id="i_site">${list.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>
      <label>對方姓名</label><input id="i_name" placeholder="例：王總幹事">
      <label>身分</label><select id="i_role"><option value="manager">總幹事</option><option value="committee">管委會委員</option></select>
      <button class="btn block" id="i_go">產生 QR Code</button>
      <div id="i_out"></div></div>` : ''}`;
  $('#s_go').onclick = (e) => run(e.target, async () => { await api('site_create', { name: $('#s_name').value, address: $('#s_addr').value }); toast('已新增'); await loadSites(); sites(); });
  $$('[data-mod]').forEach((c) => c.onchange = () => run(null, async () => {
    const id = c.dataset.mod;
    await api('site_update_modules', { site_id: id, modules: $$(`[data-mod="${id}"]:checked`).map((x) => x.value) });
    toast('已更新'); await loadSites();
  }));
  if ($('#i_go')) $('#i_go').onclick = (e) => run(e.target, async () => {
    const siteName = $('#i_site').selectedOptions[0].textContent;
    const role = $('#i_role').value, name = $('#i_name').value;
    const { code } = await api('staff_invite_create', { site_id: $('#i_site').value, role, display_name: name });
    const url = shareLink({ invite: code });
    $('#i_out').innerHTML = `<div class="sheet"><h2>${esc(siteName)}　${role === 'manager' ? '總幹事' : '管委會委員'}綁定</h2>
      <p>${esc(name)} 您好，請用 LINE 掃描：</p><div class="qr">${qrSvg(url, 4)}</div>
      <p class="muted">7 天內有效・只能使用一次。掃不到時可在管理頁輸入邀請碼 <b>${code}</b></p></div>
      <div class="row noprint"><button class="btn sub sm" onclick="print()">🖨️ 列印</button><button class="btn sub sm" id="i_copy">複製連結（傳 LINE 給對方）</button></div>`;
    $('#i_copy').onclick = () => navigator.clipboard.writeText(url).then(() => toast('已複製'), () => prompt('請複製這個連結', url));
  });
}

async function guards() {
  const list = await api('guard_list');
  const opts = SITES.filter((s) => SITES_ALL.includes(s.id)).map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
  $('#main').innerHTML = `
    <div class="card"><h2>新增保全</h2><div class="row">
      <input id="g_no" placeholder="員工編號" class="grow"><input id="g_name" placeholder="姓名" class="grow"><input id="g_phone" placeholder="電話" class="grow">
      <select id="g_site" class="grow"><option value="">未派駐</option>${opts}</select><button class="btn" id="g_go">新增</button></div></div>
    <div class="card"><table><tr><th>編號</th><th>姓名</th><th>派駐</th><th>LINE</th><th>綁定碼</th></tr>
      ${list.map((g) => `<tr><td>${esc(g.employee_no)}</td><td>${esc(g.name)}${g.role === 'admin' ? ' <span class="tag">主管</span>' : ''}</td>
        <td><select data-gsite="${g.id}" data-phone="${esc(g.phone || '')}"><option value="">未派駐</option>${opts}</select></td>
        <td>${g.bound ? '✅ 已綁定' : '未綁定'}</td><td><code>${g.bound ? '' : esc(g.bind_code)}</code></td></tr>`).join('')}
    </table></div>`;
  list.forEach((g) => { const s = $(`[data-gsite="${g.id}"]`); s.value = g.site_id || ''; });
  $$('[data-gsite]').forEach((s) => s.onchange = () => run(null, async () => { await api('guard_update', { id: s.dataset.gsite, site_id: s.value || null, phone: s.dataset.phone }); toast('已更新'); }));
  $('#g_go').onclick = (e) => run(e.target, async () => {
    const r = await api('guard_create', { employee_no: $('#g_no').value, name: $('#g_name').value, phone: $('#g_phone').value, site_id: $('#g_site').value });
    alert(`已新增。請把員工編號 ${r.employee_no} 與綁定碼 ${r.bind_code} 交給保全，在保全頁綁定 LINE。`); guards();
  });
}

async function leaves() {
  const list = await api('leave_list');
  $('#main').innerHTML = `<div class="card"><h2>劃休申請</h2><table><tr><th>日期</th><th>保全</th><th>原因</th><th></th></tr>
    ${list.map((l) => `<tr><td>${String(l.day).slice(0, 10)}</td><td>${esc(l.guard_name)}（${esc(l.employee_no)}）</td><td>${esc(l.reason || '')}</td>
      <td>${l.status === 'requested' ? `<button class="btn sm" data-ok="${l.id}">核准</button> <button class="btn danger sm" data-no="${l.id}">駁回</button>` : '<span class="tag green">已核准</span>'}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">沒有申請</td></tr>'}
  </table></div>`;
  $$('[data-ok],[data-no]').forEach((b) => b.onclick = () => run(b, async () => { await api('leave_decide', { id: b.dataset.ok || b.dataset.no, approve: !!b.dataset.ok }); leaves(); }));
}

async function shifts() {
  const own = SITES.filter((x) => SITES_ALL.includes(x.id));
  if (!own.length) { $('#main').innerHTML = '<div class="card">還沒有案場，請先到「案場與總幹事」新增</div>'; return; }
  if (!SITE || !SITES_ALL.includes(SITE.id)) SITE = own[0];
  const from = new Date().toISOString().slice(0, 10);
  const to = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const [list, gs] = await Promise.all([api('shift_list', { site_id: SITE.id, from, to }), api('guard_list')]);
  $('#main').innerHTML = `
    ${own.length > 1 ? `<div class="card"><select id="h_site">${own.map((x) => `<option value="${x.id}" ${x.id === SITE.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></div>` : ''}
    <div class="card"><h2>${esc(SITE.name)}：新增班次</h2><div class="row">
      <select id="h_g" class="grow"><option value="">未指定</option>${gs.filter((g) => g.active).map((g) => `<option value="${g.id}">${esc(g.name)}</option>`).join('')}</select>
      <input type="datetime-local" id="h_s" class="grow"><input type="datetime-local" id="h_e" class="grow"><button class="btn" id="h_go">新增</button></div></div>
    <div class="card"><h2>未來 14 天</h2><table><tr><th>時間</th><th>保全</th><th>備註</th></tr>
      ${list.map((s) => `<tr><td>${fmtTime(s.starts_at)} – ${fmtTime(s.ends_at)}</td><td>${esc(s.guard_name || '（空班）')}</td><td>${esc(s.note || '')}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">沒有班次</td></tr>'}
    </table></div>`;
  if ($('#h_site')) $('#h_site').onchange = () => { SITE = own.find((x) => x.id === $('#h_site').value); shifts(); };
  $('#h_go').onclick = (e) => run(e.target, async () => {
    await api('shift_create', { site_id: SITE.id, guard_id: $('#h_g').value || null, starts_at: new Date($('#h_s').value).toISOString(), ends_at: new Date($('#h_e').value).toISOString() });
    shifts();
  });
}


// ================= 公司管理首頁：今天要處理的事 =================
async function companyHome() {
  const sched = (ME.company?.modules || []).includes('schedule');
  const [gs, ls] = await Promise.allSettled([api('guard_list'), sched ? api('leave_list') : Promise.resolve([])]);
  const guardsList = gs.status === 'fulfilled' ? gs.value : [];
  const leavesList = ls.status === 'fulfilled' ? ls.value : [];
  const pendingLeaves = leavesList.filter((l) => l.status === 'requested').length;
  const active = guardsList.filter((g) => g.active !== false);
  const unbound = active.filter((g) => !g.bound).length;
  const unassigned = active.filter((g) => g.role !== 'admin' && !g.site_id).length;
  const own = SITES.filter((x) => SITES_ALL.includes(x.id));
  $('#main').innerHTML = `
    <h2 class="section">今天要處理的事</h2>
    ${todoCards([
      { tab: 'leaves', label: '🌴 待審核劃休', count: pendingLeaves, urgent: true },
      { tab: 'guards', label: '🛡️ 保全還沒綁 LINE', count: unbound },
      { tab: 'guards', label: '📍 保全未派駐', count: unassigned },
    ])}
    <h2 class="section">常用</h2>
    ${tileGrid([
      sched && ['shifts', '📅 班表'], sched && ['leaves', '🌴 劃休審核', pendingLeaves],
      ['guards', '🛡️ 保全名單'], ['sites', '🏢 案場與總幹事'],
    ].filter(Boolean))}
    <div class="card"><h2>案場（${own.length}）</h2>${own.map((x) => `<div class="item row"><span class="grow">${esc(x.name)}</span>
      ${CONSOLES.includes('community') && (x.modules || []).some((m) => m !== 'schedule') ? `<button class="btn sub sm" data-cs="${x.id}">進社區管理 →</button>` : ''}</div>`).join('') || '<p class="muted">尚無案場</p>'}</div>`;
  bindTiles();
  $$('[data-cs]').forEach((b) => b.onclick = () => enterConsole('community', null, b.dataset.cs));
}
