// 三個頁面共用：登入（LIFF 或本機 dev）、呼叫 API、小工具
const CFG = window.APP_CONFIG;
let ID_TOKEN = null;

/**
 * 每個社區、每家客戶公司各有自己的官方帳號與 LIFF。LIFF 的 Endpoint URL 設成「頁面網址?lid=<LIFF ID>」，
 * 頁面就知道自己從哪個帳號打開；後端再用該帳號的 LINE Login channel 驗證 ID Token。
 * 沒有 lid（後台、本機開發）時用 config.js 的預設 LIFF。
 */
const ENTRY_LIFF = new URLSearchParams(location.search).get('lid') || null;

async function login(kind) {
  const dev = new URLSearchParams(location.search).get('dev');
  if (CFG.dev) {
    ID_TOKEN = `dev:${dev || 'U_new'}`;
    return;
  }
  await new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = 'https://static.line-scdn.net/liff/edge/2/sdk.js';
    s.onload = ok; s.onerror = fail;
    document.head.appendChild(s);
  });
  await liff.init({ liffId: ENTRY_LIFF || CFG.liffId[kind] });
  if (!liff.isLoggedIn()) { liff.login({ redirectUri: location.href }); throw new Error('redirect'); }
  ID_TOKEN = liff.getIDToken();
}

async function api(action, body = {}) {
  const payload = { ...body, action, idToken: ID_TOKEN };
  if (ENTRY_LIFF) payload.entry_liff = ENTRY_LIFF;
  const res = await fetch(CFG.apiUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await res.json().catch(() => ({ ok: false, message: '連線失敗' }));
  if (!j.ok) {
    if (res.status === 401 && !CFG.dev && window.liff) { liff.logout(); location.reload(); }
    const e = new Error(j.message || '發生錯誤'); e.code = j.error; throw e;
  }
  return j.data;
}

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TZ = 'Asia/Taipei'; // 一律以台灣時間顯示，不受手機時區影響
const fmtTime = (d) => d ? new Date(d).toLocaleString('zh-TW', { timeZone: TZ, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '';
const fmtHm = (d) => d ? new Date(d).toLocaleTimeString('zh-TW', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }) : '';
const fmtDate = (d) => d ? new Date(d).toLocaleDateString('zh-TW', { timeZone: TZ }) : '';
const KIND = { parcel: '包裹', registered: '掛號', cold: '冷藏', large: '大型', other: '其他' };
const CAT = { general: '一般', outage: '停水停電', event: '活動', urgent: '緊急' };
const REL = { owner: '屋主', tenant: '租客', family: '家屬' };

function toast(msg, err = false) {
  const d = document.createElement('div');
  d.className = 'toast' + (err ? ' err' : '');
  d.textContent = msg;
  document.body.appendChild(d);
  setTimeout(() => d.remove(), 2600);
}

/** 包一層：錯誤顯示 toast，按鈕暫時停用 */
async function run(btn, fn) {
  if (btn) btn.disabled = true;
  try { return await fn(); } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; }
}

/** 照片縮小成 JPEG data URL（最長邊 1280px），省流量與儲存空間 */
function fileToDataUrl(file, max = 1280) {
  return new Promise((ok, fail) => {
    const img = new Image();
    img.onload = () => {
      const r = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * r); c.height = Math.round(img.height * r);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      ok(c.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = fail;
    img.src = URL.createObjectURL(file);
  });
}

function qrSvg(text, cell = 6) {
  const q = qrcode(0, 'M');
  q.addData(text);
  q.make();
  return q.createSvgTag({ cellSize: cell, margin: 2, scalable: true });
}

/** 分頁切換 */
function tabs(nav, onChange) {
  nav.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (!b) return;
    $$('button', nav).forEach((x) => x.classList.toggle('on', x === b));
    onChange(b.dataset.tab);
  });
}

/** 手寫簽名板 */
function signaturePad(canvas) {
  const ctx = canvas.getContext('2d');
  let drawing = false, dirty = false;
  const fit = () => {
    const r = canvas.getBoundingClientRect();
    canvas.width = r.width * 2; canvas.height = r.height * 2;
    ctx.scale(2, 2); ctx.lineWidth = 2.5; ctx.lineCap = 'round'; ctx.strokeStyle = '#111';
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, r.width, r.height);
  };
  fit();
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  canvas.addEventListener('pointerdown', (e) => { drawing = true; dirty = true; canvas.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...pos(e)); });
  canvas.addEventListener('pointermove', (e) => { if (drawing) { ctx.lineTo(...pos(e)); ctx.stroke(); } });
  canvas.addEventListener('pointerup', () => { drawing = false; });
  return {
    clear() { dirty = false; fit(); },
    isEmpty: () => !dirty,
    toDataUrl: () => canvas.toDataURL('image/png'),
  };
}

/** 掃 QR：LINE 裡用 liff.scanCodeV2，其他情況請手動輸入 */
async function scanQr() {
  if (window.liff && liff.isInClient && liff.isInClient() && liff.scanCodeV2) {
    const r = await liff.scanCodeV2();
    return r.value;
  }
  return prompt('請貼上 QR Code 內容');
}

/** 開通精靈的 LIFF 檢查：開通人員用手機掃精靈上的 QR（網址帶 setup=1），住戶頁與保全頁都適用 */
async function renderSetupCheck() {
  const r = await api('channel_setup_liff_check');
  $('#main').innerHTML = `<div class="card center"><h2>${r.ok ? '✅ LIFF 檢查通過' : '⚠️ 登入成功，但 Provider 檢查沒過'}</h2>
    <p>${esc(r.channel_name || '')}</p>
    <p class="muted">${r.ok ? '回到後台開通精靈，按「重新整理」即可看到結果。' : esc(r.checks.provider.reason)}</p></div>`;
}

/** 投票結果長條（住戶頁、後台共用） */
function voteBars(v) {
  return `<div style="margin-top:8px">${v.results.map((r) => `<div style="margin:6px 0">
    <div class="row"><span class="grow">${esc(r.label)}</span><span class="muted">${v.weight_by === 'area' ? `${r.area} 坪` : `${r.units} 戶`}・${r.pct}%</span></div>
    <div style="background:#eee;border-radius:4px;height:8px"><div style="background:#06c755;width:${r.pct}%;height:8px;border-radius:4px"></div></div></div>`).join('')}
    <p class="muted">投票 ${v.voted_units} / ${v.total_units} 戶${v.weight_by === 'area' ? `（${v.voted_area} / ${v.total_area} 坪）` : ''}</p></div>`;
}

/** 下載文字檔（匯出 CSV 給 Excel） */
function downloadText(filename, text, type = 'text/csv;charset=utf-8') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** 讀銀行 CSV：先當 UTF-8，有亂碼就改用 Big5（台灣銀行網銀常見） */
async function readCsvFile(file) {
  const buf = await file.arrayBuffer();
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return new TextDecoder('big5').decode(buf); }
}
