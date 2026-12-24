// 系統商後台：客戶公司、模組授權、官方帳號開通精靈
const CO_KIND = { security: '保全公司', property: '物業公司', both: '保全＋物業' };
const LICENSE = { schedule: '排班', community: '社區管理' };
const CH_STATUS = { draft: '<span class="tag">設定中</span>', verified: '<span class="tag outage">檢查通過，待上線</span>', live: '<span class="tag green">已上線</span>' };
const webBase = location.origin + location.pathname.replace(/[^/]*$/, '');
let PF_COMPANY = null, PF_CHANNEL = null;

async function platform() {
  if (PF_CHANNEL) return wizard(PF_CHANNEL);
  if (PF_COMPANY) return companyView(PF_COMPANY);
  const list = await api('platform_overview');
  $('#main').innerHTML = `
    <div class="card"><h2>客戶公司</h2><table><tr><th>公司</th><th>授權模組</th><th>社區</th><th>員工</th><th>戶數</th><th>本月推播則數</th></tr>
      ${list.map((c) => `<tr class="click" data-co="${c.id}"><td><b>${esc(c.name)}</b>${c.active ? '' : ' <span class="tag urgent">停用</span>'}<div class="muted">${CO_KIND[c.kind]}${c.contract_until ? '・合約到 ' + String(c.contract_until).slice(0, 10) : ''}</div></td>
        <td>${c.modules.map((m) => `<span class="tag">${LICENSE[m]}</span>`).join('')}</td><td>${c.sites}</td><td>${c.guards}</td><td>${c.units}</td><td>${c.messages_this_month}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">尚無客戶</td></tr>'}
    </table></div>
    <div class="card"><h2>新增客戶公司</h2>${companyForm({})}</div>`;
  bindCompanyForm(null);
  $$('[data-co]').forEach((tr) => tr.onclick = () => { PF_COMPANY = tr.dataset.co; platform(); });
}

function companyForm(c) {
  const mods = c.modules || ['schedule'];
  return `<div class="row"><input id="co_name" placeholder="公司名稱" value="${esc(c.name || '')}" class="grow">
      <select id="co_kind" style="width:auto">${Object.entries(CO_KIND).map(([k, v]) => `<option value="${k}" ${k === (c.kind || 'security') ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
    <div class="row" style="margin-top:8px">${Object.entries(LICENSE).map(([k, v]) => `<label class="row" style="color:#111;margin:0 12px 0 0"><input type="checkbox" class="co_mod" value="${k}" ${mods.includes(k) ? 'checked' : ''}> ${v}</label>`).join('')}
      <label class="muted">合約到</label><input type="date" id="co_until" value="${c.contract_until ? String(c.contract_until).slice(0, 10) : ''}" style="width:auto">
      ${c.id ? `<label class="row" style="color:#111"><input type="checkbox" id="co_active" ${c.active ? 'checked' : ''}> 啟用</label>` : ''}</div>
    <button class="btn" id="co_go" style="margin-top:8px">${c.id ? '儲存' : '新增'}</button>`;
}
function bindCompanyForm(id) {
  $('#co_go').onclick = (e) => run(e.target, async () => {
    const r = await api('company_save', { id, name: $('#co_name').value, kind: $('#co_kind').value, modules: $$('.co_mod:checked').map((x) => x.value),
      contract_until: $('#co_until').value || null, active: $('#co_active') ? $('#co_active').checked : true });
    toast('已儲存'); PF_COMPANY = r.id; platform();
  });
}

async function companyView(id) {
  const d = await api('company_detail', { company_id: id });
  const siteName = (sid) => (d.sites.find((s) => s.id === sid) || {}).name || '';
  $('#main').innerHTML = `
    <div class="card"><button class="btn sub sm" id="pf_back">← 客戶列表</button><h2 style="margin-top:10px">${esc(d.company.name)}</h2>${companyForm(d.company)}</div>
    <div class="card"><h2>公司主管帳號</h2>
      <table><tr><th>員工編號</th><th>姓名</th><th>綁定碼</th><th>LINE</th></tr>${d.admins.map((a) => `<tr><td>${esc(a.employee_no)}</td><td>${esc(a.name)}</td><td><code>${a.bound ? '' : esc(a.bind_code)}</code></td><td>${a.bound ? '✅' : '未綁定'}</td></tr>`).join('')}</table>
      <div class="row" style="margin-top:8px"><input id="ad_no" placeholder="員工編號" class="grow"><input id="ad_name" placeholder="姓名" class="grow"><button class="btn" id="ad_go">建立主管</button></div>
      <p class="muted">主管用公司員工帳號的保全頁輸入員工編號＋綁定碼綁定 LINE，之後自己建社區、保全與總幹事邀請碼。</p></div>
    <div class="card"><h2>社區</h2><table><tr><th>社區</th><th>代碼</th><th>戶數</th></tr>${d.sites.map((s) => `<tr><td>${esc(s.name)}</td><td><code>${esc(s.code)}</code></td><td>${s.units}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">尚無社區</td></tr>'}</table>
      <div class="row" style="margin-top:8px"><input id="st_name" placeholder="社區名稱（遠端開通時由我方代建）" class="grow"><button class="btn sub" id="st_go">新增社區</button></div></div>
    <div class="card"><h2>LINE 官方帳號</h2>
      <table><tr><th>帳號</th><th>用途</th><th>狀態</th><th>本月用量</th><th></th></tr>${d.channels.map((c) => `<tr>
        <td>${esc(c.display_name || '（尚未查詢）')}<div class="muted">${esc(c.basic_id || '')} LIFF ${esc(c.liff_id)}</div></td>
        <td>${c.kind === 'company' ? '員工帳號（保全、主管）' : '住戶帳號：' + esc(siteName(c.site_id))}</td><td>${CH_STATUS[c.setup_status]}</td>
        <td>${c.usage && c.usage.limit ? `${c.usage.used} / ${c.usage.limit}` : c.usage && c.usage.used != null ? `${c.usage.used}（不限）` : ''}</td>
        <td><button class="btn sm" data-wiz="${c.id}">開通精靈</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">尚未登記</td></tr>'}</table>
      <h3>登記新帳號</h3>
      <p class="muted">前置作業：社區在 LINE Official Account Manager 建好帳號、把我方開通專用帳號加為管理員；我方啟用 Messaging API（Provider 選我方，不可更改）、發 long-lived token、建 LINE Login channel＋LIFF。</p>
      <div class="row"><select id="ch_kind" style="width:auto"><option value="community">住戶帳號（每社區一個）</option><option value="company">員工帳號（每家公司一個）</option></select>
        <select id="ch_site" class="grow">${d.sites.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></div>
      <div class="row"><input id="ch_login" placeholder="LINE Login channel ID" class="grow"><input id="ch_liff" placeholder="LIFF ID" class="grow"></div>
      <div class="row"><input id="ch_secret" placeholder="Messaging API channel secret" class="grow" autocomplete="off"><input id="ch_token" placeholder="Channel access token（long-lived）" class="grow" autocomplete="off"></div>
      <select id="ch_plan" style="width:auto"><option value="">方案（選填）</option><option value="free">免費（200 則）</option><option value="light">中用量（3,000 則）</option><option value="standard">高用量（6,000 則）</option></select>
      <button class="btn" id="ch_go">登記並開始開通</button>
      <p class="muted">密鑰只存進 Supabase Vault，資料表與畫面都不會再顯示。</p></div>`;
  bindCompanyForm(id);
  $('#pf_back').onclick = () => { PF_COMPANY = null; platform(); };
  $('#ch_kind').onchange = () => $('#ch_site').classList.toggle('hidden', $('#ch_kind').value === 'company');
  $('#ad_go').onclick = (e) => run(e.target, async () => {
    const r = await api('company_admin_create', { company_id: id, employee_no: $('#ad_no').value, name: $('#ad_name').value });
    alert(`已建立。員工編號 ${r.employee_no}，綁定碼 ${r.bind_code}`); companyView(id);
  });
  $('#st_go').onclick = (e) => run(e.target, async () => { await api('platform_site_create', { company_id: id, name: $('#st_name').value }); companyView(id); });
  $('#ch_go').onclick = (e) => run(e.target, async () => {
    const { secret, token } = checkCreds($('#ch_secret').value, $('#ch_token').value);
    const r = await api('channel_save', { company_id: id, kind: $('#ch_kind').value, site_id: $('#ch_kind').value === 'community' ? $('#ch_site').value : null,
      login_channel_id: $('#ch_login').value.trim(), liff_id: $('#ch_liff').value.trim(), channel_secret: secret, access_token: token, plan: $('#ch_plan').value });
    PF_CHANNEL = r.id; platform();
  });
  $$('[data-wiz]').forEach((b) => b.onclick = () => { PF_CHANNEL = b.dataset.wiz; platform(); });
}

/** 送出前先檢查格式：secret 是 32 碼英數，long-lived token 約 170 字。常見錯誤是貼反、貼成 ID 或沒複製完整 */
function checkCreds(secretRaw, tokenRaw) {
  const secret = secretRaw.trim(), token = tokenRaw.trim();
  if (!secret && !token) return { secret, token };
  if (!/^[0-9a-f]{32}$/i.test(secret)) {
    if (token && /^[0-9a-f]{32}$/i.test(token)) throw new Error('secret 和 token 好像貼反了：32 碼那串是 channel secret，很長那串才是 access token');
    throw new Error(`channel secret 應該是 32 碼英文數字（現在 ${secret.length} 碼），請從 Messaging API channel 的 Basic settings 複製`);
  }
  if (token.length < 100) throw new Error(`channel access token 太短（現在 ${token.length} 字，正確的約 170 字），請到 Messaging API 分頁最下面「Channel access token (long-lived)」按複製圖示`);
  if (/\s/.test(token)) throw new Error('channel access token 中間有空白或換行，請重新複製');
  return { secret, token };
}

async function wizard(id) {
  const ch = await api('channel_get', { id });
  const page = ch.kind === 'community' ? 'resident.html' : 'index.html';
  const endpoint = `${webBase}${page}?lid=${ch.liff_id}`;
  const st = Object.fromEntries(ch.steps.map((s) => [s.key, s]));
  const okTag = (k) => st[k].ok ? '<span class="tag green">✓ 通過</span>' : st[k].detail && st[k].detail.ok === false ? `<span class="tag urgent">✗ ${esc(st[k].detail.reason || '未通過')}</span>` : '<span class="tag">未完成</span>';
  const q = st.quota.detail;
  $('#main').innerHTML = `<div class="card"><button class="btn sub sm" id="wz_back">← 回客戶公司</button>
    <h2 style="margin-top:10px">開通精靈：${esc(ch.display_name || ch.liff_id)} ${CH_STATUS[ch.setup_status]}</h2>
    <p class="muted">${ch.kind === 'company' ? '客戶公司員工帳號（保全、主管用）' : '社區住戶帳號（住戶、總幹事、委員用）'}</p>
    <div class="list">
      <div class="item"><b>1. Token 有效、帳號是對的</b> ${okTag('bot')}<div class="muted">呼叫 GET /v2/bot/info 取回帳號名稱與 basic ID</div>
        <button class="btn sm" data-step="bot">檢查 Token</button></div>
      <div class="item"><b>2. 確認帳號名稱</b> ${okTag('name_confirmed')}
        ${st.bot.ok ? `<div>LINE 回傳：<b class="big">${esc(st.bot.detail.display_name)}</b>（${esc(st.bot.detail.basic_id)}）</div><button class="btn sm" data-step="name_confirmed">名稱正確</button>` : '<div class="muted">先完成第 1 步</div>'}</div>
      <div class="item"><b>3. Webhook 與 channel secret</b> ${okTag('webhook')}<div class="muted">自動寫入 <code>${esc(ch.webhook_url)}</code> 並請 LINE 打一次測試，簽章驗證通過才算成功</div>
        <button class="btn sm" data-step="webhook">設定並測試</button></div>
      <div class="item"><b>4. 圖文選單</b> ${okTag('richmenu')}<div class="muted">${ch.kind === 'company' ? '建立保全選單並設為預設' : '建立住戶、管理兩組，住戶版設為預設'}</div>
        <button class="btn sm" data-step="richmenu">建立圖文選單</button></div>
      <div class="item"><b>5. LIFF 登入＋同一 Provider</b> ${okTag('liff')} ${okTag('provider')}
        <div class="muted">LINE Developers 的 LIFF Endpoint URL 請設為：<br><code>${esc(endpoint)}</code><br>scope 勾 openid、profile；bot link 指向這個帳號、選 Aggressive；channel 切到 Published。</div>
        <div class="qr">${qrSvg(ch.liff_check_url, 4)}</div><div class="muted center">用「開通專用 LINE 帳號」的手機掃描，掃完按重新整理</div>
        <button class="btn sub sm" id="wz_reload">重新整理</button></div>
      <div class="item"><b>6. 方案與額度</b> ${okTag('quota')}
        ${q && q.ok ? `<div>每月上限 ${q.limit ?? '不限'}、本月已用 ${q.used}${q.estimate != null ? `、依戶數估算每月約 ${q.estimate} 則` : ''}</div>${q.warn ? '<div class="tag urgent">方案額度低於估算用量，請建議總幹事升級</div>' : ''}` : ''}
        <button class="btn sm" data-step="quota">查詢額度</button></div>
    </div>
    <button class="btn block" id="wz_live" ${ch.setup_status === 'verified' ? '' : 'disabled'} style="margin-top:12px">${ch.setup_status === 'live' ? '已上線' : '上線（對住戶開放）'}</button>
    ${ch.setup_status === 'live' && ch.kind === 'community' ? `<p class="muted">下一步：匯入戶別、列印綁定通知單寄給總幹事張貼（通知單上的 QR 會開這個帳號的 LIFF，順便加好友）。</p>` : ''}
    </div>
    <div class="card"><h2>更新憑證</h2><p class="muted">重發 token 或 secret 後貼上新的一組，舊的會從 Vault 刪除，檢查要重跑。</p>
      <div class="row"><input id="up_login" value="${esc(ch.login_channel_id)}" class="grow" placeholder="LINE Login channel ID"><input id="up_liff" value="${esc(ch.liff_id)}" class="grow" placeholder="LIFF ID"></div>
      <div class="row"><input id="up_secret" placeholder="新的 channel secret" class="grow" autocomplete="off"><input id="up_token" placeholder="新的 channel access token" class="grow" autocomplete="off"></div>
      <button class="btn sub" id="up_go">更新</button></div>`;
  $('#wz_back').onclick = () => { PF_CHANNEL = null; platform(); };
  $('#wz_reload').onclick = () => wizard(id);
  $$('[data-step]').forEach((b) => b.onclick = () => run(b, async () => { await api('channel_check', { id, step: b.dataset.step }); wizard(id); }));
  $('#wz_live').onclick = (e) => run(e.target, async () => { const r = await api('channel_go_live', { id }); toast(`已上線，${r.synced} 人換上新選單`); wizard(id); });
  $('#up_go').onclick = (e) => run(e.target, async () => {
    const { secret, token } = checkCreds($('#up_secret').value, $('#up_token').value);
    await api('channel_save', { id, login_channel_id: $('#up_login').value.trim(), liff_id: $('#up_liff').value.trim(), channel_secret: secret, access_token: token });
    toast('已更新'); wizard(id);
  });
}

