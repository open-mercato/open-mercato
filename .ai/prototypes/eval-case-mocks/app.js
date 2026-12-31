(function () {
  'use strict';
  var AGENT = 'sales.returns_triage';
  var TOOLS = ['catalog.get_stock', 'customers.get_customer', 'sales.get_order', 'sales.get_refund_policy', 'sales.search_returns'];
  var STEPS = ['check_order', 'fetch_refund_quote', 'manager_approval', 'send_confirmation'];
  var SECRET = /^_?(session_?token|api_?key|access_?token|refresh_?token|bearer_?token|auth(orization)?|password|secret|client_?secret|private_?key|credentials?)$/i;
  var MAX_BYTES = 256 * 1024;
  var HELP = {
    strict: 'Answers once, only when the arguments match exactly. Key order does not matter.',
    ordered: 'Answers the next call to this tool, once, in list order. Arguments are ignored.',
    any: 'Answers every call to this tool. Arguments are ignored.'
  };
  var API_HELP = {
    strict: 'Answers one matching request.',
    ordered: 'Answers one matching request, in list order.',
    any: 'Answers every matching request.'
  };

  function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function ic(n, cls) { return '<svg' + (cls ? ' class="' + cls + '"' : '') + ' aria-hidden="true"><use href="#ic-' + n + '"/></svg>'; }
  function pretty(v) { return JSON.stringify(v, null, 2); }
  function badge(tone, text, dot) { return '<span class="badge badge-' + tone + '">' + (dot ? '<i class="dot"></i>' : '') + esc(text) + '</span>'; }
  function btn(label, act, o) {
    o = o || {};
    return '<button type="button" class="btn btn-' + (o.v || 'outline') + (o.sm ? ' btn-sm' : '') + '"' + (act ? ' data-act="' + act + '"' : '') + (o.go ? ' data-goto="' + o.go + '"' : '') + (o.disabled ? ' disabled' : '') + (o.x || '') + '>' + (o.i ? ic(o.i) : '') + esc(label) + '</button>';
  }
  function iconBtn(icon, label, act, x) { return '<button type="button" class="icon-btn" aria-label="' + esc(label) + '" title="' + esc(label) + '" data-act="' + act + '"' + (x || '') + '>' + icon + '</button>'; }
  function seg(label, items, value, act, x) {
    return '<div class="segmented" role="tablist" aria-label="' + esc(label) + '">' + items.map(function (it) {
      return '<button type="button" role="tab" aria-selected="' + (it[0] === value) + '" data-act="' + act + '" data-v="' + it[0] + '"' + (x || '') + '>' + esc(it[1]) + '</button>';
    }).join('') + '</div>';
  }
  function check(on, act, label, hint, x) {
    return '<div class="checkrow"><button type="button" class="check" role="checkbox" aria-checked="' + on + '" aria-label="' + esc(label) + '" data-act="' + act + '"' + (x || '') + '>' + ic('check') + '</button><div><div class="t-label">' + esc(label) + '</div>' + (hint ? '<div class="t-hint">' + esc(hint) + '</div>' : '') + '</div></div>';
  }
  function alertBox(tone, title, text, extra) {
    return '<div class="alert alert-' + tone + '"' + (tone === 'error' ? ' role="alert"' : '') + '>' + ic(tone === 'info' ? 'info' : tone === 'success' ? 'check' : 'warn') + '<div class="grow"><div class="alert-title">' + esc(title) + '</div>' + (text ? '<div>' + esc(text) + '</div>' : '') + (extra || '') + '</div></div>';
  }
  function plural(n, one) { return n + ' ' + one + (n === 1 ? '' : 's'); }

  /* ── Sample data (fictional) ─────────────────────────────────── */
  var cases = [
    { id: 'c1', short: '7f3a91c2', name: 'Refund above approval limit', status: 'approved', source: 'Manual', created: 'Dec 29, 2026, 10:14', updated: 'Dec 30, 2026, 16:02', by: 'Nora Lind',
      input: { returnId: 'RET-2041', reason: 'damaged' }, expected: { decision: 'escalate', reason: 'above_limit' },
      tools: [
        { id: 'sales.get_order#0', tool: 'sales.get_order', match: 'strict', args: { orderId: 'SO-10482' }, output: { id: 'SO-10482', total: '1240.00', currency: 'EUR', status: 'delivered' }, required: true },
        { id: 'sales.get_refund_policy#0', tool: 'sales.get_refund_policy', match: 'any', output: { autoApproveLimit: '500.00', currency: 'EUR' }, required: false },
        { id: 'customers.get_customer#0', tool: 'customers.get_customer', match: 'ordered', error: 'upstream timeout', required: false }
      ] },
    { id: 'c2', short: 'b81e04d7', name: 'Order does not exist', status: 'draft', source: 'Manual', created: 'Dec 29, 2026, 11:40', updated: 'Dec 29, 2026, 11:40', by: null,
      input: { returnId: 'RET-2050', reason: 'not_received' }, expected: { decision: 'reject', reason: 'order_not_found' },
      tools: [{ id: 'sales.get_order#0', tool: 'sales.get_order', match: 'any', output: null, required: true }] },
    { id: 'c3', short: '2c9d6f10', name: 'Simple return within 14 days', status: 'approved', source: 'Golden run', created: 'Dec 22, 2026, 09:05', updated: 'Dec 22, 2026, 09:31', by: 'Nora Lind',
      input: { returnId: 'RET-1987', reason: 'wrong_size' }, expected: { decision: 'approve' }, tools: [] },
    { id: 'c4', short: 'e05b77a3', name: 'Second return for one order', status: 'archived', source: 'Correction', created: 'Nov 30, 2026, 14:22', updated: 'Dec 12, 2026, 08:50', by: null,
      input: { returnId: 'RET-1822', reason: 'changed_mind' }, expected: { decision: 'escalate' }, tools: [] }
  ];
  var TONE = { draft: 'info', approved: 'success', archived: 'neutral' };
  var LABEL = { draft: 'Draft', approved: 'Approved', archived: 'Archived' };
  var ui = { current: 'c1', filter: 'all', exportOpen: false, s2: 'empty', imp: { picked: false, kind: 'mixed', open: false, approve: false }, wf: 'workflow', wfTab: 'api' };
  function cur() { return cases.find(function (c) { return c.id === ui.current; }); }

  /* ── Mocks editor model ──────────────────────────────────────── */
  function rowFrom(m) {
    return { kind: 'tool', id: m.id, tool: m.tool, match: m.match, args: m.args === undefined ? '' : pretty(m.args), res: m.error !== undefined ? 'error' : 'output', output: m.output === undefined ? '' : pretty(m.output), error: m.error || '', required: !!m.required, open: false };
  }
  function apiRowFrom(m) {
    var by = m.url ? 'url' : m.urlPrefix ? 'urlPrefix' : 'urlPattern';
    return { kind: 'api', id: m.id, method: m.method || 'GET', by: by, url: m[by] || '', step: m.stepId || '', match: m.match || 'strict', res: m.error ? 'error' : 'output', status: String((m.response || {}).status || 200), output: m.response ? pretty(m.response.body === undefined ? null : m.response.body) : '', error: m.error || '', required: !!m.required, open: false };
  }
  function editor(kind, list) { return { kind: kind, rows: list.map(kind === 'api' ? apiRowFrom : rowFrom), mode: 'visual', raw: '', touched: false, picker: -1 }; }
  function parse(text) { try { return { ok: true, v: JSON.parse(text) }; } catch (e) { return { ok: false }; } }
  function secretsIn(v, found) {
    found = found || [];
    if (v && typeof v === 'object') Object.keys(v).forEach(function (k) { if (!Array.isArray(v) && SECRET.test(k) && found.indexOf(k) < 0) found.push(k); secretsIn(v[k], found); });
    return found;
  }
  function rowErrors(r) {
    var e = {};
    if (r.kind === 'tool') {
      if (!r.tool.trim()) e.tool = 'Choose a tool.';
      if (r.match === 'strict') { if (!r.args.trim()) e.args = 'Strict needs arguments. Use {} when the tool takes none.'; else if (!parse(r.args).ok) e.args = 'Arguments must be valid JSON.'; }
    } else {
      if (!r.url.trim()) e.url = 'Enter an address to match.';
      if (r.res === 'output' && !/^[1-5]\d\d$/.test(r.status)) e.status = 'Use a status from 100 to 599.';
    }
    if (r.res === 'output') { if (!r.output.trim()) e.output = 'Enter an output. Use null when nothing is returned.'; else if (!parse(r.output).ok) e.output = 'Output must be valid JSON.'; }
    else if (!r.error.trim()) e.error = 'Enter an error message.';
    return e;
  }
  function rowSecrets(r) {
    var found = [];
    if (r.kind === 'tool' && r.match === 'strict') { var a = parse(r.args); if (a.ok) secretsIn(a.v, found); }
    if (r.res === 'output') { var o = parse(r.output); if (o.ok) secretsIn(o.v, found); }
    return found;
  }
  function rowJson(r) {
    var m = { id: r.id };
    if (r.kind === 'tool') { m.tool = r.tool.trim(); m.match = r.match; if (r.match === 'strict') m.args = parse(r.args).ok ? parse(r.args).v : r.args; }
    else { m.method = r.method; m[r.by] = r.url; if (r.step) m.stepId = r.step; m.match = r.match; }
    if (r.res === 'error') m.error = r.error;
    else { var out = parse(r.output).ok ? parse(r.output).v : r.output; if (r.kind === 'tool') m.output = out; else m.response = { status: Number(r.status), body: out }; }
    m.required = r.required;
    return m;
  }
  function toJson(ed) { var o = {}; o[ed.kind === 'api' ? 'api' : 'tools'] = ed.rows.map(rowJson); return o; }
  function rawErrors(ed) {
    var p = parse(ed.raw);
    if (!p.ok) return { errs: ['Not valid JSON. Check commas, quotes and brackets.'] };
    var root = ed.kind === 'api' ? 'api' : 'tools', errs = [], v = p.v;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { errs: ['Expected an object with "' + root + '".'] };
    Object.keys(v).forEach(function (k) { if (k !== root) errs.push(k + ': unknown key'); });
    if (!Array.isArray(v[root])) return { errs: errs.concat(root + ': expected a list') };
    var known = root === 'tools' ? ['id', 'tool', 'match', 'args', 'output', 'error', 'required'] : ['id', 'method', 'url', 'urlPrefix', 'urlPattern', 'stepId', 'match', 'response', 'error', 'required'], ids = {};
    v[root].forEach(function (m, i) {
      var at = root + '.' + i;
      if (!m || typeof m !== 'object' || Array.isArray(m)) { errs.push(at + ': expected an object'); return; }
      Object.keys(m).forEach(function (k) { if (known.indexOf(k) < 0) errs.push(at + '.' + k + ': unknown key'); });
      if (root === 'tools') {
        if (typeof m.tool !== 'string' || !m.tool) errs.push(at + '.tool: required');
        if ((m.output !== undefined) === (m.error !== undefined)) errs.push(at + ': use exactly one of output or error');
        var mode = m.match || 'strict';
        if (mode === 'strict' && m.args === undefined) errs.push(at + '.args: a strict mock must declare args');
        if (mode !== 'strict' && m.args !== undefined) errs.push(at + '.args: not allowed with "' + mode + '"');
      } else {
        if (!m.url && !m.urlPrefix && !m.urlPattern) errs.push(at + '.url: required');
        if ((m.response !== undefined) === (m.error !== undefined)) errs.push(at + ': use exactly one of response or error');
      }
      if (m.match !== undefined && ['strict', 'ordered', 'any'].indexOf(m.match) < 0) errs.push(at + '.match: use strict, ordered or any');
      if (m.error !== undefined && (typeof m.error !== 'string' || !m.error)) errs.push(at + '.error: expected text');
      if (m.id !== undefined) { if (ids[m.id]) errs.push(at + '.id: duplicate id "' + m.id + '"'); ids[m.id] = 1; }
    });
    return { errs: errs, v: v };
  }
  function nextId(ed, base) { var n = 0; while (ed.rows.some(function (r) { return r.id === base + '#' + n; })) n += 1; return base + '#' + n; }
  function applyRaw(ed) {
    var res = rawErrors(ed); if (res.errs.length) return false;
    var list = res.v[ed.kind === 'api' ? 'api' : 'tools'];
    ed.rows = [];
    list.forEach(function (m) {
      var r = ed.kind === 'api' ? apiRowFrom(m) : rowFrom(Object.assign({}, m, { match: m.match || 'strict' }));
      if (!r.id) r.id = nextId(ed, r.kind === 'api' ? 'api' : r.tool);
      ed.rows.push(r);
    });
    return true;
  }
  function valid(ed) {
    if (ed.mode === 'raw' && !applyRaw(ed)) return false;
    return ed.rows.every(function (r) { return !Object.keys(rowErrors(r)).length; }) && new Blob([JSON.stringify(toJson(ed))]).size <= MAX_BYTES;
  }

  function fieldErr(ed, e, k) { return (ed.touched && e[k]) ? '<div class="field-error" role="alert">' + esc(e[k]) + '</div>' : ''; }
  function field(label, control, below) { return '<div class="field"><span class="t-label">' + label + '</span>' + control + (below || '') + '</div>'; }
  function rowView(ed, key, r, i) {
    var x = ' data-ed="' + key + '" data-i="' + i + '"';
    var e = rowErrors(r), bad = ed.touched && Object.keys(e).length, secrets = rowSecrets(r);
    function ta(f, label, rows) { return '<textarea class="textarea code' + (ed.touched && e[f] ? ' input-invalid' : '') + '" rows="' + rows + '" spellcheck="false" aria-label="' + label + '" data-f="' + f + '"' + x + '>' + esc(r[f]) + '</textarea>'; }
    var title = r.kind === 'tool' ? (r.tool || 'New mock') : r.method + ' ' + (r.url || 'new address');
    var h = '<div class="mock' + (bad ? ' bad' : '') + '"><div class="mock-h"><button type="button" class="mock-t" aria-expanded="' + r.open + '" data-act="row"' + x + '>' + ic(r.open ? 'chevron-down' : 'chevron-right') + '<span class="name">' + esc(title) + '</span>' +
      badge('neutral', r.match) + badge(r.res === 'error' ? 'error' : 'success', r.res === 'error' ? 'returns error' : (r.kind === 'api' ? r.status : 'returns output')) + (r.required ? badge('info', 'required') : '') + (bad ? badge('error', 'fix errors') : '') + (secrets.length ? badge('warning', 'possible secret') : '') + '</button>' +
      iconBtn(ic('chevron-down', 'flip'), 'Move up', 'move', x + ' data-v="-1"' + (i === 0 ? ' disabled' : '')) + iconBtn(ic('chevron-down'), 'Move down', 'move', x + ' data-v="1"' + (i === ed.rows.length - 1 ? ' disabled' : '')) + iconBtn(ic('trash'), 'Remove mock', 'remove', x) + '</div>';
    if (r.open) {
      h += '<div class="mock-b">';
      if (r.kind === 'tool') {
        var q = ed.picker === i ? r.tool.toLowerCase() : '';
        var exact = TOOLS.indexOf(r.tool) >= 0;
        var list = TOOLS.filter(function (n) { return exact || n.indexOf(q) >= 0; });
        h += field('Tool', '<div class="picker"><input class="input code' + (ed.touched && e.tool ? ' input-invalid' : '') + '" role="combobox" aria-expanded="' + (ed.picker === i) + '" aria-label="Tool" autocomplete="off" placeholder="Search this agent’s tools" value="' + esc(r.tool) + '" data-f="tool"' + x + '>' +
          (ed.picker === i ? '<div class="popover" role="listbox">' + (list.map(function (n) { return '<button type="button" class="menu-item" role="option" aria-selected="' + (n === r.tool) + '" data-act="pick" data-v="' + n + '"' + x + '>' + n + '</button>'; }).join('') || '<div class="menu-item">No match. The typed name will be used.</div>') + '</div>' : '') + '</div>',
          fieldErr(ed, e, 'tool') + (r.tool && !exact && ed.picker !== i ? '<div class="t-hint">This agent does not declare this tool, so the mock may never be used.</div>' : ''));
      } else {
        h += '<div class="two">' + field('Method', '<select class="select" aria-label="Method" data-f="method"' + x + '>' + ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map(function (m) { return '<option' + (m === r.method ? ' selected' : '') + '>' + m + '</option>'; }).join('') + '</select>') +
          field('Match address by', '<select class="select" aria-label="Match address by" data-f="by"' + x + '>' + [['url', 'Exact address'], ['urlPrefix', 'Starts with'], ['urlPattern', 'Pattern with *']].map(function (m) { return '<option value="' + m[0] + '"' + (m[0] === r.by ? ' selected' : '') + '>' + m[1] + '</option>'; }).join('') + '</select>') + '</div>' +
          field('Address', '<input class="input code' + (ed.touched && e.url ? ' input-invalid' : '') + '" aria-label="Address" data-f="url" value="' + esc(r.url) + '"' + x + '>', fieldErr(ed, e, 'url')) +
          field('Only in step', '<select class="select" aria-label="Only in step" data-f="step"' + x + '><option value="">Any step</option>' + STEPS.map(function (s) { return '<option' + (s === r.step ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select>');
      }
      h += field('When to answer', '<div>' + seg('When to answer', [['strict', 'Strict'], ['ordered', 'Ordered'], ['any', 'Any']], r.match, 'match', x) + '</div>', '<div class="t-hint">' + (r.kind === 'api' ? API_HELP : HELP)[r.match] + '</div>');
      if (r.kind === 'tool' && r.match === 'strict') h += field('Arguments (JSON)', ta('args', 'Arguments (JSON)', 3), fieldErr(ed, e, 'args'));
      h += field('Result', '<div>' + seg('Result', [['output', r.kind === 'api' ? 'Response' : 'Output'], ['error', 'Error']], r.res, 'res', x) + '</div>');
      if (r.res === 'output') {
        if (r.kind === 'api') h += field('Status', '<input class="input code" aria-label="Status" data-f="status" value="' + esc(r.status) + '"' + x + '>', fieldErr(ed, e, 'status'));
        h += field(r.kind === 'api' ? 'Body (JSON)' : 'Output (JSON)', ta('output', 'Output (JSON)', 5), fieldErr(ed, e, 'output'));
      } else h += field('Error message', '<input class="input' + (ed.touched && e.error ? ' input-invalid' : '') + '" aria-label="Error message" data-f="error" placeholder="upstream timeout" value="' + esc(r.error) + '"' + x + '>', fieldErr(ed, e, 'error') || '<div class="t-hint">The ' + (r.kind === 'api' ? 'step' : 'agent') + ' sees a failed call with this message.</div>');
      h += check(r.required, 'required', 'Required', 'Fail the case if this mock is never used.', x);
      if (secrets.length) h += alertBox('warning', 'This looks like a secret', 'Field: ' + secrets.join(', ') + '. Use made-up values. Exported files are plain text. You can still save.');
      h += '</div>';
    }
    return h + '</div>';
  }
  function editorView(key) {
    var ed = eds[key], noun = ed.kind === 'api' ? 'API mock' : 'mock';
    var h = '<section class="sec"><div class="sec-h"><span>' + (ed.kind === 'api' ? 'API mocks' : 'Mocks') + (ed.mode === 'raw' ? '' : ' <span class="tab-count">' + ed.rows.length + '</span>') + '</span>' + seg('Editor mode', [['visual', 'Visual'], ['raw', 'JSON']], ed.mode, 'mode', ' data-ed="' + key + '"') + '</div>' +
      '<div class="t-hint">' + (ed.kind === 'api' ? 'Fixed responses for CALL_API steps in this workflow.' : 'Fixed tool results for this case, used instead of live tools.') + '</div>';
    if (ed.mode === 'raw') {
      var res = rawErrors(ed);
      h += '<textarea class="textarea code' + (res.errs.length ? ' input-invalid' : '') + '" rows="16" spellcheck="false" aria-label="Mocks JSON" data-f="raw" data-ed="' + key + '">' + esc(ed.raw) + '</textarea><div data-rawerr="' + key + '">' + rawErrView(res) + '</div>';
      return h + '</section>';
    }
    if (ed.rows.length) {
      var target = ed.kind === 'api' ? 'Every CALL_API request needs a mock' : 'Every tool call needs a mock';
      var missing = ed.kind === 'tool' ? TOOLS.filter(function (n) { return !ed.rows.some(function (r) { return r.tool === n; }); }) : [];
      h += alertBox('info', target, 'With at least one mock, a call without one fails the trial.', missing.length ? '<div>Not mocked yet: <span class="code">' + missing.join(', ') + '</span></div>' : '');
    }
    h += '<div class="mocks">' + ed.rows.map(function (r, i) { return rowView(ed, key, r, i); }).join('') + '</div>';
    if (!ed.rows.length) h += '<p class="muted" style="margin:0">' + (ed.kind === 'api' ? 'No API mocks.' : 'No mocks. This case runs with live tools.') + '</p>';
    return h + '<div>' + btn('Add ' + noun, 'add', { sm: 1, i: 'plus', x: ' data-ed="' + key + '"' }) + '</div></section>';
  }
  function rawErrView(res) {
    return res.errs.length ? alertBox('error', 'Fix the JSON to continue', '', '<ul style="margin:0.25rem 0 0;padding-left:1rem" class="code">' + res.errs.slice(0, 6).map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul>') : '<div class="t-hint">Valid. ' + plural((res.v.tools || res.v.api).length, 'mock') + '.</div>';
  }

  /* Read-only mocks */
  function mocksRead(list) {
    if (!list.length) return '<p class="muted" style="margin:0">No mocks. This case runs with live tools.</p>';
    return '<div class="mocks">' + list.map(function (m, i) {
      var isErr = m.error !== undefined;
      return '<details class="mock"' + (i === 0 ? ' open' : '') + '><summary class="mock-h"><span class="mock-t">' + ic('chevron-right') + '<span class="name">' + esc(m.tool) + '</span>' + badge('neutral', m.match) + badge(isErr ? 'error' : 'success', isErr ? 'returns error' : 'returns output') + (m.required ? badge('info', 'required') : '') + '</span></summary><div class="mock-b">' +
        (m.args !== undefined ? '<div class="sec"><span class="t-hint">Arguments</span><pre class="json">' + esc(pretty(m.args)) + '</pre></div>' : '') +
        '<div class="sec"><span class="t-hint">' + (isErr ? 'Error message' : 'Output') + '</span><pre class="json">' + esc(isErr ? m.error : pretty(m.output)) + '</pre></div></div></details>';
    }).join('') + '</div>';
  }

  /* ── Shell ───────────────────────────────────────────────────── */
  function shell(url, crumb, page, overlay, modal) {
    return '<div class="frame"><div class="frame-bar"><div class="frame-dots"><i></i><i></i><i></i></div><span class="frame-url">' + url + '</span></div><div class="app' + (overlay ? ' scrim ' + (modal ? 'modal-scrim' : 'drawer-scrim') : '') + '">' +
      '<aside class="sidebar"><div class="sidebar-brand"><span class="brand-mark">OM</span><span class="ellipsis">Open Mercato</span></div><div class="sidebar-search">' + ic('search') + ' Search</div><nav class="sidebar-nav"><div class="nav-group"><span>AI agents</span>' + ic('chevron-down') + '</div><div class="nav-items"><a class="nav-item active" data-goto="s1">' + ic('home') + ' Agents</a><span class="nav-item">' + ic('refresh') + ' Traces</span><span class="nav-item">' + ic('info') + ' Playground</span></div></nav></aside>' +
      '<div class="main"><header class="topbar"><div class="topbar-left"><div class="crumbs">' + ic('home') + ic('chevron-right') + '<a data-goto="s1">Agents</a>' + ic('chevron-right') + '<span class="here">' + crumb + '</span></div></div><div class="topbar-right"><div class="topbar-search">' + ic('search') + ' Search</div><button type="button" class="icon-btn" aria-label="Notifications">' + ic('bell') + '</button><span class="avatar">NL</span></div></header><main class="page">' + page + '</main></div>' + (overlay || '') + '</div></div>';
  }
  function agentPage(body) {
    return '<div class="page-head"><div><h1 class="t-page-title">Returns triage</h1><p class="code">' + AGENT + '</p></div></div><div class="tabs"><button type="button" aria-selected="false">Overview</button><button type="button" aria-selected="false">Configuration</button><button type="button" aria-selected="true">Evaluation</button><button type="button" aria-selected="false">Files</button><button type="button" aria-selected="false">Activity</button></div>' + body;
  }
  function evalHead(n) {
    return '<div class="metrics"><div class="metric"><span class="t-hint">Latest eval pass</span><b>92%</b></div><div class="metric"><span class="t-hint">Cases</span><b>' + n + '</b></div><div class="metric"><span class="t-hint">Gate assertions</span><b>3</b></div><div class="metric"><span class="t-hint">vs previous run</span><b>+4 pts</b></div></div><div class="tabs"><button type="button" aria-selected="false">Assertions <span class="tab-count">5</span></button><button type="button" aria-selected="true">Cases <span class="tab-count">' + n + '</span></button><button type="button" aria-selected="false">Runs <span class="tab-count">8</span></button><button type="button" aria-selected="false">Regressions</button></div>';
  }
  function casesBar(live) {
    return '<div class="row" style="justify-content:space-between;flex-wrap:wrap">' + seg('Status', [['all', 'All'], ['draft', 'Draft'], ['approved', 'Approved'], ['archived', 'Archived']], live ? ui.filter : 'all', live ? 'filter' : 'noop') +
      '<div class="row" style="flex-wrap:wrap"><div class="rel">' + btn('Export', live ? 'export' : null, { sm: 1 }) + (live && ui.exportOpen ? '<div class="popover menu-pop">' + ['JSON', 'YAML'].map(function (f) { return '<div class="menu-item" role="button" tabindex="0" data-act="exportfile" data-v="' + f + '">Export as ' + f + '</div>'; }).join('') + '</div>' : '') + '</div>' + btn('Import', null, { sm: 1, go: 's3' }) + btn('New case', null, { sm: 1, v: 'primary', i: 'plus', go: 's5' }) + '</div></div>';
  }
  function casesTable(live) {
    var rows = cases.filter(function (c) { return !live || ui.filter === 'all' || c.status === ui.filter; });
    return '<div class="dt scroll-x"><table class="table"><thead><tr><th>Name</th><th>Status</th><th>Mocks</th><th>Source ID</th><th>Created</th><th></th></tr></thead><tbody>' + (rows.map(function (c) {
      var n = c.tools.length;
      return '<tr class="clickable"' + (live ? ' tabindex="0" data-act="open" data-v="' + c.id + '"' : '') + '><td class="strong">' + esc(c.name) + '</td><td>' + badge(TONE[c.status], LABEL[c.status], 1) + '</td><td>' + (n ? badge('neutral', plural(n, 'mock')) : '<span class="muted" title="Runs with live tools">—</span>') + '</td><td class="code muted">' + c.short + '</td><td class="muted num">' + c.created + '</td><td class="right">' + (live ? '<button type="button" class="icon-btn" aria-label="Open details" title="Open detail page" data-act="detail" data-v="' + c.id + '">' + ic('chevron-right') + '</button>' : '') + '</td></tr>';
    }).join('') || '<tr><td colspan="6" class="muted">No eval cases.</td></tr>') + '</tbody></table></div>';
  }
  function casesPage(live) { return agentPage(evalHead(cases.length) + casesBar(live) + casesTable(live)); }
  function drawer(title, sub, body, foot) {
    return '<div class="drawer" role="dialog" aria-label="' + esc(title) + '"><div class="drawer-head"><div class="grow"><div class="t-hint">Cases</div><div class="t-section">' + esc(title) + '</div><div class="muted">' + esc(sub) + '</div></div><button type="button" class="icon-btn" aria-label="Close" data-goto="s1">' + ic('x') + '</button></div><div class="drawer-body">' + body + '</div><div class="drawer-foot">' + foot + '</div></div>';
  }
  function jsonSec(t, v) { return '<section class="sec"><div class="sec-h">' + t + '</div>' + (v == null ? '<p class="muted" style="margin:0">No payload stored.</p>' : '<pre class="json">' + esc(pretty(v)) + '</pre>') + '</section>'; }
  function meta(c) {
    return '<div class="meta-grid">' + [['Source', c.source], ['Approved by', c.by || '—'], ['Created', c.created], ['Updated', c.updated]].map(function (m) { return '<div><div class="t-hint">' + m[0] + '</div><div>' + esc(m[1]) + '</div></div>'; }).join('') + '</div>';
  }

  /* ── Screens ─────────────────────────────────────────────────── */
  var eds = {}, form = { create: null, edit: null, conflict: null };
  function resetCreate() { eds.create = editor('tool', []); form.create = { name: '', input: '', expected: '', err: {} }; }
  function resetEdit() { var c = cur(); eds.edit = editor('tool', c.tools); if (eds.edit.rows[0]) eds.edit.rows[0].open = true; form.edit = { name: c.name, expected: c.expected == null ? '' : pretty(c.expected), err: {} }; }
  function resetFixed() {
    eds.raw = editor('tool', []); eds.raw.mode = 'raw';
    eds.raw.raw = '{\n  "tools": [\n    {\n      "id": "order",\n      "tool": "sales.get_order",\n      "match": "any",\n      "args": { "orderId": "SO-10482" },\n      "output": { "status": "delivered" }\n    }\n  ],\n  "stopAtStep": "manager_approval"\n}';
    eds.conflict = editor('tool', cases[0].tools); eds.conflict.rows[1].open = true;
    eds.conflict.rows[1].output = pretty({ autoApproveLimit: '750.00', currency: 'EUR' });
    form.conflict = { gone: false };
    eds.wfapi = editor('api', [
      { id: 'quote', method: 'GET', urlPrefix: '/api/sales/refund-quotes', stepId: 'fetch_refund_quote', match: 'strict', response: { status: 200, body: { amount: '1240.00', currency: 'EUR' } }, required: true },
      { id: 'notify', method: 'POST', url: '/api/messages/send', stepId: 'send_confirmation', match: 'any', error: 'upstream timeout', required: false }
    ]); eds.wfapi.rows[0].open = true;
    eds.wftool = editor('tool', cases[0].tools.slice(0, 1));
  }
  function editBody(key, f) {
    var c = cur();
    return (c.status === 'approved' ? alertBox('warning', 'Saving changes returns this case to draft', 'It leaves evaluation runs until someone approves it again. Changing only the name keeps the approval.') : '') +
      field('Name', '<input class="input" aria-label="Name" data-form="edit" data-f="name" value="' + esc(f.name) + '">') + jsonSec('Input', c.input) +
      field('Expected (JSON)', '<textarea class="textarea code" rows="5" spellcheck="false" aria-label="Expected (JSON)" data-form="edit" data-f="expected">' + esc(f.expected) + '</textarea>', f.err.expected ? '<div class="field-error" role="alert">' + f.err.expected + '</div>' : '') + editorView(key);
  }
  var foot = '<span class="t-hint row" style="margin-right:auto"><span class="kbd">⌘</span><span class="kbd">Enter</span></span>';

  var S = {
    s1: function () { return shell('/backend/agents/' + AGENT + '?tab=evaluation&amp;section=cases', 'Returns triage', casesPage(true)); },
    s2: function () {
      var b = ui.s2 === 'denied' ? alertBox('info', 'You don’t have permission to view evaluations.') :
        ui.s2 === 'loading' ? evalHead('—') + casesBar(false) + '<div class="empty" role="status"><span class="muted">Loading cases…</span></div>' :
          evalHead(0) + casesBar(false) + '<div class="empty"><div class="empty-icon">' + ic('info') + '</div><div class="strong">No cases yet</div><div class="muted">Capture a case to evaluate this agent against.</div></div>';
      return '<div class="variants">' + seg('State', [['empty', 'Empty'], ['loading', 'Loading'], ['denied', 'No access']], ui.s2, 's2') + '</div>' + shell('/backend/agents/' + AGENT, 'Returns triage', agentPage(b));
    },
    s3: function () {
      var m = ui.imp, mixed = m.kind === 'mixed', body;
      if (!m.picked) body = '<div class="drop"><div class="strong">Choose an eval-set file or drag and drop it here.</div><div class="t-hint">JSON or YAML (.json, .yaml, .yml).</div>' + btn('Browse file', 'pick', { sm: 1 }) + '</div><textarea class="textarea code" rows="4" aria-label="Eval-set text" placeholder="…or paste the JSON or YAML here"></textarea>';
      else body = '<div class="filebar">' + ic('save') + '<span class="grow strong ellipsis">' + (mixed ? 'returns-triage.yaml' : 'returns-triage-old.yaml') + '</span>' + iconBtn(ic('x'), 'Remove file', 'unpick') + '</div>' +
        (mixed ? '<div class="preview"><div class="preview-h"><div><span class="strong">3 mocks in 2 cases</span> <span class="muted">will be saved</span></div>' + btn(m.open ? 'Hide' : 'Show', 'preview', { sm: 1, v: 'ghost' }) + '</div>' + (m.open ? '<ul><li><div class="strong">damaged-parcel-photo</div><span class="code muted">sales.get_order (strict), sales.get_refund_policy (any)</span></li><li><div class="strong">stock-unavailable</div><span class="code muted">catalog.get_stock (ordered, error)</span></li></ul>' : '') + '</div>' +
          alertBox('warning', 'Fixtures in 1 case will not be saved', 'Fixtures are recordings in local files. Run the file with CLI --cases to use them.', '<div class="code">recorded-long-dialog</div>') : '<div class="t-hint">This file has no mocks.</div>');
      body += check(m.approve, 'approve', 'Approve imported cases', 'Without this, imported cases are drafts and must be approved before they count in runs.');
      return '<div class="variants"><span class="muted">Sample file:</span>' + seg('Sample file', [['mixed', 'Mocks and fixtures'], ['old', 'Older file without mocks']], m.kind, 'impkind') + '</div>' + shell('/backend/agents/' + AGENT, 'Returns triage', casesPage(false), modal(body, btn('Cancel', null, { go: 's1' }) + btn('Import', 'doimport', { v: 'primary', disabled: !m.picked })), true);
    },
    s4: function () {
      return shell('/backend/agents/' + AGENT, 'Returns triage', casesPage(false), modal('<div class="filebar">' + ic('save') + '<span class="grow strong">returns-triage-broken.yaml</span>' + iconBtn(ic('x'), 'Remove file', 'toimport') + '</div>' +
        alertBox('error', 'The eval-set file is invalid.', '', '<ul style="margin:0.25rem 0 0;padding-left:1rem" class="t-hint"><li><span class="code">cases.0.mocks.tools.0.args</span>: a strict mock must declare args</li><li><span class="code">cases.0.mocks.tools.2.error</span>: a mock must declare exactly one of output or error</li><li><span class="code">cases.3.mocks</span>: mocks are 312 KB, above the 256 KB limit for one case</li></ul>') + check(false, 'noop', 'Approve imported cases'), btn('Cancel', null, { go: 's1' }) + btn('Import', null, { v: 'primary', disabled: 1 })), true);
    },
    s5: function () {
      var f = form.create;
      function err(k) { return f.err[k] ? '<div class="field-error" role="alert">' + f.err[k] + '</div>' : ''; }
      return shell('/backend/agents/' + AGENT, 'Returns triage', casesPage(false), drawer('New eval case', 'Returns triage',
        field('Name', '<input class="input" aria-label="Name" data-form="create" data-f="name" value="' + esc(f.name) + '">', '<div class="t-hint">Optional label shown in the cases list.</div>') +
        field('Input (JSON) <span class="req">*</span>', '<textarea class="textarea code" rows="4" spellcheck="false" aria-label="Input (JSON)" placeholder="{ &quot;returnId&quot;: &quot;RET-2060&quot; }" data-form="create" data-f="input">' + esc(f.input) + '</textarea>', err('input')) +
        field('Expected (JSON)', '<textarea class="textarea code" rows="4" spellcheck="false" aria-label="Expected (JSON)" data-form="create" data-f="expected">' + esc(f.expected) + '</textarea>', err('expected')) + editorView('create'),
        foot + btn('Cancel', 'cancelcreate') + btn('Create case', 'savecreate', { v: 'primary', i: 'save' })));
    },
    s6: function () {
      var c = cur();
      return shell('/backend/agents/' + AGENT, 'Returns triage', casesPage(false), drawer('Evaluation case', 'Returns triage',
        '<div class="row" style="flex-wrap:wrap">' + badge(TONE[c.status], LABEL[c.status], 1) + '<span class="t-hint">' + c.source + '</span><span class="code muted">' + c.short + '</span></div><section class="sec"><div class="sec-h">Name</div><div>' + esc(c.name) + '</div></section>' + jsonSec('Input', c.input) + jsonSec('Expected', c.expected) +
        '<section class="sec"><div class="sec-h"><span>Mocks <span class="tab-count">' + c.tools.length + '</span></span></div>' + mocksRead(c.tools) + '</section><section class="sec"><div class="sec-h">Provenance</div>' + meta(c) + '</section>',
        btn('Back to eval cases', null, { go: 's1' }) + (c.status !== 'archived' ? btn('Edit', 'edit', { i: 'pencil' }) : '') + (c.status === 'draft' ? btn('Approve', 'approvecase', { v: 'primary', i: 'check' }) : '') + (c.status !== 'archived' ? btn('Archive', 'archivecase') : '')));
    },
    s7: function () { return shell('/backend/agents/' + AGENT, 'Returns triage', casesPage(false), drawer('Edit evaluation case', 'Returns triage', editBody('edit', form.edit), foot + btn('Cancel', 'canceledit') + btn('Save', 'saveedit', { v: 'primary', i: 'check' }))); },
    s8: function () { return shell('/backend/agents/' + AGENT, 'Returns triage', casesPage(false), drawer('Edit evaluation case', 'Returns triage', editorView('raw'), foot + btn('Cancel', null, { go: 's6' }) + btn('Save', 'saveraw', { v: 'primary', i: 'check' }))); },
    s9: function () {
      var bar = form.conflict.gone ? '' : '<div class="alert alert-error conflict" role="alert">' + ic('warn') + '<div class="grow"><div class="alert-title">Record changed</div><div>Someone else saved this case after you opened it. Your changes are not saved.</div></div>' + btn('Refresh', 'refresh', { sm: 1, i: 'refresh' }) + iconBtn(ic('x'), 'Dismiss', 'dismiss') + '</div>';
      return shell('/backend/agents/' + AGENT, 'Returns triage', casesPage(false), drawer('Edit evaluation case', 'Returns triage', editorView('conflict'), foot + btn('Cancel', null, { go: 's6' }) + btn('Save', 'conflictagain', { v: 'primary', i: 'check' })).replace('<div class="drawer-foot">', bar + '<div class="drawer-foot">'));
    },
    s10: function () {
      var c = cur();
      function card(h) { return '<section class="card card-pad">' + h + '</section>'; }
      return shell('/backend/eval-cases/' + c.short, 'Eval case', '<div>' + btn('Back to eval cases', null, { sm: 1, go: 's1' }) + '</div>' +
        card('<div class="page-head"><div><div class="row">' + badge(TONE[c.status], LABEL[c.status], 1) + '<span class="t-hint">' + c.source + '</span></div><h1 class="t-page-title" style="margin-top:0.5rem">Returns triage</h1><p class="code">' + AGENT + ' · ' + c.short + '</p></div><div class="page-actions">' + (c.status === 'draft' ? btn('Approve', 'approvecase', { sm: 1, v: 'primary', i: 'check' }) : '') + (c.status !== 'archived' ? btn('Archive', 'archivecase', { sm: 1 }) : '') + btn('Run this case', 'run', { sm: 1 }) + '</div></div>') +
        '<div class="cols">' + card(jsonSec('Input', c.input)) + card(jsonSec('Expected', c.expected)) + '</div>' +
        card('<div class="sec"><div class="sec-h"><span>Mocks <span class="tab-count">' + c.tools.length + '</span></span>' + (c.status !== 'archived' ? btn('Edit', 'edit', { sm: 1, i: 'pencil' }) : '') + '</div>' + (c.tools.length ? '<div class="t-hint">A tool call without a mock fails the trial.</div>' : '') + mocksRead(c.tools) + '</div>') +
        card('<div class="sec"><div class="sec-h">Assertion overrides</div><p class="muted" style="margin:0">This case uses the suite-level assertion set.</p></div>') + card('<div class="sec"><div class="sec-h">Metadata</div>' + meta(c) + '</div>'));
    },
    s11: function () {
      var wf = ui.wf === 'workflow', tab = wf ? ui.wfTab : 'tools', body;
      if (tab === 'tools') body = editorView('wftool');
      else if (tab === 'api') body = editorView('wfapi');
      else body = alertBox('info', 'Illustration only', 'The format for tasks and signals is not designed yet.') + '<div class="mocks">' + [['User task', 'manager_approval', 'completes with approved'], ['Signal', 'parcel_received', 'sent after 1st wait']].map(function (r) { return '<div class="mock"><div class="mock-h"><span class="mock-t"><span class="t-hint">' + r[0] + '</span><span class="name">' + r[1] + '</span>' + badge('neutral', r[2]) + '</span></div></div>'; }).join('') + '</div>';
      var tabs = wf ? '<div class="tabs" role="tablist">' + [['api', 'API calls', eds.wfapi.rows.length], ['tools', 'Agent tools', eds.wftool.rows.length], ['tasks', 'User tasks & signals', 2]].map(function (t) { return '<button type="button" role="tab" aria-selected="' + (t[0] === tab) + '" data-act="wftab" data-v="' + t[0] + '">' + esc(t[1]) + ' <span class="tab-count">' + t[2] + '</span></button>'; }).join('') + '</div>' : '';
      var run = wf ? '<section class="sec"><div class="sec-h">Run settings</div>' + field('Stop after step', '<select class="select" aria-label="Stop after step"><option>Run to the end</option>' + STEPS.map(function (s) { return '<option>' + s + '</option>'; }).join('') + '</select>', '<div class="t-hint">Kept apart from mocks: it sets how far to run, not what to answer.</div>') + '</section>' : '';
      return '<div class="variants"><span class="muted">Case type:</span>' + seg('Case type', [['agent', 'Agent (first version)'], ['workflow', 'Workflow (future)']], ui.wf, 'wf') + '</div>' + shell(wf ? '/backend/… (location not decided)' : '/backend/agents/' + AGENT, wf ? 'Return approval workflow' : 'Returns triage', wf ? '<div class="page-head"><div><h1 class="t-page-title">Return approval</h1><p>Workflow</p></div></div>' : casesPage(false), drawer('Edit evaluation case', wf ? 'Return approval · Future' : 'Returns triage', tabs + body + run, btn('Cancel', null, { go: 's1' }) + btn('Save', 'illustr', { v: 'primary', i: 'check' })));
    }
  };
  function modal(body, actions) {
    return '<div class="modal" role="dialog" aria-label="Import eval set"><div class="modal-head"><div class="t-section">Import eval set</div><div class="muted">Upload or paste an eval-set file (JSON or YAML) for this agent. Cases and assertions are matched by key.</div></div><div class="modal-body">' + body + '</div><div class="modal-foot"><span class="t-hint row"><span class="kbd">⌘</span><span class="kbd">Enter</span></span><div class="row">' + actions + '</div></div></div>';
  }

  var INFO = [
    ['s1', 'Cases tab', 'See at a glance which cases use mocks.', ['US-1'], ['Click a row to open the drawer. The arrow opens the detail page.', 'The badge needs a plain count column. The list never reads encrypted mocks.', 'Export already includes approved cases only. Mocks travel with them, so the menu does not change.']],
    ['s2', 'Cases tab: empty, loading, no access', 'Existing states, unchanged by mocks.', ['US-1'], []],
    ['s3', 'Import eval set', 'Know what will be saved before importing.', ['US-4'], ['Browse picks the sample file selected above the frame.', 'Import the older file to see mocks kept in the database, with a short notice in the result message.', 'Fixtures stay file-only, so they get their own warning.']],
    ['s4', 'Import: invalid mocks', 'Find the exact field to fix in the file.', ['US-4'], ['Nothing is saved when the file has an error.']],
    ['s5', 'Drawer: create a case', 'Add mocks while creating a case.', ['US-2'], ['Try saving with empty fields to see the errors.', 'Add a mock with {"password": "x"} as output to see the secret warning. It does not block saving.', 'Arguments appear only for Strict. The current schema rejects them in other modes.']],
    ['s6', 'Drawer: view a case', 'Review mocks next to input and expected output.', ['US-5'], ['Shows the case last opened from the list.']],
    ['s7', 'Drawer: edit a case', 'Change mocks and know what it does to the approval.', ['US-3'], ['Save an approved case after changing a mock: it returns to draft in the list.', 'Input stays read-only, as today.']],
    ['s8', 'Drawer: JSON mode with errors', 'Paste or edit mocks as text.', ['US-3'], ['Visual mode stays locked until the JSON is valid, so nothing is lost.', 'Remove args and stopAtStep to clear the errors.']],
    ['s9', 'Drawer: someone else saved first', 'Keep your work when the case changed in the meantime.', ['US-3'], ['Uses the existing conflict bar. Refresh loads the saved version and drops your edits.']],
    ['s10', 'Eval case detail page', 'Review everything on one page.', ['US-5'], ['Edit opens the same drawer. The page itself has no editing today.', 'Run this case is visible with the eval.run permission. Only approved cases can run.']],
    ['s11', 'Future: workflow case', 'The same editor for a workflow.', ['US-6'], ['Not part of the first version. The API fields follow the CALL_API mock schema on main.', 'Where workflow cases live, and how a case points to a workflow, is still open.']]
  ];
  var drawing = false, pointer = false, late = null;
  function draw(id) {
    var h = document.querySelector('#' + id + ' .slot'); if (!h) return;
    var d = h.querySelector('.drawer-body'), top = d ? d.scrollTop : 0, a = document.activeElement, sel = '', pos = null, end = null;
    if (a && h.contains(a) && a.hasAttribute('data-f')) {
      sel = ['data-f', 'data-ed', 'data-i', 'data-form'].map(function (n) { return a.hasAttribute(n) ? '[' + n + '="' + a.getAttribute(n) + '"]' : ''; }).join('');
      pos = a.selectionStart; end = a.selectionEnd;
    }
    drawing = true;
    h.innerHTML = S[id]();
    d = h.querySelector('.drawer-body'); if (d) d.scrollTop = top;
    var n = sel && h.querySelector(sel);
    if (n) { n.focus({ preventScroll: true }); if (n.setSelectionRange && pos != null) n.setSelectionRange(pos, end); }
    drawing = false;
    window.dispatchEvent(new Event('resize'));
  }
  function drawAll() { INFO.forEach(function (s) { draw(s[0]); }); }
  var EDSCREEN = { create: 's5', edit: 's7', raw: 's8', conflict: 's9', wfapi: 's11', wftool: 's11' };

  resetCreate(); resetEdit(); resetFixed();
  document.getElementById('screens').innerHTML = INFO.map(function (s, i) {
    return '<section class="screen" id="' + s[0] + '"><div class="screen-meta"><h2>' + (i + 1) + '. ' + s[1] + '</h2><p>' + s[2] + '</p><div class="screen-refs">' + s[3].map(function (r) { return '<span class="ref">' + r + '</span>'; }).join('') + '</div></div><div class="slot"></div><div class="notes">' + s[4].map(function (n, j) { return '<div class="note"><b>' + (j + 1) + '</b><span>' + esc(n) + '</span></div>'; }).join('') + '</div></section>';
  }).join('');
  document.querySelector('.screen-nav').innerHTML = INFO.map(function (s, i) { return '<a href="#' + s[0] + '">' + (i + 1) + ' ' + ['Cases', 'Empty states', 'Import', 'Import errors', 'Create', 'View', 'Edit', 'JSON mode', 'Conflict', 'Detail page', 'Workflow (future)'][i] + '</a>'; }).join('');
  drawAll();

  /* ── Behaviour ───────────────────────────────────────────────── */
  var timer;
  function toast(tone, title, text) {
    var o = document.querySelector('.p-toast'); if (o) o.remove();
    var d = document.createElement('div'); d.className = 'p-toast'; d.setAttribute('role', 'status'); d.innerHTML = alertBox(tone, title, text); document.body.appendChild(d);
    clearTimeout(timer); timer = setTimeout(function () { d.remove(); }, 6000);
  }
  function go(id) {
    var a = document.createElement('button'); a.setAttribute('data-goto', id); a.hidden = true; document.querySelector('.frame').appendChild(a); a.click(); a.remove();
  }
  function sameJson(a, b) { return JSON.stringify(canon(a)) === JSON.stringify(canon(b)); }
  function canon(v) { if (Array.isArray(v)) return v.map(canon); if (v && typeof v === 'object') { var o = {}; Object.keys(v).sort().forEach(function (k) { o[k] = canon(v[k]); }); return o; } return v; }
  function showErrors(key) { var ed = eds[key]; ed.touched = true; ed.rows.forEach(function (r) { if (Object.keys(rowErrors(r)).length) r.open = true; }); draw(EDSCREEN[key]); var bad = document.querySelector('#' + EDSCREEN[key] + ' .input-invalid, #' + EDSCREEN[key] + ' .field-error'); if (bad) { bad.scrollIntoView({ block: 'center' }); if (bad.focus) bad.focus(); } }

  var A = {
    noop: function () {},
    filter: function (v) { ui.filter = v; draw('s1'); },
    export: function () { ui.exportOpen = !ui.exportOpen; draw('s1'); },
    exportfile: function (v) { ui.exportOpen = false; draw('s1'); var a = cases.filter(function (c) { return c.status === 'approved'; }); toast('success', 'Exported as ' + v, plural(a.length, 'approved case') + ', ' + plural(a.reduce(function (n, c) { return n + c.tools.length; }, 0), 'mock') + '. (Prototype: no file is created.)'); },
    open: function (v) { ui.current = v; resetEdit(); drawAll(); go('s6'); },
    detail: function (v) { ui.current = v; resetEdit(); drawAll(); go('s10'); },
    s2: function (v) { ui.s2 = v; draw('s2'); },
    impkind: function (v) { ui.imp = { picked: true, kind: v, open: false, approve: ui.imp.approve }; draw('s3'); },
    pick: function () { ui.imp.picked = true; draw('s3'); }, unpick: function () { ui.imp.picked = false; draw('s3'); }, preview: function () { ui.imp.open = !ui.imp.open; draw('s3'); }, approve: function () { ui.imp.approve = !ui.imp.approve; draw('s3'); },
    toimport: function () { ui.imp.picked = false; draw('s3'); go('s3'); },
    doimport: function () {
      if (!ui.imp.picked) return;
      var st = ui.imp.approve ? 'approved' : 'draft', now = 'Dec 31, 2026, 12:00';
      if (ui.imp.kind === 'mixed') {
        if (cases.some(function (c) { return c.key === 'damaged-parcel-photo'; })) toast('success', 'Eval set imported', '3 unchanged cases.');
        else {
          var add = [['damaged-parcel-photo', 'Damaged parcel with photo', [{ id: 'sales.get_order#0', tool: 'sales.get_order', match: 'strict', args: { orderId: 'SO-10511' }, output: { id: 'SO-10511', total: '89.00', currency: 'EUR' }, required: true }, { id: 'sales.get_refund_policy#0', tool: 'sales.get_refund_policy', match: 'any', output: { autoApproveLimit: '500.00' }, required: false }]], ['stock-unavailable', 'Exchange, item out of stock', [{ id: 'catalog.get_stock#0', tool: 'catalog.get_stock', match: 'ordered', error: 'warehouse unavailable', required: false }]], ['recorded-long-dialog', 'Long dialog', []]];
          add.forEach(function (a, i) { cases.push({ id: 'n' + i, key: a[0], short: 'a4' + i + 'f19c' + i, name: a[1], status: st, source: 'File', created: now, updated: now, by: st === 'approved' ? 'Nora Lind' : null, input: { returnId: 'RET-21' + i + '0' }, expected: { decision: 'approve' }, tools: a[2] }); });
          toast('warning', 'Eval set imported', '3 new cases, 3 mocks saved. Fixtures in 1 case were not saved.');
        }
      } else toast('success', 'Eval set imported', '2 unchanged cases. Kept existing mocks in 1 case, because the file has none.');
      ui.imp = { picked: false, kind: ui.imp.kind, open: false, approve: false }; ui.filter = 'all'; drawAll(); go('s1');
    },
    cancelcreate: function () { resetCreate(); draw('s5'); go('s1'); },
    savecreate: function () {
      var f = form.create; f.err = {};
      if (!f.input.trim()) f.err.input = 'Input is required.'; else if (!parse(f.input).ok) f.err.input = 'Input must be valid JSON.';
      if (f.expected.trim() && !parse(f.expected).ok) f.err.expected = 'Expected must be valid JSON.';
      if (!valid(eds.create) || Object.keys(f.err).length) return showErrors('create');
      var id = 'm' + Date.now();
      cases.unshift({ id: id, short: 'd' + String(Date.now()).slice(-7), name: f.name.trim() || 'Unnamed case', status: 'draft', source: 'Manual', created: 'Dec 31, 2026, 12:00', updated: 'Dec 31, 2026, 12:00', by: null, input: parse(f.input).v, expected: f.expected.trim() ? parse(f.expected).v : null, tools: toJson(eds.create).tools });
      ui.filter = 'all'; resetCreate(); drawAll(); go('s1'); toast('success', 'Eval case created.');
    },
    edit: function () { resetEdit(); draw('s7'); go('s7'); },
    canceledit: function () { resetEdit(); draw('s7'); go('s6'); },
    saveedit: function () {
      var c = cur(), f = form.edit; f.err = {};
      if (f.expected.trim() && !parse(f.expected).ok) f.err.expected = 'Expected must be valid JSON.';
      if (!valid(eds.edit) || f.err.expected) return showErrors('edit');
      var tools = toJson(eds.edit).tools, expected = f.expected.trim() ? parse(f.expected).v : null;
      var changed = !sameJson(tools, c.tools) || !sameJson(expected, c.expected), demote = changed && c.status === 'approved';
      c.name = f.name.trim() || 'Unnamed case'; c.tools = tools; c.expected = expected; c.updated = 'Dec 31, 2026, 12:00';
      if (demote) { c.status = 'draft'; c.by = null; }
      resetEdit(); drawAll(); go('s6'); toast('success', 'Case saved.', demote ? 'It is a draft again and needs approval.' : '');
    },
    approvecase: function () { var c = cur(); c.status = 'approved'; c.by = 'Nora Lind'; resetEdit(); drawAll(); toast('success', 'Eval case approved.'); },
    archivecase: function () { cur().status = 'archived'; drawAll(); toast('success', 'Eval case archived.'); },
    run: function () { if (cur().status !== 'approved') toast('error', 'Could not start the evaluation run.', 'Only approved cases can run.'); else toast('success', 'Evaluation run started.', '(Prototype: nothing runs.)'); },
    saveraw: function () { if (rawErrors(eds.raw).errs.length) { document.querySelector('#s8 textarea').focus(); toast('error', 'Fix the JSON before saving.'); } else toast('success', 'Case saved.', '(Prototype: this screen does not change the list.)'); },
    dismiss: function () { form.conflict.gone = true; draw('s9'); },
    refresh: function () { form.conflict.gone = true; eds.conflict = editor('tool', cases[0].tools); draw('s9'); toast('success', 'Latest version loaded.'); },
    conflictagain: function () { form.conflict.gone = false; draw('s9'); },
    illustr: function () { toast('info', 'Preview only', 'This screen does not save.'); },
    wf: function (v) { ui.wf = v; draw('s11'); }, wftab: function (v) { ui.wfTab = v; draw('s11'); }
  };
  var E = {
    row: function (ed, r) { r.open = !r.open; ed.picker = -1; }, match: function (ed, r, v) { r.match = v; }, res: function (ed, r, v) { r.res = v; }, required: function (ed, r) { r.required = !r.required; },
    pick: function (ed, r, v) { r.tool = v; r.id = ''; r.id = nextId(ed, v); ed.picker = -1; },
    remove: function (ed, r, v, i) { ed.rows.splice(i, 1); ed.picker = -1; },
    move: function (ed, r, v, i) { var to = i + Number(v); if (to < 0 || to >= ed.rows.length) return; ed.rows.splice(i, 1); ed.rows.splice(to, 0, r); },
    add: function (ed) { ed.rows.forEach(function (r) { r.open = false; }); var r = ed.kind === 'api' ? apiRowFrom({ id: nextId(ed, 'api'), url: '', response: { status: 200, body: {} } }) : rowFrom({ id: nextId(ed, 'mock'), tool: '', match: 'any', output: {}, required: false }); r.open = true; ed.rows.push(r); ed.touched = false; },
    mode: function (ed, r, v) {
      if (v === ed.mode) return;
      if (v === 'raw') { ed.raw = pretty(toJson(ed)); ed.mode = 'raw'; }
      else if (applyRaw(ed)) ed.mode = 'visual'; else toast('error', 'Fix the JSON to use the visual editor.');
    }
  };
  function commenting() { return document.body.classList.contains('proto-comment') || document.documentElement.classList.contains('proto-comment'); }
  function act(el) {
    var name = el.getAttribute('data-act'), key = el.getAttribute('data-ed'), v = el.getAttribute('data-v');
    if (key && E[name]) {
      var ed = eds[key], i = Number(el.getAttribute('data-i')); E[name](ed, ed.rows[i], v, i);
      var sel = '#' + EDSCREEN[key] + ' [data-act="' + name + '"]' + (v ? '[data-v="' + v + '"]' : '') + (el.hasAttribute('data-i') ? '[data-i="' + (name === 'move' ? i + Number(v) : i) + '"]' : '') + '[data-ed="' + key + '"]';
      draw(EDSCREEN[key]);
      var f = name === 'add' ? document.querySelector('#' + EDSCREEN[key] + ' .mock:last-child [data-f]') : document.querySelector(sel);
      if (f) { f.focus(); if (name === 'add' && f.matches('input[data-f="tool"]')) openPicker(f); }
    } else if (A[name]) A[name](v);
  }
  document.addEventListener('click', function (ev) {
    if (commenting()) return;
    var el = ev.target.closest('[data-act]');
    if (el) { if (!el.disabled) act(el); return; }
    if (ev.target.matches('input[data-f="tool"]')) openPicker(ev.target);
    if (!ev.target.closest('.picker')) Object.keys(eds).forEach(function (k) { if (eds[k].picker >= 0) { eds[k].picker = -1; draw(EDSCREEN[k]); } });
    if (ui.exportOpen) { ui.exportOpen = false; draw('s1'); }
  });
  function openPicker(el) {
    var ed = eds[el.getAttribute('data-ed')], i = Number(el.getAttribute('data-i'));
    if (ed.picker !== i) { ed.picker = i; draw(EDSCREEN[el.getAttribute('data-ed')]); }
  }
  document.addEventListener('focusin', function (ev) {
    if (!drawing && !pointer && !commenting() && ev.target.matches && ev.target.matches('input[data-f="tool"]')) openPicker(ev.target);
  });
  document.addEventListener('focusout', function (ev) {
    var el = ev.target; if (drawing || pointer || !el.closest || !el.closest('.picker') || (ev.relatedTarget && el.closest('.picker').contains(ev.relatedTarget))) return;
    var key = el.closest('.picker').querySelector('input').getAttribute('data-ed'); setTimeout(function () { eds[key].picker = -1; draw(EDSCREEN[key]); }, 0);
  });
  document.addEventListener('pointerdown', function () { pointer = true; }, true);
  ['pointerup', 'pointercancel'].forEach(function (n) { document.addEventListener(n, function () { setTimeout(function () { pointer = false; if (late) { var k = late; late = null; draw(EDSCREEN[k]); } }, 0); }, true); });
  document.addEventListener('input', function (ev) {
    var el = ev.target, f = el.getAttribute && el.getAttribute('data-f'); if (!f) return;
    if (el.getAttribute('data-form')) { form[el.getAttribute('data-form')][f] = el.value; return; }
    var key = el.getAttribute('data-ed'), ed = eds[key];
    if (f === 'raw') { ed.raw = el.value; var res = rawErrors(ed); document.querySelector('#' + EDSCREEN[key] + ' [data-rawerr]').innerHTML = rawErrView(res); el.classList.toggle('input-invalid', !!res.errs.length); return; }
    var r = ed.rows[Number(el.getAttribute('data-i'))]; r[f] = el.value;
    if (f === 'tool') { r.id = ''; r.id = nextId(ed, r.tool.trim() || 'mock'); ed.picker = Number(el.getAttribute('data-i')); draw(EDSCREEN[key]); }
  });
  document.addEventListener('change', function (ev) {
    var el = ev.target, key = el.getAttribute && el.getAttribute('data-ed'); if (drawing || !key || el.getAttribute('data-f') === 'raw') return;
    if (pointer) late = key; else setTimeout(function () { draw(EDSCREEN[key]); }, 0);
  });
  document.addEventListener('keydown', function (ev) {
    if (commenting()) return;
    var scr = ev.target.closest && ev.target.closest('.screen'), id = scr && scr.id;
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches && ev.target.matches('tr[data-act],div[data-act]')) { ev.preventDefault(); act(ev.target); return; }
    if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') { var s = { s3: 'doimport', s5: 'savecreate', s7: 'saveedit', s8: 'saveraw', s9: 'conflictagain' }[id]; if (s) { ev.preventDefault(); A[s](); } }
    if (ev.key === 'Escape' && id) {
      var open = Object.keys(eds).find(function (k) { return eds[k].picker >= 0; });
      if (open) { eds[open].picker = -1; draw(EDSCREEN[open]); return; }
      if (id === 's5') A.cancelcreate(); else if (id === 's7') A.canceledit(); else if (id === 's3' || id === 's4' || id === 's6' || id === 's11') go('s1'); else if (id === 's8' || id === 's9') go('s6');
    }
  });
})();
