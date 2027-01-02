### Stage-B evidence trust and legacy lean records

- Lean Turbo lane, phase, reviewer, and critic records without authenticated heads are moved to `.legacy-quarantined` and treated as absent. Trusted writers then publish a fresh authenticated record; the old unsigned bytes are not imported as authority.
- Authenticated heads now require a live in-memory writer transaction token. This blocks direct hive-file forgery by a shell actor that cannot call plugin internals. A same-user process that can invoke those internals remains inside the trust boundary.
- Trusted writers replace untrusted headless member paths, including symlinks, while records with an existing unverifiable authenticated head remain quarantined.
