// 社區管理（總幹事、委員；公司主管也可進入自己公司的社區）
// ================= 住戶 =================
async function residents() {
  const [units, pending] = await Promise.all([api('unit_list', { site_id: SITE.id }), api('member_pending_list', { site_id: SITE.id })]);
  const bound = units.filter((u) => u.residents.some((r) => r.status === 'active')).length;
  $('#main').innerHTML = `
    ${pending.length ? `<div class="card"><h2>待審核（${pending.length}）</h2><table>
      <tr><th>戶號</th><th>稱呼</th><th>身分</th><th>電話</th><th></th></tr>
      ${pending.map((p) => `<tr><td>${esc(p.building)} ${esc(p.unit_no)}</td><td>${esc(p.display_name)}</td><td>${REL[p.relation]}</td><td>${esc(p.phone || '')}</td>
        <td class="row"><button class="btn sm" data-ok="${p.unit_id}|${p.membership_id}">核准</button><button class="btn danger sm" data-no="${p.unit_id}|${p.membership_id}">拒絕</button></td></tr>`).join('')}
    </table></div>` : ''}
    <div class="card noprint">
      <div class="row"><h2 class="grow" style="margin:0">住戶名冊</h2><span class="muted">綁定率 ${units.length ? Math.round(bound / units.length * 100) : 0}%（${bound}/${units.length} 戶）</span></div>
      <div class="row" style="margin-top:10px">
        <button class="btn sub sm" id="csvBtn">匯入戶別 CSV</button>
        <button class="btn sub sm" id="printBtn">列印綁定通知單</button>
        <input type="file" id="csvFile" accept=".csv,text/csv" class="hidden">
      </div>
      <p class="muted">CSV 欄位：棟別,樓層,戶號,坪數，可加 車位,虛擬帳號（第一列為標題）。已存在的戶號只更新這些欄位，不會改驗證碼；沒有「車位」「虛擬帳號」欄時保留原值。</p>
      <table>
        <tr><th>戶號</th><th>坪數／車位</th><th>驗證碼</th><th>住戶</th><th></th></tr>
        ${units.map((u) => `<tr>
          <td>${esc(u.building)} ${esc(u.unit_no)}${u.status === 'vacant' ? ' <span class="tag">空戶</span>' : ''}${u.locked ? ' <span class="tag urgent">鎖定中</span>' : ''}</td>
          <td>${u.area_ping ?? ''}${u.parking_spaces ? `／${u.parking_spaces} 車位` : ''}${u.virtual_account ? `<div class="muted">虛擬帳號 ${esc(u.virtual_account)}</div>` : ''}</td><td><code>${esc(u.bind_code)}</code></td>
          <td>${u.residents.map((r) => `<div>${esc(r.display_name)} <span class="muted">${REL[r.relation]}${r.is_primary ? '・主要' : ''}${r.status === 'pending' ? '・待審' : ''} ${esc(r.phone || '')}</span>
            <button class="btn danger sm" data-rm="${u.id}|${r.membership_id}" title="移除">✕</button></div>`).join('')}</td>
          <td class="row"><button class="btn sub sm" data-regen="${u.id}">重發碼</button><button class="btn danger sm" data-out="${u.id}">遷出</button></td>
        </tr>`).join('')}
      </table>
    </div>
    <div id="sheets"></div>`;
  const decide = (v, approve) => { const [unit_id, membership_id] = v.split('|'); return api('member_decide', { unit_id, membership_id, approve }); };
  $$('[data-ok]').forEach((b) => b.onclick = () => run(b, async () => { await decide(b.dataset.ok, true); toast('已核准'); residents(); }));
  $$('[data-no]').forEach((b) => b.onclick = () => run(b, async () => { await decide(b.dataset.no, false); toast('已拒絕'); residents(); }));
  $$('[data-rm]').forEach((b) => b.onclick = () => confirm('移除這位住戶的綁定？') && run(b, async () => {
    const [unit_id, membership_id] = b.dataset.rm.split('|'); await api('member_remove', { unit_id, membership_id }); residents();
  }));
  $$('[data-regen]').forEach((b) => b.onclick = () => confirm('重發驗證碼？舊碼將失效（已綁定的住戶不受影響）') && run(b, async () => { await api('unit_regen_code', { unit_id: b.dataset.regen }); residents(); }));
  $$('[data-out]').forEach((b) => b.onclick = () => confirm('設為遷出？該戶所有住戶 LINE 綁定會失效，驗證碼重發。') && run(b, async () => {
    const r = await api('unit_move_out', { unit_id: b.dataset.out }); toast(`已遷出，解除 ${r.removed} 位住戶`); residents();
  }));
  $('#csvBtn').onclick = () => $('#csvFile').click();
  $('#csvFile').onchange = () => run(null, async () => {
    const r = await api('unit_import_csv', { site_id: SITE.id, csv: await $('#csvFile').files[0].text() });
    $('#csvFile').value = '';
    if (r.errors.length) { alert('匯入失敗，請修正後再試：\n' + r.errors.join('\n')); return; }
    toast(`新增 ${r.created} 戶、更新 ${r.updated} 戶`); residents();
  });
  $('#printBtn').onclick = (e) => run(e.target, async () => {
    const s = await api('bind_sheet', { site_id: SITE.id });
    $('#sheets').innerHTML = `<div class="row noprint" style="margin-bottom:8px"><button class="btn" onclick="print()">🖨️ 列印</button></div>` + s.sheets.map((x) => `
      <div class="sheet">
        <h2>${esc(s.site_name)}　LINE 住戶服務綁定通知</h2>
        <p>戶號：<b>${esc(x.unit_text)}</b></p>
        <div class="qr">${qrSvg(x.url, 4)}</div>
        <p>用 LINE 掃描 QR Code，輸入下方驗證碼即可完成綁定</p>
        <p class="muted">社區代碼</p><div class="code">${esc(s.site_code)}</div>
        <p class="muted">驗證碼（請勿外流）</p><div class="code">${esc(x.bind_code)}</div>
        <p class="muted">綁定後可收到公告、包裹到件通知，並用 LINE 出示領件 QR Code。</p>
      </div>`).join('');
    $('#sheets').scrollIntoView();
  });
}

// ================= 公告 =================
async function notices() {
  const list = await api('notice_admin_list', { site_id: SITE.id });
  const now = Date.now();
  const state = (n) => new Date(n.publish_at) > now ? '<span class="tag">排程中</span>' : n.expire_at && new Date(n.expire_at) <= now ? '<span class="tag">已下架</span>' : '<span class="tag green">上架中</span>';
  $('#main').innerHTML = `
    ${ROLE !== 'committee' ? `<div class="card"><h2>發布公告</h2>
      <label>標題</label><input id="n_title" maxlength="100">
      <label>內文</label><textarea id="n_body"></textarea>
      <div class="row">
        <div class="grow"><label>類別</label><select id="n_cat">${Object.entries(CAT).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>
        <div class="grow"><label>發布時間（空白＝立即）</label><input type="datetime-local" id="n_pub"></div>
        <div class="grow"><label>下架時間（選填）</label><input type="datetime-local" id="n_exp"></div>
      </div>
      <label class="row" style="color:#111"><input type="checkbox" id="n_pin"> 置頂</label>
      <label>附圖（最多 4 張）</label><input type="file" id="n_img" accept="image/*" multiple>
      <p class="muted" id="n_hint">「一般」「活動」只出現在住戶公告欄，不推播。</p>
      <button class="btn block" id="n_go">發布</button></div>` : ''}
    <div class="card"><h2>公告列表</h2><table>
      <tr><th>標題</th><th>類別</th><th>狀態</th><th>已讀戶數</th><th></th></tr>
      ${list.map((n) => `<tr><td>${n.pinned ? '📌 ' : ''}${esc(n.title)}<div class="muted">${fmtTime(n.publish_at)}${n.expire_at ? ' ～ ' + fmtTime(n.expire_at) : ''}</div></td>
        <td><span class="tag ${n.category}">${CAT[n.category]}</span>${n.pushed_at ? '<div class="muted">已推播</div>' : ''}</td><td>${state(n)}</td>
        <td>${n.read_units} / ${n.total_units}</td>
        <td>${ROLE !== 'committee' ? `<button class="btn sub sm" data-pin="${n.id}" data-v="${n.pinned ? 0 : 1}">${n.pinned ? '取消置頂' : '置頂'}</button>
          <button class="btn sub sm" data-off="${n.id}">下架</button><button class="btn danger sm" data-del="${n.id}">刪除</button>` : ''}</td></tr>`).join('')}
    </table></div>`;
  if (ROLE === 'committee') return;
  $('#n_cat').onchange = () => $('#n_hint').textContent = ['urgent', 'outage'].includes($('#n_cat').value)
    ? '⚠️ 此類別會主動推播給全社區住戶（計 LINE 訊息則數），只推一次，修改不重推。' : '「一般」「活動」只出現在住戶公告欄，不推播。';
  $('#n_go').onclick = (e) => run(e.target, async () => {
    const files = [...$('#n_img').files];
    if (files.length > 4) throw new Error('附圖最多 4 張');
    const toIso = (v) => v ? new Date(v).toISOString() : null;
    const r = await api('notice_create', {
      site_id: SITE.id, title: $('#n_title').value, body: $('#n_body').value, category: $('#n_cat').value, pinned: $('#n_pin').checked,
      publish_at: toIso($('#n_pub').value), expire_at: toIso($('#n_exp').value), images: await Promise.all(files.map((f) => fileToDataUrl(f))),
    });
    toast(r.pushed ? '已發布並推播' : '已發布'); notices();
  });
  $$('[data-pin]').forEach((b) => b.onclick = () => run(b, async () => { await api('notice_update', { id: b.dataset.pin, pinned: b.dataset.v === '1' }); notices(); }));
  $$('[data-off]').forEach((b) => b.onclick = () => run(b, async () => { await api('notice_update', { id: b.dataset.off, expire_at: new Date(Date.now() + 1000).toISOString() }); setTimeout(notices, 1100); }));
  $$('[data-del]').forEach((b) => b.onclick = () => confirm('刪除公告？') && run(b, async () => { await api('notice_delete', { id: b.dataset.del }); notices(); }));
}

// ================= 包裹 =================
let parcelFilter = 'waiting';
async function parcels() {
  const q = parcelFilter === 'overdue' ? { overdue: true } : { status: parcelFilter || null };
  const list = await api('parcel_admin_list', { site_id: SITE.id, ...q });
  const F = { waiting: '待領', overdue: '逾期未領（7 天以上）', picked: '已領', '': '全部' };
  $('#main').innerHTML = `<div class="card">
    <div class="row">${Object.entries(F).map(([k, v]) => `<button class="btn ${k === parcelFilter ? '' : 'sub'} sm" data-f="${k}">${v}</button>`).join('')}</div>
    <table style="margin-top:10px"><tr><th>戶號</th><th>類型</th><th>收件人</th><th>登記</th><th>領取</th><th>照片／簽名</th></tr>
    ${list.map((p) => `<tr><td>${esc(p.unit_text)}</td><td>${KIND[p.kind]}${p.direction === 'deposit' ? '（寄放）' : ''}<div class="muted">${esc(p.carrier || '')} ${esc(p.location || '')}</div></td>
      <td>${esc(p.recipient_name || '')}</td><td>${fmtTime(p.logged_at)}<div class="muted">${esc(p.logged_by_name || '')}</div></td>
      <td>${p.picked_at ? `${fmtTime(p.picked_at)}<div class="muted">${esc(p.picked_by_name)}／經手 ${esc(p.handled_by_name || '')}</div>` : '—'}</td>
      <td>${p.photo ? `<a href="${esc(p.photo)}" target="_blank"><img class="thumb" src="${esc(p.photo)}" alt="照片"></a>` : ''}
          ${p.signature ? `<a href="${esc(p.signature)}" target="_blank"><img class="thumb" src="${esc(p.signature)}" alt="簽名"></a>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">沒有資料</td></tr>'}
    </table></div>`;
  $$('[data-f]').forEach((b) => b.onclick = () => { parcelFilter = b.dataset.f; parcels(); });
}

// ================= 訪客 =================
const APPROVAL = { waiting: '待住戶確認', approved: '已同意', rejected: '已拒絕' };
const SOURCE = { pre_registered: '住戶預約', walk_in: '臨時登記' };
async function visitors() {
  const list = await api('visitor_admin_list', { site_id: SITE.id });
  $('#main').innerHTML = `<div class="card"><h2>訪客紀錄（近 500 筆）</h2>
    <p class="muted">訪客姓名、車號保留 1 年後自動清除。</p>
    <table><tr><th>戶號</th><th>訪客</th><th>來源</th><th>入內</th><th>離開</th><th>經手</th></tr>
    ${list.map((v) => `<tr><td>${esc(v.unit_text)}</td>
      <td>${v.pii_purged_at ? '<span class="muted">（已清除）</span>' : esc(v.visitor_name)} ${v.headcount} 人<div class="muted">${esc(v.plate_no || '')}</div></td>
      <td>${SOURCE[v.source] || v.source}${v.approval !== 'approved' ? ` <span class="tag">${APPROVAL[v.approval]}</span>` : ''}<div class="muted">${v.expected_at ? '預計 ' + fmtTime(v.expected_at) : ''}</div></td>
      <td>${fmtTime(v.checked_in_at) || '—'}</td><td>${fmtTime(v.checked_out_at) || (v.checked_in_at ? '<span class="tag urgent">未離開</span>' : '—')}</td>
      <td>${esc(v.guard_name || '')}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">沒有資料</td></tr>'}
    </table></div>`;
}

// ================= 公設 =================
const WD = ['日', '一', '二', '三', '四', '五', '六'];
const BSTATUS = { booked: '已預約', requested: '待審核／抽籤中', cancelled: '已取消', rejected: '未核准', lost: '未中籤' };
let editFacility = null;
async function facilities() {
  const mgr = ROLE !== 'committee';
  const today = new Date().toLocaleDateString('sv', { timeZone: TZ });
  const to = new Date(Date.now() + 30 * 86400000).toLocaleDateString('sv', { timeZone: TZ });
  const [{ facilities: list, settings }, books] = await Promise.all([
    api('facility_list', { site_id: SITE.id }), api('facility_admin_bookings', { site_id: SITE.id, from: today, to }),
  ]);
  const f = editFacility || { name: '', open_rules: [1, 2, 3, 4, 5, 6, 0].map((weekday) => ({ weekday, start: '09:00', end: '21:00' })), slot_minutes: 60, capacity: 1, needs_approval: false,
    cost_points: 1, book_ahead_days: 14, weekly_limit_per_unit: '', cancel_before_hours: 2, lottery: false, lottery_draw_hours: 48, active: true };
  const rule = (r) => `<div class="row rule"><select class="r_wd" style="width:auto">${WD.map((w, i) => `<option value="${i}" ${i === r.weekday ? 'selected' : ''}>週${w}</option>`).join('')}</select>
    <input type="time" class="r_s" value="${r.start}" style="width:auto"> – <input type="time" class="r_e" value="${r.end}" style="width:auto"><button class="btn danger sm r_rm" type="button">✕</button></div>`;
  $('#main').innerHTML = `
    ${mgr ? `<div class="card"><h2>${f.id ? '編輯公設：' + esc(f.name) : '新增公設'}</h2>
      <label>名稱</label><input id="f_name" value="${esc(f.name)}" placeholder="例：健身房、KTV、烤肉區">
      <label>開放時段</label><div id="f_rules">${f.open_rules.map(rule).join('')}</div><button class="btn sub sm" id="f_add" type="button">＋ 加一段</button>
      <div class="row">
        <div class="grow"><label>每格（分鐘）</label><input type="number" id="f_slot" value="${f.slot_minutes}"></div>
        <div class="grow"><label>每格容量（戶）</label><input type="number" id="f_cap" value="${f.capacity}"></div>
        <div class="grow"><label>每次扣點</label><input type="number" id="f_pts" value="${f.cost_points}"></div></div>
      <div class="row">
        <div class="grow"><label>可提前幾天訂</label><input type="number" id="f_ahead" value="${f.book_ahead_days}"></div>
        <div class="grow"><label>每戶每週上限（空白＝不限）</label><input type="number" id="f_week" value="${f.weekly_limit_per_unit ?? ''}"></div>
        <div class="grow"><label>開始前幾小時不能取消</label><input type="number" id="f_cancel" value="${f.cancel_before_hours}"></div></div>
      <label class="row" style="color:#111"><input type="checkbox" id="f_appr" ${f.needs_approval ? 'checked' : ''}> 需總幹事審核</label>
      <label class="row" style="color:#111"><input type="checkbox" id="f_lot" ${f.lottery ? 'checked' : ''}> 熱門時段抽籤（開始前 <input type="number" id="f_draw" value="${f.lottery_draw_hours}" style="width:70px"> 小時開獎，本月中過的權重較低）</label>
      <label class="row" style="color:#111"><input type="checkbox" id="f_act" ${f.active ? 'checked' : ''}> 開放預約</label>
      <div class="row"><button class="btn grow" id="f_go">儲存</button>${f.id ? '<button class="btn sub" id="f_new">取消編輯</button>' : ''}</div></div>` : ''}
    <div class="card"><h2>公設</h2><table><tr><th>名稱</th><th>規則</th><th></th></tr>
      ${list.map((x) => `<tr><td>${esc(x.name)}${x.active ? '' : ' <span class="tag">停用</span>'}</td>
        <td class="muted">${x.slot_minutes} 分鐘／格・容量 ${x.capacity}・${x.cost_points} 點${x.needs_approval ? '・需審核' : ''}${x.lottery ? '・抽籤' : ''}</td>
        <td>${mgr ? `<button class="btn sub sm" data-edit="${x.id}">編輯</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">尚未建立公設</td></tr>'}
    </table></div>
    <div class="card"><h2>未來 30 天預約</h2><table><tr><th>時段</th><th>公設</th><th>戶號</th><th>狀態</th><th></th></tr>
      ${books.filter((x) => x.status !== 'cancelled').map((x) => `<tr><td>${fmtTime(x.slot_start)}</td><td>${esc(x.facility_name)}</td>
        <td>${esc(x.building || '')} ${esc(x.unit_no)}<div class="muted">${esc(x.display_name)}</div></td>
        <td>${BSTATUS[x.status] || x.status}${x.points ? `<div class="muted">${x.points} 點</div>` : ''}</td>
        <td>${mgr && x.status === 'requested' && !x.lottery ? `<button class="btn sm" data-bok="${x.id}">核准</button><button class="btn danger sm" data-bno="${x.id}">拒絕</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">沒有預約</td></tr>'}
    </table></div>
    ${settings ? `<div class="card"><h2>社區設定</h2><div class="row">
      <div class="grow"><label>每戶每月公設點數</label><input type="number" id="st_pts" value="${settings.facility_monthly_points}"></div>
      <div class="grow"><label>報修超過多少元需委員核准</label><input type="number" id="st_thr" value="${settings.repair_committee_threshold}"></div></div>
      <button class="btn sub" id="st_go">儲存設定</button></div>` : ''}`;
  $$('[data-bok],[data-bno]').forEach((b) => b.onclick = () => run(b, async () => { await api('facility_decide', { id: b.dataset.bok || b.dataset.bno, approve: !!b.dataset.bok }); facilities(); }));
  if (!mgr) return;
  const bindRm = () => $$('.r_rm').forEach((b) => b.onclick = () => b.closest('.rule').remove());
  bindRm();
  $('#f_add').onclick = () => { $('#f_rules').insertAdjacentHTML('beforeend', rule({ weekday: 6, start: '09:00', end: '21:00' })); bindRm(); };
  $$('[data-edit]').forEach((b) => b.onclick = () => { editFacility = list.find((x) => x.id === b.dataset.edit); facilities(); scrollTo(0, 0); });
  if ($('#f_new')) $('#f_new').onclick = () => { editFacility = null; facilities(); };
  $('#f_go').onclick = (e) => run(e.target, async () => {
    const num = (id) => $(id).value === '' ? null : Number($(id).value);
    await api('facility_save', {
      site_id: SITE.id, id: f.id, name: $('#f_name').value,
      open_rules: $$('.rule').map((r) => ({ weekday: Number($('.r_wd', r).value), start: $('.r_s', r).value, end: $('.r_e', r).value })),
      slot_minutes: num('#f_slot'), capacity: num('#f_cap'), cost_points: num('#f_pts'), book_ahead_days: num('#f_ahead'), weekly_limit_per_unit: num('#f_week'),
      cancel_before_hours: num('#f_cancel'), needs_approval: $('#f_appr').checked, lottery: $('#f_lot').checked, lottery_draw_hours: num('#f_draw'), active: $('#f_act').checked,
    });
    toast('已儲存'); editFacility = null; facilities();
  });
  if ($('#st_go')) $('#st_go').onclick = (e) => run(e.target, async () => {
    await api('site_facility_settings', { site_id: SITE.id, facility_monthly_points: Number($('#st_pts').value), repair_committee_threshold: Number($('#st_thr').value) });
    toast('已儲存');
  });
}

// ================= 報修 =================
const RCAT = { plumbing_electric: '水電', elevator: '電梯', access: '門禁', cleaning: '清潔', other: '其他' };
const RST = { received: '已受理', assigned: '已派工', in_progress: '處理中', await_confirm: '待住戶確認', closed: '結案', rejected: '不受理' };
const MOVES = { received: ['rejected'], assigned: ['in_progress', 'rejected'], in_progress: ['await_confirm', 'assigned'], await_confirm: ['in_progress', 'closed'] };
let repairFilter = { status: 'open', category: '' };
async function repairs(openId) {
  const mgr = ROLE !== 'committee';
  const [list, vendors] = await Promise.all([api('repair_list', { site_id: SITE.id, ...repairFilter }), api('vendor_list', { site_id: SITE.id })]);
  const F = { open: '未結案', received: '已受理', assigned: '已派工', in_progress: '處理中', await_confirm: '待確認', closed: '結案', '': '全部' };
  $('#main').innerHTML = `<div class="card">
      <div class="row">${Object.entries(F).map(([k, v]) => `<button class="btn ${k === repairFilter.status ? '' : 'sub'} sm" data-rf="${k}">${v}</button>`).join('')}
        <select id="rf_cat" style="width:auto"><option value="">全部類別</option>${Object.entries(RCAT).map(([k, v]) => `<option value="${k}" ${k === repairFilter.category ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <table style="margin-top:10px"><tr><th>報修</th><th>類別</th><th>狀態</th><th>廠商／費用</th><th>天數</th></tr>
      ${list.map((r) => `<tr class="click${r.overdue ? ' overdue' : ''}" data-open="${r.id}"><td><b>${esc(r.location)}</b><div class="muted">${esc(r.unit_text)}・${fmtTime(r.created_at)}</div></td>
        <td>${RCAT[r.category]}</td><td>${RST[r.status]}${r.waiting_committee ? ' <span class="tag urgent">待委員核准</span>' : ''}${r.rating ? `<div>${'★'.repeat(r.rating)}</div>` : ''}</td>
        <td>${esc(r.vendor_name || '')}${r.estimated_cost != null ? `<div class="muted">${r.estimated_cost} 元</div>` : ''}</td>
        <td>${r.overdue ? `<span class="tag urgent">${r.days} 天</span>` : r.days + ' 天'}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">沒有資料</td></tr>'}
      </table></div>
    <div id="rdetail"></div>
    <div class="card"><h2>廠商名冊</h2><table><tr><th>名稱</th><th>類別</th><th>電話</th><th></th></tr>
      ${vendors.map((v) => `<tr><td>${esc(v.name)}${v.active ? '' : ' <span class="tag">停用</span>'}</td><td>${esc(v.category || '')}</td><td>${esc(v.phone || '')}</td>
        <td>${mgr ? `<button class="btn sub sm" data-vtog="${v.id}">${v.active ? '停用' : '啟用'}</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">尚無廠商</td></tr>'}
      </table>
      ${mgr ? `<div class="row" style="margin-top:8px"><input id="v_name" placeholder="廠商名稱" class="grow"><input id="v_cat" placeholder="類別（水電…）" class="grow"><input id="v_phone" placeholder="電話" class="grow"><button class="btn" id="v_go">新增</button></div>` : ''}</div>`;
  $$('[data-rf]').forEach((b) => b.onclick = () => { repairFilter.status = b.dataset.rf; repairs(); });
  $('#rf_cat').onchange = () => { repairFilter.category = $('#rf_cat').value; repairs(); };
  $$('[data-open]').forEach((tr) => tr.onclick = () => repairDetail(tr.dataset.open, vendors));
  if (mgr) {
    $$('[data-vtog]').forEach((b) => b.onclick = () => run(b, async () => {
      const v = vendors.find((x) => x.id === b.dataset.vtog);
      await api('vendor_save', { site_id: SITE.id, ...v, active: !v.active }); repairs();
    }));
    $('#v_go').onclick = (e) => run(e.target, async () => { await api('vendor_save', { site_id: SITE.id, name: $('#v_name').value, category: $('#v_cat').value, phone: $('#v_phone').value }); repairs(); });
  }
  if (openId) repairDetail(openId, vendors);
}

async function repairDetail(id, vendors) {
  const t = await api('repair_get', { id });
  const mgr = ROLE !== 'committee';
  const waitingCommittee = t.needs_committee && !t.committee_approved_by && t.status === 'received';
  const moveLabel = { rejected: '不受理', in_progress: '開始處理', await_confirm: '完工，請住戶確認', assigned: '退回已派工', closed: '直接結案' };
  $('#rdetail').innerHTML = `<div class="card"><h2>${esc(t.location)}</h2>
    <div><span class="tag">${RCAT[t.category]}</span><span class="tag">${RST[t.status]}</span> ${esc(t.unit_text)}</div>
    <p style="white-space:pre-wrap">${esc(t.description)}</p>
    <div class="row">${t.photos.map((p) => `<a href="${esc(p)}" target="_blank"><img class="thumb" src="${esc(p)}" alt="照片"></a>`).join('')}</div>
    ${t.vendor ? `<p>廠商：${esc(t.vendor.name)} ${esc(t.vendor.phone || '')}${t.estimated_cost != null ? `｜預估 ${t.estimated_cost} 元` : ''}</p>` : ''}
    ${waitingCommittee ? `<p><span class="tag urgent">超過 ${t.threshold} 元，待委員核准</span></p>` : ''}
    ${ROLE === 'committee' && waitingCommittee ? `<div class="row"><button class="btn grow" data-cm="1">核准</button><button class="btn danger grow" data-cm="0">不核准</button></div>` : ''}
    ${mgr && ['received', 'assigned'].includes(t.status) ? `<h3>派工</h3><div class="row">
      <select id="a_v" class="grow"><option value="">選擇廠商</option>${vendors.filter((v) => v.active).map((v) => `<option value="${v.id}" ${v.id === t.vendor_id ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>
      <input type="number" id="a_cost" placeholder="預估費用（元）" value="${t.estimated_cost ?? ''}" class="grow"><button class="btn" id="a_go">派工</button></div>
      <p class="muted">超過 ${t.threshold} 元會先送管委會核准。</p>` : ''}
    ${mgr && MOVES[t.status] ? `<h3>更新狀態</h3><input id="m_msg" placeholder="給報修人的說明（選填）"><div class="row" style="margin-top:6px">
      ${MOVES[t.status].map((s) => `<button class="btn ${s === 'rejected' ? 'danger' : 'sub'} sm" data-mv="${s}">${s === 'in_progress' && t.status === 'await_confirm' ? '退回處理中' : moveLabel[s]}</button>`).join('')}</div>` : ''}
    <h3>處理紀錄</h3><div class="list">${t.events.map((e) => `<div class="item"><span class="muted">${fmtTime(e.created_at)}</span> ${e.status ? `<span class="tag">${RST[e.status]}</span>` : ''} ${esc(e.message || '')}</div>`).join('')}</div>
    <div class="row" style="margin-top:6px"><input id="c_msg" placeholder="留言" class="grow"><button class="btn sub" id="c_go">送出</button></div></div>`;
  $('#rdetail').scrollIntoView();
  const again = () => repairs(id);
  $$('[data-cm]').forEach((b) => b.onclick = () => run(b, async () => { await api('repair_committee_decide', { id, approve: b.dataset.cm === '1' }); again(); }));
  if ($('#a_go')) $('#a_go').onclick = (e) => run(e.target, async () => {
    if (!$('#a_v').value) throw new Error('請選擇廠商');
    const r = await api('repair_assign', { id, vendor_id: $('#a_v').value, estimated_cost: $('#a_cost').value });
    toast(r.waiting_committee ? '已送管委會核准' : '已派工'); again();
  });
  $$('[data-mv]').forEach((b) => b.onclick = () => run(b, async () => { await api('repair_move', { id, to: b.dataset.mv, message: $('#m_msg').value }); again(); }));
  $('#c_go').onclick = (e) => run(e.target, async () => { await api('repair_comment', { id, message: $('#c_msg').value }); again(); });
}


// ================= 管理費 =================
const BST = { unpaid: '未繳', partial: '部分繳', paid: '已繳', waived: '免繳' };
const PMETHOD = { transfer: '轉帳', cash: '現金', cvs: '超商', other: '其他' };
const FEE_VIEWS = [['bills', '帳單'], ['reconcile', '銀行對帳'], ['pending', '待處理'], ['report', '報表'], ['expenses', '支出'], ['rule', '計費設定']];
let FEE_VIEW = 'bills', FEE_MONTH = new Date().toLocaleDateString('sv', { timeZone: TZ }).slice(0, 7);
const money = (n) => Number(n || 0).toLocaleString();

async function fees(view) {
  if (view) FEE_VIEW = view;
  const mgr = ROLE !== 'committee';
  const views = FEE_VIEWS.filter(([k]) => mgr || ['bills', 'report'].includes(k));
  if (!views.some(([k]) => k === FEE_VIEW)) FEE_VIEW = 'bills';
  $('#main').innerHTML = `<div class="card row noprint">${views.map(([k, v]) => `<button class="btn ${k === FEE_VIEW ? '' : 'sub'} sm" data-fv="${k}">${v}<span id="fvc_${k}"></span></button>`).join('')}
    ${['bills', 'report'].includes(FEE_VIEW) ? `<input type="month" id="fmonth" value="${FEE_MONTH}" style="width:auto;margin-left:auto">` : ''}</div><div id="fbody"></div>`;
  $$('[data-fv]').forEach((b) => b.onclick = () => fees(b.dataset.fv));
  if ($('#fmonth')) $('#fmonth').onchange = () => { FEE_MONTH = $('#fmonth').value; fees(); };
  await { bills: feeBills, reconcile: feeReconcile, pending: feePending, report: feeReport, expenses: feeExpenses, rule: feeRule }[FEE_VIEW](mgr);
}

async function feeBills(mgr) {
  const [r, info] = await Promise.all([api('fee_bill_list', { site_id: SITE.id, period: FEE_MONTH }), api('fee_rule_get', { site_id: SITE.id })]);
  const s = r.summary;
  if (mgr && s.pending + s.unmatched) $('#fvc_pending').textContent = `（${s.pending + s.unmatched}）`;
  $('#fbody').innerHTML = `
    ${!info.rule ? `<div class="card" style="background:#fff4e5">⚠️ 尚未設定計費規則${mgr ? '，請先到「計費設定」' : ''}。</div>` : ''}
    <div class="card"><div class="row">
      <div class="grow"><div class="muted">${r.period} 應收</div><div class="big">${money(s.billed)}</div></div>
      <div class="grow"><div class="muted">已收</div><div class="big">${money(s.collected)}</div></div>
      <div class="grow"><div class="muted">繳清戶數</div><div class="big">${s.settled}/${s.bills}</div></div></div>
      ${mgr && info.rule ? `<div class="row" style="margin-top:8px"><button class="btn sub sm" id="fgen">開立 ${r.period} 帳單</button>
        <span class="muted">每月 1 日系統會自動開立；月中才開始用、或新增戶別時可手動補開（已開的不會重複）。</span></div>` : ''}
      ${info.units.no_area && info.rule && info.rule.method === 'per_ping' ? `<p class="tag urgent">有 ${info.units.no_area} 戶沒有坪數，不會開單，請到「住戶」匯入坪數</p>` : ''}</div>
    <div class="card"><table><tr><th>戶號</th><th>應繳</th><th>已繳</th><th>狀態</th><th>期限</th><th></th></tr>
      ${r.bills.map((b) => `<tr class="${b.overdue ? 'overdue' : ''}"><td>${esc(b.unit_text)}</td><td>${money(b.amount)}</td><td>${money(b.paid_amount)}</td>
        <td>${BST[b.status]}${b.overdue ? ' <span class="tag urgent">逾期</span>' : ''}${b.note ? `<div class="muted">${esc(b.note)}</div>` : ''}</td><td>${b.due_date}</td>
        <td class="row">${mgr && (b.status === 'unpaid' || b.status === 'partial') ? `<button class="btn sub sm" data-cash="${b.id}" data-amt="${b.remaining}">登記收款</button>` : ''}
          ${mgr && b.status === 'unpaid' ? `<button class="btn sub sm" data-waive="${b.id}">免繳</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">這個月沒有帳單</td></tr>'}
    </table><div class="row" style="margin-top:8px"><button class="btn sub sm" id="fexp">⬇️ 匯出本月帳單（Excel）</button></div></div>`;
  if ($('#fgen')) $('#fgen').onclick = (e) => run(e.target, async () => {
    const g = await api('fee_generate', { site_id: SITE.id, period: FEE_MONTH });
    toast(`新開 ${g.created} 張${g.missing_area.length ? `，${g.missing_area.length} 戶沒坪數略過` : ''}`); fees();
  });
  $$('[data-cash]').forEach((b) => b.onclick = () => {
    const amt = prompt('收款金額', b.dataset.amt); if (!amt) return;
    const method = prompt('方式：現金／轉帳／超商', '現金'); if (!method) return;
    run(b, async () => {
      await api('fee_payment_record', { bill_id: b.dataset.cash, amount: Number(amt), method: { 現金: 'cash', 轉帳: 'transfer', 超商: 'cvs' }[method.trim()] || 'other' });
      toast('已入帳'); fees();
    });
  });
  $$('[data-waive]').forEach((b) => b.onclick = () => { const note = prompt('免繳原因'); if (note) run(b, async () => { await api('fee_bill_waive', { id: b.dataset.waive, note }); fees(); }); });
  $('#fexp').onclick = (e) => run(e.target, async () => { const x = await api('fee_export', { site_id: SITE.id, month: FEE_MONTH, kind: 'bills' }); downloadText(x.filename, x.csv); });
}

const MAP_FIELDS = [['date', '交易日期 *'], ['amount', '存入金額 *'], ['ref', '交易序號（防重複）'], ['account', '虛擬帳號'], ['memo', '備註／摘要']];
async function feeReconcile() {
  $('#fbody').innerHTML = `<div class="card"><h2>匯入銀行明細</h2>
    <p class="muted">從網路銀行下載存款明細 CSV 上傳。系統用「虛擬帳號」或「備註裡的戶號＋金額剛好等於帳單」自動配對，配不到的放到「待處理」。同一筆（交易序號相同）重複匯入會略過。</p>
    <input type="file" id="bankFile" accept=".csv,text/csv"><div id="bankMap"></div></div>`;
  $('#bankFile').onchange = () => run(null, async () => {
    const csv = await readCsvFile($('#bankFile').files[0]);
    const h = await api('fee_import_headers', { site_id: SITE.id, csv });
    $('#bankMap').innerHTML = `<h3>欄位對應</h3><p class="muted">第一次用這家銀行請確認一次，之後會記住。</p>
      ${MAP_FIELDS.map(([k, label]) => `<label>${label}</label><select id="map_${k}"><option value="">（沒有）</option>${h.headers.map((x) => `<option ${h.mapping[k] === x ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>`).join('')}
      <h3>前幾列預覽</h3><div style="overflow:auto"><table><tr>${h.headers.map((x) => `<th>${esc(x)}</th>`).join('')}</tr>${h.sample.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table></div>
      <button class="btn block" id="bankGo" style="margin-top:10px">匯入並自動配對</button><div id="bankOut"></div>`;
    $('#bankGo').onclick = (e) => run(e.target, async () => {
      const mapping = Object.fromEntries(MAP_FIELDS.map(([k]) => [k, $(`#map_${k}`).value]).filter(([, v]) => v));
      const r = await api('fee_import_bank', { site_id: SITE.id, csv, mapping });
      $('#bankOut').innerHTML = `<div class="card" style="background:#f0fff4"><b>匯入 ${r.imported} 筆：自動配對 ${r.matched} 筆、待處理 ${r.unmatched} 筆</b>
        <div class="muted">重複略過 ${r.duplicates} 筆、非存入列略過 ${r.skipped} 列</div>
        ${r.errors.length ? `<div class="tag urgent">有 ${r.errors.length} 列看不懂：</div><pre>${esc(r.errors.join('\n'))}</pre>` : ''}
        ${r.unmatched ? '<button class="btn sm" id="toPending">到「待處理」手動配對</button>' : ''}</div>`;
      if ($('#toPending')) $('#toPending').onclick = () => fees('pending');
    });
  });
}

async function feePending() {
  const list = await api('fee_payment_list', { site_id: SITE.id });
  const units = await api('unit_list', { site_id: SITE.id });
  $('#fbody').innerHTML = `<div class="card"><h2>待處理款項（${list.length}）</h2>
    <p class="muted">住戶上傳的轉帳證明、以及銀行明細裡配不到的款項。選好帳單按「配對」；不是管理費的按「退回」。</p>
    <table><tr><th>日期</th><th>金額</th><th>來源</th><th>戶號／帳單</th><th></th></tr>
    ${list.map((p) => `<tr><td>${p.paid_on}</td><td><b>${money(p.amount)}</b></td>
      <td>${p.status === 'pending' ? '<span class="tag outage">住戶上傳</span>' : '<span class="tag">銀行</span>'} ${esc(p.memo || '')}
        ${p.bank_account ? `<div class="muted">帳號 ${esc(p.bank_account)}</div>` : ''}${p.proof ? `<div><a href="${esc(p.proof)}" target="_blank">看截圖</a></div>` : ''}</td>
      <td>${p.unit_text ? esc(p.unit_text) : `<select data-unit="${p.id}"><option value="">選戶號</option>${units.map((u) => `<option value="${u.id}">${esc(u.building)} ${esc(u.unit_no)}</option>`).join('')}</select>`}
        <select data-bill="${p.id}">${(p.open_bills || []).map((b) => `<option value="${b.id}">${b.period}（未繳 ${money(b.remaining)}）</option>`).join('') || '<option value="">（沒有未繳帳單）</option>'}</select></td>
      <td class="row"><button class="btn sm" data-assign="${p.id}">配對</button><button class="btn danger sm" data-reject="${p.id}">退回</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">沒有待處理的款項 🎉</td></tr>'}
    </table></div>`;
  // 銀行款項不知道是哪一戶：選了戶號再載入那一戶的未繳帳單
  $$('[data-unit]').forEach((sel) => sel.onchange = () => run(null, async () => {
    const mine = sel.value ? await api('fee_open_bills', { unit_id: sel.value }) : [];
    $(`[data-bill="${sel.dataset.unit}"]`).innerHTML = mine.map((b) => `<option value="${b.id}">${b.period}（未繳 ${money(b.remaining)}）</option>`).join('') || '<option value="">（沒有未繳帳單）</option>';
  }));
  $$('[data-assign]').forEach((b) => b.onclick = () => run(b, async () => {
    const bill = $(`[data-bill="${b.dataset.assign}"]`).value;
    if (!bill) throw new Error('請選擇帳單');
    await api('fee_payment_assign', { payment_id: b.dataset.assign, bill_id: bill }); toast('已配對入帳'); fees();
  }));
  $$('[data-reject]').forEach((b) => b.onclick = () => { const note = prompt('退回原因（住戶看得到）', '不是管理費'); if (note !== null) run(b, async () => { await api('fee_payment_reject', { payment_id: b.dataset.reject, note }); fees(); }); });
}

async function feeReport() {
  const r = await api('fee_report', { site_id: SITE.id, month: FEE_MONTH });
  $('#fbody').innerHTML = `<div class="card"><h2>${esc(r.site_name)} ${r.month} 收支表</h2>
      <table><tr><th>項目</th><th>金額</th></tr>
        <tr><td>本月管理費應收</td><td>${money(r.billed)}</td></tr><tr><td>本月管理費已收（收繳率 ${r.collection_rate}%）</td><td>${money(r.collected_for_period)}</td></tr>
        ${r.income.map((x) => `<tr><td>收入：管理費（${PMETHOD[x.method] || x.method}，${x.n} 筆，依入帳日）</td><td>${money(x.total)}</td></tr>`).join('')}
        <tr><td><b>收入合計</b></td><td><b>${money(r.income_total)}</b></td></tr>
        ${r.expenses.map((x) => `<tr><td>支出：${esc(x.category)} ${x.spent_on} ${esc(x.note || '')}</td><td>-${money(x.amount)}</td></tr>`).join('')}
        <tr><td><b>支出合計</b></td><td><b>${r.expense_total ? "-" + money(r.expense_total) : 0}</b></td></tr>
        <tr><td><b>本月結餘</b></td><td><b>${money(r.net)}</b></td></tr></table>
      <div class="row noprint" style="margin-top:8px"><button class="btn sub sm" data-ex="summary">⬇️ 匯出收支表</button><button class="btn sub sm" onclick="print()">🖨️ 列印</button></div></div>
    <div class="card"><h2>欠費清單（截至 ${r.month}，合計 ${money(r.arrears_total)} 元）</h2>
      <table><tr><th>戶號</th><th>欠費月數</th><th>金額</th><th>最早未繳</th></tr>
      ${r.arrears.map((a) => `<tr class="${a.months >= 3 ? 'overdue' : ''}"><td>${esc(a.unit_text)}</td><td>${a.months}</td><td>${money(a.owed)}</td><td>${a.oldest}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">沒有欠費 🎉</td></tr>'}</table>
      <div class="row noprint" style="margin-top:8px"><button class="btn sub sm" data-ex="arrears">⬇️ 匯出欠費清單</button></div></div>`;
  $$('[data-ex]').forEach((b) => b.onclick = () => run(b, async () => { const x = await api('fee_export', { site_id: SITE.id, month: FEE_MONTH, kind: b.dataset.ex }); downloadText(x.filename, x.csv); }));
}

async function feeExpenses() {
  const r = await api('fee_report', { site_id: SITE.id, month: FEE_MONTH });
  $('#fbody').innerHTML = `<div class="card"><h2>新增支出</h2><p class="muted">給每月收支表用（不是會計總帳）。</p>
      <div class="row"><input type="date" id="x_d" value="${new Date().toLocaleDateString('sv', { timeZone: TZ })}" style="width:auto"><input id="x_c" placeholder="項目（清潔、水電…）" class="grow">
        <input id="x_a" type="number" placeholder="金額" style="width:120px"><input id="x_n" placeholder="說明" class="grow"><button class="btn" id="x_go">新增</button></div></div>
    <div class="card"><h2>${r.month} 支出</h2><table><tr><th>日期</th><th>項目</th><th>金額</th><th>說明</th><th></th></tr>
      ${r.expenses.map((x) => `<tr><td>${x.spent_on}</td><td>${esc(x.category)}</td><td>${money(x.amount)}</td><td>${esc(x.note || '')}</td><td><button class="btn danger sm" data-xdel="${x.id}">✕</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">沒有支出</td></tr>'}</table></div>`;
  $('#x_go').onclick = (e) => run(e.target, async () => {
    await api('fee_expense_add', { site_id: SITE.id, spent_on: $('#x_d').value, category: $('#x_c').value, amount: Number($('#x_a').value), note: $('#x_n').value });
    FEE_MONTH = $('#x_d').value.slice(0, 7); toast('已新增'); fees();
  });
  $$('[data-xdel]').forEach((b) => b.onclick = () => confirm('刪除這筆支出？') && run(b, async () => { await api('fee_expense_delete', { id: b.dataset.xdel }); fees(); }));
}

async function feeRule() {
  const { rule, units } = await api('fee_rule_get', { site_id: SITE.id });
  const r = rule || { method: 'per_ping', unit_price: 60, parking_fee: 0, due_day: 15, payment_info: '' };
  $('#fbody').innerHTML = `<div class="card"><h2>計費規則</h2>
    <label>計費方式</label><select id="r_m"><option value="per_ping" ${r.method === 'per_ping' ? 'selected' : ''}>每坪單價 × 坪數</option><option value="fixed" ${r.method === 'fixed' ? 'selected' : ''}>每戶固定金額</option></select>
    <div class="row"><div class="grow"><label id="r_pl">${r.method === 'fixed' ? '每戶金額（元）' : '每坪單價（元）'}</label><input id="r_p" type="number" value="${r.unit_price}"></div>
      <div class="grow"><label>每個車位每月（元）</label><input id="r_pk" type="number" value="${r.parking_fee}"></div>
      <div class="grow"><label>每月繳費期限（日）</label><input id="r_d" type="number" min="1" max="28" value="${r.due_day}"></div></div>
    <label>繳費方式說明（住戶看得到）</label><textarea id="r_i" placeholder="例：台灣銀行（004）帳號 123-456-789 戶名 OO 社區管理委員會；或到管理中心繳現金">${esc(r.payment_info || '')}</textarea>
    <p class="muted">共 ${units.units} 戶；沒坪數 ${units.no_area} 戶、車位 ${units.parking} 個、有虛擬帳號 ${units.with_va} 戶。坪數、車位、虛擬帳號在「住戶」頁用 CSV 匯入。<br>改規則只影響之後開的帳單。</p>
    <button class="btn block" id="r_go">儲存</button></div>`;
  $('#r_m').onchange = () => { $('#r_pl').textContent = $('#r_m').value === 'fixed' ? '每戶金額（元）' : '每坪單價（元）'; };
  $('#r_go').onclick = (e) => run(e.target, async () => {
    await api('fee_rule_save', { site_id: SITE.id, method: $('#r_m').value, unit_price: Number($('#r_p').value), parking_fee: Number($('#r_pk').value), due_day: Number($('#r_d').value), payment_info: $('#r_i').value });
    toast('已儲存');
  });
}

// ================= 投票 =================
async function votes() {
  const r = await api('vote_list', { site_id: SITE.id });
  const inTwoWeeks = new Date(Date.now() + 14 * 86400e3);
  $('#main').innerHTML = `<div class="card" style="background:#fff8e1">ℹ️ ${esc(r.disclaimer)}（公寓大廈管理條例規定的事項仍要開區權會決議）</div>
    <div class="card"><h2>發起投票</h2>
      <label>題目</label><input id="vt" maxlength="100">
      <label>說明（選填）</label><textarea id="vd"></textarea>
      <label>選項（一行一個，2～10 個）</label><textarea id="vo">贊成\n反對</textarea>
      <div class="row"><div class="grow"><label>計票方式</label><select id="vw"><option value="unit">每戶一票</option><option value="area">依坪數（區分所有權比例）</option></select></div>
        <div class="grow"><label>截止時間</label><input id="vc" type="datetime-local" value="${new Date(inTwoWeeks.getTime() - inTwoWeeks.getTimezoneOffset() * 60000).toISOString().slice(0, 16)}"></div></div>
      <label class="row" style="display:flex"><input type="checkbox" id="vn" style="width:auto"> 用 LINE 通知所有住戶（會用掉推播則數）</label>
      <button class="btn block" id="vgo">發起</button></div>
    ${r.votes.map((v) => `<div class="card"><div class="row"><h2 class="grow" style="margin:0">${esc(v.title)}</h2>
        <span class="tag ${v.cancelled_at ? 'urgent' : v.closed ? '' : 'green'}">${v.cancelled_at ? '已取消' : v.closed ? '已截止' : '進行中'}</span></div>
      <div class="muted">截止 ${fmtTime(v.closes_at)}・${v.weight_by === 'area' ? '依坪數' : '每戶一票'}</div>
      ${v.description ? `<p style="white-space:pre-wrap">${esc(v.description)}</p>` : ''}${voteBars(v)}
      ${!v.closed ? `<button class="btn danger sm" data-vcancel="${v.id}">取消投票</button>` : ''}</div>`).join('')}`;
  $('#vgo').onclick = (e) => run(e.target, async () => {
    const x = await api('vote_create', {
      site_id: SITE.id, title: $('#vt').value, description: $('#vd').value, options: $('#vo').value.split('\n').map((s) => s.trim()).filter(Boolean),
      weight_by: $('#vw').value, closes_at: new Date($('#vc').value).toISOString(), notify: $('#vn').checked,
    });
    toast(x.pushed ? '已發起並通知住戶' : '已發起'); votes();
  });
  $$('[data-vcancel]').forEach((b) => b.onclick = () => confirm('取消這個投票？') && run(b, async () => { await api('vote_cancel', { id: b.dataset.vcancel }); votes(); }));
}

// ================= 社區管理首頁：今天要處理的事 =================
async function communityHome() {
  const mgr = ROLE !== 'committee';
  const on = (m) => SITE.modules.includes(m);
  const today = new Date().toLocaleDateString('sv', { timeZone: TZ });
  const to = new Date(Date.now() + 30 * 86400000).toLocaleDateString('sv', { timeZone: TZ });
  const none = Promise.resolve([]);
  // 每一項各自計算，某一項沒權限或失敗不影響其他項
  const [pend, overdue, reps, books, pays] = (await Promise.allSettled([
    mgr ? api('member_pending_list', { site_id: SITE.id }) : none,
    mgr ? api('parcel_admin_list', { site_id: SITE.id, overdue: true }) : none,
    on('repairs') ? api('repair_list', { site_id: SITE.id, status: 'open', category: '' }) : none,
    on('facilities') && mgr ? api('facility_admin_bookings', { site_id: SITE.id, from: today, to }) : none,
    on('fees') && mgr ? api('fee_payment_list', { site_id: SITE.id }) : none,
  ])).map((r) => (r.status === 'fulfilled' ? r.value : []));
  const toAssign = reps.filter((r) => r.status === 'received' && !r.waiting_committee).length;
  const repOverdue = reps.filter((r) => r.overdue).length;
  const needCommittee = reps.filter((r) => r.waiting_committee).length;
  const bookReq = books.filter((x) => x.status === 'requested' && !x.lottery).length;
  const items = mgr ? [
    { tab: 'residents', label: '🔔 待審核住戶', count: pend.length, urgent: true },
    { tab: 'parcels', label: '📦 超過 7 天未領包裹', count: overdue.length },
    { tab: 'repairs', label: '🔧 待派工報修', count: toAssign, urgent: true },
    { tab: 'repairs', label: '⏰ 報修處理過久', count: repOverdue },
    { tab: 'facilities', label: '🏊 公設預約待審核', count: bookReq },
    { tab: 'fees', label: '💰 待配對款項', count: pays.length },
  ] : [
    { tab: 'repairs', label: '🔧 報修待委員核准', count: needCommittee, urgent: true },
  ];
  const main = [
    mgr && ['residents', '👥 住戶', pend.length], ['notices', '📢 公告'], mgr && ['parcels', '📦 包裹', overdue.length],
    on('repairs') && ['repairs', '🔧 報修', mgr ? toAssign : needCommittee], on('fees') && ['fees', '💰 管理費', pays.length],
  ].filter(Boolean);
  const more = [
    on('visitors') && mgr && ['visitors', '🚪 訪客紀錄'], on('facilities') && ['facilities', '🏊 公設', bookReq], on('votes') && ['votes', '🗳️ 投票'],
  ].filter(Boolean);
  $('#main').innerHTML = `
    <div class="muted" style="margin:4px 2px 10px">${esc(SITE.name)}・${ROLE === 'committee' ? '管委會委員' : ROLE === 'admin' ? '公司主管' : '總幹事'}</div>
    <h2 class="section">今天要處理的事</h2>
    ${todoCards(items)}
    <h2 class="section">常用</h2>
    ${tileGrid(main)}
    ${more.length ? `<details class="more"><summary>更多功能</summary>${tileGrid(more)}</details>` : ''}`;
  // 從待辦卡片進包裹時直接看逾期的，從功能按鈕進則看待領
  $$('[data-go]').forEach((b) => b.onclick = () => {
    if (b.dataset.go === 'parcels') parcelFilter = b.classList.contains('todo-item') ? 'overdue' : 'waiting';
    show(b.dataset.go);
  });
}

