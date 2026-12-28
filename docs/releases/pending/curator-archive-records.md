## Fixed

- The curator now records an archive only for the recommendation that archived the entry. Before, an archive recommendation that lost to another recommendation for the same entry still wrote an archive event and retired, or marked stale, the generated skills of that entry, although the entry stayed active.
- Two archive recommendations for one entry now write one archive event, not two.
- The curator's `skipped` count now includes a recommendation that was not applied because another recommendation for the same entry came first.

Skills that this defect already retired or marked stale are not restored automatically.
