// ===================================================================
// 泥研 市集結帳(2026-12-23)
// 前台:public/index.html(手機當收銀機)—— 點商品算錢、掃手機載具、記統編／捐贈碼／付款方式
// 發票先不開:每筆結帳存進 D1 pos_sales,之後在「紀錄」分頁照清單到發票平台手動補開,開完標「已開」填發票號碼
// 資料在 D1:pos_items 商品、pos_sales 結帳紀錄
// 密碼:POS_KEY(沒設就用 FARM_KEY,再沒有用 LEADS_KEY)
// 斷網時前台先把結帳存在手機,連上再補送;每筆帶 cid(手機產生的編號),重送不會重複
// ===================================================================

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};
const json = o => new Response(JSON.stringify(o), {
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS },
});
const fail = (error, more) => json({ ok: false, error, ...more });
const tw = (ms = Date.now()) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
const text = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const int = v => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : NaN; };

const PAYS = ['現金', '轉帳', 'LINE Pay', '街口', '其他'];
const STATES = ['待開', '已開', '不用開'];

// 載具/統編/捐贈碼格式(財政部規則)
const isMobile = s => /^\/[0-9A-Z.+-]{7}$/.test(s);            // 手機條碼:/ + 7 碼
const isCitizen = s => /^[A-Z]{2}[0-9]{14}$/.test(s);          // 自然人憑證
const isDonate = s => /^[0-9]{3,7}$/.test(s);                  // 愛心碼 3~7 碼
function isTaxId(s) {                                          // 統編 8 碼 + 檢查碼
  if (!/^[0-9]{8}$/.test(s)) return false;
  const w = [1, 2, 1, 2, 1, 2, 4, 1];
  let sum = 0;
  for (let i = 0; i < 8; i++) { const p = Number(s[i]) * w[i]; sum += Math.floor(p / 10) + (p % 10); }
  return sum % 5 === 0 || (s[6] === '7' && (sum + 1) % 5 === 0);
}

// 第一次建表放進去的商品(照 2026-12 產品型錄的價格總表)。之後都在結帳頁「商品」分頁改,這裡不會再覆蓋
const SEED = [
  ['胖胖貓', '小 4.5cm', 200], ['胖胖貓', '中 6cm', 390], ['胖胖貓', '大 8cm', 590], ['胖胖貓', '巨 15cm', 1880],
  ['幸運貓', '圓滾滾 小 4.5cm', 200], ['幸運貓', '圓滾滾 中 6cm', 390], ['幸運貓', '圓滾滾 大 8cm', 590],
  ['星座貓', '星座胖胖貓 中 6cm', 450],
  ['限定', '羊年喜氣洋洋胖胖貓', 690], ['限定', '好運奔富黑馬招財貓', 490], ['限定', '龍年寶寶 6cm', 490],
  ['限定', '龍年寶寶 8cm', 690], ['限定', 'Q版媽祖', 390],
  ['開運公仔', '右手招財／左手招福貓', 390], ['開運公仔', '旺旺招財犬', 490], ['開運公仔', '金錢蟾蜍 灰', 888],
  ['開運公仔', '金錢蟾蜍 黑', 988], ['開運公仔', '睫角守宮 4.5cm', 200], ['開運公仔', '睫角守宮 8cm', 690],
  ['開運公仔', '老虎公仔', 490], ['開運公仔', '貓頭鷹', 490],
  ['生活選物', '消波塊 4.5cm', 200], ['生活選物', '消波塊 8cm', 590], ['生活選物', '兔兔 4.5cm', 200],
  ['生活選物', '兔兔 8cm', 590], ['生活選物', '摩艾 單隻', 120], ['生活選物', '摩艾 五款一組', 600],
  ['生活選物', '花磚盆', 280], ['生活選物', '山景名片座', 390], ['生活選物', '發財兔', 390],
];

export async function onRequestOptions() {
  return new Response(null, { headers: CORS });
}

export async function onRequestPost({ request, env }) {
  let body;
  try { body = JSON.parse(await request.text()); } catch (_) { return fail('資料格式不對'); }
  if (!body || typeof body !== 'object') return fail('資料格式不對');
  try {
    if (!env.DB) throw new Error('D1 尚未綁定(DB)');
    const want = String(env.POS_KEY || env.FARM_KEY || env.LEADS_KEY || '');
    if (!want) return fail('還沒設定密碼(Cloudflare Pages 環境變數 POS_KEY)');
    if (String(body.key || '') !== want) return fail('密碼不對', { badKey: true });
    const DB = env.DB;
    await ensureTable(DB);
    switch (body.action) {
      case 'items': return await items(DB);
      case 'item': return await saveItem(DB, body);
      case 'item-del': return await removeItem(DB, body);
      case 'sale': return await sale(DB, body);
      case 'list': return await list(DB, body);
      case 'mark': return await mark(DB, body);
      case 'void': return await voidSale(DB, body);
      default: return fail('沒有這個功能');
    }
  } catch (err) {
    console.error(err);
    return fail('系統忙碌中，請稍後再試');
  }
}

let tableReady = false;
async function ensureTable(DB) {
  if (tableReady) return;
  await DB.batch([
    DB.prepare('CREATE TABLE IF NOT EXISTS pos_items (' +
      'id INTEGER PRIMARY KEY AUTOINCREMENT, "分類" TEXT NOT NULL, "名稱" TEXT NOT NULL, "價格" INTEGER NOT NULL, ' +
      '"排序" INTEGER NOT NULL DEFAULT 0, "上架" INTEGER NOT NULL DEFAULT 1, "更新時間" TEXT NOT NULL)'),
    DB.prepare('CREATE TABLE IF NOT EXISTS pos_sales (' +
      'id INTEGER PRIMARY KEY AUTOINCREMENT, "cid" TEXT NOT NULL UNIQUE, "結帳時間" TEXT NOT NULL, "品項" TEXT NOT NULL, ' +
      '"金額" INTEGER NOT NULL, "付款方式" TEXT NOT NULL, "收款" INTEGER, "載具" TEXT, "統編" TEXT, "捐贈碼" TEXT, ' +
      '"備註" TEXT, "發票狀態" TEXT NOT NULL, "發票號碼" TEXT, "作廢" INTEGER NOT NULL DEFAULT 0, "更新時間" TEXT NOT NULL)'),
    DB.prepare('CREATE INDEX IF NOT EXISTS pos_sales_time ON pos_sales ("結帳時間")'),
  ]);
  const has = await DB.prepare('SELECT id FROM pos_items LIMIT 1').first();
  if (!has) {
    const now = tw();
    await DB.batch(SEED.map(([cat, name, price], i) => DB.prepare(
      'INSERT INTO pos_items ("分類","名稱","價格","排序","上架","更新時間") VALUES (?,?,?,?,1,?)'
    ).bind(cat, name, price, (i + 1) * 10, now)));
  }
  tableReady = true;
}

async function items(DB) {
  const { results } = await DB.prepare('SELECT * FROM pos_items ORDER BY "排序", id').all();
  return json({ ok: true, items: results, pays: PAYS });
}

async function saveItem(DB, b) {
  const cat = text(b.cat, 20) || '其他', name = text(b.name, 40), price = int(b.price);
  const sort = Number.isFinite(int(b.sort)) ? int(b.sort) : 999, on = b.on === false ? 0 : 1;
  if (!name) return fail('請填商品名稱');
  if (!(price >= 0 && price <= 1000000)) return fail('價格不對');
  if (b.id) {
    await DB.prepare('UPDATE pos_items SET "分類"=?,"名稱"=?,"價格"=?,"排序"=?,"上架"=?,"更新時間"=? WHERE id=?')
      .bind(cat, name, price, sort, on, tw(), int(b.id)).run();
  } else {
    await DB.prepare('INSERT INTO pos_items ("分類","名稱","價格","排序","上架","更新時間") VALUES (?,?,?,?,?,?)')
      .bind(cat, name, price, sort, on, tw()).run();
  }
  return items(DB);
}

async function removeItem(DB, b) {
  await DB.prepare('DELETE FROM pos_items WHERE id=?').bind(int(b.id)).run();
  return items(DB);
}

// 一筆結帳。品項由前台帶名稱、單價、數量(市集常常現場打折,以前台金額為準,但要跟品項加總對得起來)
async function sale(DB, b) {
  const cid = text(b.cid, 40);
  if (!/^[A-Za-z0-9-]{8,40}$/.test(cid)) return fail('結帳編號不對');
  const lines = Array.isArray(b.lines) ? b.lines.slice(0, 60) : [];
  const clean = [];
  for (const l of lines) {
    const name = text(l.name, 40), price = int(l.price), qty = int(l.qty);
    if (!name || !(price >= -1000000 && price <= 1000000) || !(qty >= 1 && qty <= 999)) return fail('品項資料不對');
    clean.push({ name, price, qty });
  }
  if (!clean.length) return fail('沒有品項');
  const total = clean.reduce((s, l) => s + l.price * l.qty, 0);
  if (int(b.total) !== total) return fail('金額跟品項對不起來');
  if (total < 0) return fail('金額不能是負的');
  const pay = PAYS.includes(b.pay) ? b.pay : '現金';
  const paid = b.paid === '' || b.paid == null ? null : int(b.paid);
  const carrier = text(b.carrier, 20).toUpperCase(), taxId = text(b.taxId, 8), donate = text(b.donate, 7);
  if (carrier && !isMobile(carrier) && !isCitizen(carrier)) return fail('載具格式不對');
  if (taxId && !isTaxId(taxId)) return fail('統編不對');
  if (donate && !isDonate(donate)) return fail('捐贈碼要 3~7 位數字');
  if (donate && (carrier || taxId)) return fail('捐贈的發票不能同時有載具或統編');
  const at = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(b.at || '') ? b.at : tw();   // 斷網補送時用手機當下的時間
  await DB.prepare('INSERT OR IGNORE INTO pos_sales ("cid","結帳時間","品項","金額","付款方式","收款","載具","統編","捐贈碼","備註","發票狀態","更新時間") ' +
    'VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(cid, at, JSON.stringify(clean), total, pay, Number.isFinite(paid) ? paid : null,
      carrier, taxId, donate, text(b.note, 200), total === 0 ? '不用開' : '待開', tw()).run();
  const row = await DB.prepare('SELECT id FROM pos_sales WHERE cid=?').bind(cid).first();
  return json({ ok: true, id: row && row.id });
}

async function list(DB, b) {
  const re = /^\d{4}-\d\d-\d\d$/;
  const from = re.test(b.from || '') ? b.from : tw().slice(0, 10);
  const to = re.test(b.to || '') ? b.to : from;
  const { results } = await DB.prepare('SELECT * FROM pos_sales WHERE "結帳時間" >= ? AND "結帳時間" <= ? ORDER BY "結帳時間" DESC, id DESC')
    .bind(from + ' 00:00:00', to + ' 23:59:59').all();
  return json({ ok: true, sales: results, from, to });
}

async function mark(DB, b) {
  const state = STATES.includes(b.state) ? b.state : null;
  if (!state) return fail('狀態不對');
  const no = text(b.no, 12).toUpperCase();
  if (no && !/^[A-Z]{2}-?[0-9]{8}$/.test(no)) return fail('發票號碼格式是兩個英文字加 8 位數字');
  await DB.prepare('UPDATE pos_sales SET "發票狀態"=?,"發票號碼"=?,"更新時間"=? WHERE id=?')
    .bind(state, no ? no.replace(/^([A-Z]{2})-?/, '$1-') : '', tw(), int(b.id)).run();
  return json({ ok: true });
}

async function voidSale(DB, b) {
  await DB.prepare('UPDATE pos_sales SET "作廢"=?,"更新時間"=? WHERE id=?').bind(b.undo ? 0 : 1, tw(), int(b.id)).run();
  return json({ ok: true });
}
