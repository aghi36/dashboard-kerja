/* Dashboard Kerja API di Cloudflare Workers + D1.
   - Data siklus (Setting, Iklan Harian, Evaluasi, Produk Off, daftar BM/Toko/WL, toko Produksi) disimpan di D1 untuk PJ dengan 'Sumber siklus' = Dashboard.
   - Fungsi lain (riset, PIPELINE/Produksi, margin, admin) diteruskan ke Apps Script (GAS) dengan token sesi yang sama.
   - GET / menampilkan halaman dashboard (diambil dari kerja.blackocean.id) yang memanggil API di alamat ini. */

const GAS = 'https://script.google.com/macros/s/AKfycbwFx9CIDauVv9vbj1jSq8VeL60DJPxQ8DhXiIJCl5nNN5kroYbA5n7EcIxm4TPyjCs/exec';
const PAGE = 'https://kerja.blackocean.id/index.html';
const NATIVE = ['getSiklus', 'aksiSiklus', 'setWarna', 'setFormasi', 'kirimFormasi', 'saveScalev', 'batalEval', 'selesaiPerbaikan', 'batalPerbaikan', 'getMaster', 'saveMaster', 'setTokoProd', 'migrasiSiklus'];
const TOLAK = { adv: ['saveMaster', 'migrasiSiklus'], subpj: ['migrasiSiklus'] };
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,X-Key' };

/* ---------- util ---------- */
const nwl = s => String(s == null ? '' : s).trim().replace(/\s+/g, ' ').toLowerCase();
function parseNum(x) {
  if (typeof x === 'number') return x;
  let s = String(x || '').replace(/[^0-9.,-]/g, '');
  if (/^-?\d{1,3}([.,]\d{3})+$/.test(s) && !/,.*\./.test(s) && !/\..*,/.test(s)) s = s.replace(/[.,]/g, '');
  else if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  return Number(s) || 0;
}
function wib(d) { const t = new Date((d || Date.now()) + 7 * 3600e3).toISOString(); return { tgl: t.slice(0, 10), jam: t.slice(11, 16), dt: t.slice(0, 10) + ' ' + t.slice(11, 16) }; }
function hashId(s) { let h = 7; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 2147483647; return ('00000' + h.toString(36).toUpperCase()).slice(-6); }
const json = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });
class UserErr extends Error {}
const err = m => { throw new UserErr(m); };

async function gas(fn, args) {
  const r = await fetch(GAS, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ fn, args }), redirect: 'follow' });
  const t = await r.text(); try { return JSON.parse(t); } catch (e) { return { ok: false, e: 'Apps Script tidak menjawab (' + r.status + ')' }; }
}
async function gasApi(c, fn, args) { const j = await gas('api', [c.tok, fn, args || [], c.pjSel]); if (!j.ok) err(j.e); return j.r; }


/* ---------- cache riset / margin / pending (data dari Apps Script disimpan di D1) ----------
   Tampil langsung dari D1; kalau sudah lewat umur segar, diperbarui di belakang (pakai token pengguna). */
const CACHE = { getRiset: 15 * 60e3, getMargin: 15 * 60e3, getBulan: 6 * 3600e3, getPending: 5 * 60e3, getKeu: 5 * 60e3, getKeuList: 6 * 3600e3 };
const HAPUS_CACHE = { pilihProduk: ['getRiset'], kembalikanRiset: ['getRiset'], kembalikanBanyak: ['getRiset'], hapusKandidat: ['getRiset'], addManual: ['getRiset'], syncList: ['getRiset'],
  saveIklan: ['getMargin'], saveIklanUnit: ['getMargin'], tarikIklanMetaBulan: ['getMargin'], tandaiFollowup: ['getPending'], saveKeu: ['getKeu', 'getMargin'] };
const PART = 1500000;
async function gasText(fn, args) {
  const r = await fetch(GAS, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ fn, args }), redirect: 'follow' });
  return await r.text();
}
const okText = t => /^\s*\{\s*"ok"\s*:\s*true/.test(t);
async function cacheBaca(db, k) {
  const rows = (await db.prepare('SELECT part, data, ts FROM cache WHERE k=? ORDER BY part').bind(k).all()).results;
  return rows.length ? { t: rows.map(r => r.data).join(''), ts: rows[0].ts } : null;
}
async function cacheTulis(db, k, fn, pj, t) {
  const q = [db.prepare('DELETE FROM cache WHERE k=?').bind(k)], ts = Date.now();
  for (let i = 0, n = 0; i < t.length; i += PART, n++) q.push(db.prepare('INSERT INTO cache (k, part, fn, pj, data, ts) VALUES (?,?,?,?,?,?)').bind(k, n, fn, pj, t.slice(i, i + PART), ts));
  await db.batch(q);
}
async function perbarui(env, k, fn, pj, a) {
  const t = await gasText('api', a);
  if (okText(t)) await cacheTulis(env.DB, k, fn, pj, t);
  return t;
}
async function lewatCache(env, ctx, a) {
  const fn = a[1], s = await sesi(env, a[0], a[3]);
  let args = a[2] || [], paksa = false;
  if (fn === 'getPending') { paksa = args[1] === 1; args = [args[0]]; }
  const ga = [a[0], fn, args, a[3]];
  const k = [s.pj, s.role, s.peran || '', a[3] || '', fn, JSON.stringify(args)].join('|');
  const ada = paksa ? null : await cacheBaca(env.DB, k);
  const resp = t => new Response(t, { headers: Object.assign({ 'Content-Type': 'application/json', 'X-Cache': ada ? 'HIT' : 'MISS' }, CORS) });
  if (ada) {
    if (Date.now() - ada.ts > CACHE[fn]) ctx.waitUntil(perbarui(env, k, fn, s.pj, ga).catch(e => console.log('cache ' + fn + ': ' + e)));
    return resp(ada.t);
  }
  return resp(await perbarui(env, k, fn, s.pj, ga));
}

/* ---------- sesi: cek ke Apps Script sekali, simpan di D1 1 jam ---------- */
async function sesi(env, tok, pjSel) {
  const key = tok + '|' + (pjSel || ''), now = Date.now();
  const row = await env.DB.prepare('SELECT data, exp FROM sesi WHERE k=?').bind(key).first();
  if (row && row.exp > now) return Object.assign(JSON.parse(row.data), { tok, pjSel });
  const j = await gas('api', [tok, 'getSesi', [], pjSel]);
  if (!j.ok) err(j.e);
  await env.DB.prepare('INSERT OR REPLACE INTO sesi (k, data, exp) VALUES (?,?,?)').bind(key, JSON.stringify(j.r), now + 3600e3).run();
  return Object.assign(j.r, { tok, pjSel });
}

/* ---------- master (BM, Toko, WL, Pixel, Halaman) ---------- */
const MS_JENIS = { bm: 'BM', toko: 'Toko', wl: 'WL', pixel: 'Pixel', halaman: 'Halaman' };
async function msAll(c) { return (await c.db.prepare('SELECT row, jenis, nama, induk, kode FROM master WHERE pj=? ORDER BY row').bind(c.pj).all()).results; }
async function master(c, all) {
  const m = { bm: [], toko: [], wl: [], pixel: [], halaman: [] };
  (all || await msAll(c)).forEach(x => { const k = x.jenis.toLowerCase(); if (m[k]) m[k].push({ nama: x.nama, induk: x.induk, kode: x.kode }); });
  return m;
}
async function saveMaster(c, aksi, jenis, nama, induk) {
  const J = MS_JENIS[jenis]; if (!J) err('Jenis tidak dikenal.');
  nama = String(nama || '').trim().replace(/\s+/g, ' '); induk = String(induk || '').trim(); if (!nama) err('Nama kosong.');
  const all = await msAll(c), sama = (x, j, n, i) => x.jenis === j && nwl(x.nama) === nwl(n) && (i === null || nwl(x.induk) === nwl(i));
  const ada = (j, n) => all.some(x => sama(x, j, n, null));
  if (aksi === 'tambah') {
    const indukJ = { toko: 'BM', wl: 'Toko', pixel: 'BM' }[jenis];
    if (indukJ && !ada(indukJ, induk)) err(indukJ + ' ' + induk + ' belum ada.');
    if (!indukJ) induk = '';
    if (all.some(x => sama(x, J, nama, jenis === 'wl' || jenis === 'pixel' ? induk : null))) err(J + ' ' + nama + ' sudah ada.');
    await c.db.prepare('INSERT INTO master (pj, jenis, nama, induk, kode) VALUES (?,?,?,?,?)').bind(c.pj, J, nama, induk, jenis === 'toko' ? nama.toUpperCase() : '').run();
  } else if (aksi === 'hapus') {
    const x = all.filter(y => sama(y, J, nama, jenis === 'wl' || jenis === 'pixel' ? induk : null))[0]; if (!x) err('Tidak ditemukan.');
    const anak = all.filter(y => (J === 'BM' && (y.jenis === 'Toko' || y.jenis === 'Pixel') || J === 'Toko' && y.jenis === 'WL') && nwl(y.induk) === nwl(nama));
    if (anak.length) err('Hapus dulu ' + anak.map(y => y.jenis).filter((j, i, a) => a.indexOf(j) === i).join(' & ') + ' di bawah ' + nama + '.');
    await c.db.prepare('DELETE FROM master WHERE row=? AND pj=?').bind(x.row, c.pj).run();
  } else err('Aksi tidak dikenal.');
  return master(c);
}
async function tokoMap(c, m) {
  const out = {};
  String(c.toko || '').split(/[,;\n]/).forEach(x => { const p = x.split('='); if (p.length === 2) out[p[0].trim().toLowerCase()] = p[1].trim(); });
  (m || await master(c)).toko.forEach(t => { out[(t.kode || t.nama).toLowerCase()] = t.nama; });
  return out;
}

/* ---------- formasi (Setting / Evaluasi / Produk Off) ---------- */
const FS = ['fid', 'tab', 'toko', 'wl', 'produk', 'harga', 'upsell', 'bundle', 'ket', 'pixel', 'halaman', 'konten', 'lp', 'link_produk', 'status', 'warna', 'tag', 'masuk', 'kategori', 'diubah', 'oleh', 'anggaran', 'catatan'];
async function fsAll(c) { return (await c.db.prepare('SELECT * FROM formasi WHERE pj=? ORDER BY row').bind(c.pj).all()).results.filter(r => String(r.produk || '').trim()); }
const fsSec = t => { const m = String(t || '').match(/^\d{4}-\d{2}-(\d{2})/); return m ? 'TGL ' + Number(m[1]) : ''; };
const fsItem = r => ({ row: r.row, tag: r.tag, wl: r.wl, nama: r.produk, harga: r.harga, upsell: r.upsell, bundle: r.bundle, ket: r.ket, pixel: r.pixel, halaman: r.halaman, drive: r.konten, lp: r.lp, produk: r.link_produk, st: r.status, warna: r.warna, sec: fsSec(r.masuk), masuk: r.masuk, oleh: r.oleh, anggaran: r.anggaran, catatan: r.catatan });
function fsTabs(tm, v) {
  const set = {}; Object.keys(tm).forEach(k => { set['Formasi ' + k.toUpperCase()] = 1; }); v.forEach(r => { if (r.tab) set[r.tab] = 1; });
  const seen = {}, tabs = []; Object.keys(set).forEach(t => { if (!seen[t.toLowerCase()]) { seen[t.toLowerCase()] = 1; tabs.push(t); } });
  return tabs.sort((a, b) => a.localeCompare(b, 'id', { numeric: true }));
}
function fsFormasi(tm, v) {
  return fsTabs(tm, v).map(t => {
    const kode = t.replace(/^\s*formasi\s*/i, '').trim(), tl = t.toLowerCase();
    const it = v.filter(r => String(r.tab).toLowerCase() === tl && r.status !== 'Off').map(fsItem);
    const r0 = v.filter(r => String(r.tab).toLowerCase() === tl && r.toko)[0];
    return { tab: t, kode, toko: tm[kode.toLowerCase()] || (r0 && r0.toko) || kode, items: it };
  });
}
const fsOff = v => v.filter(r => r.status === 'Off').map(r => ({ row: r.row, toko: r.toko, nama: r.produk, kat: r.kategori, harga: r.harga, upsell: r.upsell, ket: r.ket, pixel: r.pixel, lp: r.lp, drive: r.konten, tgl: r.diubah })).reverse();
async function fsRow(c, row, nama) {
  const r = await c.db.prepare('SELECT * FROM formasi WHERE row=? AND pj=?').bind(Number(row), c.pj).first();
  if (!r) err('Baris tidak ada, muat ulang dulu.');
  if (nama !== undefined && nwl(r.produk) !== nwl(nama)) err('Data sudah berubah, muat ulang dulu.');
  return r;
}
function fsTulisQ(c, row, o) {
  const w = wib(); o = Object.assign({}, o, { diubah: w.dt, oleh: c.nama || c.pj });
  const ks = Object.keys(o).filter(k => FS.indexOf(k) >= 0);
  return c.db.prepare('UPDATE formasi SET ' + ks.map(k => k + '=?').join(', ') + ' WHERE row=? AND pj=?').bind(...ks.map(k => String(o[k] == null ? '' : o[k])), Number(row), c.pj);
}
async function fsTulis(c, row, o) { await fsTulisQ(c, row, o).run(); }
async function evalHari(c, tgl) {
  const v = (await c.db.prepare('SELECT * FROM evallog WHERE pj=? ORDER BY i DESC LIMIT 400').bind(c.pj).all()).results.reverse();
  return v.filter(r => !tgl || r.tgl === tgl).map(r => ({ i: r.i, tgl: r.tgl, jam: r.jam, tab: r.tab, nama: r.produk, dari: r.dari, ke: r.ke, oleh: r.oleh }));
}
function evalLogQ(c, tab, row, nama, dari, ke) { const w = wib(); return c.db.prepare('INSERT INTO evallog (pj, tgl, jam, tab, baris, produk, dari, ke, oleh) VALUES (?,?,?,?,?,?,?,?,?)').bind(c.pj, w.tgl, w.jam, tab, Number(row), nama, dari || '', ke || '', c.nama || c.pj); }
async function fsHasil(c, extra) {
  const m = await master(c), tm = await tokoMap(c, m), v = await fsAll(c);
  return Object.assign({ formasi: fsFormasi(tm, v), off: fsOff(v), evalHari: await evalHari(c, '') }, extra || {});
}
const tulisOk = c => { if (!c.tulis) err('Sheet siklus iklan ini masih mode baca saja.'); };
const FS_EDIT = { wl: 'wl', nama: 'produk', harga: 'harga', upsell: 'upsell', bundle: 'bundle', ket: 'ket', pixel: 'pixel', halaman: 'halaman', drive: 'konten', lp: 'lp', produk: 'link_produk', tag: 'tag', anggaran: 'anggaran', catatan: 'catatan' };
async function setFormasi(c, row, nama, f) {
  await fsRow(c, row, nama); const o = {};
  Object.keys(f || {}).forEach(k => { if (FS_EDIT[k]) o[FS_EDIT[k]] = String(f[k] == null ? '' : f[k]).trim(); });
  if (o.produk === '') err('Nama produk tidak boleh kosong.');
  await fsTulis(c, row, o); return fsHasil(c);
}
async function setWarna(c, tab, row, nama, warna, info) {
  tulisOk(c);
  const r = await fsRow(c, row, nama), dari = r.status === 'Off' ? 'm' : r.warna, q = [evalLogQ(c, tab, row, r.produk, dari, warna)];
  let pipeline;
  if (warna === 'k' && info) pipeline = await gasApi(c, 'buatFX', [tab, ['', r.wl, r.produk, r.harga, r.upsell, r.bundle, r.ket, r.pixel, r.halaman, r.konten, r.lp], info]);
  q.push(fsTulisQ(c, row, warna === 'm' ? { status: 'Off', warna: '' } : { status: r.status === 'Off' || !r.status ? 'Jalan' : r.status, warna: warna || '' }));
  await c.db.batch(q);
  return fsHasil(c, pipeline ? { pipeline } : null);
}
async function aksiSiklus(c, tab, list, aksi) {
  tulisOk(c); list = list || []; if (!list.length) err('Belum ada produk dipilih.');
  if (['selesai', 'h', 'm'].indexOf(aksi) < 0) err('Aksi tidak dikenal.');
  const q = [];
  for (const x of list) {
    const r = await fsRow(c, x.row, x.nama);
    if (aksi === 'selesai') { if (r.status === 'Setting') q.push(fsTulisQ(c, r.row, { status: 'Jalan', warna: '' })); continue; }
    if (r.status === 'Off') continue;
    q.push(evalLogQ(c, tab, r.row, r.produk, r.warna, aksi));
    q.push(fsTulisQ(c, r.row, aksi === 'm' ? { status: 'Off', warna: '' } : { status: r.status || 'Jalan', warna: 'h' }));
  }
  if (q.length) await c.db.batch(q);
  return fsHasil(c);
}
async function kirimFormasi(c, tab, items) {
  tulisOk(c); if (!items || !items.length) err('Belum ada produk.');
  const tm = await tokoMap(c), kode = tab.replace(/^\s*formasi\s*/i, '').trim(), toko = tm[kode.toLowerCase()] || kode, w = wib();
  await c.db.batch(items.map(x => c.db.prepare('INSERT INTO formasi (pj, fid, tab, toko, wl, produk, harga, upsell, pixel, halaman, konten, lp, link_produk, status, masuk, diubah, oleh) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .bind(c.pj, 'F' + hashId(tab + '|' + x.nama + '|' + Date.now() + Math.random()), tab, toko, x.wl || '', x.nama || '', String(x.harga || ''), x.upsell || '', x.pixel || '', x.halaman || '', x.drive || '', x.lp || '', x.produk || '', 'Setting', w.tgl, w.dt, c.nama || c.pj)));
  return { formasi: (await fsHasil(c)).formasi };
}
async function batalEval(c, i) {
  tulisOk(c);
  const r = await c.db.prepare('SELECT * FROM evallog WHERE i=? AND pj=?').bind(Number(i), c.pj).first();
  if (!r) err('Catatan tidak ditemukan, muat ulang dulu.');
  if (r.tgl !== wib().tgl) err('Hanya penilaian hari ini yang bisa dibatalkan.');
  const cur = await fsRow(c, r.baris, r.produk);
  let pipeline;
  if (r.ke === 'k') pipeline = await gasApi(c, 'hapusFX', [r.tab, r.produk]);
  await c.db.batch([fsTulisQ(c, r.baris, { status: cur.status === 'Setting' ? 'Setting' : 'Jalan', warna: r.dari === 'm' ? '' : r.dari }), c.db.prepare('DELETE FROM evallog WHERE i=? AND pj=?').bind(Number(i), c.pj)]);
  return fsHasil(c, pipeline ? { pipeline } : null);
}
async function selesaiPerbaikan(c, id) {
  tulisOk(c);
  const g = await gasApi(c, 'ambilFX', [id]), p = g.p;
  let fx = {}; try { fx = JSON.parse(String(p.Catatan).replace(/^FX\|/, '')); } catch (e) {}
  const v = await fsAll(c), r = v.filter(x => String(x.tab).toLowerCase() === String(p['ID Induk']).toLowerCase() && nwl(x.produk) === nwl(p['Nama produk']) && x.status !== 'Off')[0];
  if (!r) err('Produk tidak ditemukan di ' + p['ID Induk'] + '.');
  const b = fx.b || [], o = { warna: 'p', status: 'Setting' }, ok = u => u && u !== 'TETAP';
  if (b.indexOf('harga') >= 0 && p['Harga jual']) o.harga = p['Harga jual'];
  if (b.indexOf('konten') >= 0 && ok(p['Link konten'])) o.konten = p['Link konten'];
  if (b.indexOf('lp') >= 0 && ok(p['Link LP'])) o.lp = p['Link LP'];
  if (b.indexOf('produk') >= 0 && ok(p['Link produk'])) o.link_produk = p['Link produk'];
  if (fx.t && nwl(fx.t) !== nwl(r.toko)) {
    const tm = await tokoMap(c), f = fsFormasi(tm, v).filter(x => nwl(x.toko) === nwl(fx.t))[0]; if (!f) err('Toko ' + fx.t + ' tidak ada.');
    o.tab = f.tab; o.toko = f.toko; o.wl = '';
  }
  await c.db.batch([fsTulisQ(c, r.row, o), evalLogQ(c, p['ID Induk'], r.row, p['Nama produk'], 'k', '')]);
  const pipeline = await gasApi(c, 'savePipeline', [p.ID, { 'Status Meta': 'Formasi' }]);
  return fsHasil(c, { pipeline });
}
async function batalPerbaikan(c, id) {
  tulisOk(c);
  const g = await gasApi(c, 'hapusFXId', [id]), p = g.p, tab = String(p['ID Induk']), nama = p['Nama produk'];
  const ev = (await c.db.prepare('SELECT * FROM evallog WHERE pj=? AND tab=? AND ke=? ORDER BY i DESC').bind(c.pj, tab, 'k').all()).results.filter(e => nwl(e.produk) === nwl(nama))[0];
  const q = []; let dari = '';
  if (ev) { dari = ev.dari === 'k' || ev.dari === 'm' ? '' : ev.dari; if (ev.tgl === wib().tgl) q.push(c.db.prepare('DELETE FROM evallog WHERE i=?').bind(ev.i)); }
  const r = (await fsAll(c)).filter(x => String(x.tab).toLowerCase() === tab.toLowerCase() && nwl(x.produk) === nwl(nama) && x.status !== 'Off')[0];
  if (r && r.warna === 'k') q.push(fsTulisQ(c, r.row, { warna: dari }));
  if (q.length) await c.db.batch(q);
  return fsHasil(c, { pipeline: g.pipeline });
}

/* ---------- iklan harian ---------- */
async function ihAll(c) { return (await c.db.prepare('SELECT * FROM ih WHERE pj=? ORDER BY row DESC LIMIT 4000').bind(c.pj).all()).results.reverse().filter(r => r.tanggal && r.wl); }
const ihIklan = r => parseNum(r.iklan) || parseNum(r.rt16) || parseNum(r.rt13) || parseNum(r.rt09);
const ihK = r => nwl(r.toko || r.tab) + '|' + nwl(r.wl);
function ihDaftar(ms, all) {
  if (ms.toko.length) return ms.toko.map(t => ({ toko: t.nama, bm: t.induk, wls: ms.wl.filter(w => nwl(w.induk) === nwl(t.nama)).map(w => w.nama) }));
  const out = []; let last = ''; all.forEach(r => { if (r.tanggal > last) last = r.tanggal; });
  all.filter(r => r.tanggal === last).sort((a, b) => Number(a.urut) - Number(b.urut)).forEach(r => {
    const tk = r.toko || r.tab; let o = out.filter(x => nwl(x.toko) === nwl(tk))[0]; if (!o) { o = { toko: tk, bm: r.bm, wls: [] }; out.push(o); } o.wls.push(r.wl);
  });
  return out;
}
function ihScalev(ms, all, tgl) {
  const D = ihDaftar(ms, all), kem = {}, hari = {}, akhir = {}; let kd = '';
  all.forEach(r => { if (r.tanggal < tgl && r.tanggal > kd) kd = r.tanggal; });
  all.forEach(r => { const k = ihK(r); if (r.tanggal === kd) kem[k] = ihIklan(r); if (r.tanggal === tgl) hari[k] = r; else if (r.tanggal < tgl && (!akhir[k] || r.tanggal >= akhir[k].tanggal)) akhir[k] = r; });
  const fmt = n => 'Rp' + Math.round(n).toLocaleString('id-ID').replace(/,/g, '.');
  return D.map(d => {
    const rows = d.wls.map(w => {
      const k = nwl(d.toko) + '|' + nwl(w), r = hari[k], a = r || akhir[k];
      return { wl: w, rt: r ? ihIklan(r) : 0, rtJam: r ? r.jam_iklan || '' : '', rtOleh: r ? r.oleh_iklan || '' : '', kem: kem[k] || 0, fin: r ? parseNum(r.final) : 0, sisa: a ? parseNum(a.sisa) : 0, topWl: a ? a.top_wl === 'Ya' : true, top: r ? parseNum(r.top) : 0 };
    });
    const s = { rt: 0, fin: 0, sisa: 0, top: 0 }; rows.forEach(x => { s.rt += x.rt; s.fin += x.fin; s.sisa += x.sisa; s.top += x.top * 1.05; });
    return { tab: d.toko, blocks: [{ tab: d.toko, hdr: 0, bm: d.bm, scalev: '', saldo: '', rows, total: { rt: fmt(s.rt), fin: fmt(s.fin), sisa: fmt(s.sisa), top: fmt(s.top) } }], isi: null };
  });
}
async function rtLogHari(c, tgl) {
  const v = (await c.db.prepare('SELECT * FROM rtlog WHERE pj=? AND tgl=? ORDER BY id DESC LIMIT 600').bind(c.pj, tgl).all()).results.reverse(), m = {};
  v.forEach(r => { const k = nwl(r.wl); (m[k] = m[k] || {})[r.slot] = { rt: parseNum(r.rt), jam: r.jam, oleh: r.oleh }; });
  return m;
}
async function saveScalev(c, tab, rows) {
  tulisOk(c);
  const w = wib(), tgl = w.tgl, ms = await master(c), all = await ihAll(c), oleh = c.nama || c.pj; let n = 0; const q = [];
  const d = ihDaftar(ms, all).filter(t => nwl(t.toko) === nwl(tab))[0]; if (!d) err('Toko ' + tab + ' tidak ada di Pengaturan.');
  for (const x of rows || []) {
    let ui = -1; d.wls.forEach((wl, i) => { if (nwl(wl) === nwl(x.wl)) ui = i; });
    if (ui < 0) err('WL ' + x.wl + ' tidak ada di toko ' + d.toko + ', muat ulang dulu.');
    const k = nwl(d.toko) + '|' + nwl(x.wl); let r = null, a = null;
    all.forEach(y => { if (ihK(y) !== k) return; if (y.tanggal === tgl) r = y; else if (y.tanggal < tgl && (!a || y.tanggal >= a.tanggal)) a = y; });
    const v = r ? Object.assign({}, r) : { tanggal: tgl, tab: d.toko, bm: d.bm, scalev: a ? a.scalev : '', toko: d.toko, wl: d.wls[ui], top_wl: a ? a.top_wl : 'Ya', urut: ui + 1, rt09: '0', rt13: '0', rt16: '0', final: '0', sisa: a ? a.sisa : '0', top: '0', iklan: '', jam_iklan: '', oleh_iklan: '' };
    const has = f => x[f] !== undefined && x[f] !== null && x[f] !== '';
    if (has('rt')) { v.iklan = String(Number(x.rt) || 0); v.jam_iklan = w.jam; v.oleh_iklan = oleh; n++; }
    if (has('fin')) { v.final = String(Number(x.fin) || 0); n++; }
    if (has('sisa')) { v.sisa = String(Number(x.sisa) || 0); n++; }
    if (has('top') && v.top_wl === 'Ya') { v.top = String(Number(x.top) || 0); n++; }
    v.diubah = w.dt; v.oleh = oleh;
    const C = ['tanggal', 'tab', 'bm', 'scalev', 'toko', 'wl', 'top_wl', 'urut', 'rt09', 'rt13', 'rt16', 'final', 'sisa', 'top', 'diubah', 'oleh', 'iklan', 'jam_iklan', 'oleh_iklan'];
    if (r) q.push(c.db.prepare('UPDATE ih SET ' + C.map(k => k + '=?').join(', ') + ' WHERE row=? AND pj=?').bind(...C.map(k => String(v[k] == null ? '' : v[k])), r.row, c.pj));
    else { q.push(c.db.prepare('INSERT INTO ih (pj, ' + C.join(', ') + ') VALUES (?' + ',?'.repeat(C.length) + ')').bind(c.pj, ...C.map(k => String(v[k] == null ? '' : v[k])))); all.push(Object.assign(v, { row: -1 })); }
    if (has('rt')) q.push(c.db.prepare('INSERT INTO rtlog (pj, tgl, jam, slot, tab, wl, rt, fin, sisa, top, oleh) VALUES (?,?,?,?,?,?,?,?,?,?,?)').bind(c.pj, tgl, w.jam, 'Iklan', d.toko, v.wl, parseNum(v.iklan), parseNum(v.final), parseNum(v.sisa), parseNum(v.top), oleh));
  }
  if (q.length) await c.db.batch(q);
  return { n, scalev: ihScalev(ms, await ihAll(c), tgl) };
}

/* ---------- toko Produksi ---------- */
async function tokoProd(c) { const m = {}; (await c.db.prepare('SELECT id, toko FROM tokoprod WHERE pj=?').bind(c.pj).all()).results.forEach(r => { m[r.id] = r.toko; }); return m; }
async function setTokoProd(c, id, toko) {
  id = String(id || ''); toko = String(toko || '').trim(); if (!id) err('ID produk kosong.');
  if (toko && !(await master(c)).toko.some(t => t.nama === toko)) err('Toko ' + toko + ' tidak ada di Pengaturan.');
  if (toko) await c.db.prepare('INSERT OR REPLACE INTO tokoprod (pj, id, toko) VALUES (?,?,?)').bind(c.pj, id, toko).run();
  else await c.db.prepare('DELETE FROM tokoprod WHERE pj=? AND id=?').bind(c.pj, id).run();
  return tokoProd(c);
}

/* ---------- getSiklus ---------- */
async function getSiklus(c, denganOmzet) {
  const tgl = wib().tgl, om = denganOmzet ? gasApi(c, 'getOmzet', []).catch(() => null) : null;
  const m = await master(c), tm = await tokoMap(c, m), v = await fsAll(c);
  const r = { url: c.dataUrl || '#', store: true, formasi: fsFormasi(tm, v), scalev: ihScalev(m, await ihAll(c), tgl), offTab: true, off: fsOff(v), today: tgl,
    rtLog: await rtLogHari(c, tgl), evalHari: await evalHari(c, ''), master: m, tokoProd: await tokoProd(c) };
  if (om) r.omzet = await om;
  return r;
}

async function native(c, fn, a) {
  switch (fn) {
    case 'getSiklus': return getSiklus(c, a[0]);
    case 'aksiSiklus': return aksiSiklus(c, a[0], a[1], a[2]);
    case 'setWarna': return setWarna(c, a[0], a[1], a[2], a[3], a[4]);
    case 'setFormasi': return setFormasi(c, a[0], a[1], a[2]);
    case 'kirimFormasi': return kirimFormasi(c, a[0], a[1]);
    case 'saveScalev': return saveScalev(c, a[0], a[1], a[2]);
    case 'batalEval': return batalEval(c, a[0]);
    case 'selesaiPerbaikan': return selesaiPerbaikan(c, a[0]);
    case 'batalPerbaikan': return batalPerbaikan(c, a[0]);
    case 'getMaster': return master(c);
    case 'saveMaster': return saveMaster(c, a[0], a[1], a[2], a[3]);
    case 'setTokoProd': return setTokoProd(c, a[0], a[1]);
    case 'migrasiSiklus': return migrasi(c, a[0]);
  }
}
const CERMIN = { aksiSiklus: ['formasi', 'evallog'], setWarna: ['formasi', 'evallog'], batalEval: ['formasi', 'evallog'], selesaiPerbaikan: ['formasi', 'evallog'], batalPerbaikan: ['formasi', 'evallog'],
  setFormasi: ['formasi'], kirimFormasi: ['formasi'], saveScalev: ['ih', 'rtlog'], saveMaster: ['master'], setTokoProd: ['tokoprod'] };
const KEY = { formasi: 'row', ih: 'row', master: 'row', evallog: 'i', rtlog: 'id' };
/* Salinan ke Google Sheet (tab FORMASI_<PJ> dst. format sama), jalan di belakang setelah ada perubahan */
async function cermin(c, tabel) {
  for (const t of tabel) {
    let rows = (await c.db.prepare('SELECT ' + TB[t].join(', ') + ' FROM ' + t + ' WHERE pj=?' + (KEY[t] ? ' ORDER BY ' + KEY[t] : '')).bind(c.pj).raw());
    if (t === 'formasi') { /* baris sheet = nomor row D1 */ const ids = (await c.db.prepare('SELECT row FROM formasi WHERE pj=? ORDER BY row').bind(c.pj).raw()).map(r => r[0]); const out = []; ids.forEach((id, i) => { out[id - 2] = rows[i]; }); rows = Array.from(out, r => r || TB.formasi.map(() => '')); }
    try { await gasApi(c, 'cerminSiklus', [t, rows]); } catch (e) { console.log('cermin ' + t + ': ' + e.message); }
  }
}
/* Migrasi satu tabel dari sheet ke D1 (menimpa data PJ ini di D1) */
async function migrasi(c, t) {
  if (c.peran) err('Hanya PJ.');
  if (!TB[t]) err('Tabel: formasi, ih, evallog, rtlog, master, tokoprod');
  const rows = await gasApi(c, 'eksporSiklus', [t]), cols = TB[t], q = [c.db.prepare('DELETE FROM ' + t + ' WHERE pj=?').bind(c.pj)];
  const withRow = t === 'formasi', cc = (withRow ? ['row'] : []).concat(['pj'], cols), per = Math.max(1, Math.floor(99 / cc.length));
  const data = rows.map((r, i) => (withRow ? [i + 2] : []).concat([c.pj], cols.map((k, j) => (t === 'rtlog' && j >= 5 && j <= 8) ? parseNum(r[j]) : t === 'evallog' && k === 'baris' ? Number(r[j]) || 0 : String(r[j] == null ? '' : r[j]))))
    .filter(r => withRow ? String(r[1 + 1 + 4] || '').trim() : true);
  for (let i = 0; i < data.length; i += per) { const ch = data.slice(i, i + per); q.push(c.db.prepare('INSERT INTO ' + t + ' (' + cc.join(', ') + ') VALUES ' + ch.map(() => '(' + cc.map(() => '?').join(',') + ')').join(',')).bind(...[].concat(...ch))); }
  await c.db.batch(q);
  return { tabel: t, n: data.length };
}

/* ---------- impor / ekspor (Apps Script ↔ D1, wajib kunci X-Key) ---------- */
const TB = {
  formasi: ['fid', 'tab', 'toko', 'wl', 'produk', 'harga', 'upsell', 'bundle', 'ket', 'pixel', 'halaman', 'konten', 'lp', 'link_produk', 'status', 'warna', 'tag', 'masuk', 'kategori', 'diubah', 'oleh', 'anggaran', 'catatan'],
  ih: ['tanggal', 'tab', 'bm', 'scalev', 'toko', 'wl', 'top_wl', 'urut', 'rt09', 'rt13', 'rt16', 'final', 'sisa', 'top', 'diubah', 'oleh', 'iklan', 'jam_iklan', 'oleh_iklan'],
  evallog: ['tgl', 'jam', 'tab', 'baris', 'produk', 'dari', 'ke', 'oleh'],
  rtlog: ['tgl', 'jam', 'slot', 'tab', 'wl', 'rt', 'fin', 'sisa', 'top', 'oleh'],
  master: ['jenis', 'nama', 'induk', 'kode'],
  tokoprod: ['id', 'toko']
};
async function ekspor(env, pj) {
  const o = {};
  for (const t of Object.keys(TB)) o[t] = (await env.DB.prepare('SELECT ' + TB[t].join(', ') + (t === 'tokoprod' ? '' : ', ' + (t === 'formasi' || t === 'ih' || t === 'master' ? 'row' : t === 'evallog' ? 'i' : 'id')) + ' FROM ' + t + ' WHERE pj=?').bind(pj).all()).results;
  return o;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { headers: CORS });
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const r = await fetch(PAGE + '?t=' + Date.now(), { cf: { cacheTtl: 0 } });
      let h = await r.text();
      h = h.replace(/var API_URL='[^']*'/, "var API_URL='" + url.origin + "/api'");
      return new Response(h, { headers: { 'Content-Type': 'text/html;charset=utf-8', 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/ekspor' || url.pathname === '/impor') {
      if (!env.KUNCI || req.headers.get('X-Key') !== env.KUNCI) return json({ ok: false, e: 'Kunci salah.' }, 403);
      const pj = url.searchParams.get('pj'); if (!pj) return json({ ok: false, e: 'pj kosong' }, 400);
      if (url.pathname === '/ekspor') return json({ ok: true, r: await ekspor(env, pj) });
      return json({ ok: false, e: 'Impor dimatikan.' }, 400);
    }
    if (req.method !== 'POST' || url.pathname !== '/api') return new Response('Dashboard Kerja API', { headers: CORS });
    let b; try { b = JSON.parse(await req.text() || '{}'); } catch (e) { return json({ ok: false, e: 'Permintaan rusak.' }); }
    const a = b.args || [];
    try {
      if (b.fn === 'api' && NATIVE.indexOf(a[1]) >= 0) {
        const s = await sesi(env, a[0], a[3]);
        if (s.store) {
          if ((s.peran === 'admin') || (TOLAK[s.peran] || []).indexOf(a[1]) >= 0) err('Tidak ada akses untuk peran ini.');
          const c = Object.assign({}, s, { db: env.DB });
          const out = await native(c, a[1], a[2] || []);
          if (CERMIN[a[1]]) ctx.waitUntil(cermin(c, CERMIN[a[1]]));
          return json({ ok: true, r: out });
        }
      }
      if (b.fn === 'api' && CACHE[a[1]]) return await lewatCache(env, ctx, a);
      if (b.fn === 'api' && HAPUS_CACHE[a[1]]) {
        const j = await gas(b.fn, a);
        if (j.ok) { const s = await sesi(env, a[0], a[3]); for (const f of HAPUS_CACHE[a[1]]) await env.DB.prepare(f === 'getRiset' ? 'DELETE FROM cache WHERE fn=?' : 'DELETE FROM cache WHERE fn=? AND pj=?').bind(...(f === 'getRiset' ? [f] : [f, s.pj])).run(); }
        return json(j);
      }
      return json(await gas(b.fn, a));
    } catch (e) {
      if (e instanceof UserErr) return json({ ok: false, e: e.message });
      return json({ ok: false, e: 'Server: ' + String(e && e.message || e) });
    }
  }
};
