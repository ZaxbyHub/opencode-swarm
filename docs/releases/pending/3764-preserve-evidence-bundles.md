# Preserve unsupported task evidence bundles

## What changed

An append to an unreadable or unsupported bundle now returns the original file path for recovery. Copy the original from that path before repairing the bundle and retrying. Compatible legacy retrospectives remain appendable.

## Why

A failed read or unsupported entry could previously cause an append to replace the bundle and lose existing evidence.
