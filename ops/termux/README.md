# Termux daily crawl scheduling

Deployment snapshot for this phone; no credentials or shell profiles are stored here.

## Schedule (Asia/Shanghai)

- Midday: weekdays, start within 13:30–13:45; job 1002.
- Evening: every day, start within 21:30–21:45; job 1003.
- Legacy file/slot names `1350` and `2200` are retained for compatibility.
- No automatic catch-up outside the window. Manual `--force` is explicit.

## Layers

1. `runit` supervises `daily-crawl`, which checks both windows every minute.
2. Android jobs are persisted, run every 15 minutes, and restore the service on
   invocation even outside a crawl window. Registration uses `--network any`.
3. The watcher repairs missing Android jobs every five minutes without resetting
   jobs already present. Each slot has a flock and a daily completion stamp.
4. A login-shell hook calls `ensure-daily-job --if-missing`. The boot hook needs
   the separate Termux:Boot Android app to be installed and opened first.

`runit` restores its child, not an Android force-stopped app. Neither Android
periodic jobs nor this process-based watcher guarantees exact wakeups during
deep sleep. Reboot and force-stop recovery require separate on-device tests.

## Install / verify

Install the Termux packages `runit termux-services` first, then run
`bash ops/termux/install.sh` from the repository. It replaces only the listed
daily-crawl scripts and service definition, not shell profiles or secrets.

```sh
python scripts/test_daily_scheduler.py
~/bin/ensure-daily-job --if-missing
termux-job-scheduler --pending
SVDIR="$PREFIX/var/service" sv status "$PREFIX/var/service/daily-crawl"
cat ~/.local/share/daily-midday-watch.heartbeat
```

The heartbeat contains epoch seconds and the watcher PID. Verify it advances.
Registration exit code alone is insufficient; both IDs must read back.
For a real Android callback test, schedule `~/bin/daily-scheduler-probe` as a
one-shot temporary job. It only appends a timestamp and PID; it never crawls.
Verify a new entry in `~/.local/share/daily-scheduler-probe.log`.

## Verification on December 3, 2026

- Manual midday crawl completed at 13:57, quality `ok: true`, pushed and muse notified.
- Killed watcher PID 28382; runit restarted it as PID 29714.
- Android one-shot job 1099 ran the no-crawl probe at 14:04:36 Beijing time;
  it then disappeared from pending as expected.
- Both periodic jobs read back as persisted. `--network none` caused blank
  output on the installed API; switching both jobs to `any` restored output.
- Termux:Boot was not installed: the boot hook is staged, not reboot-verified.
- Stopped the service and invoked the scheduled entry outside a crawl window:
  it restored the watcher and correctly skipped a duplicate crawl.
- Offline tests passed all ten time/weekend cases and both per-slot locks.

Do not infer that every blank API response is a delayed broadcast, or that a
single callback test proves all VPN, reboot, battery, and Doze conditions.
