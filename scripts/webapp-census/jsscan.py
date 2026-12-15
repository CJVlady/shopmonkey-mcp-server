"""Tiny scanner for minified JS: balanced skipping, template parsing, top-level splitting.
Reads text only; never executes anything."""
import re

REGEX_PREV = set('(,=:[!&|?{};+-*%<>~^')
KW_BEFORE_REGEX = ('return', 'typeof', 'case', 'in', 'of', 'void', 'delete', 'throw', 'new', 'else', 'do')


def _prev_sig(s, i):
    j = i - 1
    while j >= 0 and s[j] in ' \t\n\r':
        j -= 1
    return j


def is_regex_start(s, i):
    j = _prev_sig(s, i)
    if j < 0:
        return True
    c = s[j]
    if c in REGEX_PREV:
        return True
    if c.isalpha():
        k = j
        while k >= 0 and (s[k].isalnum() or s[k] in '_$'):
            k -= 1
        word = s[k + 1:j + 1]
        return word in KW_BEFORE_REGEX
    return False


def skip_string(s, i):
    q = s[i]
    n = len(s)
    i += 1
    while i < n:
        c = s[i]
        if c == '\\':
            i += 2
            continue
        if c == q:
            return i + 1
        if c == '\n' and q != '`':
            return i + 1
        i += 1
    return n


def skip_regex(s, i):
    n = len(s)
    i += 1
    in_cls = False
    while i < n:
        c = s[i]
        if c == '\\':
            i += 2
            continue
        if c == '\n':
            return i
        if in_cls:
            if c == ']':
                in_cls = False
        elif c == '[':
            in_cls = True
        elif c == '/':
            i += 1
            while i < n and (s[i].isalpha()):
                i += 1
            return i
        i += 1
    return n


def skip_template(s, i):
    """s[i] == '`'. Returns index after closing backtick."""
    n = len(s)
    i += 1
    while i < n:
        c = s[i]
        if c == '\\':
            i += 2
            continue
        if c == '`':
            return i + 1
        if c == '$' and i + 1 < n and s[i + 1] == '{':
            i = skip_balanced(s, i + 1)
            continue
        i += 1
    return n


def skip_balanced(s, i):
    """s[i] in '([{'. Returns index after the matching close."""
    n = len(s)
    depth = 0
    while i < n:
        c = s[i]
        if c == '"' or c == "'":
            i = skip_string(s, i)
            continue
        if c == '`':
            i = skip_template(s, i)
            continue
        if c == '/' and i + 1 < n and s[i + 1] not in '/*' and is_regex_start(s, i):
            i = skip_regex(s, i)
            continue
        if c in '([{':
            depth += 1
        elif c in ')]}':
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return n


def parse_template(s, i):
    """s[i]=='`'. Returns (end, parts) with parts [('lit',str)|('expr',str)]."""
    n = len(s)
    parts = []
    buf = []
    i += 1
    while i < n:
        c = s[i]
        if c == '\\':
            buf.append(s[i:i + 2])
            i += 2
            continue
        if c == '`':
            if buf:
                parts.append(('lit', ''.join(buf)))
            return i + 1, parts
        if c == '$' and i + 1 < n and s[i + 1] == '{':
            if buf:
                parts.append(('lit', ''.join(buf)))
                buf = []
            e = skip_balanced(s, i + 1)
            parts.append(('expr', s[i + 2:e - 1]))
            i = e
            continue
        buf.append(c)
        i += 1
    return n, parts


def split_top(s, seps=','):
    """Split s at top-level separators (default comma)."""
    out = []
    n = len(s)
    i = 0
    start = 0
    while i < n:
        c = s[i]
        if c == '"' or c == "'":
            i = skip_string(s, i)
            continue
        if c == '`':
            i = skip_template(s, i)
            continue
        if c == '/' and i + 1 < n and s[i + 1] not in '/*' and is_regex_start(s, i):
            i = skip_regex(s, i)
            continue
        if c in '([{':
            i = skip_balanced(s, i)
            continue
        if c in seps:
            out.append(s[start:i])
            start = i + 1
        i += 1
    out.append(s[start:])
    return [x for x in out]


KEY_RE = re.compile(r'^\s*([A-Za-z_$][\w$]*|"[^"]*"|\'[^\']*\'|\d+)\s*:(?!:)')


def parse_object(text):
    """text is '{...}'. Returns (props dict key->value text, spreads list, shorthands list)."""
    t = text.strip()
    if not (t.startswith('{') and t.endswith('}')):
        return None
    inner = t[1:-1]
    props = {}
    spreads = []
    for p in split_top(inner):
        p = p.strip()
        if not p:
            continue
        if p.startswith('...'):
            spreads.append(p[3:])
            continue
        m = KEY_RE.match(p)
        if m:
            k = m.group(1).strip('"\'')
            props[k] = p[m.end():].strip()
            continue
        if re.match(r'^[A-Za-z_$][\w$]*$', p):
            props[p] = p
            continue
        # method shorthand or computed key
        m2 = re.match(r'^\[(.*?)\]\s*:', p)
        if m2:
            props['[' + m2.group(1) + ']'] = p[m2.end():]
    return props, spreads


def call_args(s, open_paren):
    """s[open_paren]=='('. Returns (end, list of arg texts)."""
    e = skip_balanced(s, open_paren)
    inner = s[open_paren + 1:e - 1]
    if not inner.strip():
        return e, []
    return e, [a.strip() for a in split_top(inner)]
