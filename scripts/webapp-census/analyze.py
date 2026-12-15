"""Static, read-only census of the /v3 API calls in the Shopmonkey web app bundle.
Usage: python3 -I analyze.py <js_dir> <out_json>
Never executes the bundle: it reads the text, splits Turbopack modules and follows
slice factories, thunk factories and direct fetch calls."""
import json
import os
import re
import sys
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from jsscan import (skip_balanced, skip_string, skip_template, parse_template, split_top,
                    parse_object, call_args, is_regex_start, skip_regex)

JS_DIR, OUT = sys.argv[1], sys.argv[2]

FACTORY_MOD = '786041'   # slice builder j (export U), search thunk b (t), update thunk S (o)
THUNK_MOD = '269578'     # w = (name, method='GET', opts) => createAsyncThunk
FETCH_MOD = '244793'     # U = fetch, y = getAPIURL, N = path + query string
IDENT = r'[A-Za-z_$][\w$]*'

NUM = r'\d+(?:e\d+)?'
MOD_START = re.compile(r'(?:(?<=\[)|(?<=[^"\w$],)|(?<=void 0,))((?:' + NUM + r',)*' + NUM + r'),([A-Za-z_$])=>\{(?="use strict"|[A-Za-z_$]\.[is]\()')


def nid(x):
    return str(int(float(x))) if 'e' in x else x

modules = {}      # primary id -> dict
id2prim = {}

for fn in sorted(os.listdir(JS_DIR)):
    if not fn.endswith('.js'):
        continue
    s = open(os.path.join(JS_DIR, fn), encoding='utf-8', errors='replace').read()
    starts = [(m.start(), m.end(), [nid(x) for x in m.group(1).split(',')], m.group(2)) for m in MOD_START.finditer(s)]
    for k, (st, en, ids, req) in enumerate(starts):
        end = starts[k + 1][0] if k + 1 < len(starts) else len(s)
        prim = ids[0]
        if prim in modules:
            modules[prim]['files'].add(fn)
            continue
        modules[prim] = {'id': prim, 'ids': ids, 'text': s[en - 1:end], 'files': {fn}, 'req': req}
        for i in ids:
            id2prim.setdefault(i, prim)

print('modules', len(modules), file=sys.stderr)

for m in modules.values():
    rq = re.escape(m['req'])
    IMPORT_RE = re.compile(r'(?<![\w$.])(' + IDENT + r')=' + rq + r'\.i\((' + NUM + r')\)')
    INLINE_IMPORT = re.compile(r'(?<![\w$.])' + rq + r'\.i\((' + NUM + r')\)\.')
    imp = {}
    inl = {}

    def _sub(mm):
        mid_ = nid(mm.group(1))
        inl['__i' + mid_] = mid_
        return '__i' + mid_ + '.'
    m['text'] = INLINE_IMPORT.sub(_sub, m['text'])
    for mm in IMPORT_RE.finditer(m['text']):
        imp[mm.group(1)] = nid(mm.group(2))
    imp.update(inl)
    m['imports'] = imp

# exports: (module id, name) -> (prim, expr, pos)
exports = {}
for m in modules.values():
    t = m['text']
    ES_RE = re.compile(r'(?<![\w$.])' + re.escape(m['req']) + r'\.s\(\[')
    for mm in ES_RE.finditer(t):
        ob = mm.end() - 1
        e = skip_balanced(t, ob)
        arr = t[ob + 1:e - 1]
        rest = t[e:e + 20]
        mid = re.match(r',(' + NUM + r')\)', rest)
        target = nid(mid.group(1)) if mid else m['ids'][0]
        items = split_top(arr)
        i = 0
        while i < len(items):
            name = items[i].strip()
            if not (name.startswith('"') and name.endswith('"')):
                i += 1
                continue
            name = name[1:-1]
            if i + 1 < len(items) and items[i + 1].strip() == '0' and i + 2 < len(items):
                expr = items[i + 2].strip()
                i += 3
            elif i + 1 < len(items) and items[i + 1].strip().startswith('()=>'):
                expr = items[i + 1].strip()[4:]
                i += 2
            else:
                i += 1
                continue
            exports[(target, name)] = (m['id'], expr, ob)


def rhs_extent(t, i):
    """From i (just after '='), return end of the assigned expression."""
    n = len(t)
    j = i
    while j < n:
        c = t[j]
        if c == '"' or c == "'":
            j = skip_string(t, j)
            continue
        if c == '`':
            j = skip_template(t, j)
            continue
        if c == '/' and j + 1 < n and t[j + 1] not in '/*' and is_regex_start(t, j):
            j = skip_regex(t, j)
            continue
        if c in '([{':
            j = skip_balanced(t, j)
            continue
        if c in ',;)]}':
            return j
        j += 1
    return n


_def_cache = {}


import bisect
_span_cache = {}


def string_spans(mod):
    if mod['id'] in _span_cache:
        return _span_cache[mod['id']]
    t = mod['text']
    starts, ends = [], []
    q = re.compile(r'["\'`/]')
    i = 0
    n = len(t)
    while True:
        mm = q.search(t, i)
        if not mm:
            break
        j = mm.start()
        c = t[j]
        if c == '/':
            if j + 1 < n and t[j + 1] not in '/*' and is_regex_start(t, j):
                i = skip_regex(t, j)
            else:
                i = j + 1
            continue
        e = skip_template(t, j) if c == '`' else skip_string(t, j)
        starts.append(j)
        ends.append(e)
        i = e
    _span_cache[mod['id']] = (starts, ends)
    return starts, ends


def in_string(mod, pos):
    starts, ends = string_spans(mod)
    k = bisect.bisect_right(starts, pos) - 1
    return k >= 0 and pos < ends[k]


def local_defs(mod, name):
    key = (mod['id'], name)
    if key in _def_cache:
        return _def_cache[key]
    t = mod['text']
    out = []
    for mm in re.finditer(r'(?<![\w$.])' + re.escape(name) + r'=(?![=>])', t):
        if in_string(mod, mm.start()):
            continue
        # skip object keys / default params inside destructuring: accept anyway, filtered by caller
        st = mm.end()
        en = rhs_extent(t, st)
        out.append((mm.start(), t[st:en]))
    _def_cache[key] = out
    return out


def nearest_def(mod, name, pos):
    defs = local_defs(mod, name)
    if not defs:
        return None
    before = [d for d in defs if d[0] < pos]
    vis = [d for d in before if scope_end(mod, d[0]) >= pos]
    if vis:
        return vis[-1]
    if before:
        return before[-1]
    # hoisted module-level definitions used by functions defined earlier
    after = [d for d in defs if scope_end(mod, d[0]) >= len(mod['text'])]
    return after[0] if after else defs[0]


_scope_cache = {}


def scope_end(mod, pos, window=30000):
    """End of the innermost function body that contains pos (module end if none found)."""
    key = (mod['id'], pos)
    if key in _scope_cache:
        return _scope_cache[key]
    t = mod['text']
    lo = max(0, pos - window)
    res = len(t)
    for mm in reversed(list(ARROW_RE.finditer(t, lo, pos))):
        hend = mm.end()
        if mm.group(3) is not None:
            bend = skip_balanced(t, hend - 1)
        elif hend < len(t) and t[hend] == '{':
            bend = skip_balanced(t, hend)
        else:
            bend = rhs_extent(t, hend)
        if bend > pos:
            res = bend
            break
    _scope_cache[key] = res
    return res


def visible(mid, var, pos, registry_index):
    lst = registry_index.get((mid, var))
    if not lst:
        return None
    mod = modules[mid]
    best = None
    for p in lst:
        if p < pos and scope_end(mod, p) >= pos:
            if best is None or p > best:
                best = p
    return best


ARROW_RE = re.compile(r'(?:\(((?:[^()]|\([^()]*\))*)\)|(?<![\w$.])(' + IDENT + r'))=>|function\s*[\w$]*\(([^)]*)\)\s*\{')
KW = {'async', 'await', 'return', 'void', 'typeof', 'new', 'function', 'true', 'false', 'null', 'undefined'}


def param_names(ptext):
    names = set()
    for mm in re.finditer(r'(?<![\w$.])(' + IDENT + r')(?![\w$])', ptext):
        nxt = ptext[mm.end():mm.end() + 1]
        if nxt == ':':
            continue
        if mm.group(1) in KW:
            continue
        names.add(mm.group(1))
    return names


def is_param(mod, name, pos, window=20000):
    t = mod['text']
    lo = max(0, pos - window)
    seg = t[lo:pos]
    heads = list(ARROW_RE.finditer(seg))
    for mm in reversed(heads):
        ptext = mm.group(1) if mm.group(1) is not None else (mm.group(2) or mm.group(3) or '')
        if name not in param_names(ptext):
            continue
        hend = lo + mm.end()
        if mm.group(3) is not None:
            bstart = hend - 1
            bend = skip_balanced(t, bstart)
        else:
            if hend < len(t) and t[hend] == '{':
                bend = skip_balanced(t, hend)
            else:
                bend = rhs_extent(t, hend)
        if bend > pos:
            return lo + mm.end()
    return None


def param_key(mod, name, pos, window=20000):
    """If name is bound by an enclosing arrow's destructuring {key:name}, return key."""
    t = mod['text']
    lo = max(0, pos - window)
    seg = t[lo:pos]
    for mm in reversed(list(ARROW_RE.finditer(seg))):
        ptext = mm.group(1) if mm.group(1) is not None else (mm.group(2) or mm.group(3) or '')
        if name not in param_names(ptext):
            continue
        hend = lo + mm.end()
        if mm.group(3) is not None:
            bend = skip_balanced(t, hend - 1)
        elif hend < len(t) and t[hend] == '{':
            bend = skip_balanced(t, hend)
        else:
            bend = rhs_extent(t, hend)
        if bend > pos:
            km = re.search(r'([A-Za-z_$][\w$]*):' + re.escape(name) + r'(?=[,}=])', ptext)
            return km.group(1) if km else None
    return None


def strip_parens(x):
    x = x.strip()
    while x.startswith('(') and skip_balanced(x, 0) == len(x):
        x = x[1:-1].strip()
    return x


def find_top_ternary(x):
    """Return (q, c) indexes of a top-level ternary ? and its :, or None."""
    n = len(x)
    i = 0
    q = None
    nest = 0
    while i < n:
        ch = x[i]
        if ch in '"\'':
            i = skip_string(x, i)
            continue
        if ch == '`':
            i = skip_template(x, i)
            continue
        if ch in '([{':
            i = skip_balanced(x, i)
            continue
        if ch == '?':
            if i + 1 < n and x[i + 1] in '.?':
                i += 2
                continue
            if i > 0 and x[i - 1] == '?':
                i += 1
                continue
            if q is None:
                q = i
            else:
                nest += 1
        elif ch == ':' and q is not None:
            if nest == 0:
                return q, i
            nest -= 1
        i += 1
    return None


def split_top_op(x, op):
    """Split on a top-level binary operator string (e.g. '??', '+')."""
    parts = []
    n = len(x)
    i = 0
    start = 0
    while i < n:
        ch = x[i]
        if ch in '"\'':
            i = skip_string(x, i)
            continue
        if ch == '`':
            i = skip_template(x, i)
            continue
        if ch in '([{':
            i = skip_balanced(x, i)
            continue
        if x.startswith(op, i):
            if op == '+' and (x.startswith('++', i) or i == start):
                i += 1
                continue
            parts.append(x[start:i])
            i += len(op)
            start = i
            continue
        i += 1
    parts.append(x[start:])
    return parts


def resolve_import_ref(mod, expr):
    """'(0,a.U)' or 'a.U' -> (prim module, export expr, pos) or None."""
    m = re.fullmatch(r'\(0,(' + IDENT + r')\.(' + IDENT + r')\)|(' + IDENT + r')\.(' + IDENT + r')', expr)
    if not m:
        return None
    alias = m.group(1) or m.group(3)
    nm = m.group(2) or m.group(4)
    mid = mod['imports'].get(alias)
    if not mid:
        return None
    ex = exports.get((mid, nm))
    if not ex:
        return None
    return ex


consumed = set()   # (module, def position) of constants used in resolved paths
MAXV = 12


def resolve_str(mod, expr, pos, depth=0):
    """Resolve an expression to a list of variants; each variant is a list of ('lit',s)|('ph',expr)."""
    x = strip_parens(expr)
    if depth > 12 or not x:
        return [[('ph', x)]]
    tern = find_top_ternary(x)
    if tern:
        q, c = tern
        a = resolve_str(mod, x[q + 1:c], pos, depth + 1)
        b = resolve_str(mod, x[c + 1:], pos, depth + 1)
        return (a + b)[:MAXV]
    parts = split_top_op(x, '??')
    if len(parts) > 1:
        last = resolve_str(mod, parts[-1], pos, depth + 1)
        first = resolve_str(mod, parts[0], pos, depth + 1)
        if all(k == 'ph' for v in first for k, _ in v) and all(k == 'lit' for v in last for k, _ in v) \
                and not any(val.startswith('/') or val.startswith('v3') for v in last for _, val in v):
            return [[('ph', first[0][0][1])]]
        return last
    parts = split_top_op(x, '||')
    if len(parts) > 1:
        out = []
        for p in parts:
            out += resolve_str(mod, p, pos, depth + 1)
        if any(k == 'ph' for v in out for k, _ in v):
            # value-or-default: one placeholder named after the first operand
            first = resolve_str(mod, parts[0], pos, depth + 1)
            ph = [val for v in first for k, val in v if k == 'ph']
            return [[('ph', (ph[0] if ph else x))]]
        return out[:MAXV]
    parts = split_top_op(x, '+')
    if len(parts) > 1:
        variants = [[]]
        for p in parts:
            sub = resolve_str(mod, p, pos, depth + 1)
            variants = [v + w for v in variants for w in sub][:MAXV]
        return variants
    if x.startswith('`') and skip_template(x, 0) == len(x):
        _, tparts = parse_template(x, 0)
        variants = [[]]
        for kind, val in tparts:
            if kind == 'lit':
                variants = [v + [('lit', val)] for v in variants]
            else:
                sub = resolve_str(mod, val, pos, depth + 1)
                variants = [v + w for v in variants for w in sub][:MAXV]
        return variants
    if (x[0] in '"\'') and skip_string(x, 0) == len(x):
        return [[('lit', x[1:-1])]]
    if re.fullmatch(IDENT, x):
        if x in ('void', 'undefined', 'null'):
            return [[('lit', '')]]
        head = is_param(mod, x, pos)
        d = nearest_def(mod, x, pos)
        if head is not None and not (d and d[0] > head and d[0] < pos and scope_end(mod, d[0]) >= pos):
            k = param_key(mod, x, pos)
            return [[('ph', x + ('#' + k if k else ''))]]
        if d:
            rhs = d[1].strip()
            pathish = ('/v3' in rhs[:400] or 'v3/' in rhs[:400]) and not re.match(r'^(?:\([^)]*\)|' + IDENT + r')=>', rhs)
            if rhs and not rhs.startswith('e.i(') and (pathish or rhs[0] in '"\'`' or rhs.startswith('(0,') or re.match(IDENT + r'\.', rhs) or re.fullmatch(IDENT, rhs)):
                r = resolve_str(mod, rhs, d[0], depth + 1)
                if any(any(k == 'lit' and v for k, v in var) for var in r):
                    consumed.add((mod['id'], d[0]))
                return r
        return [[('ph', x)]]
    ref = resolve_import_ref(mod, x)
    if ref:
        pm, ex, epos = ref
        return resolve_str(modules[pm], ex, epos, depth + 1)
    m = re.match(r'^\(0,(' + IDENT + r')\.N\)\(', x)
    if m and mod['imports'].get(m.group(1)) == FETCH_MOD:
        _, args = call_args(x, m.end() - 1)
        if args:
            r = resolve_str(mod, args[0], pos, depth + 1)
            return [v + [('lit', '?q')] for v in r]
    m = re.match(r'^(' + IDENT + r')\(', x)
    if m and skip_balanced(x, m.end() - 1) == len(x):
        # local arrow function returning a template
        d = nearest_def(mod, m.group(1), pos)
        if d:
            body = d[1].strip()
            mm = re.match(r'^(?:\([^)]*\)|' + IDENT + r')=>', body)
            if mm:
                rest = body[mm.end():].strip()
                if rest.startswith('`') or rest.startswith('"'):
                    r = resolve_str(mod, rest, d[0], depth + 1)
                    consumed.add((mod['id'], d[0]))
                    return r
    return [[('ph', x)]]


QUERY_HINT = re.compile(r'^[?&]')


def finalize(variant):
    """Turn a resolved variant into (path_without_v3, flags) or (None, reason)."""
    toks = []
    for k, v in variant:
        if k == 'lit' and toks and toks[-1][0] == 'lit':
            toks[-1] = ('lit', toks[-1][1] + v)
        elif k == 'lit' and not v:
            continue
        else:
            toks.append((k, v))
    flags = []
    # cut query string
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
        return None, 'unresolved-prefix'
    # build segments
    s = ''
    phs = []
    for k, v in toks:
        if k == 'lit':
            s += v
        else:
            s += '\x00%d\x00' % len(phs)
            phs.append(v)
    s = s[3:]
    if not s.startswith('/') and s:
        return None, 'not-v3'
    segs = s.split('/')[1:] if s else []
    while segs and segs[-1] == '':
        segs.pop()
        flags.append('trailing-slash')
    names = []
    out = []
    prev_lit = None
    for seg in segs:
        if seg == '':
            continue
        if '\x00' in seg:
            pieces = re.split(r'\x00(\d+)\x00', seg)
            lit = ''.join(pieces[0::2])
            idxs = [int(p) for p in pieces[1::2]]
            exprs = [phs[i] for i in idxs]
            if lit == '':
                hint = ':id'
                ex = exprs[0]
                for key in ('provider', 'sku', 'type', 'action', 'name', 'source', 'status', 'format'):
                    if re.search(r'\b' + key + r'\b', ex, re.I) and 'id' not in ex.lower().split('.')[-1]:
                        hint = ':' + key
                        break
                if hint == ':id' and any(n_ == ':id' for n_ in names):
                    base = (prev_lit or 'item').rstrip('s')
                    parts = base.split('_')
                    hint = ':' + parts[0] + ''.join(p.title() for p in parts[1:]) + 'Id'
                if hint in names:
                    hint = hint + str(len(names) + 1)
                names.append(hint)
                out.append(hint)
                if len(exprs) > 1:
                    flags.append('multi-expr-segment')
            else:
                out.append(seg.replace('\x00', '~'))
                flags.append('mixed-segment')
                prev_lit = lit
        else:
            out.append(seg)
            prev_lit = seg
    path = '/' + '/'.join(out) if out else '/'
    # clean mixed segment markers to a readable dynamic suffix
    path = re.sub(r'~\d+~', ':dyn', path)
    return path, flags, phs


# ---------------------------------------------------------------- collection
calls = []   # each: dict(method, variants, derivation, certainty, name, module, pos, body_keys, notes)
unresolved = []


def add_call(mod, pos, method, path_expr, derivation, certainty, name, body_keys=None, notes=None,
             variants=None, from_mod=None):
    if variants is None:
        variants = resolve_str(mod, path_expr, pos)
    calls.append({'method': method, 'variants': variants, 'derivation': derivation,
                  'certainty': certainty, 'name': name, 'module': mod['id'],
                  'files': sorted(mod['files']), 'pos': pos, 'body_keys': body_keys or [],
                  'notes': notes or [], 'path_expr': path_expr})


def name_str(mod, expr, pos):
    v = resolve_str(mod, expr, pos)[0]
    return ''.join(val if k == 'lit' else '${' + val + '}' for k, val in v)


def obj_keys(mod, text, pos):
    t = text.strip()
    if t.startswith('{'):
        po = parse_object(t)
        if po:
            props, spreads = po
            return sorted(props.keys()) + ['...' + s for s in spreads]
    if re.fullmatch(IDENT, t):
        d = nearest_def(mod, t, pos)
        if d and d[1].strip().startswith('{') and pos - d[0] < 6000:
            po = parse_object(d[1].strip())
            if po:
                props, spreads = po
                return sorted(props.keys()) + ['...' + s for s in spreads]
        return ['<' + t + '>']
    return ['<expr>']


# thunk registry: (module id, local var) -> info
thunks = {}
slices = {}

CREATE_MAP = {
    'createGetEntities': ('GET', ''),
    'createGetEntitiesById': ('GET', ''),
    'createGetEntityById': ('GET', '/${id}'),
    'createCreateEntity': ('POST', ''),
    'createUpdateEntity': ('PUT', '/${id}'),
    'createDeleteEntity': ('DELETE', '/${id}'),
    'createGetEntitiesSearch': ('POST', '/search'),
    'createSoftDeleteEntity': ('PATCH', '/${id}/delete'),
    'createSoftUndeleteEntity': ('PATCH', '/${id}/undelete'),
    'createGetDeletedByUsers': ('GET', '/deleted/user'),
}

for mod in modules.values():
    t = mod['text']
    facs = [a for a, i in mod['imports'].items() if i == FACTORY_MOD]
    pats = []
    for a in facs:
        pats.append(re.compile(r'\(0,' + re.escape(a) + r'\.(U|t|o)\)\(\{'))
    if mod['id'] == id2prim.get(FACTORY_MOD):
        pats.append(re.compile(r'(?<![\w$.])(j)\(\{apiPath:'))
    for pat in pats:
        for mm in pat.finditer(t):
            kind = mm.group(1)
            ob = t.index('{', mm.start() + len(mm.group(0)) - 1 - (0 if kind != 'j' else len('apiPath:')))
            ob = mm.start() + mm.group(0).index('{')
            e = skip_balanced(t, ob)
            po = parse_object(t[ob:e])
            if not po or 'apiPath' not in po[0]:
                continue
            props = po[0]
            before = t[max(0, mm.start() - 40):mm.start()]
            vm = re.search(r'(?<![\w$.])(' + IDENT + r')=$', before)
            var = vm.group(1) if vm else None
            slice_name = name_str(mod, props.get('sliceName', '?'), mm.start())
            info = {'apiPath': props['apiPath'], 'sliceName': slice_name, 'pos': mm.start(),
                    'querystring': props.get('querystring')}
            if kind == 'U' or kind == 'j':
                if var:
                    slices[(mod['id'], var, mm.start())] = info
                # inline .createX() directly on the factory call
                for cm in re.finditer(r'^\.(create\w+)\(', t[e + 1:e + 40]):
                    pass
            elif kind == 't':
                if var:
                    thunks[(mod['id'], var, mm.start())] = {'kind': 'slice', 'create': 'createGetEntitiesSearch',
                                                'slice': info, 'method': 'POST', 'name': slice_name + '/search'}
            elif kind == 'o':
                if var:
                    thunks[(mod['id'], var, mm.start())] = {'kind': 'slice', 'create': 'createUpdateEntity',
                                                'slice': info, 'method': 'PUT', 'name': slice_name + '/update'}

print('slices', len(slices), file=sys.stderr)

# slice create methods
slice_index = defaultdict(list)
for (mid, var, spos) in slices:
    slice_index[(mid, var)].append(spos)
for (mid, var, spos), info in slices.items():
    mod = modules[mid]
    t = mod['text']
    for mm in re.finditer(r'(?<![\w$.])' + re.escape(var) + r'\.(create\w+)\(', t):
        if visible(mid, var, mm.start(), slice_index) != spos:
            continue
        cname = mm.group(1)
        if cname not in CREATE_MAP:
            continue
        _, args = call_args(t, mm.end() - 1)
        api_expr = info['apiPath']
        prefix = None
        notes = []
        if args and args[0].startswith('{'):
            po = parse_object(args[0])
            if po:
                if 'apiPath' in po[0]:
                    api_expr = po[0]['apiPath']
                    notes.append('apiPath overridden at create')
                if 'prefix' in po[0]:
                    prefix = po[0]['prefix']
        before = t[max(0, mm.start() - 40):mm.start()]
        vm = re.search(r'(?<![\w$.])(' + IDENT + r')=$', before)
        tvar = vm.group(1) if vm else None
        method, suffix = CREATE_MAP[cname]
        if cname == 'createGetDeletedByUsers' and prefix:
            suffix = '/${' + prefix + '}/deleted/user'
        base_vars = resolve_str(mod, api_expr, mm.start())
        variants = []
        for bv in base_vars:
            if suffix:
                sv = parse_template('`' + suffix + '`', 0)[1]
                variants.append(bv + [('ph', 'id') if k == 'expr' else ('lit', v) for k, v in sv])
            else:
                variants.append(bv)
        name = info['sliceName'] + '/' + cname
        live = True
        if tvar:
            refs = 0
            for rm in re.finditer(r'(?<![\w$.])' + re.escape(tvar) + r'(?![\w$])', t):
                if rm.start() == vm.start() + (mm.start() - 40 if mm.start() >= 40 else 0) - (0):
                    pass
                after = t[rm.end():rm.end() + 12]
                if after.startswith('=') and not after.startswith('=='):
                    continue
                if re.match(r'\.(pending|fulfilled|rejected|typePrefix)', after):
                    continue
                if re.search(r'register\w+Reducer\(' + IDENT + r',$', t[max(0, rm.start() - 60):rm.start()]):
                    continue
                refs += 1
            live = refs > 0
        else:
            bctx = t[max(0, mm.start() - 12):mm.start()]
            live = re.search(r'",0,$', bctx) is not None or re.search(r'[:(]$', bctx) is not None
        if not live:
            notes.append('created but never dispatched (dead code)')
        add_call(mod, mm.start(), method, None, 'slice factory: ' + cname, 'medium', name,
                 notes=notes, variants=variants)
        calls[-1]['live'] = live
        calls[-1]['thunk_key'] = f"{mid}:{tvar}" if tvar else None
        if tvar:
            thunks[(mid, tvar, mm.start())] = {'kind': 'slice', 'create': cname, 'slice': info, 'method': method,
                                   'name': name, 'variants': variants}

# n.w thunks
immediate = []   # (mod, pos, info, args_after)
for mod in modules.values():
    t = mod['text']
    for a, i in mod['imports'].items():
        if i != THUNK_MOD:
            continue
        for mm in re.finditer(r'\(0,' + re.escape(a) + r'\.w\)\(', t):
            end, args = call_args(t, mm.end() - 1)
            if not args:
                continue
            nm = name_str(mod, args[0], mm.start())
            methods = ['GET']
            explicit = False
            if len(args) > 1:
                ms = args[1].strip()
                if re.fullmatch(r'"(GET|POST|PUT|PATCH|DELETE)"', ms, re.I):
                    methods = [ms.strip('"').upper()]
                    explicit = True
                else:
                    lits = re.findall(r'"(GET|POST|PUT|PATCH|DELETE)"', ms, re.I)
                    if lits:
                        methods = sorted(set(x.upper() for x in lits))
                        explicit = True
                    else:
                        methods = ['?' + ms]
            before = t[max(0, mm.start() - 40):mm.start()]
            vm = re.search(r'(?<![\w$.])(' + IDENT + r')=$', before)
            var = vm.group(1) if vm else None
            info = {'kind': 'w', 'methods': methods, 'explicit': explicit, 'name': nm, 'pos': mm.start(),
                    'opts': args[2] if len(args) > 2 else None, 'calls': 0,
                    'public': bool(len(args) > 2 and re.search(r'public:!0', args[2]))}
            if end < len(t) and t[end] == '(':
                _, args2 = call_args(t, end)
                immediate.append((mod, mm.start(), info, args2))
            elif var:
                thunks[(mod['id'], var, mm.start())] = info
            else:
                bctx = t[max(0, mm.start() - 12):mm.start()]
                exported = re.search(r'",0,$', bctx) is not None
                unresolved.append({'module': mod['id'], 'files': sorted(mod['files']),
                                   'what': 'w thunk exported unassigned' if exported else 'w thunk declared, never called (dead)',
                                   'name': nm, 'methods': methods, 'snippet': t[mm.start() - 60:mm.start() + 200]})

print('thunks', len(thunks), file=sys.stderr)


thunk_index = defaultdict(list)


def rebuild_thunk_index():
    thunk_index.clear()
    for (mid, var, p) in thunks:
        thunk_index[(mid, var)].append(p)


def get_thunk(mid, var, pos):
    p = visible(mid, var, pos, thunk_index)
    if p is None:
        return None
    return (mid, var, p), thunks[(mid, var, p)]


def resolve_symbol(mod, expr, pos, depth=0):
    """Return (key, thunk) for a callee expression, following imports/exports."""
    if depth > 6:
        return None
    x = expr.strip()
    if re.fullmatch(IDENT, x):
        return get_thunk(mod['id'], x, pos)
    ref = resolve_import_ref(mod, x)
    if ref:
        pm, ex, epos = ref
        ex = ex.strip()
        if re.fullmatch(IDENT, ex):
            return get_thunk(pm, ex, epos)
        return resolve_symbol(modules[pm], ex, epos, depth + 1)
    return None


def handle_thunk_call(mod, pos, key, th, args):
    if not args:
        if th['kind'] == 'w':
            unresolved.append({'module': mod['id'], 'files': sorted(mod['files']), 'what': 'w thunk called without args',
                               'name': th['name'], 'snippet': mod['text'][pos - 80:pos + 160]})
        return
    a0 = args[0]
    if not a0.startswith('{'):
        if th['kind'] == 'w':
            unresolved.append({'module': mod['id'], 'files': sorted(mod['files']), 'what': 'w thunk called with non-literal arg',
                               'name': th['name'], 'arg': a0[:120], 'snippet': mod['text'][pos - 120:pos + 200]})
        return
    po = parse_object(a0)
    if not po:
        return
    props, spreads = po
    if th['kind'] == 'w' and 'path' not in props and not spreads and not ({'body', 'opts'} & set(props)):
        return  # not a thunk call shape: a shadowed local function
    body_keys = obj_keys(mod, props['body'], pos) if 'body' in props else []
    methods = th['methods'] if th['kind'] == 'w' else [th['method']]
    opt_method = None
    if 'opts' in props and props['opts'].strip().startswith('{'):
        op = parse_object(props['opts'].strip())
        if op and 'method' in op[0]:
            opt_method = op[0]['method'].strip('"')
    for method in methods:
        notes = []
        certainty = 'high' if th['kind'] == 'w' else 'medium'
        if opt_method:
            method = opt_method
            notes.append('method set in opts')
        if th['kind'] == 'w':
            if len(methods) > 1:
                notes.append('method chosen at run time from ' + '/'.join(methods))
            if th.get('public'):
                notes.append('public request (no auth token)')
            if method == 'GET' and 'body' in props:
                bv = props['body'].strip()
                method = 'POST'
                notes.append('default-GET thunk called with a body: the fetch layer sends POST')
                if not bv.startswith('{'):
                    certainty = 'medium'
                    notes.append('body is a variable: GET if it is undefined at run time')
            elif method == 'GET' and not th['explicit'] and not opt_method:
                notes.append('method is the thunk default (GET)')
            if method.startswith('?'):
                certainty = 'low'
                notes.append('method from expression ' + method[1:])
        if 'path' in props:
            deriv = 'thunk (n.w)' if th['kind'] == 'w' else 'slice thunk with path override: ' + th['create']
            add_call(mod, pos, method, props['path'], deriv, certainty, th['name'], body_keys, notes)
            if th['kind'] == 'w':
                th['calls'] += 1
        else:
            if th['kind'] == 'slice':
                if body_keys:
                    th.setdefault('body_keys', set()).update(body_keys)
            else:
                unresolved.append({'module': mod['id'], 'files': sorted(mod['files']), 'what': 'w thunk call without path',
                                   'name': th['name'], 'keys': sorted(props.keys()), 'spreads': spreads,
                                   'snippet': mod['text'][pos - 100:pos + 220]})


for (mod, pos, info, args2) in immediate:
    handle_thunk_call(mod, pos, None, info, args2)

rebuild_thunk_index()


# thunk call sites: local and cross-module
for mod in modules.values():
    t = mod['text']
    local_vars = {var for (mid, var) in thunk_index if mid == mod['id']}
    for var in local_vars:
        for mm in re.finditer(r'(?<![\w$.])' + re.escape(var) + r'\(', t):
            r = get_thunk(mod['id'], var, mm.start())
            if not r:
                continue
            key, th = r
            _, args = call_args(t, mm.end() - 1)
            handle_thunk_call(mod, mm.start(), key, th, args)
    for a, i in mod['imports'].items():
        for mm in re.finditer(r'\(0,' + re.escape(a) + r'\.(' + IDENT + r')\)\(', t):
            r = resolve_symbol(mod, '(0,' + a + '.' + mm.group(1) + ')', mm.start())
            if not r:
                continue
            key, th = r
            _, args = call_args(t, mm.end() - 1)
            handle_thunk_call(mod, mm.start(), key, th, args)

RTK_MOD = '719365'


def rtk_name(mod, pos):
    """Name of the createAsyncThunk whose payload creator contains pos, if any."""
    t = mod['text']
    aliases = [a for a, i in mod['imports'].items() if i == RTK_MOD]
    best = None
    for a in aliases:
        for mm in re.compile(r'\(0,' + re.escape(a) + r'\.t\)\(').finditer(t, max(0, pos - 6000), pos):
            e = skip_balanced(t, mm.end() - 1)
            if e > pos and (best is None or mm.start() > best[0]):
                _, args = call_args(t, mm.end() - 1)
                if args:
                    best = (mm.start(), name_str(mod, args[0], mm.start()))
    return best[1] if best else None


# direct fetch and URL builder
for mod in modules.values():
    t = mod['text']
    for a, i in mod['imports'].items():
        if i != FETCH_MOD:
            continue
        for mm in re.finditer(r'\(0,' + re.escape(a) + r'\.(U|y)\)\(', t):
            _, args = call_args(t, mm.end() - 1)
            if not args:
                continue
            if mm.group(1) == 'U':
                method = 'GET'
                body_keys = []
                notes = []
                certainty = 'high'
                explicit = False
                if len(args) > 1 and args[1].startswith('{'):
                    po = parse_object(args[1])
                    if po:
                        props, spreads = po
                        if 'method' in props:
                            mv = props['method'].strip()
                            if re.fullmatch(r'"[A-Za-z]+"', mv):
                                method = mv.strip('"').upper()
                                explicit = True
                            else:
                                method = '?' + mv
                                certainty = 'low'
                        if 'body' in props:
                            body_keys = obj_keys(mod, props['body'], mm.start())
                            if method == 'GET':
                                method = 'POST'
                                notes.append('GET with a body: the fetch layer sends POST')
                        if spreads and not explicit:
                            notes.append('options spread: ' + ','.join(spreads))
                            certainty = 'medium'
                elif len(args) > 1:
                    notes.append('options from variable ' + args[1][:60])
                    certainty = 'medium'
                add_call(mod, mm.start(), method, args[0], 'direct fetch (api.U)', certainty, rtk_name(mod, mm.start()),
                         body_keys, notes)
            else:
                add_call(mod, mm.start(), 'GET', args[0], 'URL builder (getAPIURL, used for links/downloads)',
                         'medium', None, [], ['URL opened by the browser (link, download or iframe), not fetch'])

# config objects: table export (downloadAPIPath/downloadMethod), download hook (url/method), logo images
CFG_RE = re.compile(r'(?<![\w$.])(downloadAPIPath|url|logoURL):')
for mod in modules.values():
    t = mod['text']
    for mm in CFG_RE.finditer(t):
        key = mm.group(1)
        k = mm.start()
        # nearest enclosing object literal
        obj = None
        j = k
        lo = max(0, k - 4000)
        while True:
            j = t.rfind('{', lo, j)
            if j < 0:
                break
            e = skip_balanced(t, j)
            if e > k:
                obj = (j, e)
                break
        if not obj:
            continue
        po = parse_object(t[obj[0]:obj[1]])
        if not po or key not in po[0]:
            continue
        props = po[0]
        val = props[key].strip()
        am = re.match(r'^(?:\([^)]*\)|' + IDENT + r')=>', val)
        if am:
            val = val[am.end():].strip()
        variants = resolve_str(mod, val, k)
        if not any(v and v[0][0] == 'lit' and (v[0][1].startswith('/v3') or v[0][1].startswith('v3/')) for v in variants):
            continue
        if key == 'downloadAPIPath':
            mexpr = props.get('downloadMethod', '"GET"').strip()
            deriv = 'table export config (downloadAPIPath)'
        elif key == 'url':
            mexpr = props.get('method', '"GET"').strip()
            deriv = 'download hook config (url)'
        else:
            mexpr = '"GET"'
            deriv = 'image URL (logoURL)'
        explicit = ('downloadMethod' in props) if key == 'downloadAPIPath' else ('method' in props)
        mlits = re.findall(r'"(GET|POST|PUT|PATCH|DELETE)"', mexpr, re.I)
        methods = sorted(set(x.upper() for x in mlits)) or ['?' + mexpr]
        body_keys = obj_keys(mod, props['body'], k) if 'body' in props else []
        for method in methods:
            notes = ['file download/export through the browser' if key != 'logoURL' else 'image loaded by the browser']
            if not explicit and key != 'logoURL':
                notes.append('method is the hook default (GET)')
            label = None
            for lk in ('downloadFilePrefix', 'filename'):
                if lk in props:
                    sm = re.search(r'"([^"]{2,80})"', props[lk]) or re.search(r'`([^`$]{2,80})', props[lk])
                    if sm:
                        label = 'export: ' + sm.group(1)
                        break
            add_call(mod, k, method, None, deriv, 'high' if explicit or key == 'logoURL' else 'medium',
                     label, body_keys, notes, variants=variants)


# leftover literals containing /v3
LIT_RE = re.compile(r'["`\']/v3[/"`\'$]')
literal_hits = []
for mod in modules.values():
    t = mod['text']
    for mm in LIT_RE.finditer(t):
        st = mm.start()
        if t[st] == '`':
            en = skip_template(t, st)
        else:
            en = skip_string(t, st)
        lit = t[st:en]
        # was this literal the RHS of a consumed constant?
        before = t[max(0, st - 40):st]
        vm = re.search(r'(?<![\w$.])(' + IDENT + r')=$', before)
        try:
            lv = resolve_str(mod, lit, st)
        except Exception as ex:  # keep going on odd literals
            lv = [[('lit', lit)]]
        literal_hits.append({'module': mod['id'], 'files': sorted(mod['files']), 'pos': st, 'lit': lit, 'variants': lv,
                             'var': vm.group(1) if vm else None,
                             'def_pos': (st - len(vm.group(0))) if vm else None,
                             'ctx': t[max(0, st - 160):min(len(t), en + 120)]})

json.dump({'calls': calls, 'unresolved': unresolved,
           'literals': literal_hits, 'consumed': sorted([list(c) for c in consumed]),
           'slices': {f'{k[0]}:{k[1]}:{k[2]}': {kk: vv for kk, vv in v.items()} for k, v in slices.items()},
           'thunks': {f'{k[0]}:{k[1]}:{k[2]}': {kk: (sorted(vv) if isinstance(vv, set) else vv) for kk, vv in v.items() if kk not in ('slice', 'variants')} for k, v in thunks.items()}},
          open(OUT, 'w'), indent=1, default=str)
print('calls', len(calls), 'unresolved', len(unresolved), 'literals', len(literal_hits), file=sys.stderr)
