// Team members 1..5 (2026-12-17, Bastogne-Wiltz-Bastogne 70km relay). Plain Node:
//
//   node tests/results/team_members.test.js
//   APP_SRC=<old checkout>/src node tests/results/team_members.test.js   (old code: must FAIL)
//
// Teams were built for duos, so every card joined name_participant_1 & _2 only:
// a 5-member team showed 2 names. The API now answers name_participant_1.._5.
// The REAL card components are rendered (harness.js fake React); styles are stubbed.
//
//   1. every card shows all 5 members of a 5-member team               (old: 2 - FAILS)
//   2. a duo still reads "A & B"; a solo entrant shows no team line     (guards)
//   3. "/" placeholders from an older API answer are not shown          (old: "A & /" - FAILS)
//   4. the member line has no line limit (was 2: five names cut off)   (old: 2 - FAILS)
//   5. result cards repaint when a member is filled in later            (old: Before/Live never, Card 3..5 never - FAILS)
//   6. (2026-12-18 developer test) the followed-athletes card shows the members, and the
//      search cards show the team category beside them like Event Details (old: FAILS)
const assert = require('assert');
const H = require('./harness');
const { mockModule, load, exists, test, run, textOf, findEl } = H;

const FIVE = ['Ann Alpha', 'Bert Beta', 'Cas Gamma', 'Dora Delta', 'Eli Epsilon'];
const team = (names) => {
  const o = {};
  for (let i = 1; i <= 5; i++) o[`name_participant_${i}`] = names[i - 1] || '';
  return o;
};
const NO_CPS = [];   // one array: the cards compare checkpoints by reference
const resultItem = (names, over = {}) => ({
  bib: '242', name: 'Family Five', position: '', time: '', diff: '', club: '', nation: 'BEL', nation_flag: '',
  wave: '', category_name: 'TEAM', status: '', utmb_index: '', checkpoints: NO_CPS, live_tracking_activated: 0,
  finish_rank_gender: '', finish_rank_agegroup: '', age: '', ...team(names), ...over,
});
const participantItem = (names) => ({
  bib: '242', bib_number: '242', firstname: '', lastname: 'Family Five', race_distance: '70km', wave: '',
  category_name: 'TEAM', product_app_id: 28, product_option_value_app_id: 132, race_status: 'not_started',
  profile_picture: '', live_tracking_activated: 0, customer_app_id: null, password_protected: 0, ...team(names),
});

// The fake React's memo() drops the comparator: keep it on the component for test 5.
const R = require('react');
R.memo = (c, cmp) => { c.__cmp = cmp; return c; };

// get_favourite_api.php row (followed athletes, Favourites tab), team name in `name`.
const favouriteItem = (names) => ({
  bib_number: '242', firstname: 'Family Five', lastname: '', name: 'Family Five', club: '', gender: '', nation: 'Belgique',
  nation_code: 'BE', nation_flag: '', age: '', position: '', participant_status: 'not_started', has_started: false, time: '',
  diff: '', category_name: 'TEAM', category_rank: '', finish_rank_gender: '', finish_rank_agegroup: '', last_cp_distance: '',
  checkpoints: NO_CPS, previous_cp: null, next_cp: null, distance_name: '70km', product_option_value_app_id: 132, sort_order: 1,
  race_status: 'not_started', finish_time: '', profile_picture: '', live_tracking_activated: 0, participant_app_id: null,
  customer_app_id: null, password_protected: 0, source: 'race_result', ...team(names),
});

function stubStyles() {
  const anyStyle = new Proxy({}, { get: () => ({}) });
  const stub = { commonStyles: anyStyle, resultListStyle: anyStyle, detailsStyles: anyStyle, resultInfoStyles: anyStyle,
    palette: new Proxy({}, { get: () => '#000' }), categoryColors: new Proxy({}, { get: () => '#000' }),
    fonts: new Proxy({}, { get: () => 'f' }), space: new Proxy({}, { get: () => 8 }), spacing: new Proxy({}, { get: () => 8 }) };
  stub.favstyle = anyStyle;
  for (const m of ['styles/common.styles', 'styles/ResultList.styles', 'styles/details.styles', 'styles/resultDetails.styles', 'styles/favourite.style']) mockModule(m, stub);
  mockModule('utils/screenFit', { isNarrowWidth: () => false });
}
const CARDS = {
  ResultCard: { rel: 'screens/ResultList/ResultCard', props: (item) => ({ item, isLoading: false, fromLive: 0, raceStatus: 'finished', isFollowed: false, onToggleFollow() {}, product_app_id: 28, currentPovId: 132, showUtmbIndex: false, analyticsScreenName: 's', analyticsRaceName: 'r' }) },
  ResultCardBeforeRace: { rel: 'screens/ResultList/ResultCardBeforeRace', props: (item) => ({ item, isLoading: false, isFollowed: false, onToggleFollow() {}, product_app_id: 28, currentPovId: 132, showUtmbIndex: false, raceStatus: 'not_started', analyticsScreenName: 's', analyticsRaceName: 'r' }) },
  ResultCardLive: { rel: 'screens/ResultList/ResultCardLive', props: (item) => ({ item, isLoading: false, fromLive: 1, isFollowed: false, onToggleFollow() {}, product_app_id: 28, currentPovId: 132, raceStatus: 'in_progress', analyticsScreenName: 's', analyticsRaceName: 'r' }) },
  ParticipantCard: { rel: 'screens/EventDetails/ParticipantCard', participant: true, props: (item) => ({ item, product_app_id: 28, isFollowed: false, isLoading: false, onToggleFollow() {}, raceName: 'r' }) },
  // The search results card (SearchParticipant): search now finds a team by a member's
  // name, so the card must show the members or the hit looks wrong (audit round 1).
  SearchResultCard: { rel: 'screens/ResultList/ParticipantCard', participant: true, props: (item) => ({ item, product_app_id: 28, product_option_value_app_id: 132, raceStatus: 'not_started' }) },
  // Favourites "All participants" search: same endpoint, same member search (full audit).
  AllParticipantCard: { rel: 'screens/FavouriteScreen/AllParticipantCard', participant: true, props: (item) => ({ item, product_app_id: 28, isFollowed: false, isLoading: false, onToggleFollow() {} }) },
  // Favourites "Athletes you are following in this race" (2026-12-18 developer test: team name only).
  FavouriteCard: { rel: 'screens/FavouriteScreen/FavouriteCard', favourite: true, props: (item) => ({ item, product_app_id: 28, isFollowed: true, isLoading: false, onToggleFollow() {} }) },
  RunnerInfoTab: { rel: 'screens/ResultDetailsScreen/RunnerInfoTab', runner: true, props: (item) => ({ runnerInfo: { bib: '242', name: 'Family Five', nation: 'BEL', nation_code: 'BE', nation_flag: '', ...item }, raceInfo: {}, showUtmbIndex: false }) },
};
function itemFor(key, names) {
  const c = CARDS[key];
  return c.participant ? participantItem(names) : (c.favourite ? favouriteItem(names) : (c.runner ? team(names) : resultItem(names)));
}
function render(key, names) {
  stubStyles();
  const c = CARDS[key];
  const Comp = load(c.rel).default;
  const item = itemFor(key, names);
  const h = H.renderHook((p) => Comp(p), c.props(item));
  return { h, Comp, text: textOf(h.result) };
}
// The member line: the innermost Text that holds the members.
function memberText(tree, line) {
  return findEl(tree, (p) => (typeof p.children === 'string' && p.children.includes(line)) ||
    (Array.isArray(p.children) && p.children.every((c) => c == null || typeof c !== 'object') && textOf(p.children).includes(line)));
}

(async () => {
  const results = [];

  test('helper utils/teamMembers exists', () => {
    assert.ok(exists('utils/teamMembers'), 'src/utils/teamMembers.ts missing (fix not present)');
  });
  test('helper: line format, placeholders, solo', () => {
    if (!exists('utils/teamMembers')) throw new Error('helper missing');
    const { teamMembersLine, teamMembers, sameTeamMembers } = load('utils/teamMembers');
    assert.strictEqual(teamMembersLine(team(FIVE)), 'Ann Alpha, Bert Beta, Cas Gamma, Dora Delta & Eli Epsilon');
    assert.strictEqual(teamMembersLine(team(['A', 'B'])), 'A & B', 'duo unchanged');
    assert.strictEqual(teamMembersLine(team(['A', 'B', 'C'])), 'A, B & C');
    assert.strictEqual(teamMembersLine(team(['A'])), 'A');
    assert.strictEqual(teamMembersLine(team([])), '', 'solo');
    assert.strictEqual(teamMembersLine(undefined), '');
    assert.strictEqual(teamMembersLine({}), '', 'older API without the fields');
    assert.deepStrictEqual(teamMembers(team(['/', ' Gus Eta ', ' / ', '-', ''])), ['Gus Eta']);
    assert.deepStrictEqual(teamMembers(team(['Anaïs Vé', '?', '—'])), ['Anaïs Vé']);
    assert.strictEqual(sameTeamMembers(team(['A']), team(['A', '/'])), true);
    assert.strictEqual(sameTeamMembers(team(['A']), team(['A', 'B'])), false);
    // Same drop rule as the API (no letter/digit -> not a name), for an older API answer.
    for (const ph of ['…', '+', "'", '~', '&', '=', '<>', '"', '|', '%', '[ ]', '...']) {
      assert.deepStrictEqual(teamMembers(team(['Ann', ph])), ['Ann'], `placeholder ${JSON.stringify(ph)} kept`);
    }
    assert.deepStrictEqual(teamMembers(team(['O\'Neil', 'Jo-Ann', 'Ø', '7'])), ["O'Neil", 'Jo-Ann', 'Ø', '7']);
  });
  results.push(await run('helper'));

  for (const key of Object.keys(CARDS)) {
    test(`${key}: a 5-member team shows all 5 names`, () => {
      const { text } = render(key, FIVE);
      for (const n of FIVE) assert.ok(text.includes(n), `${n} missing in: ${text}`);
    });
    test(`${key}: a duo reads "A & B"; a solo entrant has no team line`, () => {
      assert.ok(render(key, ['Hal Theta', 'Ivy Iota']).text.includes('Hal Theta & Ivy Iota'));
      const r = render(key, []);
      assert.ok(!r.text.includes(' & '), `solo shows a team line: ${r.text}`);
      assert.strictEqual(r.text.includes('Hal') || r.text.includes('Ann'), false, 'solo entrant got a member line');
    });
    test(`${key}: "/" placeholders are not shown`, () => {
      const { text } = render(key, ['Fay Zeta', '/', '/']);
      assert.ok(text.includes('Fay Zeta'), text);
      assert.ok(!/Fay Zeta\s*&\s*\//.test(text) && !text.includes('& /'), `placeholder shown: ${text}`);
    });
    test(`${key}: the member line has no line limit (all 5 names stay readable)`, () => {
      // Full audit 2026-12-17: 4 lines (~88 chars at 320pt, ~68 at x1.35 text) cut the
      // last of five long names ("… & Luc Pe…"). The API caps a team at 5, so the line
      // is bounded without a limit.
      const { h } = render(key, FIVE);
      const el = memberText(h.result, 'Dora Delta');
      assert.ok(el, 'member Text not found');
      assert.strictEqual(el.props.numberOfLines, undefined, `numberOfLines=${el.props.numberOfLines}`);
    });
  }
  results.push(await run('cards'));

  for (const key of ['ResultCard', 'ResultCardBeforeRace', 'ResultCardLive', 'ParticipantCard', 'SearchResultCard', 'AllParticipantCard', 'FavouriteCard']) {
    test(`${key}: repaints when member 3 is filled in after the list is open`, () => {
      const { Comp } = render(key, FIVE);
      const cmp = Comp.__cmp;
      assert.ok(typeof cmp === 'function', 'no memo comparator');
      const before = CARDS[key].props(itemFor(key, ['Ann Alpha', 'Bert Beta']));
      const after = CARDS[key].props(itemFor(key, ['Ann Alpha', 'Bert Beta', 'Cas Gamma']));
      assert.strictEqual(cmp(before, after), false, 'comparator says "same" -> stale card');
      const same = CARDS[key].props(itemFor(key, ['Ann Alpha', 'Bert Beta', 'Cas Gamma']));
      assert.strictEqual(cmp(after, same), true, 'equal members must not force a repaint');
    });
  }
  test('ParticipantCard: repaints when the category on the team line is filled in later', () => {
    const { Comp } = render('ParticipantCard', FIVE);
    const props = (cat) => CARDS.ParticipantCard.props({ ...participantItem(FIVE), category_name: cat });
    assert.strictEqual(Comp.__cmp(props(''), props('TEAM')), false, 'stale "A, B … " line without the category');
  });
  // 2026-12-18 developer test: the search cards (Results and Favourites) showed the members
  // without the TEAM category that Event Details shows; the followed card showed neither.
  // Same line as Event Details: members, then the category, joined with " · ".
  for (const key of ['ParticipantCard', 'SearchResultCard', 'AllParticipantCard', 'FavouriteCard']) {
    test(`${key}: the team line carries the category beside the members (as Event Details)`, () => {
      const { text } = render(key, ['Hal Theta', 'Ivy Iota']);
      assert.ok(text.includes('Hal Theta & Ivy Iota \u00b7 TEAM'), `no "members · TEAM" line in: ${text}`);
    });
    test(`${key}: repaints when the category on the team line is filled in later`, () => {
      const { Comp } = render(key, FIVE);
      const props = (cat) => CARDS[key].props({ ...itemFor(key, FIVE), category_name: cat });
      assert.strictEqual(Comp.__cmp(props(''), props('TEAM')), false, 'stale line without the category');
    });
  }
  test('FavouriteCard: repaints when the organiser renames the team (name)', () => {
    const { Comp } = render('FavouriteCard', FIVE);
    const a = CARDS.FavouriteCard.props(favouriteItem(FIVE));
    const b = CARDS.FavouriteCard.props({ ...favouriteItem(FIVE), name: 'Team Five' });
    assert.strictEqual(Comp.__cmp(a, b), false, 'old team name stays on screen');
  });
  for (const key of ['ParticipantCard', 'SearchResultCard', 'AllParticipantCard']) {
    test(`${key}: repaints when the organiser renames the team (lastname)`, () => {
      const { Comp } = render(key, FIVE);
      const a = CARDS[key].props(participantItem(FIVE));
      const b = CARDS[key].props({ ...participantItem(FIVE), lastname: 'Team Five' });
      assert.strictEqual(Comp.__cmp(a, b), false, 'old team name stays on screen');
    });
  }
  results.push(await run('repaint'));

  // "This is me" / register list (EventDetails/ParticipantResult.tsx): its rows are built
  // inside the screen, so this is a source check (the screen needs the whole registration flow).
  test('ParticipantResult ("This is me" list): rows show the team members', () => {
    const s = H.source('screens/EventDetails/ParticipantResult.tsx');
    assert.ok(s.includes("from '../../utils/teamMembers'"), 'helper not imported');
    assert.ok(/teamMembersLine\(participant\)/.test(s), 'rows do not build the members line');
    assert.ok(/<Text style=\{detailsStyles\.rowMeta\}>\s*\{\[teamMembersLine\(participant\), participant\.category_name\]\.filter\(Boolean\)\.join\(' \\u00b7 '\)\}/.test(s),
      'member line: not "members \u00b7 category" like the other cards, or line-limited');
  });
  results.push(await run('this is me'));

  const pass = results.reduce((a, r) => a + r.pass, 0), fail = results.reduce((a, r) => a + r.fail, 0);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
