# Correction: provider-error evidence in v7.192.3

The published [v7.192.3 release notes](../v7.192.3.md) describe the Lean
Turbo provider-error work. This correction records implementation details
that were missing from that release summary; the published release body stays
unchanged.

## Runtime evidence

Provider failures are carried by the assistant message's `info.error`.
The shared `readProviderMessageError` reader also recognizes early
`finish: 'length'` as `MessageOutputLengthError` and
`finish: 'content-filter'` as `MessageContentFilterError`. The
provider-message-error module documents the consumers and distinguishes the
asynchronous `dispatch-lanes` collect path, which handles early finish
values, from its blocking `runLane` path, which does not inspect
`info`. The Lean Turbo lane uses the shared reader for `info.error`.

The canonical transient status set is **408, 429, 500, 502, 503, 504, and
529**. These structured statuses are classified by the provider error
classification module; quota and authentication failures retain their own
categories and retry policy.

## Evidence boundary

This erratum clarifies the shipped runtime paths and their present behavior.
It does not claim that every prompt consumer reads provider errors or that
blocking lane collection has the same early-finish handling as asynchronous
collection.
