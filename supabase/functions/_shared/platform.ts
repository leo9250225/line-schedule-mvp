// 系統商（我方）後台：客戶公司、模組授權、官方帳號開通精靈、用量
// 開通精靈依規劃書「新社區遠端開通流程」：每一步檢查通過才能進下一步，全部通過（verified）才能上線（live）。
import { AppError, type Deps, type Line } from './deps.ts';
import { type Caller, requirePlatform } from './auth.ts';
import { channelLine, forgetSecret, liffUrl, type ChannelRow } from './channels.ts';
import { buildRichMenu, syncRichMenu, type MenuSpec } from './richmenu.ts';
import { createGuard } from './service.ts';
import { monthKey, randomSiteCode } from './community-logic.ts';
import { sendMessages, siteManagerRecipients, type Recipient } from './notify.ts';
import { optStr, str, uuid } from './util.ts';

type Handler = (deps: Deps, caller: Caller, body: any) => Promise<unknown>;

/** 200 戶每月約 1,700 則（每戶每週 2 件包裹，合併後） */
export const MESSAGES_PER_UNIT_MONTH = 8.5;

/** 開通檢查項目（順序＝精靈步驟） */
export const SETUP_STEPS = ['bot', 'name_confirmed', 'webhook', 'richmenu', 'liff', 'provider', 'quota'] as const;
const STEP_LABEL: Record<string, string> = {
  bot: 'Token 有效', name_confirmed: '確認帳號名稱', webhook: 'Webhook 與簽章', richmenu: '圖文選單', liff: 'LIFF 登入', provider: '同一 Provider', quota: '方案與額度',
};
const passed = (checks: any, step: string) => checks?.[step]?.ok === true;

const PUBLIC_FIELDS = `id, company_id, site_id, kind, bot_user_id, basic_id, display_name, login_channel_id, liff_id, rich_menu_ids, plan,
  setup_status, setup_checks, usage, quota_warned_month, active, created_at`;

async function loadCh(deps: Deps, id: unknown): Promise<ChannelRow> {
  const [ch] = await deps.sql.query(`select * from line_channels where id = $1 and active`, [uuid(id, '帳號')]);
  if (!ch) throw new AppError('not_found', '找不到這個官方帳號');
  return ch;
}

async function saveChecks(deps: Deps, ch: ChannelRow, patch: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const checks = { ...ch.setup_checks, ...patch };
  const allOk = SETUP_STEPS.every((s) => passed(checks, s));
  // 全部通過 → verified；有任何一項不過 → 退回 draft（已上線的維持 live，只更新檢查結果）
  const status = ch.setup_status === 'live' ? 'live' : allOk ? 'verified' : 'draft';
  const sets = Object.keys(extra).map((k, i) => `${k} = $${i + 4}`);
  await deps.sql.query(
    `update line_channels set setup_checks = $2, setup_status = $3${sets.length ? ', ' + sets.join(', ') : ''} where id = $1`,
    [ch.id, JSON.stringify(checks), status, ...Object.values(extra)],
  );
  return { checks, setup_status: status };
}

function requirePrev(ch: ChannelRow, step: string) {
  const i = SETUP_STEPS.indexOf(step as any);
  const missing = SETUP_STEPS.slice(0, i).filter((s) => s !== 'liff' && s !== 'provider' && !passed(ch.setup_checks, s));
  if (step === 'quota') missing.push(...(['liff', 'provider'] as const).filter((s) => !passed(ch.setup_checks, s)));
  if (missing.length) throw new AppError('conflict', `請先完成：${missing.map((s) => STEP_LABEL[s]).join('、')}`);
}

/** 依帳號種類建立圖文選單：社區帳號 resident＋manager（預設 resident），員工帳號 guard */
async function setupRichMenus(deps: Deps, ch: ChannelRow, line: Line): Promise<Record<string, string>> {
  const spec = JSON.parse(new TextDecoder().decode((await deps.assets.get('richmenu/richmenus.json')).bytes)) as Record<string, MenuSpec>;
  const keys = ch.kind === 'community' ? ['resident', 'manager'] : ['guard'];
  const urls: Record<string, string> = { ADMIN_LIFF_URL: deps.config.adminUrl };
  if (ch.kind === 'community') urls.RESIDENT_LIFF_URL = liffUrl(ch.liff_id);
  else urls.GUARD_LIFF_URL = liffUrl(ch.liff_id);
  for (const old of Object.values(ch.rich_menu_ids ?? {})) {
    try { await line.deleteRichMenu(old); } catch { /* 已經不在了 */ }
  }
  const ids: Record<string, string> = {};
  for (const k of keys) {
    ids[k] = await line.createRichMenu(buildRichMenu(spec[k], urls));
    const img = await deps.assets.get(`richmenu/${k}.png`);
    await line.uploadRichMenuImage(ids[k], img.bytes, img.contentType);
  }
  await line.setDefaultRichMenu(ids[keys[0]]);
  return ids;
}

async function estimateMonthly(deps: Deps, ch: ChannelRow): Promise<number | null> {
  if (ch.kind !== 'community') return null;
  const [{ n }] = await deps.sql.query(`select count(*)::int as n from units where site_id = $1`, [ch.site_id]);
  return Math.ceil(n * MESSAGES_PER_UNIT_MONTH);
}

export const platformActions: Record<string, Handler> = {
  /** 各客戶公司概況與當月推播則數 */
  async platform_overview(deps, c) {
    requirePlatform(c);
    const month = monthKey(deps.now(), deps.config.timeZone);
    return deps.sql.query(
      `select co.id, co.name, co.kind, co.modules, co.contract_until, co.active,
         (select count(*)::int from sites s where s.company_id = co.id) as sites,
         (select count(*)::int from guards g where g.company_id = co.id and g.active) as guards,
         (select count(*)::int from units u join sites s on s.id = u.site_id where s.company_id = co.id) as units,
         (select coalesce(sum(n.recipients), 0)::int from notification_log n join sites s on s.id = n.site_id
            where s.company_id = co.id and n.created_at >= $1::date) as messages_this_month
       from companies co order by co.name`,
      [month],
    );
  },

  async company_save(deps, c, b) {
    requirePlatform(c);
    const kind = ['security', 'property', 'both'].includes(b.kind) ? b.kind : 'security';
    const modules = (Array.isArray(b.modules) ? b.modules : []).filter((m: string) => ['schedule', 'community'].includes(m));
    if (!modules.length) throw new AppError('bad_request', '至少要買一個模組');
    const until = typeof b.contract_until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.contract_until) ? b.contract_until : null;
    const vals = [str(b.name, '公司名稱', 100), kind, modules, until, b.active !== false];
    if (b.id) {
      const rows = await deps.sql.query(`update companies set name=$2, kind=$3, modules=$4, contract_until=$5, active=$6 where id = $1 returning id`, [uuid(b.id), ...vals]);
      if (!rows.length) throw new AppError('not_found', '找不到客戶公司');
      return { id: b.id };
    }
    const [row] = await deps.sql.query(`insert into companies (name, kind, modules, contract_until, active) values ($1,$2,$3,$4,$5) returning id`, vals);
    return { id: row.id };
  },

  /** 建客戶公司的主管帳號（員工編號＋綁定碼，主管用公司帳號的保全頁綁定 LINE） */
  async company_admin_create(deps, c, b) {
    requirePlatform(c);
    return createGuard(deps, uuid(b.company_id, '客戶公司'), { ...b, role: 'admin', site_id: null });
  },

  async company_detail(deps, c, b) {
    requirePlatform(c);
    const companyId = uuid(b.company_id, '客戶公司');
    const [company] = await deps.sql.query(`select * from companies where id = $1`, [companyId]);
    if (!company) throw new AppError('not_found', '找不到客戶公司');
    const sites = await deps.sql.query(
      `select s.id, s.name, s.code, s.modules, (select count(*)::int from units u where u.site_id = s.id) as units from sites s where s.company_id = $1 order by s.name`, [companyId]);
    const admins = await deps.sql.query(
      `select employee_no, name, bind_code, (line_user_id is not null) as bound from guards where company_id = $1 and role = 'admin' order by employee_no`, [companyId]);
    const channels = await deps.sql.query(`select ${PUBLIC_FIELDS} from line_channels where company_id = $1 and active order by kind, created_at`, [companyId]);
    return { company, sites, admins, channels, webhook_base: deps.config.webhookUrl };
  },

  /** 遠端開通時由我方代建社區 */
  async platform_site_create(deps, c, b) {
    requirePlatform(c);
    const [row] = await deps.sql.query(
      `insert into sites (company_id, name, address, code, modules) values ($1,$2,$3,$4,$5) returning id, name, code`,
      [uuid(b.company_id, '客戶公司'), str(b.name, '社區名稱'), optStr(b.address), randomSiteCode(), ['residents', 'notices', 'parcels']],
    );
    return row;
  },

  /**
   * 新增官方帳號，或「更新憑證」：密鑰存 Vault（資料表只存 secret id），
   * 換憑證時刪掉舊的 Vault 密鑰、清空檢查結果、重新跑精靈。
   */
  async channel_save(deps, c, b) {
    requirePlatform(c);
    const { sql } = deps;
    const secret = optStr(b.channel_secret, 200);
    const token = optStr(b.access_token, 1000);
    const loginId = str(b.login_channel_id, 'LINE Login channel ID', 50);
    const liffId = str(b.liff_id, 'LIFF ID', 100);
    if (b.id) {
      const ch = await loadCh(deps, b.id);
      if ((secret && !token) || (!secret && token)) throw new AppError('bad_request', '更新憑證要同時貼上 channel secret 與 access token');
      const fields: Record<string, unknown> = { login_channel_id: loginId, liff_id: liffId, plan: optStr(b.plan, 20) };
      let reset = ch.login_channel_id !== loginId || ch.liff_id !== liffId;
      if (secret && token) {
        fields.secret_vault_id = await deps.secrets.create(secret, `line:${ch.id}:secret:${Date.now()}`);
        fields.token_vault_id = await deps.secrets.create(token, `line:${ch.id}:token:${Date.now()}`);
        reset = true;
      }
      const sets = Object.keys(fields).map((k, i) => `${k} = $${i + 2}`);
      try {
        await sql.query(`update line_channels set ${sets.join(', ')}${reset ? `, setup_checks = '{}', setup_status = case when setup_status = 'live' then 'live' else 'draft' end` : ''} where id = $1`, [ch.id, ...Object.values(fields)]);
      } catch (e) { throw dupError(e); }
      if (secret && token) {
        for (const old of [ch.secret_vault_id, ch.token_vault_id]) { await deps.secrets.remove(old); forgetSecret(old); }
      }
      return { id: ch.id, reset };
    }
    if (!secret || !token) throw new AppError('bad_request', '請貼上 channel secret 與 channel access token');
    const kind = b.kind === 'company' ? 'company' : 'community';
    const companyId = uuid(b.company_id, '客戶公司');
    let siteId: string | null = null;
    if (kind === 'community') {
      siteId = uuid(b.site_id, '社區');
      const [s] = await sql.query(`select 1 from sites where id = $1 and company_id = $2`, [siteId, companyId]);
      if (!s) throw new AppError('bad_request', '社區不屬於這家客戶公司');
    }
    const secretId = await deps.secrets.create(secret, `line:new:secret:${Date.now()}`);
    const tokenId = await deps.secrets.create(token, `line:new:token:${Date.now()}`);
    try {
      const [row] = await sql.query(
        `insert into line_channels (company_id, site_id, kind, login_channel_id, liff_id, secret_vault_id, token_vault_id, plan)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [companyId, siteId, kind, loginId, liffId, secretId, tokenId, optStr(b.plan, 20)],
      );
      return { id: row.id };
    } catch (e) {
      await deps.secrets.remove(secretId); await deps.secrets.remove(tokenId);
      throw dupError(e);
    }
  },

  async channel_get(deps, c, b) {
    requirePlatform(c);
    const ch = await loadCh(deps, b.id);
    const { secret_vault_id: _s, token_vault_id: _t, ...pub } = ch;
    return {
      ...pub, steps: SETUP_STEPS.map((s) => ({ key: s, label: STEP_LABEL[s], ok: passed(ch.setup_checks, s), detail: ch.setup_checks?.[s] ?? null })),
      webhook_url: `${deps.config.webhookUrl}?ch=${ch.id}`, liff_url: liffUrl(ch.liff_id),
      // 開通人員用手機掃這個網址做 LIFF 登入檢查
      liff_check_url: `${liffUrl(ch.liff_id)}?setup=1`,
    };
  },

  /** 精靈單一步驟：bot → name_confirmed → webhook → richmenu →（liff、provider 由掃碼完成）→ quota */
  async channel_check(deps, c, b) {
    requirePlatform(c);
    const ch = await loadCh(deps, b.id);
    const step = String(b.step);
    if (!SETUP_STEPS.includes(step as any) || step === 'liff' || step === 'provider') throw new AppError('bad_request', '不支援的步驟');
    requirePrev(ch, step);
    const line = await channelLine(deps, ch);
    try {
      if (step === 'bot') {
        const info = await line.getBotInfo();
        const [dup] = await deps.sql.query(`select 1 from line_channels where bot_user_id = $1 and id <> $2`, [info.userId, ch.id]);
        if (dup) throw new AppError('conflict', '這組 token 屬於另一個已登記的官方帳號');
        return saveChecks(deps, ch, { bot: { ok: true, display_name: info.displayName, basic_id: info.basicId }, name_confirmed: { ok: false } },
          { bot_user_id: info.userId, basic_id: info.basicId, display_name: info.displayName });
      }
      if (step === 'name_confirmed') return saveChecks(deps, ch, { name_confirmed: { ok: true, by: c.lineUserId } });
      if (step === 'webhook') {
        const url = `${deps.config.webhookUrl}?ch=${ch.id}`;
        await line.setWebhookEndpoint(url);
        const r = await line.testWebhook(url);
        return saveChecks(deps, ch, { webhook: { ok: r.success === true, url, status: r.statusCode ?? null, reason: r.success ? null : (r.detail || r.reason || '測試失敗') } });
      }
      if (step === 'richmenu') {
        const ids = await setupRichMenus(deps, ch, line);
        return saveChecks(deps, ch, { richmenu: { ok: true, ids } }, { rich_menu_ids: JSON.stringify(ids) });
      }
      // quota
      const q = await line.getQuota();
      const used = await line.getConsumption();
      const estimate = await estimateMonthly(deps, ch);
      const limit = q.type === 'limited' ? q.value ?? 0 : null;
      return saveChecks(deps, ch, {
        quota: { ok: true, limit, used, estimate, warn: limit !== null && estimate !== null && limit < estimate },
      }, { usage: JSON.stringify({ limit, used, checked_at: deps.now().toISOString() }) });
    } catch (e) {
      if (e instanceof AppError) throw e;
      await saveChecks(deps, ch, { [step]: { ok: false, reason: String((e as Error).message ?? e).slice(0, 300) } });
      throw new AppError('line_error', `LINE 回應錯誤：${String((e as Error).message ?? e).slice(0, 200)}`);
    }
  },

  /**
   * 開通人員用手機掃精靈上的 LIFF QR（網址帶 setup=1），住戶頁會呼叫這個動作：
   * 能走到這裡代表 LIFF 設定正確、ID Token 用該帳號的 Login channel 驗證成功；
   * 再看 userId 是不是系統商人員：同一個 Provider 底下 userId 才會相同，不同就是 Provider 選錯。
   */
  async channel_setup_liff_check(deps, c) {
    if (!c.channel) throw new AppError('bad_request', '請從精靈上的 QR Code 開啟');
    const ch = await loadCh(deps, c.channel.id);
    const r = await saveChecks(deps, ch, {
      liff: { ok: true, at: deps.now().toISOString() },
      provider: c.platform ? { ok: true } : { ok: false, reason: '登入的 userId 不是開通人員：請確認用開通專用 LINE 帳號掃描；若是，代表 Provider 選錯' },
    });
    return { ok: c.platform, channel_name: ch.display_name, ...r };
  },

  /** 全部檢查通過才能對住戶開放；上線後替已綁定的人換上這個帳號的圖文選單 */
  async channel_go_live(deps, c, b) {
    requirePlatform(c);
    const ch = await loadCh(deps, b.id);
    if (ch.setup_status !== 'verified') {
      const missing = SETUP_STEPS.filter((s) => !passed(ch.setup_checks, s)).map((s) => STEP_LABEL[s]);
      throw new AppError('conflict', `還有檢查沒通過：${missing.join('、') || '請重新檢查'}`);
    }
    await deps.sql.query(`update line_channels set setup_status = 'live' where id = $1`, [ch.id]);
    const users = ch.kind === 'community'
      ? await deps.sql.query(`select distinct line_user_id from memberships where site_id = $1 and status = 'active'`, [ch.site_id])
      : await deps.sql.query(`select line_user_id from guards where company_id = $1 and active and line_user_id is not null`, [ch.company_id]);
    for (const u of users) await syncRichMenu(deps, u.line_user_id);
    return { ok: true, synced: users.length };
  },
};

function dupError(e: unknown) {
  const s = String(e);
  if (s.includes('liff_id')) return new AppError('conflict', '這個 LIFF ID 已經登記在別的帳號');
  if (s.includes('line_channels_one_per_site')) return new AppError('conflict', '這個社區已經有官方帳號了，請用「更新憑證」');
  if (s.includes('line_channels_one_per_company')) return new AppError('conflict', '這家客戶公司已經有員工帳號了，請用「更新憑證」');
  return e;
}

/**
 * 每天查一次各官方帳號當月已用則數；到 80% 提醒總幹事（社區帳號）或公司主管（員工帳號）升級方案，每月只提醒一次。
 * 額度用完時 LINE 會拒絕推播，包裹仍顯示在住戶頁，住戶傳「包裹」也能用免費 Reply 查到。
 */
export async function checkQuotas(deps: Deps): Promise<number> {
  const { sql, now, config } = deps;
  const month = monthKey(now(), config.timeZone);
  const chans: (ChannelRow & { warned: boolean })[] = await sql.query(
    `select *, coalesce(quota_warned_month = $1::date, false) as warned from line_channels where active and setup_status = 'live'`, [month]);
  let n = 0;
  for (const ch of chans) {
    if (ch.usage?.checked_at && now().getTime() - new Date(ch.usage.checked_at).getTime() < 20 * 3600_000) continue;
    try {
      const line = await channelLine(deps, ch);
      const q = await line.getQuota();
      const used = await line.getConsumption();
      const limit = q.type === 'limited' ? q.value ?? 0 : null;
      await sql.query(`update line_channels set usage = $2 where id = $1`, [ch.id, JSON.stringify({ limit, used, checked_at: now().toISOString() })]);
      n++;
      if (limit && used >= limit * 0.8 && !ch.warned) {
        const text = `⚠️ LINE 官方帳號「${ch.display_name ?? ''}」本月已用 ${used} / ${limit} 則（${Math.round(used / limit * 100)}%）。` +
          `額度用完後包裹、公告通知會發不出去，請到 LINE Official Account Manager 升級方案。`;
        const recipients: Recipient[] = ch.kind === 'community'
          ? await siteManagerRecipients(sql, ch.site_id!)
          : await sql.query(`select null as membership_id, line_user_id from guards where company_id = $1 and role = 'admin' and active and line_user_id is not null`, [ch.company_id]);
        await sendMessages(deps, { siteId: ch.site_id, companyId: ch.company_id, kind: 'system', refId: ch.id, recipients, messages: [{ type: 'text', text }] });
        await sql.query(`update line_channels set quota_warned_month = $2 where id = $1`, [ch.id, month]);
      }
    } catch (e) {
      console.error('查詢額度失敗', ch.id, e);
    }
  }
  return n;
}
