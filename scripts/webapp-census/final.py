"""Final census: routes.json, summary.md, probe-plan.json.
Usage: python3 -I final.py raw.json routes.generated.ts webapp-routes.ts out_dir"""
import json
import os
import re
import sys
from collections import defaultdict, Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import censuslib as L  # noqa: E402  (runs the per-call finalize + rules)

OUT = L.OUTDIR
BUILD = os.environ.get('CENSUS_BUILD', 'unknown')
READ_ON = os.environ.get('CENSUS_DATE', __import__('datetime').date.today().isoformat())


def shape(p):
    return re.sub(r':[A-Za-z0-9_]+', ':', p)


def seg_match_wild(a, b):
    """Shapes match where a ':' in either side matches any segment."""
    sa, sb = [x for x in a.split('/') if x], [x for x in b.split('/') if x]
    if len(sa) != len(sb):
        return False
    return all(x == y or x == ':' or y == ':' for x, y in zip(sa, sb))


def seg_prefix_wild(prefix, full):
    sa, sb = [x for x in prefix.split('/') if x], [x for x in full.split('/') if x]
    if len(sa) > len(sb):
        return False
    return all(x == y or x == ':' or y == ':' for x, y in zip(sa, sb))


CERT_RANK = {'high': 3, 'medium': 2, 'low': 1}


def clean_name(n):
    n = re.sub(r'\$\{[A-Za-z_$][\w$]*#([A-Za-z_$][\w$]*)\}', r'{\1}', n)
    n = re.sub(r'\$\{e\}/(create|update|delete|recreate)-\$\{e\}', r'{itemType}/\1-{itemType}', n)
    n = re.sub(r'\$\{([^}]*)\}', r'{\1}', n)
    return n


def deriv_kind(d):
    if d.startswith('slice factory'):
        return 'slice factory (' + d.split(': ', 1)[1] + ')'
    if d.startswith('slice thunk with path override'):
        return 'slice thunk with path override'
    if d.startswith('thunk'):
        return 'thunk'
    if d.startswith('direct fetch'):
        return 'direct fetch'
    if d.startswith('URL builder'):
        return 'URL builder (browser link/download)'
    return d


# ---------------------------------------------------------------- merge by shape
merged = {}
for (m, p), r in L.routes.items():
    key = (m, shape(p))
    g = merged.setdefault(key, {'method': m, 'variants': Counter(), 'derivations': set(), 'certainties': set(),
                                 'names': set(), 'files': set(), 'body_fields': set(), 'notes': set(),
                                 'flags': set(), 'raw_templates': set()})
    g['variants'][p] += 1
    for f in ('derivations', 'certainties', 'names', 'files', 'body_fields', 'notes', 'flags', 'raw_templates'):
        g[f].update(r[f])

dead_shapes = {}
for (m, p), r in L.dead.items():
    key = (m, shape(p))
    if key in merged:
        continue
    dead_shapes.setdefault(key, {'method': m, 'path': p, 'names': set(), 'files': set()})
    dead_shapes[key]['names'].update(r['names'])
    dead_shapes[key]['files'].update(r['files'])


def thunk_certainty(g):
    best = max(g['certainties'], key=lambda c: CERT_RANK[c])
    # a thunk-derived 'high' beats slice 'medium'
    return best


# ---------------------------------------------------------------- literal-only paths
raw = L.raw
all_shapes = [k[1] for k in merged] + [k[1] for k in dead_shapes]
literal_only = {}
for h in raw['literals']:
    for v in h['variants']:
        res = L.finalize(v)
        path = res[0]
        if path is None:
            continue
        sh = shape(path)
        covered = any(seg_match_wild(sh, s2) or seg_prefix_wild(sh, s2) for s2 in all_shapes)
        if covered:
            continue
        e = literal_only.setdefault(sh, {'path': path, 'files': set(), 'contexts': []})
        e['files'].update(h['files'])
        if len(e['contexts']) < 2:
            e['contexts'].append(h['ctx'][-260:])

# ---------------------------------------------------------------- areas, purposes, safety
AREA_RULES = [
    ('auth', r'^/auth/|^/user/password$|^/integration/(discourse|zendesk)/(sso|auth|identity)|^/internal/mfa/'),
    ('billing', r'^/billing_plan|^/company_subscription|/subscription(_add_on)?(/|$)|^/integration/billing|^/location/:\w+/entitlement|^/crm/demo_request|demo_request$|^/location_group/pricing|^/integration/phone/order|^/integration/payment/terminal/(order|cost_estimate|list_shipping_methods|order_preview)'),
    ('AI assistant', r'^/ai_assistant_config|^/chatbot|^/concierge_usage_setting|^/integration/duda/ai_website'),
    ('HQ/multi-shop', r'/hq(/|$)|^/hq_|^/company/:\w+/(descendants|hierarchy)|^/location_group|^/canned_service/template/:\w+/location_group|^/company$'),
    ('accounting', r'quickbooks_online|^/integration/(layer|backoffice)|integration_config/qbo|^/statement|^/payment_term'),
    ('payments', r'^/integration/(payment|affirm|sunbit|shared_payment|payout|finix)|^/payment_type_config|^/location/:\w+/(payment_config|payment_method)|^/cash_drawer|^/customer_credit|^/order_shared/:\w+/payment|^/onboard'),
    ('reports', r'^/report|^/dashboard|^/internal/report|^/phone_call/dashboard|^/campaign/(stats|aggregated-stats|attributable)'),
    ('purchasing', r'^/purchase_order|^/part_return|^/integration/(partstech|nexpart|repairlink|turn14)|^/vendor|^/location/:\w+/integration_config/partstech'),
    ('inventory', r'^/inventory_|^/tire_model|^/legacy_inventory|^/express/(inventory_part|package)|^/workflow/(part|tire)'),
    ('marketing', r'campaign|^/coupon|^/order/:\w+/coupon|^/order_shared/:\w+/coupon|^/sms_opt_in|^/marketing_sms|^/location_review_request|^/location_google_review|/reputation|review_config|^/referral_source|^/segmentation|^/integration/(duda|reserve_with_google)|/marketing|marketing_sms|^/shared_canned_service|google_business_location'),
    ('messaging/CRM', r'^/message|^/inbox|^/email|^/phone_call|^/scheduled_message|^/integration/phone|^/location_phone_number|^/customer|^/shared/customer|^/user/notification|^/user/:\w+/notification'),
    ('integrations', r'^/integration/|^/webhook|^/eds/|^/data_import_job|^/internal/hitch|^/auth/api_key'),
    ('settings', r'^/location|^/company|^/role|^/user|^/labor_rate|^/labor_matrix|^/pricing_matrix|^/tax_config|^/workflow_status|^/label|^/brand|^/canned_service|^/inspection_template|^/message_template|^/oil_sticker|^/express_order_user_assignment_type|^/internal/app|^/ops/|^/location_config'),
]


def area_of(path):
    if path.startswith('/auth/api_key'):
        return 'auth'
    for name, rx in AREA_RULES:
        if re.search(rx, path):
            return name
    return 'other'


NEVER = [
    (r'^/auth/api_key', None, 'API keys: never automate'),
    (r'credential', None, 'third-party credentials (read or write): never automate'),
    (r'^/auth/', None, 'auth/session/token/SSO/MFA/password: never automate'),
    (r'^/internal/mfa/', None, "a user's MFA factors and sign-in lockout (Shopmonkey staff tool): never automate"),
    (r'^/user/password$|^/integration/(discourse|zendesk)/(sso|auth|identity)', None, 'auth/SSO token: never automate'),
    (r'^/integration/billing/payment/customer/payment_method_setup_intent', None, 'saves a card for the Shopmonkey subscription: never automate'),
    (r'^/billing_plan|^/company_subscription|subscription_add_on(?!/:\w+/demo_request)|^/integration/billing/(?!.*preview)|^/location/:\w+/entitlement|^/concierge_usage_setting/(agreement|monthly_limit)|^/integration/phone/order|^/location/:\w+/subscription', 'write', 'billing/plan change or purchase: never automate'),
    (r'payout_account|identity_verification|^/onboard', None, 'payout account / payment-account onboarding (KYC): never automate'),
    (r'^/integration/payment/payout$', 'write', 'moves money out (instant payout): never automate'),
    (r'^/integration/payment/terminal(?!/order_preview)', 'write', 'card readers (ordering, pairing, charging, removing): never automate'),
    (r'^/location/:\w+/payment_config|^/location/:\w+/payment_method|^/payment_type_config', 'write', 'payment processing settings: never automate'),
    (r'^/location/:\w+/sample_data$', 'DELETE', 'deletes company data: never automate'),
    (r'^/company/:\w+/delete$|^/company/:\w+$', 'DELETE|PATCH', 'deletes or closes the company: never automate'),
    (r'^/role|^/user/:\w+/role$|^/user$|^/user/:\w+$|^/user/:\w+/move$', 'write', 'user access and roles: never automate'),
    (r'^/webhook', 'write', 'webhooks send shop data to outside URLs: never automate'),
    (r'^/integration/\w+/(connect|disconnect)$|^/integration/(repairlink$|partstech/credentials|alldata$|google/calendar/link|google/profile/link)', 'write', 'connects or disconnects a third-party account: never automate'),
    (r'^/data_import_job|^/internal/hitch|^/internal/vcdb/', 'write', 'bulk data import/export: never automate'),
    (r'^/order_shared/:\w+/(authorization|signed_invoice|signed_inspection|marketing_sms_opt_in|payment|inspection_item)|^/shared_appointment/:\w+/(cancel|confirm|request|inquiry)$|^/integration/(affirm|sunbit)/shared_payment|^/integration/payment/shared_payment|^/shared/customer/', 'write', 'customer-side approval, signature, consent or payment (customer portal): never automate'),
]
GET_SIDE_EFFECT = re.compile(r'/(activate|deactivate|disconnect|connect|authorize|callback|logout|refresh|user_connect|token\w*)(/|$)|authorization/url')


def never_reason(method, path):
    write = method in ('POST', 'PUT', 'PATCH', 'DELETE', '?')
    for rx, cond, reason in NEVER:
        if not re.search(rx, path):
            continue
        if cond is None:
            return reason
        if cond == 'write' and write:
            return reason
        if cond not in ('write',) and method in cond.split('|'):
            return reason
    if method == 'GET' and GET_SIDE_EFFECT.search(path):
        return 'GET that changes state (connect/activate/token): never automate'
    return None


CONFIRM = [
    (r'^/integration/(payment|sunbit|affirm|shared_payment)|^/customer_credit|^/cash_drawer/:\w+/(transaction|session)|^/order_shared/:\w+/payment', 'write', 'moves money (charge, refund, credit, cash drawer)'),
    (r'^/integration/(partstech|nexpart|repairlink|turn14)/(order|place_order|purchase_order)$', 'POST', 'places a real order with a parts vendor'),
    (r'^/message|^/order_shared/:\w+/message|^/scheduled_message|/email$|^/statement/:\w+/message|^/location_review_request|^/sms_opt_in_outreach_blast$|campaign/test$|^/report/scheduled_job/test', 'POST|PUT', 'sends or schedules a message to customers or staff'),
    (r'campaign', 'POST|PUT|PATCH', 'changes customer marketing'),
    (r'^/integration/quickbooks_online/.*(sync|import|link)|^/integration/backoffice/.*sync|/canned_service_ref/refresh', 'POST', 'writes to the accounting system'),
    (r'.', 'DELETE', 'deletes a record'),
    (r'/delete$', 'PATCH', 'soft-deletes a record'),
    (r'/(lock|unlock)$', 'POST', 'locks or unlocks a paid invoice'),
    (r'demo_request$|/demo/request$', 'POST', 'asks Shopmonkey sales for a demo'),
    (r'^/integration/(billing/stripe/\w*proration_preview|payment/terminal/order_preview)$', 'POST', 'price preview for a plan or reader purchase'),
]


def confirm_reason(method, path):
    for rx, cond, reason in CONFIRM:
        if not re.search(rx, path):
            continue
        if cond == 'write' and method in ('POST', 'PUT', 'PATCH', 'DELETE'):
            return reason
        if cond != 'write' and method in cond.split('|'):
            return reason
    return None


def words(s):
    s = re.sub(r'([a-z0-9])([A-Z])', r'\1 \2', s)
    s = s.replace('_', ' ').replace('-', ' ')
    return re.sub(r'\s+', ' ', s).strip().lower()


CREATE_PURPOSE = {
    'createGetEntities': 'list {e}', 'createGetEntitiesById': 'list {e} by ids', 'createGetEntityById': 'get one {e}',
    'createCreateEntity': 'create {e}', 'createUpdateEntity': 'update {e}', 'createDeleteEntity': 'delete {e}',
    'createGetEntitiesSearch': 'search {e}', 'createSoftDeleteEntity': 'soft-delete {e}',
    'createSoftUndeleteEntity': 'restore a deleted {e}', 'createGetDeletedByUsers': 'users who deleted {e} records (filter list)',
}


def entity_words(path):
    segs = [x for x in path.split('/') if x and not x.startswith(':') and x not in ('delete', 'undelete', 'search', 'deleted', 'user')]
    return words(' '.join(segs[:3])) if segs else 'record'


def purpose_of(method, path, names):
    for n in sorted(names):
        mm = re.search(r'/(create\w+)$', n)
        if mm and mm.group(1) in CREATE_PURPOSE:
            return CREATE_PURPOSE[mm.group(1)].format(e=entity_words(path))
    res = entity_words(path)
    # shortest name first, ties by name: a set's order changes from run to run (string hash seed)
    for n in sorted(names, key=lambda n: (len(n), n)):
        if n.startswith('export: '):
            return 'export ' + n[8:] + ' (file download)'
        if '/' in n:
            slice_, act = n.split('/', 1)
        else:
            slice_, act = '', n
        if act.startswith(':') or act.startswith('{') or '$' in act:
            continue
        act = re.sub(r'\{[^}]*\}', 'item', act)
        w = words(act)
        if not w or w in ('item', 'company', 'user'):
            continue
        if len(w.split()) <= 2 or w == words(slice_):
            return w + ' (' + res + ')'
        return w
    verb = {'GET': 'read', 'POST': 'create/run', 'PUT': 'update', 'PATCH': 'change', 'DELETE': 'delete', '?': 'call'}[method]
    return verb + ' ' + words(' '.join(x for x in path.split('/') if x and not x.startswith(':')))


# ---------------------------------------------------------------- build entries
entries = []
for (m, sh), g in merged.items():
    variants = g['variants']
    def score(p):
        generic = len(re.findall(r':\w*Id\d|:id\d|Id2', p))
        return (generic, -variants[p], len(p))
    path = sorted(variants, key=score)[0]
    doc = L.doc_match(m, path)
    if doc:
        # take the documented placeholder names where both sides are placeholders
        ap, dp = [x for x in path.split('/') if x], [x for x in doc.split('/') if x]
        path = '/' + '/'.join((d.rstrip('?') if (a.startswith(':') and d.startswith(':')) else a) for a, d in zip(ap, dp))
    names = sorted(clean_name(n) for n in g['names'])
    certainty = thunk_certainty(g)
    derivs = sorted({deriv_kind(d) for d in g['derivations']})
    body = sorted(b for b in g['body_fields'] if not b.startswith('<'))
    body_note = sorted(b for b in g['body_fields'] if b.startswith('<'))
    notes = sorted(n for n in g['notes'] if n)
    flags = sorted(g['flags'])
    web = L.web_match(m, path)
    entries.append({
        'method': m, 'path': path, 'derived_from': derivs, 'certainty': certainty,
        'names': names, 'chunks': sorted(g['files']), 'body_fields': body,
        **({'body_from': body_note} if body_note else {}),
        'documented': bool(doc), **({'documented_as': m + ' ' + doc} if doc else {}), 'webapp_in_mcp': web,
        'area': area_of(path), 'purpose': purpose_of(m, path, g['names']),
        'reads_without_id': m == 'GET' and ':' not in path,
        **({'never_automate': never_reason(m, path)} if never_reason(m, path) else {}),
        **({'confirm_first': confirm_reason(m, path)} if confirm_reason(m, path) and not never_reason(m, path) else {}),
        **({'notes': notes} if notes else {}), **({'flags': flags} if flags else {}),
        'templates': sorted(g['raw_templates'])[:4],
    })

for sh, e in literal_only.items():
    p = e['path']
    entries.append({
        'method': '?', 'path': p, 'derived_from': ['literal path only'], 'certainty': 'low', 'names': [],
        'chunks': sorted(e['files']), 'body_fields': [], 'documented': False,
        'documented_with_any_method': any(L.doc_match(mm, p) for mm in ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
        'webapp_in_mcp': False, 'area': area_of(p), 'purpose': 'path literal; caller not traced',
        'reads_without_id': False,
        **({'never_automate': never_reason('?', p)} if never_reason('?', p) else {}),
        'contexts': e['contexts'],
    })

entries.sort(key=lambda e: (e['path'], ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', '?'].index(e['method'])))

dead_list = [{'method': v['method'], 'path': v['path'], 'names': sorted(clean_name(n) for n in v['names']),
              'chunks': sorted(v['files']), 'documented': bool(L.doc_match(v['method'], v['path'])),
              'webapp_in_mcp': L.web_match(v['method'], v['path']),
              'reason': 'thunk created by a slice factory but never dispatched or exported (tree-shaking leftover)'}
             for v in dead_shapes.values()]
dead_list.sort(key=lambda e: e['path'])
dead_w = [{'name': clean_name(u['name']), 'methods': u.get('methods'), 'chunks': u['files'],
           'reason': 'n.w thunk declared but never called: no path in code'}
          for u in raw['unresolved'] if u['what'].startswith('w thunk declared')]
unres = [u for u in L.unres]


READ_POST = re.compile(r'/search$|/search_replacement$|^/report/|preview|availability_search|/estimate|calculated_pricing|name_availability|email_availability|sku_exists|audience(_size)?$|hydrate|validation|/validate$|/stats$|/all$|/execute$|eligible_recipient_list|by_preset|_option$|/export(/async)?$|/pdf(/async)?$|/dashboard$|/chart$')
for e in entries:
    if e['method'] == 'POST' and READ_POST.search(e['path']):
        e['post_used_as_read'] = True
    if e['method'] == 'GET' and GET_SIDE_EFFECT.search(e['path']):
        e['get_with_side_effect'] = True

real = [e for e in entries if e['method'] != '?']
app_only = [e for e in real if not e['documented']]
ao_get = [e for e in app_only if e['method'] == 'GET']
ao_write = [e for e in app_only if e['method'] != 'GET']
counts = {
    'app_routes_with_method': len(real),
    'literal_only_paths_method_unknown': len(entries) - len(real),
    'documented': sum(e['documented'] for e in real),
    'documented_catalog_routes_covered': len({e['documented_as'] for e in real if e.get('documented_as')}),
    'catalog_routes_total': L.raw and len(L.catalog),
    'app_only': len(app_only),
    'app_only_GET': len(ao_get),
    'app_only_write': len(ao_write),
    'app_only_write_POST_used_as_read': sum(1 for e in ao_write if e.get('post_used_as_read')),
    'app_only_by_method': dict(Counter(e['method'] for e in app_only)),
    'webapp_in_mcp': sum(e['webapp_in_mcp'] for e in real),
    'certainty': dict(Counter(e['certainty'] for e in entries)),
    'never_automate': sum(1 for e in real if e.get('never_automate')),
    'confirm_first': sum(1 for e in real if e.get('confirm_first')),
    'not_callable_slice_thunks': len(dead_list),
    'thunks_never_called': len(dead_w),
    'unresolved_call_sites': len(unres),
}

json.dump({
    'meta': {
        'build': BUILD, 'read_on': READ_ON,
        'method': 'static read of the JS chunks with python -I (the bundle was never executed): Turbopack modules split, '
                  'imports/exports followed across modules, slice factories (786041.U/.t/.o), thunks (269578.w), '
                  'direct fetch (244793.U), URL builder (244793.y), table-export and download-hook configs, and any leftover /v3 literal',
        'path_form': 'no /v3 prefix; placeholders :name (documented routes use the catalog placeholder names)',
        'counts': counts,
        'certainty': {
            'high': 'method stated in code (thunk method argument, fetch method option, export config, or the helper default GET)',
            'medium': 'method from a slice factory (createGetEntities, createUpdateEntity, ...) or a helper default where the body is a variable',
            'low': 'path only: method unknown'},
        'documented': 'true when routes.generated.ts has the same method and shape (placeholders ignored; a documented placeholder such as :action matches any segment, and an optional trailing :param? may be absent)',
        'fields': {
            'derived_from': 'slice factory (create...), thunk, slice thunk with path override, direct fetch, URL builder, table export config, download hook config, image URL, literal path only',
            'names': 'slice or thunk action name ({x} = value from the caller)',
            'body_fields': 'top-level keys of a literal request body seen in code ("...x" = spread)',
            'never_automate': 'hard stop for an agent', 'confirm_first': 'only with a human yes (money, deletes, sends, vendor orders, accounting writes)',
            'reads_without_id': 'GET with no path placeholder (safe to probe first unless never_automate/get_with_side_effect)',
        },
        'out_of_scope': '/v1 calls to the embedded accounting provider and a parts catalog, Algolia search, websocket/NATS sync and the file-upload channel are not /v3 routes',
    },
    'routes': entries,
    'not_callable': {'slice_thunks_never_dispatched': dead_list, 'thunks_never_called': dead_w},
    'unresolved_call_sites': unres,
}, open(os.path.join(OUT, 'routes.json'), 'w'), indent=1)

# ---------------------------------------------------------------- probe plan
DOC_LISTS = {}
for cm, cp in L.catalog:
    if (cm == 'GET' and ':' not in cp) or (cm == 'POST' and cp.endswith('/search') and ':' not in cp):
        DOC_LISTS.setdefault(cp.rsplit('/search', 1)[0] if cp.endswith('/search') else cp, []).append(f'{cm} {cp}')
APP_LISTS = {}
for e in real:
    if ':' in e['path'] or e.get('never_automate') or e['documented']:
        continue
    if e['method'] == 'GET' or (e['method'] == 'POST' and e['path'].endswith('/search')):
        base = e['path'][:-7] if e['path'].endswith('/search') else e['path']
        APP_LISTS.setdefault(base, []).append(f"{e['method']} {e['path']}")
SPECIAL = {
    'publicId': ['GET /order/:id (field publicId)'],
    'hqId': ['POST /customer/hq/search or POST /vehicle/hq/search (app-only, HQ accounts only)'],
    'locationId': ['GET /user/me (current location)'],
    'userId': ['GET /user/me', 'GET /user'],
    'customerId': ['POST /customer/search'],
    'orderId': ['GET /order'],
    'vehicleId': ['GET /customer/:id/vehicle', 'GET /order (field vehicleId)'],
    'makeId': ['GET /vehicle/makes/:region/:vehicleGroup (app-only)'],
    'modelId': ['GET /vehicle/models/:region/:vehicleGroup/:makeId (app-only)'],
    'region': ['literal: US, CA or All'], 'vehicleGroup': ['literal: All (or a vehicle group)'], 'year': ['literal: a model year'],
    'carId': ['GET /integration/alldata/car (app-only)'],
}
RES_ALIAS = {'location': ['GET /user/me (locationId)'], 'company': ['GET /user/me (companyId)'],
             'order_shared': ['GET /order/:id (field publicId)'], 'shared_appointment': ['public appointment link id (not readable from the API)'],
             'customer/hq': ['POST /customer/hq/search (app-only)'], 'vehicle/hq': ['POST /vehicle/hq/search (app-only)'],
             'vehicle': ['GET /customer/:id/vehicle', 'GET /order (field vehicleId)'], 'customer': ['POST /customer/search'],
             'integration/payment': ['POST /integration/payment/search'], 'email': ['POST /customer/search (customer emails[].id)'],
             'integration/phone': ['GET /user/me (locationId)'], 'location_config': ['GET /user/me (locationId)'],
             'internal/app/config': ['GET /user/me (locationId)'], 'blob': ['a file id from an order or inspection'],
             'statement': ['POST /statement/search'], 'timesheet/summary': ['GET /order'], 'tax_config/order': ['GET /order'],
             'purchase_order/hq': ['POST /purchase_order/search (HQ account)'],
             'quickbooks_online/ref/canned_service_fee': ['GET /canned_service/:id (fees[].id)'],
             'quickbooks_online/ref/canned_service_labor': ['GET /canned_service/:id (labors[].id)'],
             'quickbooks_online/ref/canned_service_part': ['GET /canned_service/:id (parts[].id)'],
             'quickbooks_online/ref/canned_service_subcontract': ['GET /canned_service/:id (subcontracts[].id)'],
             'quickbooks_online/ref/canned_service_tire': ['GET /canned_service/:id (tires[].id)'],
             'quickbooks_online/ref/fee': ['GET /order/:orderId/service (fees[].id)'], 'quickbooks_online/ref/labor': ['GET /order/:orderId/service (labors[].id)'],
             'quickbooks_online/ref/part': ['GET /order/:orderId/service (parts[].id)'], 'quickbooks_online/ref/tire': ['GET /order/:orderId/service (tires[].id)'],
             'quickbooks_online/ref/subcontract': ['GET /order/:orderId/service (subcontracts[].id)'],
             'quickbooks_online/ref/payout': ['POST /report/payment/payout (app-only, read via POST)'],
             'quickbooks_online/department': ['GET /integration/quickbooks_online/department/async (app-only)'],
             'payment/payout': ['POST /report/payment/payout (app-only, read via POST)'],
             'billing': ['GET /user/me (companyId)'], 'billing/stripe/credit': ['GET /integration/billing/payment/subscription (app-only)'],
             'webhook/logs': ['GET /webhook (app-only)'], 'message_template/default': ['GET /message_template (template type)'],
             'integration/phone/search_available': ['an area code (not an id)'], 'integration/phone/settings': ['GET /user/me (locationId)'],
             'report/view_user_preset': ['POST /report/view_user_preset/all (app-only, read via POST)'],
             'heavy_duty/parts': ['GET /integration/motor/heavy_duty/search_parts/async (app-only)']}


def id_sources(path):
    segs_ = [x for x in path.split('/') if x]
    out = []
    for i, sg in enumerate(segs_):
        if not sg.startswith(':'):
            continue
        name = sg[1:]
        prefix = '/' + '/'.join(segs_[:i])
        lit_prefix = '/'.join(x for x in segs_[:i] if not x.startswith(':'))
        src = None
        if any(not x.startswith(':') for x in segs_[:i]) and any(x.startswith(':') for x in segs_[:i]):
            # nested: the parent's sub-list
            parent = [f"{r['method']} {r['path']}" for r in real if r['method'] in ('GET',) and r['path'] == prefix]
            if parent:
                src = parent
        if not src and name in SPECIAL:
            src = SPECIAL[name]
        if not src:
            lits = [x for x in segs_[:i] if not x.startswith(':')]
            cands = [lit_prefix] + ['/'.join(lits[-j:]) for j in (3, 2, 1) if len(lits) >= j]
            for k in sorted(set(cands), key=lambda k: (-len(k), k)):
                if k in RES_ALIAS:
                    src = RES_ALIAS[k]
                    break
                if '/' + k in DOC_LISTS:
                    src = DOC_LISTS['/' + k]
                    break
                if '/' + k in APP_LISTS:
                    src = [x + ' (app-only, probe first)' for x in APP_LISTS['/' + k]]
                    break
        out.append({'param': sg, 'source': src or ['unknown: find the id in a related record']})
    return out


probe_get = [e for e in ao_get if not e.get('never_automate') and not e.get('get_with_side_effect')]
skipped = [e for e in ao_get if e.get('never_automate') or e.get('get_with_side_effect')]
DOWNLOAD = ('URL builder (browser link/download)', 'download hook config (url)', 'image URL (logoURL)', 'table export config (downloadAPIPath)')


def is_download(e):
    return all(d in DOWNLOAD for d in e['derived_from'])


def is_public(e):
    return e['path'].startswith(('/order_shared', '/shared_appointment', '/shared/')) or any('public request' in n for n in e.get('notes', []))


steps = []
n = 0
groups = [
    ('1. no-id reads (JSON)', [e for e in probe_get if ':' not in e['path'] and not is_download(e)]),
    ('2. by-id reads whose id comes from a documented route', []),
    ('3. by-id reads whose id comes from an app-only route or a nested list', []),
    ('4. customer-facing public reads (need an order publicId or appointment link)', []),
    ('5. downloads and images (file responses, read last)', []),
]
for e in probe_get:
    if ':' not in e['path'] and not is_download(e):
        continue
    if is_download(e):
        groups[4][1].append(e)
        continue
    if is_public(e):
        groups[3][1].append(e)
        continue
    srcs = id_sources(e['path'])
    documented_src = all(any(('app-only' not in s and 'unknown' not in s) for s in x['source']) for x in srcs)
    (groups[1] if documented_src else groups[2])[1].append(e)
plan = []
for title, items in groups:
    items.sort(key=lambda e: (e['area'], e['path']))
    for e in items:
        n += 1
        row = {'order': n, 'group': title, 'method': 'GET', 'path': e['path'], 'area': e['area'], 'purpose': e['purpose'],
               'certainty': e['certainty'], 'names': e['names'][:3]}
        if ':' in e['path']:
            row['id_sources'] = id_sources(e['path'])
        if is_public(e):
            row['note'] = 'public endpoint: no auth token; use the order publicId'
        if is_download(e):
            row['note'] = 'returns a file or image; check status and content-type only'
        plan.append(row)
json.dump({
    'meta': {'build': BUILD, 'what': 'app-only GET routes to probe live through the MCP, in order',
             'excluded': [{'path': e['path'], 'why': e.get('never_automate') or 'GET that changes state'} for e in skipped],
             'rules': ['read-only GETs only; never send a body', 'stop at the first 401/403 on a whole area and record it',
                       'record status, top-level keys and one sample id per route; do not store customer data',
                       'use ids from earlier steps or the documented list routes named in id_sources']},
    'count': len(plan),
    'groups': {t: len(i) for t, i in groups},
    'probes': plan,
}, open(os.path.join(OUT, 'probe-plan.json'), 'w'), indent=1)

# ---------------------------------------------------------------- summary.md
AREAS = ['settings', 'auth', 'billing', 'accounting', 'payments', 'reports', 'purchasing', 'inventory', 'messaging/CRM',
         'marketing', 'integrations', 'AI assistant', 'HQ/multi-shop', 'other']
by_area = defaultdict(list)
for e in app_only:
    by_area[e['area']].append(e)
lit = [e for e in entries if e['method'] == '?']


def tags(e):
    t = []
    if e.get('reads_without_id') and not e.get('never_automate') and not e.get('get_with_side_effect'):
        t.append('no-id read')
    if e.get('post_used_as_read'):
        t.append('read via POST')
    if e.get('never_automate'):
        t.append('**NEVER**')
    elif e.get('get_with_side_effect'):
        t.append('**NEVER** (GET changes state)')
    elif e.get('confirm_first'):
        t.append('confirm first')
    if e['webapp_in_mcp']:
        t.append('in MCP')
    if e['certainty'] != 'high':
        t.append(e['certainty'])
    return ', '.join(t)


L_ = []
w = L_.append
w('# Shopmonkey web app: /v3 API route census')
w('')
w(f'Build {BUILD}, read {READ_ON}. Static read of the JS chunks with python -I; the bundle was never run. '
  'Paths drop the /v3 prefix. Full data: routes.json; live probe order: probe-plan.json.')
w('')
w('## Totals')
w('')
w('| | Routes |')
w('|---|---:|')
w(f"| All app routes (unique method + path template) | {counts['app_routes_with_method']} |")
w(f"| Documented (match routes.generated.ts) | {counts['documented']} (cover {counts['documented_catalog_routes_covered']} of {len(L.catalog)} catalog routes) |")
w(f"| App-only | {counts['app_only']} |")
w(f"| App-only GET | {counts['app_only_GET']} |")
w(f"| App-only write (POST/PUT/PATCH/DELETE) | {counts['app_only_write']} ({counts['app_only_write_POST_used_as_read']} of them are POSTs used as reads: search, reports, previews, exports) |")
w(f"| Path literal only, method unknown | {counts['literal_only_paths_method_unknown']} |")
dead_web = [f"{d['method']} {d['path']}" for d in dead_list if d['webapp_in_mcp']]
w(f"| Already in the MCP as web-app routes | {counts['webapp_in_mcp']} of 4" + (f" (the 4th, `{dead_web[0]}`, exists in this build only as a slice thunk that is never dispatched; the MCP checked it live)" if dead_web else '') + " |")
w('')
w(f"App-only by method: " + ', '.join(f'{k} {v}' for k, v in sorted(counts['app_only_by_method'].items())) + '.')
w(f"Certainty (all routes): high {counts['certainty'].get('high', 0)}, medium {counts['certainty'].get('medium', 0)}, low {counts['certainty'].get('low', 0)}. "
  'High = method written in the code; medium = method implied by a slice factory (createGetEntities = GET list, createUpdateEntity = PUT /:id, ...); low = path only.')
w(f"Not counted: {counts['not_callable_slice_thunks']} slice thunks the code creates but never dispatches or exports, "
  f"{counts['thunks_never_called']} thunks declared but never called (no path), {counts["unresolved_call_sites"]} call sites inside the generic helpers themselves (slice factory, download helper), whose paths come from their callers and are counted there.")
w(f"Documented routes the app never calls: {len(L.catalog) - counts['documented_catalog_routes_covered']} (listed at the end).")
w('')
w('Order and canned-service item routes are built by factories called with fee, labor, part, subcontract and tire; '
  'they are expanded to those five types. Inventory batch routes are built for inventory_part and inventory_tire.')
w('')
w('Tags: **no-id read** = GET with no placeholder, safe to probe first; **read via POST** = POST that only reads; '
  '**NEVER** = an agent must never call it; **confirm first** = only after a human yes (money, deletes, messages, vendor orders, accounting writes); '
  '**in MCP** = already in webapp-routes.ts; medium/low = certainty below high.')
w('')
w('## App-only routes by area')
for area in AREAS:
    es = sorted(by_area.get(area, []), key=lambda e: (e['path'], ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].index(e['method'])))
    if not es:
        continue
    ng = sum(e['method'] == 'GET' for e in es)
    w('')
    label = {'other': 'other: orders, appointments, inspections, vehicles, audit and customer-facing pages'}.get(area, area)
    w(f'### {label} ({len(es)}: {ng} GET, {len(es) - ng} write)')
    w('')
    w('| Method | Path | Purpose | Tags |')
    w('|---|---|---|---|')
    for e in es:
        w(f"| {e['method']} | `{e['path']}` | {e['purpose']} | {tags(e)} |")
w('')
w('## Reads that need no record id (probe these first)')
w('')
safe = [e for e in ao_get if e.get('reads_without_id') and not e.get('never_automate') and not e.get('get_with_side_effect')]
w(f'{len(safe)} app-only GETs with no placeholder. Probe-plan group 1 holds the JSON ones; downloads and images go last.')
w('')
for e in sorted(safe, key=lambda e: (AREAS.index(e['area']), e['path'])):
    w(f"- `GET {e['path']}` ({e['area']}): {e['purpose']}")
w('')
w('## Never automate')
w('')
never = sorted([e for e in real if e.get('never_automate') or e.get('get_with_side_effect')], key=lambda e: (e.get('never_automate') or 'GET', e['path']))
w(f'{len(never)} routes (documented and app-only). An agent must not call these; they stay with a person in the Shopmonkey app.')
w('')
by_reason = defaultdict(list)
for e in never:
    by_reason[e.get('never_automate') or 'GET that changes state (connect/activate/token): never automate'].append(e)
for reason, es in sorted(by_reason.items()):
    w(f'**{reason[0].upper() + reason[1:]}** ({len(es)})')
    w('')
    w(', '.join(f"`{e['method']} {e['path']}`" for e in es))
    w('')
w('## Confirm first (not banned, but only with a human yes)')
w('')
conf = [e for e in app_only if e.get('confirm_first')]
cr = Counter(e['confirm_first'] for e in conf)
w(f'{len(conf)} app-only routes: ' + '; '.join(f'{k} ({v})' for k, v in cr.most_common()) + '.')
w('')
if lit:
    w('## Path literals with no traced caller')
    w('')
    for e in lit:
        w(f"- `{e['path']}`: " + ('documented with some method' if e.get('documented_with_any_method') else 'not documented') + '; ' + (e['contexts'][0][-160:].replace('|', '/').replace('`', "'") if e.get('contexts') else ''))
    w('')
w('## Documented routes the app never calls')
w('')
used = {e['documented_as'] for e in real if e.get('documented_as')}
miss = [f'{m} {p}' for m, p in L.catalog if f'{m} {p}' not in used]
w(', '.join(f'`{x}`' for x in miss))
w('')
w('## Out of scope')
w('')
w('- /v1 calls to the embedded bookkeeping provider (accounting pages) and to a parts catalog: third-party APIs, not Shopmonkey /v3.')
w('- Algolia search, the websocket/NATS sync channel and the chunked file-upload channel.')
w('- Next.js routes under /api (e.g. /api/auth/*) and /status/health.')
w('')
open(os.path.join(OUT, 'summary.md'), 'w').write('\n'.join(L_) + '\n')

print(json.dumps(counts, indent=1))
print('probe plan', len(plan), {t: len(i) for t, i in groups}, 'excluded', len(skipped))
