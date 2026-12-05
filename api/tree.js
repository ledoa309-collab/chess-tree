// Chess Tree - API cho MongoDB Atlas (Vercel Serverless Function, Node 18+)
// Trình duyệt KHÔNG kết nối thẳng MongoDB; mọi thao tác đi qua hàm này.
// Chuỗi kết nối nằm trong biến môi trường MONGODB_URI trên Vercel, không nằm trong index.html.
const crypto = require('crypto');

const THEMES = ['snow', 'forest', 'rose', 'ice'];
const MAX_WISHES = 2000;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rid = (n) => crypto.randomBytes(n).toString('hex');
const todayVN = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const bad = (m) => { const e = new Error(m); e.status = 400; throw e; };

function validDate(d) {
  if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const x = new Date(d + 'T00:00:00Z');
  return !isNaN(x) && x.toISOString().slice(0, 10) === d;
}
function cleanName(n) {
  n = String(n == null ? '' : n).trim();
  if (n.length < 1 || n.length > 60) bad('invalid name');
  return n;
}
function cleanMeta(a) {
  const topper = Number(a.p_topper);
  if (!THEMES.includes(a.p_theme)) bad('invalid theme');
  if (!Number.isInteger(topper) || topper < 0 || topper > 5) bad('invalid topper');
  if (!validDate(a.p_unlock)) bad('invalid date');
  return { name: cleanName(a.p_name), theme: a.p_theme, topper, unlock_at: a.p_unlock };
}

// col: collection "trees" của MongoDB. Mỗi cây là 1 document, lời chúc nằm trong mảng wishes.
async function handle(fn, a, col) {
  a = a || {};
  switch (fn) {
    case 'create_tree': {
      const m = cleanMeta(a);
      const id = rid(5);            // 10 ký tự a-f0-9
      const token = rid(32);        // 64 ký tự
      await col.insertOne({
        _id: id, ...m, owner_hash: sha(token), seq: 0, wishes: [], created_at: new Date()
      });
      return { id, token };
    }
    case 'get_tree': {
      const t = await col.findOne({ _id: String(a.p_id || '') });
      if (!t) return null;
      const open = todayVN() >= t.unlock_at;   // chưa tới ngày mở thì KHÔNG trả nội dung
      return {
        id: t._id, name: t.name, theme: t.theme, topper: t.topper, unlock_at: t.unlock_at,
        wishes: (t.wishes || []).slice().sort((x, y) => x.id - y.id).map((w) => ({
          id: w.id, piece: w.piece, color: w.color,
          name: w.anon ? '' : w.from_name, anon: !!w.anon,
          message: open ? w.message : null
        }))
      };
    }
    case 'add_wish': {
      const id = String(a.p_tree || '');
      const color = Number(a.p_color);
      const from = String(a.p_from == null ? '' : a.p_from).trim();
      const msg = String(a.p_msg == null ? '' : a.p_msg).trim();
      if (!/^[wk][0-5]$/.test(String(a.p_piece))) bad('invalid piece');
      if (!Number.isInteger(color) || color < 0 || color > 7) bad('invalid color');
      if (from.length > 30) bad('name too long');
      if (msg.length < 1 || msg.length > 500) bad('invalid message');
      // Tăng bộ đếm (chỉ khi cây còn chỗ), rồi thêm lời chúc với id mới
      const t = await col.findOneAndUpdate(
        { _id: id, ['wishes.' + (MAX_WISHES - 1)]: { $exists: false } },
        { $inc: { seq: 1 } },
        { returnDocument: 'after', projection: { seq: 1 } }
      );
      const doc = t && t.value !== undefined ? t.value : t;   // phòng khi thư viện trả dạng { value: ... }
      if (!doc || typeof doc.seq !== 'number') bad('tree not found or full');
      await col.updateOne({ _id: id }, { $push: { wishes: {
        id: doc.seq, piece: a.p_piece, color, from_name: from, anon: a.p_anon === true,
        message: msg, created_at: new Date()
      } } });
      return doc.seq;
    }
    case 'update_tree': {
      const m = cleanMeta(a);
      const r = await col.updateOne(
        { _id: String(a.p_id || ''), owner_hash: sha(a.p_token || '') },
        { $set: m }
      );
      return r.matchedCount === 1;
    }
    case 'delete_wish': {
      const wid = Number(a.p_wish);
      if (!Number.isInteger(wid)) bad('invalid wish');
      const r = await col.updateOne(
        { _id: String(a.p_id || ''), owner_hash: sha(a.p_token || '') },
        { $pull: { wishes: { id: wid } } }
      );
      return r.matchedCount === 1;
    }
    default:
      bad('unknown function');
  }
}

// Tự kiểm tra các thao tác mà việc treo quân cờ cần dùng (tạo, tăng bộ đếm, thêm vào mảng, xóa)
async function diag(col) {
  const out = {};
  const id = 'diag' + rid(4);
  try {
    await col.insertOne({ _id: id, seq: 0, wishes: [], unlock_at: '2099-01-01' });
    out.insert = 'ok';
    const t = await col.findOneAndUpdate(
      { _id: id, ['wishes.' + (MAX_WISHES - 1)]: { $exists: false } },
      { $inc: { seq: 1 } },
      { returnDocument: 'after', projection: { seq: 1 } }
    );
    out.findOneAndUpdate = t ? (t.seq !== undefined ? 'ok' : 'shape:' + Object.keys(t).join(',')) : 'null';
    await col.updateOne({ _id: id }, { $push: { wishes: { id: 1, piece: 'w1' } } });
    out.push = 'ok';
  } catch (e) {
    out.error = classify(e);
    out.detail = detail(e);
  } finally {
    try { await col.deleteOne({ _id: id }); out.cleanup = 'ok'; } catch (e) { out.cleanup = 'fail'; }
  }
  return out;
}

let clientPromise;
function getCol() {
  if (!clientPromise) {
    if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is not set');
    const { MongoClient } = require('mongodb');
    // Báo lỗi sau 7 giây (Vercel Hobby dừng hàm sau 10 giây), và không giữ kết nối hỏng trong bộ nhớ đệm
    clientPromise = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 7000 })
      .connect()
      .catch((e) => { clientPromise = null; throw e; });
  }
  return clientPromise.then((c) => c.db(process.env.MONGODB_DB || 'chesstree').collection('trees'));
}

// Rút gọn nội dung lỗi để hiển thị khi chẩn đoán, và che mọi chuỗi kết nối nếu có
function detail(e) {
  return String((e && e.message) || e || '').replace(/mongodb(\+srv)?:\/\/\S+/gi, '[uri]').slice(0, 200);
}

// Phân loại lỗi hệ thống thành mã ngắn (không lộ chuỗi kết nối hay mật khẩu)
function classify(e) {
  const m = String((e && e.message) || '');
  const n = String((e && e.name) || '');
  if (/MONGODB_URI is not set/.test(m)) return 'no_uri';
  if (/Authentication failed|bad auth/i.test(m) || (e && e.codeName === 'AuthenticationFailed')) return 'db_auth';
  if (n === 'MongoParseError' || /querySrv|ENOTFOUND|Invalid connection string|Invalid scheme/i.test(m)) return 'db_uri';
  if (n === 'MongoServerSelectionError' || n === 'MongoNetworkError' || n === 'MongoNetworkTimeoutError') return 'db_network';
  if ((e && e.code === 13) || /not authorized|unauthorized|not allowed to do action|requires authentication/i.test(m)) return 'db_perm';
  if (e && e.code === 'MODULE_NOT_FOUND') return 'no_module';
  return 'unknown';
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'GET') {
    // Mở địa chỉ /api/tree trên trình duyệt để kiểm tra nhanh kết nối
    const info = { api: 'ok', uri_set: !!process.env.MONGODB_URI, db: 'not_checked' };
    if (info.uri_set) {
      try { const c = await getCol(); await c.estimatedDocumentCount(); info.db = 'ok'; if (req.query && req.query.test) info.test = await diag(c); }
      catch (e) { info.db = classify(e); info.detail = detail(e); }
    }
    return res.status(200).json(info);
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST only' });
  try {
    let body = req.body;
    if (typeof body === 'string') body = JSON.parse(body || '{}');
    const out = await handle(body && body.fn, body && body.a, await getCol());
    return res.status(200).json(out === undefined ? null : out);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    return res.status(status).json(status === 500 ? { error: 'server error', code: classify(e), detail: detail(e) } : { error: e.message });
  }
};
module.exports.handle = handle;
module.exports.classify = classify;
module.exports.detail = detail;
