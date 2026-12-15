"""Build the route table from raw.json (analyzer output). Read-only on inputs.
Usage: python3 -I build.py raw.json routes.generated.ts webapp-routes.ts out_dir"""
import json
import os
import re
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
RAW, CAT, WEB, OUTDIR = sys.argv[1:5]
APPJS_DIR = sys.argv[5] if len(sys.argv) > 5 else None
raw = json.load(open(RAW))

# ---------------- catalog
cat_src = open(CAT).read()
catalog = []
for m in re.finditer(r'"id": "([A-Z]+) ([^"]+)",\s*"method": "([A-Z]+)",\s*"path": "([^"]+)"', cat_src):
    catalog.append((m.group(3), m.group(4)))
web_src = open(WEB).read()
webapp = [(m.group(1), m.group(2)) for m in re.finditer(r"method: '([A-Z]+)', path: '([^']+)'", web_src)]


def segs(p):
    return [s for s in p.split('/') if s]


def matches(app_method, app_path, cm, cp):
    if app_method != cm:
        return False
    a, c = segs(app_path), segs(cp)
    if c and c[-1].endswith('?') and len(a) == len(c) - 1:
        c = c[:-1]
    if len(a) != len(c):
        return False
    for x, y in zip(a, c):
        if y.startswith(':'):
            if x.startswith(':'):
                continue
            if y == ':action' and x in ('delete', 'undelete'):
                continue      # documented enum for :action
            return False
        if x.startswith(':'):
            return False
        if x != y:
            return False
    return True


def doc_match(method, path):
    exact = [cp for cm, cp in catalog if matches(method, path, cm, cp)]
    if not exact:
        return None
    # prefer the most literal match
    exact.sort(key=lambda cp: sum(1 for s in segs(cp) if s.startswith(':')))
    return exact[0]


def web_match(method, path):
    return any(matches(method, path, cm, cp) for cm, cp in webapp)


# ---------------- finalize (same logic as analyzer, kept here so build is self-contained)
def finalize(variant):
    toks = []
    for k, v in variant:
        if k == 'lit' and not v:
            continue
        if k == 'lit' and toks and toks[-1][0] == 'lit':
            toks[-1] = ('lit', toks[-1][1] + v)
        else:
            toks.append((k, v))
    flags = []
    out = []
    for k, v in toks:
        if k == 'lit' and '?' in v:
            out.append(('lit', v.split('?', 1)[0]))
            flags.append('query')
            break
        out.append((k, v))
    toks = out
    if toks and toks[0][0] == 'lit' and toks[0][1].startswith('v3/'):
        toks[0] = ('lit', '/' + toks[0][1])
        flags.append('no-leading-slash')
    if not toks or toks[0][0] != 'lit' or not toks[0][1].startswith('/v3'):
        return None, ['unresolved-prefix'], []
    s = ''
    phs = []
    for k, v in toks:
        if k == 'lit':
            s += v
        else:
            s += '\x00%d\x00' % len(phs)
            phs.append(v)
    s = s[3:]
    if s and not s.startswith('/'):
        return None, ['not-v3'], phs
    parts = s.split('/')[1:] if s else []
    if parts and parts[-1] == '':
        flags.append('trailing-slash')
    out = []
    names = []
    prev = None
    for seg in parts:
        if seg == '':
            continue
        if '\x00' in seg:
            pieces = re.split(r'\x00(\d+)\x00', seg)
            lit = ''.join(pieces[0::2])
            exprs = [phs[int(i)] for i in pieces[1::2]]
            if lit == '':
                ex = exprs[0]
                key = None
                if '#' in ex:
                    key = ex.split('#', 1)[1]
                else:
                    mm = re.search(r'\.([A-Za-z_$][\w$]*)\s*$', ex.replace('?', ''))
                    if mm:
                        key = mm.group(1)
                KEYS_OK = {'region', 'vehicleGroup', 'year', 'provider', 'type', 'sku', 'entity', 'entityType', 'status',
                           'format', 'action', 'code', 'vin', 'plate', 'period', 'contentType', 'publicId', 'token', 'name'}
                if key and key != 'id' and (key in KEYS_OK or key.endswith('Id')):
                    hint = ':' + key
                elif not names:
                    hint = ':id'
                else:
                    base = (prev or 'item')
                    if base.endswith('s') and not base.endswith('ss'):
                        base = base[:-1]
                    bp = base.split('_')
                    hint = ':' + bp[0] + ''.join(x.title() for x in bp[1:]) + 'Id'
                while hint in names:
                    hint = hint + '2'
                names.append(hint)
                out.append(hint)
                if len(exprs) > 1:
                    flags.append('several values in one segment: ' + ' + '.join(exprs))
            else:
                # literal glued to a value: keep the literal, mark the value
                shown = re.sub(r'\x00(\d+)\x00', lambda m: '{' + phs[int(m.group(1))] + '}', seg)
                flags.append('value glued to segment: ' + shown)
                out.append(re.sub(r'\x00\d+\x00', '', seg) or ':dyn')
                prev = lit
        else:
            out.append(seg)
            prev = seg
    return '/' + '/'.join(out), flags, phs


TYPES = ['fee', 'labor', 'part', 'subcontract', 'tire']
ITEM_NOTE = 'item type comes from a factory argument; expanded to fee|labor|part|subcontract|tire (the set the documented item routes use)'
RULES = [
    (r'^cannedService/create-', 'POST', None, ['/canned_service/:id/' + t for t in TYPES], ITEM_NOTE),
    (r'^cannedService/(update|delete)-|^cannedServiceItem/update-', None, None, ['/canned_service/:id/' + t + '/:itemId' for t in TYPES], ITEM_NOTE),
    (r'^cannedServiceTemplate/create-\$', 'POST', None, ['/canned_service/template/' + t for t in TYPES], ITEM_NOTE),
    (r'^cannedServiceTemplate/(update|delete)-\$|^cannedServiceTemplateItem/update-', None, None, ['/canned_service/template/' + t + '/:id' for t in TYPES], ITEM_NOTE),
    (r'^\$\{e[^}]*\}/(create|recreate)-', 'POST', None, ['/order/:orderId/service/:serviceId/' + t for t in TYPES], ITEM_NOTE),
    (r'^\$\{e[^}]*\}/(update|delete)-', None, None, ['/order/:orderId/service/:serviceId/' + t + '/:id' for t in TYPES], ITEM_NOTE),
    (r'^serviceItem/update-serviceItem$|^$', 'PUT', r'^/order/:id/service/:serviceId/[^/]+/[^/]+$', ['/order/:orderId/service/:serviceId/' + t + '/:id' for t in TYPES], ITEM_NOTE + ' (serviceItem/update-serviceItem)'),
    (r'^inventoryBatch/get(Part|Tire)Batches$', None, None, None, 'batch'),
    (r'^inventoryBatch/(update|delete)(Part|Tire)Batch$', None, None, None, 'batch'),
    (r'^inventoryBatch/createManual(Part|Tire)Batch$', None, None, None, 'batch'),
    (r'^inventoryBatch/consume(Part|Tire)$', None, None, None, 'batch'),
]


def apply_rules(name, method, path):
    nm = name or ''
    for rx, m, prx, paths, note in RULES:
        if not re.search(rx, nm):
            continue
        if m and m != method:
            continue
        if prx and not re.search(prx, path):
            continue
        if note == 'batch':
            kind = 'inventory_tire' if 'Tire' in nm else 'inventory_part'
            if 'consume' in nm:
                return ['/' + kind + '/:id/consumption'], 'entity from the caller: inventory_part or inventory_tire'
            if re.search(r'(update|delete)', nm):
                return ['/' + kind + '/:id/batch/:batchId'], 'entity from the caller: inventory_part or inventory_tire'
            return ['/' + kind + '/:id/batch'], 'entity from the caller: inventory_part or inventory_tire'
        return paths, note
    return None, None


routes = {}
unres = []
dead = {}
for c in raw['calls']:
    for v in c['variants']:
        path, flags, phs = finalize(v)
        if path is None:
            unres.append({'method': c['method'], 'derivation': c['derivation'], 'name': c['name'],
                          'files': c['files'], 'expr': (c['path_expr'] or '')[:200],
                          'resolved': ''.join(x if k == 'lit' else '${' + x + '}' for k, x in v)[:200],
                          'reason': flags[0]})
            continue
        rp, rnote = apply_rules(c['name'], c['method'], path)
        plist = rp if rp else [path]
        for path in plist:
          key = (c['method'], path)
          target = routes if c.get('live', True) else dead
          r = target.setdefault(key, {'method': c['method'], 'path': path, 'derivations': set(),
                                       'certainties': set(), 'names': set(), 'files': set(),
                                       'body_fields': set(), 'notes': set(), 'flags': set(),
                                       'sources': set(), 'raw_templates': set()})
          r['derivations'].add(c['derivation'])
          r['certainties'].add(c['certainty'])
          if c['name']:
              r['names'].add(c['name'])
          r['files'].update(c['files'])
          r['body_fields'].update(c['body_keys'])
          r['notes'].update(n for n in c['notes'] if n)
          r['flags'].update(flags)
          r['raw_templates'].add(''.join(x if k == 'lit' else '${' + x + '}' for k, x in v)[:200])
          if rnote:
              r['notes'].add(rnote)


# merge slice-thunk body keys collected from call sites
for tk, th in raw['thunks'].items():
    if th.get('kind') == 'slice' and th.get('body_keys'):
        for r in routes.values():
            if th['name'] in r['names']:
                r['body_fields'].update(th['body_keys'])

# drop dead entries that are also live
for k in list(dead):
    if k in routes:
        del dead[k]

