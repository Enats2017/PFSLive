// UTMB Index as plain text (2026-12-22). Plain Node:
//
//   node tests/results/utmb_plain.test.js
//   APP_SRC=<old checkout>/src node tests/results/utmb_plain.test.js   (old code: must FAIL)
//
// LiveTrail (mail 2026-12-21) asked that the UTMB Index is shown either with the official
// logo + a link to the runner's UTMB.World page, or "simply as the text 'UTMB Index' without
// a blue band". The RaceResult feed has no UTMB runner id (no link possible), so: plain text.
// Before, every card drew a dark "UTMB" box with a navy "INDEX" tag (a home-made logo).
//
//   1. no card draws the badge styles or the split "UTMB" / "INDEX" texts   (old: FAILS)
//   2. each card shows one plain label + the index value                     (old: FAILS)
//   3. no utmb* style left in the style files has a background colour        (old: FAILS)
//   4. the label text is exactly "UTMB Index" in en/fr/nl (never uppercased); "World series" key gone (old: FAILS)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const H = require('./harness');
const { mockModule, load, test, run, textOf, SRC } = H;

const R = require('react');
R.memo = (c) => c;

const BADGE_KEYS = ['utmbBadge', 'utmbBadgeTextTop', 'utmbBadgeTextBottom', 'utmbBadgeCompact',
  'utmbIndexBadge', 'utmbText', 'utmbIndexTag', 'utmbIndexText'];

// Styles stubbed so every style is tagged with its key: { __key: 'utmbBadge' }.
function stubStyles() {
  const tagged = new Proxy({}, { get: (_, k) => ({ __key: String(k) }) });
  const stub = { commonStyles: tagged, resultListStyle: tagged, detailsStyles: tagged, resultInfoStyles: tagged,
    palette: new Proxy({}, { get: () => '#000' }), categoryColors: new Proxy({}, { get: () => '#000' }),
    fonts: new Proxy({}, { get: () => 'f' }), space: new Proxy({}, { get: () => 8 }), spacing: new Proxy({}, { get: () => 8 }) };
  stub.favstyle = tagged;
  for (const m of ['styles/common.styles', 'styles/ResultList.styles', 'styles/details.styles', 'styles/resultDetails.styles', 'styles/favourite.style']) mockModule(m, stub);
  mockModule('utils/screenFit', { isNarrowWidth: () => false });
}

const NO_CPS = [];
const resultItem = (utmb) => ({
  bib: '7', name: 'Ann Alpha', position: '3', time: '01:00:00', diff: '', club: 'Club', nation: 'BEL', nation_flag: '',
  wave: '', category_name: 'SE H', status: '', utmb_index: utmb, checkpoints: NO_CPS, live_tracking_activated: 0,
  finish_rank_gender: '', finish_rank_agegroup: '', age: '', name_participant_1: '', name_participant_2: '',
});
const base = { isLoading: false, isFollowed: false, onToggleFollow() {}, product_app_id: 28, currentPovId: 132, analyticsScreenName: 's', analyticsRaceName: 'r' };
const CARDS = {
  ResultCard: { rel: 'screens/ResultList/ResultCard', label: 'allrace:race.utmbIndex', props: (u) => ({ ...base, item: resultItem(u), fromLive: 1, raceStatus: 'in_progress', showUtmbIndex: true }) },
  ResultCardBeforeRace: { rel: 'screens/ResultList/ResultCardBeforeRace', label: 'allrace:race.utmbIndex', props: (u) => ({ ...base, item: resultItem(u), raceStatus: 'not_started', showUtmbIndex: true }) },
  ResultCardLive: { rel: 'screens/ResultList/ResultCardLive', label: 'allrace:race.utmbIndex', props: (u) => ({ ...base, item: resultItem(u), fromLive: 1, raceStatus: 'in_progress', showUtmbIndex: true }) },
  RunnerInfoTab: { rel: 'screens/ResultDetailsScreen/RunnerInfoTab', label: 'runnerInfo.utmbIndex', props: (u) => ({ runnerInfo: { bib: '7', name: 'Ann Alpha', nation: 'BEL', nation_code: 'BE', nation_flag: '', category_name: 'SE H', utmb_index: u }, raceInfo: {}, showUtmbIndex: true }) },
};

function render(key, utmb) {
  stubStyles();
  const c = CARDS[key];
  const Comp = load(c.rel).default;
  const h = H.renderHook((p) => Comp(p), c.props(utmb));
  return h.result;
}
function styleKeys(style, out = []) {
  if (!style) return out;
  if (Array.isArray(style)) { style.forEach((s) => styleKeys(s, out)); return out; }
  if (typeof style === 'object' && style.__key) out.push(style.__key);
  return out;
}
function walk(node, fn) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  if (node.props) { fn(node); walk(node.props.children, fn); }
}

(async () => {
  for (const key of Object.keys(CARDS)) {
    // The live card shows nothing for a runner without an index; the others show the label + "—".
    const cases = key === 'ResultCardLive' || key === 'RunnerInfoTab' ? ['612'] : ['612', ''];
    for (const utmb of cases) {
      test(`${key} (index "${utmb}"): no badge, no split UTMB / INDEX texts`, () => {
        const tree = render(key, utmb);
        const badges = [];
        walk(tree, (n) => { for (const k of styleKeys(n.props.style)) if (BADGE_KEYS.includes(k)) badges.push(k); });
        assert.deepStrictEqual(badges, [], `badge styles still drawn: ${badges.join(', ')}`);
        const split = [];
        walk(tree, (n) => { const own = n.props.children; if (own === 'UTMB' || own === 'INDEX') split.push(own); });
        assert.deepStrictEqual(split, [], `split badge texts still drawn: ${split.join(', ')}`);
      });
      test(`${key} (index "${utmb}"): one plain label + the value`, () => {
        const tree = render(key, utmb);
        const labels = [];
        walk(tree, (n) => { if (n.props.children === CARDS[key].label) labels.push(n); });
        // The live card nests the value inside the label line: then the label is one child of an array.
        if (!labels.length) walk(tree, (n) => { const ch = n.props.children; if (Array.isArray(ch) && ch.includes(CARDS[key].label)) labels.push(n); });
        assert.strictEqual(labels.length, 1, `expected the label "${CARDS[key].label}" once, found ${labels.length}`);
        for (const k of styleKeys(labels[0].props.style)) assert.ok(!/badge|tag/i.test(k) && !BADGE_KEYS.includes(k), `label styled as a badge: ${k}`);
        if (utmb) assert.ok(textOf(tree).includes(utmb), 'index value not shown');
      });
    }
  }

  // User decision 2026-12-22: show "UTMB Index" exactly as LiveTrail wrote it, on every
  // screen: never uppercased by a style (statLabel and the details label used to make it
  // "UTMB INDEX"). Resolves the label's real styles in order; the last textTransform wins.
  const STYLE_FILES = { resultListStyle: 'styles/ResultList.styles.ts', resultInfoStyles: 'styles/resultDetails.styles.ts' };
  const styleBlock = (file, key) => {
    const src = fs.readFileSync(path.join(SRC, file), 'utf8');
    const m = new RegExp('\\n\\s*' + key + '\\s*:\\s*\\{([^}]*)\\}').exec(src);
    return m ? m[1] : '';
  };
  for (const key of Object.keys(CARDS)) {
    test(`${key}: the label is shown as written ("UTMB Index"), not uppercased`, () => {
      const tree = render(key, '612');
      const want = CARDS[key].label;
      let label = null;
      walk(tree, (n) => { const ch = n.props.children; if (ch === want || (Array.isArray(ch) && ch.includes(want))) label = label || n; });
      assert.ok(label, 'label not found');
      const file = key === 'RunnerInfoTab' ? STYLE_FILES.resultInfoStyles : STYLE_FILES.resultListStyle;
      let transform = 'none';
      for (const k of styleKeys(label.props.style)) {
        const m = /textTransform:\s*["'](\w+)["']/.exec(styleBlock(file, k));
        if (m) transform = m[1];
      }
      assert.notStrictEqual(transform, 'uppercase', `styles ${styleKeys(label.props.style).join(', ')} uppercase the label`);
    });
  }
  test('the stat-grid UTMB label keeps the heading cap (maxFontSizeMultiplier 1) like the other headings', () => {
    for (const f of ['screens/ResultList/ResultCard.tsx', 'screens/ResultList/ResultCardBeforeRace.tsx']) {
      const src = fs.readFileSync(path.join(SRC, f), 'utf8');
      const tag = /<Text style=\{\[resultListStyle\.statLabel, resultListStyle\.utmbLabel\]\}[^>]*>/.exec(src);
      assert.ok(tag && /maxFontSizeMultiplier=\{1\}/.test(tag[0]), f + ': ' + (tag && tag[0]));
    }
  });

  test('no utmb* style in the style files has a background colour (no band)', () => {
    const bad = [];
    for (const f of ['styles/ResultList.styles.ts', 'styles/resultDetails.styles.ts']) {
      const src = fs.readFileSync(path.join(SRC, f), 'utf8');
      const re = /\n\s*(utmb\w*)\s*:\s*\{([^}]*)\}/g;
      let m;
      while ((m = re.exec(src))) if (/backgroundColor/.test(m[2])) bad.push(`${f} ${m[1]}`);
    }
    assert.deepStrictEqual(bad, [], `styles with a background: ${bad.join(', ')}`);
  });

  test('label text is exactly "UTMB Index" in en/fr/nl; no "World series" key', () => {
    for (const lang of ['en', 'fr', 'nl']) {
      const list = JSON.parse(fs.readFileSync(path.join(SRC, `i18n/ResultList/${lang}.json`), 'utf8'));
      const det = JSON.parse(fs.readFileSync(path.join(SRC, `i18n/Resultdetails/${lang}.json`), 'utf8'));
      // exactly the wording LiveTrail gave, in every language (not "UTMB INDEX" / "Indice UTMB")
      assert.strictEqual(list.race.utmbIndex, 'UTMB Index', `ResultList ${lang}`);
      assert.strictEqual(det.runnerInfo.utmbIndex, 'UTMB Index', `Resultdetails ${lang}`);
      assert.ok(!('utmbSeries' in det.runnerInfo), `Resultdetails ${lang}: utmbSeries still present`);
    }
  });

  const r = await run();
  console.log(`\n${r.pass} passed, ${r.fail} failed`);
  process.exit(r.fail ? 1 : 0);
})();
