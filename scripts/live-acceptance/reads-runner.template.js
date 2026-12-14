(() => {
  const PLAN = __PLAN__;
  const T = (localStorage.auth || '').replace(/^"|"$/g, '');
  if (!T) return 'NOT SIGNED IN';
  const BASE = 'https://api.shopmonkey.cloud/v3';
  const pool = {};
  const prev = (window.__acc && window.__acc.res) || {};
  const res = {};
  for (const [k, v] of Object.entries(prev)) if (v && v.verdict && v.verdict !== 'TIMEOUT') res[k] = v;
  const first = d => Array.isArray(d) ? d[0] : (d && typeof d === 'object' ? d : undefined);
  const enc = encodeURIComponent;
  async function call(item, pathParams) {
    let path = item.template;
    for (const [name, value] of Object.entries(pathParams)) {
      if (value === undefined) { path = path.replace(new RegExp('/:' + name + '\\?'), ''); continue; }
      path = path.replace(new RegExp(':' + name + '\\??(?=/|$)'), enc(String(value)));
    }
    path = path.replace(/\/:[A-Za-z_]+\?/, '');
    const q = {};
    for (const [k, v] of Object.entries(item.query || {})) q[k] = String(v).startsWith('@') ? pool[String(v).slice(1)] : v;
    if (Object.values(q).some(v => v === undefined)) return { verdict: 'SKIPPED', reason: 'no record to query' };
    const qs = Object.keys(q).length ? '?' + new URLSearchParams(Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)]))) : '';
    const headers = { Authorization: 'Bearer ' + T };
    if (item.body) headers['Content-Type'] = 'application/json';
    let r;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 40000);
    try { r = await fetch(BASE + path + qs, { method: item.method, headers, body: item.body ? JSON.stringify(item.body) : undefined, signal: ctl.signal }); }
    catch (e) { return { verdict: ctl.signal.aborted ? 'TIMEOUT' : 'NETWORK', reason: String(e).slice(0, 80) }; }
    finally { clearTimeout(timer); }
    const ct = r.headers.get('content-type') || '';
    if (!/json/i.test(ct)) {
      const len = (await r.arrayBuffer()).byteLength;
      return { verdict: r.ok ? 'PASS' : (r.status === 404 ? 'MISSING' : 'ERROR'), status: r.status, kind: ct.split(';')[0] + ' ' + len + 'B' };
    }
    const j = await r.json().catch(() => null);
    const out = { status: r.status };
    if (r.ok && j && j.success === true) {
      out.verdict = 'PASS';
      out.kind = Array.isArray(j.data) ? 'array(' + j.data.length + ')' : (j.data === null || j.data === undefined ? 'empty' : typeof j.data);
      if (j.meta) out.meta = Object.keys(j.meta).join(',');
      out._data = j.data;
    } else if (j && (j.code || j.message)) {
      out.verdict = r.status >= 500 ? 'ERROR' : 'REACHED';
      out.code = j.code; out.reason = String(j.message || '').slice(0, 110);
    } else {
      out.verdict = r.status === 404 ? 'MISSING' : 'ERROR';
    }
    return out;
  }
  const take = (id, f) => { const d = res[id] && res[id]._data; try { return d === undefined ? undefined : f(d); } catch { return undefined; } };
  function fillPool() {
    const one = (key, id, f = x => x.id) => { if (pool[key] === undefined) pool[key] = take(id, d => { const x = first(d); return x ? f(x) : undefined; }); };
    one('appointment', 'GET /appointment'); one('brand', 'GET /brand'); one('brandTemplate', 'GET /brand/template');
    one('cannedService', 'GET /canned_service'); one('customer', 'POST /customer/search');
    one('inspection', 'GET /inspection'); one('inspectionItem', 'GET /inspection/item'); one('inspectionTemplate', 'GET /inspection_template');
    one('invCategory', 'GET /inventory_category'); one('invCategoryTemplate', 'GET /inventory_category/template');
    one('invFee', 'GET /inventory_fee'); one('invLabor', 'GET /inventory_labor');
    one('invPart', 'POST /inventory_part/search'); one('partSku', 'POST /inventory_part/search', x => x.sku || x.number || x.partNumber);
    one('invPartTemplate', 'POST /inventory_part/template/search');
    one('invTire', 'POST /inventory_tire/search'); one('tireSku', 'POST /inventory_tire/search', x => x.sku || x.partNumber);
    one('invTireTemplate', 'GET /inventory_tire/template'); one('transfer', 'POST /inventory_transfer/search');
    one('label', 'GET /label'); one('laborMatrix', 'GET /labor_matrix'); one('laborRate', 'GET /labor_rate');
    one('message', 'GET /message'); one('messageTemplate', 'GET /message_template'); one('threadMeta', 'GET /message_thread_metadata');
    one('order', 'GET /order'); one('vehicle', 'GET /order', x => x.vehicleId); one('company', 'GET /order', x => x.companyId);
    one('paymentTerm', 'GET /payment_term'); one('pricingMatrix', 'GET /pricing_matrix'); one('pricingMatrixTemplate', 'GET /pricing_matrix/template');
    one('po', 'GET /purchase_order'); one('referral', 'GET /referral_source'); one('role', 'GET /role');
    one('statement', 'POST /statement/search'); one('taxConfig', 'GET /tax_config'); one('timesheet', 'GET /timesheet');
    one('tireModel', 'GET /tire_model'); one('tireModelTemplate', 'GET /tire_model/template'); one('user', 'GET /user');
    one('vendor', 'GET /vendor'); one('vendorTemplate', 'GET /vendor/template'); one('workflowStatus', 'GET /workflow_status');
    if (pool.workflowColumn === undefined) pool.workflowColumn = take('GET /workflow', d => Array.isArray(d) ? (d[0] && d[0].id) : Object.keys(d)[0]);
    const v = take('GET /vehicle/:id', d => d);
    if (v) {
      pool.vin = pool.vin ?? v.vin; pool.plate = pool.plate ?? v.licensePlate; pool.plateRegion = pool.plateRegion ?? 'US';
      pool.year = pool.year ?? v.year; pool.makeId = pool.makeId ?? (v.makeId ?? v.vcdbMakeId); pool.modelId = pool.modelId ?? (v.modelId ?? v.vcdbModelId);
      pool.vehicleGroup = pool.vehicleGroup ?? (v.vehicleGroup ?? v.type ?? 'Automotive');
    }
    const t = take('GET /inspection_template/:id', d => d);
    if (t && Array.isArray(t.items) && t.items[0]) {
      pool.templateItem = pool.templateItem ?? t.items[0].id;
      const sd = t.items[0].statusDetails || t.items[0].statusDetailItems;
      pool.templateStatusDetail = pool.templateStatusDetail ?? (Array.isArray(sd) && sd[0] ? sd[0].id : undefined);
    }
  }
  async function runAll(items) {
    const queue = [...items];
    const worker = async () => {
      while (queue.length) {
        const item = queue.shift();
        if (res[item.id]) continue;
        const pp = {};
        let missing = null;
        for (const [name, src] of Object.entries(item.params || {})) {
          const val = src.startsWith('=') ? src.slice(1) : pool[src];
          if (val === undefined && !item.template.includes(':' + name + '?')) missing = src;
          pp[name] = val;
        }
        res[item.id] = missing ? { verdict: 'SKIPPED', reason: 'no ' + missing + ' record in this account' } : await call(item, pp);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }
  window.__acc = { done: false, res, pool };
  (async () => {
    await runAll(PLAN.filter(x => x.phase === 1));
    fillPool();
    const firstWave = ['GET /vehicle/:id', 'GET /inspection_template/:id'];
    await runAll(PLAN.filter(x => firstWave.includes(x.id)));
    fillPool();
    await runAll(PLAN.filter(x => x.phase === 2 && !firstWave.includes(x.id)));
    window.__acc.done = true;
  })().catch(e => { window.__acc.fatal = String(e); window.__acc.done = true; });
  return 'started ' + PLAN.length;
})()
