# Cloudflare Workers AI fallback

Workers AI daily-allocation exhaustion and Workers Free model unavailability now use the existing configured model fallback. Provider message errors and direct dispatches share the same classification. Explicit authentication errors retain their current handling.

On v2 hosts, these errors follow the existing sticky fallback behavior, so the configured fallback remains selected until the host restarts.
