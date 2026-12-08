/* DP27 — Supabase adapter.
   Gives the page the same small db/user API it used inside Claude
   (doc/collection, onSnapshot, get/set/update/delete, acquire), backed by
   one Supabase table `docs(col,id,data)` + realtime, with a PIN login. */
(function () {
  const SB_URL = 'https://jknpkdhighszhxqsrjqr.supabase.co';
  const SB_KEY = 'sb_publishable_fR_f3nSndWqT_KtvBJJMbg_zf4eDCdJ';
  const ACCOUNTS = ['staff@dp27.app', 'aum@dp27.app', 'pink@dp27.app']; // tried in order
  const DEV_KEY = 'dp27-device';
  const POLL_MS = 30000;              // safety refresh even if realtime is fine
  const HEAVY = new Set(['roster']);  // big docs: refetch on change, skip in polling

  const sb = window.supabase.createClient(SB_URL, SB_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: 'dp27-auth' },
    realtime: { params: { eventsPerSecond: 30 } }
  });

  let role = '', device = '', readyResolve;
  const ready = new Promise(r => (readyResolve = r));
  const clone = x => (x == null ? x : JSON.parse(JSON.stringify(x)));
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  /* ---------- login overlay ---------- */
  function loginUI(msg) {
    let o = document.getElementById('dpLogin');
    if (!o) {
      o = document.createElement('div');
      o.id = 'dpLogin';
      o.innerHTML = `<style>
        #dpLogin{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;justify-content:center;background:var(--bg,#f4f7f2);font-family:inherit;color:var(--text,#111)}
        #dpLogin .box{background:var(--card,#fff);border-radius:18px;padding:28px 26px;width:min(380px,92vw);box-shadow:0 10px 40px rgba(0,0,0,.12)}
        #dpLogin h2{margin:0 0 4px;font-size:22px}#dpLogin p{margin:0 0 18px;color:var(--muted,#667);font-size:14px}
        #dpLogin label{display:block;font-size:13px;color:var(--muted,#667);margin:12px 0 4px}
        #dpLogin input{width:100%;box-sizing:border-box;font-size:20px;padding:12px 14px;border-radius:12px;border:1.5px solid #ccd;background:var(--bg,#fff);color:var(--text,#111)}
        #dpLogin #lpPin{letter-spacing:6px;text-align:center}
        #dpLogin button{margin-top:18px;width:100%;font-size:18px;padding:13px;border:0;border-radius:12px;background:#2da853;color:#fff;font-weight:700;cursor:pointer}
        #dpLogin button:disabled{opacity:.6}#dpLogin .err{color:#d33;font-size:14px;min-height:20px;margin-top:10px}
      </style>
      <form class="box" autocomplete="off">
        <h2>🎉 ปีใหม่ 2027 · เข้าระบบ</h2>
        <p>สำหรับทีมงานเท่านั้น · ใส่ครั้งเดียวต่อเครื่อง</p>
        <label>ชื่อคนใช้เครื่องนี้ (เช่น แนน · จุด 1)</label><input id="lpDev" maxlength="40" required>
        <label>PIN</label><input id="lpPin" type="password" inputmode="numeric" maxlength="12" required>
        <button id="lpGo">เข้าระบบ</button><div class="err" id="lpErr"></div>
      </form>`;
      document.body.appendChild(o);
      o.querySelector('#lpDev').value = localStorage.getItem(DEV_KEY) || '';
      o.querySelector('form').onsubmit = async e => {
        e.preventDefault();
        const dev = o.querySelector('#lpDev').value.trim(), pin = o.querySelector('#lpPin').value.trim();
        const err = o.querySelector('#lpErr'), btn = o.querySelector('#lpGo');
        if (!dev) { err.textContent = 'ใส่ชื่อก่อน'; return; }
        if (pin.length < 6) { err.textContent = 'PIN ไม่ถูกต้อง'; return; }
        btn.disabled = true; err.textContent = 'กำลังตรวจสอบ…';
        try {
          let data = null, error = null;
          for (const email of ACCOUNTS) {
            ({ data, error } = await sb.auth.signInWithPassword({ email, password: pin }));
            if (!error) break;
            if (!/invalid login/i.test(String(error.message))) throw error;
          }
          if (error) throw error;
          localStorage.setItem(DEV_KEY, dev);
          device = dev; role = (data.user.app_metadata || {}).role || '';
          o.remove(); readyResolve();
        } catch (ex) {
          const net = !navigator.onLine || /fetch|network/i.test(String(ex && ex.message));
          err.textContent = net ? 'ต่ออินเทอร์เน็ตไม่ได้ — เช็ค Wi-Fi แล้วลองใหม่' : 'PIN ไม่ถูกต้อง';
          btn.disabled = false;
        }
      };
    }
    if (msg) o.querySelector('#lpErr').textContent = msg;
  }

  async function start() {
    device = localStorage.getItem(DEV_KEY) || '';
    let session = null;
    try { session = (await sb.auth.getSession()).data.session; } catch (e) {}
    if (session && device) { role = (session.user.app_metadata || {}).role || ''; readyResolve(); }
    else loginUI();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();

  window.dpLogout = async () => {
    if (!confirm('ออกจากระบบเครื่องนี้?')) return;
    try { await sb.auth.signOut(); } catch (e) {}
    location.reload();
  };

  /* ---------- errors ---------- */
  function mapErr(e) {
    const m = String((e && (e.message || e.details)) || e || '');
    if (e && (e.code === '23505')) return { code: 'already_exists', message: m };
    if (e && (e.code === '42501' || /row-level security|permission/i.test(m))) return { code: 'invalid_argument', message: m };
    if (/JWT|token/i.test(m)) return { code: 'unauthenticated', message: m };
    return { code: 'unavailable', message: m };
  }
  // retry network errors with backoff (writes are idempotent: upsert/delete)
  async function withRetry(fn) {
    let last;
    for (let i = 0; i < 6; i++) {
      try { const r = await fn(); if (r && r.error) throw r.error; return r; }
      catch (e) {
        last = mapErr(e);
        if (last.code === 'unauthenticated') { try { await sb.auth.refreshSession(); } catch (x) {} }
        else if (last.code !== 'unavailable') throw last;
        await sleep(Math.min(4000, 300 * 2 ** i) + Math.random() * 300);
      }
    }
    throw last;
  }

  /* ---------- cache + realtime ---------- */
  const cache = new Map();         // col -> Map(id -> data)
  const loaded = new Set();        // cols fetched at least once
  const colSubs = new Map();       // col -> Set({next, err})
  let online = false, channel = null;

  function snapshot(col) {
    const m = cache.get(col) || new Map();
    const docs = [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([id, d]) => ({ id, exists: true, data: () => clone(d) }));
    return { docs, size: docs.length, empty: !docs.length, docChanges: () => [],
      metadata: { fromCache: !online, hasPendingWrites: false } };
  }
  function emit(col) {
    const subs = colSubs.get(col); if (!subs) return;
    const s = snapshot(col);
    subs.forEach(h => { try { h.next(s); } catch (e) { console.error(e); } });
  }
  function emitErr(e) { colSubs.forEach(set => set.forEach(h => h.err && h.err(e))); }

  const pending = new Map();        // col -> writes in flight (don't let a refresh undo them)
  async function track(col, fn) {
    pending.set(col, (pending.get(col) || 0) + 1);
    let ok = false;
    try { const r = await fn(); ok = true; return r; }
    finally { pending.set(col, pending.get(col) - 1); if (!ok && colSubs.has(col)) loadCol(col).catch(() => {}); }
  }
  async function loadCol(col) {
    const r = await withRetry(() => sb.from('docs').select('id,data').eq('col', col).limit(5000));
    if (pending.get(col)) { setTimeout(() => loadCol(col).catch(() => {}), 800); return; }
    const m = new Map(); (r.data || []).forEach(x => m.set(x.id, x.data));
    cache.set(col, m); loaded.add(col); emit(col);
  }
  async function reloadAll(includeHeavy) {
    for (const col of colSubs.keys()) {
      if (!includeHeavy && HEAVY.has(col)) continue;
      try { await loadCol(col); } catch (e) { online = false; emitErr(e); return; }
    }
  }
  async function refetchDoc(col, id) {
    const r = await withRetry(() => sb.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle());
    const m = cache.get(col) || new Map();
    if (r.data) m.set(id, r.data.data); else m.delete(id);
    cache.set(col, m); emit(col);
  }

  function ensureChannel() {
    if (channel) return;
    channel = sb.channel('docs-all')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, p => {
        const row = p.eventType === 'DELETE' ? p.old : p.new;
        const col = row && row.col, id = row && row.id;
        if (!col || !colSubs.has(col)) return;
        if (p.eventType === 'DELETE') { const m = cache.get(col); if (m) { m.delete(id); emit(col); } return; }
        if (HEAVY.has(col) || !p.new || p.new.data === undefined) { refetchDoc(col, id).catch(() => {}); return; }
        const m = cache.get(col) || new Map(); m.set(id, p.new.data); cache.set(col, m); emit(col);
      })
      .subscribe(async status => {
        if (status === 'SUBSCRIBED') { online = true; await reloadAll(true); }
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          online = false; emitErr({ code: 'unavailable', message: status });
        }
      });
  }
  sb.auth.onAuthStateChange((ev, session) => {
    if (session) sb.realtime.setAuth(session.access_token);
    if (ev === 'SIGNED_OUT') loginUI('หมดเวลาเข้าระบบ — ใส่ PIN อีกครั้ง');
  });
  setInterval(() => { if (colSubs.size) reloadAll(false).then(() => { if (!online) { /* realtime down but HTTP fine */ colSubs.forEach((_, c) => emit(c)); } }); }, POLL_MS);
  window.addEventListener('online', () => reloadAll(true));
  document.addEventListener('visibilitychange', () => { if (!document.hidden) reloadAll(false); });

  function subscribeCol(col, next, err) {
    if (!colSubs.has(col)) colSubs.set(col, new Set());
    const h = { next, err }; colSubs.get(col).add(h);
    ensureChannel();
    if (loaded.has(col)) setTimeout(() => next(snapshot(col)), 0);
    else loadCol(col).catch(e => err && err(e));
    return () => colSubs.get(col).delete(h);
  }
  const split = path => { const i = path.indexOf('/'); return [path.slice(0, i), path.slice(i + 1)]; };
  function localSet(col, id, d) { const m = cache.get(col) || new Map(); if (d === undefined) m.delete(id); else m.set(id, d); cache.set(col, m); emit(col); }

  const db = {
    collection(col) {
      return {
        onSnapshot: (next, err) => subscribeCol(col, next, err),
        get: async () => {
          const r = await withRetry(() => sb.from('docs').select('id,data').eq('col', col).limit(5000));
          return { docs: (r.data || []).map(x => ({ id: x.id, exists: true, data: () => clone(x.data) })) };
        }
      };
    },
    doc(path) {
      const [col, id] = split(path);
      return {
        onSnapshot: (next, err) => subscribeCol(col, s => {
          const d = s.docs.find(x => x.id === id);
          next({ id, exists: !!d, data: () => (d ? d.data() : undefined), metadata: s.metadata });
        }, err),
        get: async () => {
          const r = await withRetry(() => sb.from('docs').select('data').eq('col', col).eq('id', id).maybeSingle());
          return { id, exists: !!r.data, data: () => (r.data ? clone(r.data.data) : undefined) };
        },
        set: async d => {
          if (colSubs.has(col)) localSet(col, id, clone(d));
          await track(col, () => withRetry(() => sb.from('docs').upsert({ col, id, data: d }, { onConflict: 'col,id' })));
        },
        update: async d => {
          if (colSubs.has(col)) { const m = cache.get(col); if (m && m.has(id)) localSet(col, id, { ...m.get(id), ...clone(d) }); }
          await track(col, () => withRetry(() => sb.rpc('merge_doc', { p_col: col, p_id: id, p_patch: d })));
        },
        delete: async () => {
          if (colSubs.has(col)) localSet(col, id, undefined);
          await track(col, () => withRetry(() => sb.from('docs').delete().eq('col', col).eq('id', id)));
        },
        acquire: async ({ holder, ttlMs }) => {
          const r = await withRetry(() => sb.rpc('acquire_lock', { p_id: path, p_holder: holder, p_ttl_ms: ttlMs || 5000 }));
          return { acquired: !!r.data };
        }
      };
    }
  };

  const user = {
    id: async () => device,
    can: async () => role === 'staff' || role === 'admin',
    canEdit: async () => role === 'admin',
    profiles: async ids => Object.fromEntries(ids.map(i => [i, { name: /^u_/.test(i) || i === 'sim' ? '' : i }]))
  };

  window.claude = {
    use: async name => { await ready; if (name === 'db') return db; if (name === 'user') return user; throw new Error('no ' + name); }
  };
  window.dpWho = () => ({ device, role });
})();
