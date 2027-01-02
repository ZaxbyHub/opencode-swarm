### Stage-B evidence trust and legacy lean records

- Lean Turbo lane, phase, reviewer, and critic records without authenticated heads are moved to `.legacy-quarantined` and treated as absent. Trusted writers then publish a fresh authenticated record; the old unsigned bytes are not imported as authority.
- Authenticated heads require an exact writer-registered commit. A durable commit log restores trusted heads after restart or cache eviction, while rejecting shell-written heads and unregistered staged publications. A same-user process that can invoke plugin internals remains inside the trust boundary.
- Trusted writers replace untrusted headless member paths, including symlinks, while records with an existing unverifiable authenticated head remain quarantined. Ingestion retries bind re-sealing to a separately writer-registered durable outcome; keyless legacy lean reads quarantine bytes and return absent.
