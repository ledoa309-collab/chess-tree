/* Chess Tree API cho Vercel + MongoDB Atlas.
   Trang gọi: POST /api/tree  với body {fn, a}. Biến môi trường cần có: MONGODB_URI (tuỳ chọn: MONGODB_DB). */
var crypto = require('crypto');
var MongoClient;
try { MongoClient = require('mongodb').MongoClient; } catch (e) { MongoClient = null; }

var cached = global.__ctMongo || (global.__ctMongo = { p: null });
function fail(status, code, error, detail) { var e = new Error(error || code); e.status = status; e.code = code; e.detail = detail; return e; }

function getDb() {
  if (!MongoClient) throw fail(500, 'no_module', 'Thiếu thư viện mongodb');
  var uri = process.env.MONGODB_URI;
  if (!uri) throw fail(500, 'no_uri', 'Chưa có MONGODB_URI');
  if (!cached.p) {
    var c;
    try { c = new MongoClient(uri, { maxPoolSize: 5, serverSelectionTimeoutMS: 6000 }); }
    catch (e) { throw fail(500, 'db_uri', 'Chuỗi kết nối sai', String(e.message || e)); }
    cached.p = c.connect().then(function (cl) {
      var db = cl.db(process.env.MONGODB_DB || 'chesstree');
      db.collection('wishes').createIndex({ tree: 1, id: 1 }).catch(function () {});
      return db;
    }).catch(function (e) { cached.p = null; throw e; });
  }
  return cached.p;
}

function mapErr(e) {
  if (e && e.status) return e;
  var m = String((e && e.message) || e), n = (e && e.name) || '';
  if (e && (e.code === 18 || /auth/i.test(m) && /fail/i.test(m))) return fail(500, 'db_auth', 'Sai tài khoản MongoDB', m);
  if (e && (e.code === 13 || /not authorized|unauthorized/i.test(m))) return fail(500, 'db_perm', 'Không đủ quyền ghi', m);
  if (/Invalid scheme|Invalid connection string|URI|ENOTFOUND.*_mongodb/i.test(m) || n === 'MongoParseError') return fail(500, 'db_uri', 'Chuỗi kết nối sai', m);
  if (/ServerSelection|Network|ECONN|ETIMEDOUT|ENOTFOUND|timed out|SSL|TLS/i.test(n + ' ' + m)) return fail(500, 'db_network', 'Không kết nối được MongoDB', m);
  return fail(500, 'server', 'Lỗi máy chủ', m);
}

function rid(n) { var a = 'abcdefghijklmnopqrstuvwxyz0123456789', b = crypto.randomBytes(n), s = ''; for (var i = 0; i < n; i++) s += a[b[i] % 36]; return s; }
function hash(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }
function okTok(doc, tok) {
  if (!doc || typeof tok !== 'string' || !/^[a-z0-9]{16,80}$/.test(tok)) return false;
  var a = Buffer.from(hash(tok)), b = Buffer.from(doc.tok_hash || '');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function todayVN() { return new Date(Date.now() + 7 * 36e5).toISOString().slice(0, 10); }
function bad(msg) { return fail(400, 'bad_input', msg); }
function vId(id) { if (typeof id !== 'string' || !/^[a-z0-9]{6,20}$/.test(id)) throw bad('id'); return id; }
function vName(n) { n = String(n == null ? '' : n).trim().slice(0, 60); if (!n) throw bad('name'); return n; }
function vTheme(t) { if (['snow', 'forest', 'rose', 'ice'].indexOf(t) < 0) throw bad('theme'); return t; }
function vTop(k) { k = Number(k); if (!(k >= 0 && k <= 5) || k % 1) throw bad('topper'); return k; }
function vDate(d) { if (typeof d !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(d) || isNaN(new Date(d + 'T00:00:00Z'))) throw bad('date'); return d; }

var MAX_WISHES = 5000;
var FN = {
  create_tree: async function (a, db) {
    var doc = { _id: rid(10), name: vName(a.p_name), theme: vTheme(a.p_theme), topper: vTop(a.p_topper), unlock_at: vDate(a.p_unlock), seq: 0, created: new Date() }, tok = rid(32);
    doc.tok_hash = hash(tok);
    await db.collection('trees').insertOne(doc);
    return { id: doc._id, token: tok };
  },
  get_tree: async function (a, db) {
    var id = vId(a.p_id), t = await db.collection('trees').findOne({ _id: id });
    if (!t) return null;
    var open = todayVN() >= t.unlock_at;
    var ws = await db.collection('wishes').find({ tree: id }).sort({ id: 1 }).toArray();
    return {
      id: t._id, name: t.name, theme: t.theme, topper: t.topper, unlock_at: t.unlock_at,
      wishes: ws.map(function (w) { return { id: w.id, piece: w.piece, color: w.color, name: w.anon ? '' : (w.from || ''), anon: !!w.anon, message: open ? w.message : null }; })
    };
  },
  add_wish: async function (a, db) {
    var id = vId(a.p_tree), piece = String(a.p_piece || ''), msg = String(a.p_msg == null ? '' : a.p_msg).trim().slice(0, 500), col = Number(a.p_color);
    if (!/^[wk][0-5]$/.test(piece)) throw bad('piece');
    if (!(col >= 0 && col <= 7) || col % 1) throw bad('color');
    if (!msg) throw bad('message');
    var from = String(a.p_from == null ? '' : a.p_from).trim().slice(0, 30);
    if (await db.collection('wishes').countDocuments({ tree: id }) >= MAX_WISHES) throw bad('cây đã đầy');
    var t = await db.collection('trees').findOneAndUpdate({ _id: id }, { $inc: { seq: 1 } }, { returnDocument: 'after' });
    t = t && t.value !== undefined ? t.value : t;
    if (!t) throw fail(404, 'not_found', 'Không tìm thấy cây');
    await db.collection('wishes').insertOne({ tree: id, id: t.seq, piece: piece, color: col, from: from, anon: a.p_anon === true, message: msg, created: new Date() });
    return t.seq;
  },
  update_tree: async function (a, db) {
    var id = vId(a.p_id), t = await db.collection('trees').findOne({ _id: id });
    if (!okTok(t, a.p_token)) return false;
    await db.collection('trees').updateOne({ _id: id }, { $set: { name: vName(a.p_name), theme: vTheme(a.p_theme), topper: vTop(a.p_topper), unlock_at: vDate(a.p_unlock) } });
    return true;
  },
  delete_wish: async function (a, db) {
    var id = vId(a.p_id), t = await db.collection('trees').findOne({ _id: id });
    if (!okTok(t, a.p_token)) return false;
    var r = await db.collection('wishes').deleteOne({ tree: id, id: Number(a.p_wish) });
    return r.deletedCount > 0;
  }
};

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') { await getDb(); return res.status(200).json({ ok: true, message: 'Chess Tree API đang chạy và đã kết nối MongoDB.' }); }
    if (req.method !== 'POST') throw bad('method');
    var body = req.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { throw bad('json'); } }
    if (!body || typeof body.fn !== 'string' || !FN.hasOwnProperty(body.fn)) throw bad('fn');
    var out = await FN[body.fn](body.a && typeof body.a === 'object' ? body.a : {}, await getDb());
    return res.status(200).json(out === undefined ? null : out);
  } catch (e0) {
    var e = mapErr(e0);
    return res.status(e.status || 500).json({ code: e.code, error: e.message, detail: e.status === 500 ? e.detail : undefined });
  }
};
