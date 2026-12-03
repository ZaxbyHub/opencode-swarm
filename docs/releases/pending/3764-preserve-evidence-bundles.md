# Preserve unsupported task evidence bundles

## What changed

When an append encounters an unreadable or unsupported bundle, it rejects with a recovery error whose `recoveryPath` points to the original file. Copy the original from that path before repairing the bundle and retrying. Compatible legacy retrospectives remain appendable.

## Why

A failed read or unsupported entry could previously cause an append to replace the bundle and lose existing evidence.
