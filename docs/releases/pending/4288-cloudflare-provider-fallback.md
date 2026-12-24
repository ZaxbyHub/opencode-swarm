# Cloudflare Workers AI fallback

The Workers AI daily neuron allocation error and the Workers Free refusal for an `@cf/` model now advance the configured fallback. Explicit authentication errors retain their current handling.

On v2 hosts, the fallback model remains selected until the host restarts, even after the daily neuron allocation resets. Evaluation and mutation generation stop after one attempt on these messages when they use the same model for every attempt.
