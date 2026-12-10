# Pre-race audit prompt (copy, fill in the 4 lines at the top, paste to Claude)

```
Event: <event name>, product_app_id <id>, race date(s) <dates>, timezone <tz>
Latest prod backup: D:\db_backup\<file>.sql.gz   (import only the tables needed into db_larssie_live_1024)
What is deployed on prod right now: larssie main <commit or "up to date">, app OTA <commit or "latest master">
Special this time: <e.g. Challenge A/B numbers, night race, shared contest lists, loop course, nothing special>

Do a full end-to-end pre-race audit of tracking, results and the other app features for this event, the same way as
for Terhills (event 25) and Dinant Winter (event 26). Do not assume anything: check the live APIs, the backup and the
code, study it thoroughly, fix what is wrong, add test cases with the real data, run them and show me the results.

1. Live setup (read-only, public prod APIs, slowly: the API has a rate limit)
   - event_detail_api: every distance - date, gun, end time, sort order, contest (pair via the live map gpx_url
     ?distance=), registration_closed, GPX attached, participant_count and finished_count (must be 0 before each gun;
     simulated RaceResult data is cleared by the client - check it again on race morning).
   - every Challenge / classification / extra list: contest paired with the right day distance, times equal to that
     distance, closed to Connect, participant tab as expected.
   - RaceResult participant feed (event race_result_api_url): row count per contest = participant_count, no duplicate
     or empty bibs, plain 1-3 digit bibs that should not be there, A/B pairs (same e-mail, right contests), missing e-mails.
   - every result list (get_event_ranking_api, all pages): columns recognised, checkpoints_list in order, finish
     distance = real distance, positions / gender / age group vs times, DNF/DNS, runners without age group, runners on
     one list but not on the list they belong with.
2. Prod backup: event + distance config, every connected runner (oc_participant_app race_id) on the right distance,
   bib on that distance's list (get_result_detail_api), no duplicates, Challenge runners A on day 1 / B on day 2,
   nobody connected on a list-only distance, participant-row race/end times equal to the distance (push window).
3. GPX of every distance (download the live files, md5): length vs RaceResult finish distance, start-finish gap,
   loop course, every place the route passes within 40 m of itself more than 1 km further on (twins, shared lead-in
   out and home, out-and-back spurs, hairpins), the finish area shape (does the route pass the finish point before the
   line?), checkpoints / waypoints.
4. Replays: copy tests/tracking_api/dinant_tracking_http_test.php (or terhills_) to <event>_tracking_http_test.php with
   the real GPX in fixtures/<event>/ and the real CP km / finish distances, and cover every race-day case on EVERY
   route at race pace and walking pace: GPS finish, start crowd, late first fix, phone killed, long queued backlog,
   aid-station stops with and without fixes, RaceResult bib not crossed (GPS must never finish it), RaceResult finish,
   standing near the finish, every twin / shared section found in step 3 at both ends, end time passing while runners
   are out, multi-day accounts (day 2 starts at 0), fast runner and slow walker. A failure is either a real bug (fix it,
   with a test that fails before and passes after) or a test mistake (explain why, with the numbers).
5. Regression: php tests/run_branch.php tracking_api registration shared_contest live_result rr_unranked live_window
   crons (larssie main) and every app suite + npx tsc --noEmit (PFSLive master). Restore .cardtest files the runs
   change. Run php tests/seed.php --remove from C:/xampp/htdocs/larssie afterwards.
6. Code changed since the last event on larssie main and PFSLive master (git log): anything touching tracking,
   RaceResult reads, crons, pushes, rankings, Connect - say whether it is deployed and whether the suites cover it.
7. Report: what is correct, what the client must fix (short Slack reply), what we must fix or deploy before the gun,
   and a race-day check list (finished_count 0 on race morning, raceday_check.php on every backup + logs upload).
Rules: commit only on my go, never push without asking, never overwrite db_larssie_live, no adb/emulator,
no personal data (names, e-mails, dob) in reports or committed fixtures.
```
