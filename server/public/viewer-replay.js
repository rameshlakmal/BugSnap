// Player: the Replay tab. Turns the recording's steps into a test (steps + checks), lets you edit
// it, replays it through the BugSnap extension, and exports it as a Playwright spec.
// The test is saved on the server (PUT /api/recordings/:id/replay); on a public share player it
// can still be edited and exported, but not saved or replayed.
import { buildTest, normalizeTest, toPlaywright, specFileName, describeCheck, targetLabel, CHECK_KINDS, rebase, normalizeCheck, parseDesignCss, styleLabel, STYLE_PROPS, STYLE_PROP_NAMES, ALIGN_RULES } from './replay-model.js';

/**
 * ctx: { $, h, icon, rec(), local, recordingId, copyText, flash, refresh() }
 * Returns { render(), onShow() }.
 */
export function createReplay(ctx) {
  const { $, h, icon } = ctx;
  let test = null;
  let savedJson = '';
  let saveTimer = null;
  let extension = null; // null = not asked yet, false = not there, true = there
  let adding = null; // the "Add a check" form state

  const rec = () => ctx.rec();

  function load(force = false) {
    const r = rec();
    if (!r) return;
    if (test && !force) return;
    const saved = r.replay?.test ? normalizeTest(r.replay.test) : null;
    test = saved || buildTest(r);
    savedJson = saved ? JSON.stringify(saved) : '';
  }

  // ---------------------------------------------------------------- saving

  /** redraw false: while typing in a field (a redraw would take the cursor away). */
  function changed(redraw = true) {
    if (redraw) renderEditor();
    if (!ctx.local) return;
    clearTimeout(saveTimer);
    $('rpSaved').textContent = 'Saving…';
    saveTimer = setTimeout(save, 600);
  }

  async function save() {
    if (!ctx.local) return; // share player: the bucket has no API
    const json = JSON.stringify(test);
    if (json === savedJson) return ($('rpSaved').textContent = 'Saved');
    try {
      const res = await fetch(`/api/recordings/${encodeURIComponent(ctx.recordingId)}/replay`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ test }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Error ${res.status}`);
      const body = await res.json();
      savedJson = json;
      const r = rec();
      if (r) r.replay = { ...(r.replay || {}), ...body };
      $('rpSaved').textContent = 'Saved';
    } catch (err) {
      $('rpSaved').textContent = `Not saved: ${err.message}`;
    }
  }

  // ---------------------------------------------------------------- extension

  function askExtension() {
    if (!ctx.local || extension !== null) return;
    const onPong = (e) => {
      if (e.source !== window || e.data?.source !== 'bugsnap-ext' || e.data.type !== 'pong') return;
      window.removeEventListener('message', onPong);
      extension = e.data.replay === true ? true : 'old';
      renderActions();
    };
    window.addEventListener('message', onPong);
    window.postMessage({ source: 'bugsnap-page', type: 'ping' }, location.origin);
    setTimeout(() => {
      window.removeEventListener('message', onPong);
      if (extension === null) {
        extension = false;
        renderActions();
      }
    }, 1500);
  }

  function startReplay() {
    if (!ctx.local) return;
    const btn = $('rpRun');
    btn.disabled = true;
    const req = Math.random().toString(36).slice(2);
    const r = rec();
    const done = (error) => {
      window.removeEventListener('message', onAck);
      clearTimeout(timer);
      btn.disabled = false;
      $('rpRunNote').textContent = error || 'Opened the replay window. Choose how to click there, then press Replay.';
    };
    const onAck = (e) => {
      if (e.source !== window || e.data?.source !== 'bugsnap-ext' || e.data.type !== 'replay-ack' || e.data.req !== req) return;
      done(e.data.error);
    };
    const timer = setTimeout(() => done('The BugSnap extension did not answer. Reload this page and try again.'), 8000);
    window.addEventListener('message', onAck);
    // Save first, so the run is stored against the test it ran.
    clearTimeout(saveTimer);
    save().finally(() => window.postMessage({ source: 'bugsnap-page', type: 'replay', req, id: ctx.recordingId, test, title: r?.meta?.title || '', issues: (r?.github || []).map((g) => ({ url: g.url, number: g.number, repo: g.repo })) }, location.origin));
  }

  // ---------------------------------------------------------------- export

  function spec() {
    const r = rec();
    return toPlaywright(test, { link: r?.shareUrl || (ctx.local ? location.origin + location.pathname : location.href.split('#')[0]) });
  }

  function download() {
    const blob = new Blob([spec()], { type: 'text/plain' });
    const a = h('a', { href: URL.createObjectURL(blob), download: specFileName(test) });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  // ---------------------------------------------------------------- rendering

  function render() {
    const r = rec();
    if (!r || !$('pane-replay')) return;
    if (r.status !== 'ready' && !r.events?.length) {
      $('rpBody').replaceChildren(h('p', { class: 'rp-empty' }, 'Replay is ready when the recording has finished processing.'));
      return;
    }
    load();
    renderActions();
    renderRuns();
    renderEditor();
  }

  function renderActions() {
    if (!$('rpActions')) return;
    const canRun = ctx.local && extension === true;
    $('rpRun').hidden = !ctx.local;
    $('rpRun').disabled = !canRun || !test?.steps.some((s) => s.on);
    const note = !ctx.local
      ? 'Replaying needs the BugSnap server: open this recording in your own player. The Playwright test works anywhere.'
      : extension === false
        ? 'Replaying needs the BugSnap extension in this browser.'
        : extension === 'old'
          ? 'Update the BugSnap extension (Settings → About) to replay from here.'
          : '';
    if (!$('rpRunNote').dataset.sticky) $('rpRunNote').textContent = note;
  }

  function renderRuns() {
    const r = rec();
    const runs = r?.replay?.runs || [];
    const box = $('rpRuns');
    if (!runs.length) {
      box.replaceChildren();
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const steps = new Map((test?.steps || []).map((s, i) => [s.id, i]));
    const checks = new Map((test?.checks || []).map((c) => [c.id, c]));
    box.replaceChildren(
      h('div', { class: 'rp-head' }, h('strong', {}, 'Replays'), h('span', { class: 'rp-faint' }, `last ${runs.length}`)),
      h(
        'ol',
        { class: 'rp-runs' },
        ...runs.map((run) => {
          const failed = run.steps.find((s) => s.status === 'failed');
          const badChecks = run.checks.filter((c) => c.status === 'failed');
          const why = run.passed
            ? `${run.steps.filter((s) => s.status === 'passed').length} steps and ${run.checks.length} checks passed`
            : run.stopped
              ? 'Stopped before the end'
              : failed
                ? `Step ${(steps.get(failed.id) ?? -1) + 1}: ${failed.error || 'failed'}`
                : badChecks.length
                  ? `${badChecks[0].error || (checks.get(badChecks[0].id) ? describeCheck(checks.get(badChecks[0].id)) : 'A check failed')}${badChecks.length > 1 ? ` (and ${badChecks.length - 1} more check${badChecks.length > 2 ? 's' : ''})` : ''}`
                  : 'Did not finish';
          const shot = run.hasShot && ctx.local ? `/api/recordings/${encodeURIComponent(ctx.recordingId)}/replay/runs/${run.id}/shot` : null;
          const post = ctx.local && r.github?.length && !run.github
            ? h('button', { type: 'button', class: 'btn ghost sm', onclick: (e) => postRun(e.currentTarget, run) }, icon('github-logo'), h('span', {}, 'Post to issue'))
            : run.github
              ? h('a', { class: 'btn ghost sm', href: run.github.url, target: '_blank', rel: 'noopener' }, icon('github-logo'), h('span', {}, 'Posted'))
              : null;
          return h(
            'li',
            { class: `rp-run ${run.passed ? 'ok' : 'bad'}` },
            h('span', { class: 'rp-pill' }, icon(run.passed ? 'check-circle' : 'warning-circle'), run.passed ? 'Fixed' : run.stopped ? 'Stopped' : 'Failing'),
            h(
              'div',
              { class: 'rp-run-body' },
              h('div', { class: 'rp-run-why' }, why),
              h('div', { class: 'rp-faint' }, `${new Date(run.at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} · ${run.mode === 'real' ? 'real clicks' : 'simple clicks'} · ${(run.durationMs / 1000).toFixed(1)} s${run.baseUrl ? ` · ${run.baseUrl}` : ''}`),
            ),
            h('div', { class: 'rp-run-acts' }, shot ? h('a', { class: 'btn ghost sm', href: shot, target: '_blank', rel: 'noopener', 'data-tip': 'The page when the replay ended' }, icon('image'), h('span', {}, 'Screen')) : null, post),
          );
        }),
      ),
    );
  }

  async function postRun(btn, run) {
    btn.disabled = true;
    try {
      const res = await fetch(`/api/recordings/${encodeURIComponent(ctx.recordingId)}/replay/runs/${run.id}/github`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
      run.github = { url: data.url, issue: data.issue };
      renderRuns();
    } catch (err) {
      btn.disabled = false;
      btn.replaceChildren(icon('warning-circle'), h('span', {}, err.message.slice(0, 60)));
    }
  }

  const STEP_ICON = { goto: 'compass', reload: 'arrow-clockwise', click: 'cursor-click', fill: 'keyboard', select: 'list-checks', press: 'keyboard', submit: 'check', upload: 'folder-open', assert: 'shield-check' };

  /**
   * The design values of a style check, to change: each value, remove one, paste more CSS from
   * Figma (matching values are replaced, new ones added), or add one property.
   */
  function styleEditor(check) {
    const rows = h('div', { class: 'rp-styles' });
    const draw = () => {
      rows.replaceChildren(
        ...(check.styles || []).map((x) =>
          h('div', { class: 'rp-srow' },
            h('span', { class: 'rp-faint' }, styleLabel(x.prop)),
            h('input', { class: 'rp-input mono', type: 'text', value: x.want, 'aria-label': `${styleLabel(x.prop)}: design value`, oninput: (e) => ((x.want = e.target.value), changed(false)) }),
            h('span', { class: 'rp-faint mono', 'data-tip': 'What it was when the check was made' }, x.was ? `was ${x.was}` : ''),
            h('button', { type: 'button', class: 'btn ghost icon-only sm', 'aria-label': `Remove ${styleLabel(x.prop)}`, 'data-tip': 'Do not check this', onclick: () => ((check.styles = check.styles.filter((y) => y !== x)), draw(), changed(false)) }, icon('x')),
          ),
        ),
      );
    };
    draw();
    const note = h('div', { class: 'rp-faint' });
    const paste = h('textarea', { class: 'rp-input mono', rows: 3, placeholder: 'Paste CSS from Figma (Dev Mode → Code → CSS), or type lines like font-size: 14px', 'aria-label': 'CSS from the design' });
    const apply = () => {
      const { styles, ignored } = parseDesignCss(paste.value);
      if (!styles.length) return (note.textContent = 'Nothing to check in that CSS.');
      for (const n of styles) {
        const old = (check.styles ||= []).find((y) => y.prop === n.prop);
        if (old) old.want = n.want;
        else check.styles.push(n);
      }
      paste.value = '';
      note.textContent = ignored.length ? `Not checked (layout and pictures): ${ignored.join(', ')}` : '';
      draw();
      changed(false);
    };
    const more = h('select', { class: 'rp-input', 'aria-label': 'Add a property', onchange: (e) => {
      const p = e.target.value;
      if (!p) return;
      (check.styles ||= []).push({ prop: p, want: '' });
      draw();
      rows.querySelector('.rp-srow:last-child input')?.focus();
    } }, h('option', { value: '' }, 'Add a property…'), ...[...STYLE_PROP_NAMES].filter((p) => !(check.styles || []).some((y) => y.prop === p)).map((p) => h('option', { value: p }, styleLabel(p))));
    return h('details', { class: 'rp-design' }, h('summary', {}, `Design values (${(check.styles || []).length})`), rows, paste, h('div', { class: 'rp-row' }, h('button', { type: 'button', class: 'btn sm', onclick: apply }, 'Use this CSS'), more), note);
  }

  function renderEditor() {
    if (!test) return;
    const recordedOrigin = (() => {
      try {
        return new URL(test.startUrl).origin;
      } catch {
        return '';
      }
    })();
    const base = $('rpBase');
    if (document.activeElement !== base) base.value = test.baseUrl || '';
    base.placeholder = recordedOrigin || 'https://…';
    $('rpBaseHint').textContent = test.baseUrl && recordedOrigin ? `Steps recorded on ${recordedOrigin} run on ${test.baseUrl} instead.` : 'Leave empty to replay on the site it was recorded on. Use a local or staging address to check a fix before it ships.';

    // Steps
    const on = test.steps.filter((s) => s.on).length;
    $('rpStepCount').textContent = `${on} of ${test.steps.length} on`;
    $('rpSteps').replaceChildren(
      ...test.steps.map((s, i) => {
        const valueEdit =
          s.kind === 'assert' && s.check?.kind === 'element-style'
            ? styleEditor(s.check)
            : s.kind === 'fill' && !s.secret
            ? h('input', { class: 'rp-input mono', type: 'text', value: s.value, 'aria-label': 'Text to type', oninput: (e) => ((s.value = e.target.value), changed()) })
            : s.secret
              ? h('div', { class: 'rp-faint' }, icon('lock-simple'), ' Hidden value: asked when you replay')
              : s.kind === 'goto'
                ? h('div', { class: 'rp-faint mono' }, rebase(s.url, test.baseUrl))
                : s.target
                  ? h('div', { class: 'rp-faint' }, `Finds ${targetLabel(s.target)}${s.target.legacy ? ' (recorded before replay existed: may be less reliable)' : ''}`)
                  : null;
        return h(
          'li',
          { class: `rp-step${s.on ? '' : ' off'}` },
          h('input', { type: 'checkbox', checked: s.on, 'aria-label': `Step ${i + 1} on`, 'data-tip': s.on ? 'Skip this step' : 'Include this step', onchange: (e) => ((s.on = e.target.checked), changed(), renderActions()) }),
          h('span', { class: 'rp-n' }, String(i + 1)),
          icon(STEP_ICON[s.kind] || 'cursor-click', 'rp-glyph'),
          h('div', { class: 'rp-step-body' }, h('div', {}, s.text || s.kind), valueEdit, s.note ? h('div', { class: 'rp-faint' }, s.note) : null, s.waitsForNav ? h('div', { class: 'rp-faint' }, 'Then waits for the next page') : null),
        );
      }),
    );

    // Checks
    $('rpChecks').replaceChildren(
      ...test.checks.map((c) =>
        h(
          'li',
          { class: `rp-check${c.on ? '' : ' off'}` },
          h('input', { type: 'checkbox', checked: c.on, 'aria-label': 'Check on', onchange: (e) => ((c.on = e.target.checked), changed()) }),
          icon('shield-check', 'rp-glyph'),
          h('div', { class: 'rp-step-body' }, h('div', {}, describeCheck(c)), c.why ? h('div', { class: 'rp-faint' }, c.auto ? `Suggested: ${c.why}` : c.why) : null, c.kind === 'element-style' ? styleEditor(c) : null),
          h('button', { type: 'button', class: 'btn ghost icon-only sm', 'data-tip': 'Remove this check', 'aria-label': 'Remove this check', onclick: () => ((test.checks = test.checks.filter((x) => x !== c)), changed()) }, icon('trash')),
        ),
      ),
    );
    if (!test.checks.length) $('rpChecks').append(h('li', { class: 'rp-faint rp-none' }, 'No checks yet. Without one, a replay only shows that the steps still work.'));
    renderAddCheck();
  }

  function renderAddCheck() {
    const box = $('rpAdd');
    if (!adding) {
      box.replaceChildren(h('button', { type: 'button', class: 'btn sm', onclick: () => ((adding = { kind: 'text-visible', text: '', stepId: '', method: 'GET', path: '' }), renderAddCheck()) }, icon('plus'), h('span', {}, 'Add a check')));
      return;
    }
    const targets = test.steps.filter((s) => s.target && !s.target.legacy && ['click', 'dblclick', 'fill', 'select', 'press', 'assert'].includes(s.kind));
    const kind = h('select', { class: 'rp-input', 'aria-label': 'Kind of check', onchange: (e) => ((adding.kind = e.target.value), renderAddCheck()) }, ...Object.entries(CHECK_KINDS).map(([k, v]) => h('option', { value: k, selected: k === adding.kind }, v.label)));
    const needs = CHECK_KINDS[adding.kind].needs;
    const fields = [];
    if (needs.includes('target')) {
      fields.push(
        targets.length
          ? h('select', { class: 'rp-input', 'aria-label': 'Element', onchange: (e) => (adding.stepId = e.target.value) }, h('option', { value: '' }, 'Choose the element (from a step)…'), ...targets.map((s) => h('option', { value: s.id, selected: s.id === adding.stepId }, `${test.steps.indexOf(s) + 1}. ${targetLabel(s.target)}`)))
          : h('div', { class: 'rp-faint' }, 'No step has an element to check. Record again with BugSnap 1.12 or later.'),
      );
    }
    if (adding.kind === 'element-align') {
      fields.push(
        targets.length
          ? h('select', { class: 'rp-input', 'aria-label': 'Other element', onchange: (e) => (adding.stepId2 = e.target.value) }, h('option', { value: '' }, 'Lines up with… (an element from a step)'), ...targets.map((s) => h('option', { value: s.id, selected: s.id === adding.stepId2 }, `${test.steps.indexOf(s) + 1}. ${targetLabel(s.target)}`)))
          : null,
        h('div', { class: 'rp-row' },
          h('select', { class: 'rp-input', 'aria-label': 'Rule', onchange: (e) => ((adding.rule = e.target.value), renderAddCheck()) }, ...Object.entries(ALIGN_RULES).map(([k, v]) => h('option', { value: k, selected: k === (adding.rule || 'left') }, v))),
          String(adding.rule || '').startsWith('gap-') ? h('input', { class: 'rp-input mono rp-method', type: 'number', value: adding.value ?? '', placeholder: 'px', 'aria-label': 'Space in px', oninput: (e) => (adding.value = e.target.value) }) : null,
        ),
      );
    }
    if (adding.kind === 'element-style') {
      fields.push(h('textarea', { class: 'rp-input mono', rows: 5, placeholder: 'Paste CSS from Figma (Dev Mode → Code → CSS), or type lines like:\nbackground: #1A73E8;\nfont-size: 14px;', 'aria-label': 'CSS from the design', oninput: (e) => (adding.css = e.target.value) }, adding.css || ''));
    }
    if (needs.includes('text') || needs === 'match?') {
      const ph = { 'text-visible': 'e.g. Order confirmed', 'text-absent': 'e.g. Something went wrong', 'url-contains': 'e.g. /orders/', 'element-text': 'e.g. 3 items', 'no-console-error': 'Part of the message (empty: any error)' }[adding.kind];
      fields.push(h('input', { class: 'rp-input', type: 'text', value: adding.text, placeholder: ph, 'aria-label': 'Text', oninput: (e) => (adding.text = e.target.value) }));
    }
    if (needs === 'request') {
      fields.push(
        h('div', { class: 'rp-row' },
          h('select', { class: 'rp-input rp-method', 'aria-label': 'Method', onchange: (e) => (adding.method = e.target.value) }, ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => h('option', { selected: m === adding.method }, m))),
          h('input', { class: 'rp-input mono', type: 'text', value: adding.path, placeholder: '/api/orders', 'aria-label': 'Path', oninput: (e) => (adding.path = e.target.value) }),
        ),
      );
    }
    const err = h('div', { class: 'rp-err' });
    const add = () => {
      const a = adding;
      const target = test.steps.find((s) => s.id === a.stepId)?.target;
      if (needs.includes('target') && !target) return (err.textContent = 'Choose the element.');
      if (needs.includes('text') && !a.text.trim()) return (err.textContent = 'Type the text to look for.');
      if (needs === 'request' && !a.path.trim().startsWith('/')) return (err.textContent = 'The path starts with /, like /api/orders.');
      const target2 = test.steps.find((s) => s.id === a.stepId2)?.target;
      if (a.kind === 'element-align' && !target2) return (err.textContent = 'Choose the element it lines up with.');
      const styles = a.kind === 'element-style' ? parseDesignCss(a.css || '').styles : undefined;
      if (a.kind === 'element-style' && !styles.length) return (err.textContent = 'Paste the CSS from Figma, or type values like font-size: 14px.');
      const c = normalizeCheck({ kind: a.kind, styles, target2, rule: a.rule || 'left', value: a.value, text: a.text.trim(), match: a.kind === 'no-console-error' ? a.text.trim() : undefined, method: a.method, path: a.path.trim(), target, on: true });
      test.checks.push(c);
      adding = null;
      changed();
    };
    box.replaceChildren(
      h('div', { class: 'rp-addform' }, kind, ...fields, err, h('div', { class: 'rp-row end' }, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => ((adding = null), renderAddCheck()) }, 'Cancel'), h('button', { type: 'button', class: 'btn primary sm', onclick: add }, 'Add check'))),
    );
  }

  // ---------------------------------------------------------------- wiring (once)

  $('rpRun').addEventListener('click', startReplay);
  $('rpDownload').addEventListener('click', download);
  $('rpCopy').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    ctx.flash(btn, (await ctx.copyText(spec())) ? 'check' : 'warning-circle', 'Copied');
  });
  $('rpReset').addEventListener('click', () => {
    const keep = test?.baseUrl || '';
    test = buildTest(rec());
    test.baseUrl = keep;
    adding = null;
    changed();
  });
  $('rpBase').addEventListener('change', (e) => {
    const v = e.target.value.trim();
    if (!v) test.baseUrl = '';
    else {
      try {
        const u = new URL(/^https?:\/\//i.test(v) ? v : `http://${v}`);
        test.baseUrl = u.origin;
      } catch {
        $('rpBaseHint').textContent = 'That is not an address. Try http://localhost:3000';
        return;
      }
    }
    e.target.value = test.baseUrl;
    changed();
  });
  if (!ctx.local) {
    $('rpSaved').textContent = 'Changes here are not saved (share player)';
    $('rpReset').hidden = false;
  }

  return {
    render,
    onShow() {
      askExtension();
      render();
    },
    /** New run results arrived (the replay window saved one). */
    refreshRuns() {
      renderRuns();
    },
  };
}
