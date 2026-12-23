// The "Cast & more" preview and drawer (ui/js/castpanel.js) in headless
// Chromium, mounted over a stand-in picture and driven with real key presses:
// the preview, the cast list, an actor's profile and its credits, the tabs,
// trivia spoilers, timed and untimed music, crew, data arriving late, and
// everything cleaning up after itself.
//   npm run test:component

const mockAddon = require('../lib/mock-addon.js');
const { flow } = require('../lib/flow.js');
const { openUi } = require('../lib/ui-session.js');

const UI_PORT = 8101;

flow('cast preview and panel', async ({ check, cleanup }) => {
  const { page, pageErrors, saveJsCoverage, url } = await openUi({ uiPort: UI_PORT, cleanup });
  const manifest = await (await fetch(`${mockAddon.BASE}/manifest.json`)).json();
  await page.addInitScript(([m, base]) => {
    localStorage.setItem('stv.addons', JSON.stringify([{ transportUrl: base + '/manifest.json', manifest: m }]));
    localStorage.setItem('stv.firstRunDone', '1');
    localStorage.setItem('stv.settings', JSON.stringify({ trailerPreviews: 'off' }));
  }, [manifest, mockAddon.BASE]);
  await page.goto(url);
  await page.waitForSelector('.meta-card', { timeout: 10000 });

  // Fixtures: obviously fictional people, pictures as data: URIs.
  await page.evaluate(async () => {
    const svg = (a, b) => 'data:image/svg+xml,' + encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="240"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="200" height="240" fill="url(#g)"/></svg>`);
    const cast = await import('/ui/js/castpanel.js');
    const nav = (await import('/ui/js/nav.js')).Nav;
    const root = document.getElementById('player-root');
    root.classList.remove('hidden');
    root.style.background = 'linear-gradient(120deg, #223, #a63)';
    const people = [
      { key: 'p1', name: 'Ada Quill', character: 'Captain Rho', photo: svg('#c66', '#633') },
      { key: 'p2', name: 'Bram Okafor', character: 'Dr. Lund', photo: '/ui/missing-photo.png' },
      { key: 'p3', name: 'Cleo Varga' },
      { key: 'p4', name: 'Dax Lindqvist-Montgomery-Featherstonehaugh the Third', character: 'Quartermaster of the long running fictional ship Meridian', photo: svg('#69c', '#336') },
      { key: 'p5', name: 'Elin Marsh', character: 'Pilot' },
    ];
    const credits = [
      { key: 'c1', title: 'Red Tide', year: '2022', kind: 'Series', poster: svg('#e44', '#411') },
      { key: 'c2', title: 'North Gate', year: '2024', kind: 'Film', poster: '/ui/missing-poster.png' },
      { key: 'c3', title: 'Route Nine', poster: svg('#9c4', '#241') },
      { key: 'c4', title: 'Fourth', year: '2019', kind: 'Film' },
    ];
    window.T = { cast, nav, root, people, credits, svg, log: [], closed: 0, profileCalls: [] };
    window.T.mount = (opts = {}) => {
      const t = window.T;
      t.panel?.destroy();
      t.panel = cast.createCastPanel({
        title: 'Test Film',
        subtitle: opts.subtitle,
        tabs: opts.tabs || ['cast', 'trivia', 'music', 'crew'],
        hasProfile: (p) => p.key !== 'p3',
        loadProfile: opts.loadProfile || (async (p) => { t.profileCalls.push(p.key); return { bio: `About ${p.name}.`, credits: t.credits }; }),
        onClose: () => { t.closed++; },
      });
      t.root.append(t.panel.element);
      return t.panel;
    };
    window.T.openPanel = () => {
      const t = window.T;
      const first = t.panel.open();
      t.nav.pushScope(t.panel.element);
      return first.className;
    };
    window.T.closePanel = () => {
      const t = window.T;
      t.panel.close();
      t.nav.removeScope(t.panel.element);
    };
  });

  const press = async (k, times = 1, wait = 60) => {
    for (let i = 0; i < times; i++) { await page.keyboard.press(k); await page.waitForTimeout(wait); }
  };
  const q = (fn, arg) => page.evaluate(fn, arg);
  // What has focus: its class and key.
  const focused = () => q(() => {
    const a = document.activeElement;
    return `${a.className.replace('focusable ', '').split(' ')[0]}${a.dataset.key ? ':' + a.dataset.key : ''}${a.dataset.tab ? ':' + a.dataset.tab : ''}`;
  });
  const text = (sel) => q((s) => [...document.querySelectorAll(s)].map((n) => n.textContent.trim()), sel);
  const count = (sel) => q((s) => document.querySelectorAll(s).length, sel);

  // ---- preview ----
  await q(() => {
    const t = window.T;
    t.pv = t.cast.createCastPreview({});
    t.root.append(t.pv.element);
  });
  await check('an empty preview has no people and is not shown', await q(() => !window.T.pv.hasPeople() && !window.T.pv.isShown()));
  await q(() => window.T.pv.setInfo({ label: 'Cast', people: window.T.people.slice(0, 2), crew: [] }));
  await check('two people are listed', (await count('.cast-preview .cast-person')) === 2);
  await q(() => window.T.pv.setInfo({ label: 'Episode cast', people: window.T.people.concat(window.T.people), crew: [] }));
  await check('at most four people are listed', (await count('.cast-preview .cast-person')) === 4);
  await check('the heading is the label', (await text('.cast-preview .cast-heading'))[0] === 'Episode cast');
  await check('a person with a character shows it, without one the name only',
    (await text('.cast-preview .cp-role')).length === 3 && (await text('.cast-preview .cp-name'))[2] === 'Cleo Varga');
  await q(() => window.T.pv.show({ hint: true }));
  await page.waitForTimeout(500);
  await check('shown with the hint', await q(() => window.T.pv.isShown() && window.T.pv.hasPeople()
    && getComputedStyle(document.querySelector('.cast-hint')).display !== 'none'
    && getComputedStyle(document.querySelector('.cast-preview')).opacity === '1'));
  await check('the preview takes no focus and no input', await q(() => {
    const pv = document.querySelector('.cast-preview');
    return getComputedStyle(pv).pointerEvents === 'none' && !pv.querySelector('.focusable, [tabindex], button');
  }));
  await check('a broken photo falls back to initials', await q(async () => {
    await new Promise((r) => setTimeout(r, 300));
    const second = document.querySelectorAll('.cast-preview .cp-photo')[1];
    return !second.querySelector('img') && second.textContent === 'BO';
  }));
  await check('a long name stays inside the column', await q(() => {
    const name = document.querySelectorAll('.cast-preview .cp-name')[3];
    return name.scrollWidth > name.clientWidth && name.getBoundingClientRect().right < innerWidth * 0.4;
  }));
  await q(() => window.T.pv.show({}));
  await check('show() without a hint hides the hint', await q(() => getComputedStyle(document.querySelector('.cast-hint')).display === 'none'));
  await q(() => window.T.pv.hide());
  await check('hide() removes the on class', await q(() => !window.T.pv.isShown()));
  await q(() => {
    window.T.pv.element.remove();
    window.T.pv = window.T.cast.createCastPreview({ side: 'right' });
    window.T.pv.setInfo({ label: 'Cast', people: [{ key: 'x', name: '' }], crew: [] });
    window.T.root.append(window.T.pv.element);
    window.T.pv.show({ hint: true });
  });
  await check('the mirrored preview sits on the right', await q(() => {
    const pv = document.querySelector('.cast-preview');
    return pv.classList.contains('right') && pv.getBoundingClientRect().right === innerWidth;
  }));
  await check('a nameless person gets an empty initials tile', (await text('.cast-preview .cp-photo'))[0] === '');
  await q(() => window.T.pv.element.remove());

  // ---- panel: cast list ----
  await q(() => {
    window.T.mount({ subtitle: 'S01E04 — The Array' });
    window.T.panel.setInfo({ label: 'Series cast', people: window.T.people, crew: [] });
  });
  await check('a closed panel is inert and hidden', await q(() => {
    const el = window.T.panel.element;
    return el.hasAttribute('inert') && getComputedStyle(el).visibility === 'hidden' && !window.T.panel.isOpen();
  }));
  await q(() => window.T.panel.tick(10, false));
  await q(() => window.T.openPanel());
  await page.waitForTimeout(350);
  await check('open: the first actor has focus', (await focused()) === 'cast-row:p1', await focused());
  await check('title, subtitle and heading are shown',
    (await text('.cp-title'))[0] === 'Test Film' && (await text('.cp-sub'))[0] === 'S01E04 — The Array' && (await text('.cp-heading'))[0] === 'Cast & more');
  await check('only the Cast tab has content', JSON.stringify(await text('.cast-tab')) === '["Cast"]');
  await check('rows with a profile have a chevron, others none',
    (await count('.cast-row .cr-go')) === 4 && (await count('.cast-row:nth-child(3) .cr-go')) === 0);
  await check('the caption names the list', (await text('.cast-caption'))[0] === 'Series cast');
  await check('every row fits at 1080p', await q(() => {
    const b = document.querySelector('.cp-body').getBoundingClientRect();
    return [...document.querySelectorAll('.cast-row')].slice(0, 4).every((r) => r.getBoundingClientRect().bottom <= b.bottom + 1);
  }));
  await q(() => window.T.panel.tick(2299.4, false));
  await check('status: Playing with the clock', (await text('.cast-status'))[0] === 'Playing · 38:19');
  await q(() => window.T.panel.tick(2300, true));
  await check('status: Paused', (await text('.cast-status'))[0] === 'Paused · 38:20');

  await press('ArrowDown');
  await check('Down: the second actor', (await focused()) === 'cast-row:p2', await focused());
  await press('Enter');
  await page.waitForTimeout(80);
  await check('OK opens the profile in place', (await text('.pf-name'))[0] === 'Bram Okafor' && (await text('.pf-bio'))[0] === 'About Bram Okafor.');
  await check('the profile shows the crumb, character and credits',
    (await text('.cp-crumb'))[0] === 'Test FilmCast' && (await text('.pf-role'))[0] === 'Dr. Lund' && (await count('.credit-card')) === 4);
  await check('credit lines carry year and kind, missing parts are omitted',
    JSON.stringify(await text('.cc-sub')) === '["2022 · Series","2024 · Film","2019 · Film"]', JSON.stringify(await text('.cc-sub')));
  await check('the first credit has focus', (await focused()) === 'credit-card:c1', await focused());
  await check('the footer now says Back to cast', (await text('.cast-back'))[0] === 'Back to cast');
  await press('ArrowRight');
  await check('Right: the next credit', (await focused()) === 'credit-card:c2', await focused());
  await press('Enter');
  await check('OK on a credit does nothing', (await text('.pf-name'))[0] === 'Bram Okafor' && (await focused()) === 'credit-card:c2');
  await page.waitForTimeout(200);
  await check('a broken poster becomes a titled tile', await q(() => {
    const tile = document.querySelectorAll('.cc-poster')[1];
    return !tile.querySelector('img') && tile.textContent === 'North Gate';
  }));
  const handled = await q(() => window.T.panel.back());
  await page.waitForTimeout(100);
  await check('back() returns to the list, same actor focused', handled === true && (await focused()) === 'cast-row:p2', await focused());
  await check('the footer is Back to player again', (await text('.cast-back'))[0] === 'Back to player');
  await check('OK on a row without a profile does nothing', await (async () => {
    await press('ArrowDown');
    await press('Enter');
    return (await focused()) === 'cast-row:p3' && (await count('.cast-profile')) === 0;
  })());

  // Up twice from the second row reaches the tabs.
  await press('ArrowUp');
  await check('Up: back on the second actor', (await focused()) === 'cast-row:p2', await focused());
  await press('ArrowUp');
  await press('ArrowUp');
  await check('Up twice from the second actor reaches the tab row', (await focused()) === 'cast-tab:cast', await focused());
  await press('ArrowDown');
  await check('Down from the tab re-enters the first row', (await focused()).startsWith('cast-row'), await focused());
  await check('back() at top level returns false', (await q(() => window.T.panel.back())) === false);

  // The footer Back control: closes at top level, leaves a profile otherwise.
  await press('ArrowDown', 5);
  await check('Down from the last row reaches the footer back control', (await focused()) === 'cast-back', await focused());
  await press('Enter');
  await check('OK on Back to player asks the caller to close', (await q(() => window.T.closed)) === 1);

  // Scroll position survives a profile visit.
  await q(() => window.T.mount());
  await q(() => {
    const t = window.T;
    const many = Array.from({ length: 14 }, (_, i) => ({ key: `m${i}`, name: `Person ${i}`, character: `Role ${i}` }));
    t.panel.setInfo({ label: 'Cast', people: many, crew: [] });
    t.openPanel();
  });
  await page.waitForTimeout(300);
  await press('ArrowDown', 8, 120);
  await page.waitForTimeout(700);
  const before = await q(() => document.querySelector('.cp-body').scrollTop);
  await press('Enter');
  await page.waitForTimeout(200);
  await press('ArrowDown');
  await press('Enter');
  await page.waitForTimeout(100);
  await q(() => window.T.panel.back());
  await check('the list scroll position and the actor row come back exactly',
    before > 0 && (await q(() => document.querySelector('.cp-body').scrollTop)) === before && (await focused()) === 'cast-row:m8',
    `${before} ${await q(() => document.querySelector('.cp-body').scrollTop)} ${await focused()}`);
  await q(() => window.T.closePanel());

  // ---- profile loading: slow, empty, failing, stale ----
  const gate = () => q(() => {
    const t = window.T;
    t.release = null;
    t.mount({
      loadProfile: (p, signal) => new Promise((resolve, reject) => {
        t.profileCalls.push(p.key);
        t.signals = [...(t.signals || []), signal];
        t.release = (v) => (v === 'fail' ? reject(new Error('down')) : resolve(v));
      }),
    });
    t.panel.setInfo({ label: 'Cast', people: t.people, crew: [] });
    t.openPanel();
  });
  await gate();
  await press('Enter');
  await page.waitForTimeout(80);
  await check('while loading: header at once, loading state, focus on Back to cast',
    (await text('.pf-name'))[0] === 'Ada Quill' && (await count('.cast-profile.loading')) === 1 && (await focused()) === 'cast-back', await focused());
  await q(() => window.T.release({ bio: 'Late bio', credits: window.T.credits.slice(0, 2) }));
  await page.waitForTimeout(80);
  await check('a late answer fills in and moves focus to the first credit',
    (await text('.pf-bio'))[0] === 'Late bio' && (await count('.cast-profile.loading')) === 0 && (await focused()) === 'credit-card:c1', await focused());
  await q(() => window.T.panel.back());

  await press('Enter');
  await q(() => window.T.release(null));
  await page.waitForTimeout(80);
  await check('a null profile leaves the header only, focus on Back to cast',
    (await text('.pf-name'))[0] === 'Ada Quill' && (await count('.pf-bio, .credit-card, .pf-credits')) === 0 && (await focused()) === 'cast-back');
  await press('Enter');
  await check('OK on Back to cast returns to the list', (await focused()) === 'cast-row:p1' && (await count('.cast-profile')) === 0, await focused());

  await press('Enter');
  await q(() => window.T.release('fail'));
  await page.waitForTimeout(80);
  await check('a rejected load is quiet', (await text('.pf-name'))[0] === 'Ada Quill' && pageErrors.length === 0, pageErrors.join('|'));
  await q(() => window.T.panel.back());

  // Stale: the viewer went back (and on to another actor) before the answer.
  await press('Enter');
  await q(() => { window.T.stale = window.T.release; window.T.panel.back(); });
  await check('back() aborts the pending request', await q(() => window.T.signals.at(-1).aborted));
  await press('ArrowDown');
  await press('Enter');
  await q(() => window.T.stale({ bio: 'STALE', credits: [] }));
  await page.waitForTimeout(80);
  await check('a stale answer is ignored', (await text('.pf-name'))[0] === 'Bram Okafor' && (await count('.pf-bio')) === 0);
  await q(() => window.T.panel.close());
  await check('close() aborts the pending request', await q(() => window.T.signals.at(-1).aborted));
  await q(() => window.T.nav.removeScope(window.T.panel.element));

  // A profile that already carries credits is focusable while it loads; moving
  // onto one is kept when the answer arrives.
  await q(() => {
    const t = window.T;
    t.mount({
      loadProfile: () => new Promise((resolve) => { t.release = resolve; }),
    });
    t.panel.setInfo({ label: 'Cast', people: [{ ...t.people[0], bio: 'Known bio', credits: t.credits }], crew: [] });
    t.openPanel();
  });
  await press('Enter');
  await press('ArrowRight');
  await q(() => window.T.release({ credits: window.T.credits.slice(0, 3) }));
  await page.waitForTimeout(80);
  await check('known bio and credits show at once and focus stays on the chosen credit',
    (await text('.pf-bio'))[0] === 'Known bio' && (await focused()) === 'credit-card:c2' && (await count('.credit-card')) === 3, await focused());
  await q(() => window.T.closePanel());

  // ---- tabs, trivia, music, crew ----
  await q(() => {
    const t = window.T;
    t.mount();
    t.panel.setInfo({ label: 'Cast', people: t.people.slice(0, 3), crew: [
      { key: 'w1', name: 'Fern Hale', job: 'Director' }, { key: 'w2', name: 'Gus Imrie', job: 'Composer' }] });
    t.panel.setExtras({
      trivia: [
        { key: 't1', title: 'Wet sand', text: 'The beach was rebuilt twice.', source: 'Production notes', spoiler: false },
        { key: 't2', text: 'The ship was never real.', spoiler: true },
      ],
      music: { timed: true, tracks: [
        { key: 'm1', title: 'Low Hum', artist: 'Ivo Reed', start: 100, end: 200 },
        { key: 'm2', title: 'Blue Hour', artist: 'Ivo Reed', album: 'Score', artwork: window.T.svg('#55c', '#113'), start: 300, end: 408 },
        { key: 'm3', title: 'Whisper', start: 500, end: 560 },
      ] },
    });
    t.panel.tick(50, false);
    t.openPanel();
  });
  await page.waitForTimeout(300);
  await check('all four tabs, Cast selected', JSON.stringify(await text('.cast-tab')) === '["Cast","Trivia","Music","Crew"]'
    && (await text('.cast-tab.active'))[0] === 'Cast');
  await press('ArrowUp', 3);
  await check('Up from the first row lands on the selected tab', (await focused()) === 'cast-tab:cast', await focused());
  await press('ArrowRight');
  await check('Right focuses and selects Trivia at once', (await focused()) === 'cast-tab:trivia' && (await text('.cast-tab.active'))[0] === 'Trivia'
    && (await text('.sec-heading'))[0] === 'Behind the scenes');
  await check('the focused tab is a white pill', await q(() => getComputedStyle(document.activeElement).backgroundColor === 'rgb(245, 246, 250)'));
  await press('ArrowDown');
  await check('Down enters the first trivia item', (await focused()) === 'trivia-item:t1', await focused());
  await check('trivia shows title, text and source', (await text('.tv-title'))[0] === 'Wet sand'
    && (await text('.tv-text'))[0] === 'The beach was rebuilt twice.' && (await text('.tv-source'))[0] === 'Production notes');
  await press('ArrowDown');
  await check('a spoiler is hidden until revealed', await q(() => {
    const it = document.querySelectorAll('.trivia-item')[1];
    return it.classList.contains('spoiler') && getComputedStyle(it.querySelector('.tv-text')).display === 'none'
      && getComputedStyle(it.querySelector('.tv-spoiler')).display === 'block';
  }));
  await press('Enter');
  await check('OK reveals it', await q(() => {
    const it = document.querySelectorAll('.trivia-item')[1];
    return it.classList.contains('revealed') && !it.classList.contains('spoiler') && getComputedStyle(it.querySelector('.tv-text')).display !== 'none';
  }));
  await press('Enter');
  await check('OK again keeps it revealed', await q(() => document.querySelectorAll('.trivia-item')[1].classList.contains('revealed')));
  await q(() => window.T.panel.setExtras({
    trivia: [{ key: 't2', text: 'The ship was never real.', spoiler: true }],
    music: { timed: true, tracks: [{ key: 'm1', title: 'Low Hum', start: 100, end: 200 }, { key: 'm2', title: 'Blue Hour', start: 300, end: 408 }] },
  }));
  await check('a revealed spoiler stays revealed after a rebuild, focus kept by key',
    (await count('.trivia-item.revealed')) === 1 && (await focused()) === 'trivia-item:t2', await focused());
  await press('ArrowUp', 2);
  await check('Up returns to the Trivia tab', (await focused()) === 'cast-tab:trivia', await focused());
  await press('Enter');
  await check('OK on a tab enters its section', (await focused()) === 'trivia-item:t2', await focused());
  await press('ArrowUp', 2);

  await press('ArrowRight');
  await check('Right: Music, nothing playing yet', (await focused()) === 'cast-tab:music' && (await count('.music-now')) === 0
    && (await text('.cast-empty'))[0] === 'No music right now' && (await count('.music-heading')) === 0,
    `${await focused()} ${await count('.music-now')} ${await text('.cast-empty')} ${await count('.music-heading')}`);
  await q(() => window.T.panel.tick(100, false));
  await check('a cue starts exactly at its start time', (await text('.music-heading'))[0] === 'Now playing' && (await text('.mn-title'))[0] === 'Low Hum'
    && (await text('.mn-elapsed'))[0] === '0:00' && (await text('.mn-total'))[0] === '1:40');
  await q(() => window.T.panel.tick(150.4, false));
  await check('progress follows the clock', (await text('.mn-elapsed'))[0] === '0:50'
    && (await q(() => document.querySelector('.mn-fill').style.width)) === '50.4%', await q(() => document.querySelector('.mn-fill').style.width));
  await q(() => window.T.panel.tick(200, false));
  await check('a cue ends at its end time: it moves to Earlier', (await count('.music-now')) === 0
    && (await text('.music-track .mt-title'))[0] === 'Low Hum' && (await text('.mt-time'))[0] === '1:40' && (await text('.sec-title'))[0] === 'Earlier');
  await q(() => window.T.panel.tick(310, false));
  await check('the next cue shows with an Earlier list', (await text('.mn-title'))[0] === 'Blue Hour' && (await text('.music-track .mt-title')).length === 1);
  await q(() => window.T.panel.setExtras({
    trivia: [{ key: 't2', text: 'x', spoiler: false }],
    music: { timed: true, tracks: [
      { key: 'm1', title: 'Low Hum', artist: 'Ivo Reed', start: 100, end: 200 },
      { key: 'm2', title: 'Blue Hour', artist: 'Ivo Reed', album: 'Score', artwork: window.T.svg('#55c', '#113'), start: 300, end: 408 },
      { key: 'm3', title: 'Whisper', start: 500, end: 560 }] },
  }));
  await check('late extras keep the Music tab and focus on the tab', (await focused()) === 'cast-tab:music' && (await text('.mn-artist'))[0] === 'Ivo Reed'
    && (await text('.mn-album'))[0] === 'Score');
  await page.waitForTimeout(200);
  await check('artwork loads into the card', await q(() => !!document.querySelector('.mn-art img')));
  await press('ArrowDown');
  await check('Down: the first earlier track takes focus', (await focused()) === 'music-track:m1', await focused());
  await q(() => window.T.panel.tick(520, false));
  await check('a rebuild on a new cue keeps focus on the same track', (await focused()) === 'music-track:m1'
    && (await text('.music-track .mt-title')).join() === 'Blue Hour,Low Hum', await focused());
  await q(() => window.T.panel.tick(600, false));
  await check('after the last cue: no Now playing, all earlier, most recent first',
    (await count('.music-now')) === 0 && (await text('.music-track .mt-title')).join() === 'Whisper,Blue Hour,Low Hum' && (await focused()) === 'music-track:m1', await focused());
  await q(() => window.T.panel.tick(50, false));
  await check('seeking back clears the finished cues', (await count('.music-track')) === 0);
  await q(() => window.T.panel.tick(320, false));
  const nodeBefore = await q(() => { window.nowNode = document.querySelector('.music-now'); return true; });
  await q(() => window.T.panel.tick(321, false));
  await check('same cue: updated in place, not rebuilt', nodeBefore && await q(() => window.nowNode === document.querySelector('.music-now')) && (await text('.mn-elapsed'))[0] === '0:21');
  await q(() => window.T.panel.tick(Number.NaN, false));
  await check('a bad clock value does not break the panel', (await text('.cast-status'))[0] === 'Playing · 0:00');

  // untimed
  await q(() => window.T.panel.setExtras({ trivia: [], music: { timed: false, tracks: [
    { key: 'u1', title: 'Opening Theme', artist: 'Ivo Reed' }, { key: 'u2', title: 'Credits' }] } }));
  await check('untimed: Soundtrack list without times', (await text('.music-heading'))[0] === 'Soundtrack'
    && (await count('.music-now')) === 0 && (await count('.mt-time')) === 0 && (await text('.mt-title')).join() === 'Opening Theme,Credits');
  await q(() => window.T.panel.tick(700, true));
  await check('untimed music ignores the clock', (await count('.music-now')) === 0 && (await text('.cast-status'))[0] === 'Paused · 11:40');
  await q(() => window.T.panel.setExtras({ trivia: [], music: { timed: false, tracks: [] } }));
  await check('the Music tab disappears when it has no content and the view falls back to Cast',
    JSON.stringify(await text('.cast-tab')) === '["Cast","Crew"]' && (await text('.cast-tab.active'))[0] === 'Cast' && (await count('.cast-row')) === 3);
  await check('focus stays on a tab after the fallback', (await focused()).startsWith('cast-tab'), await focused());

  await press('ArrowRight');
  await check('Crew: names and jobs', (await focused()) === 'cast-tab:crew' && (await text('.cw-name')).join() === 'Fern Hale,Gus Imrie'
    && (await text('.cw-job')).join() === 'Director,Composer');
  await press('ArrowDown');
  await check('crew rows take focus so a long list can scroll', (await focused()) === 'crew-row:w1', await focused());
  await q(() => window.T.panel.setInfo({ label: 'Cast', people: window.T.people.slice(0, 3), crew: [
    { key: 'w3', name: 'Hana Ito', job: 'Editor' }, { key: 'w2', name: 'Gus Imrie', job: 'Composer' }] }));
  await check('late crew data: focus index kept when the row is gone', (await focused()) === 'crew-row:w3', await focused());
  await q(() => window.T.panel.setInfo({ label: 'Cast', people: window.T.people.slice(0, 3), crew: [] }));
  await check('the Crew tab disappears; the view falls back to Cast and focus to its first row',
    (await text('.cast-tab')).join() === 'Cast' && (await focused()) === 'cast-row:p1', await focused());
  await press('ArrowDown', 4);
  await q(() => window.T.panel.setExtras({ trivia: [], music: { timed: false, tracks: [] } }));
  await check('focus on the footer survives late data', (await focused()) === 'cast-back', await focused());
  await q(() => window.T.panel.setInfo({ label: 'Cast', people: window.T.people.slice(0, 3), crew: [] }));
  await check('still on the footer after late cast', (await focused()) === 'cast-back');

  // late data while a profile is open: the list is rebuilt on return
  await q(() => window.T.panel.tick(1, false));
  await press('ArrowUp', 2);
  await press('Enter');
  await page.waitForTimeout(100);
  await q(() => window.T.panel.setInfo({ label: 'Cast', people: window.T.people.slice(0, 1), crew: [] }));
  await q(() => window.T.panel.tick(2, false));
  await check('late data while a profile is open leaves it alone', (await count('.cast-profile')) === 1);
  await q(() => window.T.panel.back());
  await check('after the list shrank, back() lands on the last row', (await focused()) === 'cast-row:p1', await focused());
  await q(() => window.T.closePanel());

  // ---- degenerate panels ----
  await q(() => {
    const t = window.T;
    t.mount({ tabs: ['trivia'] });
    t.panel.setInfo(null);
    t.panel.setExtras(null);
  });
  await check('nothing available: no tabs', (await q(() => window.T.panel.availableTabs().length)) === 0);
  await q(() => window.T.openPanel());
  await check('with nothing at all the footer control takes focus', (await focused()) === 'cast-back', await focused());
  await q(() => {
    window.T.panel.setExtras({ trivia: [{ key: 'a', text: 'Only trivia' }], music: { timed: false, tracks: [] } });
  });
  await check('a single remaining tab still shows', (await text('.cast-tab')).join() === 'Trivia' && (await text('.tv-text'))[0] === 'Only trivia');
  await q(() => window.T.closePanel());
  await q(() => {
    window.T.mount({ tabs: ['cast', 'trivia'] });
    window.T.panel.setExtras({ trivia: [{ key: 'a', text: 'Only trivia' }], music: { timed: false, tracks: [] } });
    window.T.openPanel();
  });
  await check('open() with no cast starts on the first tab, its first item focused', (await focused()) === 'trivia-item:a', await focused());
  await q(() => window.T.closePanel());
  await check('tick on a closed panel is harmless', await q(() => { window.T.panel.tick(5, false); return !window.T.panel.isOpen(); }));
  await q(() => window.T.panel.setInfo({ label: 'Cast', people: window.T.people, crew: [] }));
  await check('late data on a closed panel builds nothing yet', (await count('.cast-panel .cast-row')) === 0);

  // ---- 1280x720 ----
  await q(() => {
    window.T.mount();
    window.T.panel.setInfo({ label: 'Cast', people: window.T.people.slice(0, 4), crew: [] });
    window.T.openPanel();
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(400);
  await check('four cast rows, header and footer fit at 1280x720', await q(() => {
    const b = document.querySelector('.cp-body').getBoundingClientRect();
    const rows = [...document.querySelectorAll('.cast-row')];
    return rows.every((r) => r.getBoundingClientRect().bottom <= b.bottom + 1)
      && document.querySelector('.cp-foot').getBoundingClientRect().bottom <= innerHeight;
  }));
  await page.setViewportSize({ width: 1920, height: 1080 });
  await q(() => window.T.closePanel());

  // ---- destroy ----
  await gate();
  await press('Enter');
  await q(() => { window.T.panel.destroy(); window.T.nav.removeScope(window.T.panel.element); });
  await check('destroy() removes the element and aborts the load', (await count('.cast-panel')) === 0 && await q(() => window.T.signals.at(-1).aborted));

  await check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));
  await saveJsCoverage();
});
