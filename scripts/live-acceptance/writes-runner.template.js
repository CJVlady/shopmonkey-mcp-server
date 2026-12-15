(() => {
  const PLAN = __PLAN__;
  const T = (localStorage.auth || '').replace(/^"|"$/g, '');
  if (!T) return 'NOT SIGNED IN';
  const BASE = 'https://api.shopmonkey.cloud/v3';
  const vars = {};
  const out = [];
  window.__w = { done: false, out, vars };
  const req = async (method, path, body) => {
    const headers = { Authorization: 'Bearer ' + T };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await fetch(BASE + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, signal: ctl.signal });
      const j = await r.json().catch(() => null);
      return { s: r.status, j };
    } catch (e) { return { s: ctl.signal.aborted ? 'timeout' : 'network', j: null }; } finally { clearTimeout(t); }
  };
  const subst = v => typeof v === 'string'
    ? (/^\{\{[^}]+\}\}$/.test(v) ? vars[v.slice(2, -2)] : v.replace(/\{\{([^}]+)\}\}/g, (_, k) => vars[k]))
    : Array.isArray(v) ? v.map(subst) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)])) : v;
  const findBy = (d, pred, depth = 0) => {
    if (!d || typeof d !== 'object' || depth > 6) return undefined;
    if (!Array.isArray(d) && pred(d)) return d;
    for (const v of Array.isArray(d) ? d : Object.values(d)) { const f = findBy(v, pred, depth + 1); if (f) return f; }
    return undefined;
  };
  const capture = (spec, data) => {
    if (spec === 'id') return data && (data.id || (data.current && data.current.id) || (data.authorization && data.authorization.id) || (Array.isArray(data) && data[0] && data[0].id)) || undefined;
    const [kind, value] = [spec.slice(0, spec.indexOf(':')), spec.slice(spec.indexOf(':') + 1)];
    const hit = findBy(data, o => o[kind] === value && typeof o.id === 'string');
    return hit && hit.id;
  };
  const checks = {
    lines: d => {
      const svc = findBy(d, o => o.id === vars.serviceId);
      if (!svc) return { found: false };
      const line = (arr, id) => (svc[arr] || []).find(x => x.id === id) || {};
      return {
        laborHours2: line('labors', vars.laborId).hours === 2,
        partQty2: line('parts', vars.partId).quantity === 2,
        feeAmount200: line('fees', vars.feeId).amountCents === 200,
        subletRetail6000: line('subcontracts', vars.subcontractId).retailCostCents === 6000,
        tireQty2: line('tires', vars.tireId).quantity === 2,
        noteUpdated: /updated/.test(svc.note || ''),
      };
    },
    pricing: d => ({ hasTotals: d && typeof d === 'object' && ['laborCents', 'partsCents', 'feesCents'].every(k => typeof d[k] === 'number'), laborCents: d && d.laborCents, partsCents: d && d.partsCents }),
  };
  (async () => {
    const me = await req('GET', '/user/me'); vars.meId = me.j && me.j.data && me.j.data.id;
    const labels = await req('GET', '/label?limit=200');
    const lab = (labels.j && labels.j.data || []).find(l => l.name === 'AI: updated'); vars.labelId = lab && lab.id;
    const st = await req('GET', '/workflow_status?limit=50');
    const sts = (st.j && st.j.data || []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
    vars.status1 = sts[0] && sts[0].id; vars.status2 = sts[1] && sts[1].id;
    vars.now = new Date().toISOString();
    window.__w.pre = { me: Boolean(vars.meId), label: Boolean(vars.labelId), statuses: sts.length };
    for (const s of PLAN) {
      // The purchasing chain goes through the MCP tools (they read before they write): runner-e2e.js runs it.
      if (s.e2eOnly) { out.push({ key: s.key, verdict: 'SKIPPED', reason: 'MCP tool chain: runner-e2e.js only' }); continue; }
      const path = subst(s.path), query = subst(s.query), body = s.body === undefined ? undefined : subst(s.body);
      const hasUndef = v => v === undefined || (Array.isArray(v) ? v.some(hasUndef) : (v && typeof v === 'object' ? Object.values(v).some(hasUndef) : false));
      if (hasUndef(path) || (s.body !== undefined && hasUndef(body))) { out.push({ key: s.key, verdict: 'SKIPPED' }); continue; }
      let p = s.template;
      for (const [name, value] of Object.entries(path)) p = p.replace(new RegExp(':' + name + '\\??(?=/|$)'), encodeURIComponent(String(value)));
      const qs = Object.keys(query || {}).length ? '?' + new URLSearchParams(Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)]))) : '';
      const r = await req(s.method, p + qs, body);
      const ok = r.j && r.j.success === true && typeof r.s === 'number' && r.s < 300;
      const row = { key: s.key, status: r.s, verdict: ok ? 'PASS' : 'FAIL' };
      if (!ok) { row.code = r.j && r.j.code; row.reason = r.j && r.j.message ? String(r.j.message).slice(0, 140) : undefined; row.keys = r.j && r.j.data && typeof r.j.data === 'object' ? Object.keys(r.j.data).slice(0, 12).join(',') : undefined; }
      if (ok && s.capture) {
        for (const [name, spec] of Object.entries(s.capture)) {
          vars[name] = capture(spec, r.j.data);
          row.captured = Boolean(vars[name]);
          if (!vars[name]) row.dataKeys = r.j.data && typeof r.j.data === 'object' ? (Array.isArray(r.j.data) ? 'array(' + r.j.data.length + ')' : Object.keys(r.j.data).slice(0, 15).join(',')) : typeof r.j.data;
        }
      }
      if (ok && s.check) row.check = checks[s.check](r.j.data);
      out.push(row);
    }
    window.__w.done = true;
  })().catch(e => { window.__w.fatal = String(e); window.__w.done = true; });
  return 'started ' + PLAN.length;
})()
