# Race-day check prompt (fill in the line with the backup / logs, paste to Claude on each upload)

Before the first upload of each race day: check that finished = 0 on every distance (simulated RaceResult data cleared).

```
Race day check: Bastogne-Wiltz-Bastogne - Castle Trail Wiltz (event 28).
Backup: D:\db_backup\cceubvdzfw_2026_12_27_06_20_01.sql.gz   Logs: D:\raceday_2026-12-27\logs
Run raceday_import.sh + raceday_check.php 28 with the logs. Chase EVERY anomaly to its root cause
(false finishes, silent/quiet runners and pushes, gaps, distance back, duplicates, FATAL, old app versions,
runners on the wrong distance or bib), check finished counts vs RaceResult, and the Challenge lists.
No code change mid-race unless tracking is breaking now. Short report + what changed since the last upload.
```

How it runs (larssie checkout, read-only, imports into db_larssie_live_1024):

```bash
cd C:/xampp/htdocs/larssie
bash tests/tracking_api/raceday_import.sh D:/db_backup/<backup>.sql.gz
php  tests/tracking_api/raceday_check.php <product_app_id> --logs=<folder with the api_logs files>
```

Dinant Winter 2026: event 26, Sat 12 Dec night (guns 18:00-19:15) + Sun 13 Dec (guns 08:00-09:30).
