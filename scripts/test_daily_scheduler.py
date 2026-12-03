#!/usr/bin/env python3
"""Local, offline gate/lock checks. Never launch a browser or a crawl."""
import fcntl
import os
from pathlib import Path
import subprocess

home = Path.home()
entry = home / 'bin/daily-1350'
future = '2099-01-05'
cases = [
    ('1350', '1', '1329', 3), ('1350', '1', '1330', 0),
    ('1350', '1', '1345', 0), ('1350', '1', '1346', 3),
    ('1350', '6', '1335', 3), ('1350', '7', '1335', 3),
    ('2200', '6', '2129', 3), ('2200', '6', '2130', 0),
    ('2200', '7', '2145', 0), ('2200', '7', '2146', 3),
]
for slot, dow, hhmm, expected in cases:
    env = {**os.environ, 'DAILY_DATE': future, 'DAILY_SLOT': slot,
           'DAILY_DOW': dow, 'DAILY_HHMM': hhmm}
    run = subprocess.run([str(entry), '--check'], env=env,
                         capture_output=True, text=True, timeout=5)
    assert run.returncode == expected, (slot, dow, hhmm, run.stdout, run.stderr)

for slot in ('1350', '2200'):
    stamp = home / f'.local/share/daily-{slot}-lastrun'
    before = stamp.read_bytes() if stamp.exists() else None
    with (home / f'.local/share/daily-{slot}-run.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # --force would crawl without the held lock. Assert it exits unchanged.
        run = subprocess.run([str(entry), '--force'],
                             env={**os.environ, 'DAILY_SLOT': slot},
                             capture_output=True, text=True, timeout=10)
        assert run.returncode == 0 and not run.stdout, run
    assert (stamp.read_bytes() if stamp.exists() else None) == before
print('PASS: 10 gate boundaries/weekends; both slot locks prevent forced duplicates')
