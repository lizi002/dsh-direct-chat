# Upgrading Session Storage

[简体中文](./upgrading.zh-CN.md)

Finish any work in the previous Direct Chat version and close old instances sharing the same `DSH_HOME` before upgrading.

Direct Chat automatically imports its own session JSON files into `direct-chat/sessions.sqlite`. It removes an original only after reopening the database and verifying the metadata and every message. Unverified or conflicting originals are preserved.

- Do not run old and new versions together or downgrade in place: older versions cannot read the new SQLite database.
- This import does not move native CLI or DSH histories, account files, media, or handoff exports.
- Linux separately upgrades private histories from registered isolated accounts with recognized layouts (see [account boundaries](./account-boundaries.zh-CN.md)). It waits for the engine to become idle and does not automatically overwrite conflicts.
- Update the server and client together, restart DSH, then reload open browser tabs. If image uploads report `Unknown action`, first check that the running server and browser are on the same version.

See [session data ownership](./session-data-ownership.zh-CN.md) for verification and recovery details.
