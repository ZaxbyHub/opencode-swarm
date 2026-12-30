# SearchApi as an opt-in General Council search provider

`council.general.searchProvider` accepts `"searchapi"`, beside Tavily, Brave, Keenable and SpecStream. The default stays `tavily`, so nothing changes unless a config selects it.

- Each search is one `GET https://www.searchapi.io/api/v1/search` with `engine=google` and `q`, authenticated with `SEARCHAPI_API_KEY` as a Bearer token. Redirects are refused, and a search has 15 seconds to finish.
- The key is read only from `SEARCHAPI_API_KEY`. A Tavily or Brave `council.general.searchApiKey` is never sent to SearchApi, the same scoping Keenable and SpecStream have (#3762).
- Without the key, `web_search` returns the structured missing key result and no request is made.
- Results map the reply's `organic_results` to the shared title, URL and snippet shape. Inline base64 images in the reply are not passed on, and rows without a snippet are dropped, as for the other providers.
- Freshness is applied through `time_period`.
- A search that SearchApi reports as failed inside a 200 reply is an error, not an empty result. A search that found nothing is an empty result.
- Google redirect links (`https://www.google.com/goto?url=...`) are kept as returned, with the site added to the title. `web_fetch` on them can return a Google check page instead of the page behind them.

No migration is needed. A config that selects `searchapi` is rejected by plugin versions that predate it, so switch `searchProvider` back to a supported value before downgrading.
