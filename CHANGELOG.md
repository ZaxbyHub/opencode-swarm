# Changelog

## [7.209.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.209.2...v7.209.3) (2027-01-02)


### Bug Fixes

* **background:** close the review findings on critic gate proof ([65fb679](https://github.com/ZaxbyHub/opencode-swarm/commit/65fb6796c7968a329689ca0078b9fe449f89a036)), refs [#4379](https://github.com/ZaxbyHub/opencode-swarm/issues/4379)
* **background:** give synchronous child processes their full time limit on Bun for Windows ([59bcb86](https://github.com/ZaxbyHub/opencode-swarm/commit/59bcb8609f6d798180b064009fb276cc56f318c8))
* **background:** ignore lane boards and name the limits of the retry proof ([#4391](https://github.com/ZaxbyHub/opencode-swarm/issues/4391)) ([dcd150d](https://github.com/ZaxbyHub/opencode-swarm/commit/dcd150d0354c0fea746b3fe2b015eabef543eb28))
* **background:** mark an answer without a certain end as truncated ([#4391](https://github.com/ZaxbyHub/opencode-swarm/issues/4391)) ([380594c](https://github.com/ZaxbyHub/opencode-swarm/commit/380594c4d417c75f7ef0281f61d12368e79aea18))
* **background:** prove the retry approval from the newest answer ([#4391](https://github.com/ZaxbyHub/opencode-swarm/issues/4391)) ([4807136](https://github.com/ZaxbyHub/opencode-swarm/commit/48071369ee073a19d9e4d5ef31e2e12a919bc67d))
* **background:** refresh Bun's spawn clock before a synchronous child process ([#4396](https://github.com/ZaxbyHub/opencode-swarm/issues/4396)) ([5717c9d](https://github.com/ZaxbyHub/opencode-swarm/commit/5717c9d725f0bdc85f074ee18701858cef5571af))
* **background:** require a positive verdict for every critic gate ([#4391](https://github.com/ZaxbyHub/opencode-swarm/issues/4391)) ([8242a10](https://github.com/ZaxbyHub/opencode-swarm/commit/8242a1071a04a4be0a71fa417c5cd8af78064f5d))
* **background:** require a real approval for every critic gate ([f583995](https://github.com/ZaxbyHub/opencode-swarm/commit/f583995a5c9dd70a77cc67619f4370ea5314d9ce))
* **background:** require an approved critic verdict for gate proof ([ea667de](https://github.com/ZaxbyHub/opencode-swarm/commit/ea667dedf4e13698d29a46751d28b2c9ef48e93f))
* **background:** require an approved critic verdict for gate proof ([924f8e5](https://github.com/ZaxbyHub/opencode-swarm/commit/924f8e55ead2429a0e183428b9207b69e4526147)), refs [#4379](https://github.com/ZaxbyHub/opencode-swarm/issues/4379)
* **background:** retry a synchronous process that times out at once ([#4396](https://github.com/ZaxbyHub/opencode-swarm/issues/4396)) ([190c0a5](https://github.com/ZaxbyHub/opencode-swarm/commit/190c0a594231aace7287abd7b803d3d60414d8e9))
* **knowledge:** bind a repair block to a session and a phase number ([11ffff0](https://github.com/ZaxbyHub/opencode-swarm/commit/11ffff0b4a33bd72fd2932b26b1f5ab01847f26a))
* **knowledge:** close the review findings on the receipt repair ([c3afa58](https://github.com/ZaxbyHub/opencode-swarm/commit/c3afa582ae08078e402407e73007bee2fbf844c9))
* **knowledge:** repair large, full and damaged receipt stores ([14ed071](https://github.com/ZaxbyHub/opencode-swarm/commit/14ed07141f63659f9d3511b04fcd161321553b47))
* **knowledge:** use one separator in the repair message ([0b08d44](https://github.com/ZaxbyHub/opencode-swarm/commit/0b08d44408c31c178f100c6e5ab76224d94997f2))
* **plan:** accept only complete bold and complete envelopes ([#4390](https://github.com/ZaxbyHub/opencode-swarm/issues/4390)) ([56a361b](https://github.com/ZaxbyHub/opencode-swarm/commit/56a361b96e58c3b58ce9b48ea6e8a7ae38308e0e))
* **plan:** read a critic answer inside its task envelope ([#4390](https://github.com/ZaxbyHub/opencode-swarm/issues/4390)) ([7783c24](https://github.com/ZaxbyHub/opencode-swarm/commit/7783c24b2d5ec695a27b178efd6a75704052c590))
* **plan:** read no negative critic verdict as approved ([43758a6](https://github.com/ZaxbyHub/opencode-swarm/commit/43758a6c1d37174207f6b4c5b176df925de8634b))
* **plan:** read no negative critic verdict as APPROVED ([#4390](https://github.com/ZaxbyHub/opencode-swarm/issues/4390)) ([2872f2f](https://github.com/ZaxbyHub/opencode-swarm/commit/2872f2f24cb746ba65c8ecde0dae2b2047e77085))
* **plan:** refuse a critic answer that the host cut ([#4390](https://github.com/ZaxbyHub/opencode-swarm/issues/4390)) ([d72ea9f](https://github.com/ZaxbyHub/opencode-swarm/commit/d72ea9f1f2db63f37f205f0659f57e6b751ee19a))
* **plan:** refuse every completed envelope without its end ([#4390](https://github.com/ZaxbyHub/opencode-swarm/issues/4390)) ([293c571](https://github.com/ZaxbyHub/opencode-swarm/commit/293c57139a508f0fabb45d63d62064a7e85d4180))
* **utils:** resolve Git before the clock refresh and correct the records ([#4396](https://github.com/ZaxbyHub/opencode-swarm/issues/4396)) ([eb7712d](https://github.com/ZaxbyHub/opencode-swarm/commit/eb7712deef95f100b795b0227a0f6e9b60d1dc4e))

## [7.209.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.209.1...v7.209.2) (2027-01-01)


### Bug Fixes

* **background:** keep a closeout notice newer than earlier offers ([c205bbb](https://github.com/ZaxbyHub/opencode-swarm/commit/c205bbbf67cf22f0301b07b23298ce61cfc378e6))
* **background:** keep a replaced notice newer than its offers ([4a25492](https://github.com/ZaxbyHub/opencode-swarm/commit/4a2549274631bb970196ae36c656fa3c6fb0e76b))
* **background:** keep bodies that are read after delivery ([1e49649](https://github.com/ZaxbyHub/opencode-swarm/commit/1e49649c1eda996ac4da9cec393eedad0fa127df))
* **background:** keep every sounding board and coder body for 7 days ([778e57f](https://github.com/ZaxbyHub/opencode-swarm/commit/778e57f875c118271449ce4e6fd6c2dffb383ef1))
* **background:** offer each advisory once before repeats, deliver after two ([0de54df](https://github.com/ZaxbyHub/opencode-swarm/commit/0de54df781e9dacee9110e34547af36da378fd72))
* **background:** offer every background notice once before repeats ([3939176](https://github.com/ZaxbyHub/opencode-swarm/commit/3939176c39c3f821af93247b90039b201972361a))
* **background:** record an offer without a new stored field ([db1b042](https://github.com/ZaxbyHub/opencode-swarm/commit/db1b0424076e0a00e5abcb775c9fb59781fdc321))
* **background:** retry coder settlement after a git timeout, then release the slot ([3361844](https://github.com/ZaxbyHub/opencode-swarm/commit/33618445ba1a989c5e59c5b8a1a6c0b48e8f5c52))
* **ci:** always make two v2 startup timing tries ([c320239](https://github.com/ZaxbyHub/opencode-swarm/commit/c3202391d1338abafa570adbb7ffcebff8ef3f8a))
* **ci:** fail a v2 startup try that exceeds the hang guard ([733fd75](https://github.com/ZaxbyHub/opencode-swarm/commit/733fd757b9fb23bb4ad839da445f873ddd2064f5))
* **ci:** give the v2 startup timing check a third try ([e1ad8a7](https://github.com/ZaxbyHub/opencode-swarm/commit/e1ad8a7513b8e9c3090307e6a3532638a04055ae))
* **ci:** make at most three v2 startup timing tries ([3ef40dd](https://github.com/ZaxbyHub/opencode-swarm/commit/3ef40dd790108716865cfff9aafb7ef3bc0349c6))
* **ci:** record the new ci.yml hash in the required-check evidence ([23c8eec](https://github.com/ZaxbyHub/opencode-swarm/commit/23c8eec41db597efbaedf4c0fa39c2a156c8a9bb))
* **ci:** retry a slow v2 startup timing within a fixed limit ([cd98f8c](https://github.com/ZaxbyHub/opencode-swarm/commit/cd98f8c874aa70f74fa24b021be3b56d3c0a5f63)), refs [#4374](https://github.com/ZaxbyHub/opencode-swarm/issues/4374)
* **evidence:** count recovered rows right and report corrupt-only cleanups ([98661c4](https://github.com/ZaxbyHub/opencode-swarm/commit/98661c4b77fd08d28d82c58cb14142b5aad68dd4))
* **evidence:** keep only complete late rows, and report a failed prune ([b9c2471](https://github.com/ZaxbyHub/opencode-swarm/commit/b9c2471d9d44824b4c2179c08c51e507a4d3dd70))
* **evidence:** keep rows that are added during a documents cache prune ([4732dad](https://github.com/ZaxbyHub/opencode-swarm/commit/4732dadb334dfc026386b32e1de365b2a7376e37))
* **evidence:** prune a documents cache of any size ([75b5d07](https://github.com/ZaxbyHub/opencode-swarm/commit/75b5d07c882719b159f348bf03727c148273c750))
* **evidence:** prune a documents cache of any size ([2ec992c](https://github.com/ZaxbyHub/opencode-swarm/commit/2ec992c4e1812f3a657ee291aead36693b4d51f0))
* **knowledge:** keep lock contention and clean up after a failed stat ([3c34841](https://github.com/ZaxbyHub/opencode-swarm/commit/3c3484141f5b69b03e9cb49e0a4746b889564212)), refs [#4366](https://github.com/ZaxbyHub/opencode-swarm/issues/4366)
* **knowledge:** wait out short windows errors on the receipt lock ([3a2d4fd](https://github.com/ZaxbyHub/opencode-swarm/commit/3a2d4fd333f0950302ee9be13fb437bcbbe9e555))
* **skills:** do not let one process that crashes the scan hide the others ([8960e4f](https://github.com/ZaxbyHub/opencode-swarm/commit/8960e4fd3d7fcceac9b11c17de6775bd2663762c))
* **skills:** keep the issue-tracer package under the copy limit ([f058942](https://github.com/ZaxbyHub/opencode-swarm/commit/f0589422b65af0e20455fe7ae003a2f5e730f4da))
* **skills:** keep the macOS message when a late reading finds nothing ([6c279fb](https://github.com/ZaxbyHub/opencode-swarm/commit/6c279fba7532e4cfab98359d2e6029a4b3dde32b))
* **skills:** save one process scan after a deadline ([89473b9](https://github.com/ZaxbyHub/opencode-swarm/commit/89473b9217afbc2c1aa95fc460db7c52ce8e994e))
* **skills:** stop own-group processes of a check after a signal on windows ([224caaf](https://github.com/ZaxbyHub/opencode-swarm/commit/224caafc49a06a25efe5ed5f7e2b7b28bd7938f1))
* **skills:** stop own-group processes of a check at its deadline ([e1b5e0f](https://github.com/ZaxbyHub/opencode-swarm/commit/e1b5e0f9e418b8c2349554f650659494e64238ee))
* **skills:** stop own-group processes of a check at its deadline ([4b7df5e](https://github.com/ZaxbyHub/opencode-swarm/commit/4b7df5ecc3f334514083ae3caaa981be1dec8a41))
* **skills:** tell when macOS gave no process list during a check ([a59dccc](https://github.com/ZaxbyHub/opencode-swarm/commit/a59dccc80c45bd7d27584619178352ee81b1c9b9))

## [7.209.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.209.0...v7.209.1) (2026-12-31)


### Bug Fixes

* **knowledge:** rotate the receipt archive so the ledger cannot lock itself ([0cabc80](https://github.com/ZaxbyHub/opencode-swarm/commit/0cabc8039fb9b1d0d1cac0637417310133e7a5f5))

## [7.209.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.9...v7.209.0) (2026-12-31)


### Features

* **council:** add searchapi as an opt-in web search provider ([96ae247](https://github.com/ZaxbyHub/opencode-swarm/commit/96ae247fa8f4df685fc022dcee231bbb83b95f02))


### Bug Fixes

* **council:** classify searchapi emptiness by status and rows, validate specstream keys ([9591a6f](https://github.com/ZaxbyHub/opencode-swarm/commit/9591a6fe075a728496fdf699b2c3c59231c66bb2))

## [7.208.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.8...v7.208.9) (2026-12-29)


### Bug Fixes

* **retention:** update worktree core line citations after the merge of main ([b4233fb](https://github.com/ZaxbyHub/opencode-swarm/commit/b4233fb9f1d8d22451bf92ce98a450013c256a90))
* **sandbox:** run multi-line windows commands when cmd.exe skips the current directory ([17a1e65](https://github.com/ZaxbyHub/opencode-swarm/commit/17a1e658fad2ceece15d56f91433e064a3bc9194))
* **skills:** report a check killed at its deadline as a timeout ([3093a64](https://github.com/ZaxbyHub/opencode-swarm/commit/3093a64a4153edb6f64eec3a2dd605d36dcdda36))
* **test-impact:** keep test history and cleanups working through short windows locks ([e95f7d6](https://github.com/ZaxbyHub/opencode-swarm/commit/e95f7d610d38f5bc43f0f79c434958272b88606e))

## [7.208.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.7...v7.208.8) (2026-12-28)


### Bug Fixes

* **close:** keep the sqlite sidecars of a swarm.db that close cannot remove ([89e22b8](https://github.com/ZaxbyHub/opencode-swarm/commit/89e22b8dc4da897d4590916bb4a5b666d89f9e68)), refs [#4204](https://github.com/ZaxbyHub/opencode-swarm/issues/4204)
* **delegations:** close the review findings on over-budget recovery ([2e071dd](https://github.com/ZaxbyHub/opencode-swarm/commit/2e071dd0cbe012c93dfaa3fe644aec66cc98986b)), refs [#4204](https://github.com/ZaxbyHub/opencode-swarm/issues/4204)
* **delegations:** recover the pending-delegation store when it is over budget ([8df9350](https://github.com/ZaxbyHub/opencode-swarm/commit/8df9350de8839f9d2a3be69e01f1c95c257cac58))
* **guardrails:** refuse human-only calls and forced pushes in more shell spellings ([e5974b8](https://github.com/ZaxbyHub/opencode-swarm/commit/e5974b8848431313aad23429634677322f43cceb))
* **issue-tracer:** make evidence gates fail closed on bad input ([4d3fe72](https://github.com/ZaxbyHub/opencode-swarm/commit/4d3fe7218848f26c7d01714cedd8833866887e51))
* **knowledge:** finish injection records before the plugin closes ([075b90b](https://github.com/ZaxbyHub/opencode-swarm/commit/075b90b2edf5b7a151beead71962db1591ea95c5))
* **locks:** report a lost directory lock instead of throwing from a timer ([b1c328b](https://github.com/ZaxbyHub/opencode-swarm/commit/b1c328b14ea1b6781a1ecd2c6803a2778ef77a12))
* **scope:** report the right reason when two sessions claim one scope ([48c31cf](https://github.com/ZaxbyHub/opencode-swarm/commit/48c31cf6e3b8d23069c0458f14869d470d18e6c6))
* **security:** charge a long chain of wrappers to the work limit ([#4220](https://github.com/ZaxbyHub/opencode-swarm/issues/4220)) ([bf0c8db](https://github.com/ZaxbyHub/opencode-swarm/commit/bf0c8db7e4fcf8ca523d3141f09236ad08f31b72))
* **security:** read what follows an inner shell script ([#4220](https://github.com/ZaxbyHub/opencode-swarm/issues/4220)) ([20d03ca](https://github.com/ZaxbyHub/opencode-swarm/commit/20d03ca1372ce69437cddafc3a0918f9eed24849))
* **session:** bound worktree pointer reads and stop at a filesystem boundary ([01eaa71](https://github.com/ZaxbyHub/opencode-swarm/commit/01eaa71bdc2dac33e7f8c6e559494f438435a036))
* **skills:** renew the contract digest of swarm-pr-review ([7c7261c](https://github.com/ZaxbyHub/opencode-swarm/commit/7c7261c08cf5091a9977c9ae824effe9f87e702d))

## [7.208.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.6...v7.208.7) (2026-12-26)


### Bug Fixes

* **curator:** record an archive only for the applied recommendation ([1c17664](https://github.com/ZaxbyHub/opencode-swarm/commit/1c1766475da2b7325d49127b2c574b0668c7a4ee))
* **pr-workflow:** keep a saved scope claim when its shadow file cannot be written ([9e4c9b6](https://github.com/ZaxbyHub/opencode-swarm/commit/9e4c9b6f52400ff644b41a8736818353b61fa9bd))
* **pr-workflow:** make checkout restore and the session lock survive file faults ([8e6e7cc](https://github.com/ZaxbyHub/opencode-swarm/commit/8e6e7cc86ce0e06a4561adcbc298a6159053baa5))

## [7.208.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.5...v7.208.6) (2026-12-26)


### Bug Fixes

* **ci:** close the review findings on release runs, downloads and mac evidence ([27bef5b](https://github.com/ZaxbyHub/opencode-swarm/commit/27bef5b7c535215142de09baa8042ab6986f1ea9))
* **ci:** verify windows docker readiness before every build ([555994f](https://github.com/ZaxbyHub/opencode-swarm/commit/555994f38853cb0d2b437680eb8f30ae9160f5ba))
* **context:** preserve concurrent updates during skills refresh ([1b75d94](https://github.com/ZaxbyHub/opencode-swarm/commit/1b75d947f866e0ae8621b57de2e29ba5a8af2b03))
* **context:** preserve read-only and empty context files ([4ae45d7](https://github.com/ZaxbyHub/opencode-swarm/commit/4ae45d776939ed0d1fd6f633cfcb4678b5130ee0))
* **db:** stop silent write loss after database files are deleted ([c82657a](https://github.com/ZaxbyHub/opencode-swarm/commit/c82657a62a3f274698ea03118700d199ea02f76d))
* **db:** stop silent write loss after database files are deleted ([dc58711](https://github.com/ZaxbyHub/opencode-swarm/commit/dc58711242135c3d42555ac527473a41683ac35a))
* **guardrails:** --timing takes no separate argument ([dd711c8](https://github.com/ZaxbyHub/opencode-swarm/commit/dd711c832620807776fc9ef1ce5b05ec955c61c8))
* **guardrails:** block residual unread-verb spellings ([be44d86](https://github.com/ZaxbyHub/opencode-swarm/commit/be44d86eb9dad16e9a3f66439db59687f72c803d))
* **guardrails:** block residual unread-verb spellings ([#4072](https://github.com/ZaxbyHub/opencode-swarm/issues/4072) [#4077](https://github.com/ZaxbyHub/opencode-swarm/issues/4077) [#4082](https://github.com/ZaxbyHub/opencode-swarm/issues/4082)) ([1c69140](https://github.com/ZaxbyHub/opencode-swarm/commit/1c69140ace40e5e5d25ccdcc5f0c0aa54c77ff0e))
* **guardrails:** close pr-review bypasses in unread-verb scan ([170b35a](https://github.com/ZaxbyHub/opencode-swarm/commit/170b35ac223cfb5102981953fa5feb51ca9aa3bd))
* **guardrails:** close unread-verb bypasses found in PR [#4305](https://github.com/ZaxbyHub/opencode-swarm/issues/4305) review ([3bccace](https://github.com/ZaxbyHub/opencode-swarm/commit/3bccace67e540b52c6c7059caea831c036b44736))
* **guardrails:** scan per-segment unwrap products ([fb52e29](https://github.com/ZaxbyHub/opencode-swarm/commit/fb52e29c874058364fd7801c651c9c97191b8ae8))
* **guardrails:** scan unwrapped products and harden residual rules ([3ffb4d5](https://github.com/ZaxbyHub/opencode-swarm/commit/3ffb4d5fcacf82a7a547e0fa99be7fdd040b474c))
* **release:** close review findings on fragment round-trip ([448e3fa](https://github.com/ZaxbyHub/opencode-swarm/commit/448e3fa575225e34e76fa7c4316601c4062e6d16)), refs [#4278](https://github.com/ZaxbyHub/opencode-swarm/issues/4278)
* **release:** match every published form of a release fragment ([78eb956](https://github.com/ZaxbyHub/opencode-swarm/commit/78eb956bf8cef9bb8ca6229d15082b2f0a6cb7c4))
* **release:** match every published form of a release fragment ([d088faa](https://github.com/ZaxbyHub/opencode-swarm/commit/d088faaf19bee6fbf79026a61bb77ba8757a4df1)), refs [#4278](https://github.com/ZaxbyHub/opencode-swarm/issues/4278)
* **session:** compare network shares without letter case ([8ab0d37](https://github.com/ZaxbyHub/opencode-swarm/commit/8ab0d3776892151efc812b63f97c216bdb8c5de6))
* **session:** count a nested bare repo as its own repo ([c63f554](https://github.com/ZaxbyHub/opencode-swarm/commit/c63f554858b1f6c96b9e58bbf87abc4808e255aa))
* **session:** count worktrees without starting git at session start ([500bae4](https://github.com/ZaxbyHub/opencode-swarm/commit/500bae4eaac7a97ec157c79e14ab9e6a6fb45961))
* **session:** count worktrees without starting git at session start ([accbef4](https://github.com/ZaxbyHub/opencode-swarm/commit/accbef418694416065d785f8b30e38203adc43fa)), refs [#4223](https://github.com/ZaxbyHub/opencode-swarm/issues/4223)
* **session:** do not follow a git pointer to another network share ([782b5e6](https://github.com/ZaxbyHub/opencode-swarm/commit/782b5e6fc8e875ee4412c8cc57e16e77e1204055))

## [7.208.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.4...v7.208.5) (2026-12-25)


### Bug Fixes

* **context:** address generated section review findings ([3fb2e14](https://github.com/ZaxbyHub/opencode-swarm/commit/3fb2e148bb4b3ed70bc0c7eacdaec5c0247218ec))
* **context:** preserve notes during generated section refreshes ([171ae54](https://github.com/ZaxbyHub/opencode-swarm/commit/171ae54876e4c2759da694a6e34a59d7b20dda58))
* **db:** harden [#4249](https://github.com/ZaxbyHub/opencode-swarm/issues/4249) stale-handle eviction (probe errors, transactions, checkpoint) ([6529eb6](https://github.com/ZaxbyHub/opencode-swarm/commit/6529eb6f54cc7b20a3eca4e2826ad47c646e6809))
* **db:** reopen project DB when .swarm/swarm.db was deleted ([#4249](https://github.com/ZaxbyHub/opencode-swarm/issues/4249)) ([c180630](https://github.com/ZaxbyHub/opencode-swarm/commit/c18063088171f926a843d018dce396eebaba7603))
* **tools:** distinguish phase receipt policy rejections from retryable failures ([df5d8fe](https://github.com/ZaxbyHub/opencode-swarm/commit/df5d8fec89c23fb37816f84cab21781dee5aba86))
* **tools:** distinguish phase receipt policy rejections from retryable failures ([46e1c7b](https://github.com/ZaxbyHub/opencode-swarm/commit/46e1c7b7186f34ab306cbb2db77390f4136b3a91))

## [7.208.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.3...v7.208.4) (2026-12-24)


### Bug Fixes

* **phase-complete:** verify explicit files in directory-scoped tasks ([a31aad9](https://github.com/ZaxbyHub/opencode-swarm/commit/a31aad98031fd482f20eee6f7545d97039ed2474))
* preserve coder retry accounting across v2 provider failures ([58c8112](https://github.com/ZaxbyHub/opencode-swarm/commit/58c8112338dd8c4c91ddcd4a4854944052ac3692))
* preserve coder retry accounting across v2 provider failures ([bc83ffa](https://github.com/ZaxbyHub/opencode-swarm/commit/bc83ffa7d4991fdad92d0c30e91692c494b9a30c))
* preserve open coder round admission on replay ([dc75276](https://github.com/ZaxbyHub/opencode-swarm/commit/dc7527677b4e671a6112b15d6168d7c4025f517f))
* preserve read-only phase commit lock diagnostics ([54f2aa4](https://github.com/ZaxbyHub/opencode-swarm/commit/54f2aa407d4561f166c37711d08964b169eed963))
* reject orphan receipt archives before ledger cutover ([b2f3ab2](https://github.com/ZaxbyHub/opencode-swarm/commit/b2f3ab21eac6da599d348c655ac474cbffc7a979))
* validate receipt identity under the phase commit lock ([0f0fce2](https://github.com/ZaxbyHub/opencode-swarm/commit/0f0fce2c7098eb36f509cd7bb295958d8a687963))
* validate receipt identity under the phase commit lock ([d9c34bd](https://github.com/ZaxbyHub/opencode-swarm/commit/d9c34bda101c5ce4e8f615c51d203d6521064a07))

## [7.208.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.2...v7.208.3) (2026-12-24)


### Bug Fixes

* **agent-activity:** clarify flush diagnostics and coverage ([8acc47a](https://github.com/ZaxbyHub/opencode-swarm/commit/8acc47a11f53898da17b1765d4cbe62843510383))
* **agent-activity:** preserve concurrent context updates ([2bf6545](https://github.com/ZaxbyHub/opencode-swarm/commit/2bf6545bf45ba70f5db15e85aed0965a968f7bfb))
* **agent-activity:** preserve concurrent context updates ([fc38ebc](https://github.com/ZaxbyHub/opencode-swarm/commit/fc38ebcc9bb13eb23c2c1cc594aef78df37fa1d6))
* **phase-complete:** attribute snapshot limit refusals to the input that consumed the budget (Refs [#4270](https://github.com/ZaxbyHub/opencode-swarm/issues/4270)) ([3b549ab](https://github.com/ZaxbyHub/opencode-swarm/commit/3b549abfe5c615a59e15771ddabc2d5a48a53460))
* **phase-complete:** count the refused file and mark snapshot totals as partial ([fde5879](https://github.com/ZaxbyHub/opencode-swarm/commit/fde58790e87122f7ce4bc3bd4380573f97c0be5d))

## [7.208.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.1...v7.208.2) (2026-12-23)


### Bug Fixes

* **issue-tracer:** close PR 4245 review findings in the freeze gate and relay ([4f4d5b6](https://github.com/ZaxbyHub/opencode-swarm/commit/4f4d5b6c51d0f51a44987c9de4e15e275ecf5ae4))
* **issue-tracer:** keep the skill within the bundled copy bounds ([1fb46e6](https://github.com/ZaxbyHub/opencode-swarm/commit/1fb46e67f81e53e472b79b12e3d21b09e018cddf))
* **lifecycle:** close telemetry stream, OTLP exporter timer, and heartbeat listener on dispose ([7d5743c](https://github.com/ZaxbyHub/opencode-swarm/commit/7d5743cd0e2656f60af977286016f03f8a3a2054))
* **lifecycle:** keep listeners for evicted roots, bound exporter state, sync producer citations ([b997aa0](https://github.com/ZaxbyHub/opencode-swarm/commit/b997aa0ca788eb95b94a472179c81ad8709ae40b))
* **lifecycle:** own telemetry resources per instance and address review findings ([cb2247d](https://github.com/ZaxbyHub/opencode-swarm/commit/cb2247d57ff04027994301910e2250381904a7c3))
* multi-issue published-argv parity and frozen --expect authoring rule ([469e395](https://github.com/ZaxbyHub/opencode-swarm/commit/469e395443a2b94c8f8e723f2b06b8aa94046754))
* **observability:** keep accepted-batch counters across a handover ([b45b189](https://github.com/ZaxbyHub/opencode-swarm/commit/b45b1893f1104c770c5a399e3f386fd2f9ea75d1))
* **observability:** key exporter counters by canonical project root ([9560ba8](https://github.com/ZaxbyHub/opencode-swarm/commit/9560ba830df8499f00c560c6e50bebc6cb3e0d78))
* **reset-session:** keep recorded Lean recovery lanes without a confirm token ([a05dc10](https://github.com/ZaxbyHub/opencode-swarm/commit/a05dc1065b0d367a75d7a91d218096a3b45bd798))
* **telemetry:** bound owned streams and keep stale flush cycles off newer state ([733e4ee](https://github.com/ZaxbyHub/opencode-swarm/commit/733e4ee4327139961aab511d95d7fdc44954ba28))
* **telemetry:** release evicted roots on dispose, test cache bounds, repoint citations ([e90ebd7](https://github.com/ZaxbyHub/opencode-swarm/commit/e90ebd798cbfcee6024b55c33a7229f98573e0a5))
* update the recovery.ts temp-constructor citation ([4dcc66d](https://github.com/ZaxbyHub/opencode-swarm/commit/4dcc66d06af299bd3d53c92cf6e5fd1d20eef9a4))
* **worktree:** address lane preservation review feedback ([b6793dd](https://github.com/ZaxbyHub/opencode-swarm/commit/b6793dd6c1f342a01aeddbf821a301fcde83b569))
* **worktree:** clearer refusal for leftover lanes, portable link test, coverage for retirement and link guards ([0ab8a24](https://github.com/ZaxbyHub/opencode-swarm/commit/0ab8a242fa13f4c39d6e799a80debc24fd757a54))
* **worktree:** compare tracked-file ctime on Windows as well ([119ddc3](https://github.com/ZaxbyHub/opencode-swarm/commit/119ddc36028002a1dc3145ec03a189a6d0ac8adb))
* **worktree:** keep Lean Turbo lane checkouts on failure cleanup ([be680c6](https://github.com/ZaxbyHub/opencode-swarm/commit/be680c6660957cb7c4f1a70a865ec2850943365e))
* **worktree:** preserve lane work during merge and recovery ([94cfdf2](https://github.com/ZaxbyHub/opencode-swarm/commit/94cfdf2dbff9d9d65174a950b323eb093ce74108))
* **worktree:** protect preserved lane state from retention sweep; update shifted citations and tests ([a3e0d69](https://github.com/ZaxbyHub/opencode-swarm/commit/a3e0d69c61ea67b3a6b9a10cd22fda8c0932be88))
* **worktree:** resolve review findings on landed cleanup and lane recovery ([8097bbb](https://github.com/ZaxbyHub/opencode-swarm/commit/8097bbbbb2b9c6b0499363a36a2b838f91930784))

## [7.208.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.208.0...v7.208.1) (2026-12-22)


### Bug Fixes

* **skills:** let the merge-queue watch template report an evicted pr ([223f81d](https://github.com/ZaxbyHub/opencode-swarm/commit/223f81d6ef33165cd621de8823cdfc0d3f3e1d56))
* **skills:** let the merge-queue watch template report an evicted pr ([afc317a](https://github.com/ZaxbyHub/opencode-swarm/commit/afc317af317eadc14bdd0bed73dbd6313a489d76))

## [7.208.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.22...v7.208.0) (2026-12-21)


### Features

* **issue-tracer:** make the plan-critic loop converge (protocol 3.2.0) ([5e28ea5](https://github.com/ZaxbyHub/opencode-swarm/commit/5e28ea56acc1245fb0bf1f41cf2b567c6698595a))


### Bug Fixes

* **issue-tracer:** close review findings on protocol 3.2.0 ([ffe3f2a](https://github.com/ZaxbyHub/opencode-swarm/commit/ffe3f2a1e9c123ec1553151263abe9d63f1c0f41))
* **issue-tracer:** count bold and quoted ruling lines in amendment-cycles ([02efc7b](https://github.com/ZaxbyHub/opencode-swarm/commit/02efc7b1bf6dda5b2ab4896e9fc4bd3ebc45780b))
* **issue-tracer:** report ruling lines in any markup in amendment-cycles ([e5fcdeb](https://github.com/ZaxbyHub/opencode-swarm/commit/e5fcdeb7ba00c02af9e619e83d97f6f8ff8b0df6))

## [7.207.22](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.21...v7.207.22) (2026-12-21)


### Bug Fixes

* **coder-retry:** address pr review feedback on superseded replays, docs and pins ([fa19d77](https://github.com/ZaxbyHub/opencode-swarm/commit/fa19d77aea6bb28df699a56554f07b163af63820))
* **coder-settlement:** dedupe retry charges, refuse superseded rounds, track v2 async coders ([9c2fa8d](https://github.com/ZaxbyHub/opencode-swarm/commit/9c2fa8d83bcb82631f367456693ef6d7a3ebc9b4))
* **coder-settlement:** dedupe retry charges, refuse superseded rounds, track v2 async coders ([66176ec](https://github.com/ZaxbyHub/opencode-swarm/commit/66176ec210b182a797592674b2add1945f377529)), refs [#4234](https://github.com/ZaxbyHub/opencode-swarm/issues/4234) [#4202](https://github.com/ZaxbyHub/opencode-swarm/issues/4202) [#4233](https://github.com/ZaxbyHub/opencode-swarm/issues/4233)
* **delegation-gate:** decide the legacy background-coder round skip under the evidence lock ([02a45bd](https://github.com/ZaxbyHub/opencode-swarm/commit/02a45bd06b4121f8fe7fd5e1699f65360ed36221)), refs [#4202](https://github.com/ZaxbyHub/opencode-swarm/issues/4202)

## [7.207.21](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.20...v7.207.21) (2026-12-20)


### Bug Fixes

* **worktree:** never report an empty lane merged while it holds unmerged work ([ecc1a6d](https://github.com/ZaxbyHub/opencode-swarm/commit/ecc1a6db6584a3d3459a500de71e5e9856a92df6))

## [7.207.20](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.19...v7.207.20) (2026-12-19)


### Bug Fixes

* **deps:** pin release-please-action to v5.0.3 (ships dist rebuild) ([e1b94b9](https://github.com/ZaxbyHub/opencode-swarm/commit/e1b94b9894ad40b96e7b7be1ecb9469ef3667a9d))
* **stage-b,worktree:** unwedge stage-b settlement and empty-lane merge-back ([5af49e5](https://github.com/ZaxbyHub/opencode-swarm/commit/5af49e568fa73babf8b2da12ca088127fbc2752d))

## [7.207.19](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.18...v7.207.19) (2026-12-19)


### Bug Fixes

* **4186:** bounded fail-closed redesign of census/resolver (review R8 R17/R18/R19/R20) ([cada88c](https://github.com/ZaxbyHub/opencode-swarm/commit/cada88c4b4173963d06ee99c431934f122cfc938))
* **4186:** close default-plus-namespace scan and unknown-join corpus gaps (review R4 R8/R9) ([d8f4c56](https://github.com/ZaxbyHub/opencode-swarm/commit/d8f4c5609ff432ea7f3634518904844023422dda))
* **4186:** close fail-open closure, scan, and corpus-identity gaps (review R3 R6/R7/R2) ([67d353b](https://github.com/ZaxbyHub/opencode-swarm/commit/67d353bffc58dace0f3b2f58386ef83cd377627c))
* **4186:** fail closed on conditional corpus paths, opaque maps, and non-declaration parser refs (review R6 R12/R13/R14) ([2b6047f](https://github.com/ZaxbyHub/opencode-swarm/commit/2b6047f91a049f7649fefe7c0fe1ce1136d1744d))
* **4186:** fail closed on direct-basename reads, function-local aliases, reassigned parameters (review R9 R21/R22/R23) ([f001c25](https://github.com/ZaxbyHub/opencode-swarm/commit/f001c25e112a08a5cfe87f5c53d2a9c7c3d75ed9))
* **4186:** fail closed on escaping corpus composition and template-literal parser refs (review R7 R15/R16) ([5bdada9](https://github.com/ZaxbyHub/opencode-swarm/commit/5bdada9ba8f7be644b52f5ad054694faedc69562))
* **4186:** fail closed on mutable module-name initializers and destructuring reassignment (review R11 R25/R26) ([899cfb8](https://github.com/ZaxbyHub/opencode-swarm/commit/899cfb84ef976c34d8a04eaa38d4b15613741ae0))
* **4186:** fail closed on unknown path components and per-file import census (review R5 R9/R10/R11) ([48a6287](https://github.com/ZaxbyHub/opencode-swarm/commit/48a6287620bb3d19892f54a1e9d5de77d2613288))
* **4186:** fail closed on unresolved parameter-alias dynamic loads and compound reassignment (review R10 R22/R24) ([27a2a2f](https://github.com/ZaxbyHub/opencode-swarm/commit/27a2a2fb3129263bbb643f7a347f25a9e97fee13))
* **4186:** rebase onto main, route js-yaml bump through dep-bump channel ([550d08c](https://github.com/ZaxbyHub/opencode-swarm/commit/550d08c23e9cdd04682be14fc7c70583df46c2d9))

## [7.207.18](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.17...v7.207.18) (2026-12-18)


### Bug Fixes

* **knowledge:** address [#4206](https://github.com/ZaxbyHub/opencode-swarm/issues/4206) review (pins, import order, defensive conflict route) ([6d06d21](https://github.com/ZaxbyHub/opencode-swarm/commit/6d06d214d08fb22803edcc29c561bf83465f2820))
* **knowledge:** give deterministic receipt-ledger rejections typed permanent codes ([c408d8b](https://github.com/ZaxbyHub/opencode-swarm/commit/c408d8b689c2230bebab18e219d522c3c7195642))

## [7.207.17](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.16...v7.207.17) (2026-12-18)


### Bug Fixes

* **coder-settlement:** longest TTL across roots, pin claimed roots at eviction, mark failed registrations ([#4199](https://github.com/ZaxbyHub/opencode-swarm/issues/4199)) ([96c947a](https://github.com/ZaxbyHub/opencode-swarm/commit/96c947a1fd01294032a51c39d3523cad68b7c6a6))
* **coder-settlement:** measure coder recency from guardrails' last successful completion ([#4199](https://github.com/ZaxbyHub/opencode-swarm/issues/4199)) ([f6407d8](https://github.com/ZaxbyHub/opencode-swarm/commit/f6407d839d15c2ee1f89dfc0508210bd40aa73b6))
* **coder-settlement:** require the quiet period at every liveness probe; pin the floor and ABORTED text ([#4199](https://github.com/ZaxbyHub/opencode-swarm/issues/4199)) ([b73248b](https://github.com/ZaxbyHub/opencode-swarm/commit/b73248b83d427233f474fd321c371779ba8552ff))
* **coder-settlement:** resolve the stale-claim policy over every registered root ([#4199](https://github.com/ZaxbyHub/opencode-swarm/issues/4199)) ([f3f07ca](https://github.com/ZaxbyHub/opencode-swarm/commit/f3f07ca1cee8203647e3eb6b8707bfed0860cb1e))
* **coder-settlement:** turn stale reclaim off when the quiet period outlasts the idle sweep ([#4199](https://github.com/ZaxbyHub/opencode-swarm/issues/4199)) ([63c4af6](https://github.com/ZaxbyHub/opencode-swarm/commit/63c4af6a3e867558d1ca7ef5ed6463d589f7078d))
* **guardrails:** drop loop-variable resolution from the human-only check ([4263dfb](https://github.com/ZaxbyHub/opencode-swarm/commit/4263dfb6a6f2a6a132677813fbcac13cb6e54622))
* **guardrails:** end a command at & or | after an escaped &lt; or &gt; ([7c445d4](https://github.com/ZaxbyHub/opencode-swarm/commit/7c445d4f2d104b926eb85bd0a63044bb57bdc923))
* **guardrails:** harden human-only and cmd.exe prefix guards after [#4160](https://github.com/ZaxbyHub/opencode-swarm/issues/4160) ([6013d6d](https://github.com/ZaxbyHub/opencode-swarm/commit/6013d6d0f186872025933d478180473034c6b718))
* **guardrails:** never lose a comment-blind segment to the comment split ([7732e16](https://github.com/ZaxbyHub/opencode-swarm/commit/7732e165f1ccb5725250293425fe9ff6f50a1a77))
* **guardrails:** read a process substitution whole before the human-only split ([cb46978](https://github.com/ZaxbyHub/opencode-swarm/commit/cb469788f73cde84b1c3c0e13dd05862d1269182))
* **guardrails:** read the human-only check past bash redirections ([844d7d5](https://github.com/ZaxbyHub/opencode-swarm/commit/844d7d5e441cd00c07bc9c3c2a51ea3e78a751f4))
* **guardrails:** strip named handles and process-substitution targets ([0f04065](https://github.com/ZaxbyHub/opencode-swarm/commit/0f040658de8a4c28f9bb08dfc75c11e90adbded5))
* reclaim wedged coder settlements and reap stale pending-completions ([#4199](https://github.com/ZaxbyHub/opencode-swarm/issues/4199)) ([78019e6](https://github.com/ZaxbyHub/opencode-swarm/commit/78019e687350c24148b0e75f80aa8c9fd3595513))
* **state:** keep a session the idle sweep would drop while its coder is still live ([#4199](https://github.com/ZaxbyHub/opencode-swarm/issues/4199)) ([b0c5324](https://github.com/ZaxbyHub/opencode-swarm/commit/b0c5324cb8e9a882359b1ddf01e59f9a59d6d7e3))

## [7.207.16](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.15...v7.207.16) (2026-12-17)


### Bug Fixes

* **agent-activity:** guard context.md flush against concurrent edits (lost update) ([acb6198](https://github.com/ZaxbyHub/opencode-swarm/commit/acb6198b5dffb2d81042c98ebe438e6f3af63604))
* **agent-activity:** skip non-regular context.md; pin guard ordering, ENOENT strictness and skip warnings ([#4209](https://github.com/ZaxbyHub/opencode-swarm/issues/4209)) ([b8eb734](https://github.com/ZaxbyHub/opencode-swarm/commit/b8eb734f33c09093df722e4be1bb0058173928cc))

## [7.207.15](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.14...v7.207.15) (2026-12-17)


### Bug Fixes

* **background:** admit a current-round completion only for the open coder dispatch ([#4170](https://github.com/ZaxbyHub/opencode-swarm/issues/4170)) ([d143be0](https://github.com/ZaxbyHub/opencode-swarm/commit/d143be01be9d0e557fb5d728c587dd27299868a2))
* **background:** answer settled retries before the late check; pin the same-call tail ([#4170](https://github.com/ZaxbyHub/opencode-swarm/issues/4170)) ([fab607b](https://github.com/ZaxbyHub/opencode-swarm/commit/fab607b1befa8b353e403cd2de107360508e6651))
* **guardrails:** check destructive verbs hidden behind wrappers ([#4072](https://github.com/ZaxbyHub/opencode-swarm/issues/4072) [#4077](https://github.com/ZaxbyHub/opencode-swarm/issues/4077) [#4082](https://github.com/ZaxbyHub/opencode-swarm/issues/4082)) ([c0e702b](https://github.com/ZaxbyHub/opencode-swarm/commit/c0e702b2c73427d29ad5f15da8ed53f0e6907f4e))
* **guardrails:** retain abbreviated ln target directories and make substitution quote scanning literal-aware ([8fa948e](https://github.com/ZaxbyHub/opencode-swarm/commit/8fa948e543273d9fd27802c0549726c080b72732))
* **save-plan:** keep omitted size/depends/acceptance/fr_refs on ordinary revisions ([#4190](https://github.com/ZaxbyHub/opencode-swarm/issues/4190)) ([fcf939b](https://github.com/ZaxbyHub/opencode-swarm/commit/fcf939bddeb3281d23214fbf93238f82d4ca4b52))
* settle current-round background coder completions on Stage-A-passed tasks ([#4170](https://github.com/ZaxbyHub/opencode-swarm/issues/4170)) ([09141e4](https://github.com/ZaxbyHub/opencode-swarm/commit/09141e49a4538d63c2c379a4968cb3fed47b0d41))
* **skills:** preserve feedback skill line cap and pin lifecycle rules ([b2f8156](https://github.com/ZaxbyHub/opencode-swarm/commit/b2f81567933d7b1ef9b2e0c80d658e6ad3b32a82))
* **skills:** stop PR feedback after upstream merge ([5d42bc5](https://github.com/ZaxbyHub/opencode-swarm/commit/5d42bc55fa692146c3b8235ec33d759785ba974d))
* **skills:** stop PR feedback after upstream merge ([0c4207a](https://github.com/ZaxbyHub/opencode-swarm/commit/0c4207adc37c5f9e051ada9d3d0db28618adaa46))

## [7.207.14](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.13...v7.207.14) (2026-12-15)


### Bug Fixes

* **knowledge-receipt:** accept id-equivalent short-form phase labels in receipt filing ([#4183](https://github.com/ZaxbyHub/opencode-swarm/issues/4183)) ([d709bbd](https://github.com/ZaxbyHub/opencode-swarm/commit/d709bbd65feaa4c971efe43d7abd68798121808c))
* **knowledge-receipt:** address review feedback on short-form phase tolerance ([#4183](https://github.com/ZaxbyHub/opencode-swarm/issues/4183)) ([8878593](https://github.com/ZaxbyHub/opencode-swarm/commit/8878593bd2fb178ad1c23b4eea270451b633903a))
* **stage-b:** name the capture loss in the observer advisory ([#4193](https://github.com/ZaxbyHub/opencode-swarm/issues/4193)) ([f8ec637](https://github.com/ZaxbyHub/opencode-swarm/commit/f8ec63734a496fdcac571b12e7383af01c96af51))
* **stage-b:** treat an empty captured gate result as a capture loss, not a failure ([#4193](https://github.com/ZaxbyHub/opencode-swarm/issues/4193)) ([7340167](https://github.com/ZaxbyHub/opencode-swarm/commit/7340167db6a541cea96b584901f0ed25be0672ec))
* **stage-b:** treat an empty captured gate result as a capture loss, not a failure ([#4193](https://github.com/ZaxbyHub/opencode-swarm/issues/4193)) ([ed17eeb](https://github.com/ZaxbyHub/opencode-swarm/commit/ed17eebdb78362ad1434308af92a4fa0ff4b17f8))

## [7.207.13](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.12...v7.207.13) (2026-12-14)


### Bug Fixes

* **issue-tracer:** address portable replay review ([9174f21](https://github.com/ZaxbyHub/opencode-swarm/commit/9174f21a161ad4b06ae2836fdad7e08b78efe479))
* **issue-tracer:** replay checkpoints with portable skill paths ([266d426](https://github.com/ZaxbyHub/opencode-swarm/commit/266d4262f19e93d52e13443da6d790b3b9dbd4f3))

## [7.207.12](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.11...v7.207.12) (2026-12-14)


### Bug Fixes

* completion gate exempts in-flight gate rounds for the awaiting task ([#4168](https://github.com/ZaxbyHub/opencode-swarm/issues/4168)) ([23d2de9](https://github.com/ZaxbyHub/opencode-swarm/commit/23d2de96cd6773574e754087690bc507c0bd25df))
* completion gate exempts in-flight gate rounds for the awaiting task ([#4168](https://github.com/ZaxbyHub/opencode-swarm/issues/4168)) ([65c6601](https://github.com/ZaxbyHub/opencode-swarm/commit/65c66015f1106caf1b2e0fe3ae6098353b051f5c))
* **delegation-gate:** bound the in-flight round exemption to active rounds and execution tools ([#4168](https://github.com/ZaxbyHub/opencode-swarm/issues/4168)) ([312adec](https://github.com/ZaxbyHub/opencode-swarm/commit/312adec367524157e07febe37611c805c03c2a66))
* **gate-evidence:** narrow receipt-lifetime claim; pin dispatch-after-reopen ([#4164](https://github.com/ZaxbyHub/opencode-swarm/issues/4164)) ([054ffe2](https://github.com/ZaxbyHub/opencode-swarm/commit/054ffe2cdccab3df707ca4c3f55108d662b85b76))
* reconcile stale background coder terminals with real work into Stage A ([#4166](https://github.com/ZaxbyHub/opencode-swarm/issues/4166)) ([ee01c16](https://github.com/ZaxbyHub/opencode-swarm/commit/ee01c1619b7646582ad9d58fac4693531f6af496))
* reconcile stale background coder terminals with real work into Stage A ([#4166](https://github.com/ZaxbyHub/opencode-swarm/issues/4166)) ([99711e1](https://github.com/ZaxbyHub/opencode-swarm/commit/99711e1b8cd7944a16d84910fb4d318f8cd6d30b))
* **registry:** re-point gate-evidence citations shifted by [#4165](https://github.com/ZaxbyHub/opencode-swarm/issues/4165) review edit ([f05bba4](https://github.com/ZaxbyHub/opencode-swarm/commit/f05bba4ca65b31e95c955539b86c74a241dd6bef))
* repair_idle reopens keep verified Stage-B gate receipts ([#4164](https://github.com/ZaxbyHub/opencode-swarm/issues/4164)) ([6d9a213](https://github.com/ZaxbyHub/opencode-swarm/commit/6d9a213ad549b1103271f81b1c53de3c6bb87bf5))
* repair_idle reopens keep verified Stage-B gate receipts ([#4164](https://github.com/ZaxbyHub/opencode-swarm/issues/4164)) ([c4f2573](https://github.com/ZaxbyHub/opencode-swarm/commit/c4f2573cebeb4f72237c74a35c22c6951d68ff3f))
* **repair:** make Stage-B receipt retention an explicit opt-in ([#4164](https://github.com/ZaxbyHub/opencode-swarm/issues/4164)) ([c572a48](https://github.com/ZaxbyHub/opencode-swarm/commit/c572a48b62e5d8333f2f0ef95bd230caa7fd0d51))
* **residue:** recover empty markerless quarantine batch ([07cba95](https://github.com/ZaxbyHub/opencode-swarm/commit/07cba95db5bff8f9ba35e418a3d0ed124a5cd006))
* **residue:** serialize quarantine and rollback cleanup ([cb507b5](https://github.com/ZaxbyHub/opencode-swarm/commit/cb507b58be2aecae3cab5670b32c808f55be068c))
* **scope:** enforce the declaration age cap on every durable path and keep stale-revision retirement denies ([4ff2e8e](https://github.com/ZaxbyHub/opencode-swarm/commit/4ff2e8e1206d11f72a59e52b58dca64ed411a335))
* **scope:** resolve PR [#4179](https://github.com/ZaxbyHub/opencode-swarm/issues/4179) review feedback — mixed-cause diagnostic, fragment accuracy, teardown hardening ([c466424](https://github.com/ZaxbyHub/opencode-swarm/commit/c4664244da411d51bad7dcf32ba4ea9369e7f697))
* **scope:** ship the PR [#4150](https://github.com/ZaxbyHub/opencode-swarm/issues/4150) feedback-round remainder ([7a61d34](https://github.com/ZaxbyHub/opencode-swarm/commit/7a61d34526365edfe79e8df3018acccad5140f1c))
* **scope:** ship the PR [#4150](https://github.com/ZaxbyHub/opencode-swarm/issues/4150) feedback-round remainder ([53db25f](https://github.com/ZaxbyHub/opencode-swarm/commit/53db25fafaa8a3d6f124a00282b2192f4ae22581))
* **stage-a:** reconcile only stale/error terminals; add negative tests and docs ([#4166](https://github.com/ZaxbyHub/opencode-swarm/issues/4166)) ([6896e18](https://github.com/ZaxbyHub/opencode-swarm/commit/6896e18ac78a123dc12a03c8a4418d8488ed2607))

## [7.207.11](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.10...v7.207.11) (2026-12-12)


### Bug Fixes

* **host/v2:** apply explicit agent model pins on the v2 host registration ([6989935](https://github.com/ZaxbyHub/opencode-swarm/commit/6989935d924f30556ce77629bb8e769b12219abc))
* **host/v2:** cover the v2 model-pin wiring and correct the review disclosures ([0b5df2d](https://github.com/ZaxbyHub/opencode-swarm/commit/0b5df2d710fda04483021d8347629ef5f6c60423))

## [7.207.10](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.9...v7.207.10) (2026-12-11)


### Bug Fixes

* **external-skills:** guide malformed revoke history recovery ([2eedc4b](https://github.com/ZaxbyHub/opencode-swarm/commit/2eedc4bc911a5b4bdaac93f9c0d5dc6ba8674bee))
* **external-skills:** reject malformed revoke history records ([b8457c9](https://github.com/ZaxbyHub/opencode-swarm/commit/b8457c96d9627f994e83b0bc5f7ddc8aaf2eb237))

## [7.207.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.8...v7.207.9) (2026-12-11)


### Bug Fixes

* **external-skills:** address PR [#4138](https://github.com/ZaxbyHub/opencode-swarm/issues/4138) review findings ([7e8b240](https://github.com/ZaxbyHub/opencode-swarm/commit/7e8b2404df4e470fc00b4b1f220cc7df48eee2b7))
* **external-skills:** preserve a revoke path for promoted candidates ([d962035](https://github.com/ZaxbyHub/opencode-swarm/commit/d962035f441a9c50a396f7a111ca3dc1a860371a))
* **lint:** list every supported additional linter in the no-linter error ([211dea1](https://github.com/ZaxbyHub/opencode-swarm/commit/211dea133f8a8b505128e3c99dba672b8510d76e))
* pre_check_batch lint falls back to additional language linters ([#4142](https://github.com/ZaxbyHub/opencode-swarm/issues/4142)) ([7507d56](https://github.com/ZaxbyHub/opencode-swarm/commit/7507d563d6efc7da5fa1d3af2effa2918899ca2c))
* **pre-check-batch:** address PR [#4143](https://github.com/ZaxbyHub/opencode-swarm/issues/4143) review findings ([f4ab427](https://github.com/ZaxbyHub/opencode-swarm/commit/f4ab42763e60976151baf9e5df63348fdc33e0f7))
* **tool-metadata:** keep external-skill descriptions within the architect prompt budget ([d70160c](https://github.com/ZaxbyHub/opencode-swarm/commit/d70160cb5f2478626a873bfad052fb98ef8b4dd1))

## [7.207.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.7...v7.207.8) (2026-12-11)


### Bug Fixes

* **skills:** ensure bundled mode workflows are ready before mode entry ([cf42be2](https://github.com/ZaxbyHub/opencode-swarm/commit/cf42be2fc8650323cfa7155a43de04384b332dcc))

## [7.207.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.6...v7.207.7) (2026-12-11)


### Bug Fixes

* **background:** address [#4128](https://github.com/ZaxbyHub/opencode-swarm/issues/4128) review findings F-1..F-12 ([2c51709](https://github.com/ZaxbyHub/opencode-swarm/commit/2c51709d1a4af9bfa4e06d61c2f5bc0ffdc1fe8d))
* **background:** hold an un-consumed ingestion only while a closeout re-drive owns it ([#4128](https://github.com/ZaxbyHub/opencode-swarm/issues/4128)) ([4ce133b](https://github.com/ZaxbyHub/opencode-swarm/commit/4ce133b80fc656d685aa05ba1e17877ba694bbc4))
* **background:** never release a record a terminal re-drive still owns ([#4128](https://github.com/ZaxbyHub/opencode-swarm/issues/4128) closeout-critic A/B/C) ([1fd8901](https://github.com/ZaxbyHub/opencode-swarm/commit/1fd8901b14a920e8d737b4cb66c32ebf8145ba99))
* **background:** unblock delegations checkpoint compaction with a bounded liveness expiry ([9b05abc](https://github.com/ZaxbyHub/opencode-swarm/commit/9b05abc5241634c73e79321d2a2ef098b5640738))
* **background:** unblock delegations checkpoint compaction with a bounded liveness expiry ([76b55eb](https://github.com/ZaxbyHub/opencode-swarm/commit/76b55eb28bc7c8cc73b271011ffa211e586b1631))
* **dispatch:** address PR [#4134](https://github.com/ZaxbyHub/opencode-swarm/issues/4134) review findings ([1566624](https://github.com/ZaxbyHub/opencode-swarm/commit/1566624ad7fb6db213c5762f8da4a475985e4142))
* **dispatch:** async lane dispatch distinguishes async_unsupported from no_client ([de7200b](https://github.com/ZaxbyHub/opencode-swarm/commit/de7200b5941cf6d31d60ada936a51b6227d26d04))
* **guardrails:** actionable read-only field-extraction route for denied awk reads ([#3648](https://github.com/ZaxbyHub/opencode-swarm/issues/3648)) ([9c0e44d](https://github.com/ZaxbyHub/opencode-swarm/commit/9c0e44defb48ee84f8acb58676cfd49fd1967d18))
* **guardrails:** isolate eval-arm controls, portable host smoke, explain advice ([#4136](https://github.com/ZaxbyHub/opencode-swarm/issues/4136) review) ([f8ceaac](https://github.com/ZaxbyHub/opencode-swarm/commit/f8ceaac2eae998d8d9d147663cef7fae5789190c))
* **preflight:** address PR [#4135](https://github.com/ZaxbyHub/opencode-swarm/issues/4135) review findings F-1..F-9 ([9ea1ec5](https://github.com/ZaxbyHub/opencode-swarm/commit/9ea1ec5fcdd8ff846fdb5864749a45883894c486))
* **preflight:** exact bigint boundary identity, honest marker docs, escape nested paths ([d610880](https://github.com/ZaxbyHub/opencode-swarm/commit/d610880a54312b671e5b45ea40c522032dd072c0))
* **preflight:** separate pre-plan state from execution readiness ([426cd9a](https://github.com/ZaxbyHub/opencode-swarm/commit/426cd9a2566834c66857f4a563dda51cfdfaebb4))
* **scripts:** run the [#3648](https://github.com/ZaxbyHub/opencode-swarm/issues/3648) host smoke under node; drop duplicate filter ([b69c3ea](https://github.com/ZaxbyHub/opencode-swarm/commit/b69c3eaaab8ba8dcdf2a919f56453f0c96274c8c))

## [7.207.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.5...v7.207.6) (2026-12-10)


### Bug Fixes

* **background:** announce legacy-settlement give-up and unify abandoned-ingestion text ([c27eb6a](https://github.com/ZaxbyHub/opencode-swarm/commit/c27eb6a53331fa76fd4bd00a1528ad30c2bdef46))
* **background:** bound the terminal-closeout re-drive churn ([006cf4d](https://github.com/ZaxbyHub/opencode-swarm/commit/006cf4d2a4a9a38cb7fb5bc192b28868ee634ace))
* **background:** floor, give-up advisory, stale-sweep journal drop, legacy replay bound ([b7105af](https://github.com/ZaxbyHub/opencode-swarm/commit/b7105af05d291ea9268739024b42ae4db44a45ed))
* **background:** make the re-drive floor symmetric and its stamp monotonic ([bef0698](https://github.com/ZaxbyHub/opencode-swarm/commit/bef0698b2ba08deaef12601fb3688909f178dea3))
* **background:** re-check the re-drive floor under the store lock ([f225448](https://github.com/ZaxbyHub/opencode-swarm/commit/f2254482816ddbddfc555e8e6bf72521eb395ac8))

## [7.207.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.4...v7.207.5) (2026-12-10)


### Bug Fixes

* address swarm-pr-review findings ([#4119](https://github.com/ZaxbyHub/opencode-swarm/issues/4119)) ([d63cf5d](https://github.com/ZaxbyHub/opencode-swarm/commit/d63cf5d24d20935e6dd60ac44c0cf9d5e365930e))
* address swarm-pr-review findings ([#4120](https://github.com/ZaxbyHub/opencode-swarm/issues/4120)) ([8fded28](https://github.com/ZaxbyHub/opencode-swarm/commit/8fded2826fb0cd8058147c74548eb71a32bd446c))
* address swarm-pr-review findings ([#4121](https://github.com/ZaxbyHub/opencode-swarm/issues/4121)) ([f92682a](https://github.com/ZaxbyHub/opencode-swarm/commit/f92682adaf5a47d8ef97793c21789d664eac81ee))
* **background:** bound park-to-apply latency with a scheduled reconcile ([7a30578](https://github.com/ZaxbyHub/opencode-swarm/commit/7a305783990af730de4ea663214ba7f01f529286))
* **background:** bound park-to-apply latency with a scheduled reconcile ([6e547a9](https://github.com/ZaxbyHub/opencode-swarm/commit/6e547a9758ee8d2323ea6985ca4f69539507a942))
* **host/v2:** parse the OpenCode 2.4 background-result completion wrapper ([bc07c69](https://github.com/ZaxbyHub/opencode-swarm/commit/bc07c6951e29fff3120dc5e4d40b7cc7e749157a))
* **host/v2:** parse the OpenCode 2.4 background-result completion wrapper ([005eecb](https://github.com/ZaxbyHub/opencode-swarm/commit/005eecb674227742ae23bb81d916e6251b4115dd))
* **issue-tracer:** pin gate role agent types and validate the dispatch record ([06ac19d](https://github.com/ZaxbyHub/opencode-swarm/commit/06ac19db464b64b118916d800be6199f1a033269))
* **release:** verify archived evidence and packaged publication ([1c8265e](https://github.com/ZaxbyHub/opencode-swarm/commit/1c8265e1891120ccb0cba14cc3cac76a1e5aa7e2))
* skip follow-up reconcile when the runner was disposed mid-pass ([#4121](https://github.com/ZaxbyHub/opencode-swarm/issues/4121)) ([81a7f5a](https://github.com/ZaxbyHub/opencode-swarm/commit/81a7f5ad620d99cb67e150dc63976f7f88c1ee59))
* **workflow:** retry circuit does not consume content budget on infra failures ([07ba3cc](https://github.com/ZaxbyHub/opencode-swarm/commit/07ba3cc1c9a06f5827b45316560a665b0b2257b6))
* **workflow:** retry circuit does not consume content budget on infra failures ([9301c26](https://github.com/ZaxbyHub/opencode-swarm/commit/9301c26284dd6bbc3441216fcf416423cc6912a2))

## [7.207.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.3...v7.207.4) (2026-12-09)


### Bug Fixes

* **background:** durable native-subagent completion application ([#4094](https://github.com/ZaxbyHub/opencode-swarm/issues/4094)) ([8cd16d3](https://github.com/ZaxbyHub/opencode-swarm/commit/8cd16d38f3bd3bd5000a6a1fc6ec90c0d629f2bf))

## [7.207.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.2...v7.207.3) (2026-12-09)


### Bug Fixes

* **guardrails:** check link commands in the form bash and cmd.exe deliver ([dbc4d6f](https://github.com/ZaxbyHub/opencode-swarm/commit/dbc4d6f38c56b3f8977d25893f1ceb2d3db9bef6))

## [7.207.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.1...v7.207.2) (2026-12-08)


### Bug Fixes

* **ci:** group repeated merge-queue flake incidents ([7c45bec](https://github.com/ZaxbyHub/opencode-swarm/commit/7c45bec71174a09f87540931b95a6354da4d9b3f))
* **ci:** preserve flake reporting with partial run metadata ([37b479e](https://github.com/ZaxbyHub/opencode-swarm/commit/37b479e987a4fc15e7c8b6abb9fd2449ab73de0e))

## [7.207.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.207.0...v7.207.1) (2026-12-08)


### Bug Fixes

* **observability:** flip phase-2 terminal ingestion reason persistence ([#4070](https://github.com/ZaxbyHub/opencode-swarm/issues/4070)) ([a8ef95e](https://github.com/ZaxbyHub/opencode-swarm/commit/a8ef95e10cbac28b5e5d99a03ac3d7a4defa285b))
* session-scope Stage-B durable route evidence across continuation heads ([3fd7a10](https://github.com/ZaxbyHub/opencode-swarm/commit/3fd7a10945157da4732643aff308c187bc3bea03))
* **stage-b:** fence superseded heads and session-scope every route consumer ([34dc5d2](https://github.com/ZaxbyHub/opencode-swarm/commit/34dc5d2e46424b903069d896a052e21f28135fbf))

## [7.207.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.206.2...v7.207.0) (2026-12-07)


### Features

* **config:** add human-only project backup restore ([6a8c920](https://github.com/ZaxbyHub/opencode-swarm/commit/6a8c920d7e5ec85bbebbd4812c3f42ffb56e5f00))


### Bug Fixes

* bound native settlement proof and clarify tracking refusal ([6de81f0](https://github.com/ZaxbyHub/opencode-swarm/commit/6de81f0a9522cbe041e48aef8c1d5887984434bb))
* **issue-tracer:** close CARRY discharge fail-opens left after [#4021](https://github.com/ZaxbyHub/opencode-swarm/issues/4021) ([dacf4e2](https://github.com/ZaxbyHub/opencode-swarm/commit/dacf4e2252e50fa20c15ccf66f5ebb30efec6841))
* refresh OpenCode v2 host contract to 2.4.3 ([b314c21](https://github.com/ZaxbyHub/opencode-swarm/commit/b314c2167073fc18940524c94eea3f0f6b9d6992))
* require full unborn task scope and clarify status help ([7e3b903](https://github.com/ZaxbyHub/opencode-swarm/commit/7e3b9033f5f3599bf615ba8b8da8953b1a09271c))
* restore fresh OpenCode 2.3 task completion ([a4b956b](https://github.com/ZaxbyHub/opencode-swarm/commit/a4b956b259a37a9e202d42a2f94652dfb0a269d3))
* restore fresh OpenCode 2.3 task completion ([817bd00](https://github.com/ZaxbyHub/opencode-swarm/commit/817bd0038439395051f3078bfee995e3e414081f))

## [7.206.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.206.1...v7.206.2) (2026-12-06)


### Bug Fixes

* align cleanup fixtures with native Windows paths ([3e425f3](https://github.com/ZaxbyHub/opencode-swarm/commit/3e425f3d98f49fed3248ba3d91398a56b4003283))
* **guardrails:** block link creation whose target cannot be resolved ([740fd76](https://github.com/ZaxbyHub/opencode-swarm/commit/740fd765a657024b5ccebc6f1b66f1123d989275))
* **guardrails:** check link targets with backticks kept and glued PowerShell terminators ([ebce65f](https://github.com/ZaxbyHub/opencode-swarm/commit/ebce65f619999763bb5b1c475e80a9812555a211))
* **guardrails:** compare the earliest resumed model ([c9d9220](https://github.com/ZaxbyHub/opencode-swarm/commit/c9d9220cd19708099db16259dd5d6c51f407d8c9))
* **guardrails:** honor primary fallback in model advisories ([5e7aa2c](https://github.com/ZaxbyHub/opencode-swarm/commit/5e7aa2cc2cdc861541a415d4967ae8d800bb558f))
* **guardrails:** run the backtick-kept link check over every gate segment ([7d0c58a](https://github.com/ZaxbyHub/opencode-swarm/commit/7d0c58ab3c5df42144cec557257c0bed32dd0da1))
* **issue-tracer:** word-bound the "not still open" exemption; correct pending notes ([84e1050](https://github.com/ZaxbyHub/opencode-swarm/commit/84e1050483234934b25e3dfb11c53aa4736e3bd8))
* **observability:** persist Stage-B terminal-drop rejection reasons; name the CAS repair schema up front ([fbc8691](https://github.com/ZaxbyHub/opencode-swarm/commit/fbc86911acf330836cbc0f712e41b82109f6927b))
* **paths:** settle automount path checks without synchronous realpath ([43c5c6c](https://github.com/ZaxbyHub/opencode-swarm/commit/43c5c6ca0a4cd3d6cb69a859241b062a93e088bf))
* preserve containment platform test seam ([2d9340d](https://github.com/ZaxbyHub/opencode-swarm/commit/2d9340d43ca28decd231b52e61dd279010dbecbf))
* **receipt:** split no-relevant rejection taxonomy, make receipt schema discoverable, stop premature ack markers ([c355ab8](https://github.com/ZaxbyHub/opencode-swarm/commit/c355ab8fc45645cb2308c3aa4586a0edfaeb14fa))
* resolve automount path review findings ([543555a](https://github.com/ZaxbyHub/opencode-swarm/commit/543555ac4a9e2f37ab212c611990533c77c5b5ba))

## [7.206.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.206.0...v7.206.1) (2026-12-06)


### Bug Fixes

* **gate:** bind SB consultation proof to retry epoch, accepted outcome and dispatch-time attribution ([8e14591](https://github.com/ZaxbyHub/opencode-swarm/commit/8e1459164b9efbe7c73585f75121a73d0e97cef1))
* **gate:** reconstruct a missing sounding-board consultation slot from durable proof ([e90e251](https://github.com/ZaxbyHub/opencode-swarm/commit/e90e25116b7d0a427f1b409dd92b1bc15995d495))
* **gate:** require recorded APPROVED verdict for task-less SB legs on the consumed branch ([64e6964](https://github.com/ZaxbyHub/opencode-swarm/commit/64e6964654f0741fb193a9ee1f71a744cd8d69d0))

## [7.206.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.29...v7.206.0) (2026-12-05)


### Features

* **retrospective:** extract bounded session evidence ([939def1](https://github.com/ZaxbyHub/opencode-swarm/commit/939def1ad39d1efe38487d3d47acba43720022ee))


### Bug Fixes

* **cli:** clean links between live and legacy uninstall artifacts ([818f068](https://github.com/ZaxbyHub/opencode-swarm/commit/818f0689d0084f225d7a43c4f251a18474af513d))
* **cli:** clean links between live and legacy uninstall artifacts ([ce6e4e8](https://github.com/ZaxbyHub/opencode-swarm/commit/ce6e4e8730e72c416dd26654e7975c4bbb0269fd))
* **cli:** handle Windows short paths in linked uninstall cleanup ([3b2becb](https://github.com/ZaxbyHub/opencode-swarm/commit/3b2becbf0dab5765df49e7564505ba8f8e0024c2))
* **retrospective:** address extractor and packaging review feedback ([367ca5d](https://github.com/ZaxbyHub/opencode-swarm/commit/367ca5d4b71a44f561a97e1543b9b684bee7113a))
* **retrospective:** keep tool status on tool events ([e0034bf](https://github.com/ZaxbyHub/opencode-swarm/commit/e0034bf90a9f9f310a87ce27149566c9591522e4))

## [7.205.29](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.28...v7.205.29) (2026-12-05)


### Bug Fixes

* **ci:** harden unit retry diagnostics and tests ([ef7532f](https://github.com/ZaxbyHub/opencode-swarm/commit/ef7532fe4da24ea47be5bf211f1302ebab65545b))
* **ci:** isolate the self-hosted host-contract Bun cache ([e557711](https://github.com/ZaxbyHub/opencode-swarm/commit/e5577114149343a0c4c2861822f967a25fa37df0))
* **ci:** isolate the self-hosted host-contract Bun cache ([3130a74](https://github.com/ZaxbyHub/opencode-swarm/commit/3130a74d9e5b69c19539a45c91f0853e8a48ba7c))
* **ci:** preserve failed unit retry output ([ac1d99d](https://github.com/ZaxbyHub/opencode-swarm/commit/ac1d99d812d7b6680f3c1fa35882f2974128badd))
* **ci:** preserve failed unit retry output ([356acac](https://github.com/ZaxbyHub/opencode-swarm/commit/356acac999bb8c6fc6106e027f47a339355c84c8))
* **ci:** redact final unit gate failure reasons ([6b298f0](https://github.com/ZaxbyHub/opencode-swarm/commit/6b298f0fcca0e287c9be3568184276610d99b61c))
* Follow-up from PR [#3969](https://github.com/ZaxbyHub/opencode-swarm/issues/3969): seven pool-routed jobs set a cache variable bun install does not read ([#3999](https://github.com/ZaxbyHub/opencode-swarm/issues/3999)) ([1f5bc15](https://github.com/ZaxbyHub/opencode-swarm/commit/1f5bc154944896de5b377b33f77ebd98a36faadf))

## [7.205.28](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.27...v7.205.28) (2026-12-04)


### Bug Fixes

* **issue-tracer:** read "still open" and a trailing OPEN cell as open in phase 4.6 ([6e85fc2](https://github.com/ZaxbyHub/opencode-swarm/commit/6e85fc20d92c1ae02929c193a30694513dcf2575))

## [7.205.27](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.26...v7.205.27) (2026-12-04)


### Bug Fixes

* **db,worktree:** fix windows close-lock test and narrow post-commit reporting ([#3932](https://github.com/ZaxbyHub/opencode-swarm/issues/3932)) ([27ccbf1](https://github.com/ZaxbyHub/opencode-swarm/commit/27ccbf16b49a0c68e86487cbc6db0f13c1b027a3))
* **db,worktree:** release closed DB handles eagerly on Windows and isolate post-commit transaction errors ([#3932](https://github.com/ZaxbyHub/opencode-swarm/issues/3932)) ([936e7f0](https://github.com/ZaxbyHub/opencode-swarm/commit/936e7f0aa4044d24738078675ec1b21757799f53))
* **issue-trace:** address receipt redaction review findings ([1ddc194](https://github.com/ZaxbyHub/opencode-swarm/commit/1ddc1941e07b56728f6ce977bc8f7766bfdcec46))
* **issue-trace:** complete receipt review follow-ups ([b4969d1](https://github.com/ZaxbyHub/opencode-swarm/commit/b4969d166ac31fb1936140bf4f6011c8f4e55a0b))
* **issue-trace:** redact credentials in persisted receipts ([dca1ca0](https://github.com/ZaxbyHub/opencode-swarm/commit/dca1ca0350c5e1539e58e88c426fa98b8c01b06d))

## [7.205.26](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.25...v7.205.26) (2026-12-04)


### Bug Fixes

* **ci:** exclude image-only test plans and clarify PR guidance ([c671d24](https://github.com/ZaxbyHub/opencode-swarm/commit/c671d24d714d49db52bcdca297ab260c1e3fe693))
* **ci:** reject unfilled PR body placeholders ([5af4e69](https://github.com/ZaxbyHub/opencode-swarm/commit/5af4e6937a5c78cea9863305bbca3d8f68dc56e0))
* **cli:** write the plugin config where the plugin reads it under OPENCODE_CONFIG_DIR ([10351a4](https://github.com/ZaxbyHub/opencode-swarm/commit/10351a4a09b8a13609a82c71b1e5c855bdfb1a2e))

## [7.205.25](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.24...v7.205.25) (2026-12-04)


### Bug Fixes

* **background:** live-child stale-sweep guard, durable advisory delivery channel, gate workspace scope ([37c3331](https://github.com/ZaxbyHub/opencode-swarm/commit/37c3331675186d12698cc7d22bf0ead0c47d841d))
* **observability:** repoint delegation_cost_* producer citations, apply biome check formatting ([245d2ce](https://github.com/ZaxbyHub/opencode-swarm/commit/245d2cef873833c1c9283ea45a0f4a7cf7d24004))
* **telemetry:** route emits per project root — cross-project misfiling ([00137b9](https://github.com/ZaxbyHub/opencode-swarm/commit/00137b929880199bf3206b725d98e8e911b6f2c4))
* **telemetry:** route emits per project root — cross-project misfiling ([3b7b4af](https://github.com/ZaxbyHub/opencode-swarm/commit/3b7b4afa547b56e3cff5a4890c1f7a4c77cf7105))

## [7.205.24](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.23...v7.205.24) (2026-12-03)


### Bug Fixes

* **background:** keep stage-b gate receipts through the parent's release commit ([21b8600](https://github.com/ZaxbyHub/opencode-swarm/commit/21b860082b794cbb1ebe277d809c9d8bf3d9d80d))
* **evidence:** close recovery review findings ([1e13ae4](https://github.com/ZaxbyHub/opencode-swarm/commit/1e13ae43542a19bc61648fa0cef3d2a762f0d0d4))
* **evidence:** preserve unsupported task bundles ([#3764](https://github.com/ZaxbyHub/opencode-swarm/issues/3764)) ([eb474ab](https://github.com/ZaxbyHub/opencode-swarm/commit/eb474abc84441fe5bf5d5ed9c64eee6ba05ff384))
* **evidence:** preserve unsupported task bundles ([#3764](https://github.com/ZaxbyHub/opencode-swarm/issues/3764)) ([4a383c3](https://github.com/ZaxbyHub/opencode-swarm/commit/4a383c3455f0feee1be19c6831448e27bcbe168a))
* **evidence:** refresh atomic-write producer citations ([6ba5a65](https://github.com/ZaxbyHub/opencode-swarm/commit/6ba5a65f06c62be9c1b334a0cd21edf826f7f31b))

## [7.205.23](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.22...v7.205.23) (2026-12-03)


### Bug Fixes

* **tests:** close the ten coverage gaps the final-head gate found ([dfd6e9c](https://github.com/ZaxbyHub/opencode-swarm/commit/dfd6e9c92f6e88f92cec0f4d50bef7e7c862cf9a))

## [7.205.22](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.21...v7.205.22) (2026-12-02)


### Bug Fixes

* **tests:** name the fixture's initial branch so a branch called main can be created ([a0ffbb1](https://github.com/ZaxbyHub/opencode-swarm/commit/a0ffbb13fbe0e679269ae29d76d36e64a1afd6a5))

## [7.205.21](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.20...v7.205.21) (2026-12-01)


### Bug Fixes

* **background:** complete a lost stale flip from the settlement-preserved replay arm ([b8b3679](https://github.com/ZaxbyHub/opencode-swarm/commit/b8b36792eae6223b7be283161fd42159e4621c10))
* **background:** harden lost stale-flip replay and cover its guards ([#3980](https://github.com/ZaxbyHub/opencode-swarm/issues/3980)) ([2e76706](https://github.com/ZaxbyHub/opencode-swarm/commit/2e767062d89343dba9520bdca539fa4a57e3c8a4))
* **tests:** give the whole-tree G2 scan a 120s allowance ([6626dd9](https://github.com/ZaxbyHub/opencode-swarm/commit/6626dd95a205db68a94c0830d721b2ea0c5fa76f))
* **tests:** prove the fragment resolution's arms and correct the release notes ([b8fc4f0](https://github.com/ZaxbyHub/opencode-swarm/commit/b8fc4f0eebdadec5723356d96381838bddcf9614))
* **workflow:** name the unbound review-route slots in the reviewer_run completion wedge ([dd77f37](https://github.com/ZaxbyHub/opencode-swarm/commit/dd77f3772ecdbf1966a7b673ac035caa093e7795))

## [7.205.20](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.19...v7.205.20) (2026-12-01)


### Bug Fixes

* **tests:** read the mock-restore fragment from pending or the archived release ([cbbcfa3](https://github.com/ZaxbyHub/opencode-swarm/commit/cbbcfa32ae2bb1d4325cc0bf9dca68a2d6bb69fa))
* **tests:** read the mock-restore fragment from pending or the archived release ([835b7fb](https://github.com/ZaxbyHub/opencode-swarm/commit/835b7fbf1e6b130a351ebbcd76ae0d359c629f66))

## [7.205.19](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.18...v7.205.19) (2026-11-30)


### Bug Fixes

* **skills:** close eleven more coverage gaps and bind the probes' kills ([44a3cf6](https://github.com/ZaxbyHub/opencode-swarm/commit/44a3cf61651b536f61ce930cc478018816309c2a))
* **skills:** close ten more coverage gaps the eighteenth engineer found ([4852493](https://github.com/ZaxbyHub/opencode-swarm/commit/4852493df6206800620ca7ee33c6b846ecbca6a8))
* **skills:** close ten more coverage gaps the seventeenth engineer found ([34d0c5e](https://github.com/ZaxbyHub/opencode-swarm/commit/34d0c5e5be867dedd49a9db25e9346515c554f98))

## [7.205.18](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.17...v7.205.18) (2026-11-30)


### Bug Fixes

* **gate:** address review of the critic dispatch advisory ([1d30563](https://github.com/ZaxbyHub/opencode-swarm/commit/1d30563c7bde799e21f86e8d497a1a41840f070f))
* **gate:** use logger.log (logger has no debug export) ([6064ab9](https://github.com/ZaxbyHub/opencode-swarm/commit/6064ab95c803a7113cc35d6001f91abda502b96d))
* **gate:** warn at dispatch time when a critic dispatch cannot release the critic_pre_plan gate ([e0a74b2](https://github.com/ZaxbyHub/opencode-swarm/commit/e0a74b22c047c3b24462bb5e1afafef7ba9b37b0))
* **gate:** warn at dispatch time when a critic dispatch cannot release the critic_pre_plan gate ([1af2d62](https://github.com/ZaxbyHub/opencode-swarm/commit/1af2d6239986a6d31e5ad9b30d9d27f995bb1c76))

## [7.205.17](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.16...v7.205.17) (2026-11-30)


### Bug Fixes

* renew a live dispatch's claimed scope binding on maintenance ([a58cefa](https://github.com/ZaxbyHub/opencode-swarm/commit/a58cefaa93678526fbf2211b37719fd080b1a20a))
* **scope:** retire a renewal whose launch ended before the CAS committed ([bd65234](https://github.com/ZaxbyHub/opencode-swarm/commit/bd65234277ebeb2f0b700e3de9b6fc012b397d0c))

## [7.205.16](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.15...v7.205.16) (2026-11-29)


### Bug Fixes

* free admission capacity for durably stale coder owners ([7442862](https://github.com/ZaxbyHub/opencode-swarm/commit/7442862cc828cfd5f3d8ea2f92f609efd3193692))
* free admission capacity for durably stale coder owners ([fe9ade2](https://github.com/ZaxbyHub/opencode-swarm/commit/fe9ade25327bef09ad4c68497364c8a8e77be2bb))
* free admission capacity only for post-completion stale coder owners ([c26c9f9](https://github.com/ZaxbyHub/opencode-swarm/commit/c26c9f94dc8b8c020a9ff88f71a57270beec478c))
* settle a shared-root coder whose declared work includes its own commit ([d34faec](https://github.com/ZaxbyHub/opencode-swarm/commit/d34faec41bf53ef22b208671971390df9bb041cc))
* settle a shared-root coder whose declared work includes its own commit ([6eebebe](https://github.com/ZaxbyHub/opencode-swarm/commit/6eebebe69d4edc8511d873ddf178b2c94e89b2b5))

## [7.205.15](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.14...v7.205.15) (2026-11-29)


### Bug Fixes

* cover non-removal session events and correct the binding-TTL claim ([cd8e6c8](https://github.com/ZaxbyHub/opencode-swarm/commit/cd8e6c804bcc0cdeb961703a4d24e39c93497406))
* session.idle must not revoke delegated coder scopes ([33ca930](https://github.com/ZaxbyHub/opencode-swarm/commit/33ca9302a70b177380e9a3ff80decd68c0bfbebc))
* session.idle must not revoke delegated coder scopes ([1685172](https://github.com/ZaxbyHub/opencode-swarm/commit/1685172e69c9c0462c1ca383c85bdf7cfb9256c4))

## [7.205.14](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.13...v7.205.14) (2026-11-28)


### Bug Fixes

* bound the ingestion_commit re-drive and address swarm-pr-review findings ([ee8867a](https://github.com/ZaxbyHub/opencode-swarm/commit/ee8867a77e4d6a565e5577b6897416b3a1ac8a4b))
* **close+skills:** feedback round — write-ahead intent record, path-based ownership, honest retention reporting ([#3943](https://github.com/ZaxbyHub/opencode-swarm/issues/3943)/[#3951](https://github.com/ZaxbyHub/opencode-swarm/issues/3951)) ([98475d5](https://github.com/ZaxbyHub/opencode-swarm/commit/98475d50cdf720c38379e3e22305cc4d04e9d599))
* **close+skills:** recoverability guards for residue quarantine, skill mutations, and close renders ([#3943](https://github.com/ZaxbyHub/opencode-swarm/issues/3943)/[#3951](https://github.com/ZaxbyHub/opencode-swarm/issues/3951)) ([aa9c65c](https://github.com/ZaxbyHub/opencode-swarm/commit/aa9c65c4a7b71789c714dad295ffca4b78afbc01))
* durable ingestion-commit closeout step for background delegations ([e414ac6](https://github.com/ZaxbyHub/opencode-swarm/commit/e414ac6c3896c35e61471007124760fc060babc9))
* durable ingestion-commit closeout step for background delegations ([3522cba](https://github.com/ZaxbyHub/opencode-swarm/commit/3522cbaf4ae10e91c6d934d150f275e3dcd23a7b))
* **swarm:** the swarm_communication_debug wedge, all layers (terminal settlement, phase participation, state zone, docs ancestry, review-route fallback, completion event-text authority, durable SB binding, binding-write visibility, SB workflow generation, background-settlement Stage-A justification, child-activity-aware stale sweep, scope-refusal retry accounting) ([05ba518](https://github.com/ZaxbyHub/opencode-swarm/commit/05ba518fedacf647406c2ab133c328be8577ee11))
* **tests:** align four pre-existing suites with this PR's intentional behavior changes ([e4b7c6e](https://github.com/ZaxbyHub/opencode-swarm/commit/e4b7c6e5df29401f65cdb02a9fdbba90bb98fbfd))

## [7.205.13](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.12...v7.205.13) (2026-11-28)


### Bug Fixes

* **background:** a directory-valued declared scope no longer settles background coder completions as dispatch_no_mutation ([30191de](https://github.com/ZaxbyHub/opencode-swarm/commit/30191de0ec17b921501d1361cf28054281e97bae))
* repin census/registry citations to the merged tree + drop unused import ([3b08610](https://github.com/ZaxbyHub/opencode-swarm/commit/3b0861096895884de9bcd42efd24ed0b88b11c8e))
* **skills:** add release fragment, pins, and issue-body data rule for swarm-pr-feedback amendment ([1bd69bc](https://github.com/ZaxbyHub/opencode-swarm/commit/1bd69bc28e19d589729271ef590cd63bfa9ad7cb))

## [7.205.12](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.11...v7.205.12) (2026-11-27)


### Bug Fixes

* **background:** a finished background coder no longer blocks every later dispatch ([963eae1](https://github.com/ZaxbyHub/opencode-swarm/commit/963eae1ee617e9cf7f8324470b5f3b2226817ee3))
* **pr-monitor:** decouple terminal-event latch from cleanup retry ([fef114c](https://github.com/ZaxbyHub/opencode-swarm/commit/fef114cab4654419d72da972b5cb62dc0d621464))
* **pr-monitor:** emit terminal PR events at most once per worker lifetime ([78f6e45](https://github.com/ZaxbyHub/opencode-swarm/commit/78f6e45440f1db73ad5b51068935cef77c130e54))
* **spec-drift:** canonical spec_write rebinds the plan specHash before the marker materializes ([e2d0f27](https://github.com/ZaxbyHub/opencode-swarm/commit/e2d0f2751c6bfe914cefffef2ccdfa67a9f7b6a8))
* **swarm:** async subagent lifecycle repairs (native v2 async, context-map closeout, plan-critic approvals) ([b4b41db](https://github.com/ZaxbyHub/opencode-swarm/commit/b4b41db8e668550f1d6d488260c39c97e980d147))
* **workflow:** a coder-settlement WAL commit survives its receipt-append failure ([#2525](https://github.com/ZaxbyHub/opencode-swarm/issues/2525) replay) ([9feb6f4](https://github.com/ZaxbyHub/opencode-swarm/commit/9feb6f4dd365ceae20335471d2f0ac232384031f))
* **workflow:** a Stage-B re-dispatch reclaims its route slot instead of wedging forever ([02f0a26](https://github.com/ZaxbyHub/opencode-swarm/commit/02f0a2664014bc95f2a21b597b44da87f29c426b))

## [7.205.11](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.10...v7.205.11) (2026-11-26)


### Bug Fixes

* **ci:** give the promote-visibility integration fixtures the audited override ([be18f2a](https://github.com/ZaxbyHub/opencode-swarm/commit/be18f2ae98a06905269e5b5c205b3f6c105b7834))
* **ci:** widen the record-race overflow margin so it holds on Linux ([f79e0e4](https://github.com/ZaxbyHub/opencode-swarm/commit/f79e0e4c64e7d42fc2139109ba11e274ef1061fe))
* **security:** residue quarantine containment, hive promotion provenance, and external-skill approval identity ([#3836](https://github.com/ZaxbyHub/opencode-swarm/issues/3836)/[#3820](https://github.com/ZaxbyHub/opencode-swarm/issues/3820)/[#3822](https://github.com/ZaxbyHub/opencode-swarm/issues/3822)) ([af077a4](https://github.com/ZaxbyHub/opencode-swarm/commit/af077a4501df0c2b341d29f5f701c5a267294dd5))
* **security:** resolve [#3942](https://github.com/ZaxbyHub/opencode-swarm/issues/3942) review feedback (verifier scope, CR digest bypass, revoke, sweep, docs) ([c814e53](https://github.com/ZaxbyHub/opencode-swarm/commit/c814e53d6cb1fa5734d6b915856a1a84d8399c6e))

## [7.205.10](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.9...v7.205.10) (2026-11-26)


### Bug Fixes

* **observability:** repoint store_lock_stale_broken citation to :691 ([e7c10f0](https://github.com/ZaxbyHub/opencode-swarm/commit/e7c10f006cfac1452d96b3af0b01e50b2f646303))
* **observability:** repoint store_lock_stale_broken producer citation to :688 ([#3934](https://github.com/ZaxbyHub/opencode-swarm/issues/3934)) ([4134926](https://github.com/ZaxbyHub/opencode-swarm/commit/4134926ac8b10c3aa2b43973a3b62f72c3936e82))
* **parallel:** guard statSync in ownerless ageMs fallback; add regression tests ([#3934](https://github.com/ZaxbyHub/opencode-swarm/issues/3934)) ([c1e8342](https://github.com/ZaxbyHub/opencode-swarm/commit/c1e8342f9da035f9d354fddbda4460c1bc1045aa))
* **parallel:** recover ownerless plan locks past TTL on acquire path ([#3934](https://github.com/ZaxbyHub/opencode-swarm/issues/3934)) ([427da81](https://github.com/ZaxbyHub/opencode-swarm/commit/427da81bea0746b80a353f92b14774ca4b58e402))
* **parallel:** recover ownerless plan locks past TTL on acquire path ([#3934](https://github.com/ZaxbyHub/opencode-swarm/issues/3934)) ([97928ce](https://github.com/ZaxbyHub/opencode-swarm/commit/97928cecb5a0ad9a4d39688d1a130caa1edbd638))
* **ratchet:** repoint target-constant-tmp producer citation for file-locks temp ([#3934](https://github.com/ZaxbyHub/opencode-swarm/issues/3934)) ([da1341c](https://github.com/ZaxbyHub/opencode-swarm/commit/da1341c9faa8d23ce60d6bff840b02bf3d615fd2))
* **registry:** repoint file-locks citations after comment reflow ([#3934](https://github.com/ZaxbyHub/opencode-swarm/issues/3934)) ([07163da](https://github.com/ZaxbyHub/opencode-swarm/commit/07163da36c624125b78e418cc9bce1bd5557afd7))
* **registry:** repoint file-locks citations after line shifts ([#3934](https://github.com/ZaxbyHub/opencode-swarm/issues/3934)) ([5491b65](https://github.com/ZaxbyHub/opencode-swarm/commit/5491b654eb71897238ba726895b67a2b056279a9))
* **security:** remove useless catch in replay-identity (biome noUselessCatch) ([f3bb2eb](https://github.com/ZaxbyHub/opencode-swarm/commit/f3bb2eb7fb47ab88d7abecb4d227f9bb9553f225))

## [7.205.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.8...v7.205.9) (2026-11-25)


### Bug Fixes

* **ci:** macOS realpath containment in resolveSafeScopeFileForUnlink; register scope-persistence blind spots ([#3889](https://github.com/ZaxbyHub/opencode-swarm/issues/3889)) ([4699c65](https://github.com/ZaxbyHub/opencode-swarm/commit/4699c652940423b753b6c8b84e67c5f449c102eb))
* **ci:** re-pin retention-registry citations after scope-persistence comment shift ([#3889](https://github.com/ZaxbyHub/opencode-swarm/issues/3889)) ([41050b7](https://github.com/ZaxbyHub/opencode-swarm/commit/41050b7f34bcb5d44528c2bd26fb34097f632b0a))
* **ci:** re-pin retention-registry citations after scope-persistence line shifts ([#3889](https://github.com/ZaxbyHub/opencode-swarm/issues/3889)) ([fbb83d1](https://github.com/ZaxbyHub/opencode-swarm/commit/fbb83d1eec7ab321e6ded191b552fb2f1c6e89fc))
* **scope:** scope-binding store lifecycle — deny ledger, class-faithful diagnostics, reset recovery, tombstone preservation ([#3889](https://github.com/ZaxbyHub/opencode-swarm/issues/3889), [#3900](https://github.com/ZaxbyHub/opencode-swarm/issues/3900)) ([106075e](https://github.com/ZaxbyHub/opencode-swarm/commit/106075e58e17a6e4e70399aa5254bc3f6ab3810e))
* **scope:** scope-binding store lifecycle — deny ledger, class-faithful diagnostics, reset recovery, tombstone preservation ([#3889](https://github.com/ZaxbyHub/opencode-swarm/issues/3889), [#3900](https://github.com/ZaxbyHub/opencode-swarm/issues/3900)) ([cb4dcc8](https://github.com/ZaxbyHub/opencode-swarm/commit/cb4dcc8b415a3682e6c3537433404c83b9d855cc))

## [7.205.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.7...v7.205.8) (2026-11-24)


### Bug Fixes

* **issue-tracer:** accept two-parent merge commits in merge_identity ([fbc4bba](https://github.com/ZaxbyHub/opencode-swarm/commit/fbc4bba20695083d51401c2a530bd192c84b884b))
* **issue-tracer:** accept two-parent merge commits in merge_identity ([2fa0cc9](https://github.com/ZaxbyHub/opencode-swarm/commit/2fa0cc983fa602642b83105001feec987210274c))
* **security:** redact credentials at the review, forge and training evidence boundaries ([#3840](https://github.com/ZaxbyHub/opencode-swarm/issues/3840)/[#3844](https://github.com/ZaxbyHub/opencode-swarm/issues/3844)/[#3899](https://github.com/ZaxbyHub/opencode-swarm/issues/3899)) ([8889183](https://github.com/ZaxbyHub/opencode-swarm/commit/88891837cf8cc6e02d6d71a09f364e799729f328))

## [7.205.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.6...v7.205.7) (2026-11-24)


### Bug Fixes

* **tools,db:** refuse phase_complete with unfinished planned tasks and newer-schema sqlite opens ([#3770](https://github.com/ZaxbyHub/opencode-swarm/issues/3770), [#3773](https://github.com/ZaxbyHub/opencode-swarm/issues/3773)) ([64605a9](https://github.com/ZaxbyHub/opencode-swarm/commit/64605a9e174b035dd840a2ce12c7c08c2f327a2b))
* **tools:** feedback round 3 — degraded ledger authorities refuse, duplicate phase ids refuse, normal flow records phase_completed ([5bb912f](https://github.com/ZaxbyHub/opencode-swarm/commit/5bb912f5d4dbab74321839ef56b31acea42d63d6))
* **tools:** Stage B reviewer fixes — commit re-read before the close intent, fixture type, second stale name, fragment contract wording ([52fcf84](https://github.com/ZaxbyHub/opencode-swarm/commit/52fcf8465cdb95dac7405e0825a1edfaff0d60e8))

## [7.205.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.5...v7.205.6) (2026-11-22)


### Bug Fixes

* **swarm:** close PR 3909 review findings (shared exemption predicate, zero-TE receipt rule, tests, citations, docs) ([055ecea](https://github.com/ZaxbyHub/opencode-swarm/commit/055ecea448b1d956ca95a4cfb5870b4af3a60160))
* **swarm:** docs-only SAST baseline pass + test-engineer-exempt route completeness wedge ([8d4242a](https://github.com/ZaxbyHub/opencode-swarm/commit/8d4242acb2936c612aaf9ad45b33862b11c4d8e4))

## [7.205.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.4...v7.205.5) (2026-11-22)


### Bug Fixes

* **checkpoint,db:** durable write integrity — literal staging, staged-state recovery backups, truthful queued-write outcomes ([#3763](https://github.com/ZaxbyHub/opencode-swarm/issues/3763), [#3772](https://github.com/ZaxbyHub/opencode-swarm/issues/3772)) ([aa80d33](https://github.com/ZaxbyHub/opencode-swarm/commit/aa80d334f12c30e2c6efb603ba0422e0431e386e))
* **checkpoint,db:** feedback round — honest deletion confirmation, subdirectory-root staging, streamed capture, parent-reset guard, truthful requeues wording ([#3763](https://github.com/ZaxbyHub/opencode-swarm/issues/3763), [#3772](https://github.com/ZaxbyHub/opencode-swarm/issues/3772)) ([c28e32c](https://github.com/ZaxbyHub/opencode-swarm/commit/c28e32caed1c4c2c0a4ffd9abeb93138a0514cce))
* **worktree:** close PR feedback on settlement recovery and teardown guards ([#3888](https://github.com/ZaxbyHub/opencode-swarm/issues/3888)) ([10fa5fb](https://github.com/ZaxbyHub/opencode-swarm/commit/10fa5fb5a727592ac2abcd2b5b4ab36815a5a754))
* **worktree:** re-validate lane ownership at every destructive teardown site ([#3888](https://github.com/ZaxbyHub/opencode-swarm/issues/3888)) ([06609f7](https://github.com/ZaxbyHub/opencode-swarm/commit/06609f7cb2108774704779b0ddde9d0ffca3f1cd))

## [7.205.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.3...v7.205.4) (2026-11-22)


### Bug Fixes

* **host:** refuse unsupported v2 pr workflow activation ([e935613](https://github.com/ZaxbyHub/opencode-swarm/commit/e9356133358d463509070351a9c671955164c36a))
* **host:** refuse unsupported v2 pr workflow activation ([a85209e](https://github.com/ZaxbyHub/opencode-swarm/commit/a85209e26b59467fa2e46a2d98545e9c1413a8eb))
* **scope:** evict admission-map entries past a 24h hard age cap ([#3889](https://github.com/ZaxbyHub/opencode-swarm/issues/3889)) ([16c214d](https://github.com/ZaxbyHub/opencode-swarm/commit/16c214dc71063527f56c99fe6191042a865d9736))
* test: required-check CRLF fixture comment overstates what it exercises; scope Migration and Behavior change wording ([#3304](https://github.com/ZaxbyHub/opencode-swarm/issues/3304)) ([4d559d1](https://github.com/ZaxbyHub/opencode-swarm/commit/4d559d1fe28fff16efad17a3df4eed93bcd6f5e6))

## [7.205.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.2...v7.205.3) (2026-11-21)


### Bug Fixes

* **guardrails:** quoted-heredoc body neutralization, origin-aware parse denials, root-escape layer naming ([#3754](https://github.com/ZaxbyHub/opencode-swarm/issues/3754), [#3761](https://github.com/ZaxbyHub/opencode-swarm/issues/3761)) ([c9e9bd5](https://github.com/ZaxbyHub/opencode-swarm/commit/c9e9bd58dda502da9bea7b3a70aa21a8e4a0bee6))

## [7.205.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.1...v7.205.2) (2026-11-21)


### Bug Fixes

* **ci:** run vendored-surface self-test env-gated to satisfy parity gate ([82c29c1](https://github.com/ZaxbyHub/opencode-swarm/commit/82c29c1338cef067d0215115d9fb0405f20ca6f9))
* memory-scanner Cf/DI fill tolerance, JWS residual closures, capability/none TTL recovery, dash-flag bounding, vendored-surface type-probe gate ([#3743](https://github.com/ZaxbyHub/opencode-swarm/issues/3743), [#3756](https://github.com/ZaxbyHub/opencode-swarm/issues/3756)) ([04365db](https://github.com/ZaxbyHub/opencode-swarm/commit/04365dbdae3534144d589ee853f87ba65beb2ac0))
* resolve swarm-pr-review feedback on redaction/dash-flag/probe ([#3743](https://github.com/ZaxbyHub/opencode-swarm/issues/3743), [#3756](https://github.com/ZaxbyHub/opencode-swarm/issues/3756)) ([4c370b0](https://github.com/ZaxbyHub/opencode-swarm/commit/4c370b0e645a4cbbbed70a7751efc8f6c0403d72))
* **test-infra:** clear execution-stall module state on resetSwarmState; harden acceptance validator ([#3381](https://github.com/ZaxbyHub/opencode-swarm/issues/3381), [#3608](https://github.com/ZaxbyHub/opencode-swarm/issues/3608)) ([90398a1](https://github.com/ZaxbyHub/opencode-swarm/commit/90398a1237c0401cfe257695c4799bedb68c1d96))
* **test-infra:** clear execution-stall module state on resetSwarmState; harden acceptance validator and isolated-test-env docblock (issues [#3381](https://github.com/ZaxbyHub/opencode-swarm/issues/3381), [#3608](https://github.com/ZaxbyHub/opencode-swarm/issues/3608)) ([6139359](https://github.com/ZaxbyHub/opencode-swarm/commit/6139359a906243ad53074b1ca9aab0c1548e1ef9))

## [7.205.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.205.0...v7.205.1) (2026-11-21)


### Bug Fixes

* [Workstream J follow-up] ci.yml wait budget covers the dispatched run's 40-min ceiling — coupled timeout bump ([#2952](https://github.com/ZaxbyHub/opencode-swarm/issues/2952) residual) ([#3259](https://github.com/ZaxbyHub/opencode-swarm/issues/3259)) ([0fd1963](https://github.com/ZaxbyHub/opencode-swarm/commit/0fd196384e975f38641365b0b40a920b1ac3b585))
* **3755:** critic round — honest residual disclosure in fragment + workflow comments ([5739e7b](https://github.com/ZaxbyHub/opencode-swarm/commit/5739e7b20f8b6d87d4a0a2b65e56b2137fa7c1a9))
* redaction-surfaces-3710 unit pin reads the rotating docs/releases/pending dir — repo-wide unit gate breaks when the last matching fragment is consumed ([#3745](https://github.com/ZaxbyHub/opencode-swarm/issues/3745)) ([e69c782](https://github.com/ZaxbyHub/opencode-swarm/commit/e69c782cfdd24da044f2e9f2b73b7376cb7cd47d))

## [7.205.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.12...v7.205.0) (2026-11-20)


### Features

* **council:** add keenable as an optional web search provider ([98570f1](https://github.com/ZaxbyHub/opencode-swarm/commit/98570f1b9b9480eeb36169cb641906c5a9fc7b5e))


### Bug Fixes

* **council:** finish the keyless wiring (deep-research help) and recognise redirect refusals by error code ([fc8640e](https://github.com/ZaxbyHub/opencode-swarm/commit/fc8640e7875e3d98f937c6d62359516b0832a8a6))
* **council:** keep the council wording character-neutral for the architect prompt budget ([bb63fb5](https://github.com/ZaxbyHub/opencode-swarm/commit/bb63fb57bd5dc246f15ed0fbe2471941720d99f2))
* **council:** resolve swarm-pr-review findings for the keenable provider ([f7cc955](https://github.com/ZaxbyHub/opencode-swarm/commit/f7cc955976216209efe48a7729f7b67e89c44fc4))
* **delegation-gate:** close PR 3750 review feedback on the Code Mode wrapper exemption ([69cf31a](https://github.com/ZaxbyHub/opencode-swarm/commit/69cf31a4b9c64d2cc8826f5b20ab200b028fd57f))
* **delegation-gate:** let the Code Mode execute wrapper through the completion gate ([0bffc05](https://github.com/ZaxbyHub/opencode-swarm/commit/0bffc050cf3913268a4ad9f276217cb70a359ebf))
* **retention:** a misnamed or malformed manifest skips only the catch-all, families still run ([38107f2](https://github.com/ZaxbyHub/opencode-swarm/commit/38107f20decedbbff2e6c19ebb13e054ce700fa9))
* **retention:** manifest error messages say the catch-all is skipped, not the sweep refused ([21dbd28](https://github.com/ZaxbyHub/opencode-swarm/commit/21dbd286a8ca639d765d930cb9fc9edf63d6a809))
* **retention:** refuse a misnamed retention.d manifest instead of skipping it silently ([94f5e98](https://github.com/ZaxbyHub/opencode-swarm/commit/94f5e983bce8df9442a5c9c3292196e303bd049a))
* **retention:** refuse trailing-dot/space manifest names, name the file in tests, correct comments and fragment ([a25fbaa](https://github.com/ZaxbyHub/opencode-swarm/commit/a25fbaae7bdb916381e6dae773d5739ede383fbd))

## [7.204.12](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.11...v7.204.12) (2026-11-19)


### Bug Fixes

* **citations:** re-anchor tryCreatePrReviewRunReservation at source, shrink baseline back ([ec913f7](https://github.com/ZaxbyHub/opencode-swarm/commit/ec913f7df79ea89f9aebd3dfdc76e7fcee4804b2))
* **host/v2:** refresh vendored plugin types and host-contract corpus to @opencode/plugin@2.3.0 ([c19726a](https://github.com/ZaxbyHub/opencode-swarm/commit/c19726a796b54f5c692d7be90d2fd6d54a15c156))
* **pr-review:** stateless verification rejections, pre-activation base/micro launchability, stage-b-test verdict clause ([dfc2e73](https://github.com/ZaxbyHub/opencode-swarm/commit/dfc2e733c44eab55a124d169311112f6d9077a8d))
* **pr-review:** stateless verification rejections, pre-activation base/micro launchability, stage-b-test verdict clause ([ebf3480](https://github.com/ZaxbyHub/opencode-swarm/commit/ebf3480a5eb80b1ebac25396aeae56fc6737726a))
* **pr-review:** transactional verification declaration, PR_FEEDBACK lane launchability admission ([f5162e4](https://github.com/ZaxbyHub/opencode-swarm/commit/f5162e46b6f7c42a8c1f97372486169c9bf7cec1))
* **test/docs:** close review findings F-002..F-005 from the PR [#3741](https://github.com/ZaxbyHub/opencode-swarm/issues/3741) swarm-pr-review ([53da2fa](https://github.com/ZaxbyHub/opencode-swarm/commit/53da2faf2cfd6fb9b19673281604987b15207ab4))
* **test/docs:** parallel-review F-3/F-7 closures — host.content untouched pin, JSDoc wording, fragment frontmatter ([19b490c](https://github.com/ZaxbyHub/opencode-swarm/commit/19b490c9645a09ffce9afc7d98a0b35ed8f6592f))

## [7.204.11](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.10...v7.204.11) (2026-11-18)


### Bug Fixes

* **3730,3736:** execution review — empty-key JWE accepts a one-follower prefix and stops at real next tokens ([1a667d9](https://github.com/ZaxbyHub/opencode-swarm/commit/1a667d995eba7c76826150d3c964fa412f8240cf))
* **3730,3736:** final-critic round 1 — commit the empty-key one-follower fix, unsigned tokens followed by extra dots, residual disclosures corrected ([cf46bcd](https://github.com/ZaxbyHub/opencode-swarm/commit/cf46bcd78fa49f798dd8d3d535b4538cb281a37c))
* **3730,3736:** redaction fill-tolerance, five JWT shapes at both sites, win32 probe/weak-executor TTL ([7029eb7](https://github.com/ZaxbyHub/opencode-swarm/commit/7029eb7eb6f3686477b6877fcf52cd24d7fc1401))
* **3730,3736:** redaction fill-tolerance, five JWT shapes at both sites, win32 probe/weak-executor TTL ([a481004](https://github.com/ZaxbyHub/opencode-swarm/commit/a48100437deabf16635f861f79ea550cfe7c7ff8))
* **3730,3736:** reviewer round 1 — merge pre-starting generic spans, absorb eyJ-initial JWE tails, leftmost mixed boundary, bounded assignment probing; release fragment ([90d2013](https://github.com/ZaxbyHub/opencode-swarm/commit/90d2013ed8ff3caff2076fdb02dabf92a5e79a00))
* **3730,3736:** reviewer round 2 — one canStartTokenAt guard predicate for every acceptance shape; exact linear assignment-candidate computation ([6752a7a](https://github.com/ZaxbyHub/opencode-swarm/commit/6752a7a13225ce96d1b98374ce61198589305597))
* **3730,3736:** reviewer round 3 — assignment candidate anchors via the segment's cumulative run offset ([cd27a94](https://github.com/ZaxbyHub/opencode-swarm/commit/cd27a94f7d5a453f4f23c0c5487dbc46b7d7639e))
* **3730,3736:** swarm-pr-feedback round 1 — equal-start span merge, discriminating pins, disclosure completion, stale comments ([7da4229](https://github.com/ZaxbyHub/opencode-swarm/commit/7da42299e9297e55bdf3c6004b7c25d4bb8aac28))
* **3730,3736:** swarm-pr-feedback round 1b — Stage-B reviewer corrections ([46475fd](https://github.com/ZaxbyHub/opencode-swarm/commit/46475fd05243b8e1b65c017660787b42d34718b8))

## [7.204.10](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.9...v7.204.10) (2026-11-17)


### Bug Fixes

* **2973,3218,3251:** close PR feedback on stale quarantine comments and fragment title ([794faf5](https://github.com/ZaxbyHub/opencode-swarm/commit/794faf5ab13dc47e84568476d2b6698bc6487d62))
* **3486:** address review feedback — exact-0700, refusal-branch tests, citation re-pin ([685bfd4](https://github.com/ZaxbyHub/opencode-swarm/commit/685bfd4f762078c4bf614aa63b6ca47836615ce3))
* **3486:** refuse planted links on the commit-message temp directory ([9a54300](https://github.com/ZaxbyHub/opencode-swarm/commit/9a54300e125844b4d62bf36d580d1d85f7a5608a))
* **3486:** refuse planted links on the commit-message temp directory ([b3dda32](https://github.com/ZaxbyHub/opencode-swarm/commit/b3dda32cbc72275ad9d53fffc86f4077f4940cf8))
* **3486:** review round — prune re-proof at entry, stale-survivor pin ([8d44ac1](https://github.com/ZaxbyHub/opencode-swarm/commit/8d44ac184a4ec41c31233d15bb50ce74b22321e6))
* **3716,3723,3724:** close PR feedback on diagnostics, redaction pins, disclosure accuracy ([fccc868](https://github.com/ZaxbyHub/opencode-swarm/commit/fccc868de041913aeed759925a8d51c229649c32))
* **3716,3723,3724:** verification-surface, dispatch-resilience, and redaction residuals from the 3718/3719/3720 rounds ([05f935c](https://github.com/ZaxbyHub/opencode-swarm/commit/05f935cf99672ed962d3bd5c0841fae3d751600c))
* **3716,3723,3724:** verification-surface, dispatch-resilience, and redaction residuals from the 3718/3719/3720 rounds ([5d691b7](https://github.com/ZaxbyHub/opencode-swarm/commit/5d691b7efbcb5796ba673cb7ce44975d76ed5906))
* **ci:** repair drifted lean-evidence temp-construction citation (atomic-write ratchet) ([dd9aaa6](https://github.com/ZaxbyHub/opencode-swarm/commit/dd9aaa672189a99016ffc4d8c3d099136caa0b05))
* **retention:** case-insensitive claim duplicate check, pin claim-lookup casing, correct test reference ([aea0914](https://github.com/ZaxbyHub/opencode-swarm/commit/aea0914fad0f753ed6193b44cfbd331a4bb0138d))
* **retention:** closeout-critic fixes (F-3 comment, F-6 anchor, F-7 debug env, F-8 fresh outside file, empty-dir pin) ([1d9db2e](https://github.com/ZaxbyHub/opencode-swarm/commit/1d9db2e597c4f846ad58f2989930839f572f2c43))
* **retention:** give unclaimed .swarm directories a lifecycle ([1558aa9](https://github.com/ZaxbyHub/opencode-swarm/commit/1558aa94dd753cc84130389b1ea9a34bdb7dc710))
* **retention:** harden log writes and containment against review findings ([17f92cd](https://github.com/ZaxbyHub/opencode-swarm/commit/17f92cd56977e1c79499a3884b7d52d9070a161c))
* **retention:** keep the .tmp spelling out of unclaimed.ts prose (atomic-write WRITER_CLASSIFICATION ratchet) ([61b702e](https://github.com/ZaxbyHub/opencode-swarm/commit/61b702eb2761a21727813b76e9de5e9257245460))
* **retention:** prune unclaimed .swarm directories instead of refusing to delete them ([16ed06e](https://github.com/ZaxbyHub/opencode-swarm/commit/16ed06e1132dc13d5bc7fdc9df06213022dbc893))
* **retention:** resolve PR [#3727](https://github.com/ZaxbyHub/opencode-swarm/issues/3727) review findings F-1..F-9, L-1..L-4 ([0a7a82e](https://github.com/ZaxbyHub/opencode-swarm/commit/0a7a82e57d7f09423d9e4f2a4d07a7facdcdc6ac))
* **tests:** review round 2 — merge split import (whole-tree biome ci green), refresh macos ledger intro ([4ccadb9](https://github.com/ZaxbyHub/opencode-swarm/commit/4ccadb98894a0895f830d45ff9a2869b943c5459))

## [7.204.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.8...v7.204.9) (2026-11-16)


### Bug Fixes

* **3177,3403:** final-critic round 1 — re-pin providerError deep-equals for the snapshot fields, classify the new counters ([a4be0a5](https://github.com/ZaxbyHub/opencode-swarm/commit/a4be0a54a392a2e1201c99b03e3ebb28eec45b92))
* **3177,3403:** review round 3 — serialize overlapping claims, roll back failed and thrown claims ([cb56c53](https://github.com/ZaxbyHub/opencode-swarm/commit/cb56c53c968c111aa0d51847acafc60476b69452))
* **3177,3403:** structured lean-lane fallback classification + phase-fresh selection + all-or-nothing scope-claim activation ([fa1dc00](https://github.com/ZaxbyHub/opencode-swarm/commit/fa1dc0013fc8b96a1a41415e802f55c4452845c0))
* **3177,3403:** structured lean-lane fallback classification + phase-fresh selection + all-or-nothing scope-claim activation ([4581f2e](https://github.com/ZaxbyHub/opencode-swarm/commit/4581f2efac1344168edc5e4abf98b176707fb8de))
* **3177,3403:** swarm-pr-review feedback round — F-001..F-006 + epic fixture completion ([d4b4030](https://github.com/ZaxbyHub/opencode-swarm/commit/d4b4030331f001dd48562b92ab21feec7f5bc8ae))
* **3364,3106,3691:** first-turn bundled-skill ordering, full-auto resume mode/CAS, git-init spawn diagnostics ([b8982a6](https://github.com/ZaxbyHub/opencode-swarm/commit/b8982a64c8a91a95975d7fe1d38fde29016aba45))
* **3661,3664:** swarm-pr-review feedback round — transient executor visibility, duplicate-head skip, truncation-reason gating, pins ([a495676](https://github.com/ZaxbyHub/opencode-swarm/commit/a4956769b524f7578a02d9956e2c0dfa45860c09))
* **3661:** identity-gated transient precedence pinned by the reviewer counterexample ([26d6f7a](https://github.com/ZaxbyHub/opencode-swarm/commit/26d6f7a3d1accbbb4ec442e4cecfc75d908fa746))
* **3664:** reader-completeness derivation is COMPLETENESS-only (final-critic r1) ([13a97f5](https://github.com/ZaxbyHub/opencode-swarm/commit/13a97f566d42a7599b2337c8f6dbc1855058a0ed))
* **3700,3661,3664:** mirror-comment reconciliation — F-4..F-11 closeout findings ([8fe853b](https://github.com/ZaxbyHub/opencode-swarm/commit/8fe853b8a22b1796c699ffec9265bcc355c4b4d3))
* **3700,3664,3661:** close ten fail-open CI verification-surface defects ([cffdb59](https://github.com/ZaxbyHub/opencode-swarm/commit/cffdb59e1d73644544d00801004ebebd7e076034))
* **3710,3712:** final-critic round 1 — sink pins, evaluation-store redaction, doc accuracy ([e501ca9](https://github.com/ZaxbyHub/opencode-swarm/commit/e501ca939530a11e13a938405164ee6290e8f500))
* **3710,3712:** redaction-family hardening — widened bare-token corpus, persistence-boundary sanitization, normalizer wedge fix ([e7ea42e](https://github.com/ZaxbyHub/opencode-swarm/commit/e7ea42e3ae53c1cc5670926d4f988be2966c63ce))
* **3710:** census re-pin correction — keep the collectOnce:3443 and FromReceipt:4039/:4046 hits ([8a1505a](https://github.com/ZaxbyHub/opencode-swarm/commit/8a1505a9c4ef15fd0252454d1b5f9653ac24f2d3))
* **3710:** delta-critic round 1 — correct the jwt disclosure, pin the residual shape, and close the three test gaps ([9218148](https://github.com/ZaxbyHub/opencode-swarm/commit/92181488e53ace870fe5c188333c257bcf5e0d15))
* **3710:** delta-review round 1 — close the bash sibling's terminal-parent gap and correct two fragment claims ([c0bc5e4](https://github.com/ZaxbyHub/opencode-swarm/commit/c0bc5e481458493ecc6f0a398ddd02b180932cc9))
* **3710:** drop stale FromReceipt:4039 citation (line moved past the call) ([eaadc86](https://github.com/ZaxbyHub/opencode-swarm/commit/eaadc863f3844ab02f51eb5e7540ce9e0d266fba))
* **3710:** final-critic round 2 — import ordering (biome organizeImports) ([cc3579d](https://github.com/ZaxbyHub/opencode-swarm/commit/cc3579d52775beb80071afa9dc64fbad3505a1f6))
* **3710:** gate repairs for the round-1 batch — clock idiom + format ([1efc395](https://github.com/ZaxbyHub/opencode-swarm/commit/1efc395511c58a45a459d803b4b43e9139e5f8e0))
* **3710:** POSIX-BRE bash normalizer — BSD/macOS sed treats '\+' as literal ([cb629fa](https://github.com/ZaxbyHub/opencode-swarm/commit/cb629fa628235e7627173083f9dd5eb0273bed48))
* **3710:** re-pin atomic-write producers after import shifts (integration.ts:427, reviewer.ts:401) ([610fd75](https://github.com/ZaxbyHub/opencode-swarm/commit/610fd75ffccb16c48dfc3305c59a9db66b8fb45f))
* **3710:** re-pin settle/admit census rows after the review-round comment additions ([4b5360a](https://github.com/ZaxbyHub/opencode-swarm/commit/4b5360a2ed4a5d08f35759914551e4bd921732af))
* **3710:** re-pin the two epic phase-readiness citations after the line shift ([336a61c](https://github.com/ZaxbyHub/opencode-swarm/commit/336a61c2ef54d2552f26fd5359f4df2241597796))
* **3710:** sharpen the jwt bound's base64-fallback wording per the delta critic's note ([46d5cff](https://github.com/ZaxbyHub/opencode-swarm/commit/46d5cffc0d8efc93c9856c2914f48410eac0e699))
* **3710:** swarm-pr-feedback round 1 — jwt payload shape, and the spawn stdio the tests never had ([5b349cf](https://github.com/ZaxbyHub/opencode-swarm/commit/5b349cfe2136df109f480bb491a2637f5cf2665a))
* **3710:** swarm-pr-review round 1 — bound the JWT arm, close the two raw persistence sinks, reject residual parent segments ([65fca83](https://github.com/ZaxbyHub/opencode-swarm/commit/65fca83870fdf16ad2961c7d88924d91c9058b52))
* **review-closeout:** make the non-infrastructure re-pause refusal actionable (off-&gt;on recovery path, closeout NEW-1 — resume alone stays refused for a non-infra pause since canResumeFromProbe requires an infra reason); fragment CAS-refusal description now states the full reason-conditional guidance ([8920090](https://github.com/ZaxbyHub/opencode-swarm/commit/8920090fe86159adbccfbe59f610e2d143a0a682))
* **review-stageb:** reason-aware retry-oversight guidance for non-infrastructure re-pause refusals (NEW-1 — reactive-verdict/denial-limit re-pauses are not retry-eligible; refusal now names the reason and points at resolve-then-resume) + fragment Why line attributes the issue's 16/16 probe vs the 19/19 ADR-0003 record + non-infra interleave test leg ([cc837c4](https://github.com/ZaxbyHub/opencode-swarm/commit/cc837c4b35f8ee90b9f4e32b770563b60175f770))

## [7.204.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.7...v7.204.8) (2026-11-15)


### Bug Fixes

* **ci-monitor:** verify exact-head CI and merge queue observations ([1e525fc](https://github.com/ZaxbyHub/opencode-swarm/commit/1e525fc930d14399d0aa3a167de1984894b88780))
* **ci-monitor:** verify exact-head CI and merge queue observations ([1348ad8](https://github.com/ZaxbyHub/opencode-swarm/commit/1348ad8646e8d62670b4285ac6f27fa4f4afc5f6))

## [7.204.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.6...v7.204.7) (2026-11-15)


### Bug Fixes

* **3165:** feedback round — review-hardening closure ([73a7881](https://github.com/ZaxbyHub/opencode-swarm/commit/73a7881ceb5b4886130223a26329e6c1833193be))
* **3165:** sandboxed allowlist+AC-010 tests, bare-token redaction, fail-closed Tier-3 paths ([d373ba2](https://github.com/ZaxbyHub/opencode-swarm/commit/d373ba20b3ec9a7c3cb62f66fe200a700593e6ed))
* **3681,3680:** verification-surface residuals — strict diff parser, git-configuration shapes, no-git terminal denials ([6923575](https://github.com/ZaxbyHub/opencode-swarm/commit/6923575a52ebd0ec24260a20cc55c8caa18bd859))
* **3699:** feedback round — cross-platform assertions, path-sized probe bound, honest disclosures ([96169fa](https://github.com/ZaxbyHub/opencode-swarm/commit/96169fa7c236517f73a906785f4f65416418ae8f))
* **issue-tracer:** preserve Bash 3.2 checkpoint compatibility ([b843ad0](https://github.com/ZaxbyHub/opencode-swarm/commit/b843ad0e2d1dcedc8e1170abd557c2a4e31c1e8a))
* **issue-tracer:** verify release reviews and trace evidence ([a9f7d3d](https://github.com/ZaxbyHub/opencode-swarm/commit/a9f7d3dcf27903acdc2af16e2c6ab222047c2a39))
* **review:** address trace and native review feedback ([4bed48b](https://github.com/ZaxbyHub/opencode-swarm/commit/4bed48ba6c568ef27dde085f03551388b41517f0))
* **review:** align generated evidence with CI contracts ([6e0c985](https://github.com/ZaxbyHub/opencode-swarm/commit/6e0c98583ea0af1c0f6dbc33b8598da617a8b7a2))

## [7.204.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.5...v7.204.6) (2026-11-14)


### Bug Fixes

* **3306,3308,3361:** fragment-gate hardening — byte-strict decoding, aggregator parity, argv strictness, hygiene pins ([7760ec2](https://github.com/ZaxbyHub/opencode-swarm/commit/7760ec28f51897700c460ab662edb1a3daa6279c))
* **3306:** feedback round — timeout-state fidelity, jsonl NUL refusal, CI pins, per-test budgets ([85a29ce](https://github.com/ZaxbyHub/opencode-swarm/commit/85a29ce313422e5050320be5be94ae171a410aed))

## [7.204.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.4...v7.204.5) (2026-11-14)


### Bug Fixes

* **guardrails:** close breadth-review fail-opens — nested opener strip, xargs verb classification, awk -i inplace eval waiver, iterative time peel, gtime family, accurate refusals ([#3648](https://github.com/ZaxbyHub/opencode-swarm/issues/3648) [#3652](https://github.com/ZaxbyHub/opencode-swarm/issues/3652)) ([f3cdb21](https://github.com/ZaxbyHub/opencode-swarm/commit/f3cdb21a9e2a8140a10b308beb6f9a83818e36bc))
* **guardrails:** judge awk programs, xargs-fed verbs, sudoedit, shred, chroot roots, paren-led login sudo, and GNU-time payloads ([#3648](https://github.com/ZaxbyHub/opencode-swarm/issues/3648) [#3652](https://github.com/ZaxbyHub/opencode-swarm/issues/3652)) ([5ee43f4](https://github.com/ZaxbyHub/opencode-swarm/commit/5ee43f4dd6e8c94f4da23de41457c2562582e0bf))
* **skills:** respect the progressive-disclosure ratchet — compact the [#1120](https://github.com/ZaxbyHub/opencode-swarm/issues/1120) retro amendments ([1538ed1](https://github.com/ZaxbyHub/opencode-swarm/commit/1538ed1f4044f0183cdd42c16322e371205a7dce))

## [7.204.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.3...v7.204.4) (2026-11-13)


### Bug Fixes

* **3605,3601:** feedback round — per-hit Phase 4.2 table + fail-closed battery/receipt/ledger/preflight hardening ([b6106b8](https://github.com/ZaxbyHub/opencode-swarm/commit/b6106b8b5f33c4280c1ade35173f2ff352dff994))
* **3605,3601:** verification-surface gates — battery admission proof, cluster preflight, cost/yield ledger, PR-body order, gate-state parity ([13b49ac](https://github.com/ZaxbyHub/opencode-swarm/commit/13b49acade7bf3c88d782a7961b99ec8f9286d7a))

## [7.204.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.2...v7.204.3) (2026-11-13)


### Bug Fixes

* **3131,3662,3554:** verification-surface authority — merge-base fall-through, session-bound Turbo bypass, derived-evidence classification ([785fb51](https://github.com/ZaxbyHub/opencode-swarm/commit/785fb51c9fddab7f8bcd98b211ea598e2c39b710))

## [7.204.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.1...v7.204.2) (2026-11-12)


### Bug Fixes

* **3655-3659:** closeout critic round — unborn-HEAD regression leg, truthful non-git caveat, ledger/gates backfill ([0c1f380](https://github.com/ZaxbyHub/opencode-swarm/commit/0c1f380dc64a0d0920e6b228f7d5dc92d6a6a679))
* **3655:** git-resolved capture prefix — 8.3 short-form workspaces misclassified all dirt (FB-026) ([9986746](https://github.com/ZaxbyHub/opencode-swarm/commit/9986746aebcc157db13f847234cef59ee614dddf))
* **stage-b:** reconcile committed coder output into reviewer-scope attribution; gate swarm_memory_* main-session registration ([#3655](https://github.com/ZaxbyHub/opencode-swarm/issues/3655), [#3659](https://github.com/ZaxbyHub/opencode-swarm/issues/3659)) ([86ff1f0](https://github.com/ZaxbyHub/opencode-swarm/commit/86ff1f07694fb91f30648029be15bc7654a6e3b3))

## [7.204.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.204.0...v7.204.1) (2026-11-12)


### Bug Fixes

* **tests:** final-critic round 1 — race-spec attempts bound, dispatch-lanes criterion diagnosis arm ([1d24adc](https://github.com/ZaxbyHub/opencode-swarm/commit/1d24adc0c2b0a46884a5fa06f8a7d2c1b71187fa))
* **tests:** impl-review round 1 — discriminating cache-flip leg, 3248 re-anchor value pin, attempts bound, ledger headers ([7d3c554](https://github.com/ZaxbyHub/opencode-swarm/commit/7d3c554352f224f98a4a29089f173acbbf4ed3dc))
* **tests:** re-observe a late probe termination within the bounded budget (FB-001..FB-005) ([ecdb032](https://github.com/ZaxbyHub/opencode-swarm/commit/ecdb0322ddd1fcdc13432355315e3fc033566c41))
* **tests:** retire the 2026-11-28 quarantine wall cohort + probe/archive/ENOENT flake roots ([#2973](https://github.com/ZaxbyHub/opencode-swarm/issues/2973) [#3218](https://github.com/ZaxbyHub/opencode-swarm/issues/3218) [#3251](https://github.com/ZaxbyHub/opencode-swarm/issues/3251) [#3261](https://github.com/ZaxbyHub/opencode-swarm/issues/3261) [#3262](https://github.com/ZaxbyHub/opencode-swarm/issues/3262) [#3630](https://github.com/ZaxbyHub/opencode-swarm/issues/3630)) ([6369309](https://github.com/ZaxbyHub/opencode-swarm/commit/63693095b5b3a7c0427a72bd3cc32134e2d5b7db))
* **tests:** retire the 2026-11-28 quarantine wall cohort + probe/archive/ENOENT flake roots ([#2973](https://github.com/ZaxbyHub/opencode-swarm/issues/2973) [#3218](https://github.com/ZaxbyHub/opencode-swarm/issues/3218) [#3251](https://github.com/ZaxbyHub/opencode-swarm/issues/3251) [#3261](https://github.com/ZaxbyHub/opencode-swarm/issues/3261) [#3262](https://github.com/ZaxbyHub/opencode-swarm/issues/3262) [#3630](https://github.com/ZaxbyHub/opencode-swarm/issues/3630)) ([d1b3c50](https://github.com/ZaxbyHub/opencode-swarm/commit/d1b3c5023b64d3c757307c2e10ad4b8680b3b3b2))

## [7.204.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.203.3...v7.204.0) (2026-11-12)


### Features

* **issue-tracer:** v3.0.2 — parallel-session claim gate, anchor pre-read, pre-push collision check ([56cd565](https://github.com/ZaxbyHub/opencode-swarm/commit/56cd565370a6b0dfdcc125f208c4180ffe9c8ebe))


### Bug Fixes

* **3616:** shell write-gate residual fail-opens (items 1-15) + [#3606](https://github.com/ZaxbyHub/opencode-swarm/issues/3606) ancestor-denial redaction ([c21c138](https://github.com/ZaxbyHub/opencode-swarm/commit/c21c1381c58435aadbc0f675fe33069484278765))
* **3651:** delta-critic r1 — fragment merge-resolution sentence corrected (renderAncestorDenial composer wording; the denial kind is a private argument, not an explain-mirror feed); stale [#3637](https://github.com/ZaxbyHub/opencode-swarm/issues/3637)-era slot/bound pins in the redaction suite tightened (200 slot, 320 whole-message bound) ([b497d2b](https://github.com/ZaxbyHub/opencode-swarm/commit/b497d2bf2bee7aee668cd8e0cab6c4d4d1780b7c))
* **issue-tracer:** resolve swarm-pr-review findings on the parallel-session claim gate ([ed6053f](https://github.com/ZaxbyHub/opencode-swarm/commit/ed6053f5b333e50dad94450c49030c07f1ed9053))

## [7.203.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.203.2...v7.203.3) (2026-11-12)


### Bug Fixes

* **ci:** coverage-aggregator diagnostics discriminate their failure layer; group-kill the macOS crash fixture ([#3250](https://github.com/ZaxbyHub/opencode-swarm/issues/3250), [#2738](https://github.com/ZaxbyHub/opencode-swarm/issues/2738)) ([89ec7ab](https://github.com/ZaxbyHub/opencode-swarm/commit/89ec7ab4ba51dc4411e65dd5e44d4831dab98435))
* **ci:** name the aggregator's upstream layer, stop the misleading lcov warning, group-kill the crash fixture ([#3250](https://github.com/ZaxbyHub/opencode-swarm/issues/3250), [#2738](https://github.com/ZaxbyHub/opencode-swarm/issues/2738)) ([3071a17](https://github.com/ZaxbyHub/opencode-swarm/commit/3071a17f00654c4d482abdb4c136df742c47c738))
* **docs:** state the exact stage b rule for turbo and lean, publish stranded release notes ([4121cd5](https://github.com/ZaxbyHub/opencode-swarm/commit/4121cd5f4d804edfc2bc4e25a6958fac075bd3ee))
* Follow-up from PR [#3592](https://github.com/ZaxbyHub/opencode-swarm/issues/3592): ancestor denial arms (lstat-failed / symlink-junction) render raw, un-redacted ancestor paths ([#3606](https://github.com/ZaxbyHub/opencode-swarm/issues/3606)) ([8f6d96f](https://github.com/ZaxbyHub/opencode-swarm/commit/8f6d96f654694383ad56913a3d114b01247794f8))
* Follow-up from PR [#3617](https://github.com/ZaxbyHub/opencode-swarm/issues/3617): trim subagent_type identity derivations (route role + incremental-verify trigger gate) ([#3625](https://github.com/ZaxbyHub/opencode-swarm/issues/3625)) ([31a076d](https://github.com/ZaxbyHub/opencode-swarm/commit/31a076d2670d8dd8cdbc3df35702284ea0836248))
* **guardrails:** pin ancestor denial redaction and redact planted-link path ([#3606](https://github.com/ZaxbyHub/opencode-swarm/issues/3606)) ([c0b0a05](https://github.com/ZaxbyHub/opencode-swarm/commit/c0b0a05ce6a39cb234b5df0ad6c412e32d810f86))
* **guardrails:** redact the planted-link path in its denial detail ([#3606](https://github.com/ZaxbyHub/opencode-swarm/issues/3606)) ([de9d157](https://github.com/ZaxbyHub/opencode-swarm/commit/de9d1570667610878f1a36d0c5f0a594108c0aa9))
* **guardrails:** render ancestor denial paths bounded and redacted ([#3606](https://github.com/ZaxbyHub/opencode-swarm/issues/3606)) ([a7484a1](https://github.com/ZaxbyHub/opencode-swarm/commit/a7484a191f748f59f495aa39b9a983971b61e5bc))
* **pr-review:** bind critic-lane contract to structural admission, disclosure, and exact roles ([#3358](https://github.com/ZaxbyHub/opencode-swarm/issues/3358), [#3337](https://github.com/ZaxbyHub/opencode-swarm/issues/3337), [#3341](https://github.com/ZaxbyHub/opencode-swarm/issues/3341)) ([fc0b564](https://github.com/ZaxbyHub/opencode-swarm/commit/fc0b564435ad4b1774e92c53ee2ce434839cad19))
* **pr-review:** feedback-round closures — feedback-lane protocol clauses, DOWNGRADED|NONE refusal, committed-replay tolerance, settlement-disclosure widening ([0ea7458](https://github.com/ZaxbyHub/opencode-swarm/commit/0ea7458cfd4dae356cb2b7c28a9eb4cb7ae1dafe))
* **pr-review:** hoist state-free admission checks, scope protocol clauses, fail-closed severities ([#3341](https://github.com/ZaxbyHub/opencode-swarm/issues/3341), [#3337](https://github.com/ZaxbyHub/opencode-swarm/issues/3337), [#3362](https://github.com/ZaxbyHub/opencode-swarm/issues/3362)) ([1c5d9aa](https://github.com/ZaxbyHub/opencode-swarm/commit/1c5d9aa9aa4e211ea07de9e86f690956c60858ac))
* **pr-review:** re-gate fixes — mirror before receipt shortcut, discriminating F-006 rider, FR-006 splits ([f7a1793](https://github.com/ZaxbyHub/opencode-swarm/commit/f7a1793b3c8b61af3d3e32ce6b70de16e9ea94c1))
* **pr-review:** side-effect-free admission, controller-scoped protocol clauses, fail-closed severity derivation ([#3341](https://github.com/ZaxbyHub/opencode-swarm/issues/3341), [#3337](https://github.com/ZaxbyHub/opencode-swarm/issues/3337), [#3362](https://github.com/ZaxbyHub/opencode-swarm/issues/3362)) ([da4d188](https://github.com/ZaxbyHub/opencode-swarm/commit/da4d188f1412c36c6741a273b85c12f60fe1eeba))
* **routing:** close PR [#3639](https://github.com/ZaxbyHub/opencode-swarm/issues/3639) review feedback for trim subagent_type derivations ([539bc52](https://github.com/ZaxbyHub/opencode-swarm/commit/539bc526aa108af61efc8462dc3e27895226ece9))
* **sandbox+ci:** host-conditional /lib64 bwrap binds, bounded probe setup, evidence capture script ([6bc9be5](https://github.com/ZaxbyHub/opencode-swarm/commit/6bc9be53cd4ed606bfdca16414e32e17c94d62e4))
* **sandbox+ci:** host-conditional /lib64 bwrap binds, bounded probe setup, evidence capture script ([95c984e](https://github.com/ZaxbyHub/opencode-swarm/commit/95c984e7f94a59520bb1ae64972e7b5743833a20))
* **sandbox:** close review findings on bwrap tmpfs mount order ([3b704c1](https://github.com/ZaxbyHub/opencode-swarm/commit/3b704c176e73e762bb8b0c91b1d9e842beb88b4e))
* **sandbox:** mount bwrap tmpfs before scopes under the temp root ([6b49ba1](https://github.com/ZaxbyHub/opencode-swarm/commit/6b49ba14694b4ee9d042a480dff32b96ee3f0cae))
* **tools:** stop turbo checks leaking across sessions, drop dead stage b bypass ([66012e2](https://github.com/ZaxbyHub/opencode-swarm/commit/66012e22dd230d1d240d90d6f99f51a2112cb1f5))

## [7.203.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.203.1...v7.203.2) (2026-11-10)


### Bug Fixes

* **commands:** refuse a blank root in reset-session, close and the agent snapshot ([851ae24](https://github.com/ZaxbyHub/opencode-swarm/commit/851ae24552c57beb6fb8dffce7f33e5719fda874))
* **db:** refuse a blank project root instead of using the process cwd ([86618a2](https://github.com/ZaxbyHub/opencode-swarm/commit/86618a2afe84ee8b08b8fd92e6749a96249c1a3a))
* **db:** refuse a blank project root instead of using the process cwd ([f1e718d](https://github.com/ZaxbyHub/opencode-swarm/commit/f1e718d338f9043b7ba3cd6f6958132464aec048))
* **db:** refuse a blank root in the swarm.db writers that canonicalize first ([576471f](https://github.com/ZaxbyHub/opencode-swarm/commit/576471fcef0c5c7580bc6e12b7ac6198460ebe5c))
* **host/v2:** carry the assistant finish so a cut-off reply fails closed on opencode 2 ([fef848b](https://github.com/ZaxbyHub/opencode-swarm/commit/fef848b60810596dab73900fe0fe87599d9afd9d))
* **host/v2:** carry the assistant finish so a cut-off reply fails closed on opencode 2 ([94052a2](https://github.com/ZaxbyHub/opencode-swarm/commit/94052a2f013ab4c7f6949359cef14b750b322147))
* **state:** refuse a blank root in the shared .swarm write seams ([fdebe9b](https://github.com/ZaxbyHub/opencode-swarm/commit/fdebe9bccf060e60f945da379fe186ea591b2a44))

## [7.203.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.203.0...v7.203.1) (2026-11-09)


### Bug Fixes

* **3617:** census matches every enforced shape in any legal spelling ([1cdb350](https://github.com/ZaxbyHub/opencode-swarm/commit/1cdb350b581cfd4f6e09b3360ba11fdc9cb73f7b))
* **3617:** census tolerates whitespace before call parens; compat-form wording ([a7f644d](https://github.com/ZaxbyHub/opencode-swarm/commit/a7f644debda095018c6417bf63bd0b5e870838f5))
* **3617:** learning-health trims before the canonical-role strip ([2e236ad](https://github.com/ZaxbyHub/opencode-swarm/commit/2e236ade4c63a74a09d1687adfc233b26d0a93de))
* **3617:** no-route collide diagnostic also v2-gated (helper comment now accurate) ([4785848](https://github.com/ZaxbyHub/opencode-swarm/commit/4785848d5b894633ee5921e55e0d59ebedaba809))
* **3617:** route swarm id derives from the trimmed name, like the chain resolver ([8bedc1c](https://github.com/ZaxbyHub/opencode-swarm/commit/8bedc1c731e33fb3ae84a0e7083c0535889e40a1))
* **3617:** routed v2-skip diagnostics only on v2 hosts; scope F-05 claim ([8e77ec4](https://github.com/ZaxbyHub/opencode-swarm/commit/8e77ec4ea98f125cca9372ba60ff90d41ae9ce55))
* **3617:** shared diagnostic sanitizer drops Unicode controls and separators ([be8d024](https://github.com/ZaxbyHub/opencode-swarm/commit/be8d0244bacbb6d85f7ed3eacc99161950141d91))
* **agents:** one guarded agent-name derivation — task-route advance identity, incremental-verify triggers, helper retirement ([#3331](https://github.com/ZaxbyHub/opencode-swarm/issues/3331), [#3322](https://github.com/ZaxbyHub/opencode-swarm/issues/3322), [#3330](https://github.com/ZaxbyHub/opencode-swarm/issues/3330)) ([a4e8056](https://github.com/ZaxbyHub/opencode-swarm/commit/a4e8056d2127ce6d603eafbb69c45ca16d04b896))
* Auto-detected flaky tests (merge-group) — review for quarantine ([#3263](https://github.com/ZaxbyHub/opencode-swarm/issues/3263)) ([90e78bd](https://github.com/ZaxbyHub/opencode-swarm/commit/90e78bd60d14bad4309ded9268f94e4bba05986c))
* **ci:** revert release-owned file edits ([c84cd4f](https://github.com/ZaxbyHub/opencode-swarm/commit/c84cd4fbcf194a2b1922ce3a0a91cf80ddd49c04))
* **guardrails:** non-literal sudo -D stops qualifying edit targets; correct sudo -i claims ([5e56c37](https://github.com/ZaxbyHub/opencode-swarm/commit/5e56c3787418279f164d8414b57e1279e1d39b57))
* **guardrails:** relative sudo -D edit targets deny as unresolved ([1db6725](https://github.com/ZaxbyHub/opencode-swarm/commit/1db672562b99df5e75b88e4d501d540a60e14862))
* **guardrails:** shell write-gate walk fixpoint — loop withdrawal, launcher nesting, sudo semantics, rm scope coverage ([#3586](https://github.com/ZaxbyHub/opencode-swarm/issues/3586), [#3588](https://github.com/ZaxbyHub/opencode-swarm/issues/3588), [#3591](https://github.com/ZaxbyHub/opencode-swarm/issues/3591)) ([2038011](https://github.com/ZaxbyHub/opencode-swarm/commit/2038011d12977d597d8067584055fbafa0f90787))
* **session:** own the session state you mutate — pairing identity lifecycle + phase-monitor sessionless guard ([#3372](https://github.com/ZaxbyHub/opencode-swarm/issues/3372), [#3383](https://github.com/ZaxbyHub/opencode-swarm/issues/3383)) ([fb6c56e](https://github.com/ZaxbyHub/opencode-swarm/commit/fb6c56ec7975638b69ecc454de4c06b9aa336b82))
* split oversized shell-write-detect test file ([9cc6da3](https://github.com/ZaxbyHub/opencode-swarm/commit/9cc6da3da4ae8590886caf108a0820a38c18d0ce))

## [7.203.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.202.3...v7.203.0) (2026-11-08)


### Features

* **issue-tracer:** rebind rows for post-approval head drift + mutation-battery honesty (v3.0.1) ([793fb73](https://github.com/ZaxbyHub/opencode-swarm/commit/793fb7385b69cc6a6a7fdee3bbf4cf0fe6aa7447))
* **issue-tracer:** rebind rows for post-approval head drift + mutation-battery honesty (v3.0.1) ([c7a31ca](https://github.com/ZaxbyHub/opencode-swarm/commit/c7a31ca59411145cbd0caae26539f7fd6e4dea49))
* **skills:** drive pr feedback to merge and add session retrospective ([7c073bd](https://github.com/ZaxbyHub/opencode-swarm/commit/7c073bd4706a21ff581b69270d66ded61b25856d))


### Bug Fixes

* **skills:** [#3598](https://github.com/ZaxbyHub/opencode-swarm/issues/3598) round 4 — MCP head-SHA path in architect, retro measure-before-assert ([25dfdf1](https://github.com/ZaxbyHub/opencode-swarm/commit/25dfdf13aafa4fafc2d43b3bda3473e082d082e7))
* **skills:** [#3598](https://github.com/ZaxbyHub/opencode-swarm/issues/3598) round 5 — priority critic fallback, opencode session lookup, queue ceiling ([6bc54cc](https://github.com/ZaxbyHub/opencode-swarm/commit/6bc54ccf3e64bebe04ea2945879c9b4f8826178e))
* **skills:** [#3598](https://github.com/ZaxbyHub/opencode-swarm/issues/3598) round 6 — affirmative merge authorization, one bound PR identity ([5011b3a](https://github.com/ZaxbyHub/opencode-swarm/commit/5011b3aa8442fc67dc081190a77faaf576a63baa))
* **skills:** [#3607](https://github.com/ZaxbyHub/opencode-swarm/issues/3607) delta review — gates.md write-order timing, case-insensitive pin, 797-line cap held ([05cae60](https://github.com/ZaxbyHub/opencode-swarm/commit/05cae60b12da95adf54667438aa5c765ec44740f))
* **skills:** [#3607](https://github.com/ZaxbyHub/opencode-swarm/issues/3607) restore the 797-line ratchet (prior commit landed at 798) ([749569f](https://github.com/ZaxbyHub/opencode-swarm/commit/749569fc0aca1e2b422a02cb9d17c575a97efc07))
* **skills:** [#3607](https://github.com/ZaxbyHub/opencode-swarm/issues/3607) review round — durable pre-critic ledger, queue-trap second confirmation, contract text pins ([1ac880a](https://github.com/ZaxbyHub/opencode-swarm/commit/1ac880a09b58f71721722f27321cbc9788db2966))
* **skills:** [#3611](https://github.com/ZaxbyHub/opencode-swarm/issues/3611) hermes follow-up — poll loop discriminates GraphQL failure from entry removal ([015baf1](https://github.com/ZaxbyHub/opencode-swarm/commit/015baf1adad0ff53a06d1347a40d74d2f775ddb5))
* **skills:** close pr 3598 review findings for drive-to-merge ([0d56aae](https://github.com/ZaxbyHub/opencode-swarm/commit/0d56aaeb5875b1a32e0e04a93e1ebab33b6b7bf1))
* **skills:** show copy-pasteable merge commands in ci-monitor step 4a ([ca5b67a](https://github.com/ZaxbyHub/opencode-swarm/commit/ca5b67a3c70c59cdc4a06f169573b8656c4aa41e))

## [7.202.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.202.2...v7.202.3) (2026-11-07)


### Bug Fixes

* **guardrails:** [#3587](https://github.com/ZaxbyHub/opencode-swarm/issues/3587) — bounded, home-redacted file-authority denial rendering ([023a4e3](https://github.com/ZaxbyHub/opencode-swarm/commit/023a4e3348aa6fac159c5dcf4035800f690b9583))
* **guardrails:** [#3592](https://github.com/ZaxbyHub/opencode-swarm/issues/3592) r3 — lexical normalization-first redactPath, reason escaping probe, shell-door bound disclosed ([fa60f9a](https://github.com/ZaxbyHub/opencode-swarm/commit/fa60f9aa2f6c9653bda851b5c6358a11e08b9e22))
* **guardrails:** [#3592](https://github.com/ZaxbyHub/opencode-swarm/issues/3592) r3 round-2 — real-toolchain format, case-insensitive UNC share fold, wording precision ([ff2779a](https://github.com/ZaxbyHub/opencode-swarm/commit/ff2779aafff88637b3fe566a72fdf3132dbce17c))
* **pr-review:** fail the observability append closed at the safe-integer generation ceiling (3593-R4) ([921779c](https://github.com/ZaxbyHub/opencode-swarm/commit/921779c96b720d048feddf0de417d373dbe9d6cb))
* **pr-review:** fail the observability append closed at the safe-integer generation ceiling (3593-R4) ([236126a](https://github.com/ZaxbyHub/opencode-swarm/commit/236126a9c10db31d8020f22702bb29ee23145c2a))

## [7.202.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.202.1...v7.202.2) (2026-11-07)


### Bug Fixes

* Follow-up from PR [#3533](https://github.com/ZaxbyHub/opencode-swarm/issues/3533): neutralize control characters in swarm-residue inventory names ([#3542](https://github.com/ZaxbyHub/opencode-swarm/issues/3542)) ([274bd21](https://github.com/ZaxbyHub/opencode-swarm/commit/274bd21c5d8b8a63e85b0364c00e9a57cbad830b))
* **pr-review:** feedback round — interface parity for observabilityRevision, guardrail positive controls, incoming-generation carry leg, fragment precision ([c0b26ae](https://github.com/ZaxbyHub/opencode-swarm/commit/c0b26aed9d0ee1d348e886cbdedc44abc0fd1663))
* **pr-review:** make the advisory append fail-open under lock exhaustion and give observability appends their own CAS generation ([5d8b760](https://github.com/ZaxbyHub/opencode-swarm/commit/5d8b760f49545c2331d40e4da6f4022da0200f74))
* **services:** [#3580](https://github.com/ZaxbyHub/opencode-swarm/issues/3580) review round — scope fragment claims truthfully, strengthen pins ([2bf2a6b](https://github.com/ZaxbyHub/opencode-swarm/commit/2bf2a6bd3ef6cf055f880867cb3b930a595bf1f7))

## [7.202.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.202.0...v7.202.1) (2026-11-07)


### Bug Fixes

* **guardrails:** PR [#3590](https://github.com/ZaxbyHub/opencode-swarm/issues/3590) feedback round — PRR-001 marker deny, sudo -e -- edit mode, scp drive-relative, explain/sv parity, post-merge reconciliation ([6bf0253](https://github.com/ZaxbyHub/opencode-swarm/commit/6bf0253770cf5c899f09f8c25f7254d9a7f3637f))
* **guardrails:** shell write-gate detector residuals round 4 — nested sh-c withdrawal, wrapper-consumed tee/dd windows, rm brace expansion, scp destination grammar, full-body procsub spans ([91cf444](https://github.com/ZaxbyHub/opencode-swarm/commit/91cf444ac00c3e91cbdcc1e69297a3c9bc925027))
* **guardrails:** shell write-gate detector residuals round 4 — nested sh-c withdrawal, wrapper-consumed tee/dd windows, rm brace expansion, scp destination grammar, full-body procsub spans (closes [#3569](https://github.com/ZaxbyHub/opencode-swarm/issues/3569) [#3570](https://github.com/ZaxbyHub/opencode-swarm/issues/3570)) ([c73a228](https://github.com/ZaxbyHub/opencode-swarm/commit/c73a2283394e88db621c6f18e99564e98ec73fcd))

## [7.202.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.201.2...v7.202.0) (2026-11-06)


### Features

* **ci:** dependency-bump channel writes its own release fragment (issue input) ([a02fdcd](https://github.com/ZaxbyHub/opencode-swarm/commit/a02fdcd8ad840f9ea50060d803f7d4ec1d02b49d))
* **ci:** dependency-bump channel writes its own release fragment (issue input) ([bf30400](https://github.com/ZaxbyHub/opencode-swarm/commit/bf304008047e8733c3456baebb1e2788a8441f0d))
* **release:** dependency-bump channel + release-pipeline integrity ([#3501](https://github.com/ZaxbyHub/opencode-swarm/issues/3501) [#3285](https://github.com/ZaxbyHub/opencode-swarm/issues/3285) [#3527](https://github.com/ZaxbyHub/opencode-swarm/issues/3527)) ([7095bc1](https://github.com/ZaxbyHub/opencode-swarm/commit/7095bc160794c07c69dfa53c8cf26f5c79cf5526))


### Bug Fixes

* **ci:** make the dep-bump issue input required and mutation-pin the fragment guards (PRR-001/PRR-002, self-review) ([8a6e5b9](https://github.com/ZaxbyHub/opencode-swarm/commit/8a6e5b9d0b468d87535d9fe4656e9f0a062ac08b))
* **ci:** review round PRR-003..007 — positivity guard, Why section, changed-issue refusal, exact handoff pin, fragment wording ([55d6e91](https://github.com/ZaxbyHub/opencode-swarm/commit/55d6e91fb30011937c904536faebd8301b090c93))
* **ci:** reviewer NEW-1 — pipefail-tolerant fragment-issue extraction + nits ([cc347bf](https://github.com/ZaxbyHub/opencode-swarm/commit/cc347bfa6af0f970dd22df0cff20e341931a1005))
* **ci:** suppress root lifecycle scripts on every dependency-bump install ([ed5d7e1](https://github.com/ZaxbyHub/opencode-swarm/commit/ed5d7e149ca2c511173829d6f417b5747a85cc0f))
* **ci:** suppress root lifecycle scripts on every dependency-bump install (live dispatch 42048068309) ([161b5c3](https://github.com/ZaxbyHub/opencode-swarm/commit/161b5c3b0e60f938866fa4db4fae4c85bb4f5844))
* **delegation:** feedback round — claim-settle finalize-on-landed, outcome-aware settle flush, promotion no-null-after-append (review pr3577-20261105) ([af70ed7](https://github.com/ZaxbyHub/opencode-swarm/commit/af70ed7a31e1e373981b8592089fed0ca0f66267))
* **delegation:** per-call defer Set for route-invalidation retirement (final-critic r1) + concurrency regression leg ([af7d7c9](https://github.com/ZaxbyHub/opencode-swarm/commit/af7d7c9c489c2fec8202bb45c2d28df0bca510ea))
* **delegation:** remediate 4.5 review — real env contract in ownership suites, fallback artifact gate-bearing check, observer promotion-failure flush ([0b64eb9](https://github.com/ZaxbyHub/opencode-swarm/commit/0b64eb96b6a7fe9c9748e6eb5a13a0c24cf17d5d))
* **delegation:** structural route-invalidation retirement ownership + recovery-claim landing shape ([#3564](https://github.com/ZaxbyHub/opencode-swarm/issues/3564) [#3494](https://github.com/ZaxbyHub/opencode-swarm/issues/3494)) ([a1a6108](https://github.com/ZaxbyHub/opencode-swarm/commit/a1a61085acced347087e853e6549315ddebe9043))
* **delegation:** structural route-invalidation retirement ownership + recovery-claim landing shape ([#3564](https://github.com/ZaxbyHub/opencode-swarm/issues/3564) [#3494](https://github.com/ZaxbyHub/opencode-swarm/issues/3494)) ([34c2067](https://github.com/ZaxbyHub/opencode-swarm/commit/34c2067648a4d2b82bfe27e1afe4ac76510be00c))
* **guardrails:** close the [#3567](https://github.com/ZaxbyHub/opencode-swarm/issues/3567) review round — withdrawn-state propagation, bash-true wrapper redirects, fail-closed uncertainty channels ([384db39](https://github.com/ZaxbyHub/opencode-swarm/commit/384db39ad96fe85ab60ad63a678f61f6b3e71d20))
* **guardrails:** close the [#3568](https://github.com/ZaxbyHub/opencode-swarm/issues/3568) review round — full procsub-body detection, bash-true quoted operands, fail-closed pre-caps ([ff7c2f4](https://github.com/ZaxbyHub/opencode-swarm/commit/ff7c2f47929f733c77c706fb85f78e03907dfd94))
* **guardrails:** depth cap fails CLOSED — delta-critic Critical on [#3568](https://github.com/ZaxbyHub/opencode-swarm/issues/3568) ([ca7bf1c](https://github.com/ZaxbyHub/opencode-swarm/commit/ca7bf1c45e21c7dcf885bc2616ea639f77ec7a21))
* **guardrails:** final-critic round for [#3567](https://github.com/ZaxbyHub/opencode-swarm/issues/3567) — write-path payload isolation, clobber redirect, explain parity for the cluster channel ([a99b56b](https://github.com/ZaxbyHub/opencode-swarm/commit/a99b56bad349ba87e303776fe39fadc27ded0125))
* **guardrails:** repair the SOH-corrupted dd-of quote-strip regex (CI quality gate) ([a987f8c](https://github.com/ZaxbyHub/opencode-swarm/commit/a987f8c3ca6c420f6e5836c9d89b0254b4bf2b24))
* **guardrails:** reviewer-revision round for [#3567](https://github.com/ZaxbyHub/opencode-swarm/issues/3567) feedback — fd redirect hoist, transitive call closure, explain routing parity ([c8d95f2](https://github.com/ZaxbyHub/opencode-swarm/commit/c8d95f2e248176031fbcc1275e4ac324d358c45a))
* **guardrails:** reviewer-revision round for [#3568](https://github.com/ZaxbyHub/opencode-swarm/issues/3568) — touch options, attached cp -t, depth bound, dd dynamic ([f3ce461](https://github.com/ZaxbyHub/opencode-swarm/commit/f3ce46194e112dd79eeb36fcfc422f39804abe60))
* **guardrails:** shell write-gate hardening PR 1/3 — directory state, child-scoped wrapper chdir, sh -c payload extraction ([#3491](https://github.com/ZaxbyHub/opencode-swarm/issues/3491) [#3539](https://github.com/ZaxbyHub/opencode-swarm/issues/3539)) ([4be1ebc](https://github.com/ZaxbyHub/opencode-swarm/commit/4be1ebcd2745a3e04cf82ed1ad403c056c20cfb8))
* **guardrails:** shell write-gate hardening PR 2/3 — procsub masking + residual resolution, brace destinations ([#3491](https://github.com/ZaxbyHub/opencode-swarm/issues/3491) [#3539](https://github.com/ZaxbyHub/opencode-swarm/issues/3539)) ([47cd317](https://github.com/ZaxbyHub/opencode-swarm/commit/47cd31756bdd24d731dad842c09dcaaf2a409309))
* **release:** swarm-pr-feedback closure — channel hardening + test-strength (PRR-001..009) ([60dab9f](https://github.com/ZaxbyHub/opencode-swarm/commit/60dab9f9bc9ddc8ba54038f269badf7cf3ba0ccb))

## [7.201.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.201.1...v7.201.2) (2026-11-04)


### Bug Fixes

* **config:** preserve full_auto.locked across loader recovery and harden sdd source reads ([a442b42](https://github.com/ZaxbyHub/opencode-swarm/commit/a442b4261f314a3742e2d65327455001a13bf145))
* **config:** preserve full_auto.locked across loader recovery and harden sdd source reads ([ddebce5](https://github.com/ZaxbyHub/opencode-swarm/commit/ddebce5cff1abfa543173eef3de1c1d380a6a162))
* **evidence:** derive task receipt outcomes from the durable record ([2a6effd](https://github.com/ZaxbyHub/opencode-swarm/commit/2a6effd7c91b0c8d0754d07b9310e5439179bbac))
* **evidence:** fail closed on malformed verdicts, canonical settlement proof, md-escaped attestations ([#3561](https://github.com/ZaxbyHub/opencode-swarm/issues/3561) review round) ([0d8c240](https://github.com/ZaxbyHub/opencode-swarm/commit/0d8c240ea4d7a43590de22459dd25b7bf1b0df63))
* **guardrails,pr-feedback:** verifier-config protection for every role + PR_FEEDBACK base binding ([#3120](https://github.com/ZaxbyHub/opencode-swarm/issues/3120), [#3396](https://github.com/ZaxbyHub/opencode-swarm/issues/3396)) ([feb02e4](https://github.com/ZaxbyHub/opencode-swarm/commit/feb02e46824ef3ad2df09ab17766fffba80fb78d))
* **host/v2:** create lane sessions parented and move them into the worktree ([#3558](https://github.com/ZaxbyHub/opencode-swarm/issues/3558)) ([5008106](https://github.com/ZaxbyHub/opencode-swarm/commit/5008106acadb275956e6d27018550ad6bf3e2ba5))

## [7.201.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.201.0...v7.201.1) (2026-11-03)


### Bug Fixes

* **review:** close swarm-pr-review findings PRR-001/002/004/006/007/009/011/012/013 ([#3509](https://github.com/ZaxbyHub/opencode-swarm/issues/3509)/[#3516](https://github.com/ZaxbyHub/opencode-swarm/issues/3516)) ([54084b4](https://github.com/ZaxbyHub/opencode-swarm/commit/54084b443e8fb169357d2c9f6d96015ca23d9b27))
* **review:** rename memo parameter to rawSpelling (check:path-identity) — the memo deliberately keys by caller input spelling, not canonical project identity ([6146ab3](https://github.com/ZaxbyHub/opencode-swarm/commit/6146ab3737d011a38dc4548f1215790cba776370))
* **review:** route-receipt authorization hardening — call-scoped invalidation, fail-closed wrapper, seam consults ([#3509](https://github.com/ZaxbyHub/opencode-swarm/issues/3509), [#3516](https://github.com/ZaxbyHub/opencode-swarm/issues/3516)) ([723efca](https://github.com/ZaxbyHub/opencode-swarm/commit/723efcaad993a9582f1a2abf9084c1eb084f788a))

## [7.201.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.17...v7.201.0) (2026-11-03)


### Features

* **evidence:** verification receipts substrate + /swarm receipt --verify ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([f132282](https://github.com/ZaxbyHub/opencode-swarm/commit/f132282d6d5d9d4b2a740b580d3efb81c5cafc72))
* **evidence:** verification receipts substrate + /swarm receipt --verify ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([1b4aa02](https://github.com/ZaxbyHub/opencode-swarm/commit/1b4aa0253997cb8c6097086382fb52253e2aad3a))


### Bug Fixes

* **commands:** register the swarm-receipt TUI shortcut + registration baseline pins ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([77a08e5](https://github.com/ZaxbyHub/opencode-swarm/commit/77a08e5084ae964a56efe01af8e51cdbb42c87c1))
* **evidence:** review round-1 hardening for verification receipts ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([d1c0c77](https://github.com/ZaxbyHub/opencode-swarm/commit/d1c0c77b1c671f5f02e3e749ee74548d99302187))
* **evidence:** review round-2 fixes for verification receipts ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([e8791f3](https://github.com/ZaxbyHub/opencode-swarm/commit/e8791f34e08da4eeb0ba6139177456979c39c0fc))
* **evidence:** review round-3 fix — idempotent export cleans its staging dir ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([bb60e85](https://github.com/ZaxbyHub/opencode-swarm/commit/bb60e85ec48132c04d9d7b8e18cdf6a105d68e5f))
* **evidence:** reviewer round-2 corrections — in-lock revalidation, reaper containment, purity oracle, registry truth ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([71d01d8](https://github.com/ZaxbyHub/opencode-swarm/commit/71d01d8858dbb2170f657f63f03b24f5933703bc))
* **evidence:** same-tick destination validation inside the atomic writer ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([af207ff](https://github.com/ZaxbyHub/opencode-swarm/commit/af207ffc7cf32e1a053bfe0cc19064fbb9994dee))
* **evidence:** swarm-pr-feedback round — close all 16 blocking review findings ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([6c6d48e](https://github.com/ZaxbyHub/opencode-swarm/commit/6c6d48ef0e467d2713d17653498d0c24803d1574))
* **tools:** complete the receipt registration across the remaining ratchets ([#2968](https://github.com/ZaxbyHub/opencode-swarm/issues/2968), [#2970](https://github.com/ZaxbyHub/opencode-swarm/issues/2970)) ([c2ccc0e](https://github.com/ZaxbyHub/opencode-swarm/commit/c2ccc0e63a4f7e01559a34520d3209b622d165b9))

## [7.200.17](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.16...v7.200.17) (2026-11-01)


### Bug Fixes

* **guardrails,knowledge:** close shell write-gate escape classes [#3518](https://github.com/ZaxbyHub/opencode-swarm/issues/3518) and knowledge family migration recency [#3521](https://github.com/ZaxbyHub/opencode-swarm/issues/3521) ([e876ddc](https://github.com/ZaxbyHub/opencode-swarm/commit/e876ddc33ee26ce7b72b4f20508ba5e73c7b6d4f))
* **guardrails,knowledge:** reviewer round-1 blockers — gate-skip landing model, live rendering, PS explain parity ([3f08cfe](https://github.com/ZaxbyHub/opencode-swarm/commit/3f08cfef82877afa5b9c128533009412615b6036))
* **guardrails:** rm extractor index-cursor scan + C2/C3 discriminating legs ([a746c29](https://github.com/ZaxbyHub/opencode-swarm/commit/a746c299d5aa676f5dbe3ffa4f171a22210cb4aa))
* **locks,atomic-write:** stale store locks recover on restart + crash-consistency ratchet ([#2967](https://github.com/ZaxbyHub/opencode-swarm/issues/2967) [#2969](https://github.com/ZaxbyHub/opencode-swarm/issues/2969)) ([122772b](https://github.com/ZaxbyHub/opencode-swarm/commit/122772bf0f6d5095d7a180bf976e4af897974659))
* **locks:** feedback round — plain-path stale self-heal, atomic break markers, meta-aware lane bookkeeping, doctor events.lock coverage ([a7f2061](https://github.com/ZaxbyHub/opencode-swarm/commit/a7f2061ca7ef625d7f1d7fc75b662d2438dbe73a))
* **skills:** bind the swarm-pr-review critic dispatch to the harness's pinned cross-model critic ([dce7b78](https://github.com/ZaxbyHub/opencode-swarm/commit/dce7b78357d1ca0224047958ac7e5002aa90eae8))
* **skills:** bind the swarm-pr-review critic dispatch to the harness's pinned cross-model critic ([8391210](https://github.com/ZaxbyHub/opencode-swarm/commit/83912105302c9017b90b4400222d2d2ffb04a39c))
* **skills:** close the same-family gap in the Phase 8 critic role binding (feedback round F-001..F-007) ([69e05aa](https://github.com/ZaxbyHub/opencode-swarm/commit/69e05aad6e6790ea2af3523e08f9724e75c0e666))
* **skills:** reviewer round 2 — APPROVE_WITH_NOTES row condition, unexposed-identity rule, pin header-clause binding, fragment/body precision ([0a13b42](https://github.com/ZaxbyHub/opencode-swarm/commit/0a13b424881ebacd3d3ba2d47ba6c2768f58acf1))
* **skills:** reviewer-round fixes — exhaustive gate slot, Hard Rule 14 exception, identity-not-exposed rule, verdict-table condition, pin binding ([7f35f1b](https://github.com/ZaxbyHub/opencode-swarm/commit/7f35f1b8d07a135dc12d0528ab5149264698ef91))

## [7.200.16](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.15...v7.200.16) (2026-11-01)


### Bug Fixes

* **close,tests:** feedback round — trap ownership, deadline side-effects, env pin, local hook budget, pair-atomic admission (PR [#3529](https://github.com/ZaxbyHub/opencode-swarm/issues/3529) review) ([d3da22d](https://github.com/ZaxbyHub/opencode-swarm/commit/d3da22d4b87758e90e96286384625585e619af17))
* **tests:** drop vacuous assertions from the 3260-D leak/control fixtures (CI vacuous-assertion ratchet, [#2903](https://github.com/ZaxbyHub/opencode-swarm/issues/2903)) ([c69faa8](https://github.com/ZaxbyHub/opencode-swarm/commit/c69faa86f3a9774e2e61228f6830921c0bed2af3))
* **tests:** keep the 3260-D fixtures outside the CI gate-policy census (.bun-test.ts, [#2552](https://github.com/ZaxbyHub/opencode-swarm/issues/2552)) ([32b5905](https://github.com/ZaxbyHub/opencode-swarm/commit/32b59052dd306f5ed835311fda84112680083e79))
* **tests:** teardown/retry hardening — one schedule, bounded clean stage, non-stranding teardown, run-wide seam guard ([#3260](https://github.com/ZaxbyHub/opencode-swarm/issues/3260), [#3252](https://github.com/ZaxbyHub/opencode-swarm/issues/3252)) ([c929f9c](https://github.com/ZaxbyHub/opencode-swarm/commit/c929f9c1e47f089f4daebbfcfc34af70296cfe52))
* **tests:** teardown/retry hardening — one schedule, bounded clean stage, non-stranding teardown, run-wide seam guard, gate cleanup ([#3260](https://github.com/ZaxbyHub/opencode-swarm/issues/3260), [#3252](https://github.com/ZaxbyHub/opencode-swarm/issues/3252)) ([6f4772b](https://github.com/ZaxbyHub/opencode-swarm/commit/6f4772b0e872d08c86e7b4f6963fa7f00ad014b9))

## [7.200.15](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.14...v7.200.15) (2026-10-31)


### Bug Fixes

* **issue-tracer:** word-boundary the deferred-work bare markers — no false positive on ZMEM_MODEL_AUTODOWNLOAD (zmem [#309](https://github.com/ZaxbyHub/opencode-swarm/issues/309)) ([f65d18e](https://github.com/ZaxbyHub/opencode-swarm/commit/f65d18e9ffe2c1a7ad97bb3c9490242a62628fea))

## [7.200.14](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.13...v7.200.14) (2026-10-31)


### Bug Fixes

* **#3519:** feedback closure - latest-wins claims, DELETED-entry exclusion, live-path hazard, matcher soundness+memoization, manifest-claim resolvers ([c7ce816](https://github.com/ZaxbyHub/opencode-swarm/commit/c7ce8163280a8dc43bf63955ce5a0e0d587ed71b))
* **memory,hooks:** truthful supersession reporting, FTS refresh on update, sanitized audit ids ([#3520](https://github.com/ZaxbyHub/opencode-swarm/issues/3520) review round 1) ([1c981ef](https://github.com/ZaxbyHub/opencode-swarm/commit/1c981efdeb8beb2911a78dee4f14e61817408abe))
* **memory,utils:** keep the newer version in family merges and stop unproven teardown death claims ([#2958](https://github.com/ZaxbyHub/opencode-swarm/issues/2958), [#2964](https://github.com/ZaxbyHub/opencode-swarm/issues/2964)) ([66ceb73](https://github.com/ZaxbyHub/opencode-swarm/commit/66ceb736340549ac01e990da461b0da4b3a6d48c))
* **memory:** recency-resolved render excludes resurrections; direction-true wording ([#3520](https://github.com/ZaxbyHub/opencode-swarm/issues/3520) critic round 1) ([ccc6477](https://github.com/ZaxbyHub/opencode-swarm/commit/ccc647788d88bd80596853e5ff83dcea0d0026ce))
* **release:** repair fragment-pipeline stranding — materialize v7.199.2/v7.200.1, alarm on failed producers, consumption-aware pins ([#3500](https://github.com/ZaxbyHub/opencode-swarm/issues/3500) [#3510](https://github.com/ZaxbyHub/opencode-swarm/issues/3510) [#3511](https://github.com/ZaxbyHub/opencode-swarm/issues/3511)) ([efacfb4](https://github.com/ZaxbyHub/opencode-swarm/commit/efacfb4c8954fcbb55ff149dee548f865356d5af))

## [7.200.13](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.12...v7.200.13) (2026-10-30)


### Bug Fixes

* **guardrails:** scope-check every rmdir/truncate operand and match real cmd.exe switch clusters ([#3503](https://github.com/ZaxbyHub/opencode-swarm/issues/3503), [#3505](https://github.com/ZaxbyHub/opencode-swarm/issues/3505)) ([d1e0cdc](https://github.com/ZaxbyHub/opencode-swarm/commit/d1e0cdc275876254b590474157ab1b72dff83db2))
* **guardrails:** split glued cmd delimiters in the switch grammar; end-of-options and operand-count hardening ([#3503](https://github.com/ZaxbyHub/opencode-swarm/issues/3503), [#3505](https://github.com/ZaxbyHub/opencode-swarm/issues/3505)) ([d130d62](https://github.com/ZaxbyHub/opencode-swarm/commit/d130d627500fcefb410c5fe6a89edd9d690afdf4))
* **turbo,skills:** wire the Rule-3 epic gate into lean lane placement and block retired-skill injection ([#2962](https://github.com/ZaxbyHub/opencode-swarm/issues/2962), [#2966](https://github.com/ZaxbyHub/opencode-swarm/issues/2966)) ([9935eda](https://github.com/ZaxbyHub/opencode-swarm/commit/9935edada9af83ceb72ad1c6561868067cba0bfd))

## [7.200.12](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.11...v7.200.12) (2026-10-30)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#3263](https://github.com/ZaxbyHub/opencode-swarm/issues/3263)) ([0ecf9f4](https://github.com/ZaxbyHub/opencode-swarm/commit/0ecf9f438cc5f79094b9e0e78777d9310b01e2b7))

## [7.200.11](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.10...v7.200.11) (2026-10-30)


### Bug Fixes

* **delegation:** close swarm-pr-review findings — guarded re-entry reads, stale-route forget, capacity pre-flight, honest suite ([99b2300](https://github.com/ZaxbyHub/opencode-swarm/commit/99b2300c94139081a8554b126853e3de48f8a8d9))
* **delegation:** PRR-007 extension — invalidate the routing decision at settlement, not just the in-memory map ([2bbb821](https://github.com/ZaxbyHub/opencode-swarm/commit/2bbb8211c810720e8a8ef1bc603f0453748f67fb))
* **delegation:** route-receipt persist failure falls through to the ACCEPTANCE and TASK gates ([22fca82](https://github.com/ZaxbyHub/opencode-swarm/commit/22fca82e92f991b148899a6b457eb245e649aeaf))
* **delegation:** route-receipt persist failure falls through to the ACCEPTANCE and TASK gates ([#3380](https://github.com/ZaxbyHub/opencode-swarm/issues/3380)) ([bc17aa2](https://github.com/ZaxbyHub/opencode-swarm/commit/bc17aa20bf6f733be0627b54a9b3af534850b954))
* **guardrails:** audit rows carry real targets and operators; /s and -r switch checks match tokens, not path substrings ([#3495](https://github.com/ZaxbyHub/opencode-swarm/issues/3495), [#3345](https://github.com/ZaxbyHub/opencode-swarm/issues/3345)) ([6cebd7a](https://github.com/ZaxbyHub/opencode-swarm/commit/6cebd7a702be01cd6da70a80e121baca24f884a7))
* **guardrails:** close two fail-open shapes in the cmd.exe grammar parser (review round 2) ([29b58cb](https://github.com/ZaxbyHub/opencode-swarm/commit/29b58cb54380dd2dc677195c465036ea6252e052))
* **guardrails:** rmdir /s grammar follows cmd.exe's actual switch scan (PR [#3499](https://github.com/ZaxbyHub/opencode-swarm/issues/3499) review PRR-001..015) ([63be740](https://github.com/ZaxbyHub/opencode-swarm/commit/63be740d62ace7a6bad899f2bcdce224a96e23ea))
* **guardrails:** shell-audit rows record real targets/operators; /s and -r switch checks match tokens, not path substrings ([#3495](https://github.com/ZaxbyHub/opencode-swarm/issues/3495), [#3345](https://github.com/ZaxbyHub/opencode-swarm/issues/3345)) ([ba3c96f](https://github.com/ZaxbyHub/opencode-swarm/commit/ba3c96fa9b9ab7f57fd0b948c3414bd380f5cdf3))
* **guardrails:** split unquoted comma/equals as cmd.exe argument boundaries (critic round 3) ([4c6a001](https://github.com/ZaxbyHub/opencode-swarm/commit/4c6a001defa138916d258d823c44846d76d2a4c4))

## [7.200.10](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.9...v7.200.10) (2026-10-29)


### Bug Fixes

* **ci:** feedback round — queued runs count as active, state-gated recovery, classifier hardening ([bc4ec3c](https://github.com/ZaxbyHub/opencode-swarm/commit/bc4ec3c5dfb7120945522f850d682e80332924c7))
* **ci:** merge-queue failure diagnostics — orphaned-entry detector + stale-runner classifier ([e6d260d](https://github.com/ZaxbyHub/opencode-swarm/commit/e6d260d73e9b50dd58aec6d31c51e5d28f38ebf6))
* **ci:** merge-queue failure diagnostics — orphaned-entry detector + stale-runner classifier ([a45eb31](https://github.com/ZaxbyHub/opencode-swarm/commit/a45eb314f81d868a768cca48efcf2761f379d2a8)), closes [#3265](https://github.com/ZaxbyHub/opencode-swarm/issues/3265) [#3487](https://github.com/ZaxbyHub/opencode-swarm/issues/3487)
* **config-doctor:** stop reporting top-level agents as deprecated ([5c7c4a7](https://github.com/ZaxbyHub/opencode-swarm/commit/5c7c4a72460a13c670c7a276051df6fe48636e34))
* **guardrails:** close shell write-detector evasion classes [#3474](https://github.com/ZaxbyHub/opencode-swarm/issues/3474) [#3475](https://github.com/ZaxbyHub/opencode-swarm/issues/3475) ([c4f4faf](https://github.com/ZaxbyHub/opencode-swarm/commit/c4f4faf0e9e9324aaace538600ffcf132fed14e9))
* **guardrails:** close shell write-detector evasion classes [#3474](https://github.com/ZaxbyHub/opencode-swarm/issues/3474) [#3475](https://github.com/ZaxbyHub/opencode-swarm/issues/3475) ([8a58ef9](https://github.com/ZaxbyHub/opencode-swarm/commit/8a58ef97eb1964d750b394815bec91b1d3f27a89))
* **pr-review:** verdict-row pipeline integrity — quarantine escape, aborted-lane typing, credential egress (3275/3357/3397/3382) ([c30792f](https://github.com/ZaxbyHub/opencode-swarm/commit/c30792f731e75f9a2b76f9fc0f5c64c3d19befe0))
* **sandbox:** embed kernel-resolved system paths in the macOS SBPL profile ([3a5a5af](https://github.com/ZaxbyHub/opencode-swarm/commit/3a5a5afd75ce21d6c85f6dffb12b4da1a8c23805))
* **worktree:** preserve interrupted coder settlement work ([2579763](https://github.com/ZaxbyHub/opencode-swarm/commit/25797639f7e2d934945ad3ec6dd032a504c7b1ae))

## [7.200.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.8...v7.200.9) (2026-10-27)


### Bug Fixes

* **ci:** fail the fragment gate closed on git infra failures; NUL-safe cleanup transport, bounded check-title, dispatch guards ([3d9bc94](https://github.com/ZaxbyHub/opencode-swarm/commit/3d9bc9436d5dbbffd3714ab2bc9e79faba4ddebd))
* **ci:** harden the fragment gate per the swarm-pr-review closure round ([c099ca3](https://github.com/ZaxbyHub/opencode-swarm/commit/c099ca31a0427525f07cef7bf73246cb6866f7c3))

## [7.200.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.7...v7.200.8) (2026-10-27)


### Bug Fixes

* **full-auto:** allow eleven audited read-only swarm tools without a critic ([1c6f0f7](https://github.com/ZaxbyHub/opencode-swarm/commit/1c6f0f745af1f2732f482ca301192f58b9d55ea1))

## [7.200.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.6...v7.200.7) (2026-10-27)


### Bug Fixes

* **gate-evidence:** key task-gate evidence by plan identity (Stage B wedge classes D and E) ([81ad902](https://github.com/ZaxbyHub/opencode-swarm/commit/81ad90206a391fb1e50dde43f8cd1fb9491ce936))

## [7.200.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.5...v7.200.6) (2026-10-27)


### Bug Fixes

* **guard:** interpreter spelling detection, host-reported shell grammar, and scope-gated eval routing (3323/3343/3346/3347) ([f6bc757](https://github.com/ZaxbyHub/opencode-swarm/commit/f6bc757809a8972daed35d4bb4cb50b14fa1f253))

## [7.200.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.4...v7.200.5) (2026-10-27)


### Bug Fixes

* **guard:** admit bare rmdir of a workspace directory outside declared scope ([ea32581](https://github.com/ZaxbyHub/opencode-swarm/commit/ea325813f27b3e5833a48145cf944f2ca0888d15))
* **guard:** restrict the bare-rmdir exemption to plain, cwd-neutral command lines ([798ea36](https://github.com/ZaxbyHub/opencode-swarm/commit/798ea3637d34120b7e0157897238d29561dbb13a))
* **knowledge-receipt:** close review findings on conflict classification (PRR-001..016) ([5932d1e](https://github.com/ZaxbyHub/opencode-swarm/commit/5932d1ed6979d24439e3955ba95959c29ed28579))
* **knowledge-receipt:** report sentinel conflicts with precise permanent codes, not store_unavailable ([047eea6](https://github.com/ZaxbyHub/opencode-swarm/commit/047eea63a2802c14f2fd983a5fb9907948fb0244))

## [7.200.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.3...v7.200.4) (2026-10-26)


### Bug Fixes

* **worktree:** feedback-round hardening for the [#3448](https://github.com/ZaxbyHub/opencode-swarm/issues/3448) suite and docs ([dbf3d5a](https://github.com/ZaxbyHub/opencode-swarm/commit/dbf3d5a3fa9d4a7e6ea30959cafd177ddbe8a50d))
* **worktree:** stop saveDurableStatus from resurrecting a vanished lane root ([#3448](https://github.com/ZaxbyHub/opencode-swarm/issues/3448)) ([28b90c5](https://github.com/ZaxbyHub/opencode-swarm/commit/28b90c5c24bc3c9643a5c03521c9c6a107c97ea5))

## [7.200.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.2...v7.200.3) (2026-10-26)


### Bug Fixes

* **host/v2:** dual-host CI lane, v2 adapter hardening, and the deferred [#2910](https://github.com/ZaxbyHub/opencode-swarm/issues/2910) tail ([d539a93](https://github.com/ZaxbyHub/opencode-swarm/commit/d539a939289f59a493df9915be40f03c98bb0c5d))

## [7.200.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.1...v7.200.2) (2026-10-26)


### Bug Fixes

* [pr-review] Gate-side critic admission and PR_FEEDBACK critic predicate are looser than the review-phase rule ([#3340](https://github.com/ZaxbyHub/opencode-swarm/issues/3340)) ([70cc51e](https://github.com/ZaxbyHub/opencode-swarm/commit/70cc51e765ef60f647b11d343b0e84338ca2de2b))
* Auto-detected flaky tests (merge-group) — review for quarantine ([#3264](https://github.com/ZaxbyHub/opencode-swarm/issues/3264)) ([f6406fc](https://github.com/ZaxbyHub/opencode-swarm/commit/f6406fc8752ed610d61987fdf5df7bc6cdc6e24b))
* **full-auto:** close the remaining review findings on the OpenCode 2 PR ([#3446](https://github.com/ZaxbyHub/opencode-swarm/issues/3446)) ([e768cdc](https://github.com/ZaxbyHub/opencode-swarm/commit/e768cdcb691fb3221f873ebae20e3cd3288f715e))
* **full-auto:** make Full-Auto usable on OpenCode 2 ([956f3a3](https://github.com/ZaxbyHub/opencode-swarm/commit/956f3a30b9843dec4c5bb1537d9c99e1b2976011))

## [7.200.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.200.0...v7.200.1) (2026-10-25)


### Bug Fixes

* **ci:** merge main and drop an unused catch binding that tripped biome ci on the merge ref ([8970d12](https://github.com/ZaxbyHub/opencode-swarm/commit/8970d12d5cbda0891e11a675bd898b084e147f4e))
* **close:** async checkpoint/align git probes, fail-closed rollback enumeration, porcelain path containment ([e124345](https://github.com/ZaxbyHub/opencode-swarm/commit/e124345acf1aede6e725dc906fcf098d35f2cc3d))
* **close:** close swarm-pr-review findings — probe retry tolerance, source-aware refusals, record sanitization, seam-based test stubs ([70af457](https://github.com/ZaxbyHub/opencode-swarm/commit/70af457137c81bd2e6de67797401ef2eb1de8be7))
* **lint:** satisfy biome on the merge ref — rollback-gate suppression placement, attest template literal ([0f1f7af](https://github.com/ZaxbyHub/opencode-swarm/commit/0f1f7af2e3ca7acf6ca176a709bfba9db994c1ca))
* Quarantine aging: 4 entries expire within 21 days ([#3203](https://github.com/ZaxbyHub/opencode-swarm/issues/3203)) ([4c2abb9](https://github.com/ZaxbyHub/opencode-swarm/commit/4c2abb9e8ac541a6bb863c414445fdc76c1abf20))
* **session:** close swarm-pr-review findings on the reset-session recovery contract ([9365ab1](https://github.com/ZaxbyHub/opencode-swarm/commit/9365ab175f53e73952547058cd5aa2adff61463d))
* **session:** honor the reset-session recovery contract and make the persistence stop loud ([020dfdb](https://github.com/ZaxbyHub/opencode-swarm/commit/020dfdb4f5ef838155d247fa2f7779e1b6d97fb9))
* **session:** honor the reset-session recovery contract and make the persistence stop loud ([32f32ec](https://github.com/ZaxbyHub/opencode-swarm/commit/32f32ecadc0baa7134a4133e315bfab50cdf0fc0)), closes [#2963](https://github.com/ZaxbyHub/opencode-swarm/issues/2963)

## [7.200.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.199.6...v7.200.0) (2026-10-24)


### Features

* **workflow:** external-evidence task class + /swarm attest — in-machine exit for git-external deliverables ([6457cc9](https://github.com/ZaxbyHub/opencode-swarm/commit/6457cc95b07481e340a2e37c3b8ffa75a408a4c8))


### Bug Fixes

* close review findings on web-fetch entity decoding and sibling inherited-key lookups ([099d677](https://github.com/ZaxbyHub/opencode-swarm/commit/099d677f72f48cf79e1c36ae9a7e3c037ab718c7))
* own-key lookups for web-fetch entities, lean-turbo scopes and concurrency presets; spec-safe numeric entity decoding ([60ff250](https://github.com/ZaxbyHub/opencode-swarm/commit/60ff25052cd902738e3c422629a873e67d7f6aec))

## [7.199.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.199.5...v7.199.6) (2026-10-24)


### Bug Fixes

* **host/v2:** keep tool-call pairing when v2 context messages carry no id ([d30353f](https://github.com/ZaxbyHub/opencode-swarm/commit/d30353f65e564e40127055ae95847391d4b04268))

## [7.199.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.199.4...v7.199.5) (2026-10-24)


### Bug Fixes

* **citations:** re-pin target-constant-tmp producer after checkpoint.ts shift (CI round 6) ([cb96a2d](https://github.com/ZaxbyHub/opencode-swarm/commit/cb96a2d7f3a85329899d91b76dc08e3b3b5f1634))
* **close:** async, diagnosable git-status gate reads for close, rollback, and diagnose ([#3317](https://github.com/ZaxbyHub/opencode-swarm/issues/3317)) ([8e5cfd3](https://github.com/ZaxbyHub/opencode-swarm/commit/8e5cfd3872851b57f8ae3cfb25d0fc06bc0cac85))
* **close:** close out swarm-pr-review [#3426](https://github.com/ZaxbyHub/opencode-swarm/issues/3426) findings — failure classes, Node ENOENT, deadline honesty ([d695ffe](https://github.com/ZaxbyHub/opencode-swarm/commit/d695ffe2e08eaac988a2801277c475ab7a69f504))
* **git-status-read:** classify signalCode exits ESIGNAL, rescoping kill claims to measured reachability + close five coverage pins (review round 2) ([c2615bc](https://github.com/ZaxbyHub/opencode-swarm/commit/c2615bc3dfcd8573c776a14cb1255daf8a9aa639))
* **git-status-read:** give the retained partial stderr its EOUTPUT consumer (review round 2 nit) ([48c20db](https://github.com/ZaxbyHub/opencode-swarm/commit/48c20db55a56928bbcc48a725f73e7ef887b44d3))
* **git-status-read:** race resolution against the deadline + cap async probes by remaining budget (automation review) ([7e3bc29](https://github.com/ZaxbyHub/opencode-swarm/commit/7e3bc29ffe795a5ab9d8b7303d1a57c795a792e1))
* **pr-review:** reach a disclosed INCOMPLETE and settle finished lanes ([#3312](https://github.com/ZaxbyHub/opencode-swarm/issues/3312) [#3313](https://github.com/ZaxbyHub/opencode-swarm/issues/3313)) ([f11fbea](https://github.com/ZaxbyHub/opencode-swarm/commit/f11fbea9059382a0fde40a6cd7744a95e40d38bb))

## [7.199.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.199.3...v7.199.4) (2026-10-23)


### Bug Fixes

* stop rolling back release-please-owned files ([0920b8c](https://github.com/ZaxbyHub/opencode-swarm/commit/0920b8c8d9241d974a9efda0c51c891c5bc26d5b))

## [7.199.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.199.2...v7.199.3) (2026-10-22)


### Bug Fixes

* **ci:** correct stale action version comments after dependabot pin merges ([d404333](https://github.com/ZaxbyHub/opencode-swarm/commit/d404333a18952780bf90d848597c6430bc008298))
* **ci:** correct stale action version comments after dependabot pin merges ([282c8ec](https://github.com/ZaxbyHub/opencode-swarm/commit/282c8ecde47a2a11e0ddd2f070ee57c1a56d425a))
* **pr-feedback:** close PR-review findings PRR-001..015 ([#3419](https://github.com/ZaxbyHub/opencode-swarm/issues/3419)) ([d4d39f3](https://github.com/ZaxbyHub/opencode-swarm/commit/d4d39f33b5f94953362299ca18be1cf7d5e16949))
* **pr-feedback:** make rework recoverable — scope-bound writes, one sanctioned soft reset, re-dispatchable verification ([#3316](https://github.com/ZaxbyHub/opencode-swarm/issues/3316)) ([ed0dd10](https://github.com/ZaxbyHub/opencode-swarm/commit/ed0dd10d8e6de915038f75d422d1229ee1c90b04))
* **pr-feedback:** make rework recoverable — scope-bound writes, one sanctioned soft reset, re-dispatchable verification ([#3316](https://github.com/ZaxbyHub/opencode-swarm/issues/3316)) ([b40614c](https://github.com/ZaxbyHub/opencode-swarm/commit/b40614cf5353b8242a53bf76dd597ca5f8d05c49))
* **pr-feedback:** resolved-path containment for consumed-scope writes + traversal/foreign-mismatch floor legs (review round 1) ([94a148c](https://github.com/ZaxbyHub/opencode-swarm/commit/94a148c4382df60dafb0be5f624fa8fab353a2fc))
* **tui:** address PR review findings on the [#3405](https://github.com/ZaxbyHub/opencode-swarm/issues/3405) init-path change ([70f2b4e](https://github.com/ZaxbyHub/opencode-swarm/commit/70f2b4eada36affce24d0ad0d0feca51aa2add43)), closes [#3416](https://github.com/ZaxbyHub/opencode-swarm/issues/3416)
* **tui:** close the console-emitter gaps the review round found ([4cc33fa](https://github.com/ZaxbyHub/opencode-swarm/commit/4cc33fa999b0efbd45e5e150d15130382ad6cd4b)), closes [#3416](https://github.com/ZaxbyHub/opencode-swarm/issues/3416)
* **tui:** drop raw console.warn legs on the init path ([6c68fc7](https://github.com/ZaxbyHub/opencode-swarm/commit/6c68fc7af4e3638632243dff1b500027d9b491ed))

## [7.199.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.199.1...v7.199.2) (2026-10-21)


### Bug Fixes

* **host/v2:** contain a throwing metadata accessor on the envelope property itself ([61fa08e](https://github.com/ZaxbyHub/opencode-swarm/commit/61fa08e3451b91febdc66fa135128275f84119c0))
* **host/v2:** translate subagent progress into the v1 scope-activation part ([#3401](https://github.com/ZaxbyHub/opencode-swarm/issues/3401)) ([76a918c](https://github.com/ZaxbyHub/opencode-swarm/commit/76a918c6d4006c4c9552ff621a7eacd04b84bce6))
* **host/v2:** translate subagent progress into the v1 scope-activation part ([#3401](https://github.com/ZaxbyHub/opencode-swarm/issues/3401)) ([6f33b29](https://github.com/ZaxbyHub/opencode-swarm/commit/6f33b299d27616338e808a3fe40ab3f7c92ebcd7))
* **pr-feedback:** admit dot-initial segments in git-show reads (critic round) ([33bf533](https://github.com/ZaxbyHub/opencode-swarm/commit/33bf533542249c018131a362fc7f3f85a26ee619))
* **pr-feedback:** canonicalize temp-root usage in the commit-message tool test (FR-011/test-clock) ([12372a6](https://github.com/ZaxbyHub/opencode-swarm/commit/12372a61c9c674dcaa0c264e83f43ca1c2ea5f49))
* **pr-feedback:** mark the two sanctioned tautology sites vacuous-ok (issue [#2903](https://github.com/ZaxbyHub/opencode-swarm/issues/2903) ratchet) ([044fc79](https://github.com/ZaxbyHub/opencode-swarm/commit/044fc791fd863eca2b31d2309506f497cc6cff7e))
* **pr-feedback:** resolve the PR [#3400](https://github.com/ZaxbyHub/opencode-swarm/issues/3400) review findings (PRR/FB round 2) ([fca7e0b](https://github.com/ZaxbyHub/opencode-swarm/commit/fca7e0b8349bce933d85c86a0440efe6aa511329))
* **pr-feedback:** reviewer-round findings — drop the dead compensation guard clause, correct the tokenized-add docstring ([d2cda90](https://github.com/ZaxbyHub/opencode-swarm/commit/d2cda905856ed6f11d42204147eaddeb154d6ea4))
* **pr-feedback:** teach the git-show reader the ./ form; unmocked reader pin (review round) ([2272829](https://github.com/ZaxbyHub/opencode-swarm/commit/2272829f57229bbb1cdfde312187f73b299edcb7))
* **pr-feedback:** trust base-identical compound package scripts in Stage A ([#3314](https://github.com/ZaxbyHub/opencode-swarm/issues/3314)) ([c626ef0](https://github.com/ZaxbyHub/opencode-swarm/commit/c626ef06cc1679f4089467ad9d32d82c5b6a92fc))
* **pr-workflow:** close the quoted-flag and non-ASCII-separator tokenizer gaps ([#3315](https://github.com/ZaxbyHub/opencode-swarm/issues/3315) review round 3) ([c866124](https://github.com/ZaxbyHub/opencode-swarm/commit/c8661245fe45884ba8001b71fd7a0e48a2da7a7e))
* **pr-workflow:** every prescribed tool and command is reachable under the PR gates ([#3315](https://github.com/ZaxbyHub/opencode-swarm/issues/3315)) ([fb2d21c](https://github.com/ZaxbyHub/opencode-swarm/commit/fb2d21c97924ebcb4eabd68f06b94ee2234c2a18))
* **pr-workflow:** every prescribed tool and command is reachable under the PR gates ([#3315](https://github.com/ZaxbyHub/opencode-swarm/issues/3315)) ([49cf930](https://github.com/ZaxbyHub/opencode-swarm/commit/49cf9301aeed0c552595646946ea9a97cdd7b9e2))
* **pr-workflow:** git-commit option grammar for the message-file extraction ([#3315](https://github.com/ZaxbyHub/opencode-swarm/issues/3315) review round 4) ([ba3b9d3](https://github.com/ZaxbyHub/opencode-swarm/commit/ba3b9d3915c145407cf83971a58078988518c0f2))
* **pr-workflow:** keep the fail-closed refusal byte-identical for every non-sanctioned git add form ([#3315](https://github.com/ZaxbyHub/opencode-swarm/issues/3315) review fix) ([5a2d515](https://github.com/ZaxbyHub/opencode-swarm/commit/5a2d51553dc205ef24175554915b255d4cb43489))
* **pr-workflow:** re-pin the [#2908](https://github.com/ZaxbyHub/opencode-swarm/issues/2908) settle/admit census rows to the fresh scan ([96f59df](https://github.com/ZaxbyHub/opencode-swarm/commit/96f59dfe61b00da41d234b704343afaa89082d67))
* **pr-workflow:** resolve implementation-review findings on [#3315](https://github.com/ZaxbyHub/opencode-swarm/issues/3315) ([4dd6427](https://github.com/ZaxbyHub/opencode-swarm/commit/4dd642763866feaeb1af7955822c7fe2ba1a5668))
* **pr-workflow:** shell-faithful tokenizer for the commit message-file checks ([#3315](https://github.com/ZaxbyHub/opencode-swarm/issues/3315) review round 2) ([3f3cd65](https://github.com/ZaxbyHub/opencode-swarm/commit/3f3cd656145fa8abace9de9b1a10ffbad6237ec8))
* **skills:** close the three pre-existing frontmatter items deferred from PR [#3387](https://github.com/ZaxbyHub/opencode-swarm/issues/3387) ([382a21e](https://github.com/ZaxbyHub/opencode-swarm/commit/382a21ef7f2a1f6a0df8558d19cbb0765d8a3991))
* **skills:** quote-strip base parity and claim corrections (PR [#3392](https://github.com/ZaxbyHub/opencode-swarm/issues/3392) follow-up review) ([6cb4e42](https://github.com/ZaxbyHub/opencode-swarm/commit/6cb4e421d405d864b475bad4c7e7c1944f85911b))

## [7.199.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.199.0...v7.199.1) (2026-10-18)


### Bug Fixes

* **guardrails:** allow file authority within linked git worktrees ([757518d](https://github.com/ZaxbyHub/opencode-swarm/commit/757518dfe664313b5a4cd6d3c9e2e32a5fb31926))
* **guardrails:** canonicalize 8.3 short-name paths in worktree containment (windows CI) ([473df7e](https://github.com/ZaxbyHub/opencode-swarm/commit/473df7e077e702ed5d6bef88d10ae2e75543b4c3))
* **guardrails:** canonicalize not-yet-existing write targets via existing ancestor (windows CI) ([6216a59](https://github.com/ZaxbyHub/opencode-swarm/commit/6216a598692aadf644f8472c6438e59217feacff))
* **workflow:** admit the audited repair from the retry-escalation user_escalation wedge ([#3389](https://github.com/ZaxbyHub/opencode-swarm/issues/3389)) ([2a96e9a](https://github.com/ZaxbyHub/opencode-swarm/commit/2a96e9a7f65f49f5193d7be8746c36884f7b40fb))
* **workflow:** close the [#3390](https://github.com/ZaxbyHub/opencode-swarm/issues/3390) review round — honest remediation text, discriminating pins, plan-status precondition ([0f05bef](https://github.com/ZaxbyHub/opencode-swarm/commit/0f05bef19015e48db0fa88e6a6222e830c7221f9))

## [7.199.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.198.2...v7.199.0) (2026-10-18)


### Features

* **delegation-gate:** add configurable acceptance criteria auto-injection ([471b487](https://github.com/ZaxbyHub/opencode-swarm/commit/471b487ff3f0aa50080be08056733680c0f70297))


### Bug Fixes

* **agents:** preserve native-agent session identity across the swarm plugin ([#3320](https://github.com/ZaxbyHub/opencode-swarm/issues/3320)) ([93a27eb](https://github.com/ZaxbyHub/opencode-swarm/commit/93a27ebe2d1c263492626f5bc5b7ae8c7d6dc4db))
* **agents:** resolve swarm-pr-review findings on native-agent identity ([#3320](https://github.com/ZaxbyHub/opencode-swarm/issues/3320)) ([5bcb518](https://github.com/ZaxbyHub/opencode-swarm/commit/5bcb51874a59926a938ec0332e41e25e5892c7bc))
* **delegation-gate:** harden acceptance auto-injection and wire its config key ([f979c6a](https://github.com/ZaxbyHub/opencode-swarm/commit/f979c6a0dc1d24ff6e5622f1b1d37c4f405535cf))
* **guardrails:** keep control state protected for agents admitted by authority.enabled=false ([0770f87](https://github.com/ZaxbyHub/opencode-swarm/commit/0770f879c8f4419420c8e983d260025fe9a9b216))
* **guardrails:** stop denying unclassified agents as unknown when authority is disabled ([b06dab0](https://github.com/ZaxbyHub/opencode-swarm/commit/b06dab0f94f1ceae58df7e3cfbacc33aff298d35))
* **host/v2:** address review feedback on host-agent preservation ([d00c36c](https://github.com/ZaxbyHub/opencode-swarm/commit/d00c36c6fd2bf879707322d687a873a9c5d0313e))
* **host/v2:** preserve host-provided agent across tool hooks and Task handoffs ([8795e0f](https://github.com/ZaxbyHub/opencode-swarm/commit/8795e0f6b44367f161919df6d49bbb3e72f52199))
* **host/v2:** preserve host-provided agent across tool hooks and Task handoffs ([dd7c5d5](https://github.com/ZaxbyHub/opencode-swarm/commit/dd7c5d56444a857400d2438b9f0b47cb8d02175c))
* **pr-review:** align the eventless resource-candidate recordedAt fallback with the sibling tie-break (Copilot finding 2 on [#3388](https://github.com/ZaxbyHub/opencode-swarm/issues/3388)) ([0e53a9f](https://github.com/ZaxbyHub/opencode-swarm/commit/0e53a9f9e39c37da3aca683f93ca815d49394f49))
* **pr-review:** bounded quarantine ids, parser-derived prompt guard, documented replay semantics ([#3334](https://github.com/ZaxbyHub/opencode-swarm/issues/3334) [#3335](https://github.com/ZaxbyHub/opencode-swarm/issues/3335) [#3336](https://github.com/ZaxbyHub/opencode-swarm/issues/3336)) ([a2958fc](https://github.com/ZaxbyHub/opencode-swarm/commit/a2958fc33a2202ddfc0adb5f63693e2f1abe5f6c))
* **pr-review:** resolve Copilot review findings on [#3388](https://github.com/ZaxbyHub/opencode-swarm/issues/3388) (misleading local name, safe-detail typo) ([e87e97e](https://github.com/ZaxbyHub/opencode-swarm/commit/e87e97eba3702d7b3d94cb0dd9ed5e1e5f50729b))
* **pr-review:** resolve swarm-pr-review findings on PR [#3375](https://github.com/ZaxbyHub/opencode-swarm/issues/3375) ([3cb0a03](https://github.com/ZaxbyHub/opencode-swarm/commit/3cb0a0314a71cb72e1a506806bb4ee8f8e1304b9))
* **pr-review:** typed terminal classes and typed-dead N-of-M settlement ([#3311](https://github.com/ZaxbyHub/opencode-swarm/issues/3311)) ([e0c52bc](https://github.com/ZaxbyHub/opencode-swarm/commit/e0c52bcbcea928df5561bf1be2433b19aaf0271d))
* **pr-review:** typed terminal classes and typed-dead N-of-M settlement ([#3311](https://github.com/ZaxbyHub/opencode-swarm/issues/3311)) ([4627bb2](https://github.com/ZaxbyHub/opencode-swarm/commit/4627bb2190d7a4cbcb222214be29f5f07aa6c46a))
* **skills:** close PR [#3387](https://github.com/ZaxbyHub/opencode-swarm/issues/3387) review findings — reviser rewrite safety, reader valid-YAML forms, stamp writer/reader convergence ([3fd53ea](https://github.com/ZaxbyHub/opencode-swarm/commit/3fd53ea40e411900acce49d6376e921566c2a9d0))
* **skills:** harden frontmatter shape handling and enforce generated-tree spec conformance (issues [#3215](https://github.com/ZaxbyHub/opencode-swarm/issues/3215), [#3216](https://github.com/ZaxbyHub/opencode-swarm/issues/3216), [#3217](https://github.com/ZaxbyHub/opencode-swarm/issues/3217)) ([fd8532c](https://github.com/ZaxbyHub/opencode-swarm/commit/fd8532c3306c0627ed34a01f015b1453ff1b02f7))
* **skills:** harden frontmatter shape handling and enforce generated-tree spec conformance (issues [#3215](https://github.com/ZaxbyHub/opencode-swarm/issues/3215), [#3216](https://github.com/ZaxbyHub/opencode-swarm/issues/3216), [#3217](https://github.com/ZaxbyHub/opencode-swarm/issues/3217)) ([ef09b45](https://github.com/ZaxbyHub/opencode-swarm/commit/ef09b45575fc2e602633cd91bc62d0e85b9c4cb6))

## [7.198.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.198.1...v7.198.2) (2026-10-17)


### Performance Improvements

* **host/v2:** run v2 registrations concurrently under a bounded registration stage ([1dadb24](https://github.com/ZaxbyHub/opencode-swarm/commit/1dadb24043b37299e6b1d5772d4458080e9510eb))

## [7.198.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.198.0...v7.198.1) (2026-10-16)


### Bug Fixes

* **guard:** key shell-tool Windows grammar on platform; test semicolon boundary ([#3323](https://github.com/ZaxbyHub/opencode-swarm/issues/3323)) ([eae72e6](https://github.com/ZaxbyHub/opencode-swarm/commit/eae72e6958264468c315c439e421007669713196))
* **guard:** key shell-tool Windows grammar on platform; treat ; as &gt;& descriptor boundary ([#3323](https://github.com/ZaxbyHub/opencode-swarm/issues/3323)) ([12a3839](https://github.com/ZaxbyHub/opencode-swarm/commit/12a3839b37865786faf352485732e7359385e8d3))

## [7.198.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.197.3...v7.198.0) (2026-10-16)


### Features

* **sdd:** support declarative spec provider via SWARM_SDD_SOURCE and config ([82a46f5](https://github.com/ZaxbyHub/opencode-swarm/commit/82a46f5aca49e3d7982ac21a5a2e70336ce07d15))
* **sdd:** support declarative spec provider via SWARM_SDD_SOURCE and config ([c099801](https://github.com/ZaxbyHub/opencode-swarm/commit/c0998018dc5f23429528fa06e1c4ca9fb9f22526))


### Bug Fixes

* **agents:** derive task-route swarm id by length delta so underscore agents keep fallback ([ffd6004](https://github.com/ZaxbyHub/opencode-swarm/commit/ffd60048843d2d70fe673c84c21ce1bb85c21482))
* **agents:** derive task-route swarm id by length delta so underscore agents keep fallback (closes [#2960](https://github.com/ZaxbyHub/opencode-swarm/issues/2960)) ([b4d874d](https://github.com/ZaxbyHub/opencode-swarm/commit/b4d874d2b5244ea963b66b57da9512999d4da59d))
* **agents:** fall to the default swarm when the sliced swarm id is schema-invalid ([ddf13a3](https://github.com/ZaxbyHub/opencode-swarm/commit/ddf13a328728fed0c9b8400beabf8e1bf3f48c73))
* **agents:** guard the swarm-id derivation so only a real &lt;swarmId&gt;_&lt;role&gt; prefix is sliced ([af10024](https://github.com/ZaxbyHub/opencode-swarm/commit/af100240b298573e1d953881f00910b1bcb59b13))
* **ci:** newline-safe fragment-gate transports, one-listing integrity, job bounds ([af48584](https://github.com/ZaxbyHub/opencode-swarm/commit/af48584b7ec44860c059b478c5b47c8acb576719))
* **pr-review:** keep critic arity mention inside its guard window ([#3310](https://github.com/ZaxbyHub/opencode-swarm/issues/3310)) ([14e46b7](https://github.com/ZaxbyHub/opencode-swarm/commit/14e46b70cbc53f5541c06b90a9bc7fa49bd3c34a))
* **pr-review:** re-pin the council lane contract in the council dispatch suite ([904e8b6](https://github.com/ZaxbyHub/opencode-swarm/commit/904e8b6951538d0e48b4da6eb3c30fab35dc40ea))
* **pr-review:** resolve swarm-pr-review findings on PR [#3329](https://github.com/ZaxbyHub/opencode-swarm/issues/3329) ([6292746](https://github.com/ZaxbyHub/opencode-swarm/commit/6292746f0705fa7e599e2133cd21bda0e8cb3bc8))
* **pr-review:** stop reviewer/critic lanes voiding themselves ([#3310](https://github.com/ZaxbyHub/opencode-swarm/issues/3310)) ([a5f36ca](https://github.com/ZaxbyHub/opencode-swarm/commit/a5f36cad6d71e18d710c1ace74de98ff4727eee6))
* **pr-review:** stop reviewer/critic lanes voiding themselves ([#3310](https://github.com/ZaxbyHub/opencode-swarm/issues/3310)) ([20e2d16](https://github.com/ZaxbyHub/opencode-swarm/commit/20e2d1624acf6467542b823d51dc5b23e6e17d98))
* **sandbox:** add recursive cleanup and ro-bind tempRoot to bubblewrap probe ([1977394](https://github.com/ZaxbyHub/opencode-swarm/commit/1977394f3b12efce9f6cafee0edd3edc360e931c))
* **sandbox:** add recursive temp cleanup and ro-bind tempRoot to bubblewrap probe ([29722d2](https://github.com/ZaxbyHub/opencode-swarm/commit/29722d22b495e8a7c42d266c9524704af4a394b3))
* **sdd:** wire declarative SDD source selection end to end ([6a02a6b](https://github.com/ZaxbyHub/opencode-swarm/commit/6a02a6b61f4ec32a91f20279e7a16aeba8e1199f))
* **test:** repair mangled regex literal in the explorer-format council case ([#3310](https://github.com/ZaxbyHub/opencode-swarm/issues/3310)) ([ea54fb2](https://github.com/ZaxbyHub/opencode-swarm/commit/ea54fb2b6e2544b13675d219c0424f5a3bd1165e))

## [7.197.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.197.2...v7.197.3) (2026-10-15)


### Bug Fixes

* **ci:** close PR [#3276](https://github.com/ZaxbyHub/opencode-swarm/issues/3276) review findings on the fragment gates ([d983f3f](https://github.com/ZaxbyHub/opencode-swarm/commit/d983f3feffe5baa6f13c3d8039c65d4b1cf92a96))
* **ci:** one shared fragment path-class table consumed by every gate ([c5553f5](https://github.com/ZaxbyHub/opencode-swarm/commit/c5553f5e7499609dd16c87498c34333db608c5a2))
* **ci:** one shared fragment path-class table consumed by every gate ([#2955](https://github.com/ZaxbyHub/opencode-swarm/issues/2955)) ([c388294](https://github.com/ZaxbyHub/opencode-swarm/commit/c38829408a87da269c7747430e0521418ac6deda))
* **pr-review:** census admission-sink definitions per plan-critic round 5 ([#2908](https://github.com/ZaxbyHub/opencode-swarm/issues/2908)) ([51e308e](https://github.com/ZaxbyHub/opencode-swarm/commit/51e308eb5e524ed1d30c2c3a21cc017898427b79))
* **pr-review:** make the census ratchet actually guard (PR [#3284](https://github.com/ZaxbyHub/opencode-swarm/issues/3284) review) ([de5a1fa](https://github.com/ZaxbyHub/opencode-swarm/commit/de5a1fa41aa7912fe2e266c3775dfb85ad73b454))
* **pr-review:** resolve implementation-review findings F1+F2 ([#2908](https://github.com/ZaxbyHub/opencode-swarm/issues/2908)) ([bfc2ead](https://github.com/ZaxbyHub/opencode-swarm/commit/bfc2ead5c61158c0c460febf99f0c82294af5378))
* **tests:** harden settlement property tests and correct 2908 docs ([#3284](https://github.com/ZaxbyHub/opencode-swarm/issues/3284)) ([c9e59ca](https://github.com/ZaxbyHub/opencode-swarm/commit/c9e59ca94b55b553f17e0fbb38f52e705521a07f))
* **tests:** make delegation capture scrub reproducible and self-consistent ([#3284](https://github.com/ZaxbyHub/opencode-swarm/issues/3284)) ([b4958bf](https://github.com/ZaxbyHub/opencode-swarm/commit/b4958bfcef149f6eae57338b408a8ae8d32b8969))


### Reverts

* **deps:** move the fast-check devDependency declaration to the bot channel ([#2908](https://github.com/ZaxbyHub/opencode-swarm/issues/2908)) ([303eb6f](https://github.com/ZaxbyHub/opencode-swarm/commit/303eb6f02b470526ef4756bce86a6238d4f52aaf))

## [7.197.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.197.1...v7.197.2) (2026-10-15)


### Bug Fixes

* **ci:** cleanup-release-fragments timeout covers its wait budgets + a workflow timeout lint ([#2952](https://github.com/ZaxbyHub/opencode-swarm/issues/2952)) ([5d9912a](https://github.com/ZaxbyHub/opencode-swarm/commit/5d9912a7552a7318e276ee20556775443049a8f7))
* **ci:** close the fail-open parser shapes in the workflow-timeout lint ([#2952](https://github.com/ZaxbyHub/opencode-swarm/issues/2952) review) ([59997ed](https://github.com/ZaxbyHub/opencode-swarm/commit/59997ed5566512f7f71b4ed4a857b3df21e5e9f7))
* **ci:** harden the [#3248](https://github.com/ZaxbyHub/opencode-swarm/issues/3248) cohort per the PR [#3254](https://github.com/ZaxbyHub/opencode-swarm/issues/3254) swarm review ([10774d1](https://github.com/ZaxbyHub/opencode-swarm/commit/10774d145b10e951649352652795c2fd80bfc585))
* **ci:** resolve the 2026-10 flaky-test cohort ([#3248](https://github.com/ZaxbyHub/opencode-swarm/issues/3248)) ([79d97dd](https://github.com/ZaxbyHub/opencode-swarm/commit/79d97ddabf1d8b0ad9eec447b7545ff5f2f0841b))
* **ci:** resolve the 2026-10 flaky-test cohort ([#3248](https://github.com/ZaxbyHub/opencode-swarm/issues/3248)) ([3bffa02](https://github.com/ZaxbyHub/opencode-swarm/commit/3bffa0295c2ef5fe4a1c99b2f4470569e0918efd))

## [7.197.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.197.0...v7.197.1) (2026-10-14)


### Bug Fixes

* **pr-review:** harden the observability append path per PR [#3226](https://github.com/ZaxbyHub/opencode-swarm/issues/3226) review ([0873150](https://github.com/ZaxbyHub/opencode-swarm/commit/0873150647104ab5c7860933dd54d4f62a16eea1))
* **pr-review:** journal and advisory writes no longer advance the durable gate revision ([5a869a1](https://github.com/ZaxbyHub/opencode-swarm/commit/5a869a1f46086aed2071470c393ae9ef95489685))

## [7.197.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.196.0...v7.197.0) (2026-10-13)


### Features

* **skills:** align shipped skills with the Agent Skills specification (issue [#2907](https://github.com/ZaxbyHub/opencode-swarm/issues/2907)) ([e000387](https://github.com/ZaxbyHub/opencode-swarm/commit/e000387465dbc27885d6cb54a1c4abd53cf053ba))


### Bug Fixes

* **skills:** close the 17 verified PR [#3207](https://github.com/ZaxbyHub/opencode-swarm/issues/3207) review findings ([bd36028](https://github.com/ZaxbyHub/opencode-swarm/commit/bd360288a65c300a7058782ecd4c37f40ba1f796))

## [7.196.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.195.0...v7.196.0) (2026-10-13)


### Features

* **host/v2:** dispatch /swarm commands natively on OpenCode 2 ([#3169](https://github.com/ZaxbyHub/opencode-swarm/issues/3169) phase 4) ([6c59661](https://github.com/ZaxbyHub/opencode-swarm/commit/6c596613b6fa43206a4ba020e721382f17a3686e))


### Bug Fixes

* **sbom:** truthful lockfile parsers with exact-set fixture matrix ([#2956](https://github.com/ZaxbyHub/opencode-swarm/issues/2956)) ([a94fc4d](https://github.com/ZaxbyHub/opencode-swarm/commit/a94fc4def15754055ec261b7fd0236b70b4a4c89))

## [7.195.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.194.0...v7.195.0) (2026-10-13)


### Features

* **pr-review:** counterbalanced reviewer passes with per-finding order agreement (issue [#2906](https://github.com/ZaxbyHub/opencode-swarm/issues/2906)) ([dfc7554](https://github.com/ZaxbyHub/opencode-swarm/commit/dfc75543a9951e6ad3791c016a727d902da3ef65))
* **pr-review:** counterbalanced reviewer passes with per-finding order agreement (issue [#2906](https://github.com/ZaxbyHub/opencode-swarm/issues/2906)) ([5684600](https://github.com/ZaxbyHub/opencode-swarm/commit/56846004a8386ff80e77c84f5d7747faa301719f))


### Bug Fixes

* **ci:** make the local workflow hash line-ending independent ([9c4f174](https://github.com/ZaxbyHub/opencode-swarm/commit/9c4f174f24e87ed88dfbbe6e02ec636c3ba44ec0))
* **ci:** make the local workflow hash line-ending independent ([8b497e6](https://github.com/ZaxbyHub/opencode-swarm/commit/8b497e61ff8f085b5e300d347360d3ac94859f39))
* **host/v2:** harden the eager lane create and correct the review claims ([#3193](https://github.com/ZaxbyHub/opencode-swarm/issues/3193)) ([3901d7d](https://github.com/ZaxbyHub/opencode-swarm/commit/3901d7d6ff580de5c4b182b95e06b624497c5337)), closes [#3169](https://github.com/ZaxbyHub/opencode-swarm/issues/3169)
* **host/v2:** place worktree lane sessions eagerly and parentless ([#3169](https://github.com/ZaxbyHub/opencode-swarm/issues/3169) phase 3) ([bd99a74](https://github.com/ZaxbyHub/opencode-swarm/commit/bd99a7495a566a4b22781b9d2608c8f413bb5a99))
* **host/v2:** place worktree lane sessions eagerly and parentless ([#3169](https://github.com/ZaxbyHub/opencode-swarm/issues/3169) phase 3) ([c0dc2aa](https://github.com/ZaxbyHub/opencode-swarm/commit/c0dc2aa7de467abcb2f7578e829214a49b10ef56))
* **pr-review:** close review findings — prompt budget, stale pins, journal bounds, claim accuracy ([b01ed36](https://github.com/ZaxbyHub/opencode-swarm/commit/b01ed360a586a8b78aa0f373685f024495aacf99))
* **pr-review:** close review round 1 — journal the boundary contract arms, honest fail-open shapes ([814c3fc](https://github.com/ZaxbyHub/opencode-swarm/commit/814c3fc3379aa4790bb20782db12309accf17ff9))
* **pr-review:** fail closed on an omitted order-agreement label (review F-01) and keep order-unstable flips visible when the final status is DISPROVED (review F-02) ([86b9009](https://github.com/ZaxbyHub/opencode-swarm/commit/86b9009e590daf667dfd5b50c478804f34f166ab))
* **pr-review:** give the [#2906](https://github.com/ZaxbyHub/opencode-swarm/issues/2906) receipt and unstable-id fields real readers, and document the deviations (review LOWs) ([83e2e78](https://github.com/ZaxbyHub/opencode-swarm/commit/83e2e78772b287f947cbea8ed013a6a3f96ff89f))
* **pr-review:** stop the capacity prune from wedging parity and erasing order-agreement evidence (review F-03, F-04) ([d9ca00f](https://github.com/ZaxbyHub/opencode-swarm/commit/d9ca00ff1e17352fce036b6a0e4aa55eef1cb389))
* **pr-review:** verdict-lane rejections carry predicates, a durable journal, and the settlement contract ([4846498](https://github.com/ZaxbyHub/opencode-swarm/commit/4846498ba5bd1f3840b89bbc530f0e84a5ca1d55))
* **pr-review:** verdict-lane rejections carry predicates, a durable journal, and the settlement contract ([fff8cae](https://github.com/ZaxbyHub/opencode-swarm/commit/fff8cae117a6f261cf5ebd4223a613f3013b15a1))

## [7.194.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.193.0...v7.194.0) (2026-10-11)


### Features

* **pr-review:** enrich the status projection and close the review findings ([f77ecde](https://github.com/ZaxbyHub/opencode-swarm/commit/f77ecde801673c4132ec4d3144d95ed1a927ca3a)), closes [#3095](https://github.com/ZaxbyHub/opencode-swarm/issues/3095)
* **tools:** pr_workflow_status exposes PR-review boundaries, lane coverage, and the candidate inventory ([8baff96](https://github.com/ZaxbyHub/opencode-swarm/commit/8baff96d3c1b3d229c2069f26dd9976f767691c3))
* **tools:** pr_workflow_status exposes PR-review boundaries, lane coverage, and the candidate inventory ([#3095](https://github.com/ZaxbyHub/opencode-swarm/issues/3095)) ([86f1690](https://github.com/ZaxbyHub/opencode-swarm/commit/86f1690103377846c097d43588af97d390e7e15e))
* **v2:** session client shim bridges Epic's review dispatch on OpenCode 2 ([#3169](https://github.com/ZaxbyHub/opencode-swarm/issues/3169) Phase 2) ([c7783f9](https://github.com/ZaxbyHub/opencode-swarm/commit/c7783f9fbde81053d25122f9593fbac9045fe411))


### Bug Fixes

* **host/v2:** close PR [#3186](https://github.com/ZaxbyHub/opencode-swarm/issues/3186) review must-fixes (re-prompt orphan, get envelope, stale Epic-v2 docs) ([b8b2a6c](https://github.com/ZaxbyHub/opencode-swarm/commit/b8b2a6c76614b64d0fe760e30c55b1c3cd1bd320))
* **registry:** bump remaining 5779-&gt;5786 continuation anchors in background-delegations-fallback row ([#3095](https://github.com/ZaxbyHub/opencode-swarm/issues/3095) review) ([b7cd349](https://github.com/ZaxbyHub/opencode-swarm/commit/b7cd34952c3384c6cc310a90e4b029203e5bc35d))
* **registry:** repair pending-delegations citation anchors at source; revert baseline re-pin ([#3095](https://github.com/ZaxbyHub/opencode-swarm/issues/3095)) ([b17110c](https://github.com/ZaxbyHub/opencode-swarm/commit/b17110c92ad3400f75fd43e3035662e2b64be3fd))

## [7.193.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.192.4...v7.193.0) (2026-10-11)


### Features

* **hooks:** shared gate-aware injection policy for session-state channels ([#3100](https://github.com/ZaxbyHub/opencode-swarm/issues/3100)) ([2f25603](https://github.com/ZaxbyHub/opencode-swarm/commit/2f25603078e998e6b57d4cd51d345f49b9b6e993))
* **host/v2:** map subagent tool identity for OpenCode 2; vendor 2.0.26 types; epic human-only ([#3169](https://github.com/ZaxbyHub/opencode-swarm/issues/3169) Phase 1) ([a69d1a9](https://github.com/ZaxbyHub/opencode-swarm/commit/a69d1a91fd44bd686e2e459a95726820c1972663))
* **pr-review:** N-of-M truthful verdict settlement for liveness-dead verdict lanes ([#3101](https://github.com/ZaxbyHub/opencode-swarm/issues/3101)) ([4ef76b6](https://github.com/ZaxbyHub/opencode-swarm/commit/4ef76b6632a351bfc10a337be7fdc7157c42c924))


### Bug Fixes

* **pr-review:** close swarm-review findings on N-of-M verdict settlement ([65ffb8f](https://github.com/ZaxbyHub/opencode-swarm/commit/65ffb8fc9712e9159aaa93cc3d3b678c3a7fa6ca))
* **review:** address PR [#3181](https://github.com/ZaxbyHub/opencode-swarm/issues/3181) swarm-pr-review findings ([31e5171](https://github.com/ZaxbyHub/opencode-swarm/commit/31e5171951d050cde31c3d0cd53da8c23f6e0104))
* **v2:** close PR review feedback FB-001..FB-011 ([#3169](https://github.com/ZaxbyHub/opencode-swarm/issues/3169)) ([477a28e](https://github.com/ZaxbyHub/opencode-swarm/commit/477a28eb2368d27bf8bf39218c4b887a4a57829d))

## [7.192.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.192.3...v7.192.4) (2026-10-09)


### Bug Fixes

* **guardrails:** classify shell commands by executor context, not by tool ([87f6b73](https://github.com/ZaxbyHub/opencode-swarm/commit/87f6b7346d5262039363536e7a87a2b7ba5924d9))
* treat a reply the host ended early (finish length / content-filter) as a provider error ([944699a](https://github.com/ZaxbyHub/opencode-swarm/commit/944699a25898147f1af8029b2cd9bb2c94e5f879))
* treat a reply the host ended early (finish length / content-filter) as a provider error ([10a6316](https://github.com/ZaxbyHub/opencode-swarm/commit/10a6316058a3bb3f7e36a0047ac3d18e66f07f0e))

## [7.192.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.192.2...v7.192.3) (2026-10-09)


### Bug Fixes

* fail Lean lanes on provider errors; harden script and test-gate guards ([e8154cf](https://github.com/ZaxbyHub/opencode-swarm/commit/e8154cf0775a57301b9505f0aaa813197c4e441c))

## [7.192.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.192.1...v7.192.2) (2026-10-09)


### Bug Fixes

* address the adversarial re-review of the [#3146](https://github.com/ZaxbyHub/opencode-swarm/issues/3146) round-1 fixes ([94ff6a5](https://github.com/ZaxbyHub/opencode-swarm/commit/94ff6a543df4d6f989886d0234d646db5b192baf))
* **epic:** retry the phase review with bash for a statusless ProviderAuthError ([c58afc1](https://github.com/ZaxbyHub/opencode-swarm/commit/c58afc17bce7321bcdbefe165c7bf1926036f9d1))
* **failures:** never fall back to raw provider text in readProviderMessageError ([ed459e0](https://github.com/ZaxbyHub/opencode-swarm/commit/ed459e034a2d7b4dd2cd03d2cee45b4d582d42e9))
* **guardrails:** credit no task when the plan cannot be read during parallel Stage A attribution ([a2378d8](https://github.com/ZaxbyHub/opencode-swarm/commit/a2378d86b2ecc0f4b8d44c7b1439f0166073224a))
* **hooks:** suppress plan-cursor and parallel pre-check injection under active PR_REVIEW gates ([#3093](https://github.com/ZaxbyHub/opencode-swarm/issues/3093)) ([567e232](https://github.com/ZaxbyHub/opencode-swarm/commit/567e2325bb4a8e008454712e510bd7fa78403428))
* **hooks:** suppress plan-cursor and parallel pre-check injection under active PR_REVIEW gates ([#3093](https://github.com/ZaxbyHub/opencode-swarm/issues/3093)) ([733836f](https://github.com/ZaxbyHub/opencode-swarm/commit/733836fecaeddc97f2f3e54cefbd4123527b757a))
* **phase-complete:** report an unreadable participation store instead of skipping the receipt rebind ([e72950c](https://github.com/ZaxbyHub/opencode-swarm/commit/e72950ccaba9ca2d38f4da1b6e62c8142ae186ca))
* **runtime:** close plugin bugs found in live runs and tests that damage the developer machine ([6750081](https://github.com/ZaxbyHub/opencode-swarm/commit/6750081d4110c6cfa32ed0917968d5be16e1bbba))
* **sandbox:** run the bwrap namespace smoke probe in the temp directory ([264065b](https://github.com/ZaxbyHub/opencode-swarm/commit/264065b6f8fee95e1e728fa5024954e2c9c112b5))
* stop enumerating Stage B exceptions in the Turbo guidance ([a9c571b](https://github.com/ZaxbyHub/opencode-swarm/commit/a9c571b3595597f3bc0f99eff74a5b85b5dc4067))

## [7.192.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.192.0...v7.192.1) (2026-10-08)


### Bug Fixes

* **pr-review:** close swarm-pr-review findings on receipt-settled coverage ([e4d7b83](https://github.com/ZaxbyHub/opencode-swarm/commit/e4d7b83ed4bfdc8047e75147e6d5788e01e270d6))
* **pr-review:** credit receipt-settled family coverage in trigger eval ([3b10baf](https://github.com/ZaxbyHub/opencode-swarm/commit/3b10baf82b30ce5ac4463390c5c0e7b9eb5cc2b4))
* **pr-review:** credit receipt-settled family coverage in trigger eval, closes [#3094](https://github.com/ZaxbyHub/opencode-swarm/issues/3094) ([8abc2bf](https://github.com/ZaxbyHub/opencode-swarm/commit/8abc2bfb747843d2834dc105f04c21c6667d1dd3))
* **pr-review:** normalize coverage_degradations in replay comparison; schema-derived G6 guard ([6552239](https://github.com/ZaxbyHub/opencode-swarm/commit/6552239da80fefe1c8cd3af246c71513d586ca74))

## [7.192.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.191.4...v7.192.0) (2026-10-08)


### Features

* **pr-review:** post-abort partial-results export bound to receipt-authenticated findings ([05caa3d](https://github.com/ZaxbyHub/opencode-swarm/commit/05caa3df969d7a0d10ed492a599dadff5c34721c))


### Bug Fixes

* **pr-review:** close fb-review MAJORs 1-3 (NONE-severity dismissal, truncation field, refusal-arm tests) ([a68c309](https://github.com/ZaxbyHub/opencode-swarm/commit/a68c309f7b957e6fe41cf97621232ab009057fc9))
* **pr-review:** resolve pr3140 review findings (PRR-001..025) ([343c536](https://github.com/ZaxbyHub/opencode-swarm/commit/343c5360f802d81cfeefdeba98fe6c9a2ac75f64))

## [7.191.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.191.3...v7.191.4) (2026-10-07)


### Bug Fixes

* **secretscan:** close [#3128](https://github.com/ZaxbyHub/opencode-swarm/issues/3128) review findings — degenerate merge-base guard, counter cross-checks, decoder hardening ([dfda44e](https://github.com/ZaxbyHub/opencode-swarm/commit/dfda44e9b3426e721ea077ee08bd5ca8831cee03))
* **secretscan:** close reviewer round-3 gate findings ([0d9a48f](https://github.com/ZaxbyHub/opencode-swarm/commit/0d9a48ffe3131edce5dec974e20baab0639b5040))
* **tools:** diff-scope the pre_check_batch secretscan gate, closes [#3092](https://github.com/ZaxbyHub/opencode-swarm/issues/3092) ([624cb60](https://github.com/ZaxbyHub/opencode-swarm/commit/624cb60c84211549037e382a61f73fa59171b563))

## [7.191.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.191.2...v7.191.3) (2026-10-07)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2867](https://github.com/ZaxbyHub/opencode-swarm/issues/2867)) ([1a5cb5b](https://github.com/ZaxbyHub/opencode-swarm/commit/1a5cb5bab756d46914088b00cf4860cd4d0642d9))

## [7.191.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.191.1...v7.191.2) (2026-10-07)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2826](https://github.com/ZaxbyHub/opencode-swarm/issues/2826)) ([d531c67](https://github.com/ZaxbyHub/opencode-swarm/commit/d531c675d739236c8840e3111823c173fd425c90))

## [7.191.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.191.0...v7.191.1) (2026-10-07)


### Bug Fixes

* **sandbox:** correct the realpath-fallback comment's reachability claim ([#3059](https://github.com/ZaxbyHub/opencode-swarm/issues/3059) review) ([b615d32](https://github.com/ZaxbyHub/opencode-swarm/commit/b615d32f1e6de3860ab89b85f30d41548fa96bfd))
* **sandbox:** mount the workspace read-only in the Linux sandbox and refuse a nested bwrap ([75930e6](https://github.com/ZaxbyHub/opencode-swarm/commit/75930e62d95841353d4534d245b819b5a9c8e22e))

## [7.191.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.190.1...v7.191.0) (2026-10-07)


### Features

* **pr-review:** controller-mediated, head-bound PR review submission tool ([7dc508c](https://github.com/ZaxbyHub/opencode-swarm/commit/7dc508c619c8359654cdc297443a18009f89d105))
* **pr-review:** controller-mediated, head-bound PR review submission tool ([#3096](https://github.com/ZaxbyHub/opencode-swarm/issues/3096)) ([2fd76f8](https://github.com/ZaxbyHub/opencode-swarm/commit/2fd76f8a648034254e596e6eacfdf79682e1c208))
* **secretscan:** add ignored_files counter and a distinct all-ignored gate reason (3107 review round 2) ([8ff2fe6](https://github.com/ZaxbyHub/opencode-swarm/commit/8ff2fe6333f8437641398f49b2d6523f7ad8f1aa))


### Bug Fixes

* **ci:** hash merged workflow tree in required-check evidence ([122f234](https://github.com/ZaxbyHub/opencode-swarm/commit/122f234bb013b8beeb441e82ba26870a4882ebea))
* **ci:** rebuild required-check evidence from main and refresh local workflow hashes ([19a0506](https://github.com/ZaxbyHub/opencode-swarm/commit/19a05061c55b6c3860137ffbecee73b48cfaa91d))
* **ci:** rebuild required-check evidence from main and refresh local workflow hashes ([500d9f5](https://github.com/ZaxbyHub/opencode-swarm/commit/500d9f554476ab6091f104bde5167d37a569e112))
* **pr-review:** feedback round 2 — typed path refusals, non-CONFIRMED status markers, reviewer-required test arms ([1f5a4e0](https://github.com/ZaxbyHub/opencode-swarm/commit/1f5a4e0a823f23a372a70019962ab0e8de5f48e4))
* **pr-review:** fold the payload write target for the G2 evidence-class gate ([2fe51d9](https://github.com/ZaxbyHub/opencode-swarm/commit/2fe51d9a2b349927d8a4c0263265181a54515a71))
* **pr-review:** submit settled post_critic records only; harden submission ladder (PRR-001..015) ([0d12d11](https://github.com/ZaxbyHub/opencode-swarm/commit/0d12d113a761f986d223b855c90762beff07b349))
* **secretscan:** honor .secretscanignore on the explicit-files scan path ([2098829](https://github.com/ZaxbyHub/opencode-swarm/commit/20988297a7a448f21aa8e483f2baaf9170d5ed87))
* **secretscan:** honor .secretscanignore on the explicit-files scan path ([2746ab5](https://github.com/ZaxbyHub/opencode-swarm/commit/2746ab52726853279a338af6cd507dd131097b56))

## [7.190.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.190.0...v7.190.1) (2026-10-06)


### Bug Fixes

* **commands:** /swarm full-auto resume runs the same authorization preflight as on ([e562e56](https://github.com/ZaxbyHub/opencode-swarm/commit/e562e565a17f1aefda3ce0e5356440340b42306f))
* **review:** canonical tmpdir fixture, probe-preservation assertions, docs order + fragment accuracy ([60b7b7d](https://github.com/ZaxbyHub/opencode-swarm/commit/60b7b7d303c9e544c89a50581dd5106f71a4e7ba))
* **test-runner:** derive maven and gradle targets from resolved test files ([9db4a7d](https://github.com/ZaxbyHub/opencode-swarm/commit/9db4a7dc24588a1db24bb764d71022de409b37f9))
* **test-runner:** derive maven and gradle targets from resolved test files ([616994e](https://github.com/ZaxbyHub/opencode-swarm/commit/616994e7255275965cf9edfc102edcfcff37aae0))

## [7.190.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.189.0...v7.190.0) (2026-10-05)


### Features

* **doctor:** pin both inert-config-key arms via a collector DI seam ([#2957](https://github.com/ZaxbyHub/opencode-swarm/issues/2957)) ([16ca396](https://github.com/ZaxbyHub/opencode-swarm/commit/16ca39626d97c545f96de341fa5d91f73384c818))
* **epic:** epic mode v2 with plan-bound epics, gate-enforced waves, learning and plan shaping ([214c5cd](https://github.com/ZaxbyHub/opencode-swarm/commit/214c5cd304d301cead0892361f2783a70df37ea8))


### Bug Fixes

* **epic:** bind the phase review to the epic instance ([7b16040](https://github.com/ZaxbyHub/opencode-swarm/commit/7b16040e37354325964e8f8c8f1eb360822a66a5))
* **epic:** close the remaining teardown, dispatch, and gating gaps ([8f6b5ec](https://github.com/ZaxbyHub/opencode-swarm/commit/8f6b5ecd79dcebdbde10773a2188d3802cbbf30e))
* **epic:** refuse --abandon while a coder settlement is still live ([8d8875d](https://github.com/ZaxbyHub/opencode-swarm/commit/8d8875d2ccdda19e97706010ac4c2b342767ed53))
* **epic:** refuse a PR-feedback coder that overlaps a running wave ([6a7c4fc](https://github.com/ZaxbyHub/opencode-swarm/commit/6a7c4fc6f705ee152e2581ed6777679292bee339))
* **epic:** strip Epic tools before the gate grants them ([48ec42f](https://github.com/ZaxbyHub/opencode-swarm/commit/48ec42f9156d85f1d63524899c7fccb4769d1905))
* **guardrails:** a redirect into /dev/null is not a shell write target ([4e58888](https://github.com/ZaxbyHub/opencode-swarm/commit/4e588888d9126e677976b1ce1734db3c1293beea))
* **guardrails:** keep a temp-suffix mention out of the atomic-write ratchet's text scan ([c5caa88](https://github.com/ZaxbyHub/opencode-swarm/commit/c5caa88b995ffec2b92329074b9179347613c51e))

## [7.189.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.12...v7.189.0) (2026-10-05)


### Features

* **ci:** expiry-aware quarantine census, renewal-requires-issue policy, and weekly aging workflow ([#2905](https://github.com/ZaxbyHub/opencode-swarm/issues/2905)) ([377fcdc](https://github.com/ZaxbyHub/opencode-swarm/commit/377fcdcf13d44220d211ce4bb456ada70d8967d5))


### Bug Fixes

* **ci:** resolve swarm-pr-review findings on [#3067](https://github.com/ZaxbyHub/opencode-swarm/issues/3067) ([76da8b6](https://github.com/ZaxbyHub/opencode-swarm/commit/76da8b66104ad5e2f6147b491c411bcb418d311f))

## [7.188.12](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.11...v7.188.12) (2026-10-04)


### Bug Fixes

* **commands:** review-round corrections for harness/skill-opt config wiring ([8c5b7a3](https://github.com/ZaxbyHub/opencode-swarm/commit/8c5b7a3a42b778ed4accd34e08f46341da5be754))
* **commands:** wire ctx.config into harness-opt/skill-opt registry closures ([1c52e55](https://github.com/ZaxbyHub/opencode-swarm/commit/1c52e555f6ab7e5270b1f3a94e764b0db3321f74))

## [7.188.11](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.10...v7.188.11) (2026-10-04)


### Bug Fixes

* **turbo/lean:** unify integrated_diff_required default via DEFAULT_LEAN_TURBO_CONFIG ([#2954](https://github.com/ZaxbyHub/opencode-swarm/issues/2954)) ([a347d99](https://github.com/ZaxbyHub/opencode-swarm/commit/a347d994d5da4754043b795bf969277a877b3532))

## [7.188.10](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.9...v7.188.10) (2026-10-04)


### Bug Fixes

* **3050:** close swarm-pr-review findings from both review passes ([88c74ce](https://github.com/ZaxbyHub/opencode-swarm/commit/88c74ce677227ae67271be59b9d6f32e139d1ed7))
* **3050:** close two reviewer findings on the feedback round ([3fdd501](https://github.com/ZaxbyHub/opencode-swarm/commit/3fdd50187b0f0a45055be39a5a951b459c47d583))
* **lang,build-check:** route Composer wrappers through the contained launcher; surface spawnError ([#3050](https://github.com/ZaxbyHub/opencode-swarm/issues/3050)) ([3cbff55](https://github.com/ZaxbyHub/opencode-swarm/commit/3cbff55556180ebf81a4e220caa000328e6ecc79))

## [7.188.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.8...v7.188.9) (2026-10-03)


### Bug Fixes

* **test-runner:** spawn-error outcome, win32 gradle launcher, targets-only guard ([#3039](https://github.com/ZaxbyHub/opencode-swarm/issues/3039), [#3040](https://github.com/ZaxbyHub/opencode-swarm/issues/3040), [#3041](https://github.com/ZaxbyHub/opencode-swarm/issues/3041)) ([1061828](https://github.com/ZaxbyHub/opencode-swarm/commit/1061828a55f3adcbaedfa827958b9196809caecd))
* **workflow:** writer-side session-view refresh for blocked-start Stage A recovery ([#3043](https://github.com/ZaxbyHub/opencode-swarm/issues/3043)) ([24f611f](https://github.com/ZaxbyHub/opencode-swarm/commit/24f611f098df528799e93bded8b370b5ec90c70c))

## [7.188.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.7...v7.188.8) (2026-10-03)


### Bug Fixes

* **knowledge:** authorize dispatched-child knowledge_receipt filing via dispatch lineage ([7ef36ea](https://github.com/ZaxbyHub/opencode-swarm/commit/7ef36ea9ed22ebba6d9c289b067497e0be7deeb4))
* **knowledge:** close swarm-pr-review findings on [#3036](https://github.com/ZaxbyHub/opencode-swarm/issues/3036) — lineage sweep clear, sanitization, test pins ([a6794d5](https://github.com/ZaxbyHub/opencode-swarm/commit/a6794d5777aaa1e7cac31f2389a9e219c1314205))

## [7.188.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.6...v7.188.7) (2026-10-03)


### Bug Fixes

* **config:** close reviewer round-2 findings on the ratchet fix round ([#2904](https://github.com/ZaxbyHub/opencode-swarm/issues/2904)) ([18832bb](https://github.com/ZaxbyHub/opencode-swarm/commit/18832bb5156cea58343dd00118c6dcfc0c565c56))
* **config:** close swarm-pr-review findings F-001..F-004 on the config-consumption ratchet ([#2904](https://github.com/ZaxbyHub/opencode-swarm/issues/2904)) ([d848998](https://github.com/ZaxbyHub/opencode-swarm/commit/d848998b88718f6aac572e3b34ee4562c806d566))
* **config:** config-consumption ratchet for every PluginConfigSchema key ([#2904](https://github.com/ZaxbyHub/opencode-swarm/issues/2904)) ([a9e60ca](https://github.com/ZaxbyHub/opencode-swarm/commit/a9e60ca707fbaad54038724a60d8b0935b1d0475))
* **workflow:** resync Stage B settlement view from durable evidence ([#3032](https://github.com/ZaxbyHub/opencode-swarm/issues/3032)) ([9cb9eee](https://github.com/ZaxbyHub/opencode-swarm/commit/9cb9eee7011c822042767dca97d5b5c0f56ddcc6))

## [7.188.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.5...v7.188.6) (2026-10-02)


### Bug Fixes

* **ci:** diff release-owned files from the merge-base ([#2997](https://github.com/ZaxbyHub/opencode-swarm/issues/2997)) ([de21735](https://github.com/ZaxbyHub/opencode-swarm/commit/de21735d56cbd4b00a02e083146443e8b31cdb0f))
* **ci:** diff release-owned files from the merge-base ([#2997](https://github.com/ZaxbyHub/opencode-swarm/issues/2997)) ([eb8ec26](https://github.com/ZaxbyHub/opencode-swarm/commit/eb8ec268573f923e80c5186e413f1a3e52f57813))
* **models:** rotate default models onto the verified zen keyless roster and fire model-unavailable fallback on v2 ([17d4d53](https://github.com/ZaxbyHub/opencode-swarm/commit/17d4d538c16748cda66bccd6009d936c64ebf8fd))
* **models:** rotate default models onto the verified zen keyless roster and fire model-unavailable fallback on v2 ([#3022](https://github.com/ZaxbyHub/opencode-swarm/issues/3022)) ([785064a](https://github.com/ZaxbyHub/opencode-swarm/commit/785064add0493b23348e35dd482e572d7735aecd))
* **v2:** per-agent registration hold, sticky-error narrowing, and normalized fallback modelString ([#3029](https://github.com/ZaxbyHub/opencode-swarm/issues/3029) review followup) ([a57d0bf](https://github.com/ZaxbyHub/opencode-swarm/commit/a57d0bf771a7049f96ef4fc1ec37fc07e5869d0f))
* **v2:** per-agent registration hold, sticky-error narrowing, normalized fallback modelString ([#3029](https://github.com/ZaxbyHub/opencode-swarm/issues/3029) review followup) ([115c8d3](https://github.com/ZaxbyHub/opencode-swarm/commit/115c8d33f6e8372a1e0bb592f6e5f916f0de8a0d))

## [7.188.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.4...v7.188.5) (2026-10-02)


### Bug Fixes

* **full-auto:** durable mirror oversight sequence across restarts ([#3011](https://github.com/ZaxbyHub/opencode-swarm/issues/3011)) ([0196644](https://github.com/ZaxbyHub/opencode-swarm/commit/0196644045850d4ea5f58e6853f3c6025791fc1e))

## [7.188.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.3...v7.188.4) (2026-10-02)


### Bug Fixes

* **context-map:** record and surface decisions end-to-end ([#3016](https://github.com/ZaxbyHub/opencode-swarm/issues/3016)) ([66e91f6](https://github.com/ZaxbyHub/opencode-swarm/commit/66e91f645cfe304b6dfbcff379514bd089f692c0))
* **context-map:** record and surface decisions end-to-end ([#3016](https://github.com/ZaxbyHub/opencode-swarm/issues/3016)) ([9d0efd8](https://github.com/ZaxbyHub/opencode-swarm/commit/9d0efd814b51fdb7acf5600cd88cde92d8616afe))
* **context-map:** resolve review findings on decisions wiring ([#3016](https://github.com/ZaxbyHub/opencode-swarm/issues/3016)) ([b7a53ef](https://github.com/ZaxbyHub/opencode-swarm/commit/b7a53ef01809304d58b856681368575f9f758c85))
* **context-map:** resolve swarm-pr-review findings on decisions pipeline ([#3016](https://github.com/ZaxbyHub/opencode-swarm/issues/3016)) ([fd0ce4d](https://github.com/ZaxbyHub/opencode-swarm/commit/fd0ce4d8e9d702a6dd3904c350abe092a50e1711))
* **context-map:** restore RoleProfile import in capsule types test ([#3016](https://github.com/ZaxbyHub/opencode-swarm/issues/3016)) ([91b818f](https://github.com/ZaxbyHub/opencode-swarm/commit/91b818f7393cd18da69642babcff93748b5c6cd8))
* **lang:** parse .tsx with the tsx grammar in syntax_check ([#3013](https://github.com/ZaxbyHub/opencode-swarm/issues/3013)) ([b5bc780](https://github.com/ZaxbyHub/opencode-swarm/commit/b5bc780749b4ae195c2788a7ab8f62d1d97451de))

## [7.188.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.2...v7.188.3) (2026-10-01)


### Bug Fixes

* **context-map:** durable decision identity across restarts ([#2720](https://github.com/ZaxbyHub/opencode-swarm/issues/2720)) ([103f809](https://github.com/ZaxbyHub/opencode-swarm/commit/103f809bc0ccec33db0131406ae9f37355042be1))
* **context-map:** durable decision identity across restarts ([#2720](https://github.com/ZaxbyHub/opencode-swarm/issues/2720)) ([55eb264](https://github.com/ZaxbyHub/opencode-swarm/commit/55eb26494a8de06b589a64e3d6d3b3968c7e947e))
* **context-map:** resolve PR-review feedback on decision-id allocation ([#2720](https://github.com/ZaxbyHub/opencode-swarm/issues/2720)) ([58c7a8b](https://github.com/ZaxbyHub/opencode-swarm/commit/58c7a8b68ae1a12b5ea0e7592fdde1be8fc39de4))
* **context-map:** resolve review findings on decision-id allocation ([#2720](https://github.com/ZaxbyHub/opencode-swarm/issues/2720)) ([e9aff0a](https://github.com/ZaxbyHub/opencode-swarm/commit/e9aff0a515023473ca54cc7e0c5fb5bc7a62dd4f))

## [7.188.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.1...v7.188.2) (2026-09-30)


### Bug Fixes

* **ci:** check-test-clock scans src/** tests and emits a raw-clock ratchet ([#2951](https://github.com/ZaxbyHub/opencode-swarm/issues/2951)) ([062e9ba](https://github.com/ZaxbyHub/opencode-swarm/commit/062e9babac3cfb71c83a544e6ffc2457fe7eb0b7))

## [7.188.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.188.0...v7.188.1) (2026-09-30)


### Bug Fixes

* **test:** add vacuous-assertion ratchet and clean up 18 cannot-fail sites ([#2903](https://github.com/ZaxbyHub/opencode-swarm/issues/2903)) ([a631469](https://github.com/ZaxbyHub/opencode-swarm/commit/a63146949d8cf90a932ef9999de8251b7afbe142))
* **test:** close swarm-pr-review findings PRR-001..010 on the vacuous ratchet ([#2903](https://github.com/ZaxbyHub/opencode-swarm/issues/2903)) ([cd0dc7f](https://github.com/ZaxbyHub/opencode-swarm/commit/cd0dc7fea0f01929b0dc64ad18fbd4e9364f9c37))

## [7.188.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.187.3...v7.188.0) (2026-09-29)


### Features

* **observability:** track bounded supersession counts for restart recovery ([#2794](https://github.com/ZaxbyHub/opencode-swarm/issues/2794)) ([4bdda24](https://github.com/ZaxbyHub/opencode-swarm/commit/4bdda240e4154eb11c5fdbf9921046b25e915215))
* **observability:** track bounded supersession counts for restart recovery ([#2794](https://github.com/ZaxbyHub/opencode-swarm/issues/2794)) ([79f9743](https://github.com/ZaxbyHub/opencode-swarm/commit/79f974337bbd20e09fe04a025c8d4c4d01553098))


### Bug Fixes

* **ci:** add weekly host-contract drift check against npm-latest host source ([#2902](https://github.com/ZaxbyHub/opencode-swarm/issues/2902)) ([f38a747](https://github.com/ZaxbyHub/opencode-swarm/commit/f38a747af391ebcf8e3d1ac5e42a00dfac97a29c))
* **ci:** add weekly host-contract drift check against npm-latest host source ([#2902](https://github.com/ZaxbyHub/opencode-swarm/issues/2902)) ([b135518](https://github.com/ZaxbyHub/opencode-swarm/commit/b135518ea93d3bde3ce9226afd83fc8fdf5c760c))
* **ci:** address implementation-review MINORs in check-host-contract ([#2902](https://github.com/ZaxbyHub/opencode-swarm/issues/2902)) ([b902925](https://github.com/ZaxbyHub/opencode-swarm/commit/b90292527a78e2ee01773fc71ed57affed60bc96))
* **ci:** close swarm-pr-review findings on the host-contract check ([#2902](https://github.com/ZaxbyHub/opencode-swarm/issues/2902)) ([46486f3](https://github.com/ZaxbyHub/opencode-swarm/commit/46486f3407c626e8397a12ccaa3014e4409d9ca5))
* **ci:** review nits — drop dead loader, pin INPUT_TAG wiring, ignore test scratch dir ([#2902](https://github.com/ZaxbyHub/opencode-swarm/issues/2902)) ([822c42d](https://github.com/ZaxbyHub/opencode-swarm/commit/822c42d5f66b539e9574fed969a2147122ec3372))
* **close:** re-verify tree cleanliness before the destructive align reset ([4fdbc40](https://github.com/ZaxbyHub/opencode-swarm/commit/4fdbc4091e40aaeaf60f85bd0486ad634abc133f))
* **close:** resolve review findings on [#2953](https://github.com/ZaxbyHub/opencode-swarm/issues/2953) (refusal hint, test hygiene) ([6ad6dc1](https://github.com/ZaxbyHub/opencode-swarm/commit/6ad6dc19f592695f6c0f1eadfe9132a49e68961a))
* **knowledge:** truthful quarantine outcomes in knowledge_archive ([#2950](https://github.com/ZaxbyHub/opencode-swarm/issues/2950)) ([fc18d21](https://github.com/ZaxbyHub/opencode-swarm/commit/fc18d2187881599ae84ba8bcfb59d09e9c5aad94))
* **knowledge:** truthful quarantine outcomes in knowledge_archive ([#2950](https://github.com/ZaxbyHub/opencode-swarm/issues/2950)) ([5fd5fe5](https://github.com/ZaxbyHub/opencode-swarm/commit/5fd5fe586d619e235507fc3e65589beb46d9a627))
* **observability:** close PR [#2999](https://github.com/ZaxbyHub/opencode-swarm/issues/2999) review findings (PRR2-001..006) ([5ba80e5](https://github.com/ZaxbyHub/opencode-swarm/commit/5ba80e50c93503821d1270fec06fadf7522d159e))

## [7.187.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.187.2...v7.187.3) (2026-09-28)


### Bug Fixes

* **models:** primary-session fallback on provider quota errors ([#2989](https://github.com/ZaxbyHub/opencode-swarm/issues/2989)) ([cf9203e](https://github.com/ZaxbyHub/opencode-swarm/commit/cf9203e6a16f5721f70c7644c30ca348e558ec19))
* **models:** primary-session fallback on provider quota errors ([#2989](https://github.com/ZaxbyHub/opencode-swarm/issues/2989)) ([54d53e4](https://github.com/ZaxbyHub/opencode-swarm/commit/54d53e4983fb12e2e7014c09c443d31043cad7ba))
* **review:** resolve PR [#2991](https://github.com/ZaxbyHub/opencode-swarm/issues/2991) review findings (bot F-001/F-002 + PRR-001/002/013) ([150f87d](https://github.com/ZaxbyHub/opencode-swarm/commit/150f87d56537e0b98b7c3ade08b711981b588464))

## [7.187.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.187.1...v7.187.2) (2026-09-28)


### Bug Fixes

* **ci:** restore general-ledger format header; normalize macos EOF ([#2973](https://github.com/ZaxbyHub/opencode-swarm/issues/2973) review r1) ([29ebf2d](https://github.com/ZaxbyHub/opencode-swarm/commit/29ebf2d34b9b074ee0c943e2163cc4fe22868ce3))
* **ci:** retire 13 of 16 renewed quarantine-ledger entries ([#2973](https://github.com/ZaxbyHub/opencode-swarm/issues/2973)) ([58c431b](https://github.com/ZaxbyHub/opencode-swarm/commit/58c431b5067fdaae399f5b9d0da1b32925ce32e4))
* **ci:** retire 13 of 16 renewed quarantine-ledger entries ([#2973](https://github.com/ZaxbyHub/opencode-swarm/issues/2973)) ([269078d](https://github.com/ZaxbyHub/opencode-swarm/commit/269078dadd8873f95ae77810b64c12454c735ef7))
* **state:** canonicalize attribution file paths at the write site ([6259052](https://github.com/ZaxbyHub/opencode-swarm/commit/62590524ade6eb739c484710b054cbd37b2388c2))
* **state:** deterministic drive-relative drop in attribution canonicalization ([8a9548e](https://github.com/ZaxbyHub/opencode-swarm/commit/8a9548ea4f8cbab5fa0512ba6cc720434db7384d))
* **state:** harden attribution canonicalization bounds per PR review ([980a9f7](https://github.com/ZaxbyHub/opencode-swarm/commit/980a9f74bf4b02dd1726cbf274aa5dd57e71f899))

## [7.187.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.187.0...v7.187.1) (2026-09-27)


### Bug Fixes

* **knowledge:** cover phase_id_backfilled skip-on-missing replay + bound skew-note labels ([#2947](https://github.com/ZaxbyHub/opencode-swarm/issues/2947) review) ([c94d94f](https://github.com/ZaxbyHub/opencode-swarm/commit/c94d94f2541566618a669284b0e032d9cbbfac98))
* **knowledge:** extractPhaseIdFromLabel rejects Phase 0 ([#2947](https://github.com/ZaxbyHub/opencode-swarm/issues/2947) CI) ([a045bb8](https://github.com/ZaxbyHub/opencode-swarm/commit/a045bb88736ea7f2fdac0c38aacaa0dad07c7290))
* **knowledge:** id-aware phase-identity note + stored_phase_id on the skew diagnostic ([#2984](https://github.com/ZaxbyHub/opencode-swarm/issues/2984) review round 3) ([178d1ba](https://github.com/ZaxbyHub/opencode-swarm/commit/178d1bafd99847bc554eab96eb2ba31da431eb0e))
* **knowledge:** key phase gates on stable phase id with label fallback ([70a31a5](https://github.com/ZaxbyHub/opencode-swarm/commit/70a31a5e9e43eb4dcad1628dba8d51dbab09a95a))
* **knowledge:** key phase gates on stable phase id with label fallback ([#2947](https://github.com/ZaxbyHub/opencode-swarm/issues/2947)) ([31782e9](https://github.com/ZaxbyHub/opencode-swarm/commit/31782e90380bcb45aad9cfc7838c2419b230db8b))
* **knowledge:** resolve [#2984](https://github.com/ZaxbyHub/opencode-swarm/issues/2984) review findings — closing-window parity, commit-path phase_id validation, lifecycle contradiction fall-through ([e650286](https://github.com/ZaxbyHub/opencode-swarm/commit/e6502860e9e67c348eb69ad7448d47347182c01d))

## [7.187.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.8...v7.187.0) (2026-09-26)


### Features

* **lang:** absorb Java symbol grammar into shared module ([4e02b02](https://github.com/ZaxbyHub/opencode-swarm/commit/4e02b02e97110f439a2b625420fd8dca9cb6f92c))
* **lang:** add first-class Java backend, symbols routing, and tests ([a3f70ca](https://github.com/ZaxbyHub/opencode-swarm/commit/a3f70caf9866f7a57ef7f0e6e958be1f3fcbd2ad))
* **lang:** add first-class Java language backend ([37aaf1b](https://github.com/ZaxbyHub/opencode-swarm/commit/37aaf1ba9654f0cbbe44c27e534d77f927b19eaf))
* **lang:** add shared Java import parser module ([2c21de8](https://github.com/ZaxbyHub/opencode-swarm/commit/2c21de8f4db275f5ed0b4f05c0c8da8aacd0fe5d))
* **lang:** register Java backend in backend registry ([d71376e](https://github.com/ZaxbyHub/opencode-swarm/commit/d71376e05163b46591cfa88cd0c77bf2980cc8b6))
* **tools:** add Java routing to symbols tool (WIP) ([54ac10f](https://github.com/ZaxbyHub/opencode-swarm/commit/54ac10f6d92febcfcda46d3f9919d4ec1194ff03))
* **tools:** list Java in symbols tool metadata description ([2749d02](https://github.com/ZaxbyHub/opencode-swarm/commit/2749d026b9883fab65a2e7981736c4ad0ab8b5b5))


### Bug Fixes

* **commands:** address review findings - NUL-terminated status parse, hyphenated tool resolution, flag-conflict guard ([#2946](https://github.com/ZaxbyHub/opencode-swarm/issues/2946)) ([062ffb7](https://github.com/ZaxbyHub/opencode-swarm/commit/062ffb7f3dc9b2ae5278e9a082dfdaccfff62396))
* **commands:** close review findings - untracked-file gate coverage, backup refusal + warnings, timestamp prune, rename parse ([#2946](https://github.com/ZaxbyHub/opencode-swarm/issues/2946)) ([e48a84e](https://github.com/ZaxbyHub/opencode-swarm/commit/e48a84e4dd030fc1fdfe07de7ff00adafa0d30d9))
* **commands:** gate /swarm rollback and checkpoint restores behind preview + confirm token + auto-backup ([#2946](https://github.com/ZaxbyHub/opencode-swarm/issues/2946)) ([ee1141d](https://github.com/ZaxbyHub/opencode-swarm/commit/ee1141d0983a879053d79a08854ba846c88c049d))
* **commands:** gate rollback and checkpoint restores behind preview + confirm token + auto-backup ([#2946](https://github.com/ZaxbyHub/opencode-swarm/issues/2946)) ([2030ee1](https://github.com/ZaxbyHub/opencode-swarm/commit/2030ee1f36cb99af8953c794beda6594e62f9e46))
* **commands:** registry details fit the 500-char doc ratchet and avoid attribute-injection-pattern text ([#2946](https://github.com/ZaxbyHub/opencode-swarm/issues/2946)) ([df926a2](https://github.com/ZaxbyHub/opencode-swarm/commit/df926a2396fd7f153df1bd5603cc0762b81aed1b))
* **config:** wire turbo_mode as the session default and re-key the worktree-isolation advisory ([5ede6c1](https://github.com/ZaxbyHub/opencode-swarm/commit/5ede6c1cf0b4bb147df56f4991019fbbe64eed45))
* **config:** wire turbo_mode as the session default and re-key the worktree-isolation advisory ([#2901](https://github.com/ZaxbyHub/opencode-swarm/issues/2901)) ([a4bcc98](https://github.com/ZaxbyHub/opencode-swarm/commit/a4bcc98e8fcd3f5712b095ad970a0ce87c643903))
* **lang,tools:** resolve swarm-pr-review re-verification findings (F-2, F-3, F-7) ([71b293d](https://github.com/ZaxbyHub/opencode-swarm/commit/71b293da851b643bee68af733f1825ed209ada56))
* **lang:** bound Java init-path main-class scan with size caps ([4db784f](https://github.com/ZaxbyHub/opencode-swarm/commit/4db784f2d4e19eba2502333cf653f07c8364188d))
* **lang:** defer Java entry-point scan past the current tick ([5228aa5](https://github.com/ZaxbyHub/opencode-swarm/commit/5228aa5b1ea3e5e4dcc910c5d05b02b73b4bef67))
* **lang:** make Gradle wrapper resolution Windows-aware (gradlew.bat) ([fe4d289](https://github.com/ZaxbyHub/opencode-swarm/commit/fe4d289089a974850ba2a0ab1dde6caa84a77725))
* **lang:** mask comments before string literals in Java import parsing ([37a1646](https://github.com/ZaxbyHub/opencode-swarm/commit/37a16468186a36be1e8d74f4b8c73afa62f78b9c))
* **lang:** mask single-line string/char literals in Java import parsing ([2d69fb2](https://github.com/ZaxbyHub/opencode-swarm/commit/2d69fb207a29bfb43fd23ae9459de5bd6f276352))
* **lang:** prefer repo-local Maven/Gradle wrappers over PATH detection ([8217b8f](https://github.com/ZaxbyHub/opencode-swarm/commit/8217b8fc31da44089472c1fe8c3cb56766b74388))
* **preflight:** a real overall failure must not be masked by detectedOnly ([959e7d7](https://github.com/ZaxbyHub/opencode-swarm/commit/959e7d75393096ee593624884996773ed56eafb7))
* **preflight:** reach language-backend framework detection in tests-check ([6546e8d](https://github.com/ZaxbyHub/opencode-swarm/commit/6546e8d84720c81228758d791ea5e471a47be93a))
* **preflight:** surface detectedOnly flag in formatPreflightMarkdown ([f4180d9](https://github.com/ZaxbyHub/opencode-swarm/commit/f4180d9fbde128bb295141267cbd5e3819456c86))
* **preflight:** surface detectedOnly in automation-status artifact ([dfa3c85](https://github.com/ZaxbyHub/opencode-swarm/commit/dfa3c8521166942135e8e72caaaae028c43b1a6a))
* **scripts:** Check 9 skips fixture trees without the command surface, mirroring the Check 5 contract ([#2946](https://github.com/ZaxbyHub/opencode-swarm/issues/2946)) ([80f6419](https://github.com/ZaxbyHub/opencode-swarm/commit/80f641976d41898fc04deb617cf08ab42a89be8c))
* **scripts:** oracle expects Check 9 fixture-skip; raise architect prompt ceiling 161500-&gt;163000 for [#2946](https://github.com/ZaxbyHub/opencode-swarm/issues/2946) safety docs ([11c8736](https://github.com/ZaxbyHub/opencode-swarm/commit/11c87369393a98a2032005bbfc627850a32e469b))
* **symbols:** bound Java method-declaration modifier group to prevent ReDoS ([73c7ab0](https://github.com/ZaxbyHub/opencode-swarm/commit/73c7ab087ef6e6a32586455b02efeddafb9eaf1e))
* **symbols:** derive Java exported flag from matched modifier text ([136581e](https://github.com/ZaxbyHub/opencode-swarm/commit/136581efc951c8ce32898fd18d71069dd37c1cfc))
* **test:** make the [#2666](https://github.com/ZaxbyHub/opencode-swarm/issues/2666) release-fragment contract consumption-aware ([194d6dc](https://github.com/ZaxbyHub/opencode-swarm/commit/194d6dcdb75f9e2d285f17827e730014ee52fae5))
* **test:** make the [#2666](https://github.com/ZaxbyHub/opencode-swarm/issues/2666) release-fragment contract consumption-aware ([615ea0a](https://github.com/ZaxbyHub/opencode-swarm/commit/615ea0a32d12cfbeff15b003e54aae3fb3344e99))
* **tools:** compute Java local-type export locality from true declDepth ([efcc968](https://github.com/ZaxbyHub/opencode-swarm/commit/efcc9688cfcb2160ad6025703144ffd60592b75c))
* **tools:** correct Java symbol extraction and routing ([31d7ec4](https://github.com/ZaxbyHub/opencode-swarm/commit/31d7ec497c17fb30e89491b657263bc19c870144))
* **tools:** exclude statement-shaped lines and preserve constructors in N-7 guard ([57db176](https://github.com/ZaxbyHub/opencode-swarm/commit/57db176a3b10f534f38e0cd659c447b083a2609f))
* **tools:** extractJavaSymbols must not report bare call statements as methods ([f91a91b](https://github.com/ZaxbyHub/opencode-swarm/commit/f91a91b2062e289f005deaca98e33150bc433e81))
* **tools:** fix constructor-detection regression from FB-003, strengthen tests ([060847a](https://github.com/ZaxbyHub/opencode-swarm/commit/060847addefde80e843cfc6510db4a6d163b5fb4))
* **tools:** match Java type declarations on keyword alone, not prefix shape ([d885a7a](https://github.com/ZaxbyHub/opencode-swarm/commit/d885a7af4a4d213701034f5b9c7dd2beaaba496f))
* **tools:** never mark a local Java class or its members as exported ([f09785f](https://github.com/ZaxbyHub/opencode-swarm/commit/f09785fbef9d5633a575d97b4831d95903a05e4d))
* **tools:** recognize a record whose component list wraps to the next line ([ad81fb1](https://github.com/ZaxbyHub/opencode-swarm/commit/ad81fb1be99f647add73e8bda955d192c3ec3cbe))
* **tools:** recognize strictfp/nested-annotation nested types; test isMainClass masking ([a483f35](https://github.com/ZaxbyHub/opencode-swarm/commit/a483f35b71bfec89066f5f6bcaa1c7f8840259a4))
* **tools:** scope Java symbol extraction to brace depth, cover missing declaration shapes ([1701383](https://github.com/ZaxbyHub/opencode-swarm/commit/1701383e3f5e5d03ef4e64bcdff96de8aee84e11))
* **tools:** use lastIndexOf for modifier-slice in extractJavaSymbols ([f8caeb1](https://github.com/ZaxbyHub/opencode-swarm/commit/f8caeb139d140b488b13bf8901a4a07352ef7ac4))

## [7.186.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.7...v7.186.8) (2026-09-26)


### Bug Fixes

* **agents:** raise architect prompt ceiling 161000-&gt;161500; re-pin ratchets ([cf12f3c](https://github.com/ZaxbyHub/opencode-swarm/commit/cf12f3cbd248e367924789b130e543aed34025e2))
* **ci:** correct history-pointer direction and restore run provenance in renewed ledger entries ([#2900](https://github.com/ZaxbyHub/opencode-swarm/issues/2900)) ([6c50363](https://github.com/ZaxbyHub/opencode-swarm/commit/6c50363e302186289ea5252b52e31bf6e98de750))
* **ci:** renew 16 quarantine-ledger entries to EXPIRY 2026-11-18 with open anchors ([#2900](https://github.com/ZaxbyHub/opencode-swarm/issues/2900)) ([4d3089b](https://github.com/ZaxbyHub/opencode-swarm/commit/4d3089bbb10cc98594204544a9ccfd3cea8cd557))
* **ci:** renew 16 quarantine-ledger entries to EXPIRY 2026-11-18 with open anchors ([#2900](https://github.com/ZaxbyHub/opencode-swarm/issues/2900)) ([5725a4b](https://github.com/ZaxbyHub/opencode-swarm/commit/5725a4bb50b51d3459becd4d5401e06b10bffc99))
* **dispatch-lanes:** skip the batched status probe when no lane is open ([c766e08](https://github.com/ZaxbyHub/opencode-swarm/commit/c766e0882339834a686156eb4668cec66dc52dad))
* **lint:** resolve biome-debt findings CI's newer biome errors on ([238b0b1](https://github.com/ZaxbyHub/opencode-swarm/commit/238b0b106eae761ebef7e787ff164d39d0bac61e))
* **pr-workflow:** count budget-exhausted and re-read-uncertain lanes as not processed ([cc929cc](https://github.com/ZaxbyHub/opencode-swarm/commit/cc929cc5530d96175af956bd3f2bbd8dc50f286b))
* **pr-workflow:** make lane cancellation race-safe; observer timeout can no longer become terminal coverage failure ([94d714f](https://github.com/ZaxbyHub/opencode-swarm/commit/94d714fb684f772015fb20bee4bd84f0a3c6f373))
* **pr-workflow:** make lane cancellation race-safe; observer timeout can no longer become terminal coverage failure ([#2971](https://github.com/ZaxbyHub/opencode-swarm/issues/2971)) ([935197d](https://github.com/ZaxbyHub/opencode-swarm/commit/935197d7b667e9f47d928174250a4e84331dfd18))
* **pr-workflow:** resolve swarm-pr-review round-1 findings (degraded-probe fail-closed, citations, stale tests) ([85d2db8](https://github.com/ZaxbyHub/opencode-swarm/commit/85d2db8d22fa1a9249d27b739930fb0d4daa7b11))
* **pr-workflow:** truthful abort-error accounting, registry re-pin completion, fragment gate claim ([cb178d2](https://github.com/ZaxbyHub/opencode-swarm/commit/cb178d22825851355eb063efc68451d8146c92a6))
* **pr-workflow:** wire cancel_lane_batch into the PR-workflow controller allowlist; correct refusal and completion-gate guidance ([#2971](https://github.com/ZaxbyHub/opencode-swarm/issues/2971) review round 1) ([93a4655](https://github.com/ZaxbyHub/opencode-swarm/commit/93a465565203e676f2fc82ce1922f406a8ae6d04))

## [7.186.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.6...v7.186.7) (2026-09-25)


### Bug Fixes

* **hooks:** disclose session-identity attribution fallback in scope gate ([39df1f2](https://github.com/ZaxbyHub/opencode-swarm/commit/39df1f29611e6a1bd3d4c946eb3dea70fe962ccf))
* **hooks:** surface scope advisory on successful completions + tighten attribution probe ([#2926](https://github.com/ZaxbyHub/opencode-swarm/issues/2926)) ([59f83e6](https://github.com/ZaxbyHub/opencode-swarm/commit/59f83e6c149484123b0b75995d388f35b69b47bd))

## [7.186.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.5...v7.186.6) (2026-09-24)


### Bug Fixes

* **test:** drop real-clock fixture timestamps from stage-a-repair vacuous pin ([#2918](https://github.com/ZaxbyHub/opencode-swarm/issues/2918)) ([0873b2c](https://github.com/ZaxbyHub/opencode-swarm/commit/0873b2c3b26f62e28d60a454399b4dd6a487ea75))
* **tools:** scope [#2918](https://github.com/ZaxbyHub/opencode-swarm/issues/2918) vacuous pass to docs-safe extensions (SEC-1) + review follow-ups ([5c34352](https://github.com/ZaxbyHub/opencode-swarm/commit/5c343522a756a5479ec60aa31abb59a375a657ac))
* **tools:** vacuous secretscan coverage passes pre_check for docs-only batches ([#2918](https://github.com/ZaxbyHub/opencode-swarm/issues/2918)) ([068df78](https://github.com/ZaxbyHub/opencode-swarm/commit/068df787cecd93aa164497168697895e5685f373))
* **tools:** vacuous secretscan coverage passes pre_check for docs-only batches ([#2918](https://github.com/ZaxbyHub/opencode-swarm/issues/2918)) ([1a89e6d](https://github.com/ZaxbyHub/opencode-swarm/commit/1a89e6d72e492e3d79c4deef8d97efb7b0ede367))

## [7.186.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.4...v7.186.5) (2026-09-23)


### Bug Fixes

* **release:** swarm-pr-review follow-ups for [#2899](https://github.com/ZaxbyHub/opencode-swarm/issues/2899) (describeModeError hardening, empty-part render skip, AC9 structural fallback, cwd-safe + census tests) ([b2d37a8](https://github.com/ZaxbyHub/opencode-swarm/commit/b2d37a896a489f0970febf6e39dcffeb71de5a8a))

## [7.186.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.3...v7.186.4) (2026-09-23)


### Bug Fixes

* **costs:** harden [#2789](https://github.com/ZaxbyHub/opencode-swarm/issues/2789) null semantics per post-merge review (PRR-003..021) ([e1ca53f](https://github.com/ZaxbyHub/opencode-swarm/commit/e1ca53fc63a2af2c434a9651de64209f6359512a))

## [7.186.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.2...v7.186.3) (2026-09-23)


### Bug Fixes

* **hooks:** canonicalize attribution entries and add behavioral wiring coverage ([702a63d](https://github.com/ZaxbyHub/opencode-swarm/commit/702a63d1b9e510fe7700951db63bd7078fef264c))
* **hooks:** source scope warning from the checked task's attribution record ([aa58de0](https://github.com/ZaxbyHub/opencode-swarm/commit/aa58de009cc7496276135a3b4dcdcfdd76465afb))
* **hooks:** source scope warning from the checked task's attribution record ([a75538a](https://github.com/ZaxbyHub/opencode-swarm/commit/a75538a8559b9f0e69e28539bd7ed8c9bd0057fe))

## [7.186.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.1...v7.186.2) (2026-09-23)


### Bug Fixes

* **observability:** correct 4 catalog citations mis-pinned by the re-pin codemod ([7956307](https://github.com/ZaxbyHub/opencode-swarm/commit/79563073fc5428045021776d3f5faf427aa9145d))
* **release:** strip fragment frontmatter at render time with a dual-form provenance oracle ([#2899](https://github.com/ZaxbyHub/opencode-swarm/issues/2899)) ([af25466](https://github.com/ZaxbyHub/opencode-swarm/commit/af254669be4c72b2c2e93612cd715666933e8d0d))
* **release:** strip fragment frontmatter at render time with a dual-form provenance oracle ([#2899](https://github.com/ZaxbyHub/opencode-swarm/issues/2899)) ([2a9a3db](https://github.com/ZaxbyHub/opencode-swarm/commit/2a9a3db114c72196823922a03c2988b5d3d04374))
* **telemetry:** null-preserving unknown semantics for legacy cost surfaces ([#2789](https://github.com/ZaxbyHub/opencode-swarm/issues/2789)) ([eed4d25](https://github.com/ZaxbyHub/opencode-swarm/commit/eed4d25a3db188b2ac883398ba9592fc8f8440ae))
* **telemetry:** null-preserving unknown semantics for legacy cost surfaces ([#2789](https://github.com/ZaxbyHub/opencode-swarm/issues/2789)) ([0aa7225](https://github.com/ZaxbyHub/opencode-swarm/commit/0aa72259650e31c6e4e6c057084a200be1e35fb4))

## [7.186.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.186.0...v7.186.1) (2026-09-22)


### Bug Fixes

* **pr-review:** close swarm-pr-review findings on the [#2878](https://github.com/ZaxbyHub/opencode-swarm/issues/2878) retry-budget enforcement ([c0a24da](https://github.com/ZaxbyHub/opencode-swarm/commit/c0a24da79c47ea21e43f0a89c77853ca31d56e72))
* **pr-review:** enforce dead-family retry-budget exhaustion from a persisted micro-family dispatch ledger ([#2878](https://github.com/ZaxbyHub/opencode-swarm/issues/2878)) ([e1065fc](https://github.com/ZaxbyHub/opencode-swarm/commit/e1065fc7e84718732c2753eb2b60c93fee6386ff))
* **release:** address pr2911 review findings (2898) ([5e9ed8c](https://github.com/ZaxbyHub/opencode-swarm/commit/5e9ed8c206731dc04b193396e9522084593a28f3))
* **release:** authenticate fragment cleanup apply step and report retention trend ([#2898](https://github.com/ZaxbyHub/opencode-swarm/issues/2898)) ([2e6641f](https://github.com/ZaxbyHub/opencode-swarm/commit/2e6641faeadc82b057357ac6518cc5fbfc39365c))

## [7.186.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.185.1...v7.186.0) (2026-09-22)


### Features

* **gitlab:** glab-backed live MR data for PR monitoring ([76fa891](https://github.com/ZaxbyHub/opencode-swarm/commit/76fa891250588c96e3e11667c239a64b6fbcb409))
* **gitlab:** glab-backed live MR data for PR monitoring ([#2882](https://github.com/ZaxbyHub/opencode-swarm/issues/2882)) ([0e73156](https://github.com/ZaxbyHub/opencode-swarm/commit/0e7315623a20f18af0a8ca278f5b68ba61915b1f))


### Bug Fixes

* **gitlab:** resolve PR [#2895](https://github.com/ZaxbyHub/opencode-swarm/issues/2895) review findings (F-1..F-3, Copilot thread) ([6ebda94](https://github.com/ZaxbyHub/opencode-swarm/commit/6ebda942e4b7f9ddfdf2509f2101808d22953bd6))
* **hooks:** sanitize curator LLM delegate inputs ([#2890](https://github.com/ZaxbyHub/opencode-swarm/issues/2890)) ([91e3217](https://github.com/ZaxbyHub/opencode-swarm/commit/91e3217441a41353d994c50de5f3427866f9ca3a))
* **hooks:** sanitize curator LLM delegate inputs ([#2890](https://github.com/ZaxbyHub/opencode-swarm/issues/2890)) ([996e9a9](https://github.com/ZaxbyHub/opencode-swarm/commit/996e9a96706769b16e15977018fad072833933d9))
* **hooks:** sanitize label-interpolated curator LLM fields field-level (review round 2) ([e84be38](https://github.com/ZaxbyHub/opencode-swarm/commit/e84be381ee7688e02a3d430365e4ca0d9798e149))

## [7.185.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.185.0...v7.185.1) (2026-09-21)


### Bug Fixes

* **hooks:** reserve BLOCKED cursor summary ahead of final-cap truncation (final-critic [#2841](https://github.com/ZaxbyHub/opencode-swarm/issues/2841)) ([0b194ac](https://github.com/ZaxbyHub/opencode-swarm/commit/0b194acf9af8c6c50ab1a9be0e7e9bb7d891bc87))
* **hooks:** sanitize context.md-derived compaction facts + report markdown BLOCKED phases ([#2886](https://github.com/ZaxbyHub/opencode-swarm/issues/2886)) ([afca0d8](https://github.com/ZaxbyHub/opencode-swarm/commit/afca0d8b22f452cb715923d6c9047c16633045b3))
* **hooks:** sanitize context.md-derived compaction facts + report markdown BLOCKED phases ([#2886](https://github.com/ZaxbyHub/opencode-swarm/issues/2886)) ([dca4656](https://github.com/ZaxbyHub/opencode-swarm/commit/dca4656ba3abfb842211adb0469afcdc7104355f))
* **hooks:** sanitize remaining plan-derived context injections + surface BLOCKED phases in plan cursor ([#2841](https://github.com/ZaxbyHub/opencode-swarm/issues/2841)) ([444b565](https://github.com/ZaxbyHub/opencode-swarm/commit/444b565e90ebeebdf6d9a88219c10d744e87822a))
* **hooks:** sanitize remaining plan-derived context injections and surface BLOCKED phases in the plan cursor ([6f5f9db](https://github.com/ZaxbyHub/opencode-swarm/commit/6f5f9dbb4c971a90376d338bb3d9d99e9f7a5934))
* **hooks:** use composed summary length in BLOCKED cap reservation (reviewer round 2) ([0772592](https://github.com/ZaxbyHub/opencode-swarm/commit/07725925d019302daede0874fe247fad780b270e))
* **pr-review:** gate verdict APPROVE on disclosed coverage degradations ([#2840](https://github.com/ZaxbyHub/opencode-swarm/issues/2840)) ([10dcbc9](https://github.com/ZaxbyHub/opencode-swarm/commit/10dcbc911a0a1f187031c0181ef7d280be8d76d2))

## [7.185.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.17...v7.185.0) (2026-09-21)


### Features

* **delegation:** persist Stage B dispatch-generation bindings across restarts ([#2829](https://github.com/ZaxbyHub/opencode-swarm/issues/2829)) ([695b249](https://github.com/ZaxbyHub/opencode-swarm/commit/695b249d25f4de52639b7a888e0ebfb5a7f74927))
* **forge:** GitLab as a first-class provider alongside GitHub ([#2733](https://github.com/ZaxbyHub/opencode-swarm/issues/2733)) ([e611123](https://github.com/ZaxbyHub/opencode-swarm/commit/e611123bd6a1b8ce012c0b21aef1429dda1dc6ad))


### Bug Fixes

* **agents:** trim GitLab clause to fit ARCHITECT_PROMPT_BUDGET_CHARS ([267b2ac](https://github.com/ZaxbyHub/opencode-swarm/commit/267b2acfa4e757defd994a22d20e1f118650910a))
* **delegation:** resolve PR review findings on Stage B binding durability ([#2829](https://github.com/ZaxbyHub/opencode-swarm/issues/2829)) ([4898e80](https://github.com/ZaxbyHub/opencode-swarm/commit/4898e800441ba93e614844dbe3283129ae9c6c29))
* **forge:** close swarm-pr-review findings on the GitLab provider surface ([#2884](https://github.com/ZaxbyHub/opencode-swarm/issues/2884) feedback) ([7901e8c](https://github.com/ZaxbyHub/opencode-swarm/commit/7901e8c3cec27108ace8e2861367d74debf500a1))
* **pr-ref:** charwise control-char filter instead of regex literal ([204acad](https://github.com/ZaxbyHub/opencode-swarm/commit/204acadd08bc3e8ff9519ef411242d44fca14ba9))

## [7.184.17](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.16...v7.184.17) (2026-09-20)


### Bug Fixes

* **pr-workflow:** address pr2875 review findings ([#2601](https://github.com/ZaxbyHub/opencode-swarm/issues/2601)) ([fdcaac5](https://github.com/ZaxbyHub/opencode-swarm/commit/fdcaac5d59f7ae08840c318cb7dccc88f2c7fd52))
* **pr-workflow:** detect and repair stale installed skill copies at MODE entry ([#2601](https://github.com/ZaxbyHub/opencode-swarm/issues/2601)) ([0ea1fed](https://github.com/ZaxbyHub/opencode-swarm/commit/0ea1fed970543cf5f899fbe147b1d408ceddf640))
* **pr-workflow:** detect and repair stale installed skill copies at MODE entry ([#2601](https://github.com/ZaxbyHub/opencode-swarm/issues/2601)) ([faa4aaf](https://github.com/ZaxbyHub/opencode-swarm/commit/faa4aaf3e28f63fc1325bcfee4e97070eae525d7))
* **tests:** route shared PR-workflow fixture teardowns through safeRmRecursive ([#2866](https://github.com/ZaxbyHub/opencode-swarm/issues/2866)) ([e3a4ac0](https://github.com/ZaxbyHub/opencode-swarm/commit/e3a4ac0a275b55087da97cd4ec4b9898bde799a0))
* **tests:** route shared PR-workflow fixture teardowns through safeRmRecursive ([#2866](https://github.com/ZaxbyHub/opencode-swarm/issues/2866)) ([33e5fc4](https://github.com/ZaxbyHub/opencode-swarm/commit/33e5fc45c66ce291930b191dda9e215592ffdaa5))

## [7.184.16](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.15...v7.184.16) (2026-09-20)


### Bug Fixes

* **pr-review:** settle discovery lanes on mid-pass and claim-first receipt publishes ([#2865](https://github.com/ZaxbyHub/opencode-swarm/issues/2865)) ([f8aa218](https://github.com/ZaxbyHub/opencode-swarm/commit/f8aa218ffd92e03b04ceb72e862f6f72dd58ddfd))

## [7.184.15](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.14...v7.184.15) (2026-09-20)


### Bug Fixes

* **plan:** resolve post-merge review findings on the auto_checkpoint_threshold trigger ([#2864](https://github.com/ZaxbyHub/opencode-swarm/issues/2864)) ([c27d24e](https://github.com/ZaxbyHub/opencode-swarm/commit/c27d24e9b091027f14375da0e17b52f441ff80c0))

## [7.184.14](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.13...v7.184.14) (2026-09-20)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2812](https://github.com/ZaxbyHub/opencode-swarm/issues/2812)) ([d9688a7](https://github.com/ZaxbyHub/opencode-swarm/commit/d9688a7d9d8c613e0c2b9f191888f04a10092e38))
* **ci:** quarantine six merge-group flaky tests on Windows (issue [#2812](https://github.com/ZaxbyHub/opencode-swarm/issues/2812)) ([4a2cfe6](https://github.com/ZaxbyHub/opencode-swarm/commit/4a2cfe65aada48e3ff88e5a538df894599658b2f))

## [7.184.13](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.12...v7.184.13) (2026-09-20)


### Bug Fixes

* **pr-review:** child-blind submit rejections, collect budget starvation, bootstrap error remediation, stale skill detection ([#2859](https://github.com/ZaxbyHub/opencode-swarm/issues/2859)) ([a483fb2](https://github.com/ZaxbyHub/opencode-swarm/commit/a483fb25d7d182852669440a2be10293573e8606))
* **pr-review:** resolve 9 swarm-pr-review findings on [#2863](https://github.com/ZaxbyHub/opencode-swarm/issues/2863) ([2c2922d](https://github.com/ZaxbyHub/opencode-swarm/commit/2c2922d02848aa5daad7c9d01f4c675c066bde33))

## [7.184.12](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.11...v7.184.12) (2026-09-19)


### Bug Fixes

* **delegation:** close the eventless-terminal window on every settle path (issue [#2700](https://github.com/ZaxbyHub/opencode-swarm/issues/2700)) ([589a458](https://github.com/ZaxbyHub/opencode-swarm/commit/589a4582bfc551b96f8b5b5eadba6a154198b810))
* **plan:** implement the checkpoint auto_checkpoint_threshold completed-task trigger ([#2582](https://github.com/ZaxbyHub/opencode-swarm/issues/2582)) ([fa388d7](https://github.com/ZaxbyHub/opencode-swarm/commit/fa388d77af85512e0c2f6907a8ddacba6401322e))
* **plan:** implement the checkpoint auto_checkpoint_threshold completed-task trigger ([#2582](https://github.com/ZaxbyHub/opencode-swarm/issues/2582)) ([d372f40](https://github.com/ZaxbyHub/opencode-swarm/commit/d372f40df39b23d11ae3e8c40d677ed8f4613679))

## [7.184.11](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.10...v7.184.11) (2026-09-19)


### Bug Fixes

* **docs:** align scoring, context-budget and PRM configuration documentation with runtime ([#2583](https://github.com/ZaxbyHub/opencode-swarm/issues/2583)) ([ff88e31](https://github.com/ZaxbyHub/opencode-swarm/commit/ff88e31d34fba83e39f05dd949bcd3f613db749b))
* **docs:** align scoring, context-budget and PRM configuration documentation with runtime ([#2583](https://github.com/ZaxbyHub/opencode-swarm/issues/2583)) ([11d6d01](https://github.com/ZaxbyHub/opencode-swarm/commit/11d6d01c97c60e5a0e13f0405536fd95b7f0905a))
* **docs:** enforcement pruning is best-effort toward prune_target, not a guaranteed fit ([#2583](https://github.com/ZaxbyHub/opencode-swarm/issues/2583) final-critic r2) ([8fea4d1](https://github.com/ZaxbyHub/opencode-swarm/commit/8fea4d1b0ca1d2f2515d3a1fae2248a97a5b4498))
* **docs:** masking predicate is OR (age or size), not conjunction ([#2583](https://github.com/ZaxbyHub/opencode-swarm/issues/2583) final-critic) ([589bae9](https://github.com/ZaxbyHub/opencode-swarm/commit/589bae93770aaaa955353897a3e3fc82822df62b))

## [7.184.10](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.9...v7.184.10) (2026-09-19)


### Bug Fixes

* **planning:** connect TODO evidence production to the configured completion gate ([#2581](https://github.com/ZaxbyHub/opencode-swarm/issues/2581)) ([39291b9](https://github.com/ZaxbyHub/opencode-swarm/commit/39291b9ba5237c3fb65bd2dd18df797c9ade5749))
* **planning:** connect TODO evidence production to the configured completion gate ([#2581](https://github.com/ZaxbyHub/opencode-swarm/issues/2581)) ([2b1e43f](https://github.com/ZaxbyHub/opencode-swarm/commit/2b1e43ff8c4994101d77a335eafd4273b845e059))
* **review:** address final-critic findings on todo_gate wiring ([#2581](https://github.com/ZaxbyHub/opencode-swarm/issues/2581)) ([92d7a55](https://github.com/ZaxbyHub/opencode-swarm/commit/92d7a550693cfe8f69d27acfba2a0ab10c75878d))
* **subprocess:** bound the remaining wrapper-bounded and shell-form spawn sites ([#2705](https://github.com/ZaxbyHub/opencode-swarm/issues/2705)) ([a084d8d](https://github.com/ZaxbyHub/opencode-swarm/commit/a084d8dea8c5c6eeb6393a668305e9689a224df6))
* **subprocess:** bound the remaining wrapper-bounded and shell-form spawn sites ([#2705](https://github.com/ZaxbyHub/opencode-swarm/issues/2705)) ([8ea31ae](https://github.com/ZaxbyHub/opencode-swarm/commit/8ea31ae95f13751ead4397092339a458a248a478))

## [7.184.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.8...v7.184.9) (2026-09-19)


### Bug Fixes

* **hooks:** harden plan-cursor per post-merge review of [#2838](https://github.com/ZaxbyHub/opencode-swarm/issues/2838) ([6286b04](https://github.com/ZaxbyHub/opencode-swarm/commit/6286b0427da71e52814f6ea016ee2d268b553ab2))
* **hooks:** harden plan-cursor per post-merge review of [#2838](https://github.com/ZaxbyHub/opencode-swarm/issues/2838) ([1f1602e](https://github.com/ZaxbyHub/opencode-swarm/commit/1f1602e3b9879fdba8087a2bc3b1dafeb5204d6a))
* **workflow:** bind the issue trace to its loaded plan and surface silent trace stalls ([#2600](https://github.com/ZaxbyHub/opencode-swarm/issues/2600)) ([e400ec9](https://github.com/ZaxbyHub/opencode-swarm/commit/e400ec931afb9d92e5ae25792b8ca098b114a3d5))
* **workflow:** re-arm trace gates on mid-flight spec changes; close review findings ([1ee17f3](https://github.com/ZaxbyHub/opencode-swarm/commit/1ee17f3e6cf96811a88198eab54cd086553c6094))

## [7.184.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.7...v7.184.8) (2026-09-18)


### Bug Fixes

* **config:** make plan_cursor controls effective on both context paths ([6704237](https://github.com/ZaxbyHub/opencode-swarm/commit/67042377a0cb1b84fe6e5b2f73085abb6a57ee0f))
* **config:** make plan_cursor controls effective on both context paths ([#2580](https://github.com/ZaxbyHub/opencode-swarm/issues/2580)) ([081adaf](https://github.com/ZaxbyHub/opencode-swarm/commit/081adaf41a9594b1bb3b6793ef5d3c87a359b486))
* **pr-review:** settle liveness-dead micro families with disclosed trigger-eval receipts ([14c898c](https://github.com/ZaxbyHub/opencode-swarm/commit/14c898c4d185976b12815aeb7b55d571a693197c))
* **pr-review:** settle liveness-dead micro families with disclosed trigger-eval receipts ([0ca1e6e](https://github.com/ZaxbyHub/opencode-swarm/commit/0ca1e6e55e984afbde67785ca7e3b754558241b8)), closes [#2835](https://github.com/ZaxbyHub/opencode-swarm/issues/2835)

## [7.184.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.6...v7.184.7) (2026-09-18)


### Bug Fixes

* **issue-tracer:** address PR review — lockResult naming plus locked-failure and busy-path tests ([#2788](https://github.com/ZaxbyHub/opencode-swarm/issues/2788)) ([c43f2cc](https://github.com/ZaxbyHub/opencode-swarm/commit/c43f2cc5638ffbdbff4e70447da6be4be8b3a551))
* **issue-tracer:** harden record_* receipt writes via canonical atomic writer and locked upsert ([#2788](https://github.com/ZaxbyHub/opencode-swarm/issues/2788)) ([fa9fee5](https://github.com/ZaxbyHub/opencode-swarm/commit/fa9fee512a980827e9ad2bb68d5b6769841fded9))
* **issue-tracer:** harden record_* receipt writes via canonical atomic writer and locked upsert ([#2788](https://github.com/ZaxbyHub/opencode-swarm/issues/2788)) ([95c36fb](https://github.com/ZaxbyHub/opencode-swarm/commit/95c36fbbae8e980d6a580867d46d7ac3288b9220))
* **workflow:** address PR [#2832](https://github.com/ZaxbyHub/opencode-swarm/issues/2832) review findings (diagnose healthy count, refusal wording, audit dedupe, helper dedupe) ([78a55e5](https://github.com/ZaxbyHub/opencode-swarm/commit/78a55e58a270c6101458e29dff4fcf3da0a260b9))
* **workflow:** complete review-hardening repairs (PR [#2830](https://github.com/ZaxbyHub/opencode-swarm/issues/2830) critic round) ([d89a8d0](https://github.com/ZaxbyHub/opencode-swarm/commit/d89a8d08026f8ce733b4c5986ff4e60c022d3882))
* **workflow:** harden Stage B drop advisories after review (PR [#2830](https://github.com/ZaxbyHub/opencode-swarm/issues/2830)) ([f678006](https://github.com/ZaxbyHub/opencode-swarm/commit/f678006a93740d9cd717cc8dbbcfb86af35e830a))
* **workflow:** settlement-backed stage A recovery for idle/blocked wedges ([f19ff33](https://github.com/ZaxbyHub/opencode-swarm/commit/f19ff33be5552b07cf49019e23253843cd281390))
* **workflow:** settlement-backed stage A recovery for idle/blocked wedges ([fe753d1](https://github.com/ZaxbyHub/opencode-swarm/commit/fe753d1789f856b06907ec036dcd2b437c7f7ca5))
* **workflow:** surface dropped foreground Stage B settlements (issue [#2817](https://github.com/ZaxbyHub/opencode-swarm/issues/2817)) ([4a3e820](https://github.com/ZaxbyHub/opencode-swarm/commit/4a3e820e60ced341ba4b3f4d82507a7e3156bdf8))
* **workflow:** surface dropped foreground Stage B settlements (issue [#2817](https://github.com/ZaxbyHub/opencode-swarm/issues/2817)) ([06d826f](https://github.com/ZaxbyHub/opencode-swarm/commit/06d826fe1144047143a9155522fdf664f719547d))
* **workflow:** surface settlement_wedge in /swarm diagnose and correct tool contract text ([6a25261](https://github.com/ZaxbyHub/opencode-swarm/commit/6a252618201d26a684cb5c909c4dac50423ebce3))

## [7.184.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.5...v7.184.6) (2026-09-17)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2730](https://github.com/ZaxbyHub/opencode-swarm/issues/2730)) ([756f938](https://github.com/ZaxbyHub/opencode-swarm/commit/756f9389536b1c73033e8dd373a4280ae1602038))
* Auto-detected flaky tests (merge-group) — review for quarantine ([#2761](https://github.com/ZaxbyHub/opencode-swarm/issues/2761)) ([d696e11](https://github.com/ZaxbyHub/opencode-swarm/commit/d696e1161c44484ef5f3b044d1b90bb30fef369a))
* Auto-detected flaky tests (merge-group) — review for quarantine ([#2807](https://github.com/ZaxbyHub/opencode-swarm/issues/2807)) ([0e35259](https://github.com/ZaxbyHub/opencode-swarm/commit/0e352592f40ffcf39c2c9e62a3c262e9dd280c03))
* **ci:** preserve Windows trace and scan fixtures ([c6999a8](https://github.com/ZaxbyHub/opencode-swarm/commit/c6999a8181bf5b5f212af10331f73d6ea1a9afab))
* **ci:** quarantine flaky pr-workflow-gate-batch-gc and 2602 lifecycle tests ([#2761](https://github.com/ZaxbyHub/opencode-swarm/issues/2761)) ([4016b75](https://github.com/ZaxbyHub/opencode-swarm/commit/4016b7591e779ee9b7196f51945f298e14ac2380))
* **ci:** quarantine pr-feedback-scope-controller macOS merge-group flake ([#2730](https://github.com/ZaxbyHub/opencode-swarm/issues/2730)) ([eea991a](https://github.com/ZaxbyHub/opencode-swarm/commit/eea991a734417b2cf667bb3657666366358a5f91))
* **ci:** root-fix windows ebusy teardown in 2602 lifecycle regression test ([#2807](https://github.com/ZaxbyHub/opencode-swarm/issues/2807)) ([74e42a3](https://github.com/ZaxbyHub/opencode-swarm/commit/74e42a3e3708092a614f6c8ee45a91152f013aed))
* **issue-tracer:** harden evidence and installer cleanup ([3e55ac4](https://github.com/ZaxbyHub/opencode-swarm/commit/3e55ac4173cd6eed60cbaa9679e5980ebd8e5e00))
* **issue-tracer:** normalize Windows trace paths ([8e93c9c](https://github.com/ZaxbyHub/opencode-swarm/commit/8e93c9c156a224f3f02a2bf45c82d909ebb14692))
* **issue-tracer:** preserve missing trace exit status ([fec561a](https://github.com/ZaxbyHub/opencode-swarm/commit/fec561abdc575feab0c4b231b2b03a97175de0a9))
* **registry:** update shifted config citation ([503f9a8](https://github.com/ZaxbyHub/opencode-swarm/commit/503f9a8590fccc5cdd3e03c2cfe9b837711c31ee))

## [7.184.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.4...v7.184.5) (2026-09-17)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2660](https://github.com/ZaxbyHub/opencode-swarm/issues/2660)) ([84395bf](https://github.com/ZaxbyHub/opencode-swarm/commit/84395bfcab7e588c1a0f5af40e323d4e5b9442b6))

## [7.184.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.3...v7.184.4) (2026-09-17)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2692](https://github.com/ZaxbyHub/opencode-swarm/issues/2692)) ([11eb407](https://github.com/ZaxbyHub/opencode-swarm/commit/11eb407f7db4291077f2df4649c02e1355ec0133))
* **pr-review:** distinguish probe-skipped-no-budget from probe-timeout in pending_liveness ([#2815](https://github.com/ZaxbyHub/opencode-swarm/issues/2815)) ([87025fd](https://github.com/ZaxbyHub/opencode-swarm/commit/87025fd06792720d2b365a956269ff7f23e2556e))

## [7.184.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.2...v7.184.3) (2026-09-17)


### Bug Fixes

* **workflow:** close 2819-r1 review findings in stage-b freshness ([c5fa832](https://github.com/ZaxbyHub/opencode-swarm/commit/c5fa83213fe7b672984049d963a1b3803274b848))
* **workflow:** scope stage-b gate freshness to declared review scope ([39eede4](https://github.com/ZaxbyHub/opencode-swarm/commit/39eede43f511fdcb9e8f5fd3d8547a28183eea28))

## [7.184.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.1...v7.184.2) (2026-09-17)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2740](https://github.com/ZaxbyHub/opencode-swarm/issues/2740)) ([ac5cce7](https://github.com/ZaxbyHub/opencode-swarm/commit/ac5cce7d9b3c326d23bbe4e6525f4599015aa124))
* **ci:** quarantine three merge-group flaky tests ([#2740](https://github.com/ZaxbyHub/opencode-swarm/issues/2740)) ([527aaee](https://github.com/ZaxbyHub/opencode-swarm/commit/527aaeed50902201b0251b6c013706dbdbd5c551))

## [7.184.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.184.0...v7.184.1) (2026-09-16)


### Bug Fixes

* **architect:** stop inducing dead SKILLS references in consumer projects ([#2802](https://github.com/ZaxbyHub/opencode-swarm/issues/2802)) ([4812135](https://github.com/ZaxbyHub/opencode-swarm/commit/481213529549f1fda9eb39e5d61f1d089bb4d427))
* **architect:** stop inducing dead SKILLS references in consumer projects ([#2802](https://github.com/ZaxbyHub/opencode-swarm/issues/2802)) ([c19617b](https://github.com/ZaxbyHub/opencode-swarm/commit/c19617bf3bb2a50243b896f72e01a8ad177c0e43))
* **background:** harden pr-feedback-loop durability and delivery ([#2745](https://github.com/ZaxbyHub/opencode-swarm/issues/2745) review round) ([2e88fff](https://github.com/ZaxbyHub/opencode-swarm/commit/2e88fff3894e6152d947182a9817e98148b6d902))
* **background:** wire pr-feedback-loop production seams ([#2745](https://github.com/ZaxbyHub/opencode-swarm/issues/2745)) ([63cee0b](https://github.com/ZaxbyHub/opencode-swarm/commit/63cee0b7e071aecc267c4806b5cb736fd294eb3a))
* **containment:** apply project-root ownership before bootstrap creates runtime state ([#2679](https://github.com/ZaxbyHub/opencode-swarm/issues/2679)) ([8b4feb2](https://github.com/ZaxbyHub/opencode-swarm/commit/8b4feb2cfcccb86bab79e392e75988c4bb25098c))
* **containment:** apply project-root ownership before bootstrap creates runtime state ([#2679](https://github.com/ZaxbyHub/opencode-swarm/issues/2679)) ([43f1c06](https://github.com/ZaxbyHub/opencode-swarm/commit/43f1c067874beb3df2386791d474c8d5411e1c88))
* **containment:** close fail-closed writer escapes + mcp stdout protocol fix ([#2679](https://github.com/ZaxbyHub/opencode-swarm/issues/2679) review) ([0f860c5](https://github.com/ZaxbyHub/opencode-swarm/commit/0f860c5591492241bb41c34217b177cf4d3175b8))
* **containment:** thread reviewer-scope lifecycle at the owning bootstrap root ([#2679](https://github.com/ZaxbyHub/opencode-swarm/issues/2679) review) ([2eb5121](https://github.com/ZaxbyHub/opencode-swarm/commit/2eb5121f5babf880b439f7faf7b41f2e8a9fa711))
* **gates:** preserve legacy advisory gate checks ([5195348](https://github.com/ZaxbyHub/opencode-swarm/commit/51953481e4f3e853cf7efd456b968c6322d73613))
* **guardrails:** correct coder mutation guidance ([df0b0c9](https://github.com/ZaxbyHub/opencode-swarm/commit/df0b0c9e6356608ab92ed6a1b27931266252d4ba))
* **guardrails:** correct coder mutation guidance ([643ede0](https://github.com/ZaxbyHub/opencode-swarm/commit/643ede072f68e45ecafa7c64940b5fe9ca246c7d))
* **session:** reconcile restart policy authority ([4c2cbfa](https://github.com/ZaxbyHub/opencode-swarm/commit/4c2cbfa7f5652353eaf4b578b47091d9bc98d487))
* **workflow:** complete trusted empty-scope tasks ([11eacc8](https://github.com/ZaxbyHub/opencode-swarm/commit/11eacc8d73b06a6f4fc26b9f7349b1d8885f51ee))

## [7.184.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.183.1...v7.184.0) (2026-09-16)


### Features

* **config:** governed v8 defaults-flip frame — conservative preset, migration, rollback, inventory ([#2504](https://github.com/ZaxbyHub/opencode-swarm/issues/2504)) ([ae07d84](https://github.com/ZaxbyHub/opencode-swarm/commit/ae07d84c965d701d0c0277559277e9255ba282be))


### Bug Fixes

* **config:** review-round hardening for the [#2504](https://github.com/ZaxbyHub/opencode-swarm/issues/2504) governance frame ([ea1c3a8](https://github.com/ZaxbyHub/opencode-swarm/commit/ea1c3a862a3741b4896439738a42de82af7fc425))
* **prompt-cache:** stabilize architect request prefixes ([7da47f9](https://github.com/ZaxbyHub/opencode-swarm/commit/7da47f93974b204eb6370fd4b1da188a3e4f9aa9))
* **prompt-cache:** stabilize architect request prefixes ([54412be](https://github.com/ZaxbyHub/opencode-swarm/commit/54412bed27d3b661e52aecdbb5235f3f106f9797))

## [7.183.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.183.0...v7.183.1) (2026-09-15)


### Bug Fixes

* **background:** read legacy deadline lane-failure rows without wedging the delegation store ([0c11529](https://github.com/ZaxbyHub/opencode-swarm/commit/0c115292dba713ce6c8d5aa0c8adc7515af15ad4))

## [7.183.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.182.0...v7.183.0) (2026-09-15)


### Features

* **observability:** bind execution traces and task-cost metrics to exact attempts ([#2676](https://github.com/ZaxbyHub/opencode-swarm/issues/2676)) ([114338f](https://github.com/ZaxbyHub/opencode-swarm/commit/114338fec4b5025944e05c0d77006262efbd9f92))

## [7.182.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.181.4...v7.182.0) (2026-09-15)


### Features

* **issue-tracer:** wire v3 receipts plugin-side and prove ingestion reaches a durable plan ([#2564](https://github.com/ZaxbyHub/opencode-swarm/issues/2564)) ([2b51abf](https://github.com/ZaxbyHub/opencode-swarm/commit/2b51abf50bb4a47e56ccc226ca7b20efdc45286b))

## [7.181.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.181.3...v7.181.4) (2026-09-15)


### Bug Fixes

* **delegation-gate:** require explicit critic task attribution ([ee51180](https://github.com/ZaxbyHub/opencode-swarm/commit/ee51180c94209830814bec4fe6ab3a06fe3b2485))

## [7.181.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.181.2...v7.181.3) (2026-09-15)


### Bug Fixes

* **agents:** validate final enabled swarm model selections and fallbacks during preflight ([#2680](https://github.com/ZaxbyHub/opencode-swarm/issues/2680)) ([64a7f64](https://github.com/ZaxbyHub/opencode-swarm/commit/64a7f6452d6920951e050861f5c8259482b926b0))
* **agents:** validate final enabled swarm model selections during preflight ([#2680](https://github.com/ZaxbyHub/opencode-swarm/issues/2680)) ([0f75c2d](https://github.com/ZaxbyHub/opencode-swarm/commit/0f75c2d1072bac62401f96801c0208c3b7bec115))
* **ci:** register the pairing-report stream and canonicalize test tmpdirs ([#2672](https://github.com/ZaxbyHub/opencode-swarm/issues/2672)) ([4bea76b](https://github.com/ZaxbyHub/opencode-swarm/commit/4bea76bf883b67bcc78468880782c920fec720dd))
* **knowledge:** pair instruction-selection evidence and close cache/consumer gaps ([#2672](https://github.com/ZaxbyHub/opencode-swarm/issues/2672)) ([8dbab19](https://github.com/ZaxbyHub/opencode-swarm/commit/8dbab19c4a6772d7ff66935e0a7e9bda5aa8d846))
* **memory:** resolve PR [#2781](https://github.com/ZaxbyHub/opencode-swarm/issues/2781) review findings PRR-001..016 ([5039c3c](https://github.com/ZaxbyHub/opencode-swarm/commit/5039c3c1b9deb29137f6eb5b0d98224fbea894e2))
* **memory:** satisfy G2 cache-invalidation scan and [#2526](https://github.com/ZaxbyHub/opencode-swarm/issues/2526) system-role ratchet ([#2672](https://github.com/ZaxbyHub/opencode-swarm/issues/2672)) ([40afb4f](https://github.com/ZaxbyHub/opencode-swarm/commit/40afb4fbf8a0123453ac13d8bfa9ecde17e53b6f))
* **review:** close PR [#2782](https://github.com/ZaxbyHub/opencode-swarm/issues/2782) review findings (sanitize sinks, class alignment, cache epoch) ([616bd9a](https://github.com/ZaxbyHub/opencode-swarm/commit/616bd9a3cb722f43712b8f58e5c500f5a874b790))
* **tests:** complete mocked bindings for the widened memory-barrel graph ([#2672](https://github.com/ZaxbyHub/opencode-swarm/issues/2672)) ([0c4d07d](https://github.com/ZaxbyHub/opencode-swarm/commit/0c4d07d558f62b7ab9269e560c8e2a1ea2640a31))
* **tests:** make consumer-control path check POSIX-portable ([#2672](https://github.com/ZaxbyHub/opencode-swarm/issues/2672) final-critic F2) ([5bb5338](https://github.com/ZaxbyHub/opencode-swarm/commit/5bb53386dabd50d6e8f261b58fcd6f8fa7f2e652))

## [7.181.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.181.1...v7.181.2) (2026-09-14)


### Bug Fixes

* **pr-review:** preserve controller-owned micro lane markers ([af54a41](https://github.com/ZaxbyHub/opencode-swarm/commit/af54a410783eab977caa59742534810952668341))
* **session:** mirror the mutable-resetValue clone into the legacy global rehydrate path ([9ad3001](https://github.com/ZaxbyHub/opencode-swarm/commit/9ad300101b92244a4fb040231e6b3a0c45f39ad1))
* **session:** preserve durable QA policy and owner-named reconciliation across restart ([744a241](https://github.com/ZaxbyHub/opencode-swarm/commit/744a241efdf0f7686d1bfad478bbd9029aad1d8c))
* **session:** prune orphaned override rows and repair advisory dedupe ([#2668](https://github.com/ZaxbyHub/opencode-swarm/issues/2668) review) ([5330da1](https://github.com/ZaxbyHub/opencode-swarm/commit/5330da154f0c4dadb048479277b189a9d95df5cf))
* **workflow:** retryable TESTED SKIPPED verdicts and non-dead-end test_runner scope advice ([#2756](https://github.com/ZaxbyHub/opencode-swarm/issues/2756)) ([9462f32](https://github.com/ZaxbyHub/opencode-swarm/commit/9462f323b54689add2ca785e131cfe1b8ad9a8aa))

## [7.181.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.181.0...v7.181.1) (2026-09-14)


### Bug Fixes

* **workflow:** address PR [#2760](https://github.com/ZaxbyHub/opencode-swarm/issues/2760) review findings (audit honesty, supervised marker, pins, tests) ([c1d7801](https://github.com/ZaxbyHub/opencode-swarm/commit/c1d78017ef3e83280487882004de7c77b06b15ad))
* **workflow:** architect-only audited exit from rework_required ([#2755](https://github.com/ZaxbyHub/opencode-swarm/issues/2755)) ([c49125a](https://github.com/ZaxbyHub/opencode-swarm/commit/c49125a81f170b1e15e190e0efc8f443bbd659f0))

## [7.181.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.180.1...v7.181.0) (2026-09-14)


### Features

* **harness-opt:** governed HarnessOpt capstone with held-out validation ([#2503](https://github.com/ZaxbyHub/opencode-swarm/issues/2503)) ([fc9876b](https://github.com/ZaxbyHub/opencode-swarm/commit/fc9876b6601d852eef3ab3e50bc623e03627e49c))


### Bug Fixes

* **harness-opt:** bound wall-clock via cleared timer instead of native AbortSignal.timeout ([#2503](https://github.com/ZaxbyHub/opencode-swarm/issues/2503) CI) ([f78fba6](https://github.com/ZaxbyHub/opencode-swarm/commit/f78fba61d31540b9d24949d95bc97f710b3184f1))

## [7.180.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.180.0...v7.180.1) (2026-09-14)


### Bug Fixes

* **agents:** budget advisory dedup, docblock restore, cap property test ([#2671](https://github.com/ZaxbyHub/opencode-swarm/issues/2671) review) ([8653981](https://github.com/ZaxbyHub/opencode-swarm/commit/86539817e5a7a47260a2e7b1721a7c785ff55c0d))
* **agents:** budget advisory session-start reset; split parser pins ([#2671](https://github.com/ZaxbyHub/opencode-swarm/issues/2671) review r2) ([caf3c93](https://github.com/ZaxbyHub/opencode-swarm/commit/caf3c9347e68dad737eecdc346f0cbe576e54870))
* **agents:** enforce architect prompt budgets across supported feature combinations ([#2671](https://github.com/ZaxbyHub/opencode-swarm/issues/2671)) ([7f125e8](https://github.com/ZaxbyHub/opencode-swarm/commit/7f125e8f751b0a2d54cb014f823e46bd47ce5efa))
* **agents:** enforce architect prompt budgets across supported feature combinations ([#2671](https://github.com/ZaxbyHub/opencode-swarm/issues/2671)) ([33ba1e0](https://github.com/ZaxbyHub/opencode-swarm/commit/33ba1e07d9f60d68774b66b2c3eaaadd515d5ea4))
* **agents:** resolve review findings ROW-1/2/3/4/7 on architect prompt budget ([b273291](https://github.com/ZaxbyHub/opencode-swarm/commit/b273291f7b4e724a7bd65c6465991a3e612a33d1))
* **council:** preserve explicit general-council stances and negated concessions ([#2578](https://github.com/ZaxbyHub/opencode-swarm/issues/2578)) ([a3a9fab](https://github.com/ZaxbyHub/opencode-swarm/commit/a3a9fabdb9466bdf8f2f28c98fc2a4fb04d52533))
* **council:** preserve explicit general-council stances and negated concessions ([#2578](https://github.com/ZaxbyHub/opencode-swarm/issues/2578)) ([235d407](https://github.com/ZaxbyHub/opencode-swarm/commit/235d407de14d9b3b8c7af57f1e644ff475c52768))
* **council:** resolve review findings F-3/F-1/N6/NUANCE/FRAG-EXPORT ([e12e5e3](https://github.com/ZaxbyHub/opencode-swarm/commit/e12e5e342842dd3f009c7087c3b5bef2e03b53d6))
* **guidance:** capability-conditional system render boundary for strict single-system providers ([#2673](https://github.com/ZaxbyHub/opencode-swarm/issues/2673)) ([69f1e52](https://github.com/ZaxbyHub/opencode-swarm/commit/69f1e520a1662a36d49823b3d4dce5bcf3cdccd9))
* **guidance:** capability-conditional system render boundary for strict single-system providers ([#2673](https://github.com/ZaxbyHub/opencode-swarm/issues/2673)) ([1f60961](https://github.com/ZaxbyHub/opencode-swarm/commit/1f609612d153ac8a1045939ae7520bf818c2012c))

## [7.180.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.179.1...v7.180.0) (2026-09-13)


### Features

* **background:** autonomous PR babysitting settling loop ([#2502](https://github.com/ZaxbyHub/opencode-swarm/issues/2502)) ([ae942a3](https://github.com/ZaxbyHub/opencode-swarm/commit/ae942a35b0814ec563aaa21163d238c8fccf2374))
* **sdd:** Spec-Kit v2 multi-feature projection with feature-scoped ids + opt-in tasks.md check-off ([#2501](https://github.com/ZaxbyHub/opencode-swarm/issues/2501)) ([0635f7f](https://github.com/ZaxbyHub/opencode-swarm/commit/0635f7f98978b85fb9c0f9b44fb8a90d9a144e92))


### Bug Fixes

* **background:** biome format pr-feedback-loop; await final subscription prime ([#2502](https://github.com/ZaxbyHub/opencode-swarm/issues/2502)) ([6dcf2b5](https://github.com/ZaxbyHub/opencode-swarm/commit/6dcf2b5a625f2e8845a928dce4f3d68424127c42))
* **background:** biome organize-imports for the canonical-root import ([#2502](https://github.com/ZaxbyHub/opencode-swarm/issues/2502)) ([856b7f5](https://github.com/ZaxbyHub/opencode-swarm/commit/856b7f56d7680133681a2b7a31abdb66f279a077))
* **background:** canonical-root keying for the settlement lock ([#2502](https://github.com/ZaxbyHub/opencode-swarm/issues/2502)) ([104b229](https://github.com/ZaxbyHub/opencode-swarm/commit/104b22936fee6090a8783aa13f32ce50914ac901))
* **sdd:** register speckit_checkoff doctor case; re-anchor citation; dehash help details ([#2501](https://github.com/ZaxbyHub/opencode-swarm/issues/2501)) ([11389bf](https://github.com/ZaxbyHub/opencode-swarm/commit/11389bff371bd7006a34238f826f6b134d5d681b))
* **state:** make live state and hydration project-owned and generation-fenced ([df8cdc1](https://github.com/ZaxbyHub/opencode-swarm/commit/df8cdc1578cbc68df77026d29b7ae39ad5b9c236))

## [7.179.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.179.0...v7.179.1) (2026-09-13)


### Bug Fixes

* **test-impact:** close bounded mutation feedback gaps ([b45b322](https://github.com/ZaxbyHub/opencode-swarm/commit/b45b322e1599130d34fc720a838ff974d77a1a45))
* **test-runner:** preserve cap decision on impact overflow ([918aaec](https://github.com/ZaxbyHub/opencode-swarm/commit/918aaec2063423b36b88882f680d2665431432a3))
* **tools:** bound impact and repo-map workflows ([dc03800](https://github.com/ZaxbyHub/opencode-swarm/commit/dc03800c58ed5e189490008e1d3d3a9b60e9eee5))
* **tools:** close PR feedback bounds and portability gaps ([8346e1e](https://github.com/ZaxbyHub/opencode-swarm/commit/8346e1e7ac7ab76515042ffcb891d4e54105254c))

## [7.179.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.178.1...v7.179.0) (2026-09-13)


### Features

* **ci:** enforce required check contract ([4bb9f8a](https://github.com/ZaxbyHub/opencode-swarm/commit/4bb9f8ac3451fd4f7aee189203fbb7ec8bd0d1cd))


### Bug Fixes

* **ci:** fetch full history for merge-group coverage ([ae8d1e3](https://github.com/ZaxbyHub/opencode-swarm/commit/ae8d1e30e6a2c9a8f3b926d9162aa43fdafd53f4))
* **pr-workflow:** terminalize orphaned lifecycle state ([8742965](https://github.com/ZaxbyHub/opencode-swarm/commit/8742965fe9554b661e1d26a44899d948b485acad))
* **repo-map:** connect the six remaining audit actions + VALID_ACTIONS consumer ratchet ([#2540](https://github.com/ZaxbyHub/opencode-swarm/issues/2540)) ([a424a7d](https://github.com/ZaxbyHub/opencode-swarm/commit/a424a7dfc0097ec8baecd8a1cfde27a5874da18d))
* **test-runner,mutation:** bounded multi-source scope + analyzer-derived mutation selection ([#2492](https://github.com/ZaxbyHub/opencode-swarm/issues/2492)) ([961ad53](https://github.com/ZaxbyHub/opencode-swarm/commit/961ad53c61a7e6c6540507f8ef984d2991ed58c9))

## [7.178.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.178.0...v7.178.1) (2026-09-12)


### Bug Fixes

* **atomic-write:** re-point WRITER_CLASSIFICATION producer citations after [#2532](https://github.com/ZaxbyHub/opencode-swarm/issues/2532) line shifts ([d7d9a13](https://github.com/ZaxbyHub/opencode-swarm/commit/d7d9a13df9e8979a79c0d711c22100117a4f3328))
* **memory:** harden cohort migration locking per review ([34d57bb](https://github.com/ZaxbyHub/opencode-swarm/commit/34d57bb3e6f680a00509c14e9bbaa8c24a86bc20))
* **memory:** serialize cohort destination migration under its live lock ([90f7f2e](https://github.com/ZaxbyHub/opencode-swarm/commit/90f7f2e2fe704f83db89a1ecff070e7fd66faeba))
* **memory:** serialize cohort destination migration under its live lock ([593596a](https://github.com/ZaxbyHub/opencode-swarm/commit/593596ab544c204653b8b2b2a70da5ec0f22592a))
* **plan-schema:** tolerate task-less in-memory phases in the phase resolver; hermetic WIRE-045 ([4dd5b39](https://github.com/ZaxbyHub/opencode-swarm/commit/4dd5b397d9f28698c61e530bebd65ca8dd2fdd77))
* **plan:** keep docs receipts verifiable across the live cursor advance ([#2532](https://github.com/ZaxbyHub/opencode-swarm/issues/2532) review) ([7f94dc5](https://github.com/ZaxbyHub/opencode-swarm/commit/7f94dc5ba403cea868f2392c16ab326a795cb5b4))
* **plan:** lazy-import scope-persistence at the Rule-2 site ([cbf6449](https://github.com/ZaxbyHub/opencode-swarm/commit/cbf6449ca6c5158712c7113df900d9574d30ed94))
* **plan:** parallel-first scheduling and phase progression use current bindings ([#2532](https://github.com/ZaxbyHub/opencode-swarm/issues/2532)) ([7a62535](https://github.com/ZaxbyHub/opencode-swarm/commit/7a62535d3d9a6d49c5a4460ed63114ff74889464))

## [7.178.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.177.1...v7.178.0) (2026-09-12)


### Features

* **dashboard:** add opt-in local mission-control dashboard over durable swarm state (issue [#2509](https://github.com/ZaxbyHub/opencode-swarm/issues/2509)) ([43e4ee3](https://github.com/ZaxbyHub/opencode-swarm/commit/43e4ee3b06e571096e8afb0b115fe0ea9741b1fa))
* **mcp:** add explicitly authorized knowledge writes ([1499a74](https://github.com/ZaxbyHub/opencode-swarm/commit/1499a74be1acbaafd48ef5982915600cd1d89dba))


### Bug Fixes

* **dashboard:** repoint delegation_cost producer citations after dispose-wiring insertion (PR [#2717](https://github.com/ZaxbyHub/opencode-swarm/issues/2717) CI round 5) ([e7ce82e](https://github.com/ZaxbyHub/opencode-swarm/commit/e7ce82e8abf565f6148a34f29cd0b174e3074b42))
* **dashboard:** resolve round-2 review findings (byte-cap JSON validity, latest-N timeline, listener ownership) ([f6eaf64](https://github.com/ZaxbyHub/opencode-swarm/commit/f6eaf6490f76c8942c3c82b2508f2d01abf5dcec))
* **summaries:** close PR-review findings PRR-001..003, 005, 010, 011 ([2e81446](https://github.com/ZaxbyHub/opencode-swarm/commit/2e81446adb00a1051cf4f1549328bba7b20e313c))
* **summaries:** durable no-overwrite summary identity across restarts ([165f6cd](https://github.com/ZaxbyHub/opencode-swarm/commit/165f6cd65836a10866ab8be64db90252d2d2c632))

## [7.177.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.177.0...v7.177.1) (2026-09-12)


### Bug Fixes

* **gates:** recover an unpersisted sounding-board APPROVED verdict (issue [#2703](https://github.com/ZaxbyHub/opencode-swarm/issues/2703)) ([e54b837](https://github.com/ZaxbyHub/opencode-swarm/commit/e54b8377f021073f60ca27a4de75113173eceeb5))

## [7.177.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.176.2...v7.177.0) (2026-09-11)


### Features

* **prm:** bound repeated hard stops with an episode state machine ([#2678](https://github.com/ZaxbyHub/opencode-swarm/issues/2678)) ([551c977](https://github.com/ZaxbyHub/opencode-swarm/commit/551c9779a6b7a184a2d29756b7f79953badf2af1))


### Bug Fixes

* **ci:** make repository validation reproducible ([2a5ca35](https://github.com/ZaxbyHub/opencode-swarm/commit/2a5ca3576f09c3d1748f599f9a41d1c46f0a2d73))
* **durable-state:** harden retention and full-auto locking ([66c785d](https://github.com/ZaxbyHub/opencode-swarm/commit/66c785dbfebf8584e2ea53e22d4e09f8ba707fae))

## [7.176.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.176.1...v7.176.2) (2026-09-11)


### Bug Fixes

* **phase-complete:** accept cursor-stamped docs receipts for the completing phase (issue [#2702](https://github.com/ZaxbyHub/opencode-swarm/issues/2702)) ([21630a0](https://github.com/ZaxbyHub/opencode-swarm/commit/21630a068bf49ca099cefec3c15062831595eb79))

## [7.176.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.176.0...v7.176.1) (2026-09-11)


### Bug Fixes

* **subprocess:** close the last unbounded git spawn sites ([#2674](https://github.com/ZaxbyHub/opencode-swarm/issues/2674)) ([9729845](https://github.com/ZaxbyHub/opencode-swarm/commit/9729845f5b16de08e604e3db5f153d6ee61da9e9))
* **subprocess:** PR-review feedback round — test hygiene + env parity ([ac23a13](https://github.com/ZaxbyHub/opencode-swarm/commit/ac23a13fe78e209be1538c79b4b8ab1e34db7f9c))

## [7.176.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.175.0...v7.176.0) (2026-09-11)


### Features

* **init:** measure and enforce the startup and first-use latency contract (issue [#2670](https://github.com/ZaxbyHub/opencode-swarm/issues/2670)) ([0db6a35](https://github.com/ZaxbyHub/opencode-swarm/commit/0db6a35eec87f43a6b98cd22c8be9ac2adaf2b2a))
* **init:** measure and enforce the startup and first-use latency contract (issue [#2670](https://github.com/ZaxbyHub/opencode-swarm/issues/2670)) ([1d7ecd6](https://github.com/ZaxbyHub/opencode-swarm/commit/1d7ecd6dcfde404fc941cd15fec6ed5d4875ca30))

## [7.175.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.174.0...v7.175.0) (2026-09-10)


### Features

* **pr-review:** prove default-path completion; architect-parent repair lever + collect-time identity (issue [#2585](https://github.com/ZaxbyHub/opencode-swarm/issues/2585)) ([d9e6c46](https://github.com/ZaxbyHub/opencode-swarm/commit/d9e6c4638a56a388c805b7b266935ec774c6e1b5))


### Bug Fixes

* **init:** make optional automation-status startup failures nonfatal (issue [#2669](https://github.com/ZaxbyHub/opencode-swarm/issues/2669)) ([32e7fc4](https://github.com/ZaxbyHub/opencode-swarm/commit/32e7fc41a7a55979c6fbda047e2af99bc8cc212a))
* **recovery:** classify task recovery status and link repair receipts to predecessors ([2b7e5fb](https://github.com/ZaxbyHub/opencode-swarm/commit/2b7e5fb297dca2e5b8a6536362f1c3f0d2604111))
* **recovery:** close PR-review findings PRR-001..004 (issue [#2665](https://github.com/ZaxbyHub/opencode-swarm/issues/2665)) ([dec357f](https://github.com/ZaxbyHub/opencode-swarm/commit/dec357f09c46d850f2f73046344c242e7217a199))

## [7.174.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.173.1...v7.174.0) (2026-09-10)


### Features

* **review:** enforce routing and finding settlement ([f2f1a37](https://github.com/ZaxbyHub/opencode-swarm/commit/f2f1a37cc7f1c2a4335a908cd69300fd41162b08))


### Bug Fixes

* **pr-review:** default omitted findings to empty ([64dfffa](https://github.com/ZaxbyHub/opencode-swarm/commit/64dfffa9166d9508ffe268eadcfffdffa34c10b7))
* **pr-review:** preserve critic settlement diagnostics ([2a29d78](https://github.com/ZaxbyHub/opencode-swarm/commit/2a29d7872a2f383225021b0d83dec3496dd40997))

## [7.173.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.173.0...v7.173.1) (2026-09-09)


### Bug Fixes

* **settlement:** close 2508 review feedback ([e7982bd](https://github.com/ZaxbyHub/opencode-swarm/commit/e7982bdc4f54a68bbf6b5343bb16c22d3cd813e8))

## [7.173.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.172.4...v7.173.0) (2026-09-09)


### Features

* **settlement:** merge safety and two-step destructive purge ([#2508](https://github.com/ZaxbyHub/opencode-swarm/issues/2508)) ([ed75450](https://github.com/ZaxbyHub/opencode-swarm/commit/ed754505d3d2ff23f9bfd0faf6adfdfb09a07ca7))


### Bug Fixes

* **guardrails:** keep mandatory lifecycle bookkeeping active and record every Stage A attribution route ([8fb7cb7](https://github.com/ZaxbyHub/opencode-swarm/commit/8fb7cb73a9025b21e6369c0c3ba63f4276256aba))
* **guardrails:** restore fail-closed shell-write identity gate and factory config contract ([21416a7](https://github.com/ZaxbyHub/opencode-swarm/commit/21416a788527af1dac87b7f06a6a6b06bac76271))
* **settlement:** worktree-match recovery reconciliation, citation re-anchors, digest hardening ([#2682](https://github.com/ZaxbyHub/opencode-swarm/issues/2682) review) ([bc4329c](https://github.com/ZaxbyHub/opencode-swarm/commit/bc4329c34a983d1a96244d8df6b98a151c8275b9))

## [7.172.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.172.3...v7.172.4) (2026-09-09)


### Bug Fixes

* **ci:** close PR feedback for advisory runtime hardening ([c449f1b](https://github.com/ZaxbyHub/opencode-swarm/commit/c449f1be5202bf874e561911ad8522d7cd5192b5))
* **ci:** harden advisory runtime follow-ups ([a1472fa](https://github.com/ZaxbyHub/opencode-swarm/commit/a1472fac191a6b5d7e9c0bf60b10203c1a71209a))

## [7.172.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.172.2...v7.172.3) (2026-09-09)


### Bug Fixes

* **pr-review:** typed liveness terminal class for accepted-then-dead, stale and cancelled lanes (issue [#2615](https://github.com/ZaxbyHub/opencode-swarm/issues/2615)) ([3ea01cb](https://github.com/ZaxbyHub/opencode-swarm/commit/3ea01cbc736234f34957ffb16f24c24bcc5d8ca7))
* **pr-review:** typed liveness terminal class for accepted-then-dead, stale and cancelled lanes (issue [#2615](https://github.com/ZaxbyHub/opencode-swarm/issues/2615)) ([283b019](https://github.com/ZaxbyHub/opencode-swarm/commit/283b019772100744dc5b538f44c4434f74948396))

## [7.172.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.172.1...v7.172.2) (2026-09-09)


### Bug Fixes

* **ci:** harden issue pipeline publication ([701e628](https://github.com/ZaxbyHub/opencode-swarm/commit/701e628206badece23c92fefd941a778973b2c84))
* **ci:** reject malformed issue URL paths ([67baf88](https://github.com/ZaxbyHub/opencode-swarm/commit/67baf88b6e0e5d83ffe0ff8d01995a1db5f402df))
* **dispatch:** refuse unregistered lane agents at dispatch time (issue [#2614](https://github.com/ZaxbyHub/opencode-swarm/issues/2614)) ([ba38728](https://github.com/ZaxbyHub/opencode-swarm/commit/ba38728ac6f707b443abea5afb9decfd9220689d))
* **dispatch:** refuse unregistered lane agents at dispatch time (issue [#2614](https://github.com/ZaxbyHub/opencode-swarm/issues/2614)) ([eb45127](https://github.com/ZaxbyHub/opencode-swarm/commit/eb45127ce3fa05662d41583f89903fe4cfa02843))

## [7.172.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.172.0...v7.172.1) (2026-09-09)


### Bug Fixes

* **plan:** ledger-first recovery, fatal bootstrap decode, snapshot validation, save verification ([#2531](https://github.com/ZaxbyHub/opencode-swarm/issues/2531)) ([9811f52](https://github.com/ZaxbyHub/opencode-swarm/commit/9811f52c33930de710e490afa08603ec207adfbb))

## [7.172.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.171.2...v7.172.0) (2026-09-09)


### Features

* **ci:** gated implementation pipeline GitHub Action ([#2498](https://github.com/ZaxbyHub/opencode-swarm/issues/2498)) ([81f3623](https://github.com/ZaxbyHub/opencode-swarm/commit/81f36230c4f92cd7584c0b776926fe7733e43aad))
* **mcp:** read-only MCP verification surface over stdio ([#2499](https://github.com/ZaxbyHub/opencode-swarm/issues/2499)) ([3199c3c](https://github.com/ZaxbyHub/opencode-swarm/commit/3199c3cd69d25044f30ee98066379132fac29fa4))


### Bug Fixes

* **ci:** close [#2650](https://github.com/ZaxbyHub/opencode-swarm/issues/2650) review feedback — distinct publish exits, PR reuse, timeouts, pinned posture ([8413169](https://github.com/ZaxbyHub/opencode-swarm/commit/84131697a8b40773c883725ad4633505189a8325))
* **delegation:** preserve read uncertainty, truthful recovery status ([aa876ab](https://github.com/ZaxbyHub/opencode-swarm/commit/aa876ab146779faa57b8d67d58e44c539f40fd37))
* **pr-review:** resolve validated findings from swarm review ([db9bbf3](https://github.com/ZaxbyHub/opencode-swarm/commit/db9bbf38ebdedaf2c3efc9a9dd62edeba8cd9f70))
* **test:** canonicalize the pipeline test's cross-repo tmpdir (FR-011) ([4104565](https://github.com/ZaxbyHub/opencode-swarm/commit/4104565730dcdc0599c5640ec0fd32120199d6e9))
* **test:** compose-test escape input must not embed the project root ([433d59c](https://github.com/ZaxbyHub/opencode-swarm/commit/433d59c2fcf37b61436257d44597cdeffc606bf7))
* **test:** repair two latent diff.test.ts defects the dash guard exposed ([ff9edd3](https://github.com/ZaxbyHub/opencode-swarm/commit/ff9edd32ec23806e6f9c3ab5f87994c0878c0e5a))

## [7.171.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.171.1...v7.171.2) (2026-09-08)


### Bug Fixes

* **retention:** refresh registry for current parity paths ([2521754](https://github.com/ZaxbyHub/opencode-swarm/commit/2521754f9c29aeae926ee676306f4086c07ef6b8))
* **sqlite:** qualify observability and legacy parity ([00a34a9](https://github.com/ZaxbyHub/opencode-swarm/commit/00a34a9c13de55c3996930e5c3130ff2e5896b18))

## [7.171.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.171.0...v7.171.1) (2026-09-08)


### Bug Fixes

* **observability:** suppress live/import double-counting and prove SQLite parity ([#2487](https://github.com/ZaxbyHub/opencode-swarm/issues/2487)) ([4230171](https://github.com/ZaxbyHub/opencode-swarm/commit/42301715a9d8e341d83ada5890d699b7c9fd3d5a))
* **pr-review:** complete PR-workflow transition authority and critic settlement wiring ([0b58097](https://github.com/ZaxbyHub/opencode-swarm/commit/0b58097456847f33129eb8a355c4a2de8544e907))

## [7.171.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.170.2...v7.171.0) (2026-09-08)


### Features

* **training:** consented training vault and governed dataset export ([#2486](https://github.com/ZaxbyHub/opencode-swarm/issues/2486)) ([61ca75b](https://github.com/ZaxbyHub/opencode-swarm/commit/61ca75bc02956831426089762a8d944a6e2eabc2))

## [7.170.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.170.1...v7.170.2) (2026-09-07)


### Bug Fixes

* **host-contract:** route task tool-id comparisons through shared isTaskToolId boundary (issue [#2529](https://github.com/ZaxbyHub/opencode-swarm/issues/2529)) ([4cc1962](https://github.com/ZaxbyHub/opencode-swarm/commit/4cc1962f623de74b538b3824eeac82fcbc4c75da))

## [7.170.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.170.0...v7.170.1) (2026-09-07)


### Bug Fixes

* **knowledge:** bound reviewer directives_to_verify block to one obligation per entry ([78d99d5](https://github.com/ZaxbyHub/opencode-swarm/commit/78d99d5a1637988210d5b66510ee38bfdb784fd8))
* **knowledge:** bound reviewer directives_to_verify block to one obligation per entry ([dae54a3](https://github.com/ZaxbyHub/opencode-swarm/commit/dae54a3710446ade6a870af4cd916a866bdb83ab)), closes [#2628](https://github.com/ZaxbyHub/opencode-swarm/issues/2628)
* **knowledge:** close PR [#2636](https://github.com/ZaxbyHub/opencode-swarm/issues/2636) review findings (contradicted remediation, hard-tail budget, parser hardening) ([31c972e](https://github.com/ZaxbyHub/opencode-swarm/commit/31c972ec7b03d46fc191da447d00697bdd2d181c))

## [7.170.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.169.0...v7.170.0) (2026-09-07)


### Features

* **ci:** ship advisory headless CI with a host-decoupled runtime ([#2497](https://github.com/ZaxbyHub/opencode-swarm/issues/2497)) ([a5923b3](https://github.com/ZaxbyHub/opencode-swarm/commit/a5923b30f9d7806d1ca0ddac977945c9ebd5d2a3))
* **ci:** ship advisory headless CI with a host-decoupled runtime ([#2497](https://github.com/ZaxbyHub/opencode-swarm/issues/2497)) ([4436e6c](https://github.com/ZaxbyHub/opencode-swarm/commit/4436e6ca0a061712183a7ed9853aad35fdd709f8))


### Bug Fixes

* **ci:** close PR-review and Copilot findings on the advisory headless CI ([b974ef1](https://github.com/ZaxbyHub/opencode-swarm/commit/b974ef159676b22d3b270b274d5e970f8b936f0a))
* **ci:** correct merge-queue feedback evidence ([e4b51d7](https://github.com/ZaxbyHub/opencode-swarm/commit/e4b51d75c845ffde3b34ccff3b210158afe84bfa))
* **guardrails:** scope gate denial status transitions ([e0ab8b3](https://github.com/ZaxbyHub/opencode-swarm/commit/e0ab8b368f37f13dbefc37b9aaf8ebe9c0a27737))
* **guardrails:** scope gate denials by cause and action ([81e893a](https://github.com/ZaxbyHub/opencode-swarm/commit/81e893aa6fecc5d85dee50d7c5498331883462a5))
* **guardrails:** scope gate denials by cause and action ([77217e7](https://github.com/ZaxbyHub/opencode-swarm/commit/77217e72fca705c7ab717d3df91c970281c0e087))
* **sandbox:** stop emitting invalid SBPL setenv/unsetenv; apply env overrides at command level ([d0d3cbd](https://github.com/ZaxbyHub/opencode-swarm/commit/d0d3cbdd31378d52b2db4b74755fc04ddbdcbedf))

## [7.169.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.168.1...v7.169.0) (2026-09-07)


### Features

* **observability:** add bounded remote OTLP export and privacy controls ([#2485](https://github.com/ZaxbyHub/opencode-swarm/issues/2485)) ([5310dbe](https://github.com/ZaxbyHub/opencode-swarm/commit/5310dbeaf45e4d37cb5b1f2858cd440c7f0bc3ba))
* **retrieval:** add deterministic quality evaluation ([572fc62](https://github.com/ZaxbyHub/opencode-swarm/commit/572fc623a6f865aa10f2acdd47a2a1966c5945d1))
* **retrieval:** add deterministic quality evaluation ([a2f2def](https://github.com/ZaxbyHub/opencode-swarm/commit/a2f2def878d86f3f3ff8bbc509b7fc63dc719914))


### Bug Fixes

* **#2485:** re-pin registry anchors after biome formatting ([5ce163e](https://github.com/ZaxbyHub/opencode-swarm/commit/5ce163e80a29cf0fb4aa470d0b7d0770733da7d5))
* **#2485:** reclaim aged spool lines on the flush path ([890efff](https://github.com/ZaxbyHub/opencode-swarm/commit/890efffead05ff882a5b05cba2816c08c2dbad44))
* **#2485:** resolve swarm-pr-review findings (3 HIGH + mediums) ([7e49668](https://github.com/ZaxbyHub/opencode-swarm/commit/7e496687cacf956bf61d7fb509df934e99a74fc4))
* **agents:** add prompt budget safety margin ([aa1d667](https://github.com/ZaxbyHub/opencode-swarm/commit/aa1d66796443a7adcf2e239916617606d2be11ff))
* **agents:** keep feedback guidance within prompt budget ([032c224](https://github.com/ZaxbyHub/opencode-swarm/commit/032c224f9026882ff79d654e659e18c88a8fafd9))
* **ci:** restore LF checkout and document Stage A policy ([9ba9c7d](https://github.com/ZaxbyHub/opencode-swarm/commit/9ba9c7d5959a0e0abd9b3357a5727126f2f2ba2a))
* close PR feedback for graph retrieval quality ([9fdf9dd](https://github.com/ZaxbyHub/opencode-swarm/commit/9fdf9dd7ecee80506c02f5ea473f7064bffd13b8))
* **pr-workflow:** close audited publication cancellation gaps ([b31a66e](https://github.com/ZaxbyHub/opencode-swarm/commit/b31a66ea297d2118451c5b0d5ece7fdb61fc113d))
* **runtime:** bound subprocess output capture ([726346a](https://github.com/ZaxbyHub/opencode-swarm/commit/726346ab0b1cb7f5903e24523939d9088199820b))
* **runtime:** contain bounded subprocess output failures ([a7f6bc2](https://github.com/ZaxbyHub/opencode-swarm/commit/a7f6bc21fa34311ccb90bc091ce7185ec024eca8))
* **tools:** expose publication cancellation ([ef22de4](https://github.com/ZaxbyHub/opencode-swarm/commit/ef22de4f271a685f60a870768112313621afe927))
* **worktree:** ownership-gate reclamation, project-internal base with migration, durable lane owners, confirm-token purge (issue [#2527](https://github.com/ZaxbyHub/opencode-swarm/issues/2527)) ([ca4ced9](https://github.com/ZaxbyHub/opencode-swarm/commit/ca4ced940bfb60ff6120a79c21f33f82bc602290))
* **worktree:** resolve worktree ownership via dev+ino identity when path spellings diverge ([3082403](https://github.com/ZaxbyHub/opencode-swarm/commit/30824035449d3f925cba97645b0868ebfc64041b))

## [7.168.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.168.0...v7.168.1) (2026-09-07)


### Bug Fixes

* **compaction:** guard the registered host hook when hooks.compaction is disabled ([#2533](https://github.com/ZaxbyHub/opencode-swarm/issues/2533)) ([f35f785](https://github.com/ZaxbyHub/opencode-swarm/commit/f35f7856c011fed2b732e2b76f04f39151549d13))
* **compaction:** make disabled compaction safe through the registered host hook ([4ef11b7](https://github.com/ZaxbyHub/opencode-swarm/commit/4ef11b788b02c36e91439f44187980ead53d1b41))

## [7.168.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.167.2...v7.168.0) (2026-09-06)


### Features

* **plan:** migrate plan ledger to sqlite ([3b62d23](https://github.com/ZaxbyHub/opencode-swarm/commit/3b62d231a5f9c175dc593bd6745dd5e8663c9964))


### Bug Fixes

* **dispatch:** route loop guards through shared normalizer, add action-local spawn circuit and token-bucket rate limit (issue [#2507](https://github.com/ZaxbyHub/opencode-swarm/issues/2507)) ([0a75664](https://github.com/ZaxbyHub/opencode-swarm/commit/0a75664035adc1807f0e1a512eb2f71179f8b59e))
* **worktree:** verify late-settle lane session teardown and reclaim stranded lanes ([#2599](https://github.com/ZaxbyHub/opencode-swarm/issues/2599)) ([a4abcad](https://github.com/ZaxbyHub/opencode-swarm/commit/a4abcadaaf2c8bd1a09b7b486f1d6ad93f46bcb2))

## [7.167.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.167.1...v7.167.2) (2026-09-06)


### Bug Fixes

* **dispatch:** invalidate stale manifest-root cache ([dda1b88](https://github.com/ZaxbyHub/opencode-swarm/commit/dda1b882678653f32f2de6a56917b9375dbd9321))

## [7.167.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.167.0...v7.167.1) (2026-09-06)


### Bug Fixes

* **release:** automate safe release-fragment cleanup ([1da9b2f](https://github.com/ZaxbyHub/opencode-swarm/commit/1da9b2f710d598fc64bd509265957d7f34545497))
* **release:** harden cleanup provenance and CI gates ([0a7eb40](https://github.com/ZaxbyHub/opencode-swarm/commit/0a7eb40010e7fa7388c97b7637d1d21fbd858cf6))

## [7.167.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.166.4...v7.167.0) (2026-09-06)


### Features

* **pr-workflow:** add lane-liveness timeout watchdog and stall detection ([4dedf45](https://github.com/ZaxbyHub/opencode-swarm/commit/4dedf4568b9b2faa60fa6df764bbdf1f9cc17053))
* **pr-workflow:** add lane-liveness watchdog with unified horizon (issue [#2506](https://github.com/ZaxbyHub/opencode-swarm/issues/2506)) ([004531d](https://github.com/ZaxbyHub/opencode-swarm/commit/004531d3f233bd4c549161f0fd16a362a84273e6))


### Bug Fixes

* **dispatch:** require provable non-acceptance for lane-launch failover (issue [#2473](https://github.com/ZaxbyHub/opencode-swarm/issues/2473)) ([4c91715](https://github.com/ZaxbyHub/opencode-swarm/commit/4c91715a43384be20aabd9b7ba273febe3fc1383))
* **pr-workflow:** close lane-liveness review findings (round 2) ([5161910](https://github.com/ZaxbyHub/opencode-swarm/commit/5161910f6cda90fe36813ab85333a529fa1726c8))
* **pr-workflow:** restore 'settled' verb in deadline disclosure arm ([c4d5b05](https://github.com/ZaxbyHub/opencode-swarm/commit/c4d5b05fdae642819f7b36ea1bf94bbe35730725))
* **pr-workflow:** thread resolved lane-liveness policy into gate completion call ([57bd689](https://github.com/ZaxbyHub/opencode-swarm/commit/57bd689729b53c74b2171a11c81b456aabd82a29))

## [7.166.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.166.3...v7.166.4) (2026-09-05)


### Bug Fixes

* **skills:** close PR-review findings on host-executability guardrails ([2f4175e](https://github.com/ZaxbyHub/opencode-swarm/commit/2f4175eed616a26d27649dca6fdc99146fbf6bd3))
* **skills:** make first-class skills executable across supported hosts ([c262842](https://github.com/ZaxbyHub/opencode-swarm/commit/c262842c88b5c24867545d603bfa72c6ed25ac5b))

## [7.166.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.166.2...v7.166.3) (2026-09-05)


### Bug Fixes

* **retention:** bound every residual durable stream ([#2483](https://github.com/ZaxbyHub/opencode-swarm/issues/2483)) ([0b83962](https://github.com/ZaxbyHub/opencode-swarm/commit/0b8396245b98d3e835c8d8888f92d899d35f2cde))

## [7.166.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.166.1...v7.166.2) (2026-09-05)


### Bug Fixes

* **runtime:** remove hot-path stalls and make the plugin lifecycle restart-safe ([c0ac0df](https://github.com/ZaxbyHub/opencode-swarm/commit/c0ac0df278c46eed6774d58b78ea9a4a6d4cb0c7))

## [7.166.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.166.0...v7.166.1) (2026-09-05)


### Bug Fixes

* **security:** close PR-review findings on trust-boundary hardening ([a187bb6](https://github.com/ZaxbyHub/opencode-swarm/commit/a187bb68707b70445afe2b85d05557545206623f))
* **security:** harden executable, git-ref, and config trust boundaries ([#2476](https://github.com/ZaxbyHub/opencode-swarm/issues/2476)) ([ae65531](https://github.com/ZaxbyHub/opencode-swarm/commit/ae655310b4af7edbfdb709c0bff46996a042e71a))
* **security:** harden executable, git-ref, and config trust boundaries ([#2476](https://github.com/ZaxbyHub/opencode-swarm/issues/2476)) ([5bb691b](https://github.com/ZaxbyHub/opencode-swarm/commit/5bb691b7c08a6fd7a965335fee4735bf923c5124))

## [7.166.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.165.0...v7.166.0) (2026-09-05)


### Features

* **observability:** sqlite-native event sink and /swarm report ([#2482](https://github.com/ZaxbyHub/opencode-swarm/issues/2482)) ([06b1cfe](https://github.com/ZaxbyHub/opencode-swarm/commit/06b1cfe7d9cfd952af3b98b8508687619d4761e7))


### Bug Fixes

* **observability:** address PR [#2571](https://github.com/ZaxbyHub/opencode-swarm/issues/2571) review findings (2571-r1) ([cee95e8](https://github.com/ZaxbyHub/opencode-swarm/commit/cee95e8a48efd7fe64ea48708c6277a512b78214))
* **pr-monitor:** close review findings on refusal accounting, recovery tests, and diagnostics ([6d48eb4](https://github.com/ZaxbyHub/opencode-swarm/commit/6d48eb48cb84e4cca5c842a1764836587239a6f7))
* **recovery:** make recovery state actionable and circuit-safe ([#2471](https://github.com/ZaxbyHub/opencode-swarm/issues/2471)) ([9a8df72](https://github.com/ZaxbyHub/opencode-swarm/commit/9a8df726f5207f3a7fdd0622835580e33d238471))
* **sandbox:** ship and verify the Windows native sandbox boundary ([#2475](https://github.com/ZaxbyHub/opencode-swarm/issues/2475)) ([7c67070](https://github.com/ZaxbyHub/opencode-swarm/commit/7c670705b48def24d37e59a25e53d4ee20a7539c))
* **test:** biome-canonical formatting in tool-policy cap reclaim (505 lines) ([927cedf](https://github.com/ZaxbyHub/opencode-swarm/commit/927cedf9b825829f3855f7a7e9df945f43fc7c7d))

## [7.165.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.13...v7.165.0) (2026-09-04)


### Features

* **issue-tracer:** v3 acceptance-check-driven protocol with validated gates ([1eaa37a](https://github.com/ZaxbyHub/opencode-swarm/commit/1eaa37a49646733e98e3a8d6e4420540ab19f1ff))

## [7.164.13](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.12...v7.164.13) (2026-09-04)


### Bug Fixes

* **#2493:** correct CLI, command docs, install, and first-run activation ([859110b](https://github.com/ZaxbyHub/opencode-swarm/commit/859110bee43228f3eb23fd12c6dc436646bee611))
* **cli,commands,status:** close swarm-pr-review + PR-comment findings on [#2493](https://github.com/ZaxbyHub/opencode-swarm/issues/2493) ([230fe35](https://github.com/ZaxbyHub/opencode-swarm/commit/230fe35cdd4e5d5051e4fd4c134b9810be1baf6e))
* **repo-graph:** align temp writer citation ([0687738](https://github.com/ZaxbyHub/opencode-swarm/commit/068773899944c3973196f3e8381a14a76432358d))
* **repo-graph:** harden warm indexed paths ([cd78a1d](https://github.com/ZaxbyHub/opencode-swarm/commit/cd78a1d35cbdffb405acccbe94cc0ca5ac8b581f))
* **repo-graph:** harden warm indexed paths ([e86eb11](https://github.com/ZaxbyHub/opencode-swarm/commit/e86eb114287e6fb166646163a3964d7ade51d84d))

## [7.164.12](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.11...v7.164.12) (2026-09-04)


### Bug Fixes

* **coordination:** avoid opening sqlite for missing epic db ([8a849fb](https://github.com/ZaxbyHub/opencode-swarm/commit/8a849fb4bdc35785424dba99a83a980d05f8a535))
* **coordination:** harden epic probe and authority fixtures ([f48b581](https://github.com/ZaxbyHub/opencode-swarm/commit/f48b581a9097e5178c8b3d24f1f73c1113af3eb6))
* **coordination:** make cross-process state atomic ([d158a34](https://github.com/ZaxbyHub/opencode-swarm/commit/d158a3480970ace4fe98104487ddbd5b1ce12669))
* **coordination:** route epic projection through atomic writer ([b50b715](https://github.com/ZaxbyHub/opencode-swarm/commit/b50b715c3c38ea9037d876af873de6d37ece685c))

## [7.164.11](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.10...v7.164.11) (2026-09-04)


### Bug Fixes

* **gates:** correct default execution-gate semantics and corrupt-evidence handling ([9a852f4](https://github.com/ZaxbyHub/opencode-swarm/commit/9a852f4e386b5a9695a495e8ec339ccc40d8846c))
* **gates:** correct default execution-gate semantics and corrupt-evidence handling ([#2470](https://github.com/ZaxbyHub/opencode-swarm/issues/2470)) ([2894402](https://github.com/ZaxbyHub/opencode-swarm/commit/28944021848e80c1bd211fb88a35f58abc3b55ac))
* **review:** close PR [#2557](https://github.com/ZaxbyHub/opencode-swarm/issues/2557) review findings and probe-validated pre-existing gaps ([d0cbfcd](https://github.com/ZaxbyHub/opencode-swarm/commit/d0cbfcd57c1024ea5f98f8964c61919fa8efd599))
* **test:** use canonicalMkdtemp in new gate-audit availability test (FR-011) ([cb514de](https://github.com/ZaxbyHub/opencode-swarm/commit/cb514de1a3610b28813a7d22675c114370382677))

## [7.164.10](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.9...v7.164.10) (2026-09-03)


### Bug Fixes

* **hooks:** deliver plugin guidance on host-rendered user-role carriers ([#2526](https://github.com/ZaxbyHub/opencode-swarm/issues/2526)) ([4818019](https://github.com/ZaxbyHub/opencode-swarm/commit/4818019bb7e6a40cdd10c7a0dfb69e784c27060e))

## [7.164.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.8...v7.164.9) (2026-09-03)


### Bug Fixes

* **agents:** enforce per-agent tool boundaries via host permission blocks ([62c8294](https://github.com/ZaxbyHub/opencode-swarm/commit/62c8294ecadb9d0248640266a39733d0d69f79f5))

## [7.164.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.7...v7.164.8) (2026-09-03)


### Bug Fixes

* **db:** return a Changes-shaped object from the node adapter's no-bindings run() ([3a95533](https://github.com/ZaxbyHub/opencode-swarm/commit/3a95533dd4c2f1e07af5fd67bf0fd9c1d5017f96))

## [7.164.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.6...v7.164.7) (2026-09-03)


### Bug Fixes

* **path-identity:** canonicalize project filesystem identity ([2a6e4be](https://github.com/ZaxbyHub/opencode-swarm/commit/2a6e4be0c20c4d38ec4d287d2a9c9f0157519fc7))
* **path-identity:** harden Windows containment ([246f0b5](https://github.com/ZaxbyHub/opencode-swarm/commit/246f0b57cf524b76ef9ad0f5e5047c65fb7fb0d7))
* **path-identity:** preserve compatibility and strengthen feedback coverage ([022f2a8](https://github.com/ZaxbyHub/opencode-swarm/commit/022f2a8e0c63aaa04062caaedbbd88621dd4c851))
* **scope:** recover legacy bindings through aliases ([a7fe40e](https://github.com/ZaxbyHub/opencode-swarm/commit/a7fe40ee186b38e436de18aad5993b03f4c58f70))
* **task-gate-evidence:** close PR feedback findings ([5eb96f3](https://github.com/ZaxbyHub/opencode-swarm/commit/5eb96f3e393ccd6038a834f560150adc259b1601))
* **task-gate-evidence:** recover receipt-less gate repairs ([b4ce0a3](https://github.com/ZaxbyHub/opencode-swarm/commit/b4ce0a3812306e0ce24a7551acda42800221fc81))
* **tests:** preserve fixture containment under platform spies ([5ac3a2c](https://github.com/ZaxbyHub/opencode-swarm/commit/5ac3a2c911d077b2fca08f1b5e106dd88b8a698a))

## [7.164.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.5...v7.164.6) (2026-09-03)


### Bug Fixes

* **pr-workflow:** restore review and feedback end to end ([6667541](https://github.com/ZaxbyHub/opencode-swarm/commit/666754119f5e3533e2ff2e0c6b66f0f81b399323))

## [7.164.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.4...v7.164.5) (2026-09-03)


### Bug Fixes

* **config:** wire the gates.* section through to the gate tools ([81281a6](https://github.com/ZaxbyHub/opencode-swarm/commit/81281a679f3db0fae0c432f34c1f66f9d021bc53))
* **lint:** drop the useless continue in the malformed-glob catch ([179c64a](https://github.com/ZaxbyHub/opencode-swarm/commit/179c64a82444a44272b5beda9afbed5204108fe2))
* **observability:** repoint delegation_cost producer citations after main merge ([ee5558e](https://github.com/ZaxbyHub/opencode-swarm/commit/ee5558e4b259e290dcd6a34c1330b04ca957ba6f))

## [7.164.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.3...v7.164.4) (2026-09-03)


### Bug Fixes

* **plan-critic:** one baseline hash definition ends spurious BASELINE DRIFT ([4c5efdc](https://github.com/ZaxbyHub/opencode-swarm/commit/4c5efdcd06bfddfac109c980cdcb9e0de1be3e6e))
* **plan-critic:** one baseline hash definition ends spurious BASELINE DRIFT ([#2523](https://github.com/ZaxbyHub/opencode-swarm/issues/2523)) ([8aed01c](https://github.com/ZaxbyHub/opencode-swarm/commit/8aed01ca52ede37b64cf0699dcf4f9f91ccb480b))

## [7.164.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.2...v7.164.3) (2026-09-02)


### Bug Fixes

* Rewrite AGENTS.md invariant 11 (tool registration) to match the compile-enforced manifest, close the barrel-export gap ([#1643](https://github.com/ZaxbyHub/opencode-swarm/issues/1643)) ([c02ef58](https://github.com/ZaxbyHub/opencode-swarm/commit/c02ef58e886f7c141d7c7cc503eb3ee9b9306f16))

## [7.164.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.1...v7.164.2) (2026-09-02)


### Bug Fixes

* **task-id:** preserve explicit attribution without plan context ([81d2524](https://github.com/ZaxbyHub/opencode-swarm/commit/81d25243b801832446ba656f9cf35a4f4cb2c833))
* **workflow:** wire graph-first task attribution ([d5faff0](https://github.com/ZaxbyHub/opencode-swarm/commit/d5faff0c864a1c504d1c75d9b37e211f7f623207))

## [7.164.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.164.0...v7.164.1) (2026-09-02)


### Bug Fixes

* **pr-workflow:** restore review and feedback execution ([252c35d](https://github.com/ZaxbyHub/opencode-swarm/commit/252c35d1427a6c16670370c8a41b519cdd6088ba))

## [7.164.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.163.1...v7.164.0) (2026-09-02)


### Features

* **db:** establish the sqlite durable-state foundation and migrate low-risk stores ([7e7cfa5](https://github.com/ZaxbyHub/opencode-swarm/commit/7e7cfa5fe6be857e8b1b398416577a3981455657))

## [7.163.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.163.0...v7.163.1) (2026-09-02)


### Bug Fixes

* **ci:** root-fix filesystem, process, and test-isolation flakes (issue [#2477](https://github.com/ZaxbyHub/opencode-swarm/issues/2477)) ([2d36049](https://github.com/ZaxbyHub/opencode-swarm/commit/2d36049fa760dc5959452463e66f2ace32430679))
* **test:** close pr-review findings on [#2514](https://github.com/ZaxbyHub/opencode-swarm/issues/2514) — seam fidelity, teardown isolation, gate hardening ([f20e104](https://github.com/ZaxbyHub/opencode-swarm/commit/f20e10423afa398fe847c9cc8bbe9b38ee93d628))

## [7.163.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.162.1...v7.163.0) (2026-09-02)


### Features

* **council:** emit observability events for every council attempt and accepted transition ([9360f3b](https://github.com/ZaxbyHub/opencode-swarm/commit/9360f3b87885defa14e950a31111f434cef336ce))

## [7.162.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.162.0...v7.162.1) (2026-09-02)


### Bug Fixes

* **pr-review:** typed reducer decomposition and recurrence guardrails (PR 5/5, issue [#2385](https://github.com/ZaxbyHub/opencode-swarm/issues/2385)) ([ae7fc72](https://github.com/ZaxbyHub/opencode-swarm/commit/ae7fc72b31bde55f0f236eed3f79067585754863))

## [7.162.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.161.1...v7.162.0) (2026-09-02)


### Features

* **memory:** add durable related memory links ([c627f63](https://github.com/ZaxbyHub/opencode-swarm/commit/c627f637efc9482d0740e0824791d35f5306ed1f))

## [7.161.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.161.0...v7.161.1) (2026-09-01)


### Bug Fixes

* **plan-critic:** resolve inherited critic model preflight ([58d4da7](https://github.com/ZaxbyHub/opencode-swarm/commit/58d4da7d7d4f164921d9ccdc2bfcff1cb32e3b1e))
* **skills:** close PR [#2457](https://github.com/ZaxbyHub/opencode-swarm/issues/2457) post-merge review follow-ups (plan-freeze catch-all, evidence scoping audit trail) ([a76b93a](https://github.com/ZaxbyHub/opencode-swarm/commit/a76b93ad4d2db901a8a7c81afbf66ec850835a05))

## [7.161.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.160.2...v7.161.0) (2026-09-01)


### Features

* **repo-graph:** add hybrid retrieval router ([25c06cc](https://github.com/ZaxbyHub/opencode-swarm/commit/25c06cc08bf177088e833dc768b40cb5c7129864))


### Bug Fixes

* **observability:** unify task and lane lifecycle with exactly-once terminals ([dc374ca](https://github.com/ZaxbyHub/opencode-swarm/commit/dc374ca652543ca312644be8075aa2f63c2a635f))
* **repo-graph:** close retrieval router feedback ([c2c43a3](https://github.com/ZaxbyHub/opencode-swarm/commit/c2c43a30c43c62f8603a19a397986e62320be478))
* **timeout:** harden abort timeout recurrence guard ([a418b9b](https://github.com/ZaxbyHub/opencode-swarm/commit/a418b9b747a84572e155d476414f20947b45cb7e))

## [7.160.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.160.1...v7.160.2) (2026-09-01)


### Bug Fixes

* **build:** prefer repository-safe build commands ([53cb39c](https://github.com/ZaxbyHub/opencode-swarm/commit/53cb39ce8e6426d8ee6eac42d7037bb6029465b1))

## [7.160.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.160.0...v7.160.1) (2026-09-01)


### Bug Fixes

* **pr-review:** make temp roots project roots ([a32d72b](https://github.com/ZaxbyHub/opencode-swarm/commit/a32d72b1a8dd476403d4f9f878131e4c2e5b48ee))
* **sast:** close PR [#2443](https://github.com/ZaxbyHub/opencode-swarm/issues/2443) review findings — evidence truncation flags, test hardening, citation precision ([2e57cb6](https://github.com/ZaxbyHub/opencode-swarm/commit/2e57cb6e24602090b5e150c51701f9a9b70452d8))

## [7.160.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.159.3...v7.160.0) (2026-09-01)


### Features

* **observability:** expose model-limit provenance and wire learning-health alarms ([e090cb0](https://github.com/ZaxbyHub/opencode-swarm/commit/e090cb0c3e1dfe104b9676034d8c63854d3b57e7))
* **repo-map:** KG-15 route, data, security, and test graph packs (route_trace, data_trace, test_pack) ([3d220ef](https://github.com/ZaxbyHub/opencode-swarm/commit/3d220ef1c2f4dcf7e3f2315928f3c0a251a2d9d0))

## [7.159.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.159.2...v7.159.3) (2026-09-01)


### Bug Fixes

* **skill-usage:** clamp retention cutoff against poisoned future timestamps ([4a94432](https://github.com/ZaxbyHub/opencode-swarm/commit/4a9443233593841873afb848ead53fa4364d60a5))
* **skill-usage:** clamp retention cutoff against poisoned future timestamps ([0dae736](https://github.com/ZaxbyHub/opencode-swarm/commit/0dae7360056ebbc95d15206c02047fdb02c1a544))

## [7.159.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.159.1...v7.159.2) (2026-08-31)


### Bug Fixes

* **sast:** reflow-match moved baseline findings and gate absorption behind audited triage ([#2302](https://github.com/ZaxbyHub/opencode-swarm/issues/2302)) ([5da92f5](https://github.com/ZaxbyHub/opencode-swarm/commit/5da92f5de1f2759b45b9d2bf6f0edfad6050b31d))
* **sast:** reflow-match moved baseline findings and gate absorption behind audited triage ([#2302](https://github.com/ZaxbyHub/opencode-swarm/issues/2302)) ([f3ceedb](https://github.com/ZaxbyHub/opencode-swarm/commit/f3ceedbca2f4912494d9227fcbaef6603602029a))

## [7.159.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.159.0...v7.159.1) (2026-08-30)


### Bug Fixes

* **cost-accounting:** preserve provider cost provenance ([3283f02](https://github.com/ZaxbyHub/opencode-swarm/commit/3283f020c9d6e54fd3e88ba737734322c4f40297))

## [7.159.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.158.1...v7.159.0) (2026-08-30)


### Features

* **config:** generate JSON Schema and complete configuration.md key reference from PluginConfigSchema ([ebeaa9b](https://github.com/ZaxbyHub/opencode-swarm/commit/ebeaa9b84e7d8ede68f2bb7f676125f2f8406aea))
* **config:** generate JSON Schema and complete configuration.md key reference from PluginConfigSchema ([23a55bd](https://github.com/ZaxbyHub/opencode-swarm/commit/23a55bd1249c9b1c983665f72c901e51a23c7845))
* **repo-map:** KG-14 expanded graph query actions (symbol, impact, diff, explain, health summaries) ([26ecc57](https://github.com/ZaxbyHub/opencode-swarm/commit/26ecc57767420bfca1ba8ff96b2e8fe4f94c9bf4))
* **repo-map:** KG-14 expanded graph query actions (symbol, impact, diff, explain, health summaries) ([739e214](https://github.com/ZaxbyHub/opencode-swarm/commit/739e214c037c435eb8c204be11ff864896d25be5)), closes [#1535](https://github.com/ZaxbyHub/opencode-swarm/issues/1535)


### Bug Fixes

* **cli:** re-anchor retention registry and docs after writer removal ([be74bd9](https://github.com/ZaxbyHub/opencode-swarm/commit/be74bd9aaee5e42e8661b3cbaf095457df459209))
* **cli:** stop auto-creating empty project override config ([af3899b](https://github.com/ZaxbyHub/opencode-swarm/commit/af3899b961c969356e53b2576864fa317ca35b8e))
* **close:** finalize feedback follow-up ([258bb2c](https://github.com/ZaxbyHub/opencode-swarm/commit/258bb2c2ef9aff2c02c800a1195bb9676ff3a227))
* **close:** refresh archive summary and curation audit ([046acc3](https://github.com/ZaxbyHub/opencode-swarm/commit/046acc3ddb21fbf6353f88244794dc2cfce024d4))
* **config-doctor:** add $schema validation case for the every-key coverage ratchet ([d8b2281](https://github.com/ZaxbyHub/opencode-swarm/commit/d8b2281d55f6b2140120513ccd636c7ed08304ac))
* **config:** close PR-review findings — malformed $schema containment, legacy-key warning accuracy, citation ratchet, test/docs polish ([f1a8a03](https://github.com/ZaxbyHub/opencode-swarm/commit/f1a8a038a04912dab73bdc46b08c867e801c33c6))
* **curation:** audit finalize skips and refresh archive summary ([8c6186c](https://github.com/ZaxbyHub/opencode-swarm/commit/8c6186c4d557913e522740ac7642f70c05344017))
* **curation:** audit finalize skips and refresh archive summary ([e96aecf](https://github.com/ZaxbyHub/opencode-swarm/commit/e96aecfaf081c6172122066c9f338e41768dcc5a))
* **repo-map:** close swarm-pr-review + owner review findings on KG-14 actions ([200c918](https://github.com/ZaxbyHub/opencode-swarm/commit/200c918d67872e585b08425520c6e0d3edd27923))
* **retention:** refresh close lifecycle citation anchors ([f8fdd32](https://github.com/ZaxbyHub/opencode-swarm/commit/f8fdd323132821c3cd1ecdba642c5114e3f00b20))
* **scripts:** correct loadJsonc reader citation to loadJson (:268) ([ff84ddf](https://github.com/ZaxbyHub/opencode-swarm/commit/ff84ddf27f3b2c88e267a61d4fcb416d5a68b3b0))
* **tests:** import CONFIG_SCHEMA_REF for the ported 11b schema assertion ([1f9de38](https://github.com/ZaxbyHub/opencode-swarm/commit/1f9de3801d871a6ccb34228e6c346728a44e6b38))
* **test:** use canonicalMkdtemp in runtime no-write test ([50d25a2](https://github.com/ZaxbyHub/opencode-swarm/commit/50d25a20e2f562e72a86453444e518ede8c84bb0))

## [7.158.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.158.0...v7.158.1) (2026-08-30)


### Bug Fixes

* **pr-monitor:** compact subscription snapshots and bound reads ([c53eaa5](https://github.com/ZaxbyHub/opencode-swarm/commit/c53eaa52094b34d0cce7500e8819d630ae9dd5e1))

## [7.158.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.157.1...v7.158.0) (2026-08-30)


### Features

* **pr-review:** terminal N-of-6 settlement, typed critic routing, and audited armed recovery ([24b7de8](https://github.com/ZaxbyHub/opencode-swarm/commit/24b7de83c8c9454b1322bea0568aa2e42c026709))

## [7.157.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.157.0...v7.157.1) (2026-08-30)


### Bug Fixes

* bound repo graph source reads ([1edf095](https://github.com/ZaxbyHub/opencode-swarm/commit/1edf09514c95de1691ad62b8b0a241294a4a726c))

## [7.157.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.156.0...v7.157.0) (2026-08-30)


### Features

* **pr-workflow:** [Guardrail remediation 12/12] add audited PR-feedback publication invalidation and reapproval ([a7bf516](https://github.com/ZaxbyHub/opencode-swarm/commit/a7bf5169812ab0ce6d60b74cba870e9cc9c14f53))
* **pr-workflow:** add audited PR-feedback publication invalidation and reapproval ([#2108](https://github.com/ZaxbyHub/opencode-swarm/issues/2108)) ([669b7f2](https://github.com/ZaxbyHub/opencode-swarm/commit/669b7f257dfe814fdac876d219803bea54fab0dd))


### Bug Fixes

* **pr-workflow:** close PR-review findings — pushurl identity binding, redaction authority parsing, deleted-state guard scope, publication-event authority indexing ([0bd17d7](https://github.com/ZaxbyHub/opencode-swarm/commit/0bd17d768807b2b89745f27754d0fd1b034c044c))

## [7.156.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.155.0...v7.156.0) (2026-08-29)


### Features

* **harness:** add declarative harness mutation surface ([8cf6b52](https://github.com/ZaxbyHub/opencode-swarm/commit/8cf6b526ca6c338e232e89cc918fdb1f8d89f031))


### Bug Fixes

* **tests:** canonicalize manifest temp fixtures ([e6e3f2f](https://github.com/ZaxbyHub/opencode-swarm/commit/e6e3f2f732b260c3ff7154b681d547fb38f8f667))

## [7.155.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.154.3...v7.155.0) (2026-08-29)


### Features

* **repo-graph:** add indexed repo-memory storage behind json fallback ([9187ae8](https://github.com/ZaxbyHub/opencode-swarm/commit/9187ae8cd15f26683c99e08281db69b5512e527d))


### Bug Fixes

* **review:** resolve PR [#2412](https://github.com/ZaxbyHub/opencode-swarm/issues/2412) validated findings (swarm-pr-feedback) ([2e3b2aa](https://github.com/ZaxbyHub/opencode-swarm/commit/2e3b2aa25bf24fd39e65ea4ad83e0ea7e2a205b8))

## [7.154.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.154.2...v7.154.3) (2026-08-29)


### Bug Fixes

* **ci:** extract Check 7 into a standalone check:token-formula gate to preserve [#2094](https://github.com/ZaxbyHub/opencode-swarm/issues/2094) legacy-oracle parity; wire into quality job + skill list ([93eed16](https://github.com/ZaxbyHub/opencode-swarm/commit/93eed16d0aaaebed4fcac5b24ee4b0ccdb6e7e69))
* **context:** [Guardrail remediation 11/12] unify context pressure, injection budgets, and summary continuity ([5fa6c8d](https://github.com/ZaxbyHub/opencode-swarm/commit/5fa6c8df0691baf9dbcc193fd300750c995cefb9))

## [7.154.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.154.1...v7.154.2) (2026-08-28)


### Bug Fixes

* **background:** reconcile mixed coder settlement ownership ([15ae2a2](https://github.com/ZaxbyHub/opencode-swarm/commit/15ae2a2241912c28c2f934bac352fdf98f3c2159))

## [7.154.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.154.0...v7.154.1) (2026-08-28)


### Bug Fixes

* **pr-monitor:** harden subscription store recovery paths (2408 follow-up) ([fcb0cbd](https://github.com/ZaxbyHub/opencode-swarm/commit/fcb0cbd1c1f549fa211cb43196bdb671dc5a6e03))
* **pr-monitor:** harden subscription store recovery paths (PR 2408 follow-up) ([673748c](https://github.com/ZaxbyHub/opencode-swarm/commit/673748c8930de8bb5319e38080eb76e411a37119))

## [7.154.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.153.2...v7.154.0) (2026-08-28)


### Features

* **pr-review:** typed recoverable resilience circuit ([#2382](https://github.com/ZaxbyHub/opencode-swarm/issues/2382)) ([9b82751](https://github.com/ZaxbyHub/opencode-swarm/commit/9b82751130c4cf8a92e07cc38b09ef75915c2f5e))
* **pr-review:** typed recoverable resilience circuit ([#2382](https://github.com/ZaxbyHub/opencode-swarm/issues/2382)) ([cdba7f1](https://github.com/ZaxbyHub/opencode-swarm/commit/cdba7f1b1a0c08e2aa1a1a22db68560e06787394))


### Bug Fixes

* **pr-monitor:** compact subscription snapshots and bound reads (issue [#2042](https://github.com/ZaxbyHub/opencode-swarm/issues/2042)) ([f881acc](https://github.com/ZaxbyHub/opencode-swarm/commit/f881accebf86ea1c946e81148ddd1e4ece4bf39b))
* **pr-monitor:** compact subscription snapshots and bound reads (issue [#2042](https://github.com/ZaxbyHub/opencode-swarm/issues/2042)) ([48cbe55](https://github.com/ZaxbyHub/opencode-swarm/commit/48cbe5560d4508f3cae9af23c1ae43fa5af34289))

## [7.153.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.153.1...v7.153.2) (2026-08-28)


### Bug Fixes

* **ci:** port legacy quality gates to typescript ([e2fab5a](https://github.com/ZaxbyHub/opencode-swarm/commit/e2fab5abc549959865148159f3a55554c72ba05e))
* **knowledge:** address PR [#2403](https://github.com/ZaxbyHub/opencode-swarm/issues/2403) review findings (audit accuracy, caveats, docs) ([d345e17](https://github.com/ZaxbyHub/opencode-swarm/commit/d345e17b5ed4487898bb8b3181b5c7fcd0d8ed48))
* **knowledge:** stop the application gate from re-arming satisfied directives ([#2398](https://github.com/ZaxbyHub/opencode-swarm/issues/2398)) ([228cc42](https://github.com/ZaxbyHub/opencode-swarm/commit/228cc4248270e94a12dbd6c4a6085adfe21a1cc1))

## [7.153.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.153.0...v7.153.1) (2026-08-28)


### Bug Fixes

* **ci:** correct frozen-clock option and teach the trajectory-store ratchet to commit-pr ([403bf4f](https://github.com/ZaxbyHub/opencode-swarm/commit/403bf4feac5972bcd8720ea609b92632c2eab1b2))
* **prm:** bound session trajectories and reads (issue [#2041](https://github.com/ZaxbyHub/opencode-swarm/issues/2041)) ([eace081](https://github.com/ZaxbyHub/opencode-swarm/commit/eace081f2f7999686039a32ad624a6b0dcc67c87))
* **prm:** review hardening for bounded trajectories (PR [#2395](https://github.com/ZaxbyHub/opencode-swarm/issues/2395) feedback) ([ed84d72](https://github.com/ZaxbyHub/opencode-swarm/commit/ed84d72c40d828f0bda3ebceee503d651d050fae))
* **worktree:** [Guardrail remediation 10/12] Make worktree provisioning and merge-back recoverable ([102d4cb](https://github.com/ZaxbyHub/opencode-swarm/commit/102d4cb1dc5321a94331a29ab489d60be7fac2a8))

## [7.153.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.152.1...v7.153.0) (2026-08-28)


### Features

* **repo-map:** source-bearing context_pack with budgets, snippets, and omissions (KG-12) ([ddede76](https://github.com/ZaxbyHub/opencode-swarm/commit/ddede76c5bdc23084730e265feca75ed42154565))


### Bug Fixes

* **dispatch-lanes:** make PR-review collection a non-destructive observer ([04400f1](https://github.com/ZaxbyHub/opencode-swarm/commit/04400f16d32b6055613566fc01c2c54e2001a473))
* **security:** enforce full-auto integrity boundaries ([0c411cf](https://github.com/ZaxbyHub/opencode-swarm/commit/0c411cfb752bfdcd05a1d34bab8f3933f89007b5))

## [7.152.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.152.0...v7.152.1) (2026-08-27)


### Bug Fixes

* **skills:** address PR [#2387](https://github.com/ZaxbyHub/opencode-swarm/issues/2387) review findings and restore CI ([59e0162](https://github.com/ZaxbyHub/opencode-swarm/commit/59e01621398f6805d5533d08cdf1819281c157d2))
* **skills:** rename resume skill slug to swarm-resume to unshadow /resume ([#2379](https://github.com/ZaxbyHub/opencode-swarm/issues/2379)) ([72761f7](https://github.com/ZaxbyHub/opencode-swarm/commit/72761f7af43195d4eb3b0dd9e625cb3988bc9be6))

## [7.152.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.151.1...v7.152.0) (2026-08-27)


### Features

* **repo-graph:** add trustworthy symbol edge metadata ([e678f6b](https://github.com/ZaxbyHub/opencode-swarm/commit/e678f6b4f64c83f0b2a8f1b01a998083eeeb701e))

## [7.151.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.151.0...v7.151.1) (2026-08-27)


### Bug Fixes

* **status:** [#2104](https://github.com/ZaxbyHub/opencode-swarm/issues/2104) follow-through — status help surface + init-bound maintenance tests ([3968f21](https://github.com/ZaxbyHub/opencode-swarm/commit/3968f212ac8071e803b1c13ef6dd9504b35875a1))
* **status:** address PR [#2372](https://github.com/ZaxbyHub/opencode-swarm/issues/2372) review findings (biome ci, labels, assertions, state reset) ([0dc26b7](https://github.com/ZaxbyHub/opencode-swarm/commit/0dc26b7a54e02e1a043705382df4e4922b11ea48))
* **tests:** keep registry.test.ts within its FR-006 line-cap ratchet baseline ([016e366](https://github.com/ZaxbyHub/opencode-swarm/commit/016e3666b9e090b9db3648e90c498bf8ca53ab8c))

## [7.151.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.150.0...v7.151.0) (2026-08-27)


### Features

* **guardrails:** bound and harden shell-audit retention and queries (issue [#2040](https://github.com/ZaxbyHub/opencode-swarm/issues/2040)) ([7e216a0](https://github.com/ZaxbyHub/opencode-swarm/commit/7e216a0b179c7f569c9ff45db55d6135a912a388))


### Bug Fixes

* **guardrails:** address PR review findings for the shell-audit store (issue [#2040](https://github.com/ZaxbyHub/opencode-swarm/issues/2040)) ([87067dc](https://github.com/ZaxbyHub/opencode-swarm/commit/87067dc3f6baf4fd06e85ecbf3dcb2b0907ee1a2))
* **guardrails:** adopt freezeClock + canonical tmpdir + test-file caps in shell-audit tests (PR [#2374](https://github.com/ZaxbyHub/opencode-swarm/issues/2374) feedback) ([dc91cde](https://github.com/ZaxbyHub/opencode-swarm/commit/dc91cdebf02ceebd3140c1ed0603260156c6ac33))
* **skills:** teach commit-pr Tier 1 the check:shell-audit gate (PR [#2374](https://github.com/ZaxbyHub/opencode-swarm/issues/2374) parity) ([8a85da5](https://github.com/ZaxbyHub/opencode-swarm/commit/8a85da5a5a1b7005e57602bd17901527109ab4a7))
* **utils:** classify the shell-audit store temp writer in the atomic-write ratchet (PR [#2374](https://github.com/ZaxbyHub/opencode-swarm/issues/2374)) ([637aa6a](https://github.com/ZaxbyHub/opencode-swarm/commit/637aa6a436b56d351b0de709e60d323cd4042bcf))

## [7.150.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.149.1...v7.150.0) (2026-08-26)


### Features

* **symbol-graph:** harden Dart, Ruby, and PHP symbol graph support ([#1531](https://github.com/ZaxbyHub/opencode-swarm/issues/1531)) ([d7ddf0f](https://github.com/ZaxbyHub/opencode-swarm/commit/d7ddf0f4d68490b1a6fa362270191e5b92efce02))


### Bug Fixes

* **symbol-graph:** address PR [#2361](https://github.com/ZaxbyHub/opencode-swarm/issues/2361) review round 2 (dart/ruby/php hardening) ([18893d6](https://github.com/ZaxbyHub/opencode-swarm/commit/18893d6fa13905f243c693ad44af1d652facd1e4))

## [7.149.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.149.0...v7.149.1) (2026-08-26)


### Bug Fixes

* **ci:** refresh atomic writer registry anchors ([a7c8762](https://github.com/ZaxbyHub/opencode-swarm/commit/a7c8762a3afae89c8a57cf8269cf2b5c8496e07c))
* **dispatch-lanes:** settle async lanes on terminal provider errors ([#2349](https://github.com/ZaxbyHub/opencode-swarm/issues/2349)) ([bacbed6](https://github.com/ZaxbyHub/opencode-swarm/commit/bacbed644f0f326575186f8e3b4159d443cfecd6))
* **pr-review:** recover discovery wave contract failures ([69fd9c4](https://github.com/ZaxbyHub/opencode-swarm/commit/69fd9c429428de92a6a81a40ac1cb4a06567e2f7))

## [7.149.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.148.5...v7.149.0) (2026-08-26)


### Features

* **events:** bound .swarm/events.jsonl store with authoritative audit index ([824b458](https://github.com/ZaxbyHub/opencode-swarm/commit/824b4585ef124ee53b5918056fecf672b644b6b2))


### Bug Fixes

* **events:** close PR-review findings on the core event store (PRR batch) ([6359c43](https://github.com/ZaxbyHub/opencode-swarm/commit/6359c43b87d316c6c5285e38365fe37a0a2890a5))

## [7.148.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.148.4...v7.148.5) (2026-08-26)


### Bug Fixes

* **sast:** bind JavaScript security calls to their callees ([f9c4f50](https://github.com/ZaxbyHub/opencode-swarm/commit/f9c4f5066b70cd4e73d7e00ee468b460b903bd27))
* **sast:** bind JavaScript security calls to their callees ([01aaeb8](https://github.com/ZaxbyHub/opencode-swarm/commit/01aaeb8c86755d57810201736e3279da484c3c60))
* **sast:** close JavaScript callee review findings ([2c9c14e](https://github.com/ZaxbyHub/opencode-swarm/commit/2c9c14e0c481d08a19675c94c6627d62a8b98de9))

## [7.148.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.148.3...v7.148.4) (2026-08-26)


### Bug Fixes

* **background:** [Guardrail remediation 9/12] Make background work reclaimable, retryable, and visible ([a561203](https://github.com/ZaxbyHub/opencode-swarm/commit/a561203ff8a06b52da2f6b85b83e8bc895cfdf7c))
* **background:** close PR review findings on [#2104](https://github.com/ZaxbyHub/opencode-swarm/issues/2104) (citations, clock lint, docs) ([af6457b](https://github.com/ZaxbyHub/opencode-swarm/commit/af6457baf4de567cf9e4aaa4bb04ad3cd7a000e2))

## [7.148.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.148.2...v7.148.3) (2026-08-26)


### Bug Fixes

* **tools:** boolean enum in knowledge_recall breaks all Gemini-API providers ([df8b5c5](https://github.com/ZaxbyHub/opencode-swarm/commit/df8b5c5e427d020e6b7335bbbe22646f7a35f8bf))

## [7.148.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.148.1...v7.148.2) (2026-08-25)


### Bug Fixes

* **pr-review:** harden verdict row contracts and recovery ([af28e9c](https://github.com/ZaxbyHub/opencode-swarm/commit/af28e9cf04911e601f33965dd2045c0c41d230e5))

## [7.148.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.148.0...v7.148.1) (2026-08-25)


### Bug Fixes

* **skill-usage:** add a hard global bound to skill-usage history ([d2be4f7](https://github.com/ZaxbyHub/opencode-swarm/commit/d2be4f78d063d5ec50869d7fdf9c67fb13731da1))

## [7.148.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.147.1...v7.148.0) (2026-08-25)


### Features

* **symbol-graph:** harden c/c++ and swift extraction ([3c7d361](https://github.com/ZaxbyHub/opencode-swarm/commit/3c7d3616191db8ca46b8a90659e9b377c8a72f0c))
* **symbol-graph:** harden c/c++ and swift extraction ([aa543e8](https://github.com/ZaxbyHub/opencode-swarm/commit/aa543e861f5f93d88f040317a681762eefda7b1a))


### Bug Fixes

* **pr-review:** admit base-only post_explorer checkpoint and surface pending-lane liveness advisory ([6c70fad](https://github.com/ZaxbyHub/opencode-swarm/commit/6c70fadcc31cb8c15de2a2b1695f2c18827f2326))
* **pr-review:** admit base-only post_explorer checkpoint and surface pending-lane liveness advisory ([8636b2e](https://github.com/ZaxbyHub/opencode-swarm/commit/8636b2eee28dd2edfdc080e756093d371bb9e728))
* **pr-review:** close review findings on the pending-liveness advisory and findings contract ([83a5e3b](https://github.com/ZaxbyHub/opencode-swarm/commit/83a5e3b439f2ad2b5c103e5fcf6b40d6f9191c49))
* **symbol-graph:** address PR [#2351](https://github.com/ZaxbyHub/opencode-swarm/issues/2351) swarm review findings ([4c91a5e](https://github.com/ZaxbyHub/opencode-swarm/commit/4c91a5e374db27793b03882d124a64f7f18b7fa9))

## [7.147.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.147.0...v7.147.1) (2026-08-25)


### Bug Fixes

* **ci:** shard the merge-queue coverage gate and raise the queue timeout ([b77e634](https://github.com/ZaxbyHub/opencode-swarm/commit/b77e634f1bbb7524efca4be5bb5a973e286bf8ac))
* **ci:** shard the merge-queue coverage gate and raise the queue timeout ([b707792](https://github.com/ZaxbyHub/opencode-swarm/commit/b707792e4c2f7e1ba9d392b51573bdd7dc65893d)), closes [#2341](https://github.com/ZaxbyHub/opencode-swarm/issues/2341)
* **guardrails:** unify invocation failure recovery ([97dc624](https://github.com/ZaxbyHub/opencode-swarm/commit/97dc624b391c8e2e80ed42f4bfa37876554c24cb))

## [7.147.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.146.5...v7.147.0) (2026-08-25)


### Features

* **symbol-graph:** harden java, kotlin, and c# symbol graph support ([b732603](https://github.com/ZaxbyHub/opencode-swarm/commit/b7326036fdab589f9fd765a3c769b47abae37373))

## [7.146.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.146.4...v7.146.5) (2026-08-25)


### Bug Fixes

* **ci:** quarantine flaky pr-monitor-status test ([#1982](https://github.com/ZaxbyHub/opencode-swarm/issues/1982)) ([0fefe63](https://github.com/ZaxbyHub/opencode-swarm/commit/0fefe631b153c1bc0bbc7d017a55308c69b7c066))

## [7.146.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.146.3...v7.146.4) (2026-08-24)


### Bug Fixes

* **background:** cap PR-review shed-marker parsing ([f9ff3c9](https://github.com/ZaxbyHub/opencode-swarm/commit/f9ff3c9d2da4096d167f042f17aeedb2a2996f18))
* **docs/test:** address swarm-pr-review feedback on [#1611](https://github.com/ZaxbyHub/opencode-swarm/issues/1611) ([abf2162](https://github.com/ZaxbyHub/opencode-swarm/commit/abf21623789042799f1eda25628a1b94de698486))
* **docs:** align knowledge schema example with current category/status unions ([#1611](https://github.com/ZaxbyHub/opencode-swarm/issues/1611)) ([212fc2e](https://github.com/ZaxbyHub/opencode-swarm/commit/212fc2e1c39ce8ad83e11c9ea2f3bf61ad4afa6c))
* **pr-review:** close swarm-pr-review feedback on the severity-dialect change ([780ce0a](https://github.com/ZaxbyHub/opencode-swarm/commit/780ce0aa8fffd1727736d071004645f0f647b370))
* **pr-review:** harden receipt diagnostics ([ea6a37d](https://github.com/ZaxbyHub/opencode-swarm/commit/ea6a37dfca62f7e5ea19365913083554bbd87913))
* **pr-review:** unify severity dialects, close the severity-omission bypass, salvage conflicting CLEAN attestations ([711a6e2](https://github.com/ZaxbyHub/opencode-swarm/commit/711a6e299c052a598532317db27af073a6895e28))
* **pr-review:** unify severity dialects, close the severity-omission bypass, salvage conflicting CLEAN attestations ([8eb8fc8](https://github.com/ZaxbyHub/opencode-swarm/commit/8eb8fc89048f40a5fcd5c830a04673b1d4f9233c)), closes [#2279](https://github.com/ZaxbyHub/opencode-swarm/issues/2279) [#2320](https://github.com/ZaxbyHub/opencode-swarm/issues/2320)
* **pr-review:** validate verdict collection and partial retries ([5f70114](https://github.com/ZaxbyHub/opencode-swarm/commit/5f7011454b7bdde519460c19db033f57cdc2df9d))
* **release-notes:** survive bot body rewrites, fall back to CHANGELOG for bare releases ([0fa14f1](https://github.com/ZaxbyHub/opencode-swarm/commit/0fa14f1cfacb516adf9ca7ae2a2a1976883ed033))
* **release-notes:** survive bot body rewrites, fall back to CHANGELOG for bare releases (#release-notes-pipeline) ([7a7611f](https://github.com/ZaxbyHub/opencode-swarm/commit/7a7611f223b05e3f9b9655ff18d58f7057590a09))
* **retention:** refresh delegation citations ([0b730e5](https://github.com/ZaxbyHub/opencode-swarm/commit/0b730e54d0bcd2d87d56e540f50bccdb33d09f43))

## [7.146.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.146.2...v7.146.3) (2026-08-24)


### Bug Fixes

* **context-map:** bound telemetry storage and reads ([#2037](https://github.com/ZaxbyHub/opencode-swarm/issues/2037)) ([072beb5](https://github.com/ZaxbyHub/opencode-swarm/commit/072beb59dcd028762b7d79696946228dfa34409c))
* **context-map:** bound telemetry storage and reads ([#2037](https://github.com/ZaxbyHub/opencode-swarm/issues/2037)) ([2212adc](https://github.com/ZaxbyHub/opencode-swarm/commit/2212adc05a19ecac0cbad78ce72f4941b867fd35))
* **telemetry:** close store-lock and torn-tail review findings ([#2037](https://github.com/ZaxbyHub/opencode-swarm/issues/2037) F-2/F-4/F-5/F-6/F-8/F-7) ([e9a0b58](https://github.com/ZaxbyHub/opencode-swarm/commit/e9a0b5844eecc6d193c7b37537b96c4464c42150))
* **telemetry:** harden context-map telemetry store (issue [#2037](https://github.com/ZaxbyHub/opencode-swarm/issues/2037)) per PR review ([d3b4829](https://github.com/ZaxbyHub/opencode-swarm/commit/d3b4829c22944fdf1b87562f45551f5513325fa0))
* **telemetry:** register stats/atomic-write CI gates for PRR-007 fix ([d6f393a](https://github.com/ZaxbyHub/opencode-swarm/commit/d6f393a484eaf9a495ebf06d908a574d540e4322))

## [7.146.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.146.1...v7.146.2) (2026-08-24)


### Bug Fixes

* **knowledge-gate:** apply biome format/import-order to gate test ([#2325](https://github.com/ZaxbyHub/opencode-swarm/issues/2325)) ([03395df](https://github.com/ZaxbyHub/opencode-swarm/commit/03395dfee2e6947a63ab34a6bd0433f2782fcfb4))
* **knowledge-gate:** make gate denial ack format self-discoverable and surface directive content ([229754e](https://github.com/ZaxbyHub/opencode-swarm/commit/229754e4e06781ac362e8b8452e59aed54c05188))
* **knowledge-gate:** make gate denial ack format self-discoverable and surface directive content ([8b37108](https://github.com/ZaxbyHub/opencode-swarm/commit/8b371086123b681f36c8211ffe24b7a7961b1b1d)), closes [#2299](https://github.com/ZaxbyHub/opencode-swarm/issues/2299)

## [7.146.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.146.0...v7.146.1) (2026-08-24)


### Bug Fixes

* **pr-review:** harden workflow resilience and wake handling ([5c7bb9d](https://github.com/ZaxbyHub/opencode-swarm/commit/5c7bb9d9d0e21ad8da4ce79839a8f70991d4cbe3))
* **workflow:** durable stage-a attribution across session resets ([5715242](https://github.com/ZaxbyHub/opencode-swarm/commit/5715242d62bc32af4242f4d714e3e364f235b01b))

## [7.146.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.145.2...v7.146.0) (2026-08-24)


### Features

* **memory:** Phase 6 privacy hardening + observability (closes [#1466](https://github.com/ZaxbyHub/opencode-swarm/issues/1466)) ([24b2c21](https://github.com/ZaxbyHub/opencode-swarm/commit/24b2c218560c4d2964d7035edcc0bf87b0dc3dc9))
* **retention:** ratify complete retention and read-amplification registry ([ef8479c](https://github.com/ZaxbyHub/opencode-swarm/commit/ef8479cc0395d3779d214091d9788d4556b53838))


### Bug Fixes

* **memory:** close swarm-pr-review + automated-review findings (PR [#2310](https://github.com/ZaxbyHub/opencode-swarm/issues/2310) feedback) ([139a862](https://github.com/ZaxbyHub/opencode-swarm/commit/139a8620cbfe94f8e7f9140b7f829f41aa033ee6))
* **memory:** provenance column read-back (final-critic) + PRR-035 render test ([c9f01d8](https://github.com/ZaxbyHub/opencode-swarm/commit/c9f01d8d3c73eede6a18a83c86831932dc72e2de))
* **memory:** upsert() merges existing provenance columns (final-critic delta 2) ([a8ad171](https://github.com/ZaxbyHub/opencode-swarm/commit/a8ad17123545f9fb0394c2885ebe0488b896c926))
* **retention:** register task-gate evidence writers merged from main ([f664398](https://github.com/ZaxbyHub/opencode-swarm/commit/f664398613a5abd90cef6c5044bbdde6e6c8cd5d))

## [7.145.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.145.1...v7.145.2) (2026-08-23)


### Bug Fixes

* **ci:** keep coverage within merge queue deadline ([eb3204f](https://github.com/ZaxbyHub/opencode-swarm/commit/eb3204f29541f16fba86c5e2d3ef5d3da89e2094))
* **phase-complete:** repair evidence and recovery paths ([35bfe29](https://github.com/ZaxbyHub/opencode-swarm/commit/35bfe29bbeb07cd59946451d17055aabe3674b10))

## [7.145.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.145.0...v7.145.1) (2026-08-23)


### Bug Fixes

* **issue-2301:** suppress guard-clause code-stub-return FPs and lowercase xxx path comments ([9547c20](https://github.com/ZaxbyHub/opencode-swarm/commit/9547c206626c45ee4940a35d7879e3f039c91b3e))
* **issue-2301:** suppress guard-clause code-stub-return FPs and lowercase xxx path comments ([80f1476](https://github.com/ZaxbyHub/opencode-swarm/commit/80f14767af0b78ebea66d0c59c1537ddb1242a8e)), closes [#2301](https://github.com/ZaxbyHub/opencode-swarm/issues/2301)
* **orchestration:** resolve six swarm-operation failures from issue 2271 ([79fbf3a](https://github.com/ZaxbyHub/opencode-swarm/commit/79fbf3aef12c9e51f86eb8743973ed8bdc03fd35))
* **orchestration:** resolve six swarm-operation failures from issue 2271 ([487bc31](https://github.com/ZaxbyHub/opencode-swarm/commit/487bc3142c14b6fb7861f45b5ec16e0e074305cc))
* **pr-feedback:** address swarm-pr-review findings on issue 2271 fixes ([3597f37](https://github.com/ZaxbyHub/opencode-swarm/commit/3597f37d7b359003fb6996cfdd103643dd4b4f7e))
* **pr-feedback:** resolve async/generic/paren-less arrow FP+FN and Go regression from swarm-pr-review ([15dac96](https://github.com/ZaxbyHub/opencode-swarm/commit/15dac96946b29e0a7afe0bfc83a75506aff0ab47))

## [7.145.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.8...v7.145.0) (2026-08-23)


### Features

* **atomic-write:** unify temp grammars and quarantine stale residue ([f7ebe96](https://github.com/ZaxbyHub/opencode-swarm/commit/f7ebe963f1a147f2d20d34c94bd006b3bd92d03b))

## [7.144.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.7...v7.144.8) (2026-08-22)


### Bug Fixes

* security: repo-resident lane env file can set GIT_SSH_COMMAND / LD_PRELOAD (latent, currently unreachable) ([#2263](https://github.com/ZaxbyHub/opencode-swarm/issues/2263)) ([d602db7](https://github.com/ZaxbyHub/opencode-swarm/commit/d602db7b7f65707709090487c1f69ff4db7432c3))

## [7.144.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.6...v7.144.7) (2026-08-22)


### Bug Fixes

* **pr-review:** report all findings-persistence violations with expected-vs-actual ([#2277](https://github.com/ZaxbyHub/opencode-swarm/issues/2277)) ([b28cf1a](https://github.com/ZaxbyHub/opencode-swarm/commit/b28cf1acc790f7b06627c382a4abb3b5cc7379cf))

## [7.144.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.5...v7.144.6) (2026-08-22)


### Bug Fixes

* **test:** remove the rewrite-then-read race in knowledge-query category test ([8ec778c](https://github.com/ZaxbyHub/opencode-swarm/commit/8ec778cf9f123e0789ed0866ee63cfcb6a590f72))
* **test:** remove the rewrite-then-read race in knowledge-query category test ([27c0114](https://github.com/ZaxbyHub/opencode-swarm/commit/27c01145286e44099e144ce52c243a1d02e4635c))

## [7.144.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.4...v7.144.5) (2026-08-22)


### Bug Fixes

* **pr-review:** inject per-lane-kind output budgets and pre-seed shell rules ([#2276](https://github.com/ZaxbyHub/opencode-swarm/issues/2276)) ([1992c8c](https://github.com/ZaxbyHub/opencode-swarm/commit/1992c8c8c9f794c271a63fe8e6dc26346561d78b))

## [7.144.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.3...v7.144.4) (2026-08-22)


### Bug Fixes

* **commands:** register /swarm recover in remaining sibling surfaces (CI round 3) ([0f70b0d](https://github.com/ZaxbyHub/opencode-swarm/commit/0f70b0d8a8fbcfa8a8539eb48341a4fbca4f2b94))
* **sast:** repair semgrep auto-config gate ([1950d89](https://github.com/ZaxbyHub/opencode-swarm/commit/1950d89e8fc865139cd08abb861a863062d564d2))
* **tests:** use static recordedAt in settlement cap fixtures (test-clock gate) ([80e2389](https://github.com/ZaxbyHub/opencode-swarm/commit/80e2389bfc2cfe8cc4848785ca722467239eefd0))
* **workflow:** /swarm recover + reset-session settlement recovery for wedged coder dispatches (issue [#2268](https://github.com/ZaxbyHub/opencode-swarm/issues/2268)) ([e96020c](https://github.com/ZaxbyHub/opencode-swarm/commit/e96020c3db0058f4ab41fb9972f89f9a95aa4416))
* **workflow:** harden settlement recovery per PR review (issue [#2268](https://github.com/ZaxbyHub/opencode-swarm/issues/2268)) ([0c403fd](https://github.com/ZaxbyHub/opencode-swarm/commit/0c403fddd6656b1a14b5581bd3c39666b279b928))

## [7.144.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.2...v7.144.3) (2026-08-21)


### Bug Fixes

* **pr-workflow:** probe lane liveness before presuming a lane stale ([20ea36b](https://github.com/ZaxbyHub/opencode-swarm/commit/20ea36b2469d77c0f0badf1774702c40f9ae7d29))

## [7.144.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.1...v7.144.2) (2026-08-21)


### Bug Fixes

* **auto-review:** [Guardrail remediation 5/12] Make auto_review reviewer scope root-correct, size-safe, and retryable ([b598aff](https://github.com/ZaxbyHub/opencode-swarm/commit/b598aff3516569f3624376ba3da2eaa9c6c93690))

## [7.144.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.144.0...v7.144.1) (2026-08-21)


### Bug Fixes

* Architect prompt regression guards: size-ceiling test + fix false renderPrompt "pinned call site" doc ([#1649](https://github.com/ZaxbyHub/opencode-swarm/issues/1649)) ([63b7dc3](https://github.com/ZaxbyHub/opencode-swarm/commit/63b7dc314909196e226416bfe194a347e856dbae))
* **runners:** resolve clippy needless_late_init blocking merge queue ([4384fb7](https://github.com/ZaxbyHub/opencode-swarm/commit/4384fb79b8cacc884a66109bfd3ad5ca4a17b4db))

## [7.144.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.143.6...v7.144.0) (2026-08-20)


### Features

* **background:** bound delegation recovery with checkpoint/tail compaction and status health ([b4ca485](https://github.com/ZaxbyHub/opencode-swarm/commit/b4ca4854938ea3b08e60f57c2231f3fc359c28c2))


### Bug Fixes

* **background:** address PR review findings — close wiring, repair hints, hardening ([1c77fd6](https://github.com/ZaxbyHub/opencode-swarm/commit/1c77fd621fff1e14e32b999590215232b4b3a4c4))

## [7.143.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.143.5...v7.143.6) (2026-08-20)


### Bug Fixes

* **pr-workflow:** close PR review feedback on disclosure surfaces and sweep scope ([2afdabd](https://github.com/ZaxbyHub/opencode-swarm/commit/2afdabdbb350266e9db266af006fb5763be380da))
* **pr-workflow:** eradicate review-pipeline wedge states and harden req_coverage preflight gate ([369e880](https://github.com/ZaxbyHub/opencode-swarm/commit/369e8800a8f446de35f885489dd7587241b2b956))

## [7.143.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.143.4...v7.143.5) (2026-08-20)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2185](https://github.com/ZaxbyHub/opencode-swarm/issues/2185)) ([a3f4121](https://github.com/ZaxbyHub/opencode-swarm/commit/a3f4121009a106e9c9f53688c8c252a1caf553dc))

## [7.143.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.143.3...v7.143.4) (2026-08-20)


### Bug Fixes

* Auto-detected flaky tests (merge-group) — review for quarantine ([#2233](https://github.com/ZaxbyHub/opencode-swarm/issues/2233)) ([269830a](https://github.com/ZaxbyHub/opencode-swarm/commit/269830a00ba5ee2afcd8e808478c2d99a40e391b))
* **drift-check:** split docs-claim tests under FR-006 cap, pin fragment scan ([d1380b0](https://github.com/ZaxbyHub/opencode-swarm/commit/d1380b09df313eb8bdd48c1ec33de07eee4a60a0))
* Export dispatch_lanes' MAX_LANES constant and drift-check the four hand-copied prose citations of it ([#1645](https://github.com/ZaxbyHub/opencode-swarm/issues/1645)) ([cd79c75](https://github.com/ZaxbyHub/opencode-swarm/commit/cd79c75d9aba38a64a405b75337b4778be447302))
* **state:** evict activeAgent ghost entries alongside agentSessions ([6a9822e](https://github.com/ZaxbyHub/opencode-swarm/commit/6a9822e97102c2cd6bad7a87805c763308aaa43a))
* **telemetry:** pair delegation_begin with every delegation_end ([94e297d](https://github.com/ZaxbyHub/opencode-swarm/commit/94e297dc550ec64f74377c3b290b382a1f8326a8))
* **tests:** use canonicalMkdtemp in split docs-claim tests (FR-011) ([c032ed3](https://github.com/ZaxbyHub/opencode-swarm/commit/c032ed3a0babf6b8720d116d151bd930c4db14aa))

## [7.143.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.143.2...v7.143.3) (2026-08-19)


### Bug Fixes

* **gates:** fail-closed catch blocks in phase completion gates ([2fc39ce](https://github.com/ZaxbyHub/opencode-swarm/commit/2fc39cebffcdbd14e424d828e8e7c40ec27c63db))
* **sast-scan:** attach error to zero-coverage failures and log the actual gate reason ([890e5b8](https://github.com/ZaxbyHub/opencode-swarm/commit/890e5b8cb5e476b237f445b8fc3b5ca7e2793d1c))
* **search:** allow discovery of bundled skills in dot-directories ([7cb40fc](https://github.com/ZaxbyHub/opencode-swarm/commit/7cb40fc7eed29beb7586c3a0fa85c760edf636fc))
* **search:** allow discovery of bundled skills in dot-directories ([#2212](https://github.com/ZaxbyHub/opencode-swarm/issues/2212)) ([4958cd4](https://github.com/ZaxbyHub/opencode-swarm/commit/4958cd4ef3a677daf3c3121a46d496c3e86f5256))
* **search:** block resolved-path .git exposure and raise skill-load caps ([405e9f3](https://github.com/ZaxbyHub/opencode-swarm/commit/405e9f35d809b2824a0b6045fd6ef53540c56148))
* **session:** retry transient windows rename failures in snapshot writer ([063d44f](https://github.com/ZaxbyHub/opencode-swarm/commit/063d44f9639e51e8fac3a072b7466d647620bee4))
* **test:** put realpathSync wrap on one line for FR-011 lint ([96506b1](https://github.com/ZaxbyHub/opencode-swarm/commit/96506b1d4c2c6962096841ea8fd97852f2f134ab))
* **test:** shorten tmpdir prefix to satisfy biome line-width ([3ea9259](https://github.com/ZaxbyHub/opencode-swarm/commit/3ea9259c885258710615f668d9ac9ce1f1b59f61))

## [7.143.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.143.1...v7.143.2) (2026-08-19)


### Bug Fixes

* **pre-check-batch:** fail fast on invalid project roots and propagate secretscan evidence errors ([0559153](https://github.com/ZaxbyHub/opencode-swarm/commit/0559153141fa7ad558f21b2da51e6cbc2fca6752))
* **worktree:** recover prunable registrations instead of stalling provisioning ([5dbf0af](https://github.com/ZaxbyHub/opencode-swarm/commit/5dbf0af28cf7c4ded09346100f2282d5ae1f3c7a))

## [7.143.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.143.0...v7.143.1) (2026-08-19)


### Bug Fixes

* **apply-patch:** accept payload aliases in tool schema and tolerate indented diffs ([2968da0](https://github.com/ZaxbyHub/opencode-swarm/commit/2968da06bda2cb0ba7ab82c0a2bc4e0b6dc32649))
* **apply-patch:** review-handoff closure — JSDoc, description, test gaps ([#2206](https://github.com/ZaxbyHub/opencode-swarm/issues/2206)) ([5d6e876](https://github.com/ZaxbyHub/opencode-swarm/commit/5d6e876a1186112b48cbabab3b4b4708deddf2c9))
* **architect:** close PR review findings on full-auto delegation clarity ([#2207](https://github.com/ZaxbyHub/opencode-swarm/issues/2207)) ([5f7eb2d](https://github.com/ZaxbyHub/opencode-swarm/commit/5f7eb2d882c6f3f7ead884fe9421a6679158187a))
* **architect:** state full-auto never delegates and architect retains delegation duty ([cacb4ad](https://github.com/ZaxbyHub/opencode-swarm/commit/cacb4ad112be30c61952285cc85a5aa12af78d38))
* **cli:** pass packageRoot in CommandContext from CLI run() entry point ([1a2d2ee](https://github.com/ZaxbyHub/opencode-swarm/commit/1a2d2ee65ab5e2e8d1261394a939490e8faa358c))
* **cli:** pass packageRoot in CommandContext from CLI run() entry point ([5aa374a](https://github.com/ZaxbyHub/opencode-swarm/commit/5aa374a859f236120e54c457d5aef157144aa850))
* **delegation-gate:** don't report shifted-but-present bodies as completely missing ([2d56291](https://github.com/ZaxbyHub/opencode-swarm/commit/2d56291ae407c1349a46bd2c75ede9744263e78d))
* **delegation-gate:** make Stage B attribution exact and add semantic review routing ([1e96bae](https://github.com/ZaxbyHub/opencode-swarm/commit/1e96bae43b570713c616a72b5560c753478d9573))
* **workflow:** close pr review findings on settlement abort and rollback ([dd2dd42](https://github.com/ZaxbyHub/opencode-swarm/commit/dd2dd42bc0256ea645d6bbce970ac957552f06e0))
* **workflow:** reject unattributable coder launches and unwedge settlements ([2e051e7](https://github.com/ZaxbyHub/opencode-swarm/commit/2e051e7a5249cb60ad5b70fc8deff91fa7e0b745))

## [7.143.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.142.1...v7.143.0) (2026-08-18)


### Features

* **delegation-gate:** inject verbatim fr/sc requirement text into acceptance ([6ca60bf](https://github.com/ZaxbyHub/opencode-swarm/commit/6ca60bf1b5679d5a5f6673ecfbb7581f903f7d1e))


### Bug Fixes

* **delegation-gate:** flag omitted acceptance requirement text as completely missing ([e9fc47a](https://github.com/ZaxbyHub/opencode-swarm/commit/e9fc47ae2e9ea2048be83b163e6cc6e0e30041b3))
* **delegation-gate:** guard ACCEPTANCE injection against silent no-fire paths ([596aa25](https://github.com/ZaxbyHub/opencode-swarm/commit/596aa2518a6be1be3c105d6caa8be9c652104b31))

## [7.142.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.142.0...v7.142.1) (2026-08-18)


### Bug Fixes

* **test:** use canonicalMkdtemp in the ledger blast-radius test ([8b9cff7](https://github.com/ZaxbyHub/opencode-swarm/commit/8b9cff7cdce48ca9ce1c7d5909e119e05b0a45a2))
* **workflow:** close swarm PR review findings on PR [#2195](https://github.com/ZaxbyHub/opencode-swarm/issues/2195) ([72ed046](https://github.com/ZaxbyHub/opencode-swarm/commit/72ed0467b7b8fa148afb0b7a4d38e9df70e2dd95))
* **workflow:** complete issue 2098 closure ([bc20bd7](https://github.com/ZaxbyHub/opencode-swarm/commit/bc20bd76d0171ce5c75d6979029a6e750c837d00))

## [7.142.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.141.2...v7.142.0) (2026-08-18)


### Features

* **knowledge:** isolate hive stores with fail-closed tripwire and add human-only exact-id quarantine ([0ba1fd7](https://github.com/ZaxbyHub/opencode-swarm/commit/0ba1fd7958a7d31c8dda387d33246928cd380ec5))


### Bug Fixes

* **knowledge:** close PR review findings on hive quarantine hardening ([3a197e0](https://github.com/ZaxbyHub/opencode-swarm/commit/3a197e0f3a4b1d6e8754daaf9747e3f80f42385b))
* **test:** resolve main merge — split parity baselines, hermetic curate, cap-safe CLI tests ([1bb8078](https://github.com/ZaxbyHub/opencode-swarm/commit/1bb8078bb8e5ddb71849ea0c0093fd81c5dac742))

## [7.141.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.141.1...v7.141.2) (2026-08-18)


### Bug Fixes

* **test:** canonicalize tmpdir paths in changed tests (FR-011) ([8b1bf44](https://github.com/ZaxbyHub/opencode-swarm/commit/8b1bf448440151e8b596824203728035c2e777a0))
* **test:** close review findings on server() boot isolation ([0da5d56](https://github.com/ZaxbyHub/opencode-swarm/commit/0da5d567c0dfeb8410bb6e9f378ef9ead9a85085)), closes [#2010](https://github.com/ZaxbyHub/opencode-swarm/issues/2010)
* **test:** isolate server() boot tests ([d3a33ea](https://github.com/ZaxbyHub/opencode-swarm/commit/d3a33eaffd78ffb7f36a7fdf3479cbc0022db05a))

## [7.141.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.141.0...v7.141.1) (2026-08-16)


### Bug Fixes

* **test-runner:** wire targets parameter through Zod schema and fix validation ([5c85aed](https://github.com/ZaxbyHub/opencode-swarm/commit/5c85aed48bf093b9482b5294e4346bd04bffef51))
* **test-runner:** wire targets parameter through Zod schema and fix validation ([ec78d0f](https://github.com/ZaxbyHub/opencode-swarm/commit/ec78d0f9d841d2a69f1d831f974abcdd9869e68d))

## [7.141.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.140.6...v7.141.0) (2026-08-16)


### Features

* **context:** wire graph delivery into agent prompts, lane dispatch, and skills ([0f35ecd](https://github.com/ZaxbyHub/opencode-swarm/commit/0f35ecd793507470f8eafbf07247fc7ff546c69a))
* **context:** wire graph delivery into agent prompts, lane dispatch, and skills ([a97040c](https://github.com/ZaxbyHub/opencode-swarm/commit/a97040cfe2432577137df80ecfd4dad80c1966bb))
* **test-runner:** add exact native targets and worktree-safe tools ([f6f543f](https://github.com/ZaxbyHub/opencode-swarm/commit/f6f543f3803dab123583b2807eb2ce1b2a24c7c3))


### Bug Fixes

* **context:** reserve suffix headroom in orientation overflow guard and close review findings ([d676e02](https://github.com/ZaxbyHub/opencode-swarm/commit/d676e024628686308ee3b93b21a4fd706a0976c7))
* **knowledge:** enforce canonical source taxonomy and promotion independence (review F-001/F-003) ([eed5206](https://github.com/ZaxbyHub/opencode-swarm/commit/eed5206b0fb78816d678528e1a4c4da21be09e86))
* **knowledge:** normalize outcome and source semantics end to end ([ce5c97a](https://github.com/ZaxbyHub/opencode-swarm/commit/ce5c97a04d146d3474e354ae5189732685513f13))
* **knowledge:** normalize outcome and source semantics end to end ([9415c58](https://github.com/ZaxbyHub/opencode-swarm/commit/9415c58d9c21f486ed0b007d6702057b17d3e006))
* **knowledge:** pin canonical source set in matrix; docs enumeration includes CONTRADICTED ([434a4cd](https://github.com/ZaxbyHub/opencode-swarm/commit/434a4cd6c35faebe6549602cf352b16f13fbd174))
* **observability:** repoint knowledge_receipt_transition producer citation to post-format line ([9b69140](https://github.com/ZaxbyHub/opencode-swarm/commit/9b69140f9bed6068dbcddc1b22784da49b2de447))
* **test-runner:** close review feedback and sync main ([92628d8](https://github.com/ZaxbyHub/opencode-swarm/commit/92628d85695145bccfe856a60ca0b3b145ef813d))

## [7.140.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.140.5...v7.140.6) (2026-08-15)


### Bug Fixes

* **pr-review:** repair benign lane-output shape defects and record degraded coverage instead of aborting ([4778eec](https://github.com/ZaxbyHub/opencode-swarm/commit/4778eec92595c95da090666eed65fdf4324d9e13))

## [7.140.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.140.4...v7.140.5) (2026-08-15)


### Bug Fixes

* **workflow:** harden task-repair audit trail against review feedback ([f6623d6](https://github.com/ZaxbyHub/opencode-swarm/commit/f6623d62de9e8c59731c928814781a2a892d6dff))
* **workflow:** make task transitions transactional and recoverable ([54a3a63](https://github.com/ZaxbyHub/opencode-swarm/commit/54a3a6380cab2d3c2a142676b6ecbdea465a1556))

## [7.140.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.140.3...v7.140.4) (2026-08-15)


### Bug Fixes

* **#2131:** sdd-mutations test fixture — use full openspec structure ([fd9053d](https://github.com/ZaxbyHub/opencode-swarm/commit/fd9053dae657be5647f9910c96c4c3e11433d3f6))
* **#2131:** update progressive-disclosure ratchet baselines ([69b3c63](https://github.com/ZaxbyHub/opencode-swarm/commit/69b3c6358c84811224c9873c41c7f6e45c487d75))
* **#2131:** use realpathSync.native + case-insensitive paths on Windows ([c16d2b2](https://github.com/ZaxbyHub/opencode-swarm/commit/c16d2b22184f494a3fdef8dde5ce0bbe4c9a3d9b))
* **knowledge:** make receipt state authoritative ([7b4d6f4](https://github.com/ZaxbyHub/opencode-swarm/commit/7b4d6f4fef1dc91cb27ecfc8742b51f8e48ea803))
* **skills:** close deferred [#2131](https://github.com/ZaxbyHub/opencode-swarm/issues/2131) hardening (C, D, E, F, G-drift + residual B) ([defc922](https://github.com/ZaxbyHub/opencode-swarm/commit/defc9223255c666b7f379b86085ccf83495c6459))
* **test:** avoid bare tmpdir() in afterEach reset (FR-011 gate) ([190e280](https://github.com/ZaxbyHub/opencode-swarm/commit/190e2806ca956bf76345790fb20bb66adba1baa0))
* **test:** case-insensitive path comparison in junction test ([b0bb46d](https://github.com/ZaxbyHub/opencode-swarm/commit/b0bb46daa0b826fe1ea4159f9a1ce32103f11a7a))
* **test:** remove double .native deref in cleanup test mock ([a381605](https://github.com/ZaxbyHub/opencode-swarm/commit/a381605b3fcb279a98fc793baef94ca338e8324e))
* **test:** use realpathSync.native in junction test for Windows 8.3 ([7a1f7ea](https://github.com/ZaxbyHub/opencode-swarm/commit/7a1f7ea7ccd7490bb1387eda9de45ff0ae9a9e43))

## [7.140.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.140.2...v7.140.3) (2026-08-15)


### Bug Fixes

* **compaction:** close residual feedback gaps from [#2154](https://github.com/ZaxbyHub/opencode-swarm/issues/2154) review ([b38fa8f](https://github.com/ZaxbyHub/opencode-swarm/commit/b38fa8fc5531037f6163c2ffe98c53055a9f4dad))

## [7.140.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.140.1...v7.140.2) (2026-08-14)


### Bug Fixes

* **pr-review:** recover runtime friction and restore checkout ([50033bc](https://github.com/ZaxbyHub/opencode-swarm/commit/50033bc1e0a0d943433701042fed90b2a791f7fe))
* **pr-workflow:** close review recovery feedback ([034dae7](https://github.com/ZaxbyHub/opencode-swarm/commit/034dae71070c5b48d251967b47904e9de444bbef))

## [7.140.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.140.0...v7.140.1) (2026-08-14)


### Bug Fixes

* **skills:** harden PR-review abort and issue-trace integrity ([#2131](https://github.com/ZaxbyHub/opencode-swarm/issues/2131) A + partial B) ([f3b1ea8](https://github.com/ZaxbyHub/opencode-swarm/commit/f3b1ea814142da0c46f4fed4d80b9b86c79a88ea))
* **tests:** wrap mkdtempSync in realpathSync (check-test-tmpdir gate) ([fcf669c](https://github.com/ZaxbyHub/opencode-swarm/commit/fcf669c09d383e038bbf3a8b3738503802945530))

## [7.140.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.8...v7.140.0) (2026-08-14)


### Features

* **repo-map:** add zero-cost ask/orient action and upgrade context_pack ([9907619](https://github.com/ZaxbyHub/opencode-swarm/commit/9907619aa29b48347b59fe913d41582fbcb1677a))

## [7.139.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.7...v7.139.8) (2026-08-14)


### Bug Fixes

* **recovery:** close residual advertised-contract gaps from [#2109](https://github.com/ZaxbyHub/opencode-swarm/issues/2109) ([29209b4](https://github.com/ZaxbyHub/opencode-swarm/commit/29209b46560d9af76375380665eb592ed84e3398))

## [7.139.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.6...v7.139.7) (2026-08-14)


### Bug Fixes

* **pr-review:** make micro retries recoverable ([6410528](https://github.com/ZaxbyHub/opencode-swarm/commit/6410528c7fbc535c9979db8e36e0a661e2ee8fb6))

## [7.139.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.5...v7.139.6) (2026-08-13)


### Bug Fixes

* **context:** harden handoff model feedback ([6ef0ad8](https://github.com/ZaxbyHub/opencode-swarm/commit/6ef0ad809ab0d3c9c272499d13d02f43bf43ef7b))
* **plan:** unblock pre-save QA gate selection ([e0dad7e](https://github.com/ZaxbyHub/opencode-swarm/commit/e0dad7e5b6ff160d5be1f8ee0fdfb415b9ee63a1))

## [7.139.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.4...v7.139.5) (2026-08-13)


### Bug Fixes

* **drift-check:** remediate skill-assertion detector false positives ([31e3d0c](https://github.com/ZaxbyHub/opencode-swarm/commit/31e3d0c2da32fa1bb1212a8743fa28823a997043))

## [7.139.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.3...v7.139.4) (2026-08-13)


### Bug Fixes

* **containment:** preserve nested pre-check roots ([a86dc3e](https://github.com/ZaxbyHub/opencode-swarm/commit/a86dc3e686b99cce2f1c78c8c596ec7f2547e0a5))
* **containment:** support nested project boundaries ([cd34f6e](https://github.com/ZaxbyHub/opencode-swarm/commit/cd34f6eb1739bc7fe2cebf0fd981cbfdf91234b0))
* **prm:** close closeout-critic findings on redaction collapse and intent leak ([2df1fbd](https://github.com/ZaxbyHub/opencode-swarm/commit/2df1fbd99130be45b829a260e3bc5ca62da64fac))
* **prm:** close PR-review findings on secret leakage and ledger eviction ([#2134](https://github.com/ZaxbyHub/opencode-swarm/issues/2134)) ([f02a29a](https://github.com/ZaxbyHub/opencode-swarm/commit/f02a29acc8ccf660b42054edaebdf6483bc6f3a6))
* **prm:** close three defects found reviewing the per-target ladder ([#2134](https://github.com/ZaxbyHub/opencode-swarm/issues/2134)) ([c4874be](https://github.com/ZaxbyHub/opencode-swarm/commit/c4874be07dd80e199cc28213da304c992c2b186b))
* **prm:** count escalation strikes per behaviour, not per pattern type ([#2134](https://github.com/ZaxbyHub/opencode-swarm/issues/2134)) ([5c0b0f1](https://github.com/ZaxbyHub/opencode-swarm/commit/5c0b0f115ccfde56db7d11e85d2064abd9749256))
* **prm:** count escalation strikes per occurrence, not per detection ([#2134](https://github.com/ZaxbyHub/opencode-swarm/issues/2134)) ([a723067](https://github.com/ZaxbyHub/opencode-swarm/commit/a7230673217454919ca526a195b0c695e6ee20fa))
* **prm:** count escalation strikes per occurrence, not per detection ([#2134](https://github.com/ZaxbyHub/opencode-swarm/issues/2134)) ([a99be1d](https://github.com/ZaxbyHub/opencode-swarm/commit/a99be1daf23473f8ea032377124a8a041f3b138e))

## [7.139.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.2...v7.139.3) (2026-08-13)


### Bug Fixes

* **context-budget:** key budget state by session and contain budget failures ([e6f63d2](https://github.com/ZaxbyHub/opencode-swarm/commit/e6f63d23b34220aef1068f8bae9810871a80a312))
* **context:** enforce target model limits on handoff ([cb6d089](https://github.com/ZaxbyHub/opencode-swarm/commit/cb6d089f344e35166ea5d6265101533f53303eb9))
* **pre-check:** [Guardrail remediation 2/12] make pre-check signals structured, portable, bounded, and race-safe ([b6ff598](https://github.com/ZaxbyHub/opencode-swarm/commit/b6ff598892b619cf285e4b0debb8a90fdab89b31))
* **pre-check:** address review feedback ([1cc6c1f](https://github.com/ZaxbyHub/opencode-swarm/commit/1cc6c1f5b53ea512d2b1ccbac9e710f36f0ea329))
* **recovery:** harden compaction and phase gates ([90835b2](https://github.com/ZaxbyHub/opencode-swarm/commit/90835b253435e16e7cd667e3a01b825f04857127))
* **tests:** canonicalize cancellation temp roots ([1765500](https://github.com/ZaxbyHub/opencode-swarm/commit/1765500bf8c5c816b05a6712c7b6ffc47d98e568))
* **tests:** refresh structured pre-check fixtures ([0973cf4](https://github.com/ZaxbyHub/opencode-swarm/commit/0973cf4f2624345f691359f82b9208280a66d53a))
* **tests:** satisfy stability ratchets ([1509fd3](https://github.com/ZaxbyHub/opencode-swarm/commit/1509fd395660d4cbd23885c524cd1cc8cee51519))

## [7.139.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.1...v7.139.2) (2026-08-12)


### Bug Fixes

* **pr-review:** bind trigger-eval run_id and make receipt immutable ([94cf699](https://github.com/ZaxbyHub/opencode-swarm/commit/94cf699e2db7b6e548efbf9a5931b1b6ced46965))

## [7.139.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.139.0...v7.139.1) (2026-08-12)


### Bug Fixes

* **hooks:** mutate chat-transform outputs in place and invalidate cached .swarm artifacts ([59c3f76](https://github.com/ZaxbyHub/opencode-swarm/commit/59c3f76f1e4ddfb554bf87134bdd1c347dbfc7ee))
* **session:** await server-side abort before deleting ephemeral sessions ([#2123](https://github.com/ZaxbyHub/opencode-swarm/issues/2123)) ([9f2ec90](https://github.com/ZaxbyHub/opencode-swarm/commit/9f2ec903b6ef5e6a9da159eda4b532359868ace6))
* **worktree:** harden isolated coder scope recovery ([cf01f95](https://github.com/ZaxbyHub/opencode-swarm/commit/cf01f9581636711443c956774543450a955c30fe))

## [7.139.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.138.4...v7.139.0) (2026-08-12)


### Features

* **run-memory:** record task outcomes so run-memory injection works ([d706ada](https://github.com/ZaxbyHub/opencode-swarm/commit/d706adad7bf72ea2178550f9c7ff3b0b3833baaa))
* **run-memory:** record task outcomes so run-memory injection works ([ec29c74](https://github.com/ZaxbyHub/opencode-swarm/commit/ec29c74802d3a4039838882617ac5daa07f4448d))

## [7.138.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.138.3...v7.138.4) (2026-08-12)


### Bug Fixes

* **scope:** make coder authority durable ([0c3be73](https://github.com/ZaxbyHub/opencode-swarm/commit/0c3be73ad46040cffb1598ced652cb1af84d0521))

## [7.138.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.138.2...v7.138.3) (2026-08-11)


### Bug Fixes

* **model-limits:** add MiniMax-M3/M2.7 native context limits ([df924a9](https://github.com/ZaxbyHub/opencode-swarm/commit/df924a99284ec572fca66e6bf8b001dc88a75514))
* **pr-review:** preserve frozen trigger evidence ([293b890](https://github.com/ZaxbyHub/opencode-swarm/commit/293b89077df1f05227f004ed095828c916ac17f6))
* **pr-review:** preserve frozen trigger evidence ([5fe8c56](https://github.com/ZaxbyHub/opencode-swarm/commit/5fe8c5697a7df382a5e97f35aba9a82980952050))

## [7.138.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.138.1...v7.138.2) (2026-08-10)


### Bug Fixes

* **pr-review:** salvage valid discovery rows instead of discarding lanes ([1495fdd](https://github.com/ZaxbyHub/opencode-swarm/commit/1495fdded23ed08fa6af1e094d7534da98c2b75a))
* **pr-review:** salvage valid discovery rows instead of discarding lanes ([2daf0af](https://github.com/ZaxbyHub/opencode-swarm/commit/2daf0af5cae0dd56f30dcff44841d557873e48ea))

## [7.138.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.138.0...v7.138.1) (2026-08-10)


### Bug Fixes

* **secretscan:** fail closed on incomplete coverage ([ebd6586](https://github.com/ZaxbyHub/opencode-swarm/commit/ebd65863503c877e7903ac37c7db3f88ec708ed0))

## [7.138.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.137.5...v7.138.0) (2026-08-10)


### Features

* **reflection:** surface knowledge/skill/issue signals + action menu ([c74a08a](https://github.com/ZaxbyHub/opencode-swarm/commit/c74a08a55f174ab0b4838cf294e19f89755aa955))

## [7.137.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.137.4...v7.137.5) (2026-08-10)


### Bug Fixes

* **dispatch:** address launch retry review ([bd3286a](https://github.com/ZaxbyHub/opencode-swarm/commit/bd3286aa77b0d3f8206de918f255b2aea6286fcc))
* **dispatch:** retry transient session creation ([a7916c1](https://github.com/ZaxbyHub/opencode-swarm/commit/a7916c15e0c75972f6b50641aa54385b68fea3f3))

## [7.137.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.137.3...v7.137.4) (2026-08-10)


### Bug Fixes

* **context:** wire role filter into system injection ([433b9f4](https://github.com/ZaxbyHub/opencode-swarm/commit/433b9f492e7834a6ccd84a177556cc206449be1d))
* **scripts:** make the FR-006 test-file cap gate cross-platform ([#2078](https://github.com/ZaxbyHub/opencode-swarm/issues/2078)) ([a8aee21](https://github.com/ZaxbyHub/opencode-swarm/commit/a8aee2104c57fb782ccda01c1f7c16421b6135b3))

## [7.137.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.137.2...v7.137.3) (2026-08-10)


### Bug Fixes

* **close:** WAL-consistent SQLite archive via in-process VACUUM INTO ([#2030](https://github.com/ZaxbyHub/opencode-swarm/issues/2030)) ([12afd61](https://github.com/ZaxbyHub/opencode-swarm/commit/12afd6130b0a3a75fdde2771e5930fa358758262))

## [7.137.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.137.1...v7.137.2) (2026-08-10)


### Bug Fixes

* **council:** persist authoritative round state ([d111234](https://github.com/ZaxbyHub/opencode-swarm/commit/d111234041afe03ff7675b1a220717ca0a16b615))
* **council:** persist authoritative round state ([a5243a7](https://github.com/ZaxbyHub/opencode-swarm/commit/a5243a7ab94bdd02a49836257c758c12ccfbafe2))

## [7.137.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.137.0...v7.137.1) (2026-08-09)


### Bug Fixes

* **evaluation:** bind ephemeral sessions to the project root, not the isolated fixture directory ([4e6205c](https://github.com/ZaxbyHub/opencode-swarm/commit/4e6205c4df2f7f1d11861f9a2f648bbce431d827))
* **evaluation:** bind ephemeral sessions to the project root, not the isolated fixture directory ([ef36cb5](https://github.com/ZaxbyHub/opencode-swarm/commit/ef36cb503d460c975432c45aaf034a866f4c9e83)), closes [#2009](https://github.com/ZaxbyHub/opencode-swarm/issues/2009)
* **pr-review:** surface lane contract failures ([ac92b14](https://github.com/ZaxbyHub/opencode-swarm/commit/ac92b14ae7c8446101a1c7c37468781f67f3bffc))

## [7.137.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.136.5...v7.137.0) (2026-08-09)


### Features

* **observability:** define canonical event contract, correlation model, and stream inventory ([ff08b0c](https://github.com/ZaxbyHub/opencode-swarm/commit/ff08b0c6b0820dba1127736d5ec9c37ed6ce8373))


### Bug Fixes

* **observability:** close PR [#2056](https://github.com/ZaxbyHub/opencode-swarm/issues/2056) review feedback (21 items) ([04fd304](https://github.com/ZaxbyHub/opencode-swarm/commit/04fd3045a5b1cfb583f37dbeadb033ba50a8f4b6))
* **tests:** canonicalize tmpdir usage to satisfy FR-011 (issue [#1737](https://github.com/ZaxbyHub/opencode-swarm/issues/1737)) ([5820155](https://github.com/ZaxbyHub/opencode-swarm/commit/5820155765a83bc659579b03090b952b8c9b89fc))
* **tests:** deflake repo-graph-health budget test via the clock seam ([f79cf31](https://github.com/ZaxbyHub/opencode-swarm/commit/f79cf3193b3dcaa19c443e039124fafaddfe0b5f))

## [7.136.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.136.4...v7.136.5) (2026-08-08)


### Bug Fixes

* **guardrails:** close review findings from PR [#2062](https://github.com/ZaxbyHub/opencode-swarm/issues/2062) ([0060f48](https://github.com/ZaxbyHub/opencode-swarm/commit/0060f48de70a0154b199d05a4827d8f94afea8d4))

## [7.136.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.136.3...v7.136.4) (2026-08-08)


### Bug Fixes

* **context-budget:** prune real ToolPart outputs (issue [#2068](https://github.com/ZaxbyHub/opencode-swarm/issues/2068)) ([35fa5dc](https://github.com/ZaxbyHub/opencode-swarm/commit/35fa5dc44f5f25c7dba7d0489f226777356ed2b3))

## [7.136.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.136.2...v7.136.3) (2026-08-08)


### Bug Fixes

* **guardrails:** contain endless self-loops with self-sufficient gate errors and working escalation ([a5659e5](https://github.com/ZaxbyHub/opencode-swarm/commit/a5659e5a5dce65175bcf304f2f99990c5fe9f9d3))

## [7.136.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.136.1...v7.136.2) (2026-08-07)


### Bug Fixes

* **pr-workflow:** close swarm-pr-review findings on the wake budget ([96bfad3](https://github.com/ZaxbyHub/opencode-swarm/commit/96bfad3a8e8785c276d233d321d1ee0f4c92e12d))

## [7.136.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.136.0...v7.136.1) (2026-08-07)


### Bug Fixes

* **pr-review:** accept framed candidate transcripts ([6cd958f](https://github.com/ZaxbyHub/opencode-swarm/commit/6cd958feedd962e078882ba882cd8c24871b7662))
* **pr-review:** accept framed candidate transcripts ([44c4145](https://github.com/ZaxbyHub/opencode-swarm/commit/44c4145b59a7a3349d18082934822b2118fc2c61))

## [7.136.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.135.5...v7.136.0) (2026-08-06)


### Features

* **repo-graph:** add content-based freshness probes ([03889f3](https://github.com/ZaxbyHub/opencode-swarm/commit/03889f37024f3739e8a8d12d50b40a419221d112))

## [7.135.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.135.4...v7.135.5) (2026-08-05)


### Bug Fixes

* **pr-workflow:** add total wake budget and widen depth-tier thresholds ([e50386b](https://github.com/ZaxbyHub/opencode-swarm/commit/e50386b94ee55792220c3b1c167ab8d51da9718d))
* **pr-workflow:** add total wake budget and widen depth-tier thresholds ([f69ab27](https://github.com/ZaxbyHub/opencode-swarm/commit/f69ab27349165385c32541ef35dbaabb9b271e48))

## [7.135.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.135.3...v7.135.4) (2026-08-05)


### Bug Fixes

* **council:** resolve stale_verdict_detected deadlock on round 2+ submissions ([5d1af84](https://github.com/ZaxbyHub/opencode-swarm/commit/5d1af842dae90d705e3de3590a922f47b2984ffc))
* **council:** resolve stale_verdict_detected deadlock on round 2+ submissions ([9f7ffc8](https://github.com/ZaxbyHub/opencode-swarm/commit/9f7ffc83c194133fabb5263aae3e28cd6cf6aef0)), closes [#2020](https://github.com/ZaxbyHub/opencode-swarm/issues/2020)

## [7.135.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.135.2...v7.135.3) (2026-08-03)


### Bug Fixes

* **gates:** add critic_pre_plan deadlock escape hatch + robust approval recording ([c620a07](https://github.com/ZaxbyHub/opencode-swarm/commit/c620a071b29887f6c2dc684bfa383a6441177b73))
* **worktree:** grant the URL-skill cache to lanes when skills.urls is configured ([affbd63](https://github.com/ZaxbyHub/opencode-swarm/commit/affbd631ff6b47e6f3eb3efc3e6dc2549340d01e))
* **worktree:** scope lane permissions so worktree-lane agents cannot hang ([c2368a7](https://github.com/ZaxbyHub/opencode-swarm/commit/c2368a72409475352e8273773e83e396fa1b0ec2))

## [7.135.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.135.1...v7.135.2) (2026-08-03)


### Bug Fixes

* **pr-workflow:** resolve controller deadlocks ([666b66b](https://github.com/ZaxbyHub/opencode-swarm/commit/666b66bb6131d37425b5923f9749f6c1c77566ee))
* **repo-graph:** incremental update lifecycle correctness ([8fd8246](https://github.com/ZaxbyHub/opencode-swarm/commit/8fd824608afd9a9cca943d95e7a704cd06f72a99))

## [7.135.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.135.0...v7.135.1) (2026-08-02)


### Bug Fixes

* **scope:** resolve coder write scope against the session's own workspace root ([89cc8fd](https://github.com/ZaxbyHub/opencode-swarm/commit/89cc8fd7bc825fe2a375ebdbc1536135c790c10b))
* **scope:** resolve coder write scope against the session's own workspace root ([2be4bc2](https://github.com/ZaxbyHub/opencode-swarm/commit/2be4bc2f7b0db69c8017c1dd87053c1c3acec6d3)), closes [#2002](https://github.com/ZaxbyHub/opencode-swarm/issues/2002)

## [7.135.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.134.3...v7.135.0) (2026-08-02)


### Features

* **pr-monitor,status,context-map:** FR-008 timing/snapshot-delta/3x cap; FR-010/011/012 heartbeat staleness; FR-013/014/015 stats command ([2b9c372](https://github.com/ZaxbyHub/opencode-swarm/commit/2b9c372e300fc66b756ddea2a325ee912764c716))

## [7.134.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.134.2...v7.134.3) (2026-08-02)


### Bug Fixes

* **ci:** stabilize PR workflow unit shard ([aa485b0](https://github.com/ZaxbyHub/opencode-swarm/commit/aa485b0440d98ea189493220ac825107dd74d8d0))
* **pr-workflow:** address review and ci feedback ([47693d3](https://github.com/ZaxbyHub/opencode-swarm/commit/47693d3ee344bcae8bb4ebbcb5be05af751f9d38))
* **pr-workflow:** harden startup and feedback transition ([5ace3f6](https://github.com/ZaxbyHub/opencode-swarm/commit/5ace3f60249486e030d022157835ec020f64105c))

## [7.134.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.134.1...v7.134.2) (2026-08-01)


### Bug Fixes

* **guardrails:** detect tee writes and glued interpreter-eval flags ([b90daaa](https://github.com/ZaxbyHub/opencode-swarm/commit/b90daaafc07688afd534b42b10087bf2c0da2c83))

## [7.134.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.134.0...v7.134.1) (2026-08-01)


### Bug Fixes

* **advisory:** gate the advisory-injection defect class and structural defects ([c3b94c2](https://github.com/ZaxbyHub/opencode-swarm/commit/c3b94c20371f7691bce9f1ba360d79ee3f98a738))
* **advisory:** gate the advisory-injection defect class and structural defects ([f22d470](https://github.com/ZaxbyHub/opencode-swarm/commit/f22d470a4af2be18aa75b006b43748ca857a3a65))
* **skills:** correct misleading 'git branch' save-branch alternative ([31bb8ee](https://github.com/ZaxbyHub/opencode-swarm/commit/31bb8eef35a28b3c9e041064a5b0a69b8b169c8c))
* **skills:** remove git stash instructions from subagent pre-flight checks ([2300293](https://github.com/ZaxbyHub/opencode-swarm/commit/2300293c8bb1c1c4613c66ab95782e3d800fdb2f))

## [7.134.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.133.0...v7.134.0) (2026-07-31)


### Features

* **background:** graduate coder completion ingestion ([920d519](https://github.com/ZaxbyHub/opencode-swarm/commit/920d519421e6372cbc868aa5fde75c4cafeef97c))


### Bug Fixes

* **background:** fail closed on dirty baseline in coder attribution ([5038f25](https://github.com/ZaxbyHub/opencode-swarm/commit/5038f250c4712a654a95898aca975f6f14fd0128))
* **background:** restore ownership attribution and state persistence in stage-b-gates ([0dd36e5](https://github.com/ZaxbyHub/opencode-swarm/commit/0dd36e5418148a690a77de343c8e867f071a1dbe))
* **background:** wire reviewer receipts and scope lifecycle through completion-observer ([46f4929](https://github.com/ZaxbyHub/opencode-swarm/commit/46f49293b023f0a1b3e9ba8db6e8bc9917eb88df))
* **guardrails:** make allowedPrefix block reason disclose allowed patterns ([6522a1d](https://github.com/ZaxbyHub/opencode-swarm/commit/6522a1d24952b16e3fcbf6fb03f1d4ab3a39c211))
* **guardrails:** make allowedPrefix block reason disclose allowed patterns ([1cc57ff](https://github.com/ZaxbyHub/opencode-swarm/commit/1cc57ff78c3893535600918f7fae81652f8f99e8)), closes [#1984](https://github.com/ZaxbyHub/opencode-swarm/issues/1984)
* **guardrails:** make allowedPrefix block reason disclose allowed patterns ([0e34d99](https://github.com/ZaxbyHub/opencode-swarm/commit/0e34d9975fb9c6a6ff1130b621525601289cbd87)), closes [#1984](https://github.com/ZaxbyHub/opencode-swarm/issues/1984)
* **hooks:** handle terminal failures in delegation-gate and repair state ([a1e2f5f](https://github.com/ZaxbyHub/opencode-swarm/commit/a1e2f5f086107f42abc2c46e9efee606a8a155a5))
* **smoke:** bump bundle budget to 5.5 MiB for background subagent delegation ([33aa94b](https://github.com/ZaxbyHub/opencode-swarm/commit/33aa94bcb65629dafc4fb26231aba62b95c64fd8))
* **tests:** add missing state exports to close-command mock stubs ([9b9f8d6](https://github.com/ZaxbyHub/opencode-swarm/commit/9b9f8d6b77cdf66b687928c65ea38bdd830a9755))

## [7.133.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.132.2...v7.133.0) (2026-07-31)


### Features

* **doctor:** versioned deprecated-field migration table + version-check pairing ([60b4cd2](https://github.com/ZaxbyHub/opencode-swarm/commit/60b4cd28ecddde127bdb6b930d4b25708c272636))
* **doctor:** versioned deprecated-field migration table + version-check pairing ([f68b6ef](https://github.com/ZaxbyHub/opencode-swarm/commit/f68b6efbd8e072076c350cd29f7bca3a71744316)), closes [#1667](https://github.com/ZaxbyHub/opencode-swarm/issues/1667)
* **review:** add default auto-review engine ([9488476](https://github.com/ZaxbyHub/opencode-swarm/commit/94884768fb5a6e8cbb59c8dea97c927f0b1c594f))
* **review:** add default auto-review engine ([c208fb8](https://github.com/ZaxbyHub/opencode-swarm/commit/c208fb87aa72d7941826507c54f46f6768afeaf4))


### Bug Fixes

* **doctor:** address [#1667](https://github.com/ZaxbyHub/opencode-swarm/issues/1667) PR review feedback (PRR-001..016) ([8109d92](https://github.com/ZaxbyHub/opencode-swarm/commit/8109d927992120387dc21abd83c526f2d24c4300))
* **review:** harden receipt-index reads and evidence-read TOCTOU ([67f7516](https://github.com/ZaxbyHub/opencode-swarm/commit/67f751626a9ce6b6241dd38d5e84e5684b4a37a4))
* **review:** repair cross-platform CI contracts ([fdc9f48](https://github.com/ZaxbyHub/opencode-swarm/commit/fdc9f48260b61ebac5f20b62cb1e7affe2a89af4))
* **review:** use exact filesystem identities ([45a3881](https://github.com/ZaxbyHub/opencode-swarm/commit/45a388152748f885171f31e55ad0649793bd6363))

## [7.132.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.132.1...v7.132.2) (2026-07-30)


### Bug Fixes

* **guardrails:** close implementation-review blockers; unbreak biome ci ([4bb2b80](https://github.com/ZaxbyHub/opencode-swarm/commit/4bb2b800621e95b03b7f2dc2a51d73e536942fe6)), closes [#1976](https://github.com/ZaxbyHub/opencode-swarm/issues/1976)
* **guardrails:** gate injections that fire on healthy sessions ([f12d9e1](https://github.com/ZaxbyHub/opencode-swarm/commit/f12d9e12fc3b56c68c8a2f0187b063c39dc6bd9b))
* **guardrails:** gate three advisory injections that fire on healthy sessions ([8585029](https://github.com/ZaxbyHub/opencode-swarm/commit/8585029e9d88c45b3e42cfc3515463bdb640b77e)), closes [#1976](https://github.com/ZaxbyHub/opencode-swarm/issues/1976)
* **guardrails:** make the no-op bound recency-aware; close final-critic blockers ([2149e5e](https://github.com/ZaxbyHub/opencode-swarm/commit/2149e5e8f03523fcc02a519af95739594b4b358b)), closes [#1976](https://github.com/ZaxbyHub/opencode-swarm/issues/1976)
* **guardrails:** ship the three obligations the final critic found dropped ([59eef94](https://github.com/ZaxbyHub/opencode-swarm/commit/59eef9419617fe34e3347b93142c1115840637df)), closes [#1976](https://github.com/ZaxbyHub/opencode-swarm/issues/1976)
* **pr-workflow:** close implementation-review blockers on mode and map bounds ([c4e2f82](https://github.com/ZaxbyHub/opencode-swarm/commit/c4e2f82e005548e9b50123b7af619394f506253c))
* **pr-workflow:** gate banner injection instead of only throttling it ([a6205b4](https://github.com/ZaxbyHub/opencode-swarm/commit/a6205b41f3199f78d2fef9fba2410f647ffa1a2a))
* **pr-workflow:** restore the three banner suppression guards ([0e5e8f0](https://github.com/ZaxbyHub/opencode-swarm/commit/0e5e8f0db2bf851c7fae1d78e7eee20b9b9233bb))
* **syntax-check:** an empty check set no longer records a passing verdict ([83e48d7](https://github.com/ZaxbyHub/opencode-swarm/commit/83e48d75d8e30bb9e1eb10c3b404fe3855cd313b))

## [7.132.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.132.0...v7.132.1) (2026-07-28)


### Bug Fixes

* **pr-workflow:** stop lane output from being destroyed and re-sent every poll ([9f4d879](https://github.com/ZaxbyHub/opencode-swarm/commit/9f4d8797e13df3c2f7b11fc708b553b00c01c51c))

## [7.132.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.131.0...v7.132.0) (2026-07-27)


### Features

* **v8:** parallel-first execution by default for provably disjoint work ([#1674](https://github.com/ZaxbyHub/opencode-swarm/issues/1674)) ([7f02ee2](https://github.com/ZaxbyHub/opencode-swarm/commit/7f02ee2a4341625243083754050bb0165ae4b56a))


### Bug Fixes

* **parallel:** address pr review findings ([46b435e](https://github.com/ZaxbyHub/opencode-swarm/commit/46b435e06937cb25519a43b0382ebefd97c365d9))

## [7.131.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.130.2...v7.131.0) (2026-07-27)


### Features

* **consensus:** add evidence-backed consensus miner and consensus_mine tool ([68e94c7](https://github.com/ZaxbyHub/opencode-swarm/commit/68e94c70cee2da951d0a479d4579a7ca23ef7224))
* **consensus:** add the curated-failures corpus arm dropped at intake ([a9cfe55](https://github.com/ZaxbyHub/opencode-swarm/commit/a9cfe55d3c3fcbe4dc653e18bc9a13a68eaa2028))
* **knowledge:** enforce an actionability floor on hive promotion ([8712f35](https://github.com/ZaxbyHub/opencode-swarm/commit/8712f3589abbc0436d4928357da66c8c36adc752))
* **knowledge:** merge active near-duplicates and fix the merge helpers ([d5e605b](https://github.com/ZaxbyHub/opencode-swarm/commit/d5e605b88101d0d4f73868e187aed744c7e088ed))
* **learning,consensus:** dedup hygiene, session admission, mining ([70d6376](https://github.com/ZaxbyHub/opencode-swarm/commit/70d637698e5a9fad521c02625fba058631eac2b8))
* **learning:** add recommendation fingerprints, provenance, and config ([143b953](https://github.com/ZaxbyHub/opencode-swarm/commit/143b95350e76fd13f301e6f732892268136b3fd0))
* **learning:** admit knowledge candidates mid-session within hard budgets ([ba4e201](https://github.com/ZaxbyHub/opencode-swarm/commit/ba4e201deb21e45e40220009e2f77abc6baae6ac))
* **learning:** deduplicate recommendations across curator, improver, and miner ([0589c9f](https://github.com/ZaxbyHub/opencode-swarm/commit/0589c9ffea952f1fc229023d623904413d7f4feb))


### Bug Fixes

* **ci,docs:** unbreak the biome CI gate and document the promotion floor ([a7e6678](https://github.com/ZaxbyHub/opencode-swarm/commit/a7e667826992edfcbcb96c00b18e30ff563271bd))
* **consensus:** make the miner's guarantees true instead of just stated ([f056027](https://github.com/ZaxbyHub/opencode-swarm/commit/f05602701f4cbe146c9f0b76e69407ba711b4713))
* **consensus:** make the single-sentence bound real and correct false claims ([b7164f2](https://github.com/ZaxbyHub/opencode-swarm/commit/b7164f274096c864aded95060a11a37c46fda0cc))
* **consensus:** repair the abbreviation-mask regression and state the real bound ([b7793c1](https://github.com/ZaxbyHub/opencode-swarm/commit/b7793c19ae27575f339711f181511b4bdd4c745d))
* **knowledge:** dedupe knowledge array fields and guard the class ([1c3cd18](https://github.com/ZaxbyHub/opencode-swarm/commit/1c3cd18e9704cffd2d2ca661d02648e6291ba410))
* **knowledge:** preserve contradiction markers and harden the dedup guardrail ([8fde09d](https://github.com/ZaxbyHub/opencode-swarm/commit/8fde09da6af29403e1b04be4d811e440a3e0a68d))
* **learning,consensus:** close the shipping-SHA review blockers ([26f13ab](https://github.com/ZaxbyHub/opencode-swarm/commit/26f13ab663b97afdb3f4f72f4c19cfa56fb516ea))
* **learning:** close CI failures on PR [#1962](https://github.com/ZaxbyHub/opencode-swarm/issues/1962) (details cap, Windows AbortSignal hang) ([a31980f](https://github.com/ZaxbyHub/opencode-swarm/commit/a31980fef5193365d6c08ff80ba60a34adbf9fef))
* **learning:** stop truncating refs before dedup and unbreak the PRM backstop ([686a1a5](https://github.com/ZaxbyHub/opencode-swarm/commit/686a1a559b24a2f09cc8315977edc41e1d845132))
* **phase-complete:** warn on plan-free phases missing reviewer/test_engineer ([#1744](https://github.com/ZaxbyHub/opencode-swarm/issues/1744)) ([b0284ca](https://github.com/ZaxbyHub/opencode-swarm/commit/b0284ca370c13919578164921e896b35eecf9b25))
* **scripts:** make the process.cwd() ban comment-blind ([5f96a84](https://github.com/ZaxbyHub/opencode-swarm/commit/5f96a84efecfac6d03f2260ea584432431574b8b))
* **tests,learning:** unbreak dark-matter CI and validate ledger fingerprints ([5bb492e](https://github.com/ZaxbyHub/opencode-swarm/commit/5bb492ea08854340d2bcb9734f42b3556a133cd5))

## [7.130.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.130.1...v7.130.2) (2026-07-24)


### Bug Fixes

* **background:** validate revision tokens in commit-count/single-child resolvers ([95a60e7](https://github.com/ZaxbyHub/opencode-swarm/commit/95a60e775be28b61c9d07efc96b5314d0458b296))

## [7.130.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.130.0...v7.130.1) (2026-07-24)


### Bug Fixes

* **checkpoint:** address PR review findings for max_retention ([3ca9ef2](https://github.com/ZaxbyHub/opencode-swarm/commit/3ca9ef26cf60cc08d38a4ce2d2a3b706e1fc5623))
* **checkpoint:** separate auto_checkpoint_threshold from retention ([#1691](https://github.com/ZaxbyHub/opencode-swarm/issues/1691)) ([0373215](https://github.com/ZaxbyHub/opencode-swarm/commit/03732159ce73484649ab4a218e74863b426020a1))

## [7.130.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.129.4...v7.130.0) (2026-07-24)


### Features

* **pr-monitor:** adaptive idle backoff for idle PRs ([#1691](https://github.com/ZaxbyHub/opencode-swarm/issues/1691)) ([f28343d](https://github.com/ZaxbyHub/opencode-swarm/commit/f28343dc876a22c6cfe5b5a40773ae23f0047c6d))

## [7.129.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.129.3...v7.129.4) (2026-07-24)


### Bug Fixes

* **windows:** resolve .cmd/.bat toolchain shims ([#1691](https://github.com/ZaxbyHub/opencode-swarm/issues/1691)) ([2413eab](https://github.com/ZaxbyHub/opencode-swarm/commit/2413eabc37b5f42546236ca0f53a6cc2a34f1d2d))

## [7.129.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.129.2...v7.129.3) (2026-07-23)


### Bug Fixes

* **pr-workflow:** resolve Git off the blocking spawn on every bind/verify path ([2c8a51f](https://github.com/ZaxbyHub/opencode-swarm/commit/2c8a51f3fd27c7e7fa46c6572179e02d7406424e))
* **tests:** route diff-stats resolver through async twin after main merge ([a46d2f0](https://github.com/ZaxbyHub/opencode-swarm/commit/a46d2f0f4578fa8d5da8cd414e8a72129a900440))
* **tests:** route two more gate seam consumers through async twin delegation ([06b6db2](https://github.com/ZaxbyHub/opencode-swarm/commit/06b6db206118651630e8222d37d7bb52ec625e37))

## [7.129.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.129.1...v7.129.2) (2026-07-23)


### Bug Fixes

* **pr-workflow:** add per-tier micro-lane consolidation floor ([0bc6a8b](https://github.com/ZaxbyHub/opencode-swarm/commit/0bc6a8b53b4462091ed4af8c2a1d39e2403d859e))

## [7.129.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.129.0...v7.129.1) (2026-07-23)


### Bug Fixes

* **hooks:** wire quota/rate-limit failover into curator + skill-improver opt-in dispatch ([c717988](https://github.com/ZaxbyHub/opencode-swarm/commit/c717988039f8a210937de152f1bbcfbb7912017c))
* **init,plan-loader:** parallelize init I/O + harden readSwarmFileAsync for Windows AV class ([#1782](https://github.com/ZaxbyHub/opencode-swarm/issues/1782)) ([ca50249](https://github.com/ZaxbyHub/opencode-swarm/commit/ca502494f90017d6061114ff9d8c9d5662207cf3))

## [7.129.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.128.0...v7.129.0) (2026-07-23)


### Features

* **loader:** recursive malformed-value config recovery ([#1690](https://github.com/ZaxbyHub/opencode-swarm/issues/1690)) ([96674c7](https://github.com/ZaxbyHub/opencode-swarm/commit/96674c740691be387044bf97e92e6a1bcfb3a9fc))
* **loader:** recursive malformed-value config recovery ([#1690](https://github.com/ZaxbyHub/opencode-swarm/issues/1690)) ([5a950c1](https://github.com/ZaxbyHub/opencode-swarm/commit/5a950c1cb4bef84fe9f73e7f83683610a32a887b))


### Bug Fixes

* rebase onto main 7.128.0 — adapt to simplified warning API ([0f21419](https://github.com/ZaxbyHub/opencode-swarm/commit/0f214197ff8a0f31e1351dd199c11243b46bbaf5))
* **security:** skip value recovery when guardrails explicitly disabled ([c1ac59f](https://github.com/ZaxbyHub/opencode-swarm/commit/c1ac59fa8aa0891c646735bd80efc02d2248e92f))

## [7.128.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.127.1...v7.128.0) (2026-07-23)


### Features

* **failover:** wire quota/rate-limit failover into remaining dispatch sites ([#1905](https://github.com/ZaxbyHub/opencode-swarm/issues/1905)) ([41c7399](https://github.com/ZaxbyHub/opencode-swarm/commit/41c739960c3740dee2ee66fb8d6c4a8b62b466c9))

## [7.127.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.127.0...v7.127.1) (2026-07-22)


### Bug Fixes

* **pr-workflow:** address review findings on banner-prefix change ([2a80a07](https://github.com/ZaxbyHub/opencode-swarm/commit/2a80a07f3253cc86ce967bfb3e96526b2ee02202))
* **pr-workflow:** prepend workflow banner instead of replacing architect text ([8ef6aca](https://github.com/ZaxbyHub/opencode-swarm/commit/8ef6aca08c901ba93249515f22a06e0cb54dba51))
* **pr-workflow:** prepend workflow banner instead of replacing architect text ([dc16748](https://github.com/ZaxbyHub/opencode-swarm/commit/dc167489338c07d18a660f693d3e0a6a45a478d7))

## [7.127.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.126.6...v7.127.0) (2026-07-22)


### Features

* **pr-workflow:** cross-harness portability + depth-tiered dispatch for PR review skills ([123ad1d](https://github.com/ZaxbyHub/opencode-swarm/commit/123ad1dbc548dbec4d92c82fb511d90b20fcbe33))
* **pr-workflow:** cross-harness portability + depth-tiered dispatch for PR review skills ([10c8345](https://github.com/ZaxbyHub/opencode-swarm/commit/10c83457e190f5b825d9bc5d836b704acc31ae9b))


### Bug Fixes

* **ci:** update stale skill-content assertions for the handoff-path and shim-parity fixes ([3fc7d7f](https://github.com/ZaxbyHub/opencode-swarm/commit/3fc7d7fdc624b2e5a9169549c5ef616fc8189ec4))
* **pr-workflow:** close depth-tier, ownership-overlap, and schema-rollback gaps from PR [#1934](https://github.com/ZaxbyHub/opencode-swarm/issues/1934) review ([4b021e7](https://github.com/ZaxbyHub/opencode-swarm/commit/4b021e7001bc723f6aad2f1341a4a92e4df568d4))
* **pr-workflow:** default hasSubmoduleChange for old gate state, fix embedded NUL bytes ([d5dbfc3](https://github.com/ZaxbyHub/opencode-swarm/commit/d5dbfc3dc819ad3e3a46b7ac68ccf3490ebd26eb))
* **pr-workflow:** stop over-scoping candidate extraction for fully-owned base lanes ([1a918d8](https://github.com/ZaxbyHub/opencode-swarm/commit/1a918d819e40b083d6c15e63de84bb14ebfe3167))

## [7.126.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.126.5...v7.126.6) (2026-07-22)


### Bug Fixes

* **pr-review:** enrich HEAD-verify, trigger-ID, and no-active-gate error messages (issue [#1931](https://github.com/ZaxbyHub/opencode-swarm/issues/1931)) ([27180d2](https://github.com/ZaxbyHub/opencode-swarm/commit/27180d290bda69de078d9b9dff5145c75a98032d))
* **pr-review:** enrich HEAD-verify, trigger-ID, and no-active-gate error messages (issue [#1931](https://github.com/ZaxbyHub/opencode-swarm/issues/1931)) ([372ebe3](https://github.com/ZaxbyHub/opencode-swarm/commit/372ebe3e2d79146f6e97028afcaf780aea7edb2c))

## [7.126.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.126.4...v7.126.5) (2026-07-21)


### Bug Fixes

* **config:** restore guardrails_defaults recovery when config file has errors ([a7583a7](https://github.com/ZaxbyHub/opencode-swarm/commit/a7583a77e881ed0c1fd85692455615a855c65def))
* **config:** simplify recovery metadata warnings, remove warningForRemovedKeys helper ([1e4761e](https://github.com/ZaxbyHub/opencode-swarm/commit/1e4761ef7a02b3351a8225e7e223e6a74b2870db))

## [7.126.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.126.3...v7.126.4) (2026-07-21)


### Bug Fixes

* **tests:** retire stability quarantine backlog ([df4929b](https://github.com/ZaxbyHub/opencode-swarm/commit/df4929b95f5e9d726db7125ef8bfbf905f32236f))

## [7.126.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.126.2...v7.126.3) (2026-07-21)


### Bug Fixes

* **init:** defer startup work until server resolves ([78fedf8](https://github.com/ZaxbyHub/opencode-swarm/commit/78fedf82f5c639942134578fd762f318672c61e8))
* **pr-workflow:** harden interruption wake ordering ([07c9a21](https://github.com/ZaxbyHub/opencode-swarm/commit/07c9a21a208d9e771c2152e3e2fc150821f8e702))
* **pr-workflow:** restore checkout bootstrap and interrupt control ([69b38c5](https://github.com/ZaxbyHub/opencode-swarm/commit/69b38c5ec8ae764926812234b1918918f2ca199a))
* **pr-workflow:** restore checkout bootstrap and interrupt control ([df8203b](https://github.com/ZaxbyHub/opencode-swarm/commit/df8203b59ebd2a33593b6324f037f89d9c3745b1))

## [7.126.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.126.1...v7.126.2) (2026-07-20)


### Bug Fixes

* **delegation-gate:** resolve task_id collision, split diagnostics, add gated-agent advisory ([5c9104d](https://github.com/ZaxbyHub/opencode-swarm/commit/5c9104dbaa7b350ab6e4dd03c4d6d78c8812e990))
* **delegation-gate:** resolve task_id collision, split diagnostics, add gated-agent advisory ([#1914](https://github.com/ZaxbyHub/opencode-swarm/issues/1914)) ([324a65d](https://github.com/ZaxbyHub/opencode-swarm/commit/324a65d31c89a1957bebfdaf73d23a08991ca551))
* **pr-workflow:** harden checkout preparation ([a723944](https://github.com/ZaxbyHub/opencode-swarm/commit/a723944bee24f2a8ba11f3d3754f359ec8f113a0))
* **pr-workflow:** unblock dirty checkout preparation ([fb6124b](https://github.com/ZaxbyHub/opencode-swarm/commit/fb6124b082365ced1e2ab91c92c073b3d9f2e89d))
* **pr-workflow:** unblock dirty checkout preparation ([da6b505](https://github.com/ZaxbyHub/opencode-swarm/commit/da6b50548e6c75b4c207b843c6d858356f2745d5))

## [7.126.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.126.0...v7.126.1) (2026-07-20)


### Bug Fixes

* **pr-workflow:** close feedback and loader recovery gaps ([628b90e](https://github.com/ZaxbyHub/opencode-swarm/commit/628b90ead99435aad693e2155955b501e45a20b4))
* **pr-workflow:** restore review gate capability contracts ([063fde5](https://github.com/ZaxbyHub/opencode-swarm/commit/063fde5c21d5380d467bb784813a8fa4a2708243))
* **pr-workflow:** restore review gate capability contracts ([870cd45](https://github.com/ZaxbyHub/opencode-swarm/commit/870cd45153d3ba595142736d38a77dd423469809))

## [7.126.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.125.6...v7.126.0) (2026-07-20)


### Features

* **loader:** expose recovery metadata + tighten turbo disclosure (FR-001-004) ([bead6a5](https://github.com/ZaxbyHub/opencode-swarm/commit/bead6a54768b2215bbff8aff9e694332be1935ba))

## [7.125.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.125.5...v7.125.6) (2026-07-20)


### Bug Fixes

* **architect:** make runtime reliably emit ACCEPTANCE on every coder/reviewer dispatch ([b9da7e5](https://github.com/ZaxbyHub/opencode-swarm/commit/b9da7e52b31c62f4850d7a24fd31ea78859efcc2))

## [7.125.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.125.4...v7.125.5) (2026-07-20)


### Bug Fixes

* **pr-workflow:** bound auto-resume and add abort escape hatch to mechanical gate ([a2e5c0a](https://github.com/ZaxbyHub/opencode-swarm/commit/a2e5c0a96504d6ec56fb8ac60b2e6d4bcf7fb68e))
* **pr-workflow:** bound auto-resume and add abort escape hatch to mechanical gate ([bf44dde](https://github.com/ZaxbyHub/opencode-swarm/commit/bf44ddee5f18420a26a74755f9c2af64db176bb4))

## [7.125.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.125.3...v7.125.4) (2026-07-19)


### Bug Fixes

* **delegation:** encoding-robust ACCEPTANCE checks, model quota failover, scope-activation + interpreter-eval shell-write fixes ([2616988](https://github.com/ZaxbyHub/opencode-swarm/commit/2616988a72f64be055f24e21c1d3b75367129e5e))
* **guardrails:** stop hard-blocking `python -m <module>` shell commands ([#1902](https://github.com/ZaxbyHub/opencode-swarm/issues/1902)) ([713e1b1](https://github.com/ZaxbyHub/opencode-swarm/commit/713e1b1e0abf4b40576b489562d8e072ad0c775a))
* **scope:** activate coder scope bindings from the real Task event shape ([e5d7865](https://github.com/ZaxbyHub/opencode-swarm/commit/e5d78652786406d1680823931be73e14d20a36a4))
* **session:** detect model divergence + silent cross-interrupt switch for the architect ([#1896](https://github.com/ZaxbyHub/opencode-swarm/issues/1896)) ([eacb1a2](https://github.com/ZaxbyHub/opencode-swarm/commit/eacb1a2cc267a6b3a78562b92564c2e0ef372ae0))

## [7.125.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.125.2...v7.125.3) (2026-07-19)


### Bug Fixes

* **config:** surface specific validation detail in /swarm diagnose ([1cb13a4](https://github.com/ZaxbyHub/opencode-swarm/commit/1cb13a496799c0efc34ab718e49abfffc4cbc9bc))

## [7.125.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.125.1...v7.125.2) (2026-07-19)


### Bug Fixes

* **knowledge-gate:** prevent permanent deadlock on KNOWLEDGE_ENFORCE_GATE_DENY ([63781a5](https://github.com/ZaxbyHub/opencode-swarm/commit/63781a5b01528a94317ba21e20952a748a348cc7))

## [7.125.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.125.0...v7.125.1) (2026-07-19)


### Bug Fixes

* **evidence:** add retention policy for web_search cache ([c2c52e4](https://github.com/ZaxbyHub/opencode-swarm/commit/c2c52e4afca7caa8525a115b6048a3a23b528e8e))
* **evidence:** add retention policy for web_search cache (closes [#1184](https://github.com/ZaxbyHub/opencode-swarm/issues/1184)) ([f0952cb](https://github.com/ZaxbyHub/opencode-swarm/commit/f0952cb1f0ee7f4f78d9d9f04858b8efa55ec93b))
* **evidence:** address PR review findings on cache retention ([b89f40b](https://github.com/ZaxbyHub/opencode-swarm/commit/b89f40b73f195905c3d0631445ec94bafac264da))

## [7.125.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.124.0...v7.125.0) (2026-07-18)


### Features

* **pr-workflow:** enforce mechanical review gates ([725283f](https://github.com/ZaxbyHub/opencode-swarm/commit/725283fd3cbf2f2ad94ebd27e431db2d3b49ef60))

## [7.124.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.123.0...v7.124.0) (2026-07-18)


### Features

* **knowledge:** share opt-in repository memory across linked swarms ([#1850](https://github.com/ZaxbyHub/opencode-swarm/issues/1850)) ([e28f9d2](https://github.com/ZaxbyHub/opencode-swarm/commit/e28f9d27e6a4f2052ff1f0ae7ef4b1b474b5f582))


### Bug Fixes

* **commands:** update command-parity baselines for [#1850](https://github.com/ZaxbyHub/opencode-swarm/issues/1850) memory link/unlink ([39dfe73](https://github.com/ZaxbyHub/opencode-swarm/commit/39dfe7394ff556ce6ae3aee518efd30e93e25648))
* **knowledge:** address PR review findings for [#1850](https://github.com/ZaxbyHub/opencode-swarm/issues/1850) memory sharing ([6964f9f](https://github.com/ZaxbyHub/opencode-swarm/commit/6964f9fbe212ece44adf70e842732a4752f706c3))
* **smoke:** bump bundle size budget to 5.0MB for [#1850](https://github.com/ZaxbyHub/opencode-swarm/issues/1850) cohort memory sharing ([00e3280](https://github.com/ZaxbyHub/opencode-swarm/commit/00e328057d680430aa5804917c66fea9fcf6b309))

## [7.123.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.122.1...v7.123.0) (2026-07-18)


### Features

* **skills:** canonicalize issue-tracer with full-resolution contract and per-agent adapters ([0fc66ac](https://github.com/ZaxbyHub/opencode-swarm/commit/0fc66aca1db48ccb466f21e641f94b7b5bf0f1f6))

## [7.122.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.122.0...v7.122.1) (2026-07-17)


### Bug Fixes

* align arbitrary swarm identity checks ([c568294](https://github.com/ZaxbyHub/opencode-swarm/commit/c568294ed6c57ffee16a933659e240a0eb5c42a9))
* close issue 1875 review gaps ([78e86fd](https://github.com/ZaxbyHub/opencode-swarm/commit/78e86fd626ca4937e646aa05a7c59aae9a237801))
* **guardrails:** close issue 1875 audit gaps ([8f1fddb](https://github.com/ZaxbyHub/opencode-swarm/commit/8f1fddbf72d6e775ebb9f4e7825240a53bade6a0))
* **guardrails:** close non-transient command retry loop ([3664318](https://github.com/ZaxbyHub/opencode-swarm/commit/366431804f5691e20613e61287121e7535e4dcd6))
* **guardrails:** isolate nontransient invocation state ([4fc29a8](https://github.com/ZaxbyHub/opencode-swarm/commit/4fc29a8d83d388191ee82f0a83856a2c0c333d9b))
* **guardrails:** stop non-transient command loops ([a6eff96](https://github.com/ZaxbyHub/opencode-swarm/commit/a6eff9673eb59665011456db87681c393b6a1c31))
* keep coder behavior swarm-name agnostic ([f29b06f](https://github.com/ZaxbyHub/opencode-swarm/commit/f29b06f375636e0d3eee241e9417cd98f16f0fcd))

## [7.122.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.121.4...v7.122.0) (2026-07-17)


### Features

* **knowledge:** real-host injection + trustworthy receipt accounting ([#1849](https://github.com/ZaxbyHub/opencode-swarm/issues/1849)) ([aa17ee9](https://github.com/ZaxbyHub/opencode-swarm/commit/aa17ee9b9995e2ff8c0ded22f3dd6fd506982e2f))

## [7.121.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.121.3...v7.121.4) (2026-07-17)


### Bug Fixes

* **db:** add node:sqlite fallback so the plugin runs under Node sidecar ([1c999bd](https://github.com/ZaxbyHub/opencode-swarm/commit/1c999bd799568ee164a1f12fcb73c8d6319fef6c))
* **db:** add node:sqlite fallback so the plugin runs under Node sidecar ([149a0aa](https://github.com/ZaxbyHub/opencode-swarm/commit/149a0aab94302f53167357ffb2b0442ed142b5c4))

## [7.121.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.121.2...v7.121.3) (2026-07-17)


### Bug Fixes

* **tui:** address issue 1756 review feedback ([bb482bf](https://github.com/ZaxbyHub/opencode-swarm/commit/bb482bf530c545ba4f7973fed9a36800777b517d))
* **tui:** complete issue 1756 safety closeout ([8e5af25](https://github.com/ZaxbyHub/opencode-swarm/commit/8e5af25d31cdea921d9b611711d731bc22474f40))

## [7.121.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.121.1...v7.121.2) (2026-07-16)


### Bug Fixes

* **delegation:** wire spec FR/acceptance content into coder and reviewer delegations ([2b179f2](https://github.com/ZaxbyHub/opencode-swarm/commit/2b179f200ebef4a3296df8e9775a034b640d4863))

## [7.121.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.121.0...v7.121.1) (2026-07-16)


### Bug Fixes

* **issue-ingest:** persist issue reference durably and wire deterministic --trace transition ([39eaf2a](https://github.com/ZaxbyHub/opencode-swarm/commit/39eaf2a6de5f6951130194143b80b515dccdaf70))
* **issue-ingest:** persist issue reference durably and wire deterministic --trace transition ([3bade65](https://github.com/ZaxbyHub/opencode-swarm/commit/3bade65203b0bfc469ddc7820d9533af577fd5ea)), closes [#1688](https://github.com/ZaxbyHub/opencode-swarm/issues/1688)

## [7.121.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.120.0...v7.121.0) (2026-07-16)


### Features

* **drift-check:** add recurrence-guard detectors and parity tests ([#1808](https://github.com/ZaxbyHub/opencode-swarm/issues/1808)) ([4b1dcc0](https://github.com/ZaxbyHub/opencode-swarm/commit/4b1dcc0514a7f29a0d5cbebde3e00ac4c8cd197d))

## [7.120.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.119.0...v7.120.0) (2026-07-16)


### Features

* **knowledge:** cohort-safe pooled curation with provenance and fair scanning ([8be07cf](https://github.com/ZaxbyHub/opencode-swarm/commit/8be07cf5d48e83b2cafb3dfc612ee8559edc48ec))


### Bug Fixes

* **knowledge:** address Stage B review — wire generation consumer + test the worktree race (F-09/PRR-003, F-21) ([a9b3f2e](https://github.com/ZaxbyHub/opencode-swarm/commit/a9b3f2e06858938d2ff690418e2debf396b12b64))
* **knowledge:** PR [#1862](https://github.com/ZaxbyHub/opencode-swarm/issues/1862) feedback — config fingerprint, command bypass, worktree id, diagnostics (F-01,F-02,F-06,F-08,PRR-008,PRR-009) ([fa66a15](https://github.com/ZaxbyHub/opencode-swarm/commit/fa66a15cd9594a13bdafe9f0d60e275b8d714b0a))
* **knowledge:** PR [#1862](https://github.com/ZaxbyHub/opencode-swarm/issues/1862) feedback — migrate rewrite-history + curation-proposals on link/unlink (F-15) ([96e0c13](https://github.com/ZaxbyHub/opencode-swarm/commit/96e0c13768a5885a837f8548c637311037dbc981))
* **knowledge:** PR [#1862](https://github.com/ZaxbyHub/opencode-swarm/issues/1862) feedback — purge routes through ownership policy, document skill-retire disposition (F-03, PRR-006) ([c9fae7a](https://github.com/ZaxbyHub/opencode-swarm/commit/c9fae7a621b1549eb576b74d28defa2dc61086eb))
* **knowledge:** PR [#1862](https://github.com/ZaxbyHub/opencode-swarm/issues/1862) feedback — real curator CAS + generation-stamp idempotency (F-05,PRR-004,F-09,PRR-003,F-06) ([fd0d204](https://github.com/ZaxbyHub/opencode-swarm/commit/fd0d2048cd954c3418df0364540ce4a47344ae66))
* **knowledge:** PR [#1862](https://github.com/ZaxbyHub/opencode-swarm/issues/1862) feedback — route hive dedup-merge through the policy with an audit record (PRR-007) ([5b6ca4c](https://github.com/ZaxbyHub/opencode-swarm/commit/5b6ca4cf4f2f60ddca188951f209b9f5fe58c19f))
* **knowledge:** PR [#1862](https://github.com/ZaxbyHub/opencode-swarm/issues/1862) feedback — wire CAS into archive, audit purge overrides, real config (PRR-002,PRR-010,F-06,F-07) ([f8dc5ed](https://github.com/ZaxbyHub/opencode-swarm/commit/f8dc5ed0ca6d48476a4e1b9ee31cd3f2a7b91558))
* **knowledge:** resolve PR [#1862](https://github.com/ZaxbyHub/opencode-swarm/issues/1862) CI-red merge blockers (F-10..F-14, PRR-001/001a) ([91e1fae](https://github.com/ZaxbyHub/opencode-swarm/commit/91e1faef23e54200ae3ec666d18d6aa6853785bf))

## [7.119.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.118.1...v7.119.0) (2026-07-15)


### Features

* **scripts:** add swarm-model config CLI (supersedes [#1857](https://github.com/ZaxbyHub/opencode-swarm/issues/1857)) ([e77461f](https://github.com/ZaxbyHub/opencode-swarm/commit/e77461fedc00547639d7ad56b8d3650799c3b31b))

## [7.118.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.118.0...v7.118.1) (2026-07-15)


### Bug Fixes

* **tui:** migrate command/plan/worktree/turbo/parallel/agents/council/sbom console writes + close epic (PR5/5 [#1756](https://github.com/ZaxbyHub/opencode-swarm/issues/1756)) ([3c7b351](https://github.com/ZaxbyHub/opencode-swarm/commit/3c7b3518e933fd539666b0f9c861524bf197aa8b))

## [7.118.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.117.0...v7.118.0) (2026-07-15)


### Features

* **knowledge:** transactional hive promotion with preserved lineage ([#1847](https://github.com/ZaxbyHub/opencode-swarm/issues/1847)) ([10a692e](https://github.com/ZaxbyHub/opencode-swarm/commit/10a692e4d2895f3b66a5bd5f8ae497a73df0848a))
* **knowledge:** transactional hive promotion with preserved lineage ([#1847](https://github.com/ZaxbyHub/opencode-swarm/issues/1847)) ([78355be](https://github.com/ZaxbyHub/opencode-swarm/commit/78355be9ceee5e692e5ee5f826d24f1fcf2bacff))


### Bug Fixes

* **knowledge:** resolve PR [#1856](https://github.com/ZaxbyHub/opencode-swarm/issues/1856) review findings (F-001..F-012, PRR-1..7) ([892f588](https://github.com/ZaxbyHub/opencode-swarm/commit/892f588ee46f09af0407c77fc58ab79b3159b9c4))

## [7.117.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.116.1...v7.117.0) (2026-07-15)


### Features

* **knowledge:** canonical cohort identity and provenance-preserving family migration ([5f78ee6](https://github.com/ZaxbyHub/opencode-swarm/commit/5f78ee6f49054396e5f4667d77e0922d7f121ea3))
* **knowledge:** canonical cohort identity and provenance-preserving family migration ([51a7d73](https://github.com/ZaxbyHub/opencode-swarm/commit/51a7d73fdacf947b453ece9900f84323d2dd7f42))


### Bug Fixes

* **knowledge:** address PR review findings ([#1851](https://github.com/ZaxbyHub/opencode-swarm/issues/1851)) ([8c8acf5](https://github.com/ZaxbyHub/opencode-swarm/commit/8c8acf565b54ac6f8fc4a7197f10bc348b6f8860))
* **knowledge:** normalize cohort-id path separators for Windows worktree convergence ([c3d1e5f](https://github.com/ZaxbyHub/opencode-swarm/commit/c3d1e5f9767f0e5fcb5a5f8560d0b1d2a7236f9e))
* **knowledge:** resolve absolute git-common-dir so worktrees converge on Windows ([e2b1b86](https://github.com/ZaxbyHub/opencode-swarm/commit/e2b1b86ae37e3640871955e4339f2a87e7932450))

## [7.116.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.116.0...v7.116.1) (2026-07-14)


### Bug Fixes

* **swarm:** finalize/reset lifecycle fixes, finalize --dry-run, portable commit-pr ([#1692](https://github.com/ZaxbyHub/opencode-swarm/issues/1692)) ([9d2e87d](https://github.com/ZaxbyHub/opencode-swarm/commit/9d2e87d5be922fddbf475d9be69e1c262a803d1e))
* **tests:** pay down knowledge-test quarantine debt and add CI portability lints ([#1737](https://github.com/ZaxbyHub/opencode-swarm/issues/1737)) ([4704e94](https://github.com/ZaxbyHub/opencode-swarm/commit/4704e9448e870d300780e79b1d7d3c9da271857c))

## [7.116.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.115.0...v7.116.0) (2026-07-14)


### Features

* **evaluation:** add bounded evaluation substrate ([c39c35a](https://github.com/ZaxbyHub/opencode-swarm/commit/c39c35a2cd378d4af7b880569773a1b3d5094ac2))


### Bug Fixes

* **evaluation:** fail closed on unknown swarm selection ([0d83275](https://github.com/ZaxbyHub/opencode-swarm/commit/0d8327523e6f3777610fd6e7390e147bc1768333))
* **evaluation:** resolve review feedback and merge conflicts ([7437aa1](https://github.com/ZaxbyHub/opencode-swarm/commit/7437aa18f9021055cdbac42f9312ff660a63fcf3))

## [7.115.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.9...v7.115.0) (2026-07-14)


### Features

* **apply-patch:** opt-in fuzzy text-matching fallback (port hermes 9-strategy chain) ([cdba875](https://github.com/ZaxbyHub/opencode-swarm/commit/cdba8755eb147301a817449fc5debd788ae46bad))


### Bug Fixes

* **config-doctor:** register apply_patch key in validateConfigKey ([#1841](https://github.com/ZaxbyHub/opencode-swarm/issues/1841)) ([879ba7a](https://github.com/ZaxbyHub/opencode-swarm/commit/879ba7a298c11d065e5087a45f41b6d2c0762334))

## [7.114.9](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.8...v7.114.9) (2026-07-14)


### Bug Fixes

* **skills:** address implementation review findings for ci-monitor wiring ([e003295](https://github.com/ZaxbyHub/opencode-swarm/commit/e003295431d050c01492043e43ce40f73f52e2e7))
* **skills:** wire 7 unreachable bundled skills into consumer runtimes ([d2b989f](https://github.com/ZaxbyHub/opencode-swarm/commit/d2b989f1b7d103d281ff0c8f104b0a3b37dbde6a))
* **skills:** wire 7 unreachable bundled skills into consumer runtimes ([8985bc6](https://github.com/ZaxbyHub/opencode-swarm/commit/8985bc63ed761beef3a4bc4e00da1bae65059140)), closes [#1806](https://github.com/ZaxbyHub/opencode-swarm/issues/1806)
* **tests:** add ci-monitor to registry.tool-policy EXPECTED_NONE set ([a4b7cc0](https://github.com/ZaxbyHub/opencode-swarm/commit/a4b7cc0b6c3ed02383dfb17294ddd8cdade46935))

## [7.114.8](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.7...v7.114.8) (2026-07-13)


### Bug Fixes

* **audit:** resolve medium and low severity defects from the 2026-07-09 audit ([2d96efd](https://github.com/ZaxbyHub/opencode-swarm/commit/2d96efd884c2ecfecfae9264a0a3f6adfacbe96b))
* **cli:** make path-guard depth checks cross-platform ([39c9786](https://github.com/ZaxbyHub/opencode-swarm/commit/39c978665830975efe2679320bdab86a9e4aff05))

## [7.114.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.6...v7.114.7) (2026-07-13)


### Bug Fixes

* **tui:** migrate tool-path console.warn/error to logger.log (PR4/5 [#1755](https://github.com/ZaxbyHub/opencode-swarm/issues/1755)) ([a5ed1f1](https://github.com/ZaxbyHub/opencode-swarm/commit/a5ed1f12495233cd08801fb3940d9f4e5923bb2b))

## [7.114.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.5...v7.114.6) (2026-07-13)


### Bug Fixes

* **tui:** migrate hook-path console.warn to advisoryWarn/log (PR3/5 [#1754](https://github.com/ZaxbyHub/opencode-swarm/issues/1754)) ([4c20f70](https://github.com/ZaxbyHub/opencode-swarm/commit/4c20f70193f4916cd5ae146c1e93528745cfd8c8))

## [7.114.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.4...v7.114.5) (2026-07-13)


### Bug Fixes

* **pr-review:** repair phase 4 and regression sweeps ([b0f88a9](https://github.com/ZaxbyHub/opencode-swarm/commit/b0f88a9090d63b83ddeb32a98215bce57c9550fa))

## [7.114.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.3...v7.114.4) (2026-07-13)


### Bug Fixes

* **skills:** correct injection-recording attribution + extract testable unit ([e92bd0f](https://github.com/ZaxbyHub/opencode-swarm/commit/e92bd0fb623f1f2779cc1475521bc2f541fe8a9b))

## [7.114.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.2...v7.114.3) (2026-07-13)


### Bug Fixes

* **swarm-close:** remove stale spec-drift state on finalize and reset ([9e37e71](https://github.com/ZaxbyHub/opencode-swarm/commit/9e37e71e17d8a092baec16a835e115fff7a7689a))

## [7.114.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.1...v7.114.2) (2026-07-12)


### Bug Fixes

* **ci:** always run update-pr-notes so release PRs get rich fragment notes ([c21bd84](https://github.com/ZaxbyHub/opencode-swarm/commit/c21bd8476bfdb8533bb29887cffc484e7841c8b2))
* **security:** correct drive-letter asymmetry in validateSymlinkBoundary ([aed1382](https://github.com/ZaxbyHub/opencode-swarm/commit/aed13825d52e4031ac0285646749593f1c316a37))

## [7.114.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.114.0...v7.114.1) (2026-07-12)


### Bug Fixes

* **skills:** truth-sweep — correct drifted skill prose to match code (PR-1/6, [#1804](https://github.com/ZaxbyHub/opencode-swarm/issues/1804)) ([873105b](https://github.com/ZaxbyHub/opencode-swarm/commit/873105b494b152cc41c30ef49f3e1a7c7f8cc7a7))
* **skills:** truth-sweep — correct drifted skill prose to match code (PR-1/6) ([4860f68](https://github.com/ZaxbyHub/opencode-swarm/commit/4860f68e28f5b6b41131c53db7697cbebc1862d3))

## [7.114.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.113.4...v7.114.0) (2026-07-12)


### Features

* **audit-1781:** test-cap ratchet, status escalation, drift:fix, tool-registration reverse guard ([f643e47](https://github.com/ZaxbyHub/opencode-swarm/commit/f643e479bd0349cfad1c0030bdedc8b019ac2b87))


### Bug Fixes

* **pr-feedback:** resolve Biome CI + fix pipefail ratchet bug ([e596541](https://github.com/ZaxbyHub/opencode-swarm/commit/e5965410f0416c5f67055c0154aa604b18bbbcf5))

## [7.113.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.113.3...v7.113.4) (2026-07-12)


### Bug Fixes

* **curator:** bound hive promotion recommendations ([9300a0e](https://github.com/ZaxbyHub/opencode-swarm/commit/9300a0e2655486da325bf0ba5c7e894f15007a0a))

## [7.113.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.113.2...v7.113.3) (2026-07-12)


### Bug Fixes

* apply already-established cross-platform patterns to 2 missed tests ([d47d4e4](https://github.com/ZaxbyHub/opencode-swarm/commit/d47d4e4e5cbeae4d98b534cd1f0ce81c8b309d4e))
* apply macOS /var-symlink fix to duplicate test in sibling file ([2d9e274](https://github.com/ZaxbyHub/opencode-swarm/commit/2d9e27477ea52f14d4cf857c69410804b7e35f3e))
* resolve critical + high audit defects ([#1778](https://github.com/ZaxbyHub/opencode-swarm/issues/1778)) ([deabc8a](https://github.com/ZaxbyHub/opencode-swarm/commit/deabc8a5ec18be4aa756b1d05fa3a72836af50c6))

## [7.113.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.113.1...v7.113.2) (2026-07-11)


### Bug Fixes

* **gates:** harden skill and evidence workflows ([5004d25](https://github.com/ZaxbyHub/opencode-swarm/commit/5004d25090c9fcbe7cceb481d5097dd890b2fc93))

## [7.113.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.113.0...v7.113.1) (2026-07-11)


### Bug Fixes

* **tui:** migrate init-path console.warn to advisoryWarn (PR2/5 [#1753](https://github.com/ZaxbyHub/opencode-swarm/issues/1753)) ([c81024d](https://github.com/ZaxbyHub/opencode-swarm/commit/c81024dda4ed4583480bc93506fa69209d03768b))

## [7.113.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.112.2...v7.113.0) (2026-07-11)


### Features

* **skills:** isolate plugin skills with audience routing ([4d78429](https://github.com/ZaxbyHub/opencode-swarm/commit/4d78429a047df2818c4af4653956f55c774b7272))
* **skills:** isolate plugin skills with audience routing ([5972d3e](https://github.com/ZaxbyHub/opencode-swarm/commit/5972d3e4f23cae0a85a6b0c3f35f90eafce6f65e))

## [7.112.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.112.1...v7.112.2) (2026-07-10)


### Bug Fixes

* **scripts:** resolve commit SHA links in release-please bodies to inject pending fragments ([e5d4269](https://github.com/ZaxbyHub/opencode-swarm/commit/e5d4269794d0b9b79fc176096cc30dea33097914))

## [7.112.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.112.0...v7.112.1) (2026-07-10)


### Bug Fixes

* **knowledge:** revive auto-injection path & fix outcome attribution ([#1768](https://github.com/ZaxbyHub/opencode-swarm/issues/1768)) ([32c69df](https://github.com/ZaxbyHub/opencode-swarm/commit/32c69df5e55901412a22332d2f0eabcf9306a91c))
* **knowledge:** revive auto-injection path & fix outcome attribution ([#1768](https://github.com/ZaxbyHub/opencode-swarm/issues/1768)) ([a9a6a73](https://github.com/ZaxbyHub/opencode-swarm/commit/a9a6a732e842cb0bd10bcc0fde4f0b7d1e83cd60))

## [7.112.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.111.0...v7.112.0) (2026-07-10)


### Features

* **qol:** address 7 friction points from long swarm sessions ([#1746](https://github.com/ZaxbyHub/opencode-swarm/issues/1746)) ([05fac89](https://github.com/ZaxbyHub/opencode-swarm/commit/05fac895ce21c46ee9a36a0f902897c14be3fb79))


### Bug Fixes

* **feedback:** resolve pr 1780 review findings ([4f56880](https://github.com/ZaxbyHub/opencode-swarm/commit/4f568809284cd78ec956372f55ee7c19664fb307))
* **quality:** remove unused resolveDelegatedPlanTaskIds + biome string template ([4d34cc5](https://github.com/ZaxbyHub/opencode-swarm/commit/4d34cc50039f3c3a5b65a360e5e057e4918593d2))
* **quality:** underscore unused 'directory' param in preserveDirtyWorktreeAtPath ([885e4d2](https://github.com/ZaxbyHub/opencode-swarm/commit/885e4d2b4e9fafdaed2cf63d54ab30bb95dc17f6))
* **quality:** use template literal in ci-simulate.ts extractFileLineReferences call ([2557f5c](https://github.com/ZaxbyHub/opencode-swarm/commit/2557f5cd9cecad23c6b930894a5ee2b79d850128))

## [7.111.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.110.2...v7.111.0) (2026-07-10)


### Features

* **swarm:** close workflow friction gaps ([08423cf](https://github.com/ZaxbyHub/opencode-swarm/commit/08423cf4c165d5410b23998265c82ed8d5214c0d))

## [7.110.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.110.1...v7.110.2) (2026-07-09)


### Bug Fixes

* **scope:** correct TTL=0 expiry boundary (&gt; -&gt; &gt;=) for merge-queue stability ([9ed5c35](https://github.com/ZaxbyHub/opencode-swarm/commit/9ed5c358b9d60fc9c5b056faa69d65871aa297f3))
* **scope:** correct TTL=0 expiry boundary for merge-queue stability ([8ab3dc0](https://github.com/ZaxbyHub/opencode-swarm/commit/8ab3dc047e06080ecf58c0b929b4fa116ca2cb2e))

## [7.110.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.110.0...v7.110.1) (2026-07-08)


### Bug Fixes

* **bundled-skills:** stop raw console.warn polluting the TUI + add advisoryWarn helper ([a5f0cee](https://github.com/ZaxbyHub/opencode-swarm/commit/a5f0ceee6f92b3a5ef994311da41c4a3977c98b4))
* **knowledge:** repair knowledge skill pipeline ([a59d542](https://github.com/ZaxbyHub/opencode-swarm/commit/a59d5422852724197f94c48cb6918c1f27da21ad))

## [7.110.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.109.4...v7.110.0) (2026-07-08)


### Features

* **skills:** add swarm-ci-monitor skill for end-to-end CI monitoring and squash-merge closeout ([ba948b4](https://github.com/ZaxbyHub/opencode-swarm/commit/ba948b40159e1641d158d2efbd815abac1f94ad2))

## [7.109.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.109.3...v7.109.4) (2026-07-08)


### Bug Fixes

* **config:** preserve config around invalid gates entries ([bf4951b](https://github.com/ZaxbyHub/opencode-swarm/commit/bf4951b250169c09784ea70b972d6c1cceac52f6))
* **config:** preserve config around invalid gates entries ([e305d75](https://github.com/ZaxbyHub/opencode-swarm/commit/e305d75308bccce16d58ef1cc665b89c210e8213))

## [7.109.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.109.2...v7.109.3) (2026-07-08)


### Bug Fixes

* **skills:** close TOCTOU race in clearSkillLinks, cap retired_skill_history, correct G8 gate docs ([c6f37b7](https://github.com/ZaxbyHub/opencode-swarm/commit/c6f37b75b35b2cae3ea601f503faab33957eacbb))
* **skills:** gate activation on eval, stamp draft sources, route curator archive through shared invalidator, clear retire links ([3ddd7ee](https://github.com/ZaxbyHub/opencode-swarm/commit/3ddd7ee853b01ffa85762e98a15c7cd061903ce0))
* **test:** unbreak skill-regenerate evaluate=true test after G8 auto-stub wiring ([3fe6757](https://github.com/ZaxbyHub/opencode-swarm/commit/3fe6757ce60009fee7ed1b9bdfd5db2c35bdbba9))

## [7.109.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.109.1...v7.109.2) (2026-07-07)


### Bug Fixes

* **docs:** align qa gate count claims ([6fb2dbb](https://github.com/ZaxbyHub/opencode-swarm/commit/6fb2dbb7c6bec0ff9accb8d6dfa4d58475beb6de))
* **docs:** align qa gate count claims ([874d261](https://github.com/ZaxbyHub/opencode-swarm/commit/874d2616c68d7f7b8b864149f64ebb813be97430))
* **test:** tolerate EBUSY/ENOTEMPTY in init-safety afterAll cleanup on Windows ([7df5d8a](https://github.com/ZaxbyHub/opencode-swarm/commit/7df5d8a57b2eef23e22ad05bcf461fc80dbd277c))
* **test:** tolerate EBUSY/ENOTEMPTY in init-safety afterAll cleanup on Windows ([7db67c0](https://github.com/ZaxbyHub/opencode-swarm/commit/7db67c011b786b508d10bb7bcc0e5e1fccc6a63a))

## [7.109.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.109.0...v7.109.1) (2026-07-07)


### Bug Fixes

* **gates:** mechanize plan critic and FR coverage ([5497f35](https://github.com/ZaxbyHub/opencode-swarm/commit/5497f35f45d7dec9abd3f250609dc51cc22a3577))
* **guardrails:** scope-exempt git worktree remove --force for swarm-managed worktrees ([8ef0359](https://github.com/ZaxbyHub/opencode-swarm/commit/8ef0359554088d4ed4808d1a18da002e10d63752))

## [7.109.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.108.0...v7.109.0) (2026-07-07)


### Features

* **sdd:** make mode skills effective-spec aware ([2edb943](https://github.com/ZaxbyHub/opencode-swarm/commit/2edb943cc09c0d03b56a03d673d87f8f2bdb7a21))
* **sdd:** make mode skills effective-spec aware ([e5782f3](https://github.com/ZaxbyHub/opencode-swarm/commit/e5782f3afd3fdf8a89a28efc6308c126ef7b488c))

## [7.108.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.107.6...v7.108.0) (2026-07-07)


### Features

* **worktree:** per-lane runtime isolation on top of worktree lane isolation ([cafb000](https://github.com/ZaxbyHub/opencode-swarm/commit/cafb000a5653cb9e1aa729067a15cf6c5e4af978))


### Bug Fixes

* correct orphanedBranches field, add port_base schema bound, add runtime_isolation release fragment ([4a772ea](https://github.com/ZaxbyHub/opencode-swarm/commit/4a772eae1099e6ad81ddd8302e68342ed21c8226)), closes [#1226](https://github.com/ZaxbyHub/opencode-swarm/issues/1226)
* initGitRepo order (git init before config) + targeted diagnostics ([3ab0dba](https://github.com/ZaxbyHub/opencode-swarm/commit/3ab0dba529176f71c79c244a05372a57e2ed0054))
* listLaneBranches uses portable branch listing (no --list glob) ([18621e5](https://github.com/ZaxbyHub/opencode-swarm/commit/18621e577a6c7ba655c7b44569f3aeec6cda6949))
* mock tryAcquireLock in init-orphan-recovery tests, use process.execPath in url-security test ([08e5bbe](https://github.com/ZaxbyHub/opencode-swarm/commit/08e5bbeb775707507dff053d4788d22cf3ba8736))
* quarantine pre-existing integration-worktree failure + remove diagnostics ([3f3151b](https://github.com/ZaxbyHub/opencode-swarm/commit/3f3151b69bab292c0db2e701e014e85b01d21490))
* **review-hardening:** TOCTOU lock acquisition, serialization bypass guard, eviction gap, shallow copy deep-clone ([11be156](https://github.com/ZaxbyHub/opencode-swarm/commit/11be156cd52dcfee85f3fd56171bfa00e08f8966)), closes [#1226](https://github.com/ZaxbyHub/opencode-swarm/issues/1226)
* **worktree:** replace blocking cpSync with async fs.promises.cp + validate newlines in env values ([702806d](https://github.com/ZaxbyHub/opencode-swarm/commit/702806d6952459f7986294d16f54bddfed6402cd)), closes [#1226](https://github.com/ZaxbyHub/opencode-swarm/issues/1226)

## [7.107.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.107.5...v7.107.6) (2026-07-06)


### Bug Fixes

* biome format — wrap long line in process-improvements test ([2e24ed7](https://github.com/ZaxbyHub/opencode-swarm/commit/2e24ed74eafd950a22890cafa4c2309d0f2f5432))
* resolve .claude adapter in phase-wrap design-docs test ([0161dcf](https://github.com/ZaxbyHub/opencode-swarm/commit/0161dcf86272241e008ba1469083b19ddee66e43))
* resolve swarm-pr-review findings + merge conflict fixes ([4704882](https://github.com/ZaxbyHub/opencode-swarm/commit/4704882420df41c9de1394a1884ddcb5d7b0a3f4))
* **skills:** codify retrospective process guidance ([e0ce947](https://github.com/ZaxbyHub/opencode-swarm/commit/e0ce9476571143e3146a9b071fc145d2088980c5))
* **skills:** codify retrospective process guidance ([01f6ccd](https://github.com/ZaxbyHub/opencode-swarm/commit/01f6ccd121bd450a6f8a9f3d4577503b808799b6))

## [7.107.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.107.4...v7.107.5) (2026-07-06)


### Bug Fixes

* **ci:** pay down test quarantine debt ([#1729](https://github.com/ZaxbyHub/opencode-swarm/issues/1729)) ([fce4c64](https://github.com/ZaxbyHub/opencode-swarm/commit/fce4c64eaa6696bc352e9d4d225deb251bbf037d))
* **ci:** re-quarantine 2 integration tests with ubuntu CI-only failures ([#1729](https://github.com/ZaxbyHub/opencode-swarm/issues/1729)) ([2a73d49](https://github.com/ZaxbyHub/opencode-swarm/commit/2a73d4959edd4de746c191323436d9bcd941e884))
* **ci:** resolve merge_group failures across macOS + Windows ([#1729](https://github.com/ZaxbyHub/opencode-swarm/issues/1729)) ([980e4a7](https://github.com/ZaxbyHub/opencode-swarm/commit/980e4a724fea78991144ea88aa543f64bc5f15e8))
* **ci:** skip coverage when unit fails + fix Windows worktree tmpdir + re-quarantine macOS lean worktree tests ([#1729](https://github.com/ZaxbyHub/opencode-swarm/issues/1729)) ([a8d9c34](https://github.com/ZaxbyHub/opencode-swarm/commit/a8d9c34c20db3263d9bd89bd77c8d199012e4b9a))
* **test:** bump pre-check-batch-sast test timeout to 90s for Windows CI ([#1729](https://github.com/ZaxbyHub/opencode-swarm/issues/1729)) ([8813555](https://github.com/ZaxbyHub/opencode-swarm/commit/88135552cfa4fb67655b1190afed7e09c2bf620f))
* **worktree:** realpath-resolve tmpdir in shortenWorktreePath ([#1729](https://github.com/ZaxbyHub/opencode-swarm/issues/1729)) ([6733e8b](https://github.com/ZaxbyHub/opencode-swarm/commit/6733e8b3d49bb13a0dde468ae8ed41d1bb51a8ed))
* **worktree:** use suffix-based path comparison for Windows 8.3 portability ([#1729](https://github.com/ZaxbyHub/opencode-swarm/issues/1729)) ([409d1fc](https://github.com/ZaxbyHub/opencode-swarm/commit/409d1fcf5f136cb9319c54f66bb63b154081c86b))

## [7.107.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.107.3...v7.107.4) (2026-07-06)


### Bug Fixes

* **ci:** quarantine 4 pre-existing failing test files ([f491360](https://github.com/ZaxbyHub/opencode-swarm/commit/f491360adb6d7e4d529dc19bf2e6c583b997f088))
* **ci:** quarantine knowledge-floor-action.test.ts for CI flake ([a5879cc](https://github.com/ZaxbyHub/opencode-swarm/commit/a5879ccb38a30a182ca58a31f20f58c7e3fa007f))
* **knowledge:** address review findings for PR [#1727](https://github.com/ZaxbyHub/opencode-swarm/issues/1727) (round 2) ([54d66f9](https://github.com/ZaxbyHub/opencode-swarm/commit/54d66f985faf37ea364e141481cf4f7ec906c431))
* **knowledge:** lifecycle/retrieval consistency ([#1716](https://github.com/ZaxbyHub/opencode-swarm/issues/1716)) ([4238102](https://github.com/ZaxbyHub/opencode-swarm/commit/42381025532e3208d79680df9639f73c293836c2))
* **quality-gates:** address pr-review findings F-001..F-007 ([a593a5b](https://github.com/ZaxbyHub/opencode-swarm/commit/a593a5b1239600f11551f7eab3655068604e786a))
* **quality-gates:** close pr-review findings FB-001..FB-003 ([a3df077](https://github.com/ZaxbyHub/opencode-swarm/commit/a3df077e73eb618b3282b4a94452d04d5302a861))
* **quality-gates:** wire missing language coverage ([50e26ed](https://github.com/ZaxbyHub/opencode-swarm/commit/50e26edea2d744033042515cdf962c19c3e76677))
* **quality-gates:** wire missing language coverage ([b1115f4](https://github.com/ZaxbyHub/opencode-swarm/commit/b1115f48cd873bd17ea6df2d3bad2c5db5a34ac2))
* **test:** add src/evidence/task-file to mock.module allowlist ([f2478d5](https://github.com/ZaxbyHub/opencode-swarm/commit/f2478d5365bd0b07d88085af983e649c7c1f10e4))
* **test:** align pre-existing migrate assertions with actual messages ([fcc131a](https://github.com/ZaxbyHub/opencode-swarm/commit/fcc131a796b638404e781c49a7dcdba4cc3f179e))
* **test:** include G7 promoted_demotion keys in schema-defaults tests ([9631e4d](https://github.com/ZaxbyHub/opencode-swarm/commit/9631e4dae89e1150a1d264ec3456b302a2a48898))
* **test:** revert F-005 over-mocking; align cross-contamination baseline ([28ff00a](https://github.com/ZaxbyHub/opencode-swarm/commit/28ff00a68a325f2ba214b57dd806ae7500fc4ab1))

## [7.107.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.107.2...v7.107.3) (2026-07-05)


### Bug Fixes

* **ci:** fix 2 cross-platform test bugs; rebuild OS quarantine lists after [#1726](https://github.com/ZaxbyHub/opencode-swarm/issues/1726) ([cdfa85d](https://github.com/ZaxbyHub/opencode-swarm/commit/cdfa85d6657c2aedbd2859cb6379869b5bd405aa))
* **ci:** make failure detection exit-code-primary and fix pre-existing red tests ([5913b99](https://github.com/ZaxbyHub/opencode-swarm/commit/5913b99a226bddcd670fb257c92d68da04e7da94))
* **ci:** make guardrails containment assertion OS-agnostic; quarantine repo-map on Windows ([cede508](https://github.com/ZaxbyHub/opencode-swarm/commit/cede5088133b4633b2799bcfd3ce37d8212f9c81))
* **ci:** preemptively harden guardrails-authority containment assertions for Windows ([8de7063](https://github.com/ZaxbyHub/opencode-swarm/commit/8de706337f46153c2bf944ad09d56744d22a813a))
* **ci:** quarantine 3 merge_group-only integration failures surfaced by main merge ([b777877](https://github.com/ZaxbyHub/opencode-swarm/commit/b7778771c83945fce54f207e562c8a64da71156b))
* **ci:** reconcile atomicRename with merged main; fix/quarantine surfaced failures ([eddd58f](https://github.com/ZaxbyHub/opencode-swarm/commit/eddd58f31e8e77924b7b0166264ca67760fbd1cc))
* **ci:** resolve quarantine backlog and isolate coverage ([#1726](https://github.com/ZaxbyHub/opencode-swarm/issues/1726)) ([3f43132](https://github.com/ZaxbyHub/opencode-swarm/commit/3f43132f3e9849c76f41b5d33cb1e2cb32dae5a6))
* **ci:** restore integration quarantine list emptied by [#1726](https://github.com/ZaxbyHub/opencode-swarm/issues/1726) ([9be4f35](https://github.com/ZaxbyHub/opencode-swarm/commit/9be4f354a816db4e57bde81f251902f546e7ac6e))
* **ci:** root-cause and fix a stale-read-after-rename race in .swarm/ writes ([445e32c](https://github.com/ZaxbyHub/opencode-swarm/commit/445e32cff3f2f48d1d7fbeb9414cc06edc0621bf))


### Reverts

* **ci:** drop atomicRename change; quarantine flaky concurrent-write test ([db04367](https://github.com/ZaxbyHub/opencode-swarm/commit/db043674db40b60c122ba72337792510ceaf889b))

## [7.107.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.107.1...v7.107.2) (2026-07-04)


### Bug Fixes

* **issue-tracer:** harden issue 1693 findings ([0a875ec](https://github.com/ZaxbyHub/opencode-swarm/commit/0a875ec5c08cc72614937da841584657f6503486))
* **ssrf:** close IPv4-mapped/compatible/translated IPv6 bypasses + resolve review findings ([b831c5f](https://github.com/ZaxbyHub/opencode-swarm/commit/b831c5fcca73bad59750059292e19e0b842a3afa))

## [7.107.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.107.0...v7.107.1) (2026-07-03)


### Bug Fixes

* **curator:** address pr-review findings F-001..F-014 ([f7ffe35](https://github.com/ZaxbyHub/opencode-swarm/commit/f7ffe35cf081c45317fc6451d0f9b1ca2bb1b019))
* **curator:** execute postmortem action output ([0cf378a](https://github.com/ZaxbyHub/opencode-swarm/commit/0cf378a6157a99727e97dc69a5fc2b11fd44344a))

## [7.107.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.106.0...v7.107.0) (2026-07-03)


### Features

* **swarm:** harden spec-drift gate, obligation traceability, and session-reset resilience ([a0f15e9](https://github.com/ZaxbyHub/opencode-swarm/commit/a0f15e992c3c0370e0a2e36ca3252b23096c9a17))

## [7.106.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.105.0...v7.106.0) (2026-07-03)


### Features

* **memory:** close the learning loop — council verdicts drive EMA confidence, suppression, promotion ([ba102c4](https://github.com/ZaxbyHub/opencode-swarm/commit/ba102c4b93dd83d5035e41af2a84f68178e98d82))

## [7.105.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.104.0...v7.105.0) (2026-07-03)


### Features

* **pr-monitor:** first-class pr subscriptions with pushed events and swarm-pr-subscribe skill ([e6315b0](https://github.com/ZaxbyHub/opencode-swarm/commit/e6315b00bc68722d44e1310f044f3e2c6f14b00f))

## [7.104.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.103.3...v7.104.0) (2026-07-03)


### Features

* **memory:** add recall learning loop ([7b83634](https://github.com/ZaxbyHub/opencode-swarm/commit/7b83634bf59d2aabea283e4cebcc2cdd4fcbe602))
* **symbol-graph:** harden python rust and go support ([53625cd](https://github.com/ZaxbyHub/opencode-swarm/commit/53625cd81912011bde3cf3cad35aa6b0eda2d313))


### Bug Fixes

* **memory:** close cross-scope propagation leak found by adversarial review ([23280b4](https://github.com/ZaxbyHub/opencode-swarm/commit/23280b49c5eb4ce8e13615568aca073735c4291a))
* **memory:** close review-round-1 findings for memory learning loop ([d6af1ed](https://github.com/ZaxbyHub/opencode-swarm/commit/d6af1ed73fed6de5a1a9250d72675a444b79bc64))
* **memory:** validate reward-targeting session ids and close remaining review findings ([9de6380](https://github.com/ZaxbyHub/opencode-swarm/commit/9de638035f48c911639ad035fda85f4d6b694906))
* **symbol-graph:** close review-round-1 findings for symbol graph ([789a408](https://github.com/ZaxbyHub/opencode-swarm/commit/789a408e854420e228a6659b937b58275eb2a2e9))

## [7.103.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.103.2...v7.103.3) (2026-07-02)


### Bug Fixes

* **knowledge:** apply swarm-pr-feedback review for PR [#1632](https://github.com/ZaxbyHub/opencode-swarm/issues/1632) ([5480cd6](https://github.com/ZaxbyHub/opencode-swarm/commit/5480cd62f977d7766d614db7b980b0f024a539a0))
* **knowledge:** preserve linked injection after optional read failures ([2954523](https://github.com/ZaxbyHub/opencode-swarm/commit/29545230a1a31fd0d72f574c5fe59edb6eba5f3b))
* **knowledge:** repair knowledge feedback-loop state tracking ([4a1817d](https://github.com/ZaxbyHub/opencode-swarm/commit/4a1817d2e58be1c8474d59ab30bc537f7516138b))

## [7.103.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.103.1...v7.103.2) (2026-07-02)


### Bug Fixes

* **skills:** apply swarm-pr-review feedback for PR [#1631](https://github.com/ZaxbyHub/opencode-swarm/issues/1631) ([6c1d0a5](https://github.com/ZaxbyHub/opencode-swarm/commit/6c1d0a56d9f7487f70a73edae00c3cdbb501c65e))

## [7.103.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.103.0...v7.103.1) (2026-07-02)


### Bug Fixes

* **repo-graph:** add type to IMPORT_TYPE_VALUES union (was unstaged) ([fcebb05](https://github.com/ZaxbyHub/opencode-swarm/commit/fcebb05df97aa2ef9134d54b7e74c84a8d26d045))
* **repo-graph:** address review findings for ts js symbol graph ([f5d12ea](https://github.com/ZaxbyHub/opencode-swarm/commit/f5d12ea35b89f506f621b1c6d5334df2341acd06))
* **repo-graph:** harden ts js symbol graph ([b654aa6](https://github.com/ZaxbyHub/opencode-swarm/commit/b654aa6b01d6f6bdf012713517f6c7e8b9a5f7ad))

## [7.103.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.102.0...v7.103.0) (2026-07-02)


### Features

* **knowledge:** add realtime learning nudge ([3be0811](https://github.com/ZaxbyHub/opencode-swarm/commit/3be0811d69d1e51f1b3993229e04438aefe0a829))


### Bug Fixes

* **ledger:** serialize plan ledger appends ([0406f52](https://github.com/ZaxbyHub/opencode-swarm/commit/0406f5244616cea7099ef5af127596ea4219617f))
* **ledger:** serialize plan ledger appends ([6df5b92](https://github.com/ZaxbyHub/opencode-swarm/commit/6df5b92fa257a44dbe9c7c0cbb959ed00804fee3))
* **sast,tools,docs:** close remaining PR [#1194](https://github.com/ZaxbyHub/opencode-swarm/issues/1194) follow-up gaps (issue [#1248](https://github.com/ZaxbyHub/opencode-swarm/issues/1248) items 3, 6, 16) ([a8a4c2f](https://github.com/ZaxbyHub/opencode-swarm/commit/a8a4c2f049bdb4f7361c3e74dcd14d3fb33c5207))

## [7.102.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.101.0...v7.102.0) (2026-07-01)


### Features

* **repo-graph:** add symbol visibility semantics ([f2c895f](https://github.com/ZaxbyHub/opencode-swarm/commit/f2c895f80e5e0b015c3840565dec33c3ab8fa6f9))

## [7.101.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.100.1...v7.101.0) (2026-07-01)


### Features

* **sdd:** GitHub Spec-Kit interop for /swarm sdd (v1) ([075e535](https://github.com/ZaxbyHub/opencode-swarm/commit/075e535a502b75fe4118186a6a4d3a6fd2673bfe))

## [7.100.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.100.0...v7.100.1) (2026-07-01)


### Bug Fixes

* **cache:** diagnose missing treesitter wasm caches ([a2ac943](https://github.com/ZaxbyHub/opencode-swarm/commit/a2ac943fecb2c30d9e6d3f5986602cb29c714af7))
* **finalize:** stop git clean -fdX from deleting .swarm/ knowledge ([df75571](https://github.com/ZaxbyHub/opencode-swarm/commit/df75571ad114800fedd9b2e67631dba92bca9757))
* **test:** make diagnose cache grammar test platform-agnostic ([b63925c](https://github.com/ZaxbyHub/opencode-swarm/commit/b63925c870b43c2b0b8be55f2399edd1fc816a20))

## [7.100.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.99.7...v7.100.0) (2026-07-01)


### Features

* **memory:** add hybrid lexical-dense retrieval with sqlite-vec and rrf fusion ([5413c23](https://github.com/ZaxbyHub/opencode-swarm/commit/5413c230152b62240318c1b247c084e81aaa7c21))

## [7.99.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.99.6...v7.99.7) (2026-07-01)


### Bug Fixes

* **guardrails:** surface sandbox unavailability advisories ([48333b0](https://github.com/ZaxbyHub/opencode-swarm/commit/48333b07050ae7f64ba5fef33eb8ee0bbf4c7bbe))
* **pr-1572:** add src/sandbox/executor to mock-allowlist (CI fix) ([9251424](https://github.com/ZaxbyHub/opencode-swarm/commit/9251424c1284eb902128380772a8d5057d81728d))
* **pr-1572:** apply biome format to test files (CI fix) ([bcb1b33](https://github.com/ZaxbyHub/opencode-swarm/commit/bcb1b33a0a12cab566a5a7d5a4240e73de5a92b7))
* **pr-1572:** remove duplicate applySandboxExecution call (closes F-001) ([48a4d12](https://github.com/ZaxbyHub/opencode-swarm/commit/48a4d1277b48d295747a777caf24f7bffe7e13e3))

## [7.99.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.99.5...v7.99.6) (2026-07-01)


### Bug Fixes

* **commands:** silence registry validation warnings ([f4c1b97](https://github.com/ZaxbyHub/opencode-swarm/commit/f4c1b974f8dbf083f7668d1832f4d5045d4adaf3))
* **plugin:** remove SIGINT/SIGTERM handlers and guard console.warn calls ([760f5d2](https://github.com/ZaxbyHub/opencode-swarm/commit/760f5d2d059fdb2b7b29ef898d9aa4e512d44481))
* **plugin:** remove SIGINT/SIGTERM handlers and guard console.warn calls ([a569e20](https://github.com/ZaxbyHub/opencode-swarm/commit/a569e2028cda78f1cea92396d1513198f3f5ae04))
* **repo-graph:** preserve fallback context and add graph health ([ef046ab](https://github.com/ZaxbyHub/opencode-swarm/commit/ef046ab10c1385f895f52a24bf193fc5a95e0da6))

## [7.99.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.99.4...v7.99.5) (2026-07-01)


### Bug Fixes

* **architect-knowledge:** disambiguate worktree isolation from Lean Turbo ([#1552](https://github.com/ZaxbyHub/opencode-swarm/issues/1552)) ([b9b84ed](https://github.com/ZaxbyHub/opencode-swarm/commit/b9b84edc80751672f1d276cb23d64014a57074bb))
* **pr-review:** enforce lane coverage closure ([27f062f](https://github.com/ZaxbyHub/opencode-swarm/commit/27f062f4fbebe5819944a6a22369d4d3ef113457))
* **pr-review:** enforce lane coverage closure ([4a1fbfc](https://github.com/ZaxbyHub/opencode-swarm/commit/4a1fbfcd4f25a2d09cb2c21aa9b61cf692f2b59b))

## [7.99.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.99.3...v7.99.4) (2026-06-30)


### Bug Fixes

* **ci:** remove --smol from coverage gate to fix SIGILL crash on merge queue ([bbab36c](https://github.com/ZaxbyHub/opencode-swarm/commit/bbab36c90849c0754eed547240a07e2e04f66063))
* **ci:** shard coverage gate and remove --smol to fix SIGILL crash ([f7dd87a](https://github.com/ZaxbyHub/opencode-swarm/commit/f7dd87a8d0b9828bffe592c79c81ff17ad4ad05a))
* **planning:** resolve residual audit findings ([#660](https://github.com/ZaxbyHub/opencode-swarm/issues/660), [#1267](https://github.com/ZaxbyHub/opencode-swarm/issues/1267), [#1269](https://github.com/ZaxbyHub/opencode-swarm/issues/1269), [#1270](https://github.com/ZaxbyHub/opencode-swarm/issues/1270)) ([deeb155](https://github.com/ZaxbyHub/opencode-swarm/commit/deeb15539f8d2cec9f2f7188c7027329bb249b85))
* **planning:** resolve residual audit findings ([#660](https://github.com/ZaxbyHub/opencode-swarm/issues/660), [#1267](https://github.com/ZaxbyHub/opencode-swarm/issues/1267), [#1269](https://github.com/ZaxbyHub/opencode-swarm/issues/1269), [#1270](https://github.com/ZaxbyHub/opencode-swarm/issues/1270)) ([b8b4d23](https://github.com/ZaxbyHub/opencode-swarm/commit/b8b4d23256a82c6ca412032bf687a371796b3d6b))
* **pr-1568:** fallbackWritePlanWithTrace use validation.data for defense-in-depth consistency ([90c92f3](https://github.com/ZaxbyHub/opencode-swarm/commit/90c92f3ca237f01de8c2ed199e854ebf7e173ded))

## [7.99.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.99.2...v7.99.3) (2026-06-30)


### Bug Fixes

* **ci:** extract line coverage from correct awk column ([f03cfa5](https://github.com/ZaxbyHub/opencode-swarm/commit/f03cfa56937f1ed970c07ded4151b3c875e4f2d5))
* **ci:** extract line coverage from correct awk column ([c6d3567](https://github.com/ZaxbyHub/opencode-swarm/commit/c6d3567f269e6588ffd893668e5ad26c1de9243a))

## [7.99.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.99.1...v7.99.2) (2026-06-30)


### Bug Fixes

* **ci:** detect release-please in merge queue via head commit message ([f7a8082](https://github.com/ZaxbyHub/opencode-swarm/commit/f7a808279bf24f0be6140d1ae816f15e447271d4))
* **ci:** detect release-please in merge queue via head commit message ([1d41517](https://github.com/ZaxbyHub/opencode-swarm/commit/1d4151739d4d056226b9ea597a3920dcb6c47f75))
* **ci:** drop backticks from detect-release comment ([2e5883d](https://github.com/ZaxbyHub/opencode-swarm/commit/2e5883d92e2570b82ee2e49537f9fa87b8eccfcc))
* **dispatch-lanes:** link advisory lane sessions to parent ([ef818ed](https://github.com/ZaxbyHub/opencode-swarm/commit/ef818edd6f10a202f93ce93a68149e28222d3c7e))
* **final-council:** harden evidence binding ([5d32aa8](https://github.com/ZaxbyHub/opencode-swarm/commit/5d32aa8e1acedf6984e678ff7ad6045a37e8689d))

## [7.99.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.99.0...v7.99.1) (2026-06-30)


### Bug Fixes

* **ci:** add shell: bash and scope coverage gate to single cell ([f9a6890](https://github.com/ZaxbyHub/opencode-swarm/commit/f9a689031c9c33c9e20a321c37b97ccb23373929))
* **ci:** add shell: bash and scope coverage gate to single matrix cell ([47206c4](https://github.com/ZaxbyHub/opencode-swarm/commit/47206c4f682291b70c728c791119099da0b222f8))
* **ci:** remove command substitution from coverage gate step ([5bf2e98](https://github.com/ZaxbyHub/opencode-swarm/commit/5bf2e98a9713c96f186809cbe8a3290e4fbc7752))
* **docs:** reconcile overstated SAST/language counts, de-pin version, archive root review artifacts ([76c69ab](https://github.com/ZaxbyHub/opencode-swarm/commit/76c69ab92214da6c0bee2c925430b526ab8809fe))
* **test:** issue 1231 testing infrastructure audit ([6e327ca](https://github.com/ZaxbyHub/opencode-swarm/commit/6e327caa11c9f8ac98af4738e5d2574483ce9d15))
* **test:** regenerate mock-allowlist with PR-introduced mock targets ([87a61eb](https://github.com/ZaxbyHub/opencode-swarm/commit/87a61eb9b23ad842907866f1391ad8245c9b61ec))
* **test:** resolve PR [#1562](https://github.com/ZaxbyHub/opencode-swarm/issues/1562) review findings ([7b23e5e](https://github.com/ZaxbyHub/opencode-swarm/commit/7b23e5e56350f3972e33a0c64a66e1062dee7933))

## [7.99.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.98.2...v7.99.0) (2026-06-29)


### Features

* **costs:** add delegation cost accounting ([e7d488e](https://github.com/ZaxbyHub/opencode-swarm/commit/e7d488ea200a662d198b7aa6db5d772e65dc82d0))


### Bug Fixes

* **pr-1557:** address 8 PR feedback items (round 1) ([e01a1cf](https://github.com/ZaxbyHub/opencode-swarm/commit/e01a1cf3abcc42ebabce531ce4d6668cd026a685))

## [7.98.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.98.1...v7.98.2) (2026-06-29)


### Bug Fixes

* **pr-1555:** address 4 PR feedback items (round 1) ([f3bfd27](https://github.com/ZaxbyHub/opencode-swarm/commit/f3bfd270dfe668466ffbcb3b83da856b380e3822))


### Performance Improvements

* **swarm-hooks:** per-invocation plan read cache and session teardown on close ([8fcce8c](https://github.com/ZaxbyHub/opencode-swarm/commit/8fcce8ce1eb17ad5976dafa5eb9e30e305663242))

## [7.98.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.98.0...v7.98.1) (2026-06-28)


### Bug Fixes

* **knowledge:** harden curator and validator safety paths ([14456b0](https://github.com/ZaxbyHub/opencode-swarm/commit/14456b05e1d795b711922e8eb552b1329e659ecd))
* **pr-1554:** address 3 PR feedback items (round 1) ([f79f0bf](https://github.com/ZaxbyHub/opencode-swarm/commit/f79f0bfe2a2ff579716087f1be2b30a72ff1a113))

## [7.98.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.97.0...v7.98.0) (2026-06-28)


### Features

* **tools:** deferred context/tool improvements from [#1323](https://github.com/ZaxbyHub/opencode-swarm/issues/1323) reconciliation ([f034489](https://github.com/ZaxbyHub/opencode-swarm/commit/f0344898cc7dac9bfa6527fecd5f5644c8ab4ed8))


### Bug Fixes

* **pr-1549:** address 5 PR feedback items (round 1) ([4c8fc19](https://github.com/ZaxbyHub/opencode-swarm/commit/4c8fc191aba8e4e261aa50e754ff24d3b9a943f5))

## [7.97.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.96.0...v7.97.0) (2026-06-28)


### Features

* **architect:** async fan-out reality check and skill alignment ([2bd2541](https://github.com/ZaxbyHub/opencode-swarm/commit/2bd254145daef7949faf480660a33641d6ef355b))
* **architect:** async fan-out reality check and skill alignment ([0c8668f](https://github.com/ZaxbyHub/opencode-swarm/commit/0c8668f3bd2f6976582097884ad6dbd8b88ed845))


### Bug Fixes

* **pr-review:** address advisory findings from swarm-pr-review ([a1e4492](https://github.com/ZaxbyHub/opencode-swarm/commit/a1e44921e32717c2854cfd826b66f7f0653a7dd0))

## [7.96.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.95.0...v7.96.0) (2026-06-28)


### Features

* **plan:** relocate SWARM_PLAN exports to .swarm/plan-export ([fd866d5](https://github.com/ZaxbyHub/opencode-swarm/commit/fd866d570a3ec9d7076fa57acd05ffb34a25c96e))
* **plan:** relocate SWARM_PLAN exports to .swarm/plan-export ([3ae4b77](https://github.com/ZaxbyHub/opencode-swarm/commit/3ae4b77fe9253081b3544be8214798519d16c3b7)), closes [#852](https://github.com/ZaxbyHub/opencode-swarm/issues/852)


### Bug Fixes

* **lanes:** restore async lane background parity ([f157a21](https://github.com/ZaxbyHub/opencode-swarm/commit/f157a21f16c9376a24faabd8cbff19d4138612a8))
* **lanes:** restore async lane background parity ([ab6c4fe](https://github.com/ZaxbyHub/opencode-swarm/commit/ab6c4fefc78292c9f0f0d3d1bcfe55b8010c772a))

## [7.95.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.94.1...v7.95.0) (2026-06-27)


### Features

* **tools:** add bounded external cli wrappers ([7a4f20a](https://github.com/ZaxbyHub/opencode-swarm/commit/7a4f20a82617301d766c18867653e84969823fe6))


### Bug Fixes

* **tools:** harden external runner timeout cleanup ([3cf7753](https://github.com/ZaxbyHub/opencode-swarm/commit/3cf77537867e040b1887f2e04ee921989e17068e))

## [7.94.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.94.0...v7.94.1) (2026-06-27)


### Bug Fixes

* **agents:** align prompt drift with current protocols ([8f5c801](https://github.com/ZaxbyHub/opencode-swarm/commit/8f5c801e74167df64e34ee1847574cad254e6c1f))

## [7.94.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.93.1...v7.94.0) (2026-06-27)


### Features

* **skills:** add stale.marker infrastructure for knowledge archive invalidation ([d32a95e](https://github.com/ZaxbyHub/opencode-swarm/commit/d32a95e1c64a7c7e8427ff7d610e4958ab4a1ffe))
* **skills:** add stale.marker infrastructure for knowledge archive invalidation ([705826d](https://github.com/ZaxbyHub/opencode-swarm/commit/705826dcdc2998bd42376337f3ae40cd8f261819))


### Bug Fixes

* **skills:** resolve stale.marker review findings (F-001, F-002, F-003, F-008, F-009) ([5e15a52](https://github.com/ZaxbyHub/opencode-swarm/commit/5e15a52f36e995d22258375b7b89224b59a019cb))
* **types:** resolve latent TS errors exposed by stale.marker infrastructure ([26bf6b1](https://github.com/ZaxbyHub/opencode-swarm/commit/26bf6b1860cece28a82997c0af7549cb388e9ca3))

## [7.93.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.93.0...v7.93.1) (2026-06-27)


### Bug Fixes

* **skills:** align critic retry cap with COVERAGE GATE principle ([2519f88](https://github.com/ZaxbyHub/opencode-swarm/commit/2519f88fa9d97b42931b1966bcccb8efe1d9ec35))
* **skills:** remove last permissive UNVERIFIED language from parser section ([5e75792](https://github.com/ZaxbyHub/opencode-swarm/commit/5e75792c1a2111e0db03a2314e4b690c8c740d86))

## [7.93.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.92.0...v7.93.0) (2026-06-26)


### Features

* **swarm-finalize:** add architect session review to /swarm close ([4a8bf40](https://github.com/ZaxbyHub/opencode-swarm/commit/4a8bf406beecc4375f854fd568aaf83a096eb72d))

## [7.92.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.91.1...v7.92.0) (2026-06-26)


### Features

* **lane-dispatch:** enable incremental non-blocking collection for all lane types ([506c064](https://github.com/ZaxbyHub/opencode-swarm/commit/506c064684385c6e0b40f58773b023a8874953eb))


### Bug Fixes

* **candidate-parser:** prevent false positive in detectFormatMismatchHint on URLs ([19279f6](https://github.com/ZaxbyHub/opencode-swarm/commit/19279f6a07c8c0a223810864cc2aed0f131c55ec))
* **ci:** apply biome format to dispatch-lanes.test.ts ([9a78a20](https://github.com/ZaxbyHub/opencode-swarm/commit/9a78a207f122ea74506b235bbe06a317b8bccee3))
* **lane-dispatch:** address PR feedback F-001 F-002 and biome violations ([3803cb3](https://github.com/ZaxbyHub/opencode-swarm/commit/3803cb3fb9bf7277595101aa2a62fb632a08c97d))
* **lane-dispatch:** sync .claude mirror skills with .opencode counterparts ([aff60d4](https://github.com/ZaxbyHub/opencode-swarm/commit/aff60d45cd084a1858361deb0d88c9f9cf4c22ab))
* **tools:** rename swarm patch tool to restore native apply_patch ([e134d72](https://github.com/ZaxbyHub/opencode-swarm/commit/e134d72ccbb7a959ef8fbe129358dbbca60d39ca))

## [7.91.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.91.0...v7.91.1) (2026-06-26)


### Bug Fixes

* **skills:** address PR [#1509](https://github.com/ZaxbyHub/opencode-swarm/issues/1509) review feedback (F-001, F-002, F-003) ([c25acdf](https://github.com/ZaxbyHub/opencode-swarm/commit/c25acdf564c40a52988587a9e43046e7224c2cc5))

## [7.91.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.90.1...v7.91.0) (2026-06-26)


### Features

* **repo-graph:** tree-sitter symbol-level call graph + context_pack ([0b03f79](https://github.com/ZaxbyHub/opencode-swarm/commit/0b03f79c9fa12af60015ea1ba5939d56154b39f7))

## [7.90.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.90.0...v7.90.1) (2026-06-25)


### Bug Fixes

* **telemetry:** address PR [#1503](https://github.com/ZaxbyHub/opencode-swarm/issues/1503) review feedback ([a86f4ff](https://github.com/ZaxbyHub/opencode-swarm/commit/a86f4ff3311d26f5d63e6d505b447cfb657d7d7a))
* **telemetry:** wire rotateTelemetryIfNeeded into emit path with counter throttle ([59e55f4](https://github.com/ZaxbyHub/opencode-swarm/commit/59e55f45ca93102669969436f1a6f0fc477f715e))
* **telemetry:** wire rotateTelemetryIfNeeded into emit path with counter throttle ([4453ff5](https://github.com/ZaxbyHub/opencode-swarm/commit/4453ff5edd9973cb72223492cc8899229d7d5fa2))

## [7.90.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.89.0...v7.90.0) (2026-06-24)


### Features

* **skills:** bundle missing skills and add CI drift check ([694aa98](https://github.com/ZaxbyHub/opencode-swarm/commit/694aa98127ad44d7894543d1566374958a4c3d07))

## [7.89.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.88.4...v7.89.0) (2026-06-24)


### Features

* **knowledge:** tie multiple swarms together via a shared knowledge link ([39fff68](https://github.com/ZaxbyHub/opencode-swarm/commit/39fff682eed9141f953a2965f7e94968bfba46e8))


### Bug Fixes

* **knowledge:** add com0 and lpt0 to Windows reserved device name filter ([0fa3b37](https://github.com/ZaxbyHub/opencode-swarm/commit/0fa3b373578ba400ca9b1b9902b9320bcbe39edd))
* **knowledge:** canonicalize shared store path; add defensive close-stage warning ([ca43705](https://github.com/ZaxbyHub/opencode-swarm/commit/ca43705e0d36b35413e3a94b44145adac195933f))
* **knowledge:** prevent concurrent merge race and FIFO eviction overflow ([9b1d521](https://github.com/ZaxbyHub/opencode-swarm/commit/9b1d5217f41237dce4cdeb5274242475bb554486))
* **knowledge:** restore link-aware budget read resilience; doc/comment accuracy ([e030642](https://github.com/ZaxbyHub/opencode-swarm/commit/e030642a37bf5c522225a3844aae3eb44ca4e4d0))

## [7.88.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.88.3...v7.88.4) (2026-06-24)


### Bug Fixes

* **skills:** add existence validation to skill_generate compile path ([08c47b8](https://github.com/ZaxbyHub/opencode-swarm/commit/08c47b8002d0ca596a62ce68a5d0645b2c16ba61))
* **skills:** surface phantom IDs, add tests, ship release fragment ([f3d5cc5](https://github.com/ZaxbyHub/opencode-swarm/commit/f3d5cc528cc6b97c28931ae5ca8fdfd741afa561))

## [7.88.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.88.2...v7.88.3) (2026-06-24)


### Bug Fixes

* **test:** remove parens from mock.module in comment for lint pass (F-001) ([8c83bfc](https://github.com/ZaxbyHub/opencode-swarm/commit/8c83bfc98c0d1d66acee5114b1d3a0565cf77995))
* **test:** restore makeMockFn pattern in curator-auto-retire.test.ts ([440d0df](https://github.com/ZaxbyHub/opencode-swarm/commit/440d0df3339bd44615266d73eda3b9cbc860d10b))

## [7.88.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.88.1...v7.88.2) (2026-06-23)


### Bug Fixes

* **pr-monitor:** make CLI pr status visible across sessions ([5cbdac1](https://github.com/ZaxbyHub/opencode-swarm/commit/5cbdac1a34edc7de2205552d37b934265897ff77))

## [7.88.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.88.0...v7.88.1) (2026-06-23)


### Bug Fixes

* **memory:** address PR review — compaction guard, regex expansion, symbol filter ([1e260de](https://github.com/ZaxbyHub/opencode-swarm/commit/1e260de38e8d33f1724b70d506a278db37dc4def))


### Performance Improvements

* **memory:** provider singleton, SQL filtering, auto-compaction, wiring fixes ([aaa5758](https://github.com/ZaxbyHub/opencode-swarm/commit/aaa57584301fbc8a1d307d5a85ee97433a5fd600))
* **memory:** provider singleton, SQL filtering, auto-compaction, wiring fixes ([4d01852](https://github.com/ZaxbyHub/opencode-swarm/commit/4d01852d1fe669bf54357d7d17f9c035baeac97b))

## [7.88.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.87.3...v7.88.0) (2026-06-22)


### Features

* **tools:** add parse_lane_candidates for durable lane output parsing ([ef7ebd5](https://github.com/ZaxbyHub/opencode-swarm/commit/ef7ebd5f2ded206af351eb295eba64f1416bdc4f))
* **tools:** add parse_lane_candidates for durable lane output parsing ([0cfdd6b](https://github.com/ZaxbyHub/opencode-swarm/commit/0cfdd6bbba07b5c8e17bdd75c760134fd548c1b3))

## [7.87.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.87.2...v7.87.3) (2026-06-22)


### Bug Fixes

* **knowledge:** unblock skill maturity + accrue outcomes ([#1477](https://github.com/ZaxbyHub/opencode-swarm/issues/1477)) ([4c4c810](https://github.com/ZaxbyHub/opencode-swarm/commit/4c4c8100a8a64965533676c438e4f4ab115bfd31))

## [7.87.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.87.1...v7.87.2) (2026-06-22)


### Bug Fixes

* **commands:** harden finalize, checkpoint, and subprocess safety ([4e8b3ea](https://github.com/ZaxbyHub/opencode-swarm/commit/4e8b3ea2d15fb797962fde45583ad58f3caa2493))
* **commands:** harden finalize, checkpoint, and subprocess safety ([ff22c7a](https://github.com/ZaxbyHub/opencode-swarm/commit/ff22c7af2f517432c7e96a7ed86e527b254c2b79)), closes [#1461](https://github.com/ZaxbyHub/opencode-swarm/issues/1461)

## [7.87.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.87.0...v7.87.1) (2026-06-21)


### Bug Fixes

* **memory:** memory system correctness & hygiene — FTS schema, lifecycle init, secret patterns, scoring pins ([a646497](https://github.com/ZaxbyHub/opencode-swarm/commit/a64649734ee707b02176cc5fdc24ebbaca5b3e64))

## [7.87.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.86.0...v7.87.0) (2026-06-21)


### Features

* **epic:** port Epic Mode from fork onto 7.85.0 + worktree merge-back guard ([3077f15](https://github.com/ZaxbyHub/opencode-swarm/commit/3077f15a4baf5403876929d0478a83381094c217))
* **epic:** port Epic Mode from fork onto 7.85.0 + worktree merge-back guard ([6889ba1](https://github.com/ZaxbyHub/opencode-swarm/commit/6889ba1c84c7f0710a1153818bd81e3d5f12c84e))


### Bug Fixes

* **epic:** harden durable merge-back registry per second review pass ([fd1a403](https://github.com/ZaxbyHub/opencode-swarm/commit/fd1a4032c5ddf683510b330589eeaaf0b54e7591))
* **epic:** make worktree merge-back registry durable across plugin restarts ([bd511ad](https://github.com/ZaxbyHub/opencode-swarm/commit/bd511ad73c08040075df0f60df752586cf9d27ac))
* restore main's repo-graph call-graph feature accidentally reverted by fork port ([d7f7e9f](https://github.com/ZaxbyHub/opencode-swarm/commit/d7f7e9ff41a4640a67f532fae789c79027dfdca2))

## [7.86.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.85.0...v7.86.0) (2026-06-21)


### Features

* **repo-graph:** native call-site usage + dead-export detection ([5154541](https://github.com/ZaxbyHub/opencode-swarm/commit/5154541c94557cf91577a8af200b0528b7679c0d))


### Bug Fixes

* **repo-graph:** fix biome ci import sorting and useTemplate lint ([ebe6acf](https://github.com/ZaxbyHub/opencode-swarm/commit/ebe6acf0b523639a5e871171e41132b9fc852820))

## [7.85.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.84.0...v7.85.0) (2026-06-21)


### Features

* **dispatch:** persist full lane outputs ([7ae4c06](https://github.com/ZaxbyHub/opencode-swarm/commit/7ae4c06c99833ac4cdc91fe4c9965edcc8632a9b))

## [7.84.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.83.0...v7.84.0) (2026-06-21)


### Features

* **guardrails:** add transparency suite (explain, decision log, diagnose sandbox) ([d56adc7](https://github.com/ZaxbyHub/opencode-swarm/commit/d56adc7f7e3a4fe522e21f6a6ea71857dc68b083))
* **guardrails:** add transparency suite (explain, decision log, diagnose sandbox) ([617c008](https://github.com/ZaxbyHub/opencode-swarm/commit/617c008fe8ca9d73a42ad958767eca5d9df2e40a))


### Bug Fixes

* **cli:** split bundle and lazy-load guardrail handlers ([df7b6a6](https://github.com/ZaxbyHub/opencode-swarm/commit/df7b6a6bdfb5d84587374bf059d156c9139b09f3))
* **cli:** split bundle and lazy-load guardrail handlers ([7b7e5f7](https://github.com/ZaxbyHub/opencode-swarm/commit/7b7e5f7c60deb5d16b193d9f00362f40338f9431))
* close guardrail transparency feedback ([98c6c64](https://github.com/ZaxbyHub/opencode-swarm/commit/98c6c6485db62229f758bc9127d8c4d22e4a7de3))

## [7.83.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.82.2...v7.83.0) (2026-06-20)


### Features

* **repo-graph:** configurable directory excludes and crash-resilient builds ([4d49446](https://github.com/ZaxbyHub/opencode-swarm/commit/4d49446e7fef98ea64775495b59150ba79edc7f8))

## [7.82.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.82.1...v7.82.2) (2026-06-20)


### Bug Fixes

* **knowledge:** close PR [#1207](https://github.com/ZaxbyHub/opencode-swarm/issues/1207) review gaps (issue [#1219](https://github.com/ZaxbyHub/opencode-swarm/issues/1219) F-002/F-003/F-004) ([9c03e7d](https://github.com/ZaxbyHub/opencode-swarm/commit/9c03e7dee9146690671479a4b63b8c847ff1db1e))
* **pr-1450:** add release fragment and fix invalid test status ([badbdd6](https://github.com/ZaxbyHub/opencode-swarm/commit/badbdd6bad808ac1b0377fd07654fde0de3e995c))

## [7.82.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.82.0...v7.82.1) (2026-06-20)


### Bug Fixes

* add Buffer.byteLength nullish guards + clarify doc gap mapping ([2c1a6af](https://github.com/ZaxbyHub/opencode-swarm/commit/2c1a6af73bf4cd4dd6cd7d7765fbd297cb6a965d))

## [7.82.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.81.4...v7.82.0) (2026-06-20)


### Features

* **background:** wire async stage b gates ([abe3726](https://github.com/ZaxbyHub/opencode-swarm/commit/abe372664492765b9cd25c651e8565003f22ebc2))

## [7.81.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.81.3...v7.81.4) (2026-06-20)


### Bug Fixes

* **prm,skills,learning:** resolve 5 defects from issue [#1417](https://github.com/ZaxbyHub/opencode-swarm/issues/1417) ([431f072](https://github.com/ZaxbyHub/opencode-swarm/commit/431f072e28467030b0b7e5a62bc67c5b612c2c27))

## [7.81.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.81.2...v7.81.3) (2026-06-20)


### Bug Fixes

* **sandbox:** address five advisory hardening findings ([7347fa3](https://github.com/ZaxbyHub/opencode-swarm/commit/7347fa3d30cec1ac1b248b6e795bae3f5b821571))

## [7.81.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.81.1...v7.81.2) (2026-06-20)


### Bug Fixes

* canonicalize mock.target normalization, add allowlist O(1) lookup, extend tests ([7563de2](https://github.com/ZaxbyHub/opencode-swarm/commit/7563de222cb8bf500d623787ac743b6eced31a9b))

## [7.81.1](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.81.0...v7.81.1) (2026-06-20)


### Bug Fixes

* **planning-system:** resolve audit findings F-03 through F-12 ([2adc105](https://github.com/ZaxbyHub/opencode-swarm/commit/2adc105dafa84541aaeccc43cd0b2282a190180b))

## [7.81.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.80.0...v7.81.0) (2026-06-20)


### Features

* **skills:** unify pr review and feedback flow ([e8f42f5](https://github.com/ZaxbyHub/opencode-swarm/commit/e8f42f5375f4cbe3b9370c5b11bb52e53e1f6c82))
* **skills:** unify pr review and feedback flow ([51d8205](https://github.com/ZaxbyHub/opencode-swarm/commit/51d8205510b8fb916c6fe81538ec803c4f2ff4d4))


### Performance Improvements

* **ci:** skip CI for release-please PRs in both PR and merge-queue tiers ([4adb6f1](https://github.com/ZaxbyHub/opencode-swarm/commit/4adb6f13c27d670b7bcd92023fa820e0ee7a377a))

## [7.80.0](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.79.7...v7.80.0) (2026-06-19)


### Features

* **async:** add advisory lane dispatch ([bb668ee](https://github.com/ZaxbyHub/opencode-swarm/commit/bb668eeb13d7978e1f55bf15fa0aad4295cdcde7))
* **parallel:** make parallel coders + worktree isolation first-class ([cf76234](https://github.com/ZaxbyHub/opencode-swarm/commit/cf76234757b9cf8f7237e9243ad2bdf06f6cd81f))


### Bug Fixes

* **knowledge:** batch curator enrichment and isolate enrichment quota usage ([d4d7498](https://github.com/ZaxbyHub/opencode-swarm/commit/d4d7498343c6975727db5d5db91e09c1815ba75d))
* **knowledge:** wire enrichment batch_size through Zod schema and address review findings ([66b7f59](https://github.com/ZaxbyHub/opencode-swarm/commit/66b7f5902fa43cfe60f6b4f9308bb7692daa8d0e))

## [7.79.7](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.79.6...v7.79.7) (2026-06-19)


### Bug Fixes

* **skill-generation:** filter undefined phase numbers and add maturity gate tests ([2d5354d](https://github.com/ZaxbyHub/opencode-swarm/commit/2d5354d79248a60f621be1209435b49f6a64fcf5))
* **skill-generation:** implement outcome-based maturity gates for knowledge-to-skill compilation ([5afc75a](https://github.com/ZaxbyHub/opencode-swarm/commit/5afc75a9090bbf4085163ccefd5f2e41249f8441))

## [7.79.6](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.79.5...v7.79.6) (2026-06-19)


### Bug Fixes

* **ci:** apply biome auto-fixes for quality job ([f7870bb](https://github.com/ZaxbyHub/opencode-swarm/commit/f7870bb9585794f94adc3102c467193e9c596f10))
* **knowledge-validator:** iterate all occurrences, add release fragment and direct tests ([5ca19a6](https://github.com/ZaxbyHub/opencode-swarm/commit/5ca19a63d974986a2a7e7fbfe3f4454551755cb2))
* **knowledge-validator:** require context overlap to detect lesson contradictions ([9b4cd86](https://github.com/ZaxbyHub/opencode-swarm/commit/9b4cd865ff06c75ec80d881dd8929d517f15766a))
* **skill-usage:** Eliminate marker-loss reprocessing; enforce explicit task attribution ([d8a2a41](https://github.com/ZaxbyHub/opencode-swarm/commit/d8a2a41d914b9e3d4a56bf5df6a6de4445be28e0))
* **skill-usage:** preserve malformed log lines in prune and strengthen tests ([113dca5](https://github.com/ZaxbyHub/opencode-swarm/commit/113dca5e8057e2bd58c520de3e0d58ade90b1d4e))

## [7.79.5](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.79.4...v7.79.5) (2026-06-18)


### Bug Fixes

* **prm:** harden trajectory, curator, and learning flows ([8446abc](https://github.com/ZaxbyHub/opencode-swarm/commit/8446abc0e21eee9047c0ddffae795ad958ef5663))

## [7.79.4](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.79.3...v7.79.4) (2026-06-18)


### Bug Fixes

* **npm:** update repository URL for provenance verification after repo move ([9a289de](https://github.com/ZaxbyHub/opencode-swarm/commit/9a289de1b512a29dc6bb0cffeb6afb1b8700001c))
* **npm:** update repository URL for provenance verification after repo move ([e22794e](https://github.com/ZaxbyHub/opencode-swarm/commit/e22794eaf5f3b1b72f8b58839666f80174cbb6ff))

## [7.79.3](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.79.2...v7.79.3) (2026-06-18)


### Bug Fixes

* **planning:** offer general council before plan writing ([c27cb76](https://github.com/ZaxbyHub/opencode-swarm/commit/c27cb763ffc0e3f4ae8453f90b3520ade86802bd))

## [7.79.2](https://github.com/ZaxbyHub/opencode-swarm/compare/v7.79.1...v7.79.2) (2026-06-18)


### Bug Fixes

* **ci:** add preload-based keepalive to wrapper for universal Bun [#32056](https://github.com/ZaxbyHub/opencode-swarm/issues/32056) fix ([e832e9a](https://github.com/ZaxbyHub/opencode-swarm/commit/e832e9ad6946093a638cf1019db2f51b59d2e8fd))
* **ci:** per-file wall-clock timeout wrapper for Windows merge-queue shard hangs ([#1403](https://github.com/ZaxbyHub/opencode-swarm/issues/1403)) ([a7bc92d](https://github.com/ZaxbyHub/opencode-swarm/commit/a7bc92d1be8a35c2f69e40029f0a921f2afd649b))
* **ci:** per-file wall-clock timeout wrapper for Windows merge-queue shard hangs ([#1403](https://github.com/ZaxbyHub/opencode-swarm/issues/1403)) ([9f11a90](https://github.com/ZaxbyHub/opencode-swarm/commit/9f11a9027a941974c8e1af897dd6d907f0c475c8))
* **ci:** rename test fixtures to avoid CI auto-discovery ([#1403](https://github.com/ZaxbyHub/opencode-swarm/issues/1403)) ([f2ace34](https://github.com/ZaxbyHub/opencode-swarm/commit/f2ace3432fe0324ac6a3cbb8f7bf08b13ed65380))
* **tests:** add Bun [#32056](https://github.com/ZaxbyHub/opencode-swarm/issues/32056) keepalive workaround to Windows-hanging test files ([0e05d34](https://github.com/ZaxbyHub/opencode-swarm/commit/0e05d34f08a1e8e00b3baffe14f5fedadfd1fc50))

## [7.79.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.79.0...v7.79.1) (2026-06-17)


### Performance Improvements

* **ci:** two-tier CI with automatic test sharding for faster PR feedback ([#1395](https://github.com/zaxbysauce/opencode-swarm/issues/1395)) ([5f4cd84](https://github.com/zaxbysauce/opencode-swarm/commit/5f4cd84690096b29b6bd10b3106e0be0b8033b3b))

## [7.79.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.8...v7.79.0) (2026-06-17)


### Features

* **tools:** reduce architect tool surface and lower summarizer threshold ([#1393](https://github.com/zaxbysauce/opencode-swarm/issues/1393)) ([d098499](https://github.com/zaxbysauce/opencode-swarm/commit/d098499a80537b8f921679aa06ea864061c07583))

## [7.78.8](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.7...v7.78.8) (2026-06-17)


### Bug Fixes

* **git:** correct finalize git detection and subprocess safety ([#1396](https://github.com/zaxbysauce/opencode-swarm/issues/1396)) ([b3fb3ce](https://github.com/zaxbysauce/opencode-swarm/commit/b3fb3ce6c3e697a40cd630065f63a14b8bb2d56f))

## [7.78.7](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.6...v7.78.7) (2026-06-17)


### Bug Fixes

* resolve 106 pre-existing test failures across three categories ([#1245](https://github.com/zaxbysauce/opencode-swarm/issues/1245)) ([5a6cee1](https://github.com/zaxbysauce/opencode-swarm/commit/5a6cee17075f414385d74acd92a3909487f95dab))

## [7.78.6](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.5...v7.78.6) (2026-06-17)


### Bug Fixes

* **close:** distinguish git lookup failures ([#1254](https://github.com/zaxbysauce/opencode-swarm/issues/1254)) ([37eb88f](https://github.com/zaxbysauce/opencode-swarm/commit/37eb88fa3ab433154f964ae1c51873e05dad87da))

## [7.78.5](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.4...v7.78.5) (2026-06-16)


### Bug Fixes

* **skill-compliance:** unify verdict vocabulary from 'violation' to 'violated' ([#1325](https://github.com/zaxbysauce/opencode-swarm/issues/1325)) ([8870463](https://github.com/zaxbysauce/opencode-swarm/commit/8870463e7155e2e7dd0b4d01b5d309a43308e8bb))
* **turbo/lean:** address post-merge architectural concerns ([#1246](https://github.com/zaxbysauce/opencode-swarm/issues/1246)) ([021461c](https://github.com/zaxbysauce/opencode-swarm/commit/021461c5d35e5165fc2d0ce8b4dd84e5b8e22e8b))

## [7.78.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.3...v7.78.4) (2026-06-16)


### Performance Improvements

* **cache:** add swarm artifact read-through cache ([#1320](https://github.com/zaxbysauce/opencode-swarm/issues/1320)) ([6e2b476](https://github.com/zaxbysauce/opencode-swarm/commit/6e2b476cb4bc072f2063705b286132de4e50ec78))

## [7.78.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.2...v7.78.3) (2026-06-16)


### Bug Fixes

* **knowledge:** prevent counter decay on trim and cap unbounded application log ([#1335](https://github.com/zaxbysauce/opencode-swarm/issues/1335)) ([842395e](https://github.com/zaxbysauce/opencode-swarm/commit/842395e1fc034431a408d7b42858982a91afb8d4))

## [7.78.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.1...v7.78.2) (2026-06-16)


### Bug Fixes

* **pr-monitor:** start worker unconditionally and add startup scan ([#1381](https://github.com/zaxbysauce/opencode-swarm/issues/1381)) ([#1384](https://github.com/zaxbysauce/opencode-swarm/issues/1384)) ([0344425](https://github.com/zaxbysauce/opencode-swarm/commit/0344425006eb40adfc9814a2ad1af745e31d0483))

## [7.78.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.78.0...v7.78.1) (2026-06-16)


### Bug Fixes

* **knowledge:** route bumpCountersBatch and knowledge_archive through transactKnowledge ([#1311](https://github.com/zaxbysauce/opencode-swarm/issues/1311)) ([5dd7285](https://github.com/zaxbysauce/opencode-swarm/commit/5dd72851d5e79b44986e1c6ecae9480b90c4dd33))

## [7.78.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.77.7...v7.78.0) (2026-06-16)


### Features

* **knowledge-archive:** Add hive-tier support for archiving cross-project lessons ([#1306](https://github.com/zaxbysauce/opencode-swarm/issues/1306)) ([a880658](https://github.com/zaxbysauce/opencode-swarm/commit/a8806582804c86696c7fb9635deeb0b20648ed5f))

## [7.77.7](https://github.com/zaxbysauce/opencode-swarm/compare/v7.77.6...v7.77.7) (2026-06-16)


### Bug Fixes

* **sessions:** abort in-flight prompt before session.delete() to prevent FK crashes ([#1374](https://github.com/zaxbysauce/opencode-swarm/issues/1374)) ([5e0c954](https://github.com/zaxbysauce/opencode-swarm/commit/5e0c95406c2b78c94853a9bac990fbee5efae883))

## [7.77.6](https://github.com/zaxbysauce/opencode-swarm/compare/v7.77.5...v7.77.6) (2026-06-16)


### Bug Fixes

* **repo-graph:** retry rename on EPERM/EBUSY in saveGraph ([#1372](https://github.com/zaxbysauce/opencode-swarm/issues/1372)) ([a434dc2](https://github.com/zaxbysauce/opencode-swarm/commit/a434dc2ba312888a2a3e523c5dd6d895bb0d98a7))

## [7.77.5](https://github.com/zaxbysauce/opencode-swarm/compare/v7.77.4...v7.77.5) (2026-06-16)


### Bug Fixes

* **commands:** wire gap commands into TUI and establish tool-policy SSOT ([#1380](https://github.com/zaxbysauce/opencode-swarm/issues/1380)) ([010f612](https://github.com/zaxbysauce/opencode-swarm/commit/010f612c7dad0d1bd714018c162b43e77d6fb5d8))

## [7.77.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.77.3...v7.77.4) (2026-06-16)


### Bug Fixes

* **final-council:** port PR [#1244](https://github.com/zaxbysauce/opencode-swarm/issues/1244) hardening onto latest main ([#1363](https://github.com/zaxbysauce/opencode-swarm/issues/1363)) ([071d1bb](https://github.com/zaxbysauce/opencode-swarm/commit/071d1bbe9e83d246ad75cd230cc5461a41717ae2))

## [7.77.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.77.2...v7.77.3) (2026-06-15)


### Bug Fixes

* **knowledge:** TOCTOU race in bumpCountersBatch and knowledge_archive ([#1307](https://github.com/zaxbysauce/opencode-swarm/issues/1307)) ([401d055](https://github.com/zaxbysauce/opencode-swarm/commit/401d0556db41c8cd49a2fa9bf4f4270028dd3d43))

## [7.77.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.77.1...v7.77.2) (2026-06-15)


### Bug Fixes

* **pr-review:** dispatch explorer lanes deterministically ([#1358](https://github.com/zaxbysauce/opencode-swarm/issues/1358)) ([5e8ff16](https://github.com/zaxbysauce/opencode-swarm/commit/5e8ff162ff7a5ab450952ab9a12aac0a0968d3f3))

## [7.77.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.77.0...v7.77.1) (2026-06-15)


### Bug Fixes

* **test-impact:** expand infrastructure failure classifier coverage ([#1247](https://github.com/zaxbysauce/opencode-swarm/issues/1247)) ([a5f1ecb](https://github.com/zaxbysauce/opencode-swarm/commit/a5f1ecb3f0680a7804a0a8c044fb847504894ddc))

## [7.77.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.76.2...v7.77.0) (2026-06-15)


### Features

* **skills:** add eval-gated skill consolidation ([#1353](https://github.com/zaxbysauce/opencode-swarm/issues/1353)) ([bdefe77](https://github.com/zaxbysauce/opencode-swarm/commit/bdefe77c6311062ba67f82cf1924ae25f3da5c2c))

## [7.76.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.76.1...v7.76.2) (2026-06-15)


### Bug Fixes

* **skills:** materialize bundled mode skills at plugin init for fresh-project onboarding ([#1356](https://github.com/zaxbysauce/opencode-swarm/issues/1356)) ([254f38b](https://github.com/zaxbysauce/opencode-swarm/commit/254f38b80937d1b8058bf9a3d8fa5b003d85aa30))

## [7.76.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.76.0...v7.76.1) (2026-06-15)


### Bug Fixes

* stop background sessions flooding the TUI with reasoning parts ([#1346](https://github.com/zaxbysauce/opencode-swarm/issues/1346)) ([dd8b18f](https://github.com/zaxbysauce/opencode-swarm/commit/dd8b18f6cb2cc40e5e8567a26e88befb825b4c82))

## [7.76.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.75.0...v7.76.0) (2026-06-15)


### Features

* **repo-map:** add ontology and review workflow guidance ([#1349](https://github.com/zaxbysauce/opencode-swarm/issues/1349)) ([588912a](https://github.com/zaxbysauce/opencode-swarm/commit/588912a9104dd53544da3c33135355443cf6d4ce))

## [7.75.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.74.3...v7.75.0) (2026-06-15)


### Features

* **swarm:** first-class full-auto toggle and auto-review machinery ([#1319](https://github.com/zaxbysauce/opencode-swarm/issues/1319)) ([3fbf8e0](https://github.com/zaxbysauce/opencode-swarm/commit/3fbf8e05c437e12bacef6bee34d49e9c5b407020))

## [7.74.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.74.2...v7.74.3) (2026-06-15)


### Bug Fixes

* **config-doctor:** extend validation coverage and onboarding polish ([#1347](https://github.com/zaxbysauce/opencode-swarm/issues/1347)) ([8c2940d](https://github.com/zaxbysauce/opencode-swarm/commit/8c2940de016e129664b626dba2f56109b4fe1758))

## [7.74.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.74.1...v7.74.2) (2026-06-14)


### Bug Fixes

* **security:** consistent prompt-injection scanning for external content ([#1336](https://github.com/zaxbysauce/opencode-swarm/issues/1336)) ([882572c](https://github.com/zaxbysauce/opencode-swarm/commit/882572cd2f73af56396d21a651e0d2fd7ac5011b))

## [7.74.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.74.0...v7.74.1) (2026-06-14)


### Bug Fixes

* **knowledge:** complete issue 1302 wave 0 and wave 1 ([#1345](https://github.com/zaxbysauce/opencode-swarm/issues/1345)) ([c5f68f2](https://github.com/zaxbysauce/opencode-swarm/commit/c5f68f2f5bf5835f59188f8abb1d16708a399e3b))

## [7.74.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.73.3...v7.74.0) (2026-06-14)


### Features

* **concurrency:** increase default max_concurrent_tasks to 10 with adaptive backoff ([#1243](https://github.com/zaxbysauce/opencode-swarm/issues/1243)) ([cb77630](https://github.com/zaxbysauce/opencode-swarm/commit/cb77630129cf641ef49ef7b63e80475fc391e277))

## [7.73.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.73.2...v7.73.3) (2026-06-14)


### Bug Fixes

* **commands:** harden issue and pr url parsing ([#1242](https://github.com/zaxbysauce/opencode-swarm/issues/1242)) ([d8436b4](https://github.com/zaxbysauce/opencode-swarm/commit/d8436b4e4d7c936effb8525106e3419da2af8c35))
* **skills:** align compliance verdict consumers to canonical violated value ([#1342](https://github.com/zaxbysauce/opencode-swarm/issues/1342)) ([4ff75f9](https://github.com/zaxbysauce/opencode-swarm/commit/4ff75f94a791fc4991f6a8dfa6320b12ffdaf457)), closes [#1281](https://github.com/zaxbysauce/opencode-swarm/issues/1281)

## [7.73.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.73.1...v7.73.2) (2026-06-14)


### Bug Fixes

* **knowledge:** reinforce duplicate lessons across phases ([b010f30](https://github.com/zaxbysauce/opencode-swarm/commit/b010f307319def8cc5bb3e45c208a919e6807575))

## [7.73.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.73.0...v7.73.1) (2026-06-14)


### Bug Fixes

* **test-engineer:** expand cross-language write authority ([a11fb44](https://github.com/zaxbysauce/opencode-swarm/commit/a11fb44cc7903b5e4be6737dd284c1824805ca9a))

## [7.73.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.72.1...v7.73.0) (2026-06-14)


### Features

* **agents:** add auto-research agent with multi-source search protocol ([15457b8](https://github.com/zaxbysauce/opencode-swarm/commit/15457b84608093e557c225c93e4e4b49d2d44c47))


### Bug Fixes

* **agents:** address review feedback for researcher subagent ([fad9c69](https://github.com/zaxbysauce/opencode-swarm/commit/fad9c6916bac5316ed0ff87eaf8e09138a3516ec))
* **rebase:** update agent count assertions for main divergence ([b18e541](https://github.com/zaxbysauce/opencode-swarm/commit/b18e541110dff7a19d44094745240c843ef54a1a))
* **tests:** correct stale agent count descriptions in constants.test.ts ([a0b4c7a](https://github.com/zaxbysauce/opencode-swarm/commit/a0b4c7ab7dfc954f0f2f62065f8a99c9716dd8f6))

## [7.72.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.72.0...v7.72.1) (2026-06-14)


### Bug Fixes

* **quality-debt:** address PR [#1241](https://github.com/zaxbysauce/opencode-swarm/issues/1241) review findings ([a4367fc](https://github.com/zaxbysauce/opencode-swarm/commit/a4367fc89672ccbe524f682a2e8dd568d2de3d60))
* **quality-debt:** Restrict deferredWarnings access and include in DiagnoseData payload ([3fc712d](https://github.com/zaxbysauce/opencode-swarm/commit/3fc712da3a17649d6f29d14836cdfa31554dc28b))
* **quality-debt:** Round 2 defense-in-depth for warning-buffer ([5aab740](https://github.com/zaxbysauce/opencode-swarm/commit/5aab74099291fe501a31b0b87c03821db63f237d))

## [7.72.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.71.3...v7.72.0) (2026-06-14)


### Features

* add DEEP_RESEARCH mode and web_fetch tool ([bb3fa24](https://github.com/zaxbysauce/opencode-swarm/commit/bb3fa24b5dbc45f89d6f9f8f495b97b90b45ff18))


### Bug Fixes

* **package:** register deep-research in package-smoke bundled-skill allowlist ([c5c1e70](https://github.com/zaxbysauce/opencode-swarm/commit/c5c1e704d343a3e151a023a521b71ef26f7b6fba))
* **web-fetch:** close PR feedback rounds 2-4 ([48179ac](https://github.com/zaxbysauce/opencode-swarm/commit/48179ac7d76537c965de68d02c0841c49c442cb6))
* **web-fetch:** pin SSRF-validated IP to defeat DNS rebinding + close PR feedback ([1d0dca7](https://github.com/zaxbysauce/opencode-swarm/commit/1d0dca7bc8cbe630fa86c8463c776af3145c1620))

## [7.71.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.71.2...v7.71.3) (2026-06-13)


### Bug Fixes

* **skills:** address reviewer feedback on parallel-work-check ([1e3293c](https://github.com/zaxbysauce/opencode-swarm/commit/1e3293ca2dbc67a50a4925ff10feed97b2045ece))

## [7.71.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.71.1...v7.71.2) (2026-06-13)


### Bug Fixes

* **skill-propagation-gate:** remove stray space breaking COMPLIANCE_PATTERN regex ([d65d426](https://github.com/zaxbysauce/opencode-swarm/commit/d65d4260a0171b5b215b889226454d2cf63af9b7))

## [7.71.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.71.0...v7.71.1) (2026-06-13)


### Bug Fixes

* **ci:** add guardrails submodules to process.cwd() allowlist, correct doc reference ([#1318](https://github.com/zaxbysauce/opencode-swarm/issues/1318)) ([57e21d5](https://github.com/zaxbysauce/opencode-swarm/commit/57e21d535c33f9b251640baeda53f70e7af84b30))

## [7.71.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.70.0...v7.71.0) (2026-06-13)


### Features

* **learning:** WP6 + WP7 — near-dup escalation, verdict feedback, justification, post-mortem ([#1234](https://github.com/zaxbysauce/opencode-swarm/issues/1234)) ([754ec40](https://github.com/zaxbysauce/opencode-swarm/commit/754ec40440f94e1f4f1df28ee926f610bd394365))


### Bug Fixes

* **learning:** add LLM timeout to runCuratorPostMortem + fix release fragment ([a6e6fe5](https://github.com/zaxbysauce/opencode-swarm/commit/a6e6fe5c9b4e1124d08762dea1389f82b847ce69))
* **learning:** add postmortem agent names to test mock and fix comment count ([0f319fe](https://github.com/zaxbysauce/opencode-swarm/commit/0f319feb6cbe916bb47a7d2526fda9acdfb9049d))
* **learning:** address cubic review — prompt field mismatch, JSONL resilience ([3bfcb75](https://github.com/zaxbysauce/opencode-swarm/commit/3bfcb75a7f0c0e7766b67ec45beadce06163cf17))
* **learning:** fix phase status value in post-mortem plan summary ([2fb39c0](https://github.com/zaxbysauce/opencode-swarm/commit/2fb39c0c8eece0fd2dc9e117e093ef44d729446b))
* **learning:** wire dedicated postmortem mode into curator LLM delegate factory ([e237caf](https://github.com/zaxbysauce/opencode-swarm/commit/e237caf0fcd20cef49ee3846c75033000eefbfc1))

## [7.70.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.69.1...v7.70.0) (2026-06-12)


### Features

* **config:** support reasoning and thinking fields in AgentOverrideConfigSchema ([037b9c5](https://github.com/zaxbysauce/opencode-swarm/commit/037b9c5c9b79e846f82ce173aa2645bb8c67632c)), closes [#1220](https://github.com/zaxbysauce/opencode-swarm/issues/1220)


### Bug Fixes

* **config:** address PR [#1252](https://github.com/zaxbysauce/opencode-swarm/issues/1252) review findings ([af9a9d6](https://github.com/zaxbysauce/opencode-swarm/commit/af9a9d68d190ea633af4d276601c12231ff41618)), closes [#1220](https://github.com/zaxbysauce/opencode-swarm/issues/1220)

## [7.69.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.69.0...v7.69.1) (2026-06-12)


### Bug Fixes

* **test-engineer:** add apply_patch tool and declare_scope guidance for write delegations ([74d46f6](https://github.com/zaxbysauce/opencode-swarm/commit/74d46f67345ac8a57c21abe63c0f256c0d48c264))
* **test-engineer:** address PR review findings - fragment reference and test robustness ([3f8c3ac](https://github.com/zaxbysauce/opencode-swarm/commit/3f8c3ac3b702148d2090dab4ff87c33d7717e527))

## [7.69.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.68.2...v7.69.0) (2026-06-12)


### Features

* **learning:** auto-triage queues and success motif mining ([#1234](https://github.com/zaxbysauce/opencode-swarm/issues/1234)) ([8fb3501](https://github.com/zaxbysauce/opencode-swarm/commit/8fb3501bd634e5c6a61cc9c73b90e27f2af445da))


### Bug Fixes

* **learning:** address cubic review threads + bot test-gap ([a26e27f](https://github.com/zaxbysauce/opencode-swarm/commit/a26e27fa6e2f2f10adbbd97dc5632405f5e9823d))
* **learning:** address PR review findings F-001/F-004..F-010 ([a9c52a5](https://github.com/zaxbysauce/opencode-swarm/commit/a9c52a5c0bf64c6ce19c37d0d7d9137d2174e35f))
* **learning:** log ambiguous auto-apply verdicts + clarify motif comment ([ebc0b6a](https://github.com/zaxbysauce/opencode-swarm/commit/ebc0b6a03eda99b3768fe5966367c7fa2205e7a6))
* **learning:** raise CLI bundle limit + status-service containment ([ce9a0f6](https://github.com/zaxbysauce/opencode-swarm/commit/ce9a0f64fb637e9dc8f7fa922beff2132de96e32))
* **skill-generator:** report REJECT as skipped when deletion fails ([fd338aa](https://github.com/zaxbysauce/opencode-swarm/commit/fd338aae6c586a0f5332eb868efaeee2e4634a78))

## [7.68.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.68.1...v7.68.2) (2026-06-12)


### Bug Fixes

* **issue:** use shared parseGitRemoteUrl so /swarm issue resolves proxy and GitHub Enterprise remotes ([b43ed3a](https://github.com/zaxbysauce/opencode-swarm/commit/b43ed3ada062b31b0b400eac9353124a846f5c66))

## [7.68.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.68.0...v7.68.1) (2026-06-12)


### Bug Fixes

* **knowledge-migrator:** harden legacy migration loop and add test coverage ([9701a42](https://github.com/zaxbysauce/opencode-swarm/commit/9701a42f820f66d051cd1ea587d6f380db821aa2))
* **tests:** resolve pre-existing biome useOptionalChain warnings ([9a9f780](https://github.com/zaxbysauce/opencode-swarm/commit/9a9f78023904547c6b15e00e74e99743eeb68ace))

## [7.68.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.67.0...v7.68.0) (2026-06-12)


### Features

* **learning+skills:** add /swarm learning metrics and violation-informed skill revision ([3e1d4d5](https://github.com/zaxbysauce/opencode-swarm/commit/3e1d4d5358f8820c9a30224d61e96707823072f4))


### Bug Fixes

* **lint:** apply biome formatting and fix noControlCharactersInRegex ([a072d24](https://github.com/zaxbysauce/opencode-swarm/commit/a072d2481418e997484a36518a27fd0b112d13c1))
* **lint:** fix biome organizeImports in all PR files ([de9a2ac](https://github.com/zaxbysauce/opencode-swarm/commit/de9a2ac7230719835884488ccfb7c77d27a42fd6))
* **metrics:** rename Time to First Application heading to match field ([72d581b](https://github.com/zaxbysauce/opencode-swarm/commit/72d581bfe1d69a67769e3a8c802cfb059a28ea87))
* **mutation-gate:** address code review feedback — flag filtering and schema docs ([bbc3083](https://github.com/zaxbysauce/opencode-swarm/commit/bbc308300c3d8f2c75923e0d6c9d8741e8fa39cf))
* **mutation-gate:** close F-001 through F-004 from PR review ([2f9bbef](https://github.com/zaxbysauce/opencode-swarm/commit/2f9bbefd116f51b213b755269b24942b06595076))
* **mutation-gate:** security hardening, testFiles bug fix, schema unification, and test coverage ([7f94c08](https://github.com/zaxbysauce/opencode-swarm/commit/7f94c085c76ce5ad2179f83e017d88993a9a3cc8))
* **review:** address PR [#1266](https://github.com/zaxbysauce/opencode-swarm/issues/1266) review feedback and biome lint ([06791bb](https://github.com/zaxbysauce/opencode-swarm/commit/06791bbe47e22dbd43793b629ef830ce788f35f3))

## [7.67.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.66.3...v7.67.0) (2026-06-12)


### Features

* **pr-monitor:** add background PR monitoring with subscribe/unsubscribe commands ([f5688d4](https://github.com/zaxbysauce/opencode-swarm/commit/f5688d483ed3e17ec9e405392d8632aa1388f959))


### Bug Fixes

* **pr-monitor:** address Cubic AI review — docs accuracy, enabled guard, sweep flags, dedup test, hasUnaddressedEvents ([6a4042e](https://github.com/zaxbysauce/opencode-swarm/commit/6a4042e8ae54ea85dc840f2f07896a5a32fd73e3))
* **pr-monitor:** address PR review feedback — mock.module isolation, dedup, escaping, docs, schema validation ([f5944e3](https://github.com/zaxbysauce/opencode-swarm/commit/f5944e329b628d5f6fa249173c0828223bea4b07))
* **pr-monitor:** clean up reviewStateMap/circuitBreakerMap on auto-unsubscribe and add JSONL corruption tests ([a0499bf](https://github.com/zaxbysauce/opencode-swarm/commit/a0499bf929c2be0c8f0816eacfba1a1af1a041f0))
* **pr-monitor:** fix biome format in pr-subscribe.test.ts enabled guard test ([9dc5fc3](https://github.com/zaxbysauce/opencode-swarm/commit/9dc5fc3f427eb79659b7f1f1f13a9a071d693167))
* **pr-monitor:** validate subscription records at write time in appendRecord() (reviewer fix) ([c674c78](https://github.com/zaxbysauce/opencode-swarm/commit/c674c7860904b73ac9c244ed92395c911fdc584a))

## [7.66.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.66.2...v7.66.3) (2026-06-12)


### Bug Fixes

* **agents:** replace single-slot _swarmAgents with multi-swarm config map ([bf39980](https://github.com/zaxbysauce/opencode-swarm/commit/bf399807ace33a934ed1524592ca6ecf8f67e8a4))
* resolve PR [#1237](https://github.com/zaxbysauce/opencode-swarm/issues/1237) review findings ([3ced522](https://github.com/zaxbysauce/opencode-swarm/commit/3ced52290bb339ef5ee1b09d5084b6a16ae24414))

## [7.66.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.66.1...v7.66.2) (2026-06-11)


### Bug Fixes

* **guardrails:** suppress warning output to prevent TUI corruption ([403300d](https://github.com/zaxbysauce/opencode-swarm/commit/403300d4dd2efadd4c36b9b1955eba5731ccdf23))
* **lint:** apply biome formatting to guardrails warn() calls ([bee1dbf](https://github.com/zaxbysauce/opencode-swarm/commit/bee1dbf0753c0e3e535d108e91ade880ddcaf2bc))
* **review:** address F-002 and F-003 from PR review ([15bb8ee](https://github.com/zaxbysauce/opencode-swarm/commit/15bb8eef7c7ce613e0cb9e1baace2076aa935b4a))

## [7.66.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.66.0...v7.66.1) (2026-06-11)


### Bug Fixes

* address PR [#1203](https://github.com/zaxbysauce/opencode-swarm/issues/1203) review findings F-001 and F-002 ([aea9212](https://github.com/zaxbysauce/opencode-swarm/commit/aea92127e3c67c51bb1e2da253f36644853a8bc3))
* **lint:** apply biome 2.3.14 formatting to post-431263d test edits ([63d1874](https://github.com/zaxbysauce/opencode-swarm/commit/63d18747c39d3f8e2560489ade5293d8e85c1056))
* **lint:** apply biome 2.3.14 formatting to resolve-working-directory edits ([e1233a5](https://github.com/zaxbysauce/opencode-swarm/commit/e1233a5dddaa59a595164019e3e1e764637e3b46))
* path traversal detection and test infrastructure hardening ([a450508](https://github.com/zaxbysauce/opencode-swarm/commit/a450508df2ae1fe14e44993ec71fb9f7bdc32a7a))
* **release:** rename fragment 1184 → 1196 to match PR number ([2d8e50e](https://github.com/zaxbysauce/opencode-swarm/commit/2d8e50e3179793fa023fb89ae060b8bd79dec1a2))
* **resolve-working-directory:** address PR review findings and CI format failure ([d66872d](https://github.com/zaxbysauce/opencode-swarm/commit/d66872d16e0806361c7606f627b4cf14dc758001))
* **tools:** harden working directory resolution ([e0c050e](https://github.com/zaxbysauce/opencode-swarm/commit/e0c050e16a05346983a57aa15c3defd52b1401ff))

## [7.66.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.65.3...v7.66.0) (2026-06-11)


### Features

* **commands:** configurable auto-proceed through phase boundaries ([4c818f0](https://github.com/zaxbysauce/opencode-swarm/commit/4c818f0432ab142d18ce6c7aeaca059db2578d19)), closes [#1230](https://github.com/zaxbysauce/opencode-swarm/issues/1230)


### Bug Fixes

* **auto-proceed:** add defense-in-depth architect guard in banner injection ([02bc4d0](https://github.com/zaxbysauce/opencode-swarm/commit/02bc4d00a9ef9a56160ffbdcd25940aa26aa1c2a))
* **auto-proceed:** address bot PR review findings ([709781b](https://github.com/zaxbysauce/opencode-swarm/commit/709781b85bdc13b29e87af57b9518e6a693d6a35))
* **auto-proceed:** align banner format with phase-wrap skill documentation ([c3df305](https://github.com/zaxbysauce/opencode-swarm/commit/c3df305f0664d1d8fa8c85f141d3d9bc694b955d))
* **auto-proceed:** include emoji in dynamic banner line for consistency ([4903dfb](https://github.com/zaxbysauce/opencode-swarm/commit/4903dfb1990d2c3751eb0b355ead0b41308553a6))

## [7.65.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.65.2...v7.65.3) (2026-06-11)


### Bug Fixes

* **ci:** apply biome formatting and optional-chain fixes ([1f74c11](https://github.com/zaxbysauce/opencode-swarm/commit/1f74c11fc01f0e2a42c2ae5869d13a055b34a86b))
* **skill-propagation:** auto-inject skills when architect omits SKILLS field ([540be5e](https://github.com/zaxbysauce/opencode-swarm/commit/540be5e8500a2bc44ed76bd1678ac7ae61167d24))

## [7.65.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.65.1...v7.65.2) (2026-06-11)


### Bug Fixes

* collapse multi-line existsSync call to satisfy Biome formatter ([09e6eba](https://github.com/zaxbysauce/opencode-swarm/commit/09e6eba294f58a64db9ebe3c1b2577cbcef7230f))
* **config:** resolve realpathSync false-positive and complete isSubagent test coverage ([b178966](https://github.com/zaxbysauce/opencode-swarm/commit/b1789660dae9a0df6f8cf70f0ee11d0670e8a95c))
* **sast:** harden semgrep stderr cap, byte-length, glob dir filter, and test coverage ([ea7c6b3](https://github.com/zaxbysauce/opencode-swarm/commit/ea7c6b38a2631c05f571d97df768d9d6033f14bd))

## [7.65.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.65.0...v7.65.1) (2026-06-11)


### Bug Fixes

* **agents:** respect top-level agent config in swarms mode ([#1216](https://github.com/zaxbysauce/opencode-swarm/issues/1216)) ([1922b7f](https://github.com/zaxbysauce/opencode-swarm/commit/1922b7f276433d3070f5638e44c8cd61abcdfc34))

## [7.65.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.64.0...v7.65.0) (2026-06-11)


### Features

* **security:** harden architect-relayed evidence tools with provenance verification ([#1199](https://github.com/zaxbysauce/opencode-swarm/issues/1199)) ([2023521](https://github.com/zaxbysauce/opencode-swarm/commit/20235219be420f5cea13568ed63ae399412df223))


### Bug Fixes

* **knowledge:** align write-path validation, config semantics, ranking weights, and removal guards ([#1207](https://github.com/zaxbysauce/opencode-swarm/issues/1207)) ([1597485](https://github.com/zaxbysauce/opencode-swarm/commit/15974855ab669cca00438b8e802aa50334e6bda4))

## [7.64.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.63.0...v7.64.0) (2026-06-10)


### Features

* **curation:** add external skill curation pipeline with 3-gate validation ([#1211](https://github.com/zaxbysauce/opencode-swarm/issues/1211)) ([0163acb](https://github.com/zaxbysauce/opencode-swarm/commit/0163acb151d5baaf200c55c775f8304e3fae6fc8))

## [7.63.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.62.1...v7.63.0) (2026-06-10)


### Features

* **knowledge:** swarm learning system — directives, enforcement, reflection, retrieval (Changes 1–6) ([#1209](https://github.com/zaxbysauce/opencode-swarm/issues/1209)) ([00216d3](https://github.com/zaxbysauce/opencode-swarm/commit/00216d33e8c5aa8dd884663721d61e12ce176403))

## [7.62.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.62.0...v7.62.1) (2026-06-10)


### Bug Fixes

* **cli:** resolve 20 advisory findings from final council review (issue [#1167](https://github.com/zaxbysauce/opencode-swarm/issues/1167)) ([#1205](https://github.com/zaxbysauce/opencode-swarm/issues/1205)) ([6240ba7](https://github.com/zaxbysauce/opencode-swarm/commit/6240ba71accbc059c304168b2af027d8892ce326))

## [7.62.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.61.0...v7.62.0) (2026-06-10)


### Features

* **sdd:** add openspec-compatible spec projection ([61bd9e2](https://github.com/zaxbysauce/opencode-swarm/commit/61bd9e2f602392b2bc8c5701fd198f3436a02599))


### Bug Fixes

* **sdd:** address review feedback ([2b26cca](https://github.com/zaxbysauce/opencode-swarm/commit/2b26ccab47f7961ca4a88dfbbb6b80f6fb9c8d7f))

## [7.61.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.60.0...v7.61.0) (2026-06-09)


### Features

* **council:** make HIGH/CRITICAL concerns blocking at tool level ([110d400](https://github.com/zaxbysauce/opencode-swarm/commit/110d4008628d096e39ee3531ebdfbe2e09403c0a))


### Bug Fixes

* **council:** address Copilot PR review findings ([1c307bf](https://github.com/zaxbysauce/opencode-swarm/commit/1c307bfabacba5a73ef17639021a7b0ff8a9c19e))
* **council:** address swarm-pr-review findings F-001 through F-006 ([d9bede0](https://github.com/zaxbysauce/opencode-swarm/commit/d9bede084ab790a388f49fcc0894f4fab154fd6e))
* **council:** biome formatting in promoteBlockingConcerns ([78c258f](https://github.com/zaxbysauce/opencode-swarm/commit/78c258f1a51656bf7a5511f4cb8a1b164ae4150c))
* **council:** mutation gap HIGH/CRITICAL findings now increment blockingConcernsCount ([6ee5f6d](https://github.com/zaxbysauce/opencode-swarm/commit/6ee5f6d42901fc4d7bc0047e2e7289a188398fe7))
* **test:** add blockingConcernsCount to council test helpers ([7ca2320](https://github.com/zaxbysauce/opencode-swarm/commit/7ca2320952a0a756f9ffd6df9e8692d920d10672))

## [7.60.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.59.1...v7.60.0) (2026-06-09)


### Features

* **worktree:** isolate standard parallel coder lanes ([a72c2e0](https://github.com/zaxbysauce/opencode-swarm/commit/a72c2e0cdc48c28e797a4f1cf097f7d038f13add))


### Bug Fixes

* **worktree:** preserve standard isolation tracking ([3ed48cc](https://github.com/zaxbysauce/opencode-swarm/commit/3ed48cc6fef26147f46d59a03883c38cca03508b))

## [7.59.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.59.0...v7.59.1) (2026-06-09)


### Bug Fixes

* **ci:** add missing mock.module targets to allowlist ([73295c8](https://github.com/zaxbysauce/opencode-swarm/commit/73295c896e7878748006c4b03c2f6545d82c2b68))
* **ci:** isolate knowledge-reader.test.ts from other hook tests ([b6cd846](https://github.com/zaxbysauce/opencode-swarm/commit/b6cd8463974b6b6255e5e6047782ce061ce78310))
* **cli:** address PR [#1154](https://github.com/zaxbysauce/opencode-swarm/issues/1154) review follow-ups (docs + test coverage) ([80981b8](https://github.com/zaxbysauce/opencode-swarm/commit/80981b8e84e477f3e607c2fa9ef45ecf18dc4f8c))
* **knowledge:** chmod case-sensitivity, quarantine filter, vitest→bun:test migration ([#828](https://github.com/zaxbysauce/opencode-swarm/issues/828)) ([c20299b](https://github.com/zaxbysauce/opencode-swarm/commit/c20299b7b8bb3450aaef3b744c00cf33e6c0ac65))
* **knowledge:** resolve PR [#1170](https://github.com/zaxbysauce/opencode-swarm/issues/1170) review findings and biome CI warnings ([5380597](https://github.com/zaxbysauce/opencode-swarm/commit/53805972e221485835f37e736c9024c73ff3f6da))
* **tests:** document mock.module isolation exception in knowledge-reader.test.ts ([42afe3f](https://github.com/zaxbysauce/opencode-swarm/commit/42afe3f343d6bf2ae7a215aef610362edb2aacb8))
* **test:** update candidate-entry test for deny-list semantics ([295aa9d](https://github.com/zaxbysauce/opencode-swarm/commit/295aa9d81b4d308d4235e3494ada067e89bc9c2e))

## [7.59.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.58.1...v7.59.0) (2026-06-09)


### Features

* **turbo:** git worktree isolation for parallel lean turbo lanes ([2e801f3](https://github.com/zaxbysauce/opencode-swarm/commit/2e801f3bacd6b21306c4166f21c858828a1b200d))


### Bug Fixes

* **test:** remove mock.module() from comments to fix CI false positive ([ab19bb8](https://github.com/zaxbysauce/opencode-swarm/commit/ab19bb8b34af8d483b8a7cc43e1aec7a15060c84))

## [7.58.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.58.0...v7.58.1) (2026-06-09)


### Bug Fixes

* **commands:** bundle mode skills for portable commands ([e1e6e0c](https://github.com/zaxbysauce/opencode-swarm/commit/e1e6e0c1ff4266f5811eef1213e873b586530cd7))
* **commands:** harden bundled skill packaging ([4b729d5](https://github.com/zaxbysauce/opencode-swarm/commit/4b729d55951574795048fef207200b51367259c8))

## [7.58.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.57.0...v7.58.0) (2026-06-08)


### Features

* **sme:** enable external skill research ([f571249](https://github.com/zaxbysauce/opencode-swarm/commit/f5712495667d06fab1e344941e93df3c55024b7a))


### Bug Fixes

* **sme:** address external research review feedback ([b2f61f1](https://github.com/zaxbysauce/opencode-swarm/commit/b2f61f1722eb1cd6ab4434aa2a800d7341eb508f))

## [7.57.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.56.3...v7.57.0) (2026-06-08)


### Features

* **commands:** add codebase review swarm command ([a9a3feb](https://github.com/zaxbysauce/opencode-swarm/commit/a9a3febc04156164f7b62e66c1d3e182665dbd2a))
* **commands:** add codebase review swarm command ([7c1ccf8](https://github.com/zaxbysauce/opencode-swarm/commit/7c1ccf8be7cf4669e8c97a1438caa9bd6e6fdd7d))


### Bug Fixes

* **commands:** address codebase review feedback ([3523a4f](https://github.com/zaxbysauce/opencode-swarm/commit/3523a4f5860aee808472849d5a8e1cad194ce295))
* **commands:** resolve codebase review PR comments ([2da4c34](https://github.com/zaxbysauce/opencode-swarm/commit/2da4c344c896337324d7dd6e437dcd3b3eb79726))

## [7.56.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.56.2...v7.56.3) (2026-06-08)


### Bug Fixes

* treat advisory final council concerns as non-blocking ([a4861e0](https://github.com/zaxbysauce/opencode-swarm/commit/a4861e0b4d553701c273f590db7af8593044c858))

## [7.56.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.56.1...v7.56.2) (2026-06-08)


### Bug Fixes

* **cli:** add defense-in-depth validation for isSafeLockFilePath and improve path warnings ([49a2085](https://github.com/zaxbysauce/opencode-swarm/commit/49a2085e7d496ce4b69a3760e2fc60ec65f4971f))
* **cli:** add defense-in-depth validation for isSafeLockFilePath and improve path warnings ([8653b51](https://github.com/zaxbysauce/opencode-swarm/commit/8653b519f6502df4e7a0fcad35485cb5a1887396))

## [7.56.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.56.0...v7.56.1) (2026-06-08)


### Bug Fixes

* **sast,lang,repo-graph:** deep-dive audit hardening for semgrep subprocess, SAST rules, lang/runtime, syntax-check, and PHP backend ([#1002](https://github.com/zaxbysauce/opencode-swarm/issues/1002)) ([b245696](https://github.com/zaxbysauce/opencode-swarm/commit/b245696d64ab6d69682524de7930558b401befc1))

## [7.56.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.55.0...v7.56.0) (2026-06-08)


### Features

* add generated skill staleness frontmatter metadata ([a1b79de](https://github.com/zaxbysauce/opencode-swarm/commit/a1b79de739d3d5bf5a7a075ee89fc49e85d05fa7))

## [7.55.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.54.0...v7.55.0) (2026-06-08)


### Features

* **delegation-gate:** opt-in durable tracking + observer for background subagents ([#1151](https://github.com/zaxbysauce/opencode-swarm/issues/1151)) ([ca9a528](https://github.com/zaxbysauce/opencode-swarm/commit/ca9a52854a1a63cc3966e1afacb3da56df3aea0e))

## [7.54.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.53.0...v7.54.0) (2026-06-07)


### Features

* **council:** harden general council grounding ([7036c5d](https://github.com/zaxbysauce/opencode-swarm/commit/7036c5d547ff7f47f4ed8b2d959dbcfa49b69fd3))


### Bug Fixes

* **delegation-gate:** fail-closed guard for OpenCode background subagents ([#1151](https://github.com/zaxbysauce/opencode-swarm/issues/1151)) ([197a21a](https://github.com/zaxbysauce/opencode-swarm/commit/197a21ae278e5608fed1cc242c53637b410435f2))

## [7.53.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.52.3...v7.53.0) (2026-06-07)


### Features

* **commands:** add /swarm pr-feedback and fix signal-mode skill discovery ([f0321c8](https://github.com/zaxbysauce/opencode-swarm/commit/f0321c8479f9ba813d9c66574ff4747d81dfd2c1))


### Bug Fixes

* **commands:** thread cwd into PR remote lookup and error on unresolvable PR refs ([cc760ce](https://github.com/zaxbysauce/opencode-swarm/commit/cc760ce760942089e693e17c6e7b9ebee7728ab4))

## [7.52.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.52.2...v7.52.3) (2026-06-07)


### Bug Fixes

* council-mode follow-up items from PR [#728](https://github.com/zaxbysauce/opencode-swarm/issues/728) review ([6e78e96](https://github.com/zaxbysauce/opencode-swarm/commit/6e78e964db0fff0197ae17141df0234d5e0e2074))
* **council:** address advisory findings from PR [#1140](https://github.com/zaxbysauce/opencode-swarm/issues/1140) review ([b483241](https://github.com/zaxbysauce/opencode-swarm/commit/b48324160fcfc6d0a275b39c7443e62d2cf6b29a))

## [7.52.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.52.1...v7.52.2) (2026-06-07)


### Bug Fixes

* **skill-propagation:** add enforce field to schema and add boundary tests ([8da2214](https://github.com/zaxbysauce/opencode-swarm/commit/8da22142dd19c756e07cd8d9f492c0c460a8b4e1))
* **skill-propagation:** harden bounded reads, rotation, and config toggle ([bcf941d](https://github.com/zaxbysauce/opencode-swarm/commit/bcf941d78268c294f2a3c78b0fe6973dff0a994b))

## [7.52.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.52.0...v7.52.1) (2026-06-07)


### Bug Fixes

* **delegation-gate:** prioritize TASK-line IDs for evidence task resolution ([bfdee12](https://github.com/zaxbysauce/opencode-swarm/commit/bfdee12018e94673c28f92fb1ecd627b4b0f99b1))

## [7.52.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.51.6...v7.52.0) (2026-06-07)


### Features

* **context-map:** add context map and context capsules for agent context reuse ([6f9089d](https://github.com/zaxbysauce/opencode-swarm/commit/6f9089d48c19f9131fbe6a0113b131f0db022230))


### Bug Fixes

* address PR review findings F-001, F-002, F-003 ([2af6670](https://github.com/zaxbysauce/opencode-swarm/commit/2af6670f2d7f198ee4f14980476e4ca5f8942d82))
* **council:** address review findings on quorum and stale verdict detection ([d4815a1](https://github.com/zaxbysauce/opencode-swarm/commit/d4815a1fe3eb7ff4caeffbfaf7608e7b850ed43d))
* **council:** enforce cross-round quorum integrity requirements ([7ff028a](https://github.com/zaxbysauce/opencode-swarm/commit/7ff028aaf7b437be868a4aacbc561793b1ef1830))
* reword comment to avoid CI invariant scanner false positive ([d8bb3c2](https://github.com/zaxbysauce/opencode-swarm/commit/d8bb3c25a7eea9779967522f3467d3a1108b7100))

## [7.51.6](https://github.com/zaxbysauce/opencode-swarm/compare/v7.51.5...v7.51.6) (2026-06-06)


### Performance Improvements

* **repo-graph:** build workspace graph in O(n) to fix slow plugin startup ([99aa75f](https://github.com/zaxbysauce/opencode-swarm/commit/99aa75f506d63b35c6b3e8b387b0d82b558c95d1)), closes [#1144](https://github.com/zaxbysauce/opencode-swarm/issues/1144)

## [7.51.5](https://github.com/zaxbysauce/opencode-swarm/compare/v7.51.4...v7.51.5) (2026-06-06)


### Bug Fixes

* **council:** add design-invariant comment to hardcoded 3-agent threshold ([e7abefa](https://github.com/zaxbysauce/opencode-swarm/commit/e7abefa3f75ec84cd7e8c9083a26307da076b66a))
* **council:** docs update, appendPrompt comment, silent-reduction warning ([947dd1e](https://github.com/zaxbysauce/opencode-swarm/commit/947dd1e8ae36754ce43e2dfe48ec475a0fe8e9cf))
* **council:** remove committed dist/ artifacts and add reduction-warning tests ([4a07b2b](https://github.com/zaxbysauce/opencode-swarm/commit/4a07b2be164fffb6d9338e9399e46e630a052688))
* **council:** remove stale preset-names mention from no-args note ([bddc9e2](https://github.com/zaxbysauce/opencode-swarm/commit/bddc9e2ddb6e86747b7857b3582150883c2a0c29))

## [7.51.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.51.3...v7.51.4) (2026-06-06)


### Bug Fixes

* follow-up items from PR [#640](https://github.com/zaxbysauce/opencode-swarm/issues/640) and [#641](https://github.com/zaxbysauce/opencode-swarm/issues/641) reviews ([427cc00](https://github.com/zaxbysauce/opencode-swarm/commit/427cc0011470be531398e673dddc16cdbd545e3d))
* use consistent import path for utils warn in knowledge-add.ts ([797aeb5](https://github.com/zaxbysauce/opencode-swarm/commit/797aeb5e191eee52860f4e40abac839dcb6ce4f9))

## [7.51.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.51.2...v7.51.3) (2026-06-06)


### Bug Fixes

* **knowledge:** make JSONL persistence transactional, race-safe, and crash-atomic ([24f03e5](https://github.com/zaxbysauce/opencode-swarm/commit/24f03e50ec1e0b9d225a5ea708f1d8b8ca7a0902))
* **knowledge:** resolve PR review findings - lock params, tests, DRY refactor ([724accf](https://github.com/zaxbysauce/opencode-swarm/commit/724accfbedd13076e109d6498b7abee7a815bbe5))
* **knowledge:** sanitize all architect-context injection blocks to prevent prompt injection ([175b0df](https://github.com/zaxbysauce/opencode-swarm/commit/175b0df7f2848b9fb82b8e54f1e1164dfffc9638))
* **lint:** remove unused imports in curator.ts and knowledge-curator.ts ([3ce8408](https://github.com/zaxbysauce/opencode-swarm/commit/3ce84088785b76f55df34fef1e216d4f3b070f94))
* **prompt-injection:** block closing XML tags and add adversarial tests for drift/briefing paths ([4089584](https://github.com/zaxbysauce/opencode-swarm/commit/40895843cde77431c0f47789d621245f4dec7ed9))
* **tests:** add transactKnowledge mock to knowledge-injector adversarial tests ([c02430e](https://github.com/zaxbysauce/opencode-swarm/commit/c02430e4f948a252c4f9a4f4975eeb527e309f7a))
* **transactFile:** add error handling for mkdir on adversarial paths (path traversal, null bytes) — return false instead of crashing ([0852581](https://github.com/zaxbysauce/opencode-swarm/commit/0852581fa47a88491d5c0e226f1d9a1f2b4402fc))
* **transactShownFile:** return boolean result so callers can detect mkdir failures and log warnings ([7ce393b](https://github.com/zaxbysauce/opencode-swarm/commit/7ce393bf7e86ddbc69437c704a65810c833e722f))

## [7.51.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.51.1...v7.51.2) (2026-06-05)


### Bug Fixes

* **build:** build dist on source installs via prepare script ([9133fe6](https://github.com/zaxbysauce/opencode-swarm/commit/9133fe6a25918b9dbcd2cd06676b78a253b4b9d5))
* **package-smoke:** tolerate prepare build output in npm pack --json ([d878f3f](https://github.com/zaxbysauce/opencode-swarm/commit/d878f3ff083e9e68f0e1111af988e8063d6fb05a))

## [7.51.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.51.0...v7.51.1) (2026-06-05)


### Bug Fixes

* **commit-pr:** replace BOM-generating Out-File with BOM-free WriteAllText ([3b90716](https://github.com/zaxbysauce/opencode-swarm/commit/3b9071601bf908b29fc09cf3a858d17be270030d))

## [7.51.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.50.4...v7.51.0) (2026-06-05)


### Features

* add git_blame tool, improve suggest_patch/test_runner/symbols/diff, expand descriptions, add skills ([#1123](https://github.com/zaxbysauce/opencode-swarm/issues/1123)) ([8079900](https://github.com/zaxbysauce/opencode-swarm/commit/807990044febe90d514198c104d579928091e49c))

## [7.50.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.50.3...v7.50.4) (2026-06-05)


### Bug Fixes

* **validation:** harden sibling JSON readers with Zod schema parsing ([#1111](https://github.com/zaxbysauce/opencode-swarm/issues/1111)) ([e1d7299](https://github.com/zaxbysauce/opencode-swarm/commit/e1d7299f9a4a23d5c6ad3c2e3cb33c0675bf3cd1))

## [7.50.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.50.2...v7.50.3) (2026-06-05)


### Bug Fixes

* **gate-evidence:** harden evidence writes against symlink path escape ([#1110](https://github.com/zaxbysauce/opencode-swarm/issues/1110)) ([27159e2](https://github.com/zaxbysauce/opencode-swarm/commit/27159e218e02149bd69b9290521269b61352bce4))

## [7.50.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.50.1...v7.50.2) (2026-06-04)


### Bug Fixes

* **test-impact:** harden appendTestRun against concurrent writers ([#1109](https://github.com/zaxbysauce/opencode-swarm/issues/1109)) ([bbc6bc3](https://github.com/zaxbysauce/opencode-swarm/commit/bbc6bc3ba51c5a38afa8603cd5312c74c7595925))

## [7.50.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.50.0...v7.50.1) (2026-06-04)


### Bug Fixes

* **test-impact:** add pass-rate variance to flaky scoring ([#1108](https://github.com/zaxbysauce/opencode-swarm/issues/1108)) ([a2cc05e](https://github.com/zaxbysauce/opencode-swarm/commit/a2cc05ea570dbf22013e664cc633d3d2279f8e0c))

## [7.50.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.49.1...v7.50.0) (2026-06-04)


### Features

* **tools:** add native apply_patch tool with scope-guard array-aware path extraction ([#1116](https://github.com/zaxbysauce/opencode-swarm/issues/1116)) ([09a3a3f](https://github.com/zaxbysauce/opencode-swarm/commit/09a3a3f179581447944666dbd457c7ff76cbb05e))

## [7.49.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.49.0...v7.49.1) (2026-06-04)


### Bug Fixes

* **critic:** add tampering sub-branch to critic prompts with review fixes ([#1112](https://github.com/zaxbysauce/opencode-swarm/issues/1112)) ([317a636](https://github.com/zaxbysauce/opencode-swarm/commit/317a6362ef349fe20d2e78e9248c79503eaa5de6))

## [7.49.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.48.1...v7.49.0) (2026-06-04)


### Features

* **tools:** tool auto-registration via single manifest ([#1107](https://github.com/zaxbysauce/opencode-swarm/issues/1107)) ([79c7a80](https://github.com/zaxbysauce/opencode-swarm/commit/79c7a80383eb86c5f5c3c98dc836b2640a963811))

## [7.48.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.48.0...v7.48.1) (2026-06-03)


### Bug Fixes

* **agents:** fill designer-stripping gaps and warn on unstrippable custom-prompt refs ([#1102](https://github.com/zaxbysauce/opencode-swarm/issues/1102)) ([0e829c7](https://github.com/zaxbysauce/opencode-swarm/commit/0e829c745470148d23839cbe696e1406018441ef))

## [7.48.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.47.0...v7.48.0) (2026-06-03)


### Features

* **pr-review:** add first-class MODE: PR_REVIEW with quality-over-speed hardening ([#1100](https://github.com/zaxbysauce/opencode-swarm/issues/1100)) ([22dd966](https://github.com/zaxbysauce/opencode-swarm/commit/22dd966b81193b9b6af70448d35583508f930646))

## [7.47.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.46.5...v7.47.0) (2026-06-02)


### Features

* **design-docs:** add design-doc generation + per-phase drift sync ([#1096](https://github.com/zaxbysauce/opencode-swarm/issues/1096)) ([4b676d0](https://github.com/zaxbysauce/opencode-swarm/commit/4b676d0374c31fdead816ab2f586846acdfd06ad))

## [7.46.5](https://github.com/zaxbysauce/opencode-swarm/compare/v7.46.4...v7.46.5) (2026-06-01)


### Bug Fixes

* resolve PR [#712](https://github.com/zaxbysauce/opencode-swarm/issues/712) follow-up items (regex dedup, test gaps, redundant test) ([#1087](https://github.com/zaxbysauce/opencode-swarm/issues/1087)) ([3852078](https://github.com/zaxbysauce/opencode-swarm/commit/38520787acf93145db6e6bdad73eba5258119397))

## [7.46.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.46.3...v7.46.4) (2026-06-01)


### Bug Fixes

* **turbo:** migrate turbo-lean tests to `_internals` seam and correct `standard off` docs ([#1086](https://github.com/zaxbysauce/opencode-swarm/issues/1086)) ([0b51b62](https://github.com/zaxbysauce/opencode-swarm/commit/0b51b62838174515194c05af1f414ad852c5dab1))

## [7.46.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.46.2...v7.46.3) (2026-06-01)


### Bug Fixes

* **repo-graph:** harden realpath handling with shared ENOENT-only fallback and DI seams ([#1084](https://github.com/zaxbysauce/opencode-swarm/issues/1084)) ([318274b](https://github.com/zaxbysauce/opencode-swarm/commit/318274b8dfb46b4eacd1f70bce93a0e955be7257))

## [7.46.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.46.1...v7.46.2) (2026-06-01)


### Bug Fixes

* **knowledge:** close event feedback loop for issue 1067 ([#1081](https://github.com/zaxbysauce/opencode-swarm/issues/1081)) ([a322ce3](https://github.com/zaxbysauce/opencode-swarm/commit/a322ce39ff3e1e43a44ac225b53a4ac356f18f78))

## [7.46.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.46.0...v7.46.1) (2026-05-29)


### Bug Fixes

* **architect:** add explicit CRITIC-GATE transition and complete critic funnel routing ([#1072](https://github.com/zaxbysauce/opencode-swarm/issues/1072)) ([0e2210f](https://github.com/zaxbysauce/opencode-swarm/commit/0e2210fb4a1fd8cce7df6fe68d66de093bd2ec07))

## [7.46.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.45.0...v7.46.0) (2026-05-29)


### Features

* **sandbox:** add native Windows sandbox runner (AppContainer + restricted token) ([#1068](https://github.com/zaxbysauce/opencode-swarm/issues/1068)) ([e40fd8e](https://github.com/zaxbysauce/opencode-swarm/commit/e40fd8e0525e2ba0b3e1d32b33336291df8a8b06))

## [7.45.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.44.1...v7.45.0) (2026-05-28)


### Features

* **diff:** harden semantic diff pipeline with symlink containment, typed git errors, async I/O, class rename ([1b623ff](https://github.com/zaxbysauce/opencode-swarm/commit/1b623ff47e37c3e14afcd22a95711132f464a728))


### Bug Fixes

* **test-runner:** restore allow_full_suite dual-guard and add selectHistoryForAnalysis tests ([#1063](https://github.com/zaxbysauce/opencode-swarm/issues/1063)) ([ec92616](https://github.com/zaxbysauce/opencode-swarm/commit/ec92616d435ccd636dddaa39610c106f67d9a251))

## [7.44.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.44.0...v7.44.1) (2026-05-28)


### Bug Fixes

* **analyzer:** rank and return all fuzzy suffix matches in fallback impact lookup ([#1062](https://github.com/zaxbysauce/opencode-swarm/issues/1062)) ([861fbd5](https://github.com/zaxbysauce/opencode-swarm/commit/861fbd5cef4bceb800d5ae8bb12740650931be9b))

## [7.44.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.43.1...v7.44.0) (2026-05-28)


### Features

* **knowledge:** add event-sourced outcome tracking with closed feedback loop ([#1061](https://github.com/zaxbysauce/opencode-swarm/issues/1061)) ([29d5eac](https://github.com/zaxbysauce/opencode-swarm/commit/29d5eacc68858c7804e16b3b7895fe605275b0f7))

## [7.43.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.43.0...v7.43.1) (2026-05-28)


### Bug Fixes

* **architect:** extract remaining mode protocols into skills ([#1060](https://github.com/zaxbysauce/opencode-swarm/issues/1060)) ([1e441b6](https://github.com/zaxbysauce/opencode-swarm/commit/1e441b618cd76fcf43cd0cb8649309900fb28774))

## [7.43.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.42.0...v7.43.0) (2026-05-27)


### Features

* **knowledge:** remediate 22 deep-dive audit findings across skills and knowledge learning loop ([#1057](https://github.com/zaxbysauce/opencode-swarm/issues/1057)) ([e13deca](https://github.com/zaxbysauce/opencode-swarm/commit/e13deca3a4a5485e7bb56c4f21dfc34b9774b5c9))

## [7.42.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.41.1...v7.42.0) (2026-05-27)


### Features

* **summaries:** hierarchical architecture supervisor with phase gating ([#893](https://github.com/zaxbysauce/opencode-swarm/issues/893)) ([#1053](https://github.com/zaxbysauce/opencode-swarm/issues/1053)) ([122dc20](https://github.com/zaxbysauce/opencode-swarm/commit/122dc20a663330fcce194950367afbea29c164f7))

## [7.41.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.41.0...v7.41.1) (2026-05-27)


### Bug Fixes

* **release:** trigger plan execute skill release ([#1050](https://github.com/zaxbysauce/opencode-swarm/issues/1050)) ([97c613f](https://github.com/zaxbysauce/opencode-swarm/commit/97c613f5c98cb058b0676e386ae4e811067d76c3))

## [7.41.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.40.0...v7.41.0) (2026-05-27)


### Features

* separate evidence docs from durable memory ([#1045](https://github.com/zaxbysauce/opencode-swarm/issues/1045)) ([f0e1217](https://github.com/zaxbysauce/opencode-swarm/commit/f0e121782f2f4cd35840f82700a784fddd270343))

## [7.40.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.39.0...v7.40.0) (2026-05-27)


### Features

* **memory:** add maintenance observability commands ([c9ffa6d](https://github.com/zaxbysauce/opencode-swarm/commit/c9ffa6d21aa5130767ce494a399cb2b92387c9e6))
* **memory:** add maintenance observability commands ([3d2d155](https://github.com/zaxbysauce/opencode-swarm/commit/3d2d1552b3f6d24aa1a8a24f5c653b5f31e0f7d0))

## [7.39.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.38.0...v7.39.0) (2026-05-27)


### Features

* **commands:** add /swarm concurrency command for runtime plan parallelism override ([401436f](https://github.com/zaxbysauce/opencode-swarm/commit/401436f87a76f8933dceae905e5e543616de24b9))
* **commands:** add /swarm concurrency command for runtime plan parallelism override ([fb170d8](https://github.com/zaxbysauce/opencode-swarm/commit/fb170d82e137d7d70500330fa259e4cec65b4860))

## [7.38.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.37.0...v7.38.0) (2026-05-26)


### Features

* **memory:** add recall evaluation harness ([79961df](https://github.com/zaxbysauce/opencode-swarm/commit/79961dfb007382112fc56bda80d7447996d15a4a))
* **memory:** add recall evaluation harness ([ff24e5a](https://github.com/zaxbysauce/opencode-swarm/commit/ff24e5a174d2ce2eada40cd79ed706ceb8342257))


### Bug Fixes

* **memory:** address recall evaluation feedback ([cd33480](https://github.com/zaxbysauce/opencode-swarm/commit/cd3348084fe68170a70835a97c3269fa8cb534b6))

## [7.37.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.36.0...v7.37.0) (2026-05-26)


### Features

* **memory:** add sqlite fts5 hybrid recall ([bfaf579](https://github.com/zaxbysauce/opencode-swarm/commit/bfaf579bb2ddb49f0028a38632a593c3fdfe8f95))


### Bug Fixes

* **memory:** address sqlite fts recall review notes ([dcb2c7a](https://github.com/zaxbysauce/opencode-swarm/commit/dcb2c7a28da068588d8a1d4324609fd55f08a120))
* **memory:** close copilot fts recall feedback ([187670a](https://github.com/zaxbysauce/opencode-swarm/commit/187670ad8dd7b89673f3361af69332380faef952))

## [7.36.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.35.0...v7.36.0) (2026-05-26)


### Features

* **memory:** add curator-approved memory decision workflow ([e67e0d0](https://github.com/zaxbysauce/opencode-swarm/commit/e67e0d0c19005a7fb57a16bcac3eebc8aab17f18))
* **memory:** add curator-approved memory decision workflow ([78796d8](https://github.com/zaxbysauce/opencode-swarm/commit/78796d8fe8e46bf7991f41617b443d953a6fef9f))


### Bug Fixes

* **ci:** use find instead of shopt globstar for macOS bash 3.2 compat ([5678a4f](https://github.com/zaxbysauce/opencode-swarm/commit/5678a4fa1f10a308c61920a8f51d2183192c8bce))
* **sandbox:** resolve PR [#1015](https://github.com/zaxbysauce/opencode-swarm/issues/1015) review findings — F-001 through F-007, F-005, F-007 ([b24b483](https://github.com/zaxbysauce/opencode-swarm/commit/b24b483fe2df54d224f0f09fae3ece15de31833f))
* **sandbox:** resolve review findings — /dev mount, Windows probe, path traversal, redundant probe, logger ([39cb628](https://github.com/zaxbysauce/opencode-swarm/commit/39cb62880cc64ce43c09324775e151ed01deebed))
* **test:** force single-line mock.module with biome-ignore for invariant check ([1a2196c](https://github.com/zaxbysauce/opencode-swarm/commit/1a2196c6025477a294378dbdbcf80bf344857483))
* **test:** single-line mock.module target for invariant check ([83b6db7](https://github.com/zaxbysauce/opencode-swarm/commit/83b6db7285f1cea2c774ed37397f517c5542dc5c))

## [7.35.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.34.0...v7.35.0) (2026-05-25)


### Features

* **skills:** add swarm-pr-feedback closure workflow ([9c6861c](https://github.com/zaxbysauce/opencode-swarm/commit/9c6861c46614e8cd95a0e6ff3f335192e2b82a7b))

## [7.34.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.33.2...v7.34.0) (2026-05-25)


### Features

* **memory:** default sqlite provider and migrate jsonl ([d9eda4f](https://github.com/zaxbysauce/opencode-swarm/commit/d9eda4fcdc17e98f9c1828ef6031f0572c1a4cf0))
* **memory:** default sqlite provider and migrate jsonl ([d31cffa](https://github.com/zaxbysauce/opencode-swarm/commit/d31cffac92915467168e47df80ee81d8e8ae0c47))
* **skills:** promote subprocess-safety from generated to curated skill ([b8a80cd](https://github.com/zaxbysauce/opencode-swarm/commit/b8a80cd585394eb049b6fcf41e991ea134146273))

## [7.33.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.33.1...v7.33.2) (2026-05-25)


### Bug Fixes

* **dark-matter:** prevent O(n²) memory explosion and repeated recomputation ([ed68563](https://github.com/zaxbysauce/opencode-swarm/commit/ed6856375e3aebf063394d189265b2534a3ba3d2))
* **dark-matter:** prevent O(n²) memory explosion and repeated recomputation ([7a12da6](https://github.com/zaxbysauce/opencode-swarm/commit/7a12da621f69d073bc580cfeed8d908ddcc942a8))

## [7.33.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.33.0...v7.33.1) (2026-05-25)


### Bug Fixes

* add missing export stubs to all vi.mock/mock.module calls for plan/manager ([c567cdd](https://github.com/zaxbysauce/opencode-swarm/commit/c567cdd86cdf14ca695394a48428a3a3b2d2e9b9))
* add missing export stubs to knowledge-injector adversarial test mock ([924e578](https://github.com/zaxbysauce/opencode-swarm/commit/924e5786795a59690fa8312a3abe35f862be6e68))
* **evidence:** prioritize durable gate file status ([8178259](https://github.com/zaxbysauce/opencode-swarm/commit/81782595ffc9d0c2712c03c51fa74e8509a576ef))
* **evidence:** recognize durable gates and plan retries ([a5fbb75](https://github.com/zaxbysauce/opencode-swarm/commit/a5fbb757873a742f1c1a66e59cf0d28ffb0cccf9))
* **plan:** add identity gate, terminal write path, rebuild audit, and race mitigation ([9d4f89a](https://github.com/zaxbysauce/opencode-swarm/commit/9d4f89a6c5dbacef29ece4b82c43fa9d2dabdfbc))
* **plan:** add identity gate, terminal write path, rebuild audit, and race mitigation ([#976](https://github.com/zaxbysauce/opencode-swarm/issues/976)) ([a9156f5](https://github.com/zaxbysauce/opencode-swarm/commit/a9156f5c97cc7d42ec17dcae50c8a6b8b3c732c7))

## [7.33.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.32.3...v7.33.0) (2026-05-25)


### Features

* **memory:** add sqlite provider foundation ([8da5a5d](https://github.com/zaxbysauce/opencode-swarm/commit/8da5a5dd85e2e07c302feb9d4035e50756c0d9f9))
* **memory:** add sqlite provider foundation ([c7e5b0d](https://github.com/zaxbysauce/opencode-swarm/commit/c7e5b0d776298573cb0c7225b811e4d82528be0c))
* **sandbox:** filesystem write-authority enforcement for coder subprocesses ([12d6607](https://github.com/zaxbysauce/opencode-swarm/commit/12d6607d7a7a736ec33d939f05a4e3fdee34eed9))
* **sandbox:** filesystem write-authority enforcement for coder subprocesses ([ecf378b](https://github.com/zaxbysauce/opencode-swarm/commit/ecf378b6bfa5c23c2c6795139516bed331895a23))


### Bug Fixes

* **ci:** resolve quality lint failures ([1cd6fc3](https://github.com/zaxbysauce/opencode-swarm/commit/1cd6fc38922711a4ea8d09a4fbedbdeaa6b7dcb7))
* **dist:** refresh artifacts after main rebase ([43b202a](https://github.com/zaxbysauce/opencode-swarm/commit/43b202ac65ad404b52afcfb323fd7cec94a29d17))
* **dist:** regenerate with ci bun parity ([31ffebc](https://github.com/zaxbysauce/opencode-swarm/commit/31ffebc0077ff69fd6d28b10b0e4adbc5bebeb9b))
* **memory:** dispose providers in memory tools ([7b87ded](https://github.com/zaxbysauce/opencode-swarm/commit/7b87ded4ef1019ee5f9f2ccfb8d1c2e93c42c7c0))
* **test:** add mock.restore() cleanup to linux.test.ts wrapCommand describe block ([45e9376](https://github.com/zaxbysauce/opencode-swarm/commit/45e9376e83ddb9f3143d3f99a832caf4e4fbc408))

## [7.32.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.32.2...v7.32.3) (2026-05-25)


### Bug Fixes

* **memory:** harden recall injection precision ([#1011](https://github.com/zaxbysauce/opencode-swarm/issues/1011)) ([b06d79c](https://github.com/zaxbysauce/opencode-swarm/commit/b06d79c6a98bb2e6867e848dc2fbb22c53a73185))

## [7.32.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.32.1...v7.32.2) (2026-05-25)


### Bug Fixes

* **full-auto:** harden oversight gates with phase-exact evidence, fail-closed writes, and shared parser ([#1008](https://github.com/zaxbysauce/opencode-swarm/issues/1008)) ([68da309](https://github.com/zaxbysauce/opencode-swarm/commit/68da309ff981fe077d44ac400269cd7bebefc85b))

## [7.32.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.32.0...v7.32.1) (2026-05-24)


### Bug Fixes

* **council:** serialize council evidence write under shared evidence lock with atomic write ([#1001](https://github.com/zaxbysauce/opencode-swarm/issues/1001)) ([b4c0570](https://github.com/zaxbysauce/opencode-swarm/commit/b4c05700851edbee5d31055024ced2be06a90337))

## [7.32.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.31.0...v7.32.0) (2026-05-24)


### Features

* **memory:** inject scoped recall bundles into agent prompts ([#1006](https://github.com/zaxbysauce/opencode-swarm/issues/1006)) ([67f5e0b](https://github.com/zaxbysauce/opencode-swarm/commit/67f5e0b3c7037d83faa5be6b4909878f282953d4))

## [7.31.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.30.0...v7.31.0) (2026-05-24)


### Features

* **knowledge:** enforce mature-only retrieval defaults and cross-tier retraction ([#998](https://github.com/zaxbysauce/opencode-swarm/issues/998)) ([ef5da0a](https://github.com/zaxbysauce/opencode-swarm/commit/ef5da0abb3df9ba4555314de617ca74c6e2e1704))

## [7.30.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.29.4...v7.30.0) (2026-05-24)


### Features

* **memory:** add opt-in swarm memory core ([#1000](https://github.com/zaxbysauce/opencode-swarm/issues/1000)) ([84b07f8](https://github.com/zaxbysauce/opencode-swarm/commit/84b07f8686a592c8676e35887603b1f734eb6339))

## [7.29.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.29.3...v7.29.4) (2026-05-24)


### Bug Fixes

* **evidence:** add depth-bounded walk and project indicators to validateProjectRoot ([#997](https://github.com/zaxbysauce/opencode-swarm/issues/997)) ([6085676](https://github.com/zaxbysauce/opencode-swarm/commit/6085676d631d7279d2adb9c604668088fda50d35))

## [7.29.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.29.2...v7.29.3) (2026-05-23)


### Bug Fixes

* **gate-evidence:** distinguish ENOENT from corruption errors in readExisting ([#995](https://github.com/zaxbysauce/opencode-swarm/issues/995)) ([f61557a](https://github.com/zaxbysauce/opencode-swarm/commit/f61557ab9a98f385b3c9ff2c25a02aa6b8be6df8))

## [7.28.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.28.1...v7.28.2) (2026-05-22)


### Bug Fixes

* **delegation-gate:** resolve evidence task IDs correctly for parallel Stage B dispatches ([#982](https://github.com/zaxbysauce/opencode-swarm/issues/982)) ([ffbde54](https://github.com/zaxbysauce/opencode-swarm/commit/ffbde54890f55a1137ba9e8c963cfac302ab937a))

## [7.28.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.28.0...v7.28.1) (2026-05-22)


### Bug Fixes

* **skills:** propagate descriptions to subagents ([#981](https://github.com/zaxbysauce/opencode-swarm/issues/981)) ([b51b2f8](https://github.com/zaxbysauce/opencode-swarm/commit/b51b2f80e3c156174de352e2768e0c2d426ed45d))

## [7.28.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.27.4...v7.28.0) (2026-05-22)


### Features

* **skills:** add parallel-work-check skill and integrate into pr-review-fix and swarm-implement ([8da32c0](https://github.com/zaxbysauce/opencode-swarm/commit/8da32c04a415628dd5f43835e4776e57d198892b)), closes [#975](https://github.com/zaxbysauce/opencode-swarm/issues/975)

## [7.27.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.27.3...v7.27.4) (2026-05-22)


### Bug Fixes

* **delegation-gate:** block next task until completion is persisted ([#961](https://github.com/zaxbysauce/opencode-swarm/issues/961)) ([ecc8727](https://github.com/zaxbysauce/opencode-swarm/commit/ecc872761cf4be22611166fe2280d26c7da6ef19))

## [7.27.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.27.2...v7.27.3) (2026-05-22)


### Bug Fixes

* scope architect-guarded early-return to fix backward-compat regression ([#959](https://github.com/zaxbysauce/opencode-swarm/issues/959)) ([398293c](https://github.com/zaxbysauce/opencode-swarm/commit/398293cce88188431c56d4ab48bf126833bfbac1))

## [7.27.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.27.1...v7.27.2) (2026-05-22)


### Bug Fixes

* **gates:** session-scoped cross-task isolation and batched test history ([#940](https://github.com/zaxbysauce/opencode-swarm/issues/940)) ([5a8c22c](https://github.com/zaxbysauce/opencode-swarm/commit/5a8c22c7f3837556bc2c76050be32779db9fe464))
* **guardrails:** scope-aware destructive command guard for coder declared scope ([#964](https://github.com/zaxbysauce/opencode-swarm/issues/964)) ([c142467](https://github.com/zaxbysauce/opencode-swarm/commit/c1424670380f6b338fe2c24db6771601540a6bd7))

## [7.26.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.25.2...v7.26.0) (2026-05-22)


### Features

* **hooks:** shell write-interception and regression suite ([08a5d10](https://github.com/zaxbysauce/opencode-swarm/commit/08a5d10fa496b16058021574e6d1b83fc714221c))
* **hooks:** shell write-interception and regression suite ([3f044bb](https://github.com/zaxbysauce/opencode-swarm/commit/3f044bb782178870999b54acfd0f94eee4e755ce))
* **test-impact:** classify infrastructure failures separately ([#926](https://github.com/zaxbysauce/opencode-swarm/issues/926)) ([d5a2b96](https://github.com/zaxbysauce/opencode-swarm/commit/d5a2b96c2f5681f36fa6d011b2185ad11edbc918))


### Bug Fixes

* **checkpoint:** contain SWARM_PLAN artifacts to .swarm/ and harden cleanup test coverage ([#939](https://github.com/zaxbysauce/opencode-swarm/issues/939)) ([63c1ee9](https://github.com/zaxbysauce/opencode-swarm/commit/63c1ee9a49e862abe7bceb5230783f5aff21f1c3))
* **gate-evidence:** normalize legacy/manual gate evidence entries to prevent false corrupt blocks ([8860120](https://github.com/zaxbysauce/opencode-swarm/commit/88601209a310170d2f31bd32e8feed5553a0b9c8))
* **gate-evidence:** record evidence for all eligible tasks per delegation ([#929](https://github.com/zaxbysauce/opencode-swarm/issues/929)) ([#932](https://github.com/zaxbysauce/opencode-swarm/issues/932)) ([3534d59](https://github.com/zaxbysauce/opencode-swarm/commit/3534d594bc2f526ddb7ed6eba94d5d0beaf2fdcc))
* **gates:** session-scoped cross-task isolation and batched test history ([#940](https://github.com/zaxbysauce/opencode-swarm/issues/940)) ([5a8c22c](https://github.com/zaxbysauce/opencode-swarm/commit/5a8c22c7f3837556bc2c76050be32779db9fe464))
* **guardrails:** gate PRM hard stop on delegationActive to prevent cross-session pollution ([#943](https://github.com/zaxbysauce/opencode-swarm/issues/943)) ([82c8eae](https://github.com/zaxbysauce/opencode-swarm/commit/82c8eae50609b7b6be05030805474ecbcd7bc188))

## [7.25.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.25.1...v7.25.2) (2026-05-20)


### Bug Fixes

* **containment:** prevent .swarm creation in subdirectories ([#933](https://github.com/zaxbysauce/opencode-swarm/issues/933)) ([da0a186](https://github.com/zaxbysauce/opencode-swarm/commit/da0a186f77ee288d0e7d486ab3a0017e1ad37095))

## [7.25.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.25.0...v7.25.1) (2026-05-20)


### Bug Fixes

* **gate:** reviewer gate permanently blocks docs tasks; misleading error causes delegation loop ([#931](https://github.com/zaxbysauce/opencode-swarm/issues/931)) ([aca5351](https://github.com/zaxbysauce/opencode-swarm/commit/aca5351315a9be5e3527865f5f3c3bdb122d7e35))

## [7.25.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.24.1...v7.25.0) (2026-05-19)


### Features

* **test-runner:** record per-test history with aggregate fallback ([#925](https://github.com/zaxbysauce/opencode-swarm/issues/925)) ([41af3a1](https://github.com/zaxbysauce/opencode-swarm/commit/41af3a1937e82798e807e02a8bd826f6fd9b13ac))

## [7.24.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.24.0...v7.24.1) (2026-05-19)


### Bug Fixes

* **knowledge:** null-safety, hive eligibility gate, knowledge preservation ([#914](https://github.com/zaxbysauce/opencode-swarm/issues/914) [#916](https://github.com/zaxbysauce/opencode-swarm/issues/916)) ([#919](https://github.com/zaxbysauce/opencode-swarm/issues/919)) ([6616a77](https://github.com/zaxbysauce/opencode-swarm/commit/6616a77019f26859b4d073a4083f00b3bf29bb74))

## [7.24.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.23.1...v7.24.0) (2026-05-18)


### Features

* **architect:** add optional per-task checkpoint commit policy ([#913](https://github.com/zaxbysauce/opencode-swarm/issues/913)) ([8fe36b9](https://github.com/zaxbysauce/opencode-swarm/commit/8fe36b93aaee8a37a669ae9ae29a896ea4ffe0ef))

## [7.23.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.23.0...v7.23.1) (2026-05-18)


### Bug Fixes

* **gate:** harden delegation chain persistence and gate recovery for crash resilience ([#912](https://github.com/zaxbysauce/opencode-swarm/issues/912)) ([958edf2](https://github.com/zaxbysauce/opencode-swarm/commit/958edf23b98ad627b450c13dd6f503156f4f3c77))

## [7.23.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.22.1...v7.23.0) (2026-05-18)


### Features

* auto-populate skill context and enforce skill propagation to sub-agents ([#909](https://github.com/zaxbysauce/opencode-swarm/issues/909)) ([275fd2f](https://github.com/zaxbysauce/opencode-swarm/commit/275fd2fcb53c791951aa840de92aba3ccf484a29))

## [7.22.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.22.0...v7.22.1) (2026-05-18)


### Bug Fixes

* **architect:** honor parallel execution profiles ([#905](https://github.com/zaxbysauce/opencode-swarm/issues/905)) ([87667ce](https://github.com/zaxbysauce/opencode-swarm/commit/87667ce25e680105643ece4e40e4376a8a407cab))

## [7.22.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.21.5...v7.22.0) (2026-05-18)


### Features

* **config:** add auto_select_architect option to auto-select swarm architect on launch ([#903](https://github.com/zaxbysauce/opencode-swarm/issues/903)) ([6e27009](https://github.com/zaxbysauce/opencode-swarm/commit/6e27009d4b941198ab36ed63cc57af5cee2c1614)), closes [#889](https://github.com/zaxbysauce/opencode-swarm/issues/889)

## [Unreleased]

### Features

* **skills:** make skill-management tools (`skill_generate`, `skill_list`, `skill_apply`, `skill_inspect`, `skill_regenerate`, `skill_retire`, `skill_improve`) opt-in via `skills.enabled` config flag (default `false`); tools remain exported and registered, only the architect tool map is gated

* **config:** add `auto_select_architect` option to automatically select swarm architect and disable competing built-in agents ([#887](https://github.com/zaxbysauce/opencode-swarm/issues/887))

## [7.21.5](https://github.com/zaxbysauce/opencode-swarm/compare/v7.21.4...v7.21.5) (2026-05-17)


### Bug Fixes

* **guardrails:** prevent agents from editing verifier config files to bypass lint/test gates ([#899](https://github.com/zaxbysauce/opencode-swarm/issues/899)) ([b94be92](https://github.com/zaxbysauce/opencode-swarm/commit/b94be9213f177d5a2fc75047068f3874619366a4))

## [7.21.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.21.3...v7.21.4) (2026-05-17)


### Bug Fixes

* **guardrails:** block agent self-acknowledgment of spec drift ([#890](https://github.com/zaxbysauce/opencode-swarm/issues/890)) ([#896](https://github.com/zaxbysauce/opencode-swarm/issues/896)) ([670829b](https://github.com/zaxbysauce/opencode-swarm/commit/670829b6e1a96c408fc7b8f795eeaa710d4fcd97))

## [7.21.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.21.2...v7.21.3) (2026-05-17)


### Bug Fixes

* **guardrails:** expand transient network error detection for Node.js raw error codes ([#886](https://github.com/zaxbysauce/opencode-swarm/issues/886)) ([8bfdff1](https://github.com/zaxbysauce/opencode-swarm/commit/8bfdff1e7f0582adc7165c95105f1389550fded2))

## [7.21.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.21.1...v7.21.2) (2026-05-17)


### Bug Fixes

* **guardrails:** block rm bypass via mv/move/ren/Move-Item on .swarm/ paths ([#885](https://github.com/zaxbysauce/opencode-swarm/issues/885)) ([64d77cb](https://github.com/zaxbysauce/opencode-swarm/commit/64d77cb0d2ed57f91b40730e443084f16b3e79f6))

## [7.21.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.21.0...v7.21.1) (2026-05-17)


### Bug Fixes

* **phase-complete:** require durable gate proof ([#883](https://github.com/zaxbysauce/opencode-swarm/issues/883)) ([0d76429](https://github.com/zaxbysauce/opencode-swarm/commit/0d764296c95160ec574731e7a583216b6a3f9011))

## [7.21.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.20.2...v7.21.0) (2026-05-16)


### Features

* **skill-propagation:** intelligent skill tracking, validation, and scoring pipeline ([#880](https://github.com/zaxbysauce/opencode-swarm/issues/880)) ([bbba04b](https://github.com/zaxbysauce/opencode-swarm/commit/bbba04b6567af170fcd7b7da93f196e2ca6af9c2))

## [7.20.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.20.1...v7.20.2) (2026-05-16)


### Bug Fixes

* **phase-complete:** keep internal phase diagnostics out of chat-visible output ([#876](https://github.com/zaxbysauce/opencode-swarm/issues/876)) ([9ab7664](https://github.com/zaxbysauce/opencode-swarm/commit/9ab7664047d2810d2a5020798c08b6aa7e550d73))

## [7.20.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.20.0...v7.20.1) (2026-05-16)


### Bug Fixes

* **guardrails:** recover from provider outages ([#875](https://github.com/zaxbysauce/opencode-swarm/issues/875)) ([a15e3a2](https://github.com/zaxbysauce/opencode-swarm/commit/a15e3a271fad14f92b3ca0c7261697a275583d50))

## [7.20.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.19.3...v7.20.0) (2026-05-16)


### Features

* **test-runner:** three-layer defense against session-blocking fan-out ([#870](https://github.com/zaxbysauce/opencode-swarm/issues/870)) ([ee9af91](https://github.com/zaxbysauce/opencode-swarm/commit/ee9af91fa801c62bb4bc0ba35ad63e968ed4de78))

## [7.19.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.19.2...v7.19.3) (2026-05-16)


### Bug Fixes

* **guardrails:** classify structured provider errors as transient ([#871](https://github.com/zaxbysauce/opencode-swarm/issues/871)) ([2f6a2d6](https://github.com/zaxbysauce/opencode-swarm/commit/2f6a2d6e5ae1b65c35930f771994356b7c2d3d12))

## [7.19.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.19.1...v7.19.2) (2026-05-15)


### Bug Fixes

* **test-runner:** add pre-discovery source-file guard to prevent session-killing cascade ([#867](https://github.com/zaxbysauce/opencode-swarm/issues/867)) ([c1ee8eb](https://github.com/zaxbysauce/opencode-swarm/commit/c1ee8eb24b987f1d7c705549f5930fa14342d875)), closes [#864](https://github.com/zaxbysauce/opencode-swarm/issues/864)

## [7.19.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.19.0...v7.19.1) (2026-05-14)


### Bug Fixes

* **plan:** make save_plan task removal explicit + surface spec drift ([#853](https://github.com/zaxbysauce/opencode-swarm/issues/853)) ([#855](https://github.com/zaxbysauce/opencode-swarm/issues/855)) ([6c70889](https://github.com/zaxbysauce/opencode-swarm/commit/6c708898fc10215e061eb92418bf7447c8dc2d0c))

## [7.19.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.18.0...v7.19.0) (2026-05-14)


### Features

* **commands:** add native swarm command tool ([#851](https://github.com/zaxbysauce/opencode-swarm/issues/851)) ([001a6dc](https://github.com/zaxbysauce/opencode-swarm/commit/001a6dc77c4230593b81757e003ae4827478ae32))


### Bug Fixes

* **commands:** mutate output.parts in place + document LLM-mediation gap ([#845](https://github.com/zaxbysauce/opencode-swarm/issues/845)) ([dbf3891](https://github.com/zaxbysauce/opencode-swarm/commit/dbf3891c90dfeebeadb1ce577fa28f130be4bae5))
* **gate-tracking:** close cross-phase evidence-routing and state leaks ([#839](https://github.com/zaxbysauce/opencode-swarm/issues/839)) ([76ce20f](https://github.com/zaxbysauce/opencode-swarm/commit/76ce20fd65ff91beb0772ea0cc6d62616f54c166))
* **onboarding:** validate configured swarm models ([#841](https://github.com/zaxbysauce/opencode-swarm/issues/841)) ([bf6afe9](https://github.com/zaxbysauce/opencode-swarm/commit/bf6afe93977ccfae73c7b25d8c092e8700a74e86))

## [7.18.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.17.3...v7.18.0) (2026-05-14)


### Features

* **parallelization:** wire standard stage b gate groups ([#837](https://github.com/zaxbysauce/opencode-swarm/issues/837)) ([c5c706b](https://github.com/zaxbysauce/opencode-swarm/commit/c5c706b8fc3faa87ffe8a9306eb0f24941e2aa83))


### Bug Fixes

* **commands:** mutate output.parts in place + document LLM-mediation gap ([#845](https://github.com/zaxbysauce/opencode-swarm/issues/845)) ([dbf3891](https://github.com/zaxbysauce/opencode-swarm/commit/dbf3891c90dfeebeadb1ce577fa28f130be4bae5))
* **gate-tracking:** close cross-phase evidence-routing and state leaks ([#839](https://github.com/zaxbysauce/opencode-swarm/issues/839)) ([76ce20f](https://github.com/zaxbysauce/opencode-swarm/commit/76ce20fd65ff91beb0772ea0cc6d62616f54c166))
* **onboarding:** validate configured swarm models ([#841](https://github.com/zaxbysauce/opencode-swarm/issues/841)) ([bf6afe9](https://github.com/zaxbysauce/opencode-swarm/commit/bf6afe93977ccfae73c7b25d8c092e8700a74e86))
* **qa-gate:** harden final council evidence writes ([#834](https://github.com/zaxbysauce/opencode-swarm/issues/834)) ([5ce1a6b](https://github.com/zaxbysauce/opencode-swarm/commit/5ce1a6b7b6d882b5428ff37ae7eb7647711969ac))

## [7.17.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.17.2...v7.17.3) (2026-05-12)


### Bug Fixes

* **turbo:** update registry metadata and fix 5 pre-existing test failures via _internals DI seam ([#830](https://github.com/zaxbysauce/opencode-swarm/issues/830)) ([4aa6540](https://github.com/zaxbysauce/opencode-swarm/commit/4aa6540f60322f0033a765771d8b29a2ac7ccd1c))

## [7.17.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.17.1...v7.17.2) (2026-05-12)


### Bug Fixes

* **qa-gate:** run final council as project-scoped 5-member council ([#831](https://github.com/zaxbysauce/opencode-swarm/issues/831)) ([713f22c](https://github.com/zaxbysauce/opencode-swarm/commit/713f22c3cf355797ec8352eaf22a8d2da95a3bda))

## [7.17.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.17.0...v7.17.1) (2026-05-12)


### Bug Fixes

* **knowledge:** harden knowledge system and resolve full-auto deadlock ([#827](https://github.com/zaxbysauce/opencode-swarm/issues/827)) ([a986e3a](https://github.com/zaxbysauce/opencode-swarm/commit/a986e3afda8da3767af9cb7a27d847773858e122))

## [7.17.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.16.0...v7.17.0) (2026-05-11)


### Features

* **lang:** language-agnostic plugin via LanguageBackend dispatch ([#825](https://github.com/zaxbysauce/opencode-swarm/issues/825)) ([95c8861](https://github.com/zaxbysauce/opencode-swarm/commit/95c886143a14184c7b9d6980cc0f0edb40b52f84))

## [7.16.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.15.0...v7.16.0) (2026-05-11)


### Features

* **close:** add skill review on finalize ([#821](https://github.com/zaxbysauce/opencode-swarm/issues/821)) ([1aa0eba](https://github.com/zaxbysauce/opencode-swarm/commit/1aa0eba71d77e930f30d58a319250527e4947939))

## [7.15.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.14.0...v7.15.0) (2026-05-11)


### Features

* **turbo:** add Lean Turbo parallel lane execution strategy ([#820](https://github.com/zaxbysauce/opencode-swarm/issues/820)) ([#820](https://github.com/zaxbysauce/opencode-swarm/issues/820)) ([ecdafc0](https://github.com/zaxbysauce/opencode-swarm/commit/ecdafc0a8e64cc56b898d0d7a80131ed7fda28b5))

## [7.14.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.13.2...v7.14.0) (2026-05-10)


### Features

* **commands:** add /swarm deep-dive read-only audit command ([#816](https://github.com/zaxbysauce/opencode-swarm/issues/816)) ([2d37304](https://github.com/zaxbysauce/opencode-swarm/commit/2d373044317e45f6eee0b9b94203281027d89048))

## [7.13.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.13.1...v7.13.2) (2026-05-10)


### Bug Fixes

* **doc-scan:** replace blocking readdirSync with async pruning walk to prevent event-loop hang ([#814](https://github.com/zaxbysauce/opencode-swarm/issues/814)) ([4268c2d](https://github.com/zaxbysauce/opencode-swarm/commit/4268c2dda0244ba7f99cfd6fbf56b18cc6d7b575))

## [7.13.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.13.0...v7.13.1) (2026-05-10)


### Bug Fixes

* **install:** write minimal project config instead of DEFAULT_AGENT_CONFIGS ([#811](https://github.com/zaxbysauce/opencode-swarm/issues/811)) ([8534996](https://github.com/zaxbysauce/opencode-swarm/commit/8534996749f62ebdcb6ee61b8ceb67c6faf88ac4)), closes [#797](https://github.com/zaxbysauce/opencode-swarm/issues/797)

## [7.13.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.12.0...v7.13.0) (2026-05-10)


### Features

* canonical command renames, command-name registry, and phase-council mutation_gap emission ([#807](https://github.com/zaxbysauce/opencode-swarm/issues/807)) ([e9bd5af](https://github.com/zaxbysauce/opencode-swarm/commit/e9bd5af3c08cba94cf49e3e726f8edda0c6a8238))

## [7.12.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.11.1...v7.12.0) (2026-05-10)


### Features

* **guardrails:** add three-tier error classification for provider error resilience (closes [#756](https://github.com/zaxbysauce/opencode-swarm/issues/756)) ([4d3691b](https://github.com/zaxbysauce/opencode-swarm/commit/4d3691b8ec70318161d40d62a4ad6a227480aef9))

## [7.11.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.11.0...v7.11.1) (2026-05-09)


### Bug Fixes

* **architect:** harden anti-rationalization against time-pressure self-coding patterns ([#804](https://github.com/zaxbysauce/opencode-swarm/issues/804)) ([7d968f3](https://github.com/zaxbysauce/opencode-swarm/commit/7d968f36d06ee0c09558deb198bd7d32d06d5fdc))

## [7.11.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.10.0...v7.11.0) (2026-05-08)


### Features

* **knowledge:** actionable directives, skill compiler, real-LLM skill_improver, spec_writer (closes [#629](https://github.com/zaxbysauce/opencode-swarm/issues/629)) ([#799](https://github.com/zaxbysauce/opencode-swarm/issues/799)) ([6e68db1](https://github.com/zaxbysauce/opencode-swarm/commit/6e68db1599879e7b160e93d85e4166e9481451dc))

## [7.10.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.9.0...v7.10.0) (2026-05-08)


### Features

* **close:** full artifact cleanup, aggressive git reset, and hive promotion ([#800](https://github.com/zaxbysauce/opencode-swarm/issues/800)) ([02dae18](https://github.com/zaxbysauce/opencode-swarm/commit/02dae1812d0521b28831bb1fa8e7ff46e1044b4b))

## [7.9.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.8.1...v7.9.0) (2026-05-08)


### Features

* **commands:** audit remediation — registration, UX, error handling, and observability ([#796](https://github.com/zaxbysauce/opencode-swarm/issues/796)) ([9d2d194](https://github.com/zaxbysauce/opencode-swarm/commit/9d2d194eb425966e35c2d35dce9b8f8f9191246a))

## [7.8.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.8.0...v7.8.1) (2026-05-08)


### Bug Fixes

* **curator:** suppress unhandled NotFoundError when curator LLM times out ([#793](https://github.com/zaxbysauce/opencode-swarm/issues/793)) ([44058bd](https://github.com/zaxbysauce/opencode-swarm/commit/44058bde3b224012f029d97e890a3015357ddf68))
* **lang:** prevent concurrent Parser.init() calls with promise memoization ([#794](https://github.com/zaxbysauce/opencode-swarm/issues/794)) ([d05065e](https://github.com/zaxbysauce/opencode-swarm/commit/d05065e8e182d15f3ce15720d548914055058bd7))

## [7.8.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.7.0...v7.8.0) (2026-05-07)


### Features

* **full-auto:** v2 autonomy control plane with deterministic policy + critic oversight ([#789](https://github.com/zaxbysauce/opencode-swarm/issues/789)) ([1255264](https://github.com/zaxbysauce/opencode-swarm/commit/12552648b4527c13029a80fe849c807462549908))

## [7.7.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.6.1...v7.7.0) (2026-05-07)


### Features

* **qa-gate:** add final_council gate + derivePlanId utility + dead code removal ([#786](https://github.com/zaxbysauce/opencode-swarm/issues/786)) ([669fcbd](https://github.com/zaxbysauce/opencode-swarm/commit/669fcbdeecd4164e103eb97b7e0beac6535cd6db))


### Bug Fixes

* **gate:** evidence-incomplete no longer hard-blocks task completion when session state confirms gates passed ([#780](https://github.com/zaxbysauce/opencode-swarm/issues/780)) ([7d7d3e1](https://github.com/zaxbysauce/opencode-swarm/commit/7d7d3e19190866d391dcaebcd5b10ca52c530261))

## [7.6.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.6.0...v7.6.1) (2026-05-07)


### Bug Fixes

* **gate:** evidence-incomplete no longer hard-blocks task completion when session state confirms gates passed ([#780](https://github.com/zaxbysauce/opencode-swarm/issues/780)) ([7d7d3e1](https://github.com/zaxbysauce/opencode-swarm/commit/7d7d3e19190866d391dcaebcd5b10ca52c530261))
* **tools:** add stdin:ignore to all diff tool execFileSync calls (Invariant [#3](https://github.com/zaxbysauce/opencode-swarm/issues/3)) ([#784](https://github.com/zaxbysauce/opencode-swarm/issues/784)) ([3b6c873](https://github.com/zaxbysauce/opencode-swarm/commit/3b6c8732e6d9018d40e304ee5300db54943a86c3))

## [7.6.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.5.4...v7.6.0) (2026-05-07)


### Features

* **agents:** propagate project skills from architect to subagents ([#778](https://github.com/zaxbysauce/opencode-swarm/issues/778)) ([05b6984](https://github.com/zaxbysauce/opencode-swarm/commit/05b6984e740a9cc1f0f557c0c250fabd40ef9625))

## [7.5.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.5.3...v7.5.4) (2026-05-06)


### Bug Fixes

* **delegation-gate:** stop internal warn messages leaking into chat stream ([#776](https://github.com/zaxbysauce/opencode-swarm/issues/776)) ([d40015c](https://github.com/zaxbysauce/opencode-swarm/commit/d40015cfb625e0b68bddd8cae99fc7f8aa11f9ee))

## [7.5.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.5.2...v7.5.3) (2026-05-06)


### Bug Fixes

* **agents:** preserve 3-segment model IDs (lmstudio/qwen/model-name) ([#772](https://github.com/zaxbysauce/opencode-swarm/issues/772)) ([8664008](https://github.com/zaxbysauce/opencode-swarm/commit/86640080d0e2572ee140831707e0d9e1cbb14358))

## [7.5.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.5.1...v7.5.2) (2026-05-06)


### Bug Fixes

* **testing:** eliminate mock.module cross-test contamination and register submit_phase_council_verdicts tool ([#769](https://github.com/zaxbysauce/opencode-swarm/issues/769)) ([2106c19](https://github.com/zaxbysauce/opencode-swarm/commit/2106c19f1458da4ffc30dff261010941238b3cea))

## [7.5.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.5.0...v7.5.1) (2026-05-06)


### Bug Fixes

* **guardrails:** allow test_engineer, docs, and designer to write to nested directories at any depth ([#768](https://github.com/zaxbysauce/opencode-swarm/issues/768)) ([1fdeaed](https://github.com/zaxbysauce/opencode-swarm/commit/1fdeaedb2b33e9dbb75f51a2a9a62048483ad352))

## [7.5.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.4.3...v7.5.0) (2026-05-05)


### Features

* repo graph post-hardening improvements (module split, symlink safety, concurrency, escalation) ([#754](https://github.com/zaxbysauce/opencode-swarm/issues/754)) ([3713d05](https://github.com/zaxbysauce/opencode-swarm/commit/3713d05b58d9321bd5a2f7223a9105ec8fe08034))

## [7.4.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.4.2...v7.4.3) (2026-05-04)


### Bug Fixes

* **plan-sync:** ← CURRENT marker in extractIncompleteTasksFromPlan + refresh rehydration cache after compaction ([#751](https://github.com/zaxbysauce/opencode-swarm/issues/751)) ([dbcd0be](https://github.com/zaxbysauce/opencode-swarm/commit/dbcd0be55279e278aaf8bbe21e9ccb38462d283f))

## [7.4.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.4.1...v7.4.2) (2026-05-03)


### Bug Fixes

* **test-quality:** address PR [#732](https://github.com/zaxbysauce/opencode-swarm/issues/732) follow-up — temp leaks, missing coverage, parallelization, docs ([#749](https://github.com/zaxbysauce/opencode-swarm/issues/749)) ([86ee386](https://github.com/zaxbysauce/opencode-swarm/commit/86ee38691fbcb3423028b4c2aa5921141b5de4e3))

## [7.4.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.4.0...v7.4.1) (2026-05-03)


### Bug Fixes

* **cc-command-intercept:** hard-block /checkpoint like /reset and /clear ([#747](https://github.com/zaxbysauce/opencode-swarm/issues/747)) ([0cece27](https://github.com/zaxbysauce/opencode-swarm/commit/0cece277ff4e8367866e33939352067b8bce83e8))

## [7.4.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.3.7...v7.4.0) (2026-05-03)


### Features

* add three-layer swarm command conflict prevention system ([563f314](https://github.com/zaxbysauce/opencode-swarm/commit/563f31474804b03f8611c3538f02f7fb7ef9a8b4))
* add three-layer swarm command conflict prevention system ([522e67c](https://github.com/zaxbysauce/opencode-swarm/commit/522e67ce877b12ef5adc46c47f5bab70260de473))


### Bug Fixes

* **cc-command-intercept:** fix tautological assertion; add /checkpoint test coverage ([f30a4cf](https://github.com/zaxbysauce/opencode-swarm/commit/f30a4cff9ce19abc914001c1fcc86ea6e6a6f821))
* **ci:** remove push trigger to prevent dual workflow runs and stale checks ([ae53078](https://github.com/zaxbysauce/opencode-swarm/commit/ae53078be719ffe125205bf9630c03d8b83d37d3))

## [Unreleased]

### Features

* **conflict-registry:** add pure-data module mapping 9 swarm commands to their CC built-in counterparts with severity ratings (CRITICAL/HIGH/MEDIUM); commands with conflicts display a ⚠️ warning in `/swarm help` output
* **ci-gate:** add `src/commands/conflict-registry.test.ts` CI gate that prevents new CRITICAL conflicts from being merged without explicit acknowledgment in the test allow-list
* **constants:** add `CLAUDE_CODE_NATIVE_COMMANDS` frozen set (115 CC built-in commands) to `src/config/constants.ts` for runtime intercept hook; includes `freezeSet()` helper that throws on mutation attempts
* **skill-scoring:** add `src/hooks/skill-scoring.ts` with 5-component relevance scoring (frequency 0.3, compliance 0.3, recency 0.15, taskID diversity 0.05, context matching 0.20) based on historical usage data from `.swarm/skill-usage.jsonl`; exports `rankSkillsForContext`, `getSkillStats`, `formatSkillIndexWithContext`
* **skill-usage:** add `.swarm/skill-usage.jsonl` audit log tracking skill delegations and reviewer compliance outcomes; `skill-propagation-gate.ts` now records delegation entries and compliance verdicts for auditability
* **architect:** enrich delegation prompt with skill usage/compliance metadata at delegation time via auto-enrichment prompt step

### Changed

* **skill-propagation-gate:** `parseSkillPaths` now preserves case for accurate skill discovery matching
* **skill-propagation-gate:** `COMPLIANCE_PATTERN` regex updated to handle both notes-full (`— notes`) and notes-less verdict forms
* **registry:** add optional `clashesWithNativeCcCommand` field to `CommandEntry` type; populated on 9 commands (`plan`, `reset`, `checkpoint`, `status`, `agents`, `config`, `export`, `doctor`, `history`)
* **index:** `buildHelpText()` now renders a ⚠️ conflict warning line for every command that has `clashesWithNativeCcCommand` set

## [7.3.5](https://github.com/zaxbysauce/opencode-swarm/compare/v7.3.4...v7.3.5) (2026-05-03)


### Bug Fixes

* **agents:** restore multi-swarm primary architects after v7.3.x regression ([#737](https://github.com/zaxbysauce/opencode-swarm/issues/737)) ([0c8d94e](https://github.com/zaxbysauce/opencode-swarm/commit/0c8d94e2cbd40ceb72b2f3a7210e2ce028f5bccf))

## [7.3.4](https://github.com/zaxbysauce/opencode-swarm/compare/v7.3.3...v7.3.4) (2026-05-02)


### Bug Fixes

* **plugin-init:** bound ensureSwarmGitExcluded to prevent cross-platform load hang ([#735](https://github.com/zaxbysauce/opencode-swarm/issues/735)) ([8672cb1](https://github.com/zaxbysauce/opencode-swarm/commit/8672cb155648a628b23ce9edeffa9544b0898587))

## [7.3.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.3.2...v7.3.3) (2026-05-01)


### Bug Fixes

* **git-hygiene:** auto-protect .swarm/ from Git pollution before any write ([#732](https://github.com/zaxbysauce/opencode-swarm/issues/732)) ([17fc49f](https://github.com/zaxbysauce/opencode-swarm/commit/17fc49f585931256654bdbb506b3f50b4891e673))

## [7.3.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.3.1...v7.3.2) (2026-05-01)


### Bug Fixes

* **council:** make council additive at phase-level, never suppress per-task Stage B gates ([#728](https://github.com/zaxbysauce/opencode-swarm/issues/728)) ([aa96c74](https://github.com/zaxbysauce/opencode-swarm/commit/aa96c7487e5d80b4fd1cd709bc141ecbad50e4a8))

## [7.3.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.3.0...v7.3.1) (2026-05-01)


### Bug Fixes

* reduce false telemetry failures and mirrored state spam ([#727](https://github.com/zaxbysauce/opencode-swarm/issues/727)) ([079d8cc](https://github.com/zaxbysauce/opencode-swarm/commit/079d8cc0d312f6c78e8f41ed26775804e25102e0))

## [7.3.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.2.0...v7.3.0) (2026-05-01)


### Features

* add first-run UX, categorized help, and deprecation aliases ([#723](https://github.com/zaxbysauce/opencode-swarm/issues/723)) ([0e2ed93](https://github.com/zaxbysauce/opencode-swarm/commit/0e2ed930f7050dfb979995139ee1129a32a9a264))

## [7.2.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.1.1...v7.2.0) (2026-05-01)


### Features

* **config:** auto-create .opencode/opencode-swarm.json on plugin init ([#657](https://github.com/zaxbysauce/opencode-swarm/issues/657)) ([#719](https://github.com/zaxbysauce/opencode-swarm/issues/719)) ([6c60d4d](https://github.com/zaxbysauce/opencode-swarm/commit/6c60d4df5ef486ce11aa89c4f4124c2aa2e93cec))

## [7.1.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.1.0...v7.1.1) (2026-04-30)


### Bug Fixes

* suppress knowledge-injector headroom warning from chat UI ([#715](https://github.com/zaxbysauce/opencode-swarm/issues/715)) ([db63336](https://github.com/zaxbysauce/opencode-swarm/commit/db633360573e34d0698d77702fb0a7bacb8aacd0))

## [7.1.0](https://github.com/zaxbysauce/opencode-swarm/compare/v7.0.3...v7.1.0) (2026-04-30)


### Features

* **agents:** add mandatory reuse scan and duplicate prevention gate ([#712](https://github.com/zaxbysauce/opencode-swarm/issues/712)) ([733681f](https://github.com/zaxbysauce/opencode-swarm/commit/733681f23e1e81e55d6d293846d63f27ab9c1934))

## [7.0.3](https://github.com/zaxbysauce/opencode-swarm/compare/v7.0.2...v7.0.3) (2026-04-30)


### Bug Fixes

* **#704:** unblock OpenCode Desktop plugin init across macOS/Linux/Windows ([#707](https://github.com/zaxbysauce/opencode-swarm/issues/707)) ([68cb660](https://github.com/zaxbysauce/opencode-swarm/commit/68cb66023ba02a48558ef1a9780a89d373b77924))

## [7.0.2](https://github.com/zaxbysauce/opencode-swarm/compare/v7.0.1...v7.0.2) (2026-04-30)


### Bug Fixes

* **council:** replace council_member/moderator with role-framed dispatch + architect synthesis ([#703](https://github.com/zaxbysauce/opencode-swarm/issues/703)) ([f800c1a](https://github.com/zaxbysauce/opencode-swarm/commit/f800c1aa12dc6359ab945fcc0c49c7ab9f77249b))

## [7.0.1](https://github.com/zaxbysauce/opencode-swarm/compare/v7.0.0...v7.0.1) (2026-04-30)


### Bug Fixes

* **#583,#698:** confine SWARM_PLAN to .swarm/, prevent spiral commits, fix update across platforms ([#700](https://github.com/zaxbysauce/opencode-swarm/issues/700)) ([c371c26](https://github.com/zaxbysauce/opencode-swarm/commit/c371c26f9b4976fe1a87cb24739ffd60fd156123))

## [7.0.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.14...v7.0.0) (2026-04-29)


### ⚠ BREAKING CHANGES

* council_mode semantics rewritten — Stage B (reviewer + test_engineer) now always runs per-task regardless of council_mode setting; council convenes at phase_complete for holistic phase-level review only. Users with council_mode enabled will see both per-task gates AND phase-level council where previously council replaced per-task gates.

### Features

* Swarm Plugin Enhancements v7.0.0 ([#697](https://github.com/zaxbysauce/opencode-swarm/issues/697)) ([6563271](https://github.com/zaxbysauce/opencode-swarm/commit/65632712a4f326ea363c92baa05441a83e105f89))

## [6.86.14](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.13...v6.86.14) (2026-04-29)


### Bug Fixes

* **guardrails:** enforce continuation on transient LLM errors (issue [#691](https://github.com/zaxbysauce/opencode-swarm/issues/691)) ([#694](https://github.com/zaxbysauce/opencode-swarm/issues/694)) ([89b479f](https://github.com/zaxbysauce/opencode-swarm/commit/89b479f5669d318c5add8f6056e9d0427a8d2f16))

## [6.86.13](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.12...v6.86.13) (2026-04-29)


### Bug Fixes

* **#686,#687:** default quiet mode and eliminate empty checkpoint commits ([#689](https://github.com/zaxbysauce/opencode-swarm/issues/689)) ([90ae113](https://github.com/zaxbysauce/opencode-swarm/commit/90ae1131542e4399646c1e18c66a4a2622d07bd9))
* **skills:** harden swarm-pr-review with anti-self-review gate, council opt-in guard, and pre-synthesis checkpoint ([3f2766e](https://github.com/zaxbysauce/opencode-swarm/commit/3f2766e0b981dcd7c83604daaabfd28b326fff9c))

## [6.86.12](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.11...v6.86.12) (2026-04-29)


### Bug Fixes

* **knowledge:** repair hive promotion path, align todo category, fix list/quarantine ergonomics ([#685](https://github.com/zaxbysauce/opencode-swarm/issues/685)) ([0f2aaa3](https://github.com/zaxbysauce/opencode-swarm/commit/0f2aaa3e8eb677dfbe0bc25288cf11bb7527c5da))

## [6.86.11](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.10...v6.86.11) (2026-04-29)


### Bug Fixes

* **tui:** eliminate per-agent advisory spam from fallback_models warning ([#683](https://github.com/zaxbysauce/opencode-swarm/issues/683)) ([6e8f4c9](https://github.com/zaxbysauce/opencode-swarm/commit/6e8f4c9268a2115840e38f5db5fd13cc9677f407))

## [6.86.10](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.9...v6.86.10) (2026-04-28)


### Bug Fixes

* **hooks:** route unguarded console output through debug-gated logger to suppress chat area noise ([#681](https://github.com/zaxbysauce/opencode-swarm/issues/681)) ([7b555e0](https://github.com/zaxbysauce/opencode-swarm/commit/7b555e00352d3ab77e9413e80d61e88615a6de53))

## [6.86.9](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.8...v6.86.9) (2026-04-28)


### Bug Fixes

* **plugin:** migrate to v1 export shape for OpenCode plugin loader compatibility ([#675](https://github.com/zaxbysauce/opencode-swarm/issues/675)) ([#679](https://github.com/zaxbysauce/opencode-swarm/issues/679)) ([d696631](https://github.com/zaxbysauce/opencode-swarm/commit/d696631e49e77b5fd81dd3478a22b6d3e126030d))

## [6.86.8](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.7...v6.86.8) (2026-04-28)


### Bug Fixes

* **plugin:** make bundle portable to Node ESM hosts + cache refresh ([#675](https://github.com/zaxbysauce/opencode-swarm/issues/675)) ([#676](https://github.com/zaxbysauce/opencode-swarm/issues/676)) ([db9b5e2](https://github.com/zaxbysauce/opencode-swarm/commit/db9b5e2ca750f201690aa25411c663a4c8e3dddf))

## [6.86.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.6...v6.86.7) (2026-04-28)


### Bug Fixes

* **council:** close 4 council bypass paths via rename + quorum gate + quorumSize docs ([#673](https://github.com/zaxbysauce/opencode-swarm/issues/673)) ([fa4f9ff](https://github.com/zaxbysauce/opencode-swarm/commit/fa4f9ffbf140a19501d9d987e5350473c5e2d7fc))

## [6.86.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.5...v6.86.6) (2026-04-28)


### Bug Fixes

* version flag, startup noise, README, agent listing, checkpoint cleanup, and CI fixes ([#669](https://github.com/zaxbysauce/opencode-swarm/issues/669)) ([0de72a5](https://github.com/zaxbysauce/opencode-swarm/commit/0de72a532f6c640d8c67d5ad5f682f7ae0395ed2))

## [6.86.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.4...v6.86.5) (2026-04-27)


### Bug Fixes

* **mutation:** extract JSON from LLM responses containing markdown or prose preamble ([#664](https://github.com/zaxbysauce/opencode-swarm/issues/664)) ([1793cf6](https://github.com/zaxbysauce/opencode-swarm/commit/1793cf6a9f11d878e7104e83b616cc0349c9d686))

## [6.86.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.3...v6.86.4) (2026-04-27)


### Bug Fixes

* **plan:** resolve ledger corruption handling and rollback ledger bypass audit findings ([#659](https://github.com/zaxbysauce/opencode-swarm/issues/659)) ([afce191](https://github.com/zaxbysauce/opencode-swarm/commit/afce1914557bab11349a0c6b81d74d7dc676e4af))

## [6.86.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.2...v6.86.3) (2026-04-27)


### Bug Fixes

* **plan:** bridge in-memory task state to plan.json so plan.md updates ([#654](https://github.com/zaxbysauce/opencode-swarm/issues/654)) ([ad45a99](https://github.com/zaxbysauce/opencode-swarm/commit/ad45a99b8ed1ae8db7c3dd1fc9583d095be2c168))

## [6.86.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.1...v6.86.2) (2026-04-27)


### Bug Fixes

* **ci:** make Windows bun test runner resilient to process crashes ([a9abbed](https://github.com/zaxbysauce/opencode-swarm/commit/a9abbedda696b26dfdb0779986d92c6b6a145a22))
* **ci:** replace $() command substitution in run steps to pass security scan ([7aa8d8a](https://github.com/zaxbysauce/opencode-swarm/commit/7aa8d8adcd284ecf1ef3faa6daa92436fc828a92))

## [6.86.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.86.0...v6.86.1) (2026-04-27)


### Bug Fixes

* **agents:** strip designer from architect prompt when ui_review is disabled ([#651](https://github.com/zaxbysauce/opencode-swarm/issues/651)) ([3ee7242](https://github.com/zaxbysauce/opencode-swarm/commit/3ee724283e6c178e0f1fd999bf98971d989e9ff8))

## [6.86.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.85.4...v6.86.0) (2026-04-27)


### Features

* **config:** add variant field with backward-compatible auto-split ([035c4c3](https://github.com/zaxbysauce/opencode-swarm/commit/035c4c352da42adacef0474bf29cbc0028e7ef3f))

## [6.85.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.85.3...v6.85.4) (2026-04-27)


### Bug Fixes

* **knowledge:** consolidate hive promoter, add dedup to knowledge_add, fix injector budget default ([#641](https://github.com/zaxbysauce/opencode-swarm/issues/641)) ([446ac98](https://github.com/zaxbysauce/opencode-swarm/commit/446ac982f7d084fa2c56080fda1a10370942c7d2))

## [6.85.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.85.2...v6.85.3) (2026-04-26)


### Bug Fixes

* **grammar:** correct WASM grammar path for CLI bundle and fix C# grammarId ([#640](https://github.com/zaxbysauce/opencode-swarm/issues/640)) ([2d95f22](https://github.com/zaxbysauce/opencode-swarm/commit/2d95f223b2ece7c344301e57309a7aa0614fff57))

## [6.85.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.85.1...v6.85.2) (2026-04-26)


### Bug Fixes

* suppress repo-graph diagnostic messages from chat output ([#638](https://github.com/zaxbysauce/opencode-swarm/issues/638)) ([ad4c4b6](https://github.com/zaxbysauce/opencode-swarm/commit/ad4c4b6249fd86b3607e01c3f3182a6f40c16e9d))

## [6.85.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.85.0...v6.85.1) (2026-04-26)


### Bug Fixes

* **system-transform:** collapse output.system to single entry for Qwen3.6/Gemma compatibility ([#628](https://github.com/zaxbysauce/opencode-swarm/issues/628)) ([c8ad147](https://github.com/zaxbysauce/opencode-swarm/commit/c8ad147eee344368244a27c12c09f7a94cb80b6e))

## [6.85.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.84.7...v6.85.0) (2026-04-26)


### Features

* **onboarding:** improve onboarding with autonomous planning, web app example, and config auto-discovery ([#624](https://github.com/zaxbysauce/opencode-swarm/issues/624)) ([ae81b22](https://github.com/zaxbysauce/opencode-swarm/commit/ae81b22aa613e17a3e3b1bd46ddbec93f0d446df))

## [6.84.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.84.6...v6.84.7) (2026-04-26)


### Bug Fixes

* commit since tag v6.84.6 and correctly produce a 6.84.7 patch release. ([10dbe86](https://github.com/zaxbysauce/opencode-swarm/commit/10dbe86cb788b2422c17aae9e677a4154359543c))
* **guardrails:** redact opencode key variants and warn on missing .swarm gitignore ([#620](https://github.com/zaxbysauce/opencode-swarm/issues/620)) ([bb9804d](https://github.com/zaxbysauce/opencode-swarm/commit/bb9804d7c5c060882beeafd1dca7930fbd554a07))
* revert manifest to 6.84.6 so release-please calculates correct 6.84.7 ([10dbe86](https://github.com/zaxbysauce/opencode-swarm/commit/10dbe86cb788b2422c17aae9e677a4154359543c))

## [6.84.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.84.5...v6.84.6) (2026-04-26)


### Bug Fixes

* replace unavailable default models and add fallback protection ([#617](https://github.com/zaxbysauce/opencode-swarm/issues/617)) ([bbe05f0](https://github.com/zaxbysauce/opencode-swarm/commit/bbe05f0a86d27873e567de9bbdc7bc9404fe027b))

## [6.84.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.84.4...v6.84.5) (2026-04-25)


### Bug Fixes

* **repo-graph:** prevent first-initialization error on new workspaces ([#614](https://github.com/zaxbysauce/opencode-swarm/issues/614)) ([2b13a00](https://github.com/zaxbysauce/opencode-swarm/commit/2b13a00f994aa7312187c2222b7a48502da08bd5)), closes [#585](https://github.com/zaxbysauce/opencode-swarm/issues/585)

## [6.84.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.84.3...v6.84.4) (2026-04-25)


### Bug Fixes

* **council:** checkCouncilGate blocks completion when council_mode=false ([#612](https://github.com/zaxbysauce/opencode-swarm/issues/612)) ([f760956](https://github.com/zaxbysauce/opencode-swarm/commit/f7609560fd239cb2d229ec2445a769a58b2f7d04))

## [6.84.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.84.2...v6.84.3) (2026-04-25)


### Bug Fixes

* add 'diagnosis' as alias for 'diagnose' command (issue [#588](https://github.com/zaxbysauce/opencode-swarm/issues/588)) ([#610](https://github.com/zaxbysauce/opencode-swarm/issues/610)) ([8a45fd6](https://github.com/zaxbysauce/opencode-swarm/commit/8a45fd6e5394c68b5bdd516d4e1f133323b0541f))

## [6.84.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.84.1...v6.84.2) (2026-04-24)


### Bug Fixes

* **install:** clear opencode runtime plugin cache on install ([#601](https://github.com/zaxbysauce/opencode-swarm/issues/601)) ([383d155](https://github.com/zaxbysauce/opencode-swarm/commit/383d1559d6d2f6ddd4e40902b1b9f35232656ae6))

## [6.84.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.84.0...v6.84.1) (2026-04-24)


### Bug Fixes

* **guardrails:** skip transient api errors from circuit breaker while fallback available ([#599](https://github.com/zaxbysauce/opencode-swarm/issues/599)) ([bdf2c7c](https://github.com/zaxbysauce/opencode-swarm/commit/bdf2c7c38cd42987eb00f8d9c3a53cb07459a931))

## [6.84.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.83.0...v6.84.0) (2026-04-24)


### Features

* **council:** add General Council Mode and harden QA gate selection ([#590](https://github.com/zaxbysauce/opencode-swarm/issues/590)) ([4f61090](https://github.com/zaxbysauce/opencode-swarm/commit/4f61090d7cbe39c05e87819e8bdc10e6c9b0b497))

## [6.83.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.82.2...v6.83.0) (2026-04-24)


### Features

* **agents:** add get_approved_plan to critic with baseline comparison mandate ([#582](https://github.com/zaxbysauce/opencode-swarm/issues/582)) ([6ec5b70](https://github.com/zaxbysauce/opencode-swarm/commit/6ec5b704488226f81004ceefc13d56c74008ae98))

## [6.82.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.82.1...v6.82.2) (2026-04-24)


### Bug Fixes

* **swarm-dirs:** prevent .swarm directories from being created in project sub-folders ([#577](https://github.com/zaxbysauce/opencode-swarm/issues/577)) ([#579](https://github.com/zaxbysauce/opencode-swarm/issues/579)) ([e8f0f88](https://github.com/zaxbysauce/opencode-swarm/commit/e8f0f88edbf9fca54a58fa410a7a006009f79a41))

## [6.82.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.82.0...v6.82.1) (2026-04-23)


### Bug Fixes

* **architect:** remove stale plan.md structural-write permission ([#574](https://github.com/zaxbysauce/opencode-swarm/issues/574)) ([#576](https://github.com/zaxbysauce/opencode-swarm/issues/576)) ([974070c](https://github.com/zaxbysauce/opencode-swarm/commit/974070ce295e3fc4e33bb4e3f4a108948bf79c97))

## [6.82.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.81.1...v6.82.0) (2026-04-23)


### Features

* **mutation-gate:** add mutation-testing-backed test quality gate ([#569](https://github.com/zaxbysauce/opencode-swarm/issues/569)) ([3e5059d](https://github.com/zaxbysauce/opencode-swarm/commit/3e5059d105ad74ccf21c5ab106d8349135763625))

## [Unreleased]

### Features

* **mutation:** add LLM-driven mutation patch generator (`src/mutation/generator.ts`) — generates 5–10 patches per function across 6 mutation types (off-by-one, null substitution, operator swap, guard removal, branch swap, side-effect deletion) using an ephemeral LLM session; gracefully returns `[]` on any failure

### Architecture

* **qa-gate-profile:** add `mutation_test: boolean` to `QaGates` interface (`src/db/qa-gate-profile.ts`); default `false` (opt-in per project); listed alongside the other 7 gates in `DEFAULT_QA_GATES`; consumed by Gate 4 enforcement in `phase_complete`
* **tools:** add two architect-only tools for mutation-testing-backed QA gates:
  - `generate_mutants` (`src/tools/generate-mutants.ts`) — accepts `files: string[]`, calls `generateMutants()` with ToolContext, returns patches for direct consumption by the `mutation_test` tool; emits `SKIP` verdict on LLM failure rather than throwing
  - `write_mutation_evidence` (`src/tools/write-mutation-evidence.ts`) — writes phase-close mutation gate results atomically to `.swarm/evidence/{phase}/mutation-gate.json`; accepts verdict (PASS/WARN/FAIL/SKIP), kill rate metrics, and optional survived mutant details; normalised uppercase-to-lowercase before persisting
* **evidence:** add `mutation-gate` evidence type — phase-level artifact containing verdict, killRate, adjustedKillRate, summary, and survivedMutants; read by the `mutation_test` phase gate (Gate 4) in `phase_complete`
* **phase-complete:** add Gate 4 mutation gate enforcement — reads `.swarm/evidence/{phase}/mutation-gate.json` when `mutation_test` is enabled in the QA gate profile; `fail` verdict blocks `phase_complete`; `warn` verdict allows advancement with a warning; `pass`/`skip` allow advancement; automatically bypassed in turbo mode alongside Gates 1–3

## [6.81.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.81.0...v6.81.1) (2026-04-23)


### Bug Fixes

* **cli:** prevent install() from firing when cli/index is imported by tests ([#572](https://github.com/zaxbysauce/opencode-swarm/issues/572)) ([10d0721](https://github.com/zaxbysauce/opencode-swarm/commit/10d07215ab59d519082c8bce6c7467a99eed0cb8))

## [6.81.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.80.2...v6.81.0) (2026-04-22)


### Features

* **prm:** Implement Process Reward Model for live trajectory course-correction ([#562](https://github.com/zaxbysauce/opencode-swarm/issues/562)) ([544634e](https://github.com/zaxbysauce/opencode-swarm/commit/544634e9105d08ee58e7880a31c8ec595f6eabf0))

## [6.80.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.80.1...v6.80.2) (2026-04-22)


### Bug Fixes

* **spiral-detection:** eliminate repeated checkpoint: spiral-unknown-xxxx commits (issue [#564](https://github.com/zaxbysauce/opencode-swarm/issues/564)) ([#565](https://github.com/zaxbysauce/opencode-swarm/issues/565)) ([791da0c](https://github.com/zaxbysauce/opencode-swarm/commit/791da0c748948f89eccf6e9f901945d7b6533867))

## [6.80.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.80.0...v6.80.1) (2026-04-22)


### Bug Fixes

* **guardrails:** exempt opencode native agents from swarm guardrails (issue [#559](https://github.com/zaxbysauce/opencode-swarm/issues/559)) ([#561](https://github.com/zaxbysauce/opencode-swarm/issues/561)) ([d5adf41](https://github.com/zaxbysauce/opencode-swarm/commit/d5adf41e81afcac4af1fa9b7c3b5d5e985d441d0))

## [6.80.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.79.0...v6.80.0) (2026-04-20)


### Features

* **diff:** AST semantic diff summary pipeline with remediation fixes ([#557](https://github.com/zaxbysauce/opencode-swarm/issues/557)) ([c740998](https://github.com/zaxbysauce/opencode-swarm/commit/c7409987707de48759a57b9cb46edc9560cc31b6))

## [Unreleased]

### Features

* **lang/registry:** expand language coverage from 6 to 20 (java, c, cpp, csharp, ruby, swift, kotlin, dart, css, bash, powershell, ini, regex, tsx); TypeScript split to .ts-only with separate TSX entry; commentNodes verified against tree-sitter grammars ([#PH2](https://github.com/zaxbysauce/opencode-swarm/issues/PH2))
* **diff/ast-diff:** add 13 tree-sitter query patterns for java, c, cpp, csharp, ruby, php, swift, kotlin, dart, css, bash, powershell, tsx; expand extractSignature() with lookup table for 15 languages; add rename detection to compareSymbols() with conservative thresholds; add 'renamed' change type and renamedFrom field to ASTChange
* **diff/semantic-classifier:** add 'renamed' to ClassifiedChange.changeType union; add renamedFrom field; guard renamed function classification as Critical
* **diff/semantic-classifier:** add optional `consumersCount` field to `ClassifiedChange` — blast radius indicator (number of files importing the changed file); `classifyChanges()` now accepts optional `fileConsumers?: Record<string, number>` parameter; field only set when file key exists in the map
* **diff/summary-generator:** `generateSummaryMarkdown()` renders consumers count inline with singular/plural grammar: "(N consumers)" or "(1 consumer)"
* **hooks/semantic-diff-injection (NEW):** `buildSemanticDiffBlock(directory, changedFiles, maxFiles=10)` — end-to-end pipeline: computes AST diffs for changed files, builds `fileConsumers` from repo graph, classifies changes with `consumersCount`, generates markdown summary; fully error-resilient (never throws, returns `null` on any failure); uses `cat-file -e` to check for untracked files; relativizes absolute paths for graph lookup
* **hooks/system-enhancer:** injects `buildSemanticDiffBlock` output into reviewer context (after blast radius in reviewer section); derived from `reviewerSession?.declaredCoderScope`; capped at 10 files; silent failure (no errors emitted)
* **agents/reviewer:** added "## SEMANTIC DIFF SUMMARY — INTERPRETATION" section to reviewer prompt: risk-based priority ranking (Critical → High → Medium → Low), blast radius interpretation ("(N consumers)" indicator), guard function vigilance guidance (GUARD_REMOVED escalation), and explicit DO NOT guidance to prevent over-reliance on the summary

### Bug Fixes

* **diff/ast-diff:** fix rename detection preventing false DELETED+NEW pairs when functions are renamed with matching signatures; guard function renames classified as Critical (not hidden as Medium refactor)

## [6.79.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.78.0...v6.79.0) (2026-04-20)


### Features

* **state:** rehydrate council verdicts from disk evidence on session restart ([#554](https://github.com/zaxbysauce/opencode-swarm/issues/554)) ([9948f11](https://github.com/zaxbysauce/opencode-swarm/commit/9948f116d39434780efeeb7fd8314c222facf6d4))

## [6.78.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.77.0...v6.78.0) (2026-04-19)


### Features

* **parallelization:** mark pr 3 release as v6.78.0 ([#552](https://github.com/zaxbysauce/opencode-swarm/issues/552)) ([69c6450](https://github.com/zaxbysauce/opencode-swarm/commit/69c64508c02e6ae3466e415f4205511b868376bb))
* **parallelization:** pr 3 — lockable execution_profile, ledger events, and fail-closed enforcement ([#550](https://github.com/zaxbysauce/opencode-swarm/issues/550)) ([2f02e47](https://github.com/zaxbysauce/opencode-swarm/commit/2f02e47a2a1379b35b19785566fa2006367ae675))

## [6.77.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.76.0...v6.77.0) (2026-04-19)


### Features

* **parallelization:** pr 2 — stage b order-independent barrier and bounded concurrency ([#548](https://github.com/zaxbysauce/opencode-swarm/issues/548)) ([2f2fd48](https://github.com/zaxbysauce/opencode-swarm/commit/2f2fd486e4c8fee3998963ef9ce62d854856dbd2))
* **parallelization:** pr 3 — lockable execution_profile, ledger events, and fail-closed enforcement ([#550](https://github.com/zaxbysauce/opencode-swarm/issues/550)) ([2f02e47](https://github.com/zaxbysauce/opencode-swarm/commit/2f02e47a2a1379b35b19785566fa2006367ae675))

## [6.76.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.75.0...v6.76.0) (2026-04-19)


### Features

* **test-runner:** widen convention test resolution and add explicit targeting limits ([#546](https://github.com/zaxbysauce/opencode-swarm/issues/546)) ([7718053](https://github.com/zaxbysauce/opencode-swarm/commit/7718053ff76f18ab309f11c78ca6ab1d1cbe0955))

## [6.75.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.74.1...v6.75.0) (2026-04-18)


### Features

* **parallel:** pr 1 — dark foundation for stacked parallelization ([#540](https://github.com/zaxbysauce/opencode-swarm/issues/540)) ([8fc1cdb](https://github.com/zaxbysauce/opencode-swarm/commit/8fc1cdbaabbc03677d199521049f0428bd326fcc))

## [6.74.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.74.0...v6.74.1) (2026-04-18)


### Bug Fixes

* **repo-graph:** drop import specifiers with control chars to prevent graph build failure ([#538](https://github.com/zaxbysauce/opencode-swarm/issues/538)) ([d6c7ea5](https://github.com/zaxbysauce/opencode-swarm/commit/d6c7ea5adecdc1957843083c7a1c72d8ae05ff95))

## [6.74.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.73.1...v6.74.0) (2026-04-18)


### Features

* **sast:** phase-scoped baseline diffing so only new findings fail ([#535](https://github.com/zaxbysauce/opencode-swarm/issues/535)) ([145b736](https://github.com/zaxbysauce/opencode-swarm/commit/145b73670d5b60725900ef80456859544b47f0db))

## [6.73.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.73.0...v6.73.1) (2026-04-18)


### Bug Fixes

* update_task_status silently fails to downgrade completed tasks; add reset_statuses to save_plan ([#533](https://github.com/zaxbysauce/opencode-swarm/issues/533)) ([3657f30](https://github.com/zaxbysauce/opencode-swarm/commit/3657f3045827b4d9b156fe76929e0c575e5c6e67))

## [6.73.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.72.1...v6.73.0) (2026-04-17)


### Features

* **architect:** add critic_hallucination_verifier and phase_complete Gate 3 enforcement for hallucination_guard QA gate ([#531](https://github.com/zaxbysauce/opencode-swarm/issues/531)) ([109a7b0](https://github.com/zaxbysauce/opencode-swarm/commit/109a7b09afb7bb7c5229c31b78bdce486c6ed327))

## [6.72.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.72.0...v6.72.1) (2026-04-17)


### Bug Fixes

* **architect:** add declare_scope reminders at every coder delegation site ([#526](https://github.com/zaxbysauce/opencode-swarm/issues/526)) ([0e71cf0](https://github.com/zaxbysauce/opencode-swarm/commit/0e71cf0ea8bc0f9be71495aecfe91ba368097008))
* **delegation-gate, architect, state:** resolve three wiring gaps in council mode ([#487](https://github.com/zaxbysauce/opencode-swarm/issues/487)) ([#530](https://github.com/zaxbysauce/opencode-swarm/issues/530)) ([54cd413](https://github.com/zaxbysauce/opencode-swarm/commit/54cd4133b3602693284f314d666996c57622098e))

## [6.72.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.71.1...v6.72.0) (2026-04-17)


### Features

* **knowledge:** add N-phase TTL decay and TODO stale-entry sweep ([#524](https://github.com/zaxbysauce/opencode-swarm/issues/524)) ([b89f875](https://github.com/zaxbysauce/opencode-swarm/commit/b89f875fdea504cb34880fe0f03479f431782d50))

## [6.71.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.71.0...v6.71.1) (2026-04-16)


### Bug Fixes

* **scope:** persist declared scope across process boundaries ([#521](https://github.com/zaxbysauce/opencode-swarm/issues/521)) ([dc61b64](https://github.com/zaxbysauce/opencode-swarm/commit/dc61b64e62248df8a8ababa28658505213b71ce7))

## [6.71.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.70.0...v6.71.0) (2026-04-16)


### Features

* **security:** interpreter gating + redacted shell audit log ([#503](https://github.com/zaxbysauce/opencode-swarm/issues/503)) ([ece213b](https://github.com/zaxbysauce/opencode-swarm/commit/ece213bfffdbf9091ffb34377b509d0d5a06a518))

## [6.70.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.69.0...v6.70.0) (2026-04-16)


### Features

* **guardrails:** transparent write authority + lstat symlink guard + universal deny prefixes ([#501](https://github.com/zaxbysauce/opencode-swarm/issues/501)) ([c884a33](https://github.com/zaxbysauce/opencode-swarm/commit/c884a330ce8434859daabb6133d7a3737e024178))

## [6.69.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.68.1...v6.69.0) (2026-04-16)


### Features

* **security:** cross-platform destructive command guardrails ([#499](https://github.com/zaxbysauce/opencode-swarm/issues/499)) ([68289bf](https://github.com/zaxbysauce/opencode-swarm/commit/68289bf283e726165c4ebf542b3d6593a092f64a))

## [6.68.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.68.0...v6.68.1) (2026-04-15)


### Bug Fixes

* **mutation,tools,commands:** resolve council audit findings — equivalence detection, command templates, kill rate fix, validation hardening ([#497](https://github.com/zaxbysauce/opencode-swarm/issues/497)) ([e3c61da](https://github.com/zaxbysauce/opencode-swarm/commit/e3c61da2269151e1231e92c28496bf18f82d79ca))

## [6.68.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.67.1...v6.68.0) (2026-04-13)


### Features

* **swarm:** add SQLite constraint store, QA gate profiles, and MODE: BRAINSTORM ([#485](https://github.com/zaxbysauce/opencode-swarm/issues/485)) ([12185c8](https://github.com/zaxbysauce/opencode-swarm/commit/12185c8e718c2e8c38a58083f31ee7c581655463))

## [6.67.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.67.0...v6.67.1) (2026-04-13)


### Bug Fixes

* **plugin-council:** register council tools and harden same-class silent-failure paths ([#483](https://github.com/zaxbysauce/opencode-swarm/issues/483)) ([cf2fca7](https://github.com/zaxbysauce/opencode-swarm/commit/cf2fca75b8f1a22346ddb96d90ff4473e1f93e2c))

## [6.67.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.66.0...v6.67.0) (2026-04-13)


### Features

* **council:** harden evidence writer and add round-history audit logging ([#481](https://github.com/zaxbysauce/opencode-swarm/issues/481)) ([f65ff7a](https://github.com/zaxbysauce/opencode-swarm/commit/f65ff7a95b24ee91c10e1fb9283333a0a54fb412)), closes [#478](https://github.com/zaxbysauce/opencode-swarm/issues/478)

## [6.66.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.65.0...v6.66.0) (2026-04-13)


### Features

* **council:** add Work Complete Council verification gate (convene_council tool) ([#477](https://github.com/zaxbysauce/opencode-swarm/issues/477)) ([62faff3](https://github.com/zaxbysauce/opencode-swarm/commit/62faff3e5e8f132b3200b6275480621a64729145))

## [6.65.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.64.0...v6.65.0) (2026-04-13)


### Features

* **repo-graph:** add workspace dependency graph with hook wiring and hardening ([#475](https://github.com/zaxbysauce/opencode-swarm/issues/475)) ([14bfefe](https://github.com/zaxbysauce/opencode-swarm/commit/14bfefe5649d15071c203215cffc90c1ad58d29b))

## [6.64.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.63.0...v6.64.0) (2026-04-12)


### Features

* **graph:** repo map / code graph for structural awareness ([#469](https://github.com/zaxbysauce/opencode-swarm/issues/469)) ([c17e0d5](https://github.com/zaxbysauce/opencode-swarm/commit/c17e0d515e109ab5cb4b429a2459bdcdbe617434))

## [6.63.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.62.0...v6.63.0) (2026-04-11)


### Features

* **plan:** wire crash-safe ledger, typed concurrency errors, and task-id validator consolidation ([#467](https://github.com/zaxbysauce/opencode-swarm/issues/467)) ([e9a96eb](https://github.com/zaxbysauce/opencode-swarm/commit/e9a96eb9eaf1972c9be8ed1ec30b08252502a13a))

## [6.62.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.61.0...v6.62.0) (2026-04-11)


### Features

* **critic:** expose loadLastApprovedPlan as get_approved_plan tool for drift comparison ([#458](https://github.com/zaxbysauce/opencode-swarm/issues/458)) ([68402ab](https://github.com/zaxbysauce/opencode-swarm/commit/68402ab1da38b556b45108f1041342fbe4fa779a))

## [6.61.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.60.1...v6.61.0) (2026-04-11)


### Features

* **registry:** add command documentation discoverability with structured metadata ([#455](https://github.com/zaxbysauce/opencode-swarm/issues/455)) ([9c2cb2f](https://github.com/zaxbysauce/opencode-swarm/commit/9c2cb2fe7bb2b6deceb575867218e8bebeb93570))

## [6.60.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.60.0...v6.60.1) (2026-04-10)


### Bug Fixes

* **guardrails:** resolve 6 non-blocking gaps from post-merge review ([#453](https://github.com/zaxbysauce/opencode-swarm/issues/453)) ([b201954](https://github.com/zaxbysauce/opencode-swarm/commit/b201954a58c93bb89dfdee252958403b3a9dcd92))

## [6.60.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.59.0...v6.60.0) (2026-04-09)


### Features

* add ci-fixer agent for staged CI failure remediation ([5eed865](https://github.com/zaxbysauce/opencode-swarm/commit/5eed865cc013d2d5d7a64f9083fc510086128272))

## [6.59.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.58.0...v6.59.0) (2026-04-09)


### Features

* **agents:** add state-of-the-art PR review agent ([6107ce1](https://github.com/zaxbysauce/opencode-swarm/commit/6107ce100d0493ff01a49ab80b3cd0d075f4fdf4))
* **explorer:** complete role hardening and fix 15 stale test failures ([5b87ee3](https://github.com/zaxbysauce/opencode-swarm/commit/5b87ee35ca6839774b349649a26eb437b6551360))
* **explorer:** complete role hardening and fix 15 stale test failures ([#447](https://github.com/zaxbysauce/opencode-swarm/issues/447)) ([1dc73a3](https://github.com/zaxbysauce/opencode-swarm/commit/1dc73a31174c5fb2fd6e0a1236ca547d0d2ecce6))


### Bug Fixes

* **close,plan:** harden Step 4b recovery and close-time ledger cleanup ([#446](https://github.com/zaxbysauce/opencode-swarm/issues/446)) ([721fe1a](https://github.com/zaxbysauce/opencode-swarm/commit/721fe1a50aa940a5f6b3c043db9e20dd21e8b673))

## [6.58.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.57.0...v6.58.0) (2026-04-08)


### Features

* **architect:** add structured spec format with RFC 2119 keywords and requirement coverage tracking ([#440](https://github.com/zaxbysauce/opencode-swarm/issues/440)) ([8f821a6](https://github.com/zaxbysauce/opencode-swarm/commit/8f821a6e9546a0be677456107a9b9a46ae49e688))

## [6.57.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.56.0...v6.57.0) (2026-04-08)


### Features

* **authority:** add glob pattern support and enhanced file authority rules ([#437](https://github.com/zaxbysauce/opencode-swarm/issues/437)) ([312d64a](https://github.com/zaxbysauce/opencode-swarm/commit/312d64a26610ad75d2da82f39a1b6c0f5edd6803))

## [6.56.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.55.0...v6.56.0) (2026-04-08)


### Features

* **reliability:** implement [#401](https://github.com/zaxbysauce/opencode-swarm/issues/401) reliability backlog + [#398](https://github.com/zaxbysauce/opencode-swarm/issues/398) environment profiling ([#435](https://github.com/zaxbysauce/opencode-swarm/issues/435)) ([2dc8bf2](https://github.com/zaxbysauce/opencode-swarm/commit/2dc8bf2ead9f73ccd98927294e2e28eaf8c1faf2))

## [6.55.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.54.0...v6.55.0) (2026-04-08)


### Features

* **conflict-resolution:** add conflict resolution mechanisms (Issue [#414](https://github.com/zaxbysauce/opencode-swarm/issues/414)) ([#433](https://github.com/zaxbysauce/opencode-swarm/issues/433)) ([c5759bd](https://github.com/zaxbysauce/opencode-swarm/commit/c5759bdb399f6a7f902fa30b40debac8c469fa38))

## [6.54.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.53.7...v6.54.0) (2026-04-07)


### Features

* **php:** content-based Larastan detection in getLaravelCommandOverlay ([#431](https://github.com/zaxbysauce/opencode-swarm/issues/431)) ([10f6b9b](https://github.com/zaxbysauce/opencode-swarm/commit/10f6b9b251229b42c89740032fdbc52e3bb7e312))

## [6.53.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.53.6...v6.53.7) (2026-04-07)


### Bug Fixes

* **security:** strip invisible unicode format chars before dangerous command pattern matching ([#429](https://github.com/zaxbysauce/opencode-swarm/issues/429)) ([70cb47c](https://github.com/zaxbysauce/opencode-swarm/commit/70cb47c7ca0e7682a74de216fa1f3da2aec00fdf))

## [6.53.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.53.5...v6.53.6) (2026-04-07)


### Bug Fixes

* **curator:** guard null knowledge config ([#425](https://github.com/zaxbysauce/opencode-swarm/issues/425)) ([1abb0bf](https://github.com/zaxbysauce/opencode-swarm/commit/1abb0bf3ba3466420664bc2cf00d8b326c63dbdc))

## [6.53.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.53.4...v6.53.5) (2026-04-07)


### Bug Fixes

* resolve four verified defects in swarm plugin commands ([#423](https://github.com/zaxbysauce/opencode-swarm/issues/423)) ([5cb73f1](https://github.com/zaxbysauce/opencode-swarm/commit/5cb73f18fab5b0506b210414b2abd7b68dc4b1a2))

## [6.53.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.53.3...v6.53.4) (2026-04-07)


### Bug Fixes

* **plan:** preserve ledger during identity change ([#421](https://github.com/zaxbysauce/opencode-swarm/issues/421)) ([d4a3a75](https://github.com/zaxbysauce/opencode-swarm/commit/d4a3a75c752d2589d1cfc783417a68d2644e7d2d))

## [6.53.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.53.2...v6.53.3) (2026-04-06)


### Bug Fixes

* **commands:** add config-doctor and evidence-summary shortcut aliases, fix tests and lint ([#419](https://github.com/zaxbysauce/opencode-swarm/issues/419)) ([377ed19](https://github.com/zaxbysauce/opencode-swarm/commit/377ed198850670bc87e654c89e48ffce882d552f))

## [6.53.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.53.1...v6.53.2) (2026-04-06)


### Bug Fixes

* **build:** rebuild dist files to include full-auto command registration ([735add6](https://github.com/zaxbysauce/opencode-swarm/commit/735add6c452fc918710873cacf9b813023b44fd2))

## [6.53.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.53.0...v6.53.1) (2026-04-06)


### Bug Fixes

* **ci:** add timeout, bun cache, and skip tsc in publish-npm job ([9440aa1](https://github.com/zaxbysauce/opencode-swarm/commit/9440aa1f899c4cf1b99ddb28063435d6250dd03d))

## [6.53.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.52.0...v6.53.0) (2026-04-06)


### Features

* **full-auto:** add /swarm full-auto per-session toggle command and fix TUI registration ([#415](https://github.com/zaxbysauce/opencode-swarm/issues/415)) ([160fbe0](https://github.com/zaxbysauce/opencode-swarm/commit/160fbe0b2e359341423bf6636756b7e93e37ccc6))

## [6.52.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.51.0...v6.52.0) (2026-04-06)


### Features

* add /swarm full-auto per-session toggle command ([#412](https://github.com/zaxbysauce/opencode-swarm/issues/412)) ([98422a7](https://github.com/zaxbysauce/opencode-swarm/commit/98422a7b91a2535791f18eb99158bc6256895e45))

## [6.51.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.50.0...v6.51.0) (2026-04-06)


### Features

* add full-auto mode for autonomous swarm operation ([#410](https://github.com/zaxbysauce/opencode-swarm/issues/410)) ([0500ece](https://github.com/zaxbysauce/opencode-swarm/commit/0500ecea4c5b12726ed522cf23fdf325937f9356))

## [6.50.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.49.0...v6.50.0) (2026-04-05)


### Features

* knowledge system + plan sync overhaul ([#408](https://github.com/zaxbysauce/opencode-swarm/issues/408)) ([9b860bb](https://github.com/zaxbysauce/opencode-swarm/commit/9b860bb7f58e0faa219917b1e93979ba7b9be2d0))

## [6.49.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.48.0...v6.49.0) (2026-04-05)


### Features

* **php:** add PHP first-class support and Laravel baseline detection ([#405](https://github.com/zaxbysauce/opencode-swarm/issues/405)) ([e7fc761](https://github.com/zaxbysauce/opencode-swarm/commit/e7fc761d54f9d3c4b6870d5c67cbfc93a827c051))

## [6.48.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.47.2...v6.48.0) (2026-04-04)


### Features

* **tools:** tool audit, regression sweep fixes, concurrent write safety, and doctor expansion ([#399](https://github.com/zaxbysauce/opencode-swarm/issues/399)) ([ac90de7](https://github.com/zaxbysauce/opencode-swarm/commit/ac90de7afeb451574e462a13675d0ea990bba08f))


## [Unreleased]

### Features

* **php:** PHP profile extended with complete command surface: Composer install/build, PHPUnit + Pest detection (Pest at priority 1), PHPStan static analysis (phpstan.neon priority 1, phpstan.neon.dist priority 2), Pint/PHP-CS-Fixer lint (Pint priority 3, PHP-CS-Fixer priority 4)
* **php:** PHP package manager (Composer) is now a first-class build ecosystem detected by the swarm (`composer.lock` detection, `php-composer` ecosystem entry in discovery)
* **php:** `composer audit --locked --format=json` wired through the `pkg_audit` tool pipeline with structured JSON output and correct exit-code semantics (0=clean, 1=vulnerabilities, 2=abandoned packages only)
* **laravel:** add deterministic Laravel framework detection via `src/lang/framework-detector.ts` � multi-signal logic requires 2-of-3 signals (artisan file, laravel/framework dep, config/app.php)
* **laravel:** `getLaravelCommandOverlay()` returns `php artisan test`, Pint/PHP-CS-Fixer lint, PHPStan static analysis, and `composer audit --locked --format=json` when Laravel is detected
* **laravel:** three new Laravel-specific SAST rules in `src/sast/rules/php.ts`: `sast/php-laravel-sql-injection` (high), `sast/php-laravel-mass-assignment` (medium), `sast/php-laravel-destructive-migration` (medium)
* **laravel:** `.blade.php` files explicitly included in `placeholder_scan` and `todo_extract` SUPPORTED_EXTENSIONS
* **laravel:** `test_engineer` agents now receive Laravel-specific test guidance via `buildLanguageTestConstraints()` (feature vs unit tests, Pest/PHPUnit coexistence, `.env.testing`)
* **ci:** add dedicated `php-validation` job to CI pipeline (`.github/workflows/ci.yml`) � runs on every push via `shivammathur/setup-php` action with PHP 8.2 and Composer, validates PHP/Laravel command-selection behavior before smoke tests run
* **ci:** `smoke` job in CI now depends on `php-validation` � PHP validation is a required predecessor gate blocking the smoke test run
* **tests:** add `tests/integration/php-command-selection.test.ts` with 20 fixture-driven integration tests covering command selection for PHPUnit-only, Pest-only, and mixed Pest/PHPUnit project configurations
* **php:** PHP profile `testConstraints` in `src/lang/profiles.ts` extended from 5 to 8 entries � added `.env.testing` coverage, `php artisan config:clear` guidance, and parallel database worker test guidance for Laravel projects
* **doctor:** add `/swarm doctor tools` subcommand with three checks: (1) tool registration coherence � every TOOL_NAMES entry has a key in the plugin's tool: {} block in src/index.ts, (2) AGENT_TOOL_MAP alignment � tools assigned to agents are registered in the plugin, (3) Class 3 binary readiness � external lint binaries (ruff, cargo, golangci-lint, mvn, gradle, dotnet, swift, swiftlint, dart, flutter, eslint) available on PATH
* **explorer:** Phase 2 hardening — explorer is now strictly factual/observational
  - Added `COMPLEXITY INDICATORS` (cyclomatic complexity, deep nesting, large files, inheritance/type hierarchies), `OBSERVED CHANGES` (what changed in referenced files), `CONSUMERS_AFFECTED` (integration impact), `RELEVANT CONSTRAINTS` (architectural patterns, conventions), and `FOLLOW-UP CANDIDATE AREAS` (observable conditions for later review)
  - Renamed `RISKS` → `COMPLEXITY INDICATORS` and `RUNTIME/BEHAVIORAL CONCERNS`
  - Removed judgmental language: `VERDICT`, `REVIEW NEEDED`, `MIGRATION_NEEDED`, `dead`, `missing` labels
  - `VERDICT` → `COMPATIBILITY SIGNALS` (COMPATIBLE/INCOMPATIBLE/UNCERTAIN); `MIGRATION_NEEDED` → `MIGRATION_SURFACE`
  - Curator prompts recast: `KNOWLEDGE_UPDATES` → `OBSERVATIONS`; all directive language replaced with observational language
  - Added concrete examples to all OUTPUT FORMAT sections
  - `createExplorerAgent` description updated to reflect broader scope (identifies areas where specialized domain knowledge may be beneficial)
* **concurrency:** add file locking for concurrent write safety
  - `update_task_status` acquires a **hard lock** on `plan.json` before writing — lock losers return `success: false` with `recovery_guidance: "retry"` and the write is blocked
  - `phase_complete` acquires an **advisory lock** on `events.jsonl` before appending — if the lock is unavailable, a warning is added and the write proceeds unconditionally (duplicate concurrent appends are possible but do not corrupt the append-only log)
  - Lock implementation uses `proper-lockfile` with `retries: 0` (fail-fast)

### Tests

* **tests:** add 14 tests in `tests/unit/config/schema.test.ts` covering `full_auto` config schema validation (defaults, invalid `escalation_mode`, out-of-range `max_interactions_per_phase`, partial overrides, and snapshot)
* **tests:** add 4 tests in `tests/unit/agents/critic.test.ts` covering `createCriticAutonomousOversightAgent` (creation, model fallbacks, autonomous mode activation)
* **tests:** add `tests/unit/hooks/full-auto-intercept.test.ts` with 32 unit tests covering intercept detection logic for the full-auto mode hook
* **tests:** add `tests/unit/hooks/full-auto-intercept.adversarial.test.ts` with 38 adversarial tests covering edge cases, concurrent execution, and error paths in full-auto intercept detection
* **tests:** add `tests/integration/full-auto-mode.test.ts` with 15 integration tests covering end-to-end full-auto mode scenarios
* **tests:** fix pre-existing snapshot test in `tests/unit/config/schema.test.ts` to include `full_auto` defaults

### Documentation

* **docs:** add [v6.49.0 release notes](docs/releases/v6.49.0.md) with PHP first-class support scope, Laravel baseline command/tool/scanner inventory, and explicit deferral list
* **docs:** add [PHP/Laravel practical guide](docs/php-laravel.md) covering generic Composer project detection, Laravel detection and command override, Pest/PHPUnit coexistence, Composer audit output, and Blade/Eloquent SAST coverage summary

## [6.47.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.47.1...v6.47.2) (2026-04-04)


### Bug Fixes

* **curator:** add validation gate to new-entry loop and strict entry_id in curator_analyze ([#390](https://github.com/zaxbysauce/opencode-swarm/issues/390)) ([f636d68](https://github.com/zaxbysauce/opencode-swarm/commit/f636d68e7007350e3dd85777a2638f69e93264c8))

## [6.47.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.47.0...v6.47.1) (2026-04-03)


### Bug Fixes

* **plan:** resolve PlanSyncWorker aggressive revert and ledger identity bugs ([#388](https://github.com/zaxbysauce/opencode-swarm/issues/388)) ([d1772ef](https://github.com/zaxbysauce/opencode-swarm/commit/d1772ef21d7f24701ff7ac4ac911a1547174b63c))

## [6.47.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.46.0...v6.47.0) (2026-04-03)


### Features

* **close:** align /swarm close with full session close-out workflow ([73bba56](https://github.com/zaxbysauce/opencode-swarm/commit/73bba5658626123fb9245c82726202e196a277c7))
* **close:** align /swarm close with full session close-out workflow ([#387](https://github.com/zaxbysauce/opencode-swarm/issues/387)) ([509b9be](https://github.com/zaxbysauce/opencode-swarm/commit/509b9bebd921dac0619cf2bbea9111a928c81bde))

## [6.46.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.45.1...v6.46.0) (2026-04-03)


### Features

* **authority:** add configurable per-agent file write authority rules ([#378](https://github.com/zaxbysauce/opencode-swarm/issues/378)) ([070fd44](https://github.com/zaxbysauce/opencode-swarm/commit/070fd44013ad47b554de8f85ed925689784b5564))

## [6.45.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.45.0...v6.45.1) (2026-04-02)


### Bug Fixes

* **curator:** fix LLM hallucinated entry_id causing silent data loss ([#379](https://github.com/zaxbysauce/opencode-swarm/issues/379)) ([aaf7166](https://github.com/zaxbysauce/opencode-swarm/commit/aaf71668d6fc3a899800679055bef1ea1a07e2e5))

## [6.45.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.44.3...v6.45.0) (2026-04-02)


### Features

* **swarm:** add search, suggest_patch, batch_symbols tools and test drift detection ([#376](https://github.com/zaxbysauce/opencode-swarm/issues/376)) ([c611044](https://github.com/zaxbysauce/opencode-swarm/commit/c61104429b1ec37bbf3cebf597eae21ea5d25791))

## [6.44.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.44.2...v6.44.3) (2026-04-02)


### Bug Fixes

* **tests:** resolve CI test failures on macOS, ubuntu, and Windows ([#374](https://github.com/zaxbysauce/opencode-swarm/issues/374)) ([5300213](https://github.com/zaxbysauce/opencode-swarm/commit/5300213a5905f1f19cbc49bbdf12245c040d78ee))

## [6.44.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.44.1...v6.44.2) (2026-04-02)


### Bug Fixes

* **ci:** remove continue-on-error and resolve 50+ pre-existing test failures ([#372](https://github.com/zaxbysauce/opencode-swarm/issues/372)) ([9ced9e6](https://github.com/zaxbysauce/opencode-swarm/commit/9ced9e6a6d7d9d10431627cd83887eacc4ed2fe0))

## [6.44.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.44.0...v6.44.1) (2026-04-01)


### Bug Fixes

* **ci:** resolve 22 integration test failures and add per-file subprocess isolation ([#370](https://github.com/zaxbysauce/opencode-swarm/issues/370)) ([aefd95f](https://github.com/zaxbysauce/opencode-swarm/commit/aefd95f2d4ce9100f361892fabea69ec4512ff34))

## [6.44.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.43.2...v6.44.0) (2026-04-01)


### Features

* **plan:** add durable ledger, capability source-of-truth, and verification hardening ([#368](https://github.com/zaxbysauce/opencode-swarm/issues/368)) ([806c9d2](https://github.com/zaxbysauce/opencode-swarm/commit/806c9d275914d3ca888af1779a46d55f4d5acba4))

## [6.43.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.43.1...v6.43.2) (2026-04-01)


### Bug Fixes

* **curator:** prevent re-trigger loop, session leak, and task counting bug ([#366](https://github.com/zaxbysauce/opencode-swarm/issues/366)) ([871c657](https://github.com/zaxbysauce/opencode-swarm/commit/871c65761c32d860bfe3e4476c665da38cc223d8))

## [6.43.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.43.0...v6.43.1) (2026-04-01)


### Bug Fixes

* **curator:** resolve model via explorer agent, not own DEFAULT_MODELS entry ([#363](https://github.com/zaxbysauce/opencode-swarm/issues/363)) ([7c5b66c](https://github.com/zaxbysauce/opencode-swarm/commit/7c5b66ce792dc8ee95f645b1240b830678e17235))

## [6.43.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.42.1...v6.43.0) (2026-04-01)


### Features

* **curator:** register curator as named swarm agent pair (fixes TUI crash) ([#360](https://github.com/zaxbysauce/opencode-swarm/issues/360)) ([6a5a5e0](https://github.com/zaxbysauce/opencode-swarm/commit/6a5a5e0b2a73174c2361816a3fefb4df4f404aef))

## [6.42.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.42.0...v6.42.1) (2026-03-31)


### Bug Fixes

* **curator:** remove agent field from ephemeral session prompt to prevent crash ([#358](https://github.com/zaxbysauce/opencode-swarm/issues/358)) ([9899978](https://github.com/zaxbysauce/opencode-swarm/commit/9899978207b777168c0541ed20a035cea6e71915))

## [6.42.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.41.4...v6.42.0) (2026-03-31)


### Features

* **curator:** wire llm delegation to explorer-as-curator agent ([#356](https://github.com/zaxbysauce/opencode-swarm/issues/356)) ([5f42c85](https://github.com/zaxbysauce/opencode-swarm/commit/5f42c853b82d8187cfdd160da4d4660c31a5437c))

## [6.41.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.41.3...v6.41.4) (2026-03-31)


### Bug Fixes

* **knowledge:** fix dark matter pipeline G�� scope filter, npmi threshold, retroactive repair ([#354](https://github.com/zaxbysauce/opencode-swarm/issues/354)) ([1fdd5de](https://github.com/zaxbysauce/opencode-swarm/commit/1fdd5de5e609d5cd5fa769156961e44b93b9f7d9))

## [6.41.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.41.2...v6.41.3) (2026-03-31)


### Bug Fixes

* **swarm:** resolve .swarm/ paths from working_directory, fix test_runner crash and pipe deadlocks ([#352](https://github.com/zaxbysauce/opencode-swarm/issues/352)) ([931c80a](https://github.com/zaxbysauce/opencode-swarm/commit/931c80abb4b1564a38901961139dfd2f3838dbda))

## [6.41.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.41.1...v6.41.2) (2026-03-30)


### Bug Fixes

* **swarm:** resolve Kimi K2 save_plan loop, completion_verify research task blocking, and files_touched path traversal ([#350](https://github.com/zaxbysauce/opencode-swarm/issues/350)) ([e093792](https://github.com/zaxbysauce/opencode-swarm/commit/e093792b8cd3a209110051a677f6a71d6d5bdaa9))

## [6.41.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.41.0...v6.41.1) (2026-03-30)


### Bug Fixes

* **guardrails:** normalize absolute paths in file authority and scope checks ([#259](https://github.com/zaxbysauce/opencode-swarm/issues/259)) ([#348](https://github.com/zaxbysauce/opencode-swarm/issues/348)) ([94b06d1](https://github.com/zaxbysauce/opencode-swarm/commit/94b06d1aaf6220f30d74b35c512eff6f14cb95a1))
* **tests:** resolve 6 pre-existing tech debt test failures from v6.23-v6.40 ([#346](https://github.com/zaxbysauce/opencode-swarm/issues/346)) ([c93c24c](https://github.com/zaxbysauce/opencode-swarm/commit/c93c24c0b0f20d7e2d7ad349e904f5deb2c1cb28))

## [6.41.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.8...v6.41.0) (2026-03-30)


### Features

* **swarm:** v6.41.0 dark matter pipeline, /swarm close, writeDriftEvidence tool ([#343](https://github.com/zaxbysauce/opencode-swarm/issues/343)) ([b324ce1](https://github.com/zaxbysauce/opencode-swarm/commit/b324ce176b172eb5920d1008b1ebfa2f8b8da0d3))


### Bug Fixes

* **swarm:** address 16 QA findings in v6.41.0 ([#345](https://github.com/zaxbysauce/opencode-swarm/issues/345)) ([628624f](https://github.com/zaxbysauce/opencode-swarm/commit/628624f57b5caad7db1551faaebe62dae4307da2))

## [Unreleased]

### Features

- **dark-matter:** Add dark matter detection pipeline during DISCOVER mode
  - `co_change_analyzer` tool registered for co-change analysis
  - Automatic scan during system enhancement with git history analysis
  - Auto-generates knowledge entries from dark matter results (category: architecture)
  - Architect guidance to check co-change partners after declare_scope

- **commands:** Add `/swarm close` command for idempotent project close
  - Writes retrospectives for in-progress phases
  - Curates lessons via curateAndStoreSwarm
  - Sets closed status on non-completed phases/tasks
  - Archives evidence and writes close-summary.md
  - Clears agentSessions and delegationChains

- **session:** Reset-session now cleans session directory contents
  - After deleting state.json, cleans all files in .swarm/session/ except state.json

- **phase:** Wire endAgentSession at phase boundaries
  - Calls endAgentSession for sessions no longer active after phase transition

- **commands:** Add 8 missing commands to /swarm help text
  - turbo, write-retro, reset-session, simulate, promote, checkpoint, config-doctor, evidence-summary

- **tools:** Add `write_drift_evidence` tool for persisting drift verification evidence
  - Accepts phase number, verdict (APPROVED/NEEDS_REVISION), and summary from architect
  - Normalizes verdict: APPROVED G�� approved, NEEDS_REVISION G�� rejected
  - Writes gate-contract formatted evidence to `.swarm/evidence/{phase}/drift-verifier.json`
  - Called after critic_drift_verifier delegation to persist verification results

## [6.40.8](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.7...v6.40.8) (2026-03-30)


### Bug Fixes

* **delegation-gate:** detect and reset stale coder_delegated state from prior sessions ([#341](https://github.com/zaxbysauce/opencode-swarm/issues/341)) ([bfe1303](https://github.com/zaxbysauce/opencode-swarm/commit/bfe130305385047306f013921124a57d3e67c170))

## [6.40.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.6...v6.40.7) (2026-03-30)


### Bug Fixes

* **lang:** use web-tree-sitter WASM binary instead of @vscode/tree-sitter-wasm ([#339](https://github.com/zaxbysauce/opencode-swarm/issues/339)) ([a844bf2](https://github.com/zaxbysauce/opencode-swarm/commit/a844bf2529b38e643a0c5e6155d54334547c233b))

## [6.40.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.5...v6.40.6) (2026-03-30)


### Bug Fixes

* **lang:** resolve WASM asset path resolution for bundled npm installs ([#337](https://github.com/zaxbysauce/opencode-swarm/issues/337)) ([05c0135](https://github.com/zaxbysauce/opencode-swarm/commit/05c01352c3b155a1f7793dfae633d07abcb4387e))

## [6.40.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.4...v6.40.5) (2026-03-30)


### Bug Fixes

* **sast:** skip coder rejection for pre-existing SAST findings on unchanged lines ([#335](https://github.com/zaxbysauce/opencode-swarm/issues/335)) ([7a7f68a](https://github.com/zaxbysauce/opencode-swarm/commit/7a7f68a36d7f188a5bd1c372553489ba59dc42af))

## [6.40.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.3...v6.40.4) (2026-03-30)


### Bug Fixes

* **state:** prevent evidence rehydration from downgrading workflow state ([#333](https://github.com/zaxbysauce/opencode-swarm/issues/333)) ([d879aeb](https://github.com/zaxbysauce/opencode-swarm/commit/d879aebf3e5d5d4a98788a5473f78fd3b0f00752))

## [6.40.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.2...v6.40.3) (2026-03-29)


### Bug Fixes

* **ci:** isolate mock.module to prevent --smol cache poisoning ([#331](https://github.com/zaxbysauce/opencode-swarm/issues/331)) ([767a756](https://github.com/zaxbysauce/opencode-swarm/commit/767a75657f28764aa9ee38afdd16943a05cc4efc))

## [6.40.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.1...v6.40.2) (2026-03-29)


### Bug Fixes

* **session:** align writeSnapshot error logging with OPENCODE_SWARM_DEBUG flag ([#327](https://github.com/zaxbysauce/opencode-swarm/issues/327)) ([9458022](https://github.com/zaxbysauce/opencode-swarm/commit/945802203dbc596a914385abb96933048b86fca7))

## [6.40.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.40.0...v6.40.1) (2026-03-29)


### Bug Fixes

* **ci:** preserve release-please markers when updating PR body ([#323](https://github.com/zaxbysauce/opencode-swarm/issues/323)) ([7c4309d](https://github.com/zaxbysauce/opencode-swarm/commit/7c4309dd249c3c54ff5ff8ee4700a4efe103d182))

## [6.40.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.39.0...v6.40.0) (2026-03-29)


### Features

* **swarm:** resolve remaining QA findings G�� service layer fixes, config wiring, test improvements, and hardening ([#320](https://github.com/zaxbysauce/opencode-swarm/issues/320)) ([93253b1](https://github.com/zaxbysauce/opencode-swarm/commit/93253b14a83f566f3109dceb981fb5d6001d9e2b))

## [6.39.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.38.0...v6.39.0) (2026-03-29)


### Features

* **swarm:** fix tool registry coherence G�� complete tool-names, AGENT_TOOL_MAP, doc_scan wiring, and path-security consolidation ([#317](https://github.com/zaxbysauce/opencode-swarm/issues/317)) ([aa30a93](https://github.com/zaxbysauce/opencode-swarm/commit/aa30a93b5b4f35832a073a6a54287ce7e2f62d8b))

## [6.38.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.37.0...v6.38.0) (2026-03-29)


### Features

* **swarm:** wire dead infrastructure G�� curator LLM delegation, automation manager, AST diff, adversarial detector, compaction service, parallel framework ([#315](https://github.com/zaxbysauce/opencode-swarm/issues/315)) ([d043c76](https://github.com/zaxbysauce/opencode-swarm/commit/d043c76d080223eeb035c8c73846612910716a36))

## [6.37.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.36.0...v6.37.0) (2026-03-28)


### Features

* **swarm:** fix trust-critical findings G�� secretscan regex, evidence rehydration, model fallback, reviewer gate, architect tools ([#313](https://github.com/zaxbysauce/opencode-swarm/issues/313)) ([bcb5600](https://github.com/zaxbysauce/opencode-swarm/commit/bcb5600db2d73dc7be71d096b10f09a702a752d5))

## [6.36.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.35.4...v6.36.0) (2026-03-28)


### Features

* **swarm:** add critic drift verifier, fix curator pipeline, and sanitize stack traces ([227bcb5](https://github.com/zaxbysauce/opencode-swarm/commit/227bcb5bd9d671a828a9669c4c2cf1253fc47955))
* **swarm:** add critic drift verifier, fix curator pipeline, and sanitize stack traces ([#311](https://github.com/zaxbysauce/opencode-swarm/issues/311)) ([978c6f9](https://github.com/zaxbysauce/opencode-swarm/commit/978c6f9c5fd9e71a1c3a530e9dd487ad124ac11c))

## [6.35.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.35.3...v6.35.4) (2026-03-28)


### Bug Fixes

* **knowledge:** register doc tools, fix injector no-plan and first-call skip, add scope filter, and prevent pipeline stall ([#306](https://github.com/zaxbysauce/opencode-swarm/issues/306)) ([6e423dc](https://github.com/zaxbysauce/opencode-swarm/commit/6e423dce16d266f5616634b1189b596ef383d683))

## [6.35.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.35.2...v6.35.3) (2026-03-27)


### Bug Fixes

* **tests:** resolve 48 broken unit test assertions across 16 files in tools test suite ([#302](https://github.com/zaxbysauce/opencode-swarm/issues/302)) ([efcecc3](https://github.com/zaxbysauce/opencode-swarm/commit/efcecc31a70e102064826df3e93a9968cae72253))

## [6.35.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.35.1...v6.35.2) (2026-03-27)


### Bug Fixes

* drift evidence write, gate fallback, runaway output detector, and eliminate critic_drift_verifier agent ([#298](https://github.com/zaxbysauce/opencode-swarm/issues/298)) ([ba04892](https://github.com/zaxbysauce/opencode-swarm/commit/ba04892f45f5da3df7de7df0516fb348053e9811))

## [6.35.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.35.0...v6.35.1) (2026-03-26)


### Bug Fixes

* **telemetry:** resolve actual primary model name in modelFallback events ([2d12a58](https://github.com/zaxbysauce/opencode-swarm/commit/2d12a58b83c4884f5554e3905ad09b3ac83066e3))

## [6.35.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.34.0...v6.35.0) (2026-03-26)


### Features

* **swarm:** modernize agent prompts, deduplicate path security, and fix evidence pipeline ([#295](https://github.com/zaxbysauce/opencode-swarm/issues/295)) ([9d4f47d](https://github.com/zaxbysauce/opencode-swarm/commit/9d4f47d86c870de1b175aefc15b32d78d6c77473))

## [6.34.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.9...v6.34.0) (2026-03-26)


### Features

* **swarm:** add critic phase drift gate, deterministic completion-verify, and telemetry emitter ([#293](https://github.com/zaxbysauce/opencode-swarm/issues/293)) ([5d17521](https://github.com/zaxbysauce/opencode-swarm/commit/5d175219a2fb00f016fe62018c9363c9c09923b4))

## [6.33.9](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.8...v6.33.9) (2026-03-26)


### Bug Fixes

* remove hook chain timeout, restore correct Task handoff order, and async evidence rename ([1784a20](https://github.com/zaxbysauce/opencode-swarm/commit/1784a2021d9b00f8e6d8da9da2ed42b5c20964e2))

## [6.33.8](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.7...v6.33.8) (2026-03-26)


### Bug Fixes

* **session:** gate all diagnostic logging behind DEBUG_SWARM env var ([#287](https://github.com/zaxbysauce/opencode-swarm/issues/287)) ([a70bf04](https://github.com/zaxbysauce/opencode-swarm/commit/a70bf0428a19ea7a7eae3fbd81d28d67316defdc))

## [6.33.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.6...v6.33.7) (2026-03-26)


### Bug Fixes

* **session:** prevent session freeze by moving task handoff before hooks and adding timeout protection ([#285](https://github.com/zaxbysauce/opencode-swarm/issues/285)) ([7156cff](https://github.com/zaxbysauce/opencode-swarm/commit/7156cff19f4fcca3979acd4bd468af0e01d2054d))

## [6.33.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.5...v6.33.6) (2026-03-26)


### Bug Fixes

* prevent stale delegation reversion from hijacking active sub-agents ([2d24070](https://github.com/zaxbysauce/opencode-swarm/commit/2d24070ac3912842b523bd0de81fcddf201807c5))

## [6.33.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.4...v6.33.5) (2026-03-26)


### Bug Fixes

* **rehydration:** reset InvocationWindow counters and flags on startup ([#282](https://github.com/zaxbysauce/opencode-swarm/issues/282)) ([28e8a5a](https://github.com/zaxbysauce/opencode-swarm/commit/28e8a5a4e027bb0e5fc3fb860852f4514af0cf93))

## [6.33.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.3...v6.33.4) (2026-03-25)


### Bug Fixes

* prevent session eviction of rehydrated sessions on startup ([#280](https://github.com/zaxbysauce/opencode-swarm/issues/280)) ([12059af](https://github.com/zaxbysauce/opencode-swarm/commit/12059afb547abf5e7ae2fb390bad0fba4a79b712))

## [6.33.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.2...v6.33.3) (2026-03-25)


### Bug Fixes

* **session:** resolve typecheck errors and add snapshot schema version bump ([#278](https://github.com/zaxbysauce/opencode-swarm/issues/278)) ([12186d9](https://github.com/zaxbysauce/opencode-swarm/commit/12186d9ceba3c675c2e953cbd529ce8458413c87))

## [6.33.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.1...v6.33.2) (2026-03-25)


### Bug Fixes

* cleanup and hardening for v6.33.2 ([#276](https://github.com/zaxbysauce/opencode-swarm/issues/276)) ([ef59816](https://github.com/zaxbysauce/opencode-swarm/commit/ef59816cc142b3fe070fa694a7760d3f8644bc50))

## [Unreleased]

### Features

* **model-fallback:** add automatic fallback model detection for transient model failures (rate limit, 429, 503, timeout, overloaded, model not found). Agent config accepts optional `fallback_models` array (max 3) per agent. Guardrails injects MODEL FALLBACK advisory and tracks `model_fallback_index` + `modelFallbackExhausted` state. Resets on successful execution.
* **retrospective:** add `error_taxonomy` field to `RetrospectiveEvidenceSchema` G�� auto-classifies phase failures as `planning_error`, `interface_mismatch`, `logic_error`, `scope_creep`, or `gate_evasion` by scanning evidence bundles for the phase's tasks
* **doc-scan:** add two-pass documentation discovery G�� `doc_scan` (Pass 1) scans project docs and builds index manifest at `.swarm/doc-manifest.json` with mtime-based caching; `doc_extract` (Pass 2) scores docs against task context using Jaccard bigram similarity, extracts actionable constraints (MUST/SHOULD/DO NOT patterns), deduplicates via `findNearDuplicate`, and writes to `.swarm/knowledge.jsonl` as SwarmKnowledgeEntry objects
* **bounded-coder-revisions:** add `max_coder_revisions` config (default 5) to limit how many times a coder can be retried on a single task. When the limit is hit, a `CODER REVISION LIMIT` advisory is injected. State tracked via `coderRevisions` and `revisionLimitHit` in `AgentSessionState`, serialized/deserialized in session snapshots.
* **secretscan-evidence:** add `SecretscanEvidenceSchema` to evidence system with `findings_count`, `scan_directory`, `files_scanned`, `skipped_files` fields. `pre_check_batch` now persists secretscan results to evidence bundle after each scan. `check_gate_status` scans EvidenceBundle for secretscan entries and reports BLOCKED status if secrets were found. Add `isSecretscanEvidence` type guard for type-safe narrowing.

## [6.33.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.33.0...v6.33.1) (2026-03-25)


### Bug Fixes

* v6.33.1 stabilization G�� CRIT-1/2/3 bug fixes, session stability, stale state recovery, performance modes ([4bf5141](https://github.com/zaxbysauce/opencode-swarm/commit/4bf5141a809ab1dbd044a5d924359b5925b0b9c6))
* v6.33.1 stabilization G�� critical bug fixes, session stability, stale state recovery ([#273](https://github.com/zaxbysauce/opencode-swarm/issues/273)) ([d849378](https://github.com/zaxbysauce/opencode-swarm/commit/d84937889f48bfaaae901585cd024da3b4f8aaa4))

## [6.33.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.32.4...v6.33.0) (2026-03-25)


### Features

* phase-complete atomic staging, trajectory logging, and test isolation fixes ([#269](https://github.com/zaxbysauce/opencode-swarm/issues/269)) ([ddf0055](https://github.com/zaxbysauce/opencode-swarm/commit/ddf0055f177f12f558a094810e937a70803e40c7))

## [6.32.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.32.3...v6.32.4) (2026-03-24)


### Bug Fixes

* **test:** align test assertions with actual source behavior ([#266](https://github.com/zaxbysauce/opencode-swarm/issues/266)) ([fecd742](https://github.com/zaxbysauce/opencode-swarm/commit/fecd7421c1c59d7c6be87d67ee2882031f7f4868))

## [6.32.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.32.2...v6.32.3) (2026-03-24)


### Bug Fixes

* address 5 critical QA findings G�� lockfile safety, loop cap, temp file predictability, language ID whitelist, delegation path validation ([#264](https://github.com/zaxbysauce/opencode-swarm/issues/264)) ([18f73c3](https://github.com/zaxbysauce/opencode-swarm/commit/18f73c34149a4b30309eb65e7921290fdd8a7372))

## [6.32.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.32.1...v6.32.2) (2026-03-24)


### Bug Fixes

* **ci:** split hooks tests into 6 isolated groups to prevent vi.mock contamination ([#262](https://github.com/zaxbysauce/opencode-swarm/issues/262)) ([cedfbf4](https://github.com/zaxbysauce/opencode-swarm/commit/cedfbf4161cfe191758cd74eb56489f6634b3ddf))

## [6.32.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.32.0...v6.32.1) (2026-03-23)


### Bug Fixes

* **test:** update stale assertions and broken mocks across hooks, commands, and config tests ([#260](https://github.com/zaxbysauce/opencode-swarm/issues/260)) ([5e4bfa0](https://github.com/zaxbysauce/opencode-swarm/commit/5e4bfa0a37dd2315e668bb021913b09a87474c05))

## [6.32.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.31.4...v6.32.0) (2026-03-23)


### Features

* add truncation expansion, compaction hints, prompt hardening, and regression sweep ([#251](https://github.com/zaxbysauce/opencode-swarm/issues/251)) ([2f7e689](https://github.com/zaxbysauce/opencode-swarm/commit/2f7e68933b9574bd1f444fa7bf9a965c6ad0fff7))

## [6.31.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.31.3...v6.31.4) (2026-03-23)


### Bug Fixes

* **ci:** isolate cli tests from commands and remove hanging circular-mock test ([#254](https://github.com/zaxbysauce/opencode-swarm/issues/254)) ([c5c471f](https://github.com/zaxbysauce/opencode-swarm/commit/c5c471f7dc4cb099df52287f1f98e6980908ddb0))

## [6.31.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.31.2...v6.31.3) (2026-03-22)


### Bug Fixes

* **plan:** allow update_task_status to override completed statuses ([#246](https://github.com/zaxbysauce/opencode-swarm/issues/246)) ([81dc5d2](https://github.com/zaxbysauce/opencode-swarm/commit/81dc5d22f935fdf6942ea1026e18702426671f52))

## [6.31.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.31.1...v6.31.2) (2026-03-22)


### Bug Fixes

* **ci:** resolve OOM hang and remove unused knowledge tool interfaces ([#244](https://github.com/zaxbysauce/opencode-swarm/issues/244)) ([f170325](https://github.com/zaxbysauce/opencode-swarm/commit/f170325fc3d98b412815d4a91d83bf3718d12df5))

## [6.31.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.31.0...v6.31.1) (2026-03-21)


### Bug Fixes

* **dist:** rebuild stale v6.31.0 bundle missing self-review and knowledge tools ([#242](https://github.com/zaxbysauce/opencode-swarm/issues/242)) ([3a528c8](https://github.com/zaxbysauce/opencode-swarm/commit/3a528c815be2962d7da1975c442ee26aa2a127d1))

## [6.31.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.30.2...v6.31.0) (2026-03-21)


### Features

* process.cwd cleanup, curator wiring, watchdog pattern, self-review, and knowledge tools ([#239](https://github.com/zaxbysauce/opencode-swarm/issues/239)) ([573e2a0](https://github.com/zaxbysauce/opencode-swarm/commit/573e2a09c85ee97df52649e057686f49bf43db50))

## [6.30.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.30.1...v6.30.2) (2026-03-21)


### Bug Fixes

* **cli:** replace diverged dispatch switches with unified command registry ([#237](https://github.com/zaxbysauce/opencode-swarm/issues/237)) ([9773939](https://github.com/zaxbysauce/opencode-swarm/commit/97739390110a321818d2872e319a86554cf0969c))

## [6.30.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.30.0...v6.30.1) (2026-03-21)


### Bug Fixes

* cap spawnAsync output, lockfile PM detection, Windows .cmd spawn, curator config, advisory queue drain, and rehydration race guard ([#231](https://github.com/zaxbysauce/opencode-swarm/issues/231)) ([bdb0f16](https://github.com/zaxbysauce/opencode-swarm/commit/bdb0f16eae94dd03fccac8a8de9720d98ba9eca4))

## [6.30.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.29.7...v6.30.0) (2026-03-20)


### Features

* add Curator background analysis system with phase-level drift detection and knowledge injection ([8cf8d07](https://github.com/zaxbysauce/opencode-swarm/commit/8cf8d07ed8383948288fed53b31c6c0d0f8dfc91))
* add next pre-release pipeline for v7.0 beta testing ([a35ebb4](https://github.com/zaxbysauce/opencode-swarm/commit/a35ebb477acd08baadf19437995a97aafbaf93f9))
* **agents:** add defensive coding rules and error handling to coder (C1, C2, X3, X4) ([cbb2220](https://github.com/zaxbysauce/opencode-swarm/commit/cbb22202ecd289b824335abb6d99aacc66ffa87c))
* **agents:** add differential review focus and structured reasoning to reviewer (R1, R2, X3, X4) ([45e9069](https://github.com/zaxbysauce/opencode-swarm/commit/45e9069f90609787d36a7e089e7f3b5a1dd8cde2))
* **agents:** add documentation scope rules to docs (D1, X3, X4) ([e39d22b](https://github.com/zaxbysauce/opencode-swarm/commit/e39d22b9a16e57289a08b3288f5e8f573453f738))
* **agents:** add research protocol and confidence calibration to sme (S1, X3, X4) ([b1f250d](https://github.com/zaxbysauce/opencode-swarm/commit/b1f250d00ba31f20d9265a2a0dad2f9c949c5d3c))
* **agents:** add structured codebase analysis protocol to explorer (E1, X3, X4) ([b2d346c](https://github.com/zaxbysauce/opencode-swarm/commit/b2d346c8867a62e891d63d54768be29bba6a0b31))
* **agents:** complete audit phase 4-6 G�� remaining 13 deferred items ([d4001fa](https://github.com/zaxbysauce/opencode-swarm/commit/d4001fa0e07d94f429e59a3003078826bc052c66))
* **agents:** complete audit phase 4-6 G�� remaining 13 deferred items ([d60f3e2](https://github.com/zaxbysauce/opencode-swarm/commit/d60f3e2e0b176c52a8182b1c09d0ae66abdd8ce9))
* **agents:** overhaul test-engineer prompt (T1-T4, X3, X4) ([b830f91](https://github.com/zaxbysauce/opencode-swarm/commit/b830f91ae2b82833607274227484b42977ab2293))
* **gate-enforcement:** add per-task state machine, scope declaration, and hard blocks ([a1ab8ad](https://github.com/zaxbysauce/opencode-swarm/commit/a1ab8adb8378b3402c97184328e61442fd80774f))
* **gate-enforcement:** per-task state machine, scope declaration, and hard blocks (v6.21) ([90324cf](https://github.com/zaxbysauce/opencode-swarm/commit/90324cf53a88a7ad0132f9d8786b084d3e95e035))
* implement glob/path exclude patterns and .secretscanignore support for secretscan ([4271898](https://github.com/zaxbysauce/opencode-swarm/commit/42718983db6f6bed160990a52c0906c3ac886da3))
* implement session durability and Turbo Mode controls (v6.26) ([a87eb95](https://github.com/zaxbysauce/opencode-swarm/commit/a87eb95065985e82f9a158e24cd64dc6dc2902df))
* **secretscan:** glob/path exclude patterns and .secretscanignore support ([4a3a91a](https://github.com/zaxbysauce/opencode-swarm/commit/4a3a91a613710a599831b1f159bf62ece963c957))
* self-correcting workflow hooks, context compaction, and tech debt cleanup ([#212](https://github.com/zaxbysauce/opencode-swarm/issues/212)) ([8fd18c9](https://github.com/zaxbysauce/opencode-swarm/commit/8fd18c9f69d7d37016bab300814f825784db3f1a))
* session durability and Turbo Mode controls (v6.26) ([9d7eb32](https://github.com/zaxbysauce/opencode-swarm/commit/9d7eb32f0a69c06e5566d75c4620c023d7a71cfd))
* **v6.20:** add AST diffing, parallelism framework, PR gate, checkpoint extension, agent output, skill versioning, and context efficiency ([f13ea28](https://github.com/zaxbysauce/opencode-swarm/commit/f13ea285cb862dc0e5dae5e641b560bd5c0ffac5))
* **v6.20:** AST diffing, parallelism framework, PR gate, checkpoint extension, agent output, skill versioning ([d6acce7](https://github.com/zaxbysauce/opencode-swarm/commit/d6acce7dd3fe559e74fc0abde479f39e4678be8f))


### Bug Fixes

* add {{AGENT_PREFIX}} to remaining bare architect reference in FOR tag example ([6545fe0](https://github.com/zaxbysauce/opencode-swarm/commit/6545fe080cd302d5a189aff9439e68e71964863b))
* add handoff command, run memory service, and context budget guard ([efa334c](https://github.com/zaxbysauce/opencode-swarm/commit/efa334cd2e6435eda93176f3f3325a6e1d21d895))
* add handoff command, run memory, and context budget guard ([1118edb](https://github.com/zaxbysauce/opencode-swarm/commit/1118edbac57535eb83552251adb8eddffc264cca))
* **agents:** align prompt contracts with audit intent ([1999097](https://github.com/zaxbysauce/opencode-swarm/commit/19990975925bf61facb448b0b24472e09df870f4))
* **agents:** escape backticks in coder and docs template literals ([2f4faf4](https://github.com/zaxbysauce/opencode-swarm/commit/2f4faf4f8522f77c9d84ea83aca52c5d176bfeac))
* align agent prompt contracts and tests ([c5a906e](https://github.com/zaxbysauce/opencode-swarm/commit/c5a906e9c33d3e4a37aa4f515a55ee14e6cfea4f))
* align gate evidence fixes with tracked dist output ([cb1405a](https://github.com/zaxbysauce/opencode-swarm/commit/cb1405ade97705b86a1664ea019502760507ad3e))
* align prompt drift contracts and tests ([3d94e0f](https://github.com/zaxbysauce/opencode-swarm/commit/3d94e0fce3fc3e2b8668a48ab190f6012ef9faca))
* align tests with wired detectors and hardened interactive safety gates ([5c9701e](https://github.com/zaxbysauce/opencode-swarm/commit/5c9701e8793bd0d807be27d2623c155851dd67ab))
* **architect:** tier QA gates to reduce low-risk churn ([5e38b05](https://github.com/zaxbysauce/opencode-swarm/commit/5e38b05a492c72b823abf17874a155c9d74618aa))
* **build:** remove misplaced src test artifact breaking declarations ([3bee31e](https://github.com/zaxbysauce/opencode-swarm/commit/3bee31ea841b6af5773478f2c514892666be10bb))
* centralize regex safety with escapeRegex/simpleGlobToRegex utilities ([2139031](https://github.com/zaxbysauce/opencode-swarm/commit/2139031404d2573d92b631408df5be66042d488b))
* centralize regex safety with escapeRegex/simpleGlobToRegex utilities ([efd034d](https://github.com/zaxbysauce/opencode-swarm/commit/efd034dd13eada386e15a3d259a37fa4269ec235))
* **ci:** remove native tree-sitter devDeps that compiled from source on Windows ([9138137](https://github.com/zaxbysauce/opencode-swarm/commit/9138137309f81ae2ac4c2287f7da436d4f5446a7))
* clean up remaining workflow tech debt ([5b8cabc](https://github.com/zaxbysauce/opencode-swarm/commit/5b8cabc5f605d5764ca3faff27066a028f173f72))
* clean up remaining workflow tech debt ([e052c3d](https://github.com/zaxbysauce/opencode-swarm/commit/e052c3d51f121202b45350dd7c43ecd6dd35761b))
* code review group A G�� JSON safety, regex escaping, directory threading ([590df9a](https://github.com/zaxbysauce/opencode-swarm/commit/590df9a4ca8bb0811ea0396691b4cb28a9598e57))
* complete remaining workflow reliability hotfixes ([a88d0a8](https://github.com/zaxbysauce/opencode-swarm/commit/a88d0a8970663bc3e787f9cd04098dd06d91197c))
* complete remaining workflow reliability hotfixes ([d76fa58](https://github.com/zaxbysauce/opencode-swarm/commit/d76fa586bd5c846a4d823ce3d2999edaaa78f225))
* correct broken anchor in docs/configuration.md ([40daacc](https://github.com/zaxbysauce/opencode-swarm/commit/40daaccd0a63ab81d876613e07a9c26f84af0b60))
* correct broken anchor in docs/configuration.md to #configuration-reference ([169b4c7](https://github.com/zaxbysauce/opencode-swarm/commit/169b4c756e50d1d794e44de92cdd7d4a7183bff3))
* delegation-gate fallback evidence writes use process.cwd() instead of directory ([b163737](https://github.com/zaxbysauce/opencode-swarm/commit/b16373712cefa323c760aa0d368d3c44dc519af2))
* **dist:** rebuild dist after lint fixes ([fb5be58](https://github.com/zaxbysauce/opencode-swarm/commit/fb5be5821387815798f99744a35cc0cfc168b4e8))
* **dist:** rebuild dist artifacts for cwd fixes and delegation-gate additions ([6ed7a5b](https://github.com/zaxbysauce/opencode-swarm/commit/6ed7a5b9169f0130997bac6cbcf90a48c4064cbd))
* **dist:** rebuild dist artifacts for update_task_status and write_retro tool additions ([03eb93a](https://github.com/zaxbysauce/opencode-swarm/commit/03eb93ac5bb5ef096bcb3a339cfb3351358abb27))
* eliminate rehydration race and evidence/snapshot merge conflict ([#225](https://github.com/zaxbysauce/opencode-swarm/issues/225)) ([92a1cf4](https://github.com/zaxbysauce/opencode-swarm/commit/92a1cf40fcb3e59528271704f82b2d082b29e53b))
* expose update_task_status and write_retro tools, repair retro compatibility ([ec96421](https://github.com/zaxbysauce/opencode-swarm/commit/ec964215369bae5226e2c0cbb0abf46fce37e485))
* gate warn() behind DEBUG and block direct plan.md writes ([4763f25](https://github.com/zaxbysauce/opencode-swarm/commit/4763f25f29405930b2fe91ecfe7e6f44dc7f98f9))
* gate warn() behind DEBUG and block direct plan.md writes ([36897b1](https://github.com/zaxbysauce/opencode-swarm/commit/36897b1236994a2ac0013b299679ee787606114e))
* harden evidence guard G�� case-insensitive, length-bound, double-slash safe ([3873a21](https://github.com/zaxbysauce/opencode-swarm/commit/3873a21f17783462014099e311a92bd82159713f))
* harden interactive test runner safety gates ([0a1e66e](https://github.com/zaxbysauce/opencode-swarm/commit/0a1e66e232a6895cc8dc3d49fa811c9588d5c731))
* harden interactive test runner safety gates ([3b489f4](https://github.com/zaxbysauce/opencode-swarm/commit/3b489f46e248bcc4dccd78cf6d62395a63a34718))
* harden JSON.parse, escape regex injection, thread directory into pipeline-tracker ([20b1163](https://github.com/zaxbysauce/opencode-swarm/commit/20b1163f1ca0925ef53aec65018545b7af9d2974))
* harden phase_complete agent aggregation and warnings ([cd5b202](https://github.com/zaxbysauce/opencode-swarm/commit/cd5b20257addf7019226764358810a6a10fdf73e))
* harden pre_check_batch, diff, glob, placeholder-scan, and sast-scan ([11c40f5](https://github.com/zaxbysauce/opencode-swarm/commit/11c40f5a1d4886a9c88c2403b563a74c6a5a8dda))
* honor qa_gates reviewer override in catastrophic phase checks ([17d2e79](https://github.com/zaxbysauce/opencode-swarm/commit/17d2e793dd9e62736d2b2d9c7697fa7eb6c79626))
* honor reviewer qa override in catastrophic checks ([c46b3da](https://github.com/zaxbysauce/opencode-swarm/commit/c46b3daa853049a6d2f0c3128e36e28c6fda0a6f))
* **hotfix-78:** summarization verification, gate-state wiring, and plan-state guard hardening ([1bc62e8](https://github.com/zaxbysauce/opencode-swarm/commit/1bc62e8993c2307e35bcd00dc836e531f044de63))
* **hotfix-78:** summarization verification, gate-state wiring, and plan-state guard hardening ([a42f4f1](https://github.com/zaxbysauce/opencode-swarm/commit/a42f4f1298b04518f1be8d7ca23825f201b518b7))
* implement issues [#145](https://github.com/zaxbysauce/opencode-swarm/issues/145) and [#146](https://github.com/zaxbysauce/opencode-swarm/issues/146) task/phase status handling ([e62749e](https://github.com/zaxbysauce/opencode-swarm/commit/e62749e8739faacbd66f935a83f609c4f6436649))
* **issue-124:** checkReviewerGate skips corrupt sessions; fix mock leakage in phase-monitor tests ([dc1da81](https://github.com/zaxbysauce/opencode-swarm/commit/dc1da8126aa4b3f53f528330404b48a3f728c68f))
* language-agnostic portability for incremental-verify and slop-detector hooks (v6.29.2) ([#216](https://github.com/zaxbysauce/opencode-swarm/issues/216)) ([d2e5335](https://github.com/zaxbysauce/opencode-swarm/commit/d2e5335fe211d19236dcc854d2ff13570c8ca567))
* **lint:** remove CI-blocking biome errors in hooks ([3e8fe80](https://github.com/zaxbysauce/opencode-swarm/commit/3e8fe80bad25c2c4df6758c98798b7b4ac45ebe7))
* **lint:** replace control character regex literal with RegExp constructor to fix noControlCharactersInRegex CI error ([0673429](https://github.com/zaxbysauce/opencode-swarm/commit/0673429f3247dfee94f4e0a8c7194bc06264ced1))
* **lint:** resolve 5 biome errors introduced by Phase 1-4 hardening ([9dacdf3](https://github.com/zaxbysauce/opencode-swarm/commit/9dacdf360db80c4fb0e4bfd4e42d6dbde6ceb701))
* **lint:** resolve biome lint errors to unblock CI ([1aefafb](https://github.com/zaxbysauce/opencode-swarm/commit/1aefafb7ef46dbc84cd23c028fac6591a31c1fa0))
* move violation warnings to system messages and suppress repeated self-coding alerts ([e1d55b9](https://github.com/zaxbysauce/opencode-swarm/commit/e1d55b9303c7fd6e12b8f1d8ad46ef26aa51a50b))
* normalize bare agent name references in prompts to use {{AGENT_PREFIX}} ([efeb4bf](https://github.com/zaxbysauce/opencode-swarm/commit/efeb4bf099409151fa80ccadf1f319ceb8ce1eea))
* normalize prefixed agent names in isAgentDelegation to unblock QA gates for non-default swarms ([4ec0fc6](https://github.com/zaxbysauce/opencode-swarm/commit/4ec0fc6cd24cdca2ae32472ddec132e2b4c0263d))
* normalize subagent_type with stripKnownSwarmPrefix in isAgentDelegation to support prefixed agents like mega_reviewer/mega_test_engineer ([44eb706](https://github.com/zaxbysauce/opencode-swarm/commit/44eb706aa48107d86f3c2ec1d63a12d52d75ca9f))
* normalize task handoff and clarify architect setup ([c4c5cbb](https://github.com/zaxbysauce/opencode-swarm/commit/c4c5cbb8f127008823471055df9749cee9a202c3))
* normalize task tool name for architect handoff ([c832728](https://github.com/zaxbysauce/opencode-swarm/commit/c832728e533854d7da7e615692254e92913f4a6b))
* pass explicit directories to delegation gate tests ([3a798d4](https://github.com/zaxbysauce/opencode-swarm/commit/3a798d477f8d7f4fd2674867e1f6aca2e61ee203))
* pass explicit directories to delegation gate tests ([6d722bb](https://github.com/zaxbysauce/opencode-swarm/commit/6d722bb5c79a837a77ed4025a48b7a9c8343e121))
* persist phaseAgentsDispatched across session restarts for phase_complete ([9b8d53e](https://github.com/zaxbysauce/opencode-swarm/commit/9b8d53ead540dacad19b2edccf6b41b4276f2926))
* persist phaseAgentsDispatched across session restarts for phase_complete ([bb1e068](https://github.com/zaxbysauce/opencode-swarm/commit/bb1e0688116fea45068f217da127c3ff8ed8e0d8))
* persist taskWorkflowStates in session snapshots and reconcile states from plan (Issue [#81](https://github.com/zaxbysauce/opencode-swarm/issues/81)) ([d5c3637](https://github.com/zaxbysauce/opencode-swarm/commit/d5c36376dee5d0db5bf19d6047f3bad346f086dd))
* phase completion reliability and workspace validation hardening ([4051d14](https://github.com/zaxbysauce/opencode-swarm/commit/4051d14b71d5f5cce5b8f479c534eac8817d436a))
* phase completion reliability and workspace validation hardening ([600e9bb](https://github.com/zaxbysauce/opencode-swarm/commit/600e9bb158e98f30e375ce784271f561492bcf98))
* phase_complete updates plan.json on success and adds completed-task fallback for agent requirements ([07c001d](https://github.com/zaxbysauce/opencode-swarm/commit/07c001d470152de7743ebd4bd8dc1d3f99af645b))
* phase_complete updates plan.json on success and adds completed-task fallback for agent requirements ([14888eb](https://github.com/zaxbysauce/opencode-swarm/commit/14888ebfc54d734e6f35ee114ae6b8efedc76401))
* plumb ToolContext.sessionID into phase_complete to fix cross-session tracking ([be22929](https://github.com/zaxbysauce/opencode-swarm/commit/be22929273309b22876e6d612263bb007ebce4d3))
* plumb ToolContext.sessionID into phase_complete to fix cross-session tracking ([e7f898e](https://github.com/zaxbysauce/opencode-swarm/commit/e7f898e1f43cbd83f20b9511a9afec88489dda26)), closes [#89](https://github.com/zaxbysauce/opencode-swarm/issues/89)
* prefer local node_modules/.bin over global npx for linter detection ([#209](https://github.com/zaxbysauce/opencode-swarm/issues/209)) ([9799dca](https://github.com/zaxbysauce/opencode-swarm/commit/9799dcae85ac0549b88efa7ab79fbf3300451b18))
* read subagent_type from input.args in tool.execute.after hook ([87a0b1f](https://github.com/zaxbysauce/opencode-swarm/commit/87a0b1f406a2db367e5c04783534be812f11c62a))
* read subagent_type from input.args in tool.execute.after hook ([045c69d](https://github.com/zaxbysauce/opencode-swarm/commit/045c69d5ed2c7046963b25f2a1f28fd57f452803))
* reconcile evidence handling and contain test scope ([cea26ec](https://github.com/zaxbysauce/opencode-swarm/commit/cea26ec1aa5754d5a8b213d4c13a05fd658978b7))
* reconcile evidence handling and contain test scope ([8ebf15a](https://github.com/zaxbysauce/opencode-swarm/commit/8ebf15a4e84685feda136dce66421c9c6076683a))
* record explorer and sme gate evidence ([f3e60de](https://github.com/zaxbysauce/opencode-swarm/commit/f3e60de2a096450d6302b2a19a68180b8a500c08))
* record explorer and sme gate evidence ([833cced](https://github.com/zaxbysauce/opencode-swarm/commit/833cced7a61a1fb5cba004a8cbcef1dbff4b4c81))
* recover task state from delegation chains before gate check ([a6e3574](https://github.com/zaxbysauce/opencode-swarm/commit/a6e3574048996b4b60aa285692ddb064bfb76390))
* regression sweep gate, test task dedup, gated full-suite, and curator wiring ([#220](https://github.com/zaxbysauce/opencode-swarm/issues/220)) ([6dc331d](https://github.com/zaxbysauce/opencode-swarm/commit/6dc331d63ad3dba7387510db5f6c89ec50f0fad5))
* **release:** realign release-please baseline to v6.19.0 ([02c505a](https://github.com/zaxbysauce/opencode-swarm/commit/02c505a0aa73aca0c9a96c288f04dc6d3cbdedf2))
* remove debug console.log, fix advanceTaskState guard, move batch warnings to system messages ([8f38933](https://github.com/zaxbysauce/opencode-swarm/commit/8f38933575b4ae809e9aa15477b55aa20df860cd))
* remove platform guard from Windows device path check in declare-scope ([10f1b1f](https://github.com/zaxbysauce/opencode-swarm/commit/10f1b1f71f0efb149cf0ed54948288fb46170cbb))
* remove platform guard from Windows device path check in declare-scope ([8aef2c6](https://github.com/zaxbysauce/opencode-swarm/commit/8aef2c6e5379f02a121664e6c2a01ebd4f054377))
* remove redundant reconcileTaskStatesFromPlan causing startup throw-loop in v6.29.6 ([#227](https://github.com/zaxbysauce/opencode-swarm/issues/227)) ([f6ddf69](https://github.com/zaxbysauce/opencode-swarm/commit/f6ddf6906de614769956c6b87ed51f224dbefc1b))
* replace bare reviewer/test_engineer agent name references with {{AGENT_PREFIX}} in architect prompt ([e34fdab](https://github.com/zaxbysauce/opencode-swarm/commit/e34fdab4719289bb6e9731ea532de2394a707852))
* resolve .swarm output dir against project root in sbom_generate ([af49bd5](https://github.com/zaxbysauce/opencode-swarm/commit/af49bd5c4cbaeef8700c2aa5783fdad02409c86d))
* resolve .swarm output directory against project root in sbom-generate ([4e5a210](https://github.com/zaxbysauce/opencode-swarm/commit/4e5a210185577f46d65177f05de31f84069e75f4))
* resolve 26 test failures from knowledge system audit ([5bda121](https://github.com/zaxbysauce/opencode-swarm/commit/5bda12182a1210de2f4b9c8c796c728d50f7d9e6))
* resolve all 26 test failures in knowledge system audit ([ae49bc0](https://github.com/zaxbysauce/opencode-swarm/commit/ae49bc04f4bf219275c4801bfb92dccd07eaf962))
* resolve all biome lint errors to restore CI green ([2b19afc](https://github.com/zaxbysauce/opencode-swarm/commit/2b19afcbc1e8b1c8628a50ba6bd89a328b2150a5))
* resolve biome lint errors in regex utility and phase-complete ([bc2a2ac](https://github.com/zaxbysauce/opencode-swarm/commit/bc2a2acfb555e7bf16a0f8072a6cac71fde2295d))
* resolve CI typecheck failure G�� scope afterCoder in delegation-gate ([1f1c6bf](https://github.com/zaxbysauce/opencode-swarm/commit/1f1c6bf028a30be039bc2ec6f8b4c48b2c080ade))
* resolve path before isSourceCodePath check, fix test gate setup ([d16df29](https://github.com/zaxbysauce/opencode-swarm/commit/d16df2936a0cdc63713ada655c5189d92d368157))
* resolve path before isSourceCodePath check, fix test gate setup ([d498cc0](https://github.com/zaxbysauce/opencode-swarm/commit/d498cc0c171fb19796dadc8cea482824540829d5))
* resolve phase_complete fallback regressions affecting task status flow ([f908425](https://github.com/zaxbysauce/opencode-swarm/commit/f908425906e02c8d2fa8378fad8ec14e97a1091a))
* resolve TypeScript CI failures ([e752163](https://github.com/zaxbysauce/opencode-swarm/commit/e75216340ceeb42374a5f628c3370cd1d277a39b))
* resolve v6.29.4 startup regression in knowledge-injector and phaGǪ ([#223](https://github.com/zaxbysauce/opencode-swarm/issues/223)) ([03c16bc](https://github.com/zaxbysauce/opencode-swarm/commit/03c16bcdf5e30179eda20eef403426dc18be7026))
* restore architect delegation and add gate status tool ([2223d95](https://github.com/zaxbysauce/opencode-swarm/commit/2223d954b635c769e3e1ecf3ba35f78b16f04a8e))
* restore architect delegation and add gate status tool ([ef8bcb2](https://github.com/zaxbysauce/opencode-swarm/commit/ef8bcb2e1d1ade91b704f1ba26779ac557de714f))
* restore architect delegation and add gate status tool ([8a655ea](https://github.com/zaxbysauce/opencode-swarm/commit/8a655ea7328da6acfd617b5b690000e182666604))
* restore delegation-gate task advancement after task calls ([04c5212](https://github.com/zaxbysauce/opencode-swarm/commit/04c521267daf9fd2bcabcdc7d6a7017d3738d860))
* restore delegation-gate task advancement after task calls ([8894427](https://github.com/zaxbysauce/opencode-swarm/commit/8894427e230d742d3b895a70ead027c4b53d1348))
* restore evidence compatibility and stale workflow expectation ([f91e69e](https://github.com/zaxbysauce/opencode-swarm/commit/f91e69eb1e49b53406699b0b936c023bac84b64a))
* restore evidence compatibility and stale workflow expectation ([2d91300](https://github.com/zaxbysauce/opencode-swarm/commit/2d91300ea733f5c04ae0281c40f7d27a72e116fb))
* restore evidence ID compatibility ([7c71e9a](https://github.com/zaxbysauce/opencode-swarm/commit/7c71e9acf5f6c0871262c0088bf792af7bccdc45))
* restore release-please trigger after non-conventional merge ([00302b3](https://github.com/zaxbysauce/opencode-swarm/commit/00302b34deef33b536de547df726094e1fc9fc5d))
* restore release-please trigger with conventional commit guidance ([4caa55b](https://github.com/zaxbysauce/opencode-swarm/commit/4caa55b7ba489bf73d67e9996a1722582f4f1f06))
* revert monorepo config, broaden evidence guardrail, prefer directArgs task_id, relax task granularity ([#208](https://github.com/zaxbysauce/opencode-swarm/issues/208)) ([c9b8e9a](https://github.com/zaxbysauce/opencode-swarm/commit/c9b8e9a78da54b24f8742a0e67104cee4cb32e15))
* route advisory hook messages into LLM context via pendingAdvisoryMessages queue ([#214](https://github.com/zaxbysauce/opencode-swarm/issues/214)) ([48fcb0d](https://github.com/zaxbysauce/opencode-swarm/commit/48fcb0d75310e4978c632c2141161faac8b8541d))
* seed task workflow state in new sessions during cross-session propagation ([1b49604](https://github.com/zaxbysauce/opencode-swarm/commit/1b496042b581634adc53a0bcbaf7b4e9e99a4cee))
* seed task workflow state in new sessions during cross-session propagation ([2c51514](https://github.com/zaxbysauce/opencode-swarm/commit/2c5151477866411e0dfb461b71d234a50d893f15))
* silent catch blocks in delegation-gate now log warnings; gate heuristic checks on coder delegation; fix [ ] sanitization ([b28dae1](https://github.com/zaxbysauce/opencode-swarm/commit/b28dae1e860a0f25b44181b0019aaae59b7169fe))
* state machine never advances on default config and CLI writes wrong config file ([#81](https://github.com/zaxbysauce/opencode-swarm/issues/81) [#84](https://github.com/zaxbysauce/opencode-swarm/issues/84)) ([ac8dffa](https://github.com/zaxbysauce/opencode-swarm/commit/ac8dffaaf6fb7c94675fa22621125cc420c20c57))
* state machine never advances on default config and CLI writes wrong config file ([#81](https://github.com/zaxbysauce/opencode-swarm/issues/81) [#84](https://github.com/zaxbysauce/opencode-swarm/issues/84)) ([9023b40](https://github.com/zaxbysauce/opencode-swarm/commit/9023b406527469672c644bb39610dae1e4fcd8e7))
* suppress repeated violation warnings and route all guardrail guidance to system messages ([9500d72](https://github.com/zaxbysauce/opencode-swarm/commit/9500d729353984d8732cb6f029216ec4fe626f38))
* surface Curator status in diagnose and docs ([#218](https://github.com/zaxbysauce/opencode-swarm/issues/218)) ([7729ffe](https://github.com/zaxbysauce/opencode-swarm/commit/7729ffecf14637d8c3cf5a56f139208c630e620e))
* sync active task identity for durable evidence ([f2f7291](https://github.com/zaxbysauce/opencode-swarm/commit/f2f729195b66bdaa0fedf200c0d45dc6078b953c))
* sync active task identity for durable evidence ([058e036](https://github.com/zaxbysauce/opencode-swarm/commit/058e0366769a85ac27a1d29596ca23ca9838afc6))
* test isolation - use DI for curator runner, loosen drift path traversal assertion ([e334e7d](https://github.com/zaxbysauce/opencode-swarm/commit/e334e7d461ad322b13d03765bf5c9531981b70c5))
* **tests:** always write explicit curator config in test helper to prevent user config leak ([d0543f4](https://github.com/zaxbysauce/opencode-swarm/commit/d0543f457488d59e42cdbd7dc6aa6562584603f2))
* **tests:** always write explicit curator config to prevent user config leak ([1e6a571](https://github.com/zaxbysauce/opencode-swarm/commit/1e6a571a009b3cd82d1ecb31a1c29b8024842e5b))
* **tests:** correct phase_complete adversarial test expectations for RETROSPECTIVE_MISSING behavior ([bc0383f](https://github.com/zaxbysauce/opencode-swarm/commit/bc0383ff14577e4f4fd18152d001c6c41c5500bf))
* **tests:** replace .resolves.not.toThrow() with Bun-compatible await pattern ([dd31ca5](https://github.com/zaxbysauce/opencode-swarm/commit/dd31ca5ee5b45489ef9ab0f09380a601d9dd737c))
* **tests:** replace .resolves.not.toThrow() with Bun-compatible await pattern ([d98173d](https://github.com/zaxbysauce/opencode-swarm/commit/d98173d99892f390b68e4cdae98bd7fbdac1cac7))
* tool hardening and Windows CI native-dep removal ([e6155e0](https://github.com/zaxbysauce/opencode-swarm/commit/e6155e09bed9705c1970c6b0d61b16ef6b24d804))
* tool-based task gate evidence store (Issue [#146](https://github.com/zaxbysauce/opencode-swarm/issues/146)) ([c2a34c2](https://github.com/zaxbysauce/opencode-swarm/commit/c2a34c213afdb67067656b91354bae62d4eda57e))
* tool-based task gate evidence store (Issues [#146](https://github.com/zaxbysauce/opencode-swarm/issues/146), [#145](https://github.com/zaxbysauce/opencode-swarm/issues/145)) ([37cedaf](https://github.com/zaxbysauce/opencode-swarm/commit/37cedafc091ab9839ad222f6d4c52031829b0f92))
* **tools:** expose update_task_status and write_retro, repair retro compatibility, harden architect prompt ([694dd16](https://github.com/zaxbysauce/opencode-swarm/commit/694dd1656bd34dc5ffbfac71c0587bd898c6b9a0))
* update test expectations to match wired detectors and hardened safety guards ([6f50f6e](https://github.com/zaxbysauce/opencode-swarm/commit/6f50f6e3246c2a5555ee65e74ec757f1da0b600b))
* use directory instead of process.cwd() in delegation-gate fallback evidence path ([3aef904](https://github.com/zaxbysauce/opencode-swarm/commit/3aef904459c470bbfe30c6e873ef03a50b3474cf))
* use dynamic agent prefix in system-enhancer injected prompt text ([1873088](https://github.com/zaxbysauce/opencode-swarm/commit/187308862fc99897e8515e786e332e63baaf7d94))
* use workspace directory as cwd for all subprocess calls ([5e24335](https://github.com/zaxbysauce/opencode-swarm/commit/5e243354e3f7828c7537e9d69b4e65261025173e))
* use workspace directory as cwd for all subprocess calls ([3d855b6](https://github.com/zaxbysauce/opencode-swarm/commit/3d855b6f012c49543b86a40509cb749de63cbfcb))
* widen gate recovery scan for pure-verification and code-organization tasks ([865a8cf](https://github.com/zaxbysauce/opencode-swarm/commit/865a8cfa33d4b610d2b0da79cab10460039783b9))


### Reverts

* undo direct push of architect delegation and gate status hotfix ([326b323](https://github.com/zaxbysauce/opencode-swarm/commit/326b323eab6b60e9c23d5fbf34fb338b72ca0553))

## [6.29.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.29.6...v6.29.7) (2026-03-20)


### Bug Fixes

* remove redundant reconcileTaskStatesFromPlan causing startup throw-loop in v6.29.6 ([#227](https://github.com/zaxbysauce/opencode-swarm/issues/227)) ([f6ddf69](https://github.com/zaxbysauce/opencode-swarm/commit/f6ddf6906de614769956c6b87ed51f224dbefc1b))

## [6.29.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.29.5...v6.29.6) (2026-03-20)


### Bug Fixes

* eliminate rehydration race and evidence/snapshot merge conflict ([#225](https://github.com/zaxbysauce/opencode-swarm/issues/225)) ([92a1cf4](https://github.com/zaxbysauce/opencode-swarm/commit/92a1cf40fcb3e59528271704f82b2d082b29e53b))

## [6.29.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.29.4...v6.29.5) (2026-03-20)


### Bug Fixes

* resolve v6.29.4 startup regression in knowledge-injector and phaGǪ ([#223](https://github.com/zaxbysauce/opencode-swarm/issues/223)) ([03c16bc](https://github.com/zaxbysauce/opencode-swarm/commit/03c16bcdf5e30179eda20eef403426dc18be7026))

## [6.29.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.29.3...v6.29.4) (2026-03-20)


### Bug Fixes

* regression sweep gate, test task dedup, gated full-suite, and curator wiring ([#220](https://github.com/zaxbysauce/opencode-swarm/issues/220)) ([6dc331d](https://github.com/zaxbysauce/opencode-swarm/commit/6dc331d63ad3dba7387510db5f6c89ec50f0fad5))

## [6.29.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.29.2...v6.29.3) (2026-03-19)


### Bug Fixes

* surface Curator status in diagnose and docs ([#218](https://github.com/zaxbysauce/opencode-swarm/issues/218)) ([7729ffe](https://github.com/zaxbysauce/opencode-swarm/commit/7729ffecf14637d8c3cf5a56f139208c630e620e))

## [6.29.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.29.1...v6.29.2) (2026-03-19)

### Features

* multi-language incremental-verify with Go/Rust/C#/Python detection, spawnAsync portability, slop-detector hardening, evidence phase_number fix ([#215](https://github.com/zaxbysauce/opencode-swarm/issues/215)) ([4f59ac4](https://github.com/zaxbysauce/opencode-swarm/commit/4f59ac4a1fc4ec5df7d81f15c0ba1c93d7c5b3f8))

### Bug Fixes

* evidence-schema phase_number minimum from 0 to 1 G�� Phase 0 never valid ([4f59ac4](https://github.com/zaxbysauce/opencode-swarm/commit/4f59ac4a1fc4ec5df7d81f15c0ba1c93d7c5b3f8))
* language-agnostic portability for incremental-verify and slop-detector hooks (v6.29.2) ([#216](https://github.com/zaxbysauce/opencode-swarm/issues/216)) ([d2e5335](https://github.com/zaxbysauce/opencode-swarm/commit/d2e5335fe211d19236dcc854d2ff13570c8ca567))

## [6.29.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.29.0...v6.29.1) (2026-03-19)


### Bug Fixes

* route advisory hook messages into LLM context via pendingAdvisoryMessages queue ([#214](https://github.com/zaxbysauce/opencode-swarm/issues/214)) ([48fcb0d](https://github.com/zaxbysauce/opencode-swarm/commit/48fcb0d75310e4978c632c2141161faac8b8541d))

## [6.29.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.28.1...v6.29.0) (2026-03-19)


### Features

* self-correcting workflow hooks, context compaction, and tech debt cleanup ([#212](https://github.com/zaxbysauce/opencode-swarm/issues/212)) ([8fd18c9](https://github.com/zaxbysauce/opencode-swarm/commit/8fd18c9f69d7d37016bab300814f825784db3f1a))

## [6.28.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.28.0...v6.28.1) (2026-03-18)


### Bug Fixes

* prefer local node_modules/.bin over global npx for linter detection ([#209](https://github.com/zaxbysauce/opencode-swarm/issues/209)) ([9799dca](https://github.com/zaxbysauce/opencode-swarm/commit/9799dcae85ac0549b88efa7ab79fbf3300451b18))

## [6.28.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.27.1...v6.28.0) (2026-03-17)


### Features

* add next pre-release pipeline for v7.0 beta testing ([a35ebb4](https://github.com/zaxbysauce/opencode-swarm/commit/a35ebb477acd08baadf19437995a97aafbaf93f9))


### Bug Fixes

* harden evidence guard G�� case-insensitive, length-bound, double-slash safe ([3873a21](https://github.com/zaxbysauce/opencode-swarm/commit/3873a21f17783462014099e311a92bd82159713f))
* revert monorepo config, broaden evidence guardrail, prefer directArgs task_id, relax task granularity ([#208](https://github.com/zaxbysauce/opencode-swarm/issues/208)) ([c9b8e9a](https://github.com/zaxbysauce/opencode-swarm/commit/c9b8e9a78da54b24f8742a0e67104cee4cb32e15))

## [6.27.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.27.0...v6.27.1) (2026-03-15)


### Bug Fixes

* widen gate recovery scan for pure-verification and code-organization tasks ([865a8cf](https://github.com/zaxbysauce/opencode-swarm/commit/865a8cfa33d4b610d2b0da79cab10460039783b9))

## [6.27.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.26.0...v6.27.0) (2026-03-14)


### Features

* add Curator background analysis system with phase-level drift detection and knowledge injection ([8cf8d07](https://github.com/zaxbysauce/opencode-swarm/commit/8cf8d07ed8383948288fed53b31c6c0d0f8dfc91))
* **agents:** add defensive coding rules and error handling to coder (C1, C2, X3, X4) ([cbb2220](https://github.com/zaxbysauce/opencode-swarm/commit/cbb22202ecd289b824335abb6d99aacc66ffa87c))
* **agents:** add differential review focus and structured reasoning to reviewer (R1, R2, X3, X4) ([45e9069](https://github.com/zaxbysauce/opencode-swarm/commit/45e9069f90609787d36a7e089e7f3b5a1dd8cde2))
* **agents:** add documentation scope rules to docs (D1, X3, X4) ([e39d22b](https://github.com/zaxbysauce/opencode-swarm/commit/e39d22b9a16e57289a08b3288f5e8f573453f738))
* **agents:** add research protocol and confidence calibration to sme (S1, X3, X4) ([b1f250d](https://github.com/zaxbysauce/opencode-swarm/commit/b1f250d00ba31f20d9265a2a0dad2f9c949c5d3c))
* **agents:** add structured codebase analysis protocol to explorer (E1, X3, X4) ([b2d346c](https://github.com/zaxbysauce/opencode-swarm/commit/b2d346c8867a62e891d63d54768be29bba6a0b31))
* **agents:** complete audit phase 4-6 G�� remaining 13 deferred items ([d4001fa](https://github.com/zaxbysauce/opencode-swarm/commit/d4001fa0e07d94f429e59a3003078826bc052c66))
* **agents:** complete audit phase 4-6 G�� remaining 13 deferred items ([d60f3e2](https://github.com/zaxbysauce/opencode-swarm/commit/d60f3e2e0b176c52a8182b1c09d0ae66abdd8ce9))
* **agents:** overhaul test-engineer prompt (T1-T4, X3, X4) ([b830f91](https://github.com/zaxbysauce/opencode-swarm/commit/b830f91ae2b82833607274227484b42977ab2293))
* **gate-enforcement:** add per-task state machine, scope declaration, and hard blocks ([a1ab8ad](https://github.com/zaxbysauce/opencode-swarm/commit/a1ab8adb8378b3402c97184328e61442fd80774f))
* **gate-enforcement:** per-task state machine, scope declaration, and hard blocks (v6.21) ([90324cf](https://github.com/zaxbysauce/opencode-swarm/commit/90324cf53a88a7ad0132f9d8786b084d3e95e035))
* implement glob/path exclude patterns and .secretscanignore support for secretscan ([4271898](https://github.com/zaxbysauce/opencode-swarm/commit/42718983db6f6bed160990a52c0906c3ac886da3))
* implement session durability and Turbo Mode controls (v6.26) ([a87eb95](https://github.com/zaxbysauce/opencode-swarm/commit/a87eb95065985e82f9a158e24cd64dc6dc2902df))
* **secretscan:** glob/path exclude patterns and .secretscanignore support ([4a3a91a](https://github.com/zaxbysauce/opencode-swarm/commit/4a3a91a613710a599831b1f159bf62ece963c957))
* session durability and Turbo Mode controls (v6.26) ([9d7eb32](https://github.com/zaxbysauce/opencode-swarm/commit/9d7eb32f0a69c06e5566d75c4620c023d7a71cfd))
* v6.19.0 G�� Prompt-Quality & Adversarial Robustness Update ([0fdf2e8](https://github.com/zaxbysauce/opencode-swarm/commit/0fdf2e818846a0f2c66b8ff42cd650b8d923f0c1))
* **v6.20:** add AST diffing, parallelism framework, PR gate, checkpoint extension, agent output, skill versioning, and context efficiency ([f13ea28](https://github.com/zaxbysauce/opencode-swarm/commit/f13ea285cb862dc0e5dae5e641b560bd5c0ffac5))
* **v6.20:** AST diffing, parallelism framework, PR gate, checkpoint extension, agent output, skill versioning ([d6acce7](https://github.com/zaxbysauce/opencode-swarm/commit/d6acce7dd3fe559e74fc0abde479f39e4678be8f))


### Bug Fixes

* add {{AGENT_PREFIX}} to remaining bare architect reference in FOR tag example ([6545fe0](https://github.com/zaxbysauce/opencode-swarm/commit/6545fe080cd302d5a189aff9439e68e71964863b))
* add handoff command, run memory service, and context budget guard ([efa334c](https://github.com/zaxbysauce/opencode-swarm/commit/efa334cd2e6435eda93176f3f3325a6e1d21d895))
* add handoff command, run memory, and context budget guard ([1118edb](https://github.com/zaxbysauce/opencode-swarm/commit/1118edbac57535eb83552251adb8eddffc264cca))
* **agents:** align prompt contracts with audit intent ([1999097](https://github.com/zaxbysauce/opencode-swarm/commit/19990975925bf61facb448b0b24472e09df870f4))
* **agents:** escape backticks in coder and docs template literals ([2f4faf4](https://github.com/zaxbysauce/opencode-swarm/commit/2f4faf4f8522f77c9d84ea83aca52c5d176bfeac))
* align agent prompt contracts and tests ([c5a906e](https://github.com/zaxbysauce/opencode-swarm/commit/c5a906e9c33d3e4a37aa4f515a55ee14e6cfea4f))
* align gate evidence fixes with tracked dist output ([cb1405a](https://github.com/zaxbysauce/opencode-swarm/commit/cb1405ade97705b86a1664ea019502760507ad3e))
* align prompt drift contracts and tests ([3d94e0f](https://github.com/zaxbysauce/opencode-swarm/commit/3d94e0fce3fc3e2b8668a48ab190f6012ef9faca))
* align tests with wired detectors and hardened interactive safety gates ([5c9701e](https://github.com/zaxbysauce/opencode-swarm/commit/5c9701e8793bd0d807be27d2623c155851dd67ab))
* **architect:** tier QA gates to reduce low-risk churn ([5e38b05](https://github.com/zaxbysauce/opencode-swarm/commit/5e38b05a492c72b823abf17874a155c9d74618aa))
* **build:** remove misplaced src test artifact breaking declarations ([3bee31e](https://github.com/zaxbysauce/opencode-swarm/commit/3bee31ea841b6af5773478f2c514892666be10bb))
* centralize regex safety with escapeRegex/simpleGlobToRegex utilities ([2139031](https://github.com/zaxbysauce/opencode-swarm/commit/2139031404d2573d92b631408df5be66042d488b))
* centralize regex safety with escapeRegex/simpleGlobToRegex utilities ([efd034d](https://github.com/zaxbysauce/opencode-swarm/commit/efd034dd13eada386e15a3d259a37fa4269ec235))
* **ci:** remove native tree-sitter devDeps that compiled from source on Windows ([9138137](https://github.com/zaxbysauce/opencode-swarm/commit/9138137309f81ae2ac4c2287f7da436d4f5446a7))
* clean up remaining workflow tech debt ([5b8cabc](https://github.com/zaxbysauce/opencode-swarm/commit/5b8cabc5f605d5764ca3faff27066a028f173f72))
* clean up remaining workflow tech debt ([e052c3d](https://github.com/zaxbysauce/opencode-swarm/commit/e052c3d51f121202b45350dd7c43ecd6dd35761b))
* code review group A G�� JSON safety, regex escaping, directory threading ([590df9a](https://github.com/zaxbysauce/opencode-swarm/commit/590df9a4ca8bb0811ea0396691b4cb28a9598e57))
* complete remaining workflow reliability hotfixes ([a88d0a8](https://github.com/zaxbysauce/opencode-swarm/commit/a88d0a8970663bc3e787f9cd04098dd06d91197c))
* complete remaining workflow reliability hotfixes ([d76fa58](https://github.com/zaxbysauce/opencode-swarm/commit/d76fa586bd5c846a4d823ce3d2999edaaa78f225))
* correct broken anchor in docs/configuration.md ([40daacc](https://github.com/zaxbysauce/opencode-swarm/commit/40daaccd0a63ab81d876613e07a9c26f84af0b60))
* correct broken anchor in docs/configuration.md to #configuration-reference ([169b4c7](https://github.com/zaxbysauce/opencode-swarm/commit/169b4c756e50d1d794e44de92cdd7d4a7183bff3))
* delegation-gate fallback evidence writes use process.cwd() instead of directory ([b163737](https://github.com/zaxbysauce/opencode-swarm/commit/b16373712cefa323c760aa0d368d3c44dc519af2))
* **dist:** rebuild dist after lint fixes ([fb5be58](https://github.com/zaxbysauce/opencode-swarm/commit/fb5be5821387815798f99744a35cc0cfc168b4e8))
* **dist:** rebuild dist artifacts for cwd fixes and delegation-gate additions ([6ed7a5b](https://github.com/zaxbysauce/opencode-swarm/commit/6ed7a5b9169f0130997bac6cbcf90a48c4064cbd))
* **dist:** rebuild dist artifacts for update_task_status and write_retro tool additions ([03eb93a](https://github.com/zaxbysauce/opencode-swarm/commit/03eb93ac5bb5ef096bcb3a339cfb3351358abb27))
* expose update_task_status and write_retro tools, repair retro compatibility ([ec96421](https://github.com/zaxbysauce/opencode-swarm/commit/ec964215369bae5226e2c0cbb0abf46fce37e485))
* gate warn() behind DEBUG and block direct plan.md writes ([4763f25](https://github.com/zaxbysauce/opencode-swarm/commit/4763f25f29405930b2fe91ecfe7e6f44dc7f98f9))
* gate warn() behind DEBUG and block direct plan.md writes ([36897b1](https://github.com/zaxbysauce/opencode-swarm/commit/36897b1236994a2ac0013b299679ee787606114e))
* harden interactive test runner safety gates ([0a1e66e](https://github.com/zaxbysauce/opencode-swarm/commit/0a1e66e232a6895cc8dc3d49fa811c9588d5c731))
* harden interactive test runner safety gates ([3b489f4](https://github.com/zaxbysauce/opencode-swarm/commit/3b489f46e248bcc4dccd78cf6d62395a63a34718))
* harden JSON.parse, escape regex injection, thread directory into pipeline-tracker ([20b1163](https://github.com/zaxbysauce/opencode-swarm/commit/20b1163f1ca0925ef53aec65018545b7af9d2974))
* harden phase_complete agent aggregation and warnings ([cd5b202](https://github.com/zaxbysauce/opencode-swarm/commit/cd5b20257addf7019226764358810a6a10fdf73e))
* harden pre_check_batch, diff, glob, placeholder-scan, and sast-scan ([11c40f5](https://github.com/zaxbysauce/opencode-swarm/commit/11c40f5a1d4886a9c88c2403b563a74c6a5a8dda))
* honor qa_gates reviewer override in catastrophic phase checks ([17d2e79](https://github.com/zaxbysauce/opencode-swarm/commit/17d2e793dd9e62736d2b2d9c7697fa7eb6c79626))
* honor reviewer qa override in catastrophic checks ([c46b3da](https://github.com/zaxbysauce/opencode-swarm/commit/c46b3daa853049a6d2f0c3128e36e28c6fda0a6f))
* **hotfix-78:** summarization verification, gate-state wiring, and plan-state guard hardening ([1bc62e8](https://github.com/zaxbysauce/opencode-swarm/commit/1bc62e8993c2307e35bcd00dc836e531f044de63))
* **hotfix-78:** summarization verification, gate-state wiring, and plan-state guard hardening ([a42f4f1](https://github.com/zaxbysauce/opencode-swarm/commit/a42f4f1298b04518f1be8d7ca23825f201b518b7))
* implement issues [#145](https://github.com/zaxbysauce/opencode-swarm/issues/145) and [#146](https://github.com/zaxbysauce/opencode-swarm/issues/146) task/phase status handling ([e62749e](https://github.com/zaxbysauce/opencode-swarm/commit/e62749e8739faacbd66f935a83f609c4f6436649))
* **issue-124:** checkReviewerGate skips corrupt sessions; fix mock leakage in phase-monitor tests ([dc1da81](https://github.com/zaxbysauce/opencode-swarm/commit/dc1da8126aa4b3f53f528330404b48a3f728c68f))
* **lint:** remove CI-blocking biome errors in hooks ([3e8fe80](https://github.com/zaxbysauce/opencode-swarm/commit/3e8fe80bad25c2c4df6758c98798b7b4ac45ebe7))
* **lint:** replace control character regex literal with RegExp constructor to fix noControlCharactersInRegex CI error ([0673429](https://github.com/zaxbysauce/opencode-swarm/commit/0673429f3247dfee94f4e0a8c7194bc06264ced1))
* **lint:** resolve 5 biome errors introduced by Phase 1-4 hardening ([9dacdf3](https://github.com/zaxbysauce/opencode-swarm/commit/9dacdf360db80c4fb0e4bfd4e42d6dbde6ceb701))
* **lint:** resolve biome lint errors to unblock CI ([1aefafb](https://github.com/zaxbysauce/opencode-swarm/commit/1aefafb7ef46dbc84cd23c028fac6591a31c1fa0))
* move violation warnings to system messages and suppress repeated self-coding alerts ([e1d55b9](https://github.com/zaxbysauce/opencode-swarm/commit/e1d55b9303c7fd6e12b8f1d8ad46ef26aa51a50b))
* normalize bare agent name references in prompts to use {{AGENT_PREFIX}} ([efeb4bf](https://github.com/zaxbysauce/opencode-swarm/commit/efeb4bf099409151fa80ccadf1f319ceb8ce1eea))
* normalize prefixed agent names in isAgentDelegation to unblock QA gates for non-default swarms ([4ec0fc6](https://github.com/zaxbysauce/opencode-swarm/commit/4ec0fc6cd24cdca2ae32472ddec132e2b4c0263d))
* normalize subagent_type with stripKnownSwarmPrefix in isAgentDelegation to support prefixed agents like mega_reviewer/mega_test_engineer ([44eb706](https://github.com/zaxbysauce/opencode-swarm/commit/44eb706aa48107d86f3c2ec1d63a12d52d75ca9f))
* normalize task handoff and clarify architect setup ([c4c5cbb](https://github.com/zaxbysauce/opencode-swarm/commit/c4c5cbb8f127008823471055df9749cee9a202c3))
* normalize task tool name for architect handoff ([c832728](https://github.com/zaxbysauce/opencode-swarm/commit/c832728e533854d7da7e615692254e92913f4a6b))
* pass explicit directories to delegation gate tests ([3a798d4](https://github.com/zaxbysauce/opencode-swarm/commit/3a798d477f8d7f4fd2674867e1f6aca2e61ee203))
* pass explicit directories to delegation gate tests ([6d722bb](https://github.com/zaxbysauce/opencode-swarm/commit/6d722bb5c79a837a77ed4025a48b7a9c8343e121))
* persist phaseAgentsDispatched across session restarts for phase_complete ([9b8d53e](https://github.com/zaxbysauce/opencode-swarm/commit/9b8d53ead540dacad19b2edccf6b41b4276f2926))
* persist phaseAgentsDispatched across session restarts for phase_complete ([bb1e068](https://github.com/zaxbysauce/opencode-swarm/commit/bb1e0688116fea45068f217da127c3ff8ed8e0d8))
* persist taskWorkflowStates in session snapshots and reconcile states from plan (Issue [#81](https://github.com/zaxbysauce/opencode-swarm/issues/81)) ([d5c3637](https://github.com/zaxbysauce/opencode-swarm/commit/d5c36376dee5d0db5bf19d6047f3bad346f086dd))
* phase completion reliability and workspace validation hardening ([4051d14](https://github.com/zaxbysauce/opencode-swarm/commit/4051d14b71d5f5cce5b8f479c534eac8817d436a))
* phase completion reliability and workspace validation hardening ([600e9bb](https://github.com/zaxbysauce/opencode-swarm/commit/600e9bb158e98f30e375ce784271f561492bcf98))
* phase_complete updates plan.json on success and adds completed-task fallback for agent requirements ([07c001d](https://github.com/zaxbysauce/opencode-swarm/commit/07c001d470152de7743ebd4bd8dc1d3f99af645b))
* phase_complete updates plan.json on success and adds completed-task fallback for agent requirements ([14888eb](https://github.com/zaxbysauce/opencode-swarm/commit/14888ebfc54d734e6f35ee114ae6b8efedc76401))
* plumb ToolContext.sessionID into phase_complete to fix cross-session tracking ([be22929](https://github.com/zaxbysauce/opencode-swarm/commit/be22929273309b22876e6d612263bb007ebce4d3))
* plumb ToolContext.sessionID into phase_complete to fix cross-session tracking ([e7f898e](https://github.com/zaxbysauce/opencode-swarm/commit/e7f898e1f43cbd83f20b9511a9afec88489dda26)), closes [#89](https://github.com/zaxbysauce/opencode-swarm/issues/89)
* read subagent_type from input.args in tool.execute.after hook ([87a0b1f](https://github.com/zaxbysauce/opencode-swarm/commit/87a0b1f406a2db367e5c04783534be812f11c62a))
* read subagent_type from input.args in tool.execute.after hook ([045c69d](https://github.com/zaxbysauce/opencode-swarm/commit/045c69d5ed2c7046963b25f2a1f28fd57f452803))
* reconcile evidence handling and contain test scope ([cea26ec](https://github.com/zaxbysauce/opencode-swarm/commit/cea26ec1aa5754d5a8b213d4c13a05fd658978b7))
* reconcile evidence handling and contain test scope ([8ebf15a](https://github.com/zaxbysauce/opencode-swarm/commit/8ebf15a4e84685feda136dce66421c9c6076683a))
* record explorer and sme gate evidence ([f3e60de](https://github.com/zaxbysauce/opencode-swarm/commit/f3e60de2a096450d6302b2a19a68180b8a500c08))
* record explorer and sme gate evidence ([833cced](https://github.com/zaxbysauce/opencode-swarm/commit/833cced7a61a1fb5cba004a8cbcef1dbff4b4c81))
* recover task state from delegation chains before gate check ([a6e3574](https://github.com/zaxbysauce/opencode-swarm/commit/a6e3574048996b4b60aa285692ddb064bfb76390))
* **release:** realign release-please baseline to v6.19.0 ([02c505a](https://github.com/zaxbysauce/opencode-swarm/commit/02c505a0aa73aca0c9a96c288f04dc6d3cbdedf2))
* remove debug console.log, fix advanceTaskState guard, move batch warnings to system messages ([8f38933](https://github.com/zaxbysauce/opencode-swarm/commit/8f38933575b4ae809e9aa15477b55aa20df860cd))
* remove platform guard from Windows device path check in declare-scope ([10f1b1f](https://github.com/zaxbysauce/opencode-swarm/commit/10f1b1f71f0efb149cf0ed54948288fb46170cbb))
* remove platform guard from Windows device path check in declare-scope ([8aef2c6](https://github.com/zaxbysauce/opencode-swarm/commit/8aef2c6e5379f02a121664e6c2a01ebd4f054377))
* replace bare reviewer/test_engineer agent name references with {{AGENT_PREFIX}} in architect prompt ([e34fdab](https://github.com/zaxbysauce/opencode-swarm/commit/e34fdab4719289bb6e9731ea532de2394a707852))
* resolve .swarm output dir against project root in sbom_generate ([af49bd5](https://github.com/zaxbysauce/opencode-swarm/commit/af49bd5c4cbaeef8700c2aa5783fdad02409c86d))
* resolve .swarm output directory against project root in sbom-generate ([4e5a210](https://github.com/zaxbysauce/opencode-swarm/commit/4e5a210185577f46d65177f05de31f84069e75f4))
* resolve 26 test failures from knowledge system audit ([5bda121](https://github.com/zaxbysauce/opencode-swarm/commit/5bda12182a1210de2f4b9c8c796c728d50f7d9e6))
* resolve all 26 test failures in knowledge system audit ([ae49bc0](https://github.com/zaxbysauce/opencode-swarm/commit/ae49bc04f4bf219275c4801bfb92dccd07eaf962))
* resolve all biome lint errors to restore CI green ([2b19afc](https://github.com/zaxbysauce/opencode-swarm/commit/2b19afcbc1e8b1c8628a50ba6bd89a328b2150a5))
* resolve biome lint errors in regex utility and phase-complete ([bc2a2ac](https://github.com/zaxbysauce/opencode-swarm/commit/bc2a2acfb555e7bf16a0f8072a6cac71fde2295d))
* resolve CI typecheck failure G�� scope afterCoder in delegation-gate ([1f1c6bf](https://github.com/zaxbysauce/opencode-swarm/commit/1f1c6bf028a30be039bc2ec6f8b4c48b2c080ade))
* resolve path before isSourceCodePath check, fix test gate setup ([d16df29](https://github.com/zaxbysauce/opencode-swarm/commit/d16df2936a0cdc63713ada655c5189d92d368157))
* resolve path before isSourceCodePath check, fix test gate setup ([d498cc0](https://github.com/zaxbysauce/opencode-swarm/commit/d498cc0c171fb19796dadc8cea482824540829d5))
* resolve phase_complete fallback regressions affecting task status flow ([f908425](https://github.com/zaxbysauce/opencode-swarm/commit/f908425906e02c8d2fa8378fad8ec14e97a1091a))
* resolve TypeScript CI failures ([e752163](https://github.com/zaxbysauce/opencode-swarm/commit/e75216340ceeb42374a5f628c3370cd1d277a39b))
* restore architect delegation and add gate status tool ([2223d95](https://github.com/zaxbysauce/opencode-swarm/commit/2223d954b635c769e3e1ecf3ba35f78b16f04a8e))
* restore architect delegation and add gate status tool ([ef8bcb2](https://github.com/zaxbysauce/opencode-swarm/commit/ef8bcb2e1d1ade91b704f1ba26779ac557de714f))
* restore architect delegation and add gate status tool ([8a655ea](https://github.com/zaxbysauce/opencode-swarm/commit/8a655ea7328da6acfd617b5b690000e182666604))
* restore delegation-gate task advancement after task calls ([04c5212](https://github.com/zaxbysauce/opencode-swarm/commit/04c521267daf9fd2bcabcdc7d6a7017d3738d860))
* restore delegation-gate task advancement after task calls ([8894427](https://github.com/zaxbysauce/opencode-swarm/commit/8894427e230d742d3b895a70ead027c4b53d1348))
* restore evidence compatibility and stale workflow expectation ([f91e69e](https://github.com/zaxbysauce/opencode-swarm/commit/f91e69eb1e49b53406699b0b936c023bac84b64a))
* restore evidence compatibility and stale workflow expectation ([2d91300](https://github.com/zaxbysauce/opencode-swarm/commit/2d91300ea733f5c04ae0281c40f7d27a72e116fb))
* restore evidence ID compatibility ([7c71e9a](https://github.com/zaxbysauce/opencode-swarm/commit/7c71e9acf5f6c0871262c0088bf792af7bccdc45))
* restore release-please trigger after non-conventional merge ([00302b3](https://github.com/zaxbysauce/opencode-swarm/commit/00302b34deef33b536de547df726094e1fc9fc5d))
* restore release-please trigger with conventional commit guidance ([4caa55b](https://github.com/zaxbysauce/opencode-swarm/commit/4caa55b7ba489bf73d67e9996a1722582f4f1f06))
* seed task workflow state in new sessions during cross-session propagation ([1b49604](https://github.com/zaxbysauce/opencode-swarm/commit/1b496042b581634adc53a0bcbaf7b4e9e99a4cee))
* seed task workflow state in new sessions during cross-session propagation ([2c51514](https://github.com/zaxbysauce/opencode-swarm/commit/2c5151477866411e0dfb461b71d234a50d893f15))
* silent catch blocks in delegation-gate now log warnings; gate heuristic checks on coder delegation; fix [ ] sanitization ([b28dae1](https://github.com/zaxbysauce/opencode-swarm/commit/b28dae1e860a0f25b44181b0019aaae59b7169fe))
* state machine never advances on default config and CLI writes wrong config file ([#81](https://github.com/zaxbysauce/opencode-swarm/issues/81) [#84](https://github.com/zaxbysauce/opencode-swarm/issues/84)) ([ac8dffa](https://github.com/zaxbysauce/opencode-swarm/commit/ac8dffaaf6fb7c94675fa22621125cc420c20c57))
* state machine never advances on default config and CLI writes wrong config file ([#81](https://github.com/zaxbysauce/opencode-swarm/issues/81) [#84](https://github.com/zaxbysauce/opencode-swarm/issues/84)) ([9023b40](https://github.com/zaxbysauce/opencode-swarm/commit/9023b406527469672c644bb39610dae1e4fcd8e7))
* suppress repeated violation warnings and route all guardrail guidance to system messages ([9500d72](https://github.com/zaxbysauce/opencode-swarm/commit/9500d729353984d8732cb6f029216ec4fe626f38))
* sync active task identity for durable evidence ([f2f7291](https://github.com/zaxbysauce/opencode-swarm/commit/f2f729195b66bdaa0fedf200c0d45dc6078b953c))
* sync active task identity for durable evidence ([058e036](https://github.com/zaxbysauce/opencode-swarm/commit/058e0366769a85ac27a1d29596ca23ca9838afc6))
* test isolation - use DI for curator runner, loosen drift path traversal assertion ([e334e7d](https://github.com/zaxbysauce/opencode-swarm/commit/e334e7d461ad322b13d03765bf5c9531981b70c5))
* **tests:** always write explicit curator config in test helper to prevent user config leak ([d0543f4](https://github.com/zaxbysauce/opencode-swarm/commit/d0543f457488d59e42cdbd7dc6aa6562584603f2))
* **tests:** always write explicit curator config to prevent user config leak ([1e6a571](https://github.com/zaxbysauce/opencode-swarm/commit/1e6a571a009b3cd82d1ecb31a1c29b8024842e5b))
* **tests:** correct phase_complete adversarial test expectations for RETROSPECTIVE_MISSING behavior ([bc0383f](https://github.com/zaxbysauce/opencode-swarm/commit/bc0383ff14577e4f4fd18152d001c6c41c5500bf))
* **tests:** replace .resolves.not.toThrow() with Bun-compatible await pattern ([dd31ca5](https://github.com/zaxbysauce/opencode-swarm/commit/dd31ca5ee5b45489ef9ab0f09380a601d9dd737c))
* **tests:** replace .resolves.not.toThrow() with Bun-compatible await pattern ([d98173d](https://github.com/zaxbysauce/opencode-swarm/commit/d98173d99892f390b68e4cdae98bd7fbdac1cac7))
* tool hardening and Windows CI native-dep removal ([e6155e0](https://github.com/zaxbysauce/opencode-swarm/commit/e6155e09bed9705c1970c6b0d61b16ef6b24d804))
* tool-based task gate evidence store (Issue [#146](https://github.com/zaxbysauce/opencode-swarm/issues/146)) ([c2a34c2](https://github.com/zaxbysauce/opencode-swarm/commit/c2a34c213afdb67067656b91354bae62d4eda57e))
* tool-based task gate evidence store (Issues [#146](https://github.com/zaxbysauce/opencode-swarm/issues/146), [#145](https://github.com/zaxbysauce/opencode-swarm/issues/145)) ([37cedaf](https://github.com/zaxbysauce/opencode-swarm/commit/37cedafc091ab9839ad222f6d4c52031829b0f92))
* **tools:** expose update_task_status and write_retro, repair retro compatibility, harden architect prompt ([694dd16](https://github.com/zaxbysauce/opencode-swarm/commit/694dd1656bd34dc5ffbfac71c0587bd898c6b9a0))
* update test expectations to match wired detectors and hardened safety guards ([6f50f6e](https://github.com/zaxbysauce/opencode-swarm/commit/6f50f6e3246c2a5555ee65e74ec757f1da0b600b))
* use directory instead of process.cwd() in delegation-gate fallback evidence path ([3aef904](https://github.com/zaxbysauce/opencode-swarm/commit/3aef904459c470bbfe30c6e873ef03a50b3474cf))
* use dynamic agent prefix in system-enhancer injected prompt text ([1873088](https://github.com/zaxbysauce/opencode-swarm/commit/187308862fc99897e8515e786e332e63baaf7d94))
* use workspace directory as cwd for all subprocess calls ([5e24335](https://github.com/zaxbysauce/opencode-swarm/commit/5e243354e3f7828c7537e9d69b4e65261025173e))
* use workspace directory as cwd for all subprocess calls ([3d855b6](https://github.com/zaxbysauce/opencode-swarm/commit/3d855b6f012c49543b86a40509cb749de63cbfcb))


### Reverts

* undo direct push of architect delegation and gate status hotfix ([326b323](https://github.com/zaxbysauce/opencode-swarm/commit/326b323eab6b60e9c23d5fbf34fb338b72ca0553))

## [6.26.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.9...v6.26.0) (2026-03-14)


### Features

* implement session durability and Turbo Mode controls (v6.26) ([a87eb95](https://github.com/zaxbysauce/opencode-swarm/commit/a87eb95065985e82f9a158e24cd64dc6dc2902df))
* session durability and Turbo Mode controls (v6.26) ([9d7eb32](https://github.com/zaxbysauce/opencode-swarm/commit/9d7eb32f0a69c06e5566d75c4620c023d7a71cfd))


### Bug Fixes

* resolve TypeScript CI failures ([e752163](https://github.com/zaxbysauce/opencode-swarm/commit/e75216340ceeb42374a5f628c3370cd1d277a39b))

## [6.25.9](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.8...v6.25.9) (2026-03-14)


### Bug Fixes

* restore evidence compatibility and stale workflow expectation ([f91e69e](https://github.com/zaxbysauce/opencode-swarm/commit/f91e69eb1e49b53406699b0b936c023bac84b64a))
* restore evidence compatibility and stale workflow expectation ([2d91300](https://github.com/zaxbysauce/opencode-swarm/commit/2d91300ea733f5c04ae0281c40f7d27a72e116fb))

## [6.25.8](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.7...v6.25.8) (2026-03-14)


### Bug Fixes

* clean up remaining workflow tech debt ([5b8cabc](https://github.com/zaxbysauce/opencode-swarm/commit/5b8cabc5f605d5764ca3faff27066a028f173f72))
* clean up remaining workflow tech debt ([e052c3d](https://github.com/zaxbysauce/opencode-swarm/commit/e052c3d51f121202b45350dd7c43ecd6dd35761b))
* remove platform guard from Windows device path check in declare-scope ([10f1b1f](https://github.com/zaxbysauce/opencode-swarm/commit/10f1b1f71f0efb149cf0ed54948288fb46170cbb))
* remove platform guard from Windows device path check in declare-scope ([8aef2c6](https://github.com/zaxbysauce/opencode-swarm/commit/8aef2c6e5379f02a121664e6c2a01ebd4f054377))
* restore evidence ID compatibility ([7c71e9a](https://github.com/zaxbysauce/opencode-swarm/commit/7c71e9acf5f6c0871262c0088bf792af7bccdc45))

## [6.25.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.6...v6.25.7) (2026-03-14)


### Bug Fixes

* pass explicit directories to delegation gate tests ([3a798d4](https://github.com/zaxbysauce/opencode-swarm/commit/3a798d477f8d7f4fd2674867e1f6aca2e61ee203))
* pass explicit directories to delegation gate tests ([6d722bb](https://github.com/zaxbysauce/opencode-swarm/commit/6d722bb5c79a837a77ed4025a48b7a9c8343e121))

## [6.25.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.5...v6.25.6) (2026-03-14)


### Bug Fixes

* complete remaining workflow reliability hotfixes ([a88d0a8](https://github.com/zaxbysauce/opencode-swarm/commit/a88d0a8970663bc3e787f9cd04098dd06d91197c))
* complete remaining workflow reliability hotfixes ([d76fa58](https://github.com/zaxbysauce/opencode-swarm/commit/d76fa586bd5c846a4d823ce3d2999edaaa78f225))

## [6.25.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.4...v6.25.5) (2026-03-14)


### Bug Fixes

* sync active task identity for durable evidence ([f2f7291](https://github.com/zaxbysauce/opencode-swarm/commit/f2f729195b66bdaa0fedf200c0d45dc6078b953c))
* sync active task identity for durable evidence ([058e036](https://github.com/zaxbysauce/opencode-swarm/commit/058e0366769a85ac27a1d29596ca23ca9838afc6))

## [6.25.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.3...v6.25.4) (2026-03-13)


### Bug Fixes

* align tests with wired detectors and hardened interactive safety gates ([5c9701e](https://github.com/zaxbysauce/opencode-swarm/commit/5c9701e8793bd0d807be27d2623c155851dd67ab))
* harden interactive test runner safety gates ([0a1e66e](https://github.com/zaxbysauce/opencode-swarm/commit/0a1e66e232a6895cc8dc3d49fa811c9588d5c731))
* harden interactive test runner safety gates ([3b489f4](https://github.com/zaxbysauce/opencode-swarm/commit/3b489f46e248bcc4dccd78cf6d62395a63a34718))
* update test expectations to match wired detectors and hardened safety guards ([6f50f6e](https://github.com/zaxbysauce/opencode-swarm/commit/6f50f6e3246c2a5555ee65e74ec757f1da0b600b))

## [6.25.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.2...v6.25.3) (2026-03-13)


### Bug Fixes

* record explorer and sme gate evidence ([f3e60de](https://github.com/zaxbysauce/opencode-swarm/commit/f3e60de2a096450d6302b2a19a68180b8a500c08))
* record explorer and sme gate evidence ([833cced](https://github.com/zaxbysauce/opencode-swarm/commit/833cced7a61a1fb5cba004a8cbcef1dbff4b4c81))

## [6.25.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.1...v6.25.2) (2026-03-13)


### Bug Fixes

* delegation-gate fallback evidence writes use process.cwd() instead of directory ([b163737](https://github.com/zaxbysauce/opencode-swarm/commit/b16373712cefa323c760aa0d368d3c44dc519af2))
* reconcile evidence handling and contain test scope ([cea26ec](https://github.com/zaxbysauce/opencode-swarm/commit/cea26ec1aa5754d5a8b213d4c13a05fd658978b7))
* reconcile evidence handling and contain test scope ([8ebf15a](https://github.com/zaxbysauce/opencode-swarm/commit/8ebf15a4e84685feda136dce66421c9c6076683a))
* use directory instead of process.cwd() in delegation-gate fallback evidence path ([3aef904](https://github.com/zaxbysauce/opencode-swarm/commit/3aef904459c470bbfe30c6e873ef03a50b3474cf))

## [6.25.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.25.0...v6.25.1) (2026-03-13)


### Bug Fixes

* restore architect delegation and add gate status tool ([2223d95](https://github.com/zaxbysauce/opencode-swarm/commit/2223d954b635c769e3e1ecf3ba35f78b16f04a8e))
* restore architect delegation and add gate status tool ([ef8bcb2](https://github.com/zaxbysauce/opencode-swarm/commit/ef8bcb2e1d1ade91b704f1ba26779ac557de714f))
* restore architect delegation and add gate status tool ([8a655ea](https://github.com/zaxbysauce/opencode-swarm/commit/8a655ea7328da6acfd617b5b690000e182666604))


### Reverts

* undo direct push of architect delegation and gate status hotfix ([326b323](https://github.com/zaxbysauce/opencode-swarm/commit/326b323eab6b60e9c23d5fbf34fb338b72ca0553))

## [6.25.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.24.0...v6.25.0) (2026-03-13)


### Features

* **agents:** complete audit phase 4-6 G�� remaining 13 deferred items ([d4001fa](https://github.com/zaxbysauce/opencode-swarm/commit/d4001fa0e07d94f429e59a3003078826bc052c66))
* **agents:** complete audit phase 4-6 G�� remaining 13 deferred items ([d60f3e2](https://github.com/zaxbysauce/opencode-swarm/commit/d60f3e2e0b176c52a8182b1c09d0ae66abdd8ce9))


### Bug Fixes

* **agents:** align prompt contracts with audit intent ([1999097](https://github.com/zaxbysauce/opencode-swarm/commit/19990975925bf61facb448b0b24472e09df870f4))
* align prompt drift contracts and tests ([3d94e0f](https://github.com/zaxbysauce/opencode-swarm/commit/3d94e0fce3fc3e2b8668a48ab190f6012ef9faca))

## [6.24.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.23.2...v6.24.0) (2026-03-12)


### Features

* **agents:** add defensive coding rules and error handling to coder (C1, C2, X3, X4) ([cbb2220](https://github.com/zaxbysauce/opencode-swarm/commit/cbb22202ecd289b824335abb6d99aacc66ffa87c))
* **agents:** add differential review focus and structured reasoning to reviewer (R1, R2, X3, X4) ([45e9069](https://github.com/zaxbysauce/opencode-swarm/commit/45e9069f90609787d36a7e089e7f3b5a1dd8cde2))
* **agents:** add documentation scope rules to docs (D1, X3, X4) ([e39d22b](https://github.com/zaxbysauce/opencode-swarm/commit/e39d22b9a16e57289a08b3288f5e8f573453f738))
* **agents:** add research protocol and confidence calibration to sme (S1, X3, X4) ([b1f250d](https://github.com/zaxbysauce/opencode-swarm/commit/b1f250d00ba31f20d9265a2a0dad2f9c949c5d3c))
* **agents:** add structured codebase analysis protocol to explorer (E1, X3, X4) ([b2d346c](https://github.com/zaxbysauce/opencode-swarm/commit/b2d346c8867a62e891d63d54768be29bba6a0b31))
* **agents:** overhaul test-engineer prompt (T1-T4, X3, X4) ([b830f91](https://github.com/zaxbysauce/opencode-swarm/commit/b830f91ae2b82833607274227484b42977ab2293))


### Bug Fixes

* **agents:** escape backticks in coder and docs template literals ([2f4faf4](https://github.com/zaxbysauce/opencode-swarm/commit/2f4faf4f8522f77c9d84ea83aca52c5d176bfeac))
* align agent prompt contracts and tests ([c5a906e](https://github.com/zaxbysauce/opencode-swarm/commit/c5a906e9c33d3e4a37aa4f515a55ee14e6cfea4f))

## [6.23.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.23.1...v6.23.2) (2026-03-12)


### Bug Fixes

* align gate evidence fixes with tracked dist output ([cb1405a](https://github.com/zaxbysauce/opencode-swarm/commit/cb1405ade97705b86a1664ea019502760507ad3e))
* resolve CI typecheck failure G�� scope afterCoder in delegation-gate ([1f1c6bf](https://github.com/zaxbysauce/opencode-swarm/commit/1f1c6bf028a30be039bc2ec6f8b4c48b2c080ade))
* tool-based task gate evidence store (Issue [#146](https://github.com/zaxbysauce/opencode-swarm/issues/146)) ([c2a34c2](https://github.com/zaxbysauce/opencode-swarm/commit/c2a34c213afdb67067656b91354bae62d4eda57e))
* tool-based task gate evidence store (Issues [#146](https://github.com/zaxbysauce/opencode-swarm/issues/146), [#145](https://github.com/zaxbysauce/opencode-swarm/issues/145)) ([37cedaf](https://github.com/zaxbysauce/opencode-swarm/commit/37cedafc091ab9839ad222f6d4c52031829b0f92))

## [6.23.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.23.0...v6.23.1) (2026-03-12)


### Bug Fixes

* recover task state from delegation chains before gate check ([a6e3574](https://github.com/zaxbysauce/opencode-swarm/commit/a6e3574048996b4b60aa285692ddb064bfb76390))

## [6.23.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.21...v6.23.0) (2026-03-12)


### Features

* implement glob/path exclude patterns and .secretscanignore support for secretscan ([4271898](https://github.com/zaxbysauce/opencode-swarm/commit/42718983db6f6bed160990a52c0906c3ac886da3))
* **secretscan:** glob/path exclude patterns and .secretscanignore support ([4a3a91a](https://github.com/zaxbysauce/opencode-swarm/commit/4a3a91a613710a599831b1f159bf62ece963c957))

## [6.22.21](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.20...v6.22.21) (2026-03-12)


### Bug Fixes

* seed task workflow state in new sessions during cross-session propagation ([1b49604](https://github.com/zaxbysauce/opencode-swarm/commit/1b496042b581634adc53a0bcbaf7b4e9e99a4cee))
* seed task workflow state in new sessions during cross-session propagation ([2c51514](https://github.com/zaxbysauce/opencode-swarm/commit/2c5151477866411e0dfb461b71d234a50d893f15))

## [6.22.20](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.19...v6.22.20) (2026-03-12)


### Bug Fixes

* resolve 26 test failures from knowledge system audit ([5bda121](https://github.com/zaxbysauce/opencode-swarm/commit/5bda12182a1210de2f4b9c8c796c728d50f7d9e6))
* resolve all 26 test failures in knowledge system audit ([ae49bc0](https://github.com/zaxbysauce/opencode-swarm/commit/ae49bc04f4bf219275c4801bfb92dccd07eaf962))

## [6.22.19](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.18...v6.22.19) (2026-03-12)


### Bug Fixes

* correct broken anchor in docs/configuration.md ([40daacc](https://github.com/zaxbysauce/opencode-swarm/commit/40daaccd0a63ab81d876613e07a9c26f84af0b60))
* correct broken anchor in docs/configuration.md to #configuration-reference ([169b4c7](https://github.com/zaxbysauce/opencode-swarm/commit/169b4c756e50d1d794e44de92cdd7d4a7183bff3))

## [6.22.18](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.17...v6.22.18) (2026-03-12)


### Bug Fixes

* centralize regex safety with escapeRegex/simpleGlobToRegex utilities ([2139031](https://github.com/zaxbysauce/opencode-swarm/commit/2139031404d2573d92b631408df5be66042d488b))
* centralize regex safety with escapeRegex/simpleGlobToRegex utilities ([efd034d](https://github.com/zaxbysauce/opencode-swarm/commit/efd034dd13eada386e15a3d259a37fa4269ec235))
* resolve biome lint errors in regex utility and phase-complete ([bc2a2ac](https://github.com/zaxbysauce/opencode-swarm/commit/bc2a2acfb555e7bf16a0f8072a6cac71fde2295d))

## [6.22.17](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.16...v6.22.17) (2026-03-12)


### Bug Fixes

* code review group A G�� JSON safety, regex escaping, directory threading ([590df9a](https://github.com/zaxbysauce/opencode-swarm/commit/590df9a4ca8bb0811ea0396691b4cb28a9598e57))
* harden JSON.parse, escape regex injection, thread directory into pipeline-tracker ([20b1163](https://github.com/zaxbysauce/opencode-swarm/commit/20b1163f1ca0925ef53aec65018545b7af9d2974))

## [6.22.16](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.15...v6.22.16) (2026-03-12)


### Bug Fixes

* resolve .swarm output dir against project root in sbom_generate ([af49bd5](https://github.com/zaxbysauce/opencode-swarm/commit/af49bd5c4cbaeef8700c2aa5783fdad02409c86d))
* resolve .swarm output directory against project root in sbom-generate ([4e5a210](https://github.com/zaxbysauce/opencode-swarm/commit/4e5a210185577f46d65177f05de31f84069e75f4))

## [6.22.15](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.14...v6.22.15) (2026-03-11)


### Bug Fixes

* honor qa_gates reviewer override in catastrophic phase checks ([17d2e79](https://github.com/zaxbysauce/opencode-swarm/commit/17d2e793dd9e62736d2b2d9c7697fa7eb6c79626))
* honor reviewer qa override in catastrophic checks ([c46b3da](https://github.com/zaxbysauce/opencode-swarm/commit/c46b3daa853049a6d2f0c3128e36e28c6fda0a6f))

## [6.22.14](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.13...v6.22.14) (2026-03-11)


### Bug Fixes

* add {{AGENT_PREFIX}} to remaining bare architect reference in FOR tag example ([6545fe0](https://github.com/zaxbysauce/opencode-swarm/commit/6545fe080cd302d5a189aff9439e68e71964863b))
* normalize bare agent name references in prompts to use {{AGENT_PREFIX}} ([efeb4bf](https://github.com/zaxbysauce/opencode-swarm/commit/efeb4bf099409151fa80ccadf1f319ceb8ce1eea))
* use dynamic agent prefix in system-enhancer injected prompt text ([1873088](https://github.com/zaxbysauce/opencode-swarm/commit/187308862fc99897e8515e786e332e63baaf7d94))

## [6.22.13](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.12...v6.22.13) (2026-03-11)


### Bug Fixes

* harden phase_complete agent aggregation and warnings ([cd5b202](https://github.com/zaxbysauce/opencode-swarm/commit/cd5b20257addf7019226764358810a6a10fdf73e))
* resolve phase_complete fallback regressions affecting task status flow ([f908425](https://github.com/zaxbysauce/opencode-swarm/commit/f908425906e02c8d2fa8378fad8ec14e97a1091a))

## [6.22.12](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.11...v6.22.12) (2026-03-11)


### Bug Fixes

* **issue-124:** checkReviewerGate skips corrupt sessions; fix mock leakage in phase-monitor tests ([dc1da81](https://github.com/zaxbysauce/opencode-swarm/commit/dc1da8126aa4b3f53f528330404b48a3f728c68f))
* silent catch blocks in delegation-gate now log warnings; gate heuristic checks on coder delegation; fix [ ] sanitization ([b28dae1](https://github.com/zaxbysauce/opencode-swarm/commit/b28dae1e860a0f25b44181b0019aaae59b7169fe))
* test isolation - use DI for curator runner, loosen drift path traversal assertion ([e334e7d](https://github.com/zaxbysauce/opencode-swarm/commit/e334e7d461ad322b13d03765bf5c9531981b70c5))

## [6.22.11](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.10...v6.22.11) (2026-03-11)


### Bug Fixes

* remove debug console.log, fix advanceTaskState guard, move batch warnings to system messages ([8f38933](https://github.com/zaxbysauce/opencode-swarm/commit/8f38933575b4ae809e9aa15477b55aa20df860cd))

## [6.22.10](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.9...v6.22.10) (2026-03-11)


### Bug Fixes

* move violation warnings to system messages and suppress repeated self-coding alerts ([e1d55b9](https://github.com/zaxbysauce/opencode-swarm/commit/e1d55b9303c7fd6e12b8f1d8ad46ef26aa51a50b))
* suppress repeated violation warnings and route all guardrail guidance to system messages ([9500d72](https://github.com/zaxbysauce/opencode-swarm/commit/9500d729353984d8732cb6f029216ec4fe626f38))

## [6.22.9](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.8...v6.22.9) (2026-03-11)


### Bug Fixes

* normalize prefixed agent names in isAgentDelegation to unblock QA gates for non-default swarms ([4ec0fc6](https://github.com/zaxbysauce/opencode-swarm/commit/4ec0fc6cd24cdca2ae32472ddec132e2b4c0263d))
* normalize subagent_type with stripKnownSwarmPrefix in isAgentDelegation to support prefixed agents like mega_reviewer/mega_test_engineer ([44eb706](https://github.com/zaxbysauce/opencode-swarm/commit/44eb706aa48107d86f3c2ec1d63a12d52d75ca9f))

## [6.22.8](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.7...v6.22.8) (2026-03-11)


### Bug Fixes

* restore release-please trigger after non-conventional merge ([00302b3](https://github.com/zaxbysauce/opencode-swarm/commit/00302b34deef33b536de547df726094e1fc9fc5d))
* restore release-please trigger with conventional commit guidance ([4caa55b](https://github.com/zaxbysauce/opencode-swarm/commit/4caa55b7ba489bf73d67e9996a1722582f4f1f06))

## [6.22.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.6...v6.22.7) (2026-03-10)


### Bug Fixes

* phase_complete updates plan.json on success and adds completed-task fallback for agent requirements ([07c001d](https://github.com/zaxbysauce/opencode-swarm/commit/07c001d470152de7743ebd4bd8dc1d3f99af645b))
* phase_complete updates plan.json on success and adds completed-task fallback for agent requirements ([14888eb](https://github.com/zaxbysauce/opencode-swarm/commit/14888ebfc54d734e6f35ee114ae6b8efedc76401))

## [6.22.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.5...v6.22.6) (2026-03-10)


### Bug Fixes

* read subagent_type from input.args in tool.execute.after hook ([87a0b1f](https://github.com/zaxbysauce/opencode-swarm/commit/87a0b1f406a2db367e5c04783534be812f11c62a))
* read subagent_type from input.args in tool.execute.after hook ([045c69d](https://github.com/zaxbysauce/opencode-swarm/commit/045c69d5ed2c7046963b25f2a1f28fd57f452803))

## [6.22.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.4...v6.22.5) (2026-03-10)


### Bug Fixes

* normalize task handoff and clarify architect setup ([c4c5cbb](https://github.com/zaxbysauce/opencode-swarm/commit/c4c5cbb8f127008823471055df9749cee9a202c3))
* normalize task tool name for architect handoff ([c832728](https://github.com/zaxbysauce/opencode-swarm/commit/c832728e533854d7da7e615692254e92913f4a6b))

## [6.22.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.3...v6.22.4) (2026-03-10)


### Bug Fixes

* restore delegation-gate task advancement after task calls ([04c5212](https://github.com/zaxbysauce/opencode-swarm/commit/04c521267daf9fd2bcabcdc7d6a7017d3738d860))
* restore delegation-gate task advancement after task calls ([8894427](https://github.com/zaxbysauce/opencode-swarm/commit/8894427e230d742d3b895a70ead027c4b53d1348))

## [6.22.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.2...v6.22.3) (2026-03-09)


### Bug Fixes

* persist phaseAgentsDispatched across session restarts for phase_complete ([9b8d53e](https://github.com/zaxbysauce/opencode-swarm/commit/9b8d53ead540dacad19b2edccf6b41b4276f2926))
* persist phaseAgentsDispatched across session restarts for phase_complete ([bb1e068](https://github.com/zaxbysauce/opencode-swarm/commit/bb1e0688116fea45068f217da127c3ff8ed8e0d8))

## [6.22.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.1...v6.22.2) (2026-03-09)


### Bug Fixes

* **tests:** always write explicit curator config in test helper to prevent user config leak ([d0543f4](https://github.com/zaxbysauce/opencode-swarm/commit/d0543f457488d59e42cdbd7dc6aa6562584603f2))
* **tests:** always write explicit curator config to prevent user config leak ([1e6a571](https://github.com/zaxbysauce/opencode-swarm/commit/1e6a571a009b3cd82d1ecb31a1c29b8024842e5b))

## [6.22.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.22.0...v6.22.1) (2026-03-09)


### Bug Fixes

* **tests:** replace .resolves.not.toThrow() with Bun-compatible await pattern ([dd31ca5](https://github.com/zaxbysauce/opencode-swarm/commit/dd31ca5ee5b45489ef9ab0f09380a601d9dd737c))
* **tests:** replace .resolves.not.toThrow() with Bun-compatible await pattern ([d98173d](https://github.com/zaxbysauce/opencode-swarm/commit/d98173d99892f390b68e4cdae98bd7fbdac1cac7))

## [6.22.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.21.3...v6.22.0) (2026-03-09)


### Features

* add Curator background analysis system with phase-level drift detection and knowledge injection ([8cf8d07](https://github.com/zaxbysauce/opencode-swarm/commit/8cf8d07ed8383948288fed53b31c6c0d0f8dfc91))


### Bug Fixes

* persist taskWorkflowStates in session snapshots and reconcile states from plan (Issue [#81](https://github.com/zaxbysauce/opencode-swarm/issues/81)) ([d5c3637](https://github.com/zaxbysauce/opencode-swarm/commit/d5c36376dee5d0db5bf19d6047f3bad346f086dd))
* resolve all biome lint errors to restore CI green ([2b19afc](https://github.com/zaxbysauce/opencode-swarm/commit/2b19afcbc1e8b1c8628a50ba6bd89a328b2150a5))

## [6.21.3]

### Phase 7 G�� Curator Documentation

* Updated `README.md` with complete Curator feature documentation G�� configuration table (8 fields), pipeline overview, and Issue #81 hotfix notes (taskWorkflowStates persistence, reconcileTaskStatesFromPlan behavior).
* Updated `docs/planning.md` with Curator integration guide G�� phase-monitor init, phase-complete pipeline, knowledge-injector drift injection, DriftReport interface, and config quick-reference table.

### Phase 6 G�� Curator Integration Wiring

* Added curator pipeline wiring after `curateAndStoreSwarm` in `phase_complete` (runCuratorPhase G�� applyCuratorKnowledgeUpdates G�� runCriticDriftCheck). Wrapped in try/catch to ensure phase_complete never blocks.
* Added Curator init call in `phase_monitor` firstG��phase guard with try/catch.
* Added drift injection in `knowledge_injector` (readPriorDriftReports G�� buildDriftInjectionText G�� prepend to cachedInjectionText) wrapped in try/catch.
* Added corresponding unit tests for these behaviours.(https://github.com/zaxbysauce/opencode-swarm/compare/v6.21.2...v6.21.3) (2026-03-08)


### Bug Fixes

* plumb ToolContext.sessionID into phase_complete to fix cross-session tracking ([be22929](https://github.com/zaxbysauce/opencode-swarm/commit/be22929273309b22876e6d612263bb007ebce4d3))
* plumb ToolContext.sessionID into phase_complete to fix cross-session tracking ([e7f898e](https://github.com/zaxbysauce/opencode-swarm/commit/e7f898e1f43cbd83f20b9511a9afec88489dda26)), closes [#89](https://github.com/zaxbysauce/opencode-swarm/issues/89)

## [6.21.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.21.1...v6.21.2) (2026-03-08)


### Bug Fixes

* state machine never advances on default config and CLI writes wrong config file ([#81](https://github.com/zaxbysauce/opencode-swarm/issues/81) [#84](https://github.com/zaxbysauce/opencode-swarm/issues/84)) ([ac8dffa](https://github.com/zaxbysauce/opencode-swarm/commit/ac8dffaaf6fb7c94675fa22621125cc420c20c57))
* state machine never advances on default config and CLI writes wrong config file ([#81](https://github.com/zaxbysauce/opencode-swarm/issues/81) [#84](https://github.com/zaxbysauce/opencode-swarm/issues/84)) ([9023b40](https://github.com/zaxbysauce/opencode-swarm/commit/9023b406527469672c644bb39610dae1e4fcd8e7))

## [6.21.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.21.0...v6.21.1) (2026-03-08)


### Bug Fixes

* **hotfix-78:** summarization verification, gate-state wiring, and plan-state guard hardening ([1bc62e8](https://github.com/zaxbysauce/opencode-swarm/commit/1bc62e8993c2307e35bcd00dc836e531f044de63))
* **hotfix-78:** summarization verification, gate-state wiring, and plan-state guard hardening ([a42f4f1](https://github.com/zaxbysauce/opencode-swarm/commit/a42f4f1298b04518f1be8d7ca23825f201b518b7))
* **lint:** replace control character regex literal with RegExp constructor to fix noControlCharactersInRegex CI error ([0673429](https://github.com/zaxbysauce/opencode-swarm/commit/0673429f3247dfee94f4e0a8c7194bc06264ced1))

## [6.21.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.20.3...v6.21.0) (2026-03-07)


### Features

* **gate-enforcement:** add per-task state machine, scope declaration, and hard blocks ([a1ab8ad](https://github.com/zaxbysauce/opencode-swarm/commit/a1ab8adb8378b3402c97184328e61442fd80774f))
* **gate-enforcement:** per-task state machine, scope declaration, and hard blocks (v6.21) ([90324cf](https://github.com/zaxbysauce/opencode-swarm/commit/90324cf53a88a7ad0132f9d8786b084d3e95e035))

## [6.20.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.20.2...v6.20.3) (2026-03-07)


### Bug Fixes

* resolve path before isSourceCodePath check, fix test gate setup ([d16df29](https://github.com/zaxbysauce/opencode-swarm/commit/d16df2936a0cdc63713ada655c5189d92d368157))
* resolve path before isSourceCodePath check, fix test gate setup ([d498cc0](https://github.com/zaxbysauce/opencode-swarm/commit/d498cc0c171fb19796dadc8cea482824540829d5))

## [6.20.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.20.1...v6.20.2) (2026-03-07)


### Bug Fixes

* gate warn() behind DEBUG and block direct plan.md writes ([4763f25](https://github.com/zaxbysauce/opencode-swarm/commit/4763f25f29405930b2fe91ecfe7e6f44dc7f98f9))
* gate warn() behind DEBUG and block direct plan.md writes ([36897b1](https://github.com/zaxbysauce/opencode-swarm/commit/36897b1236994a2ac0013b299679ee787606114e))

## [6.20.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.20.0...v6.20.1) (2026-03-07)


### Bug Fixes

* **dist:** rebuild dist after lint fixes ([fb5be58](https://github.com/zaxbysauce/opencode-swarm/commit/fb5be5821387815798f99744a35cc0cfc168b4e8))
* **dist:** rebuild dist artifacts for cwd fixes and delegation-gate additions ([6ed7a5b](https://github.com/zaxbysauce/opencode-swarm/commit/6ed7a5b9169f0130997bac6cbcf90a48c4064cbd))
* **lint:** resolve biome lint errors to unblock CI ([1aefafb](https://github.com/zaxbysauce/opencode-swarm/commit/1aefafb7ef46dbc84cd23c028fac6591a31c1fa0))
* use workspace directory as cwd for all subprocess calls ([5e24335](https://github.com/zaxbysauce/opencode-swarm/commit/5e243354e3f7828c7537e9d69b4e65261025173e))
* use workspace directory as cwd for all subprocess calls ([3d855b6](https://github.com/zaxbysauce/opencode-swarm/commit/3d855b6f012c49543b86a40509cb749de63cbfcb))

## [6.20.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.8...v6.20.0) (2026-03-07)


### Features

* **v6.20:** add AST diffing, parallelism framework, PR gate, checkpoint extension, agent output, skill versioning, and context efficiency ([f13ea28](https://github.com/zaxbysauce/opencode-swarm/commit/f13ea285cb862dc0e5dae5e641b560bd5c0ffac5))

#### New: PR-Based Human Gate (`src/git/`)
Swarm can now create branches, stage/commit files, and open GitHub PRs automatically at phase boundaries.
- `src/git/branch.ts` G�� `createBranch()`, `stageAll()`, `stageFiles()` (throws on empty array), `getCurrentBranch()`, `getCurrentSha()`
- `src/git/pr.ts` G�� `createPullRequest()` with `sanitizeInput()` for all gh CLI args, `generateEvidenceMd()` to attach swarm evidence as PR body
- `src/git/index.ts` G�� `runPRWorkflow()` orchestrates branch G�� commit G�� PR in one call

**Configuration:** No new config keys required. Uses your existing `gh` CLI authentication. Set `baseBranch` in `runPRWorkflow()` options to override the default (`main`).

#### New: Parallelism Framework (`src/parallel/`)
Infrastructure for tracking, routing, and coordinating parallel task execution.
- `src/parallel/meta-indexer.ts` G�� Indexes `meta.summary` fields from `events.jsonl` for parallel task introspection
- `src/parallel/review-router.ts` G�� Routes tasks to single or double reviewer based on complexity score
- `src/parallel/dependency-graph.ts` G�� Builds a dependency graph from `plan.json`, performs topological sort, detects circular dependencies
- `src/parallel/file-locks.ts` G�� Atomic file locking with TTL expiry and path traversal protection

**Configuration:** No configuration required in v6.20 G�� these modules are used internally by the swarm runtime.

#### New: AST-Aware Diffing (`src/diff/`)
Structured diff analysis using AST language definitions.
- `src/diff/ast-diff.ts` G�� `computeASTDiff()` returns typed `ASTChange[]` (added/removed/modified nodes) using tree-sitter grammars where available, falling back to line-diff for unsupported languages

**Configuration:** No configuration required. AST diff is invoked automatically by the diff gate when the changed file's language is registered in `src/lang/registry.ts`.

#### New: Role-Scoped Context Filter (`src/context/`)
Reduces context window pressure by filtering messages that don't apply to the receiving agent's role.
- `src/context/role-filter.ts` G�� Filters context entries based on `[FOR: agent1, agent2]` tags; entries tagged `[FOR: ALL]` are always passed through
- `src/context/zone-classifier.ts` G�� Classifies files into zones (`production` / `test` / `config` / `generated` / `docs` / `build`) to enforce file authority rules

**Configuration:** Tag your swarm output with `[FOR: reviewer, test_engineer]` or `[FOR: ALL]` to control which agents receive each context entry. No config key changes needed.

#### New: Agent Output Writer (`src/output/`)
Structured output formatting for agent responses.
- `src/output/agent-writer.ts` G�� `writeAgentOutput()` formats agent results with `meta.summary`, verdict, and structured sections; `readAgentOutput()` retrieves stored outputs; `listAgentOutputs()` enumerates all agent output files

**Configuration:** No configuration required. Output writer is used by architect hooks automatically.

#### New: Skill Versioning (`src/skills/`)
Skills now carry a `SKILL_VERSION` for compatibility tracking and can be overridden per agent.
- `src/skills/index.ts` G�� Exports `SKILL_VERSION`, base skill definitions, and per-agent overlay maps

**Configuration:** No action required. `SKILL_VERSION` is embedded in agent system prompts automatically.

#### New: Project Identity (`src/knowledge/`)
Each project now generates a stable identity hash for cross-session knowledge correlation.
- `src/knowledge/identity.ts` G�� `getOrCreateIdentity()` creates `.swarm/identity.json` with `projectHash`, `projectName`, `repoUrl`, and `absolutePath`

**Configuration:** Identity is created automatically on first swarm run. No configuration needed.

#### New: /swarm checkpoint Command (`src/commands/checkpoint.ts`)
The checkpoint system now has a user-facing slash command in addition to the existing tool.
- `/swarm checkpoint save [label]` G�� Save a named checkpoint
- `/swarm checkpoint restore [label]` G�� Restore to a checkpoint (soft reset)
- `/swarm checkpoint list` G�� List all checkpoints with timestamps
- `/swarm checkpoint delete [label]` G�� Remove a checkpoint

**Configuration:** No configuration required.

#### New: Delegation Envelope Types (`src/types/delegation.ts`)
Formal `DelegationEnvelope` interface for typed agent-to-agent task delegation, with `parseDelegationEnvelope()` for safe extraction from message content.

### Additions to Existing Modules

* `src/hooks/delegation-gate.ts` G�� Added `parseDelegationEnvelope()` export used by the role-scoped context filter
* `src/hooks/knowledge-store.ts` G�� Added `getPlatformConfigDir()` export for cross-platform config path resolution (Windows: `%LOCALAPPDATA%\opencode-swarm\config`, macOS: `~/Library/Application Support/opencode-swarm`, Linux: `~/.config/opencode-swarm`)

### Upgrade Notes

No breaking changes. All new modules are additive. Existing `plugin.config.ts` configurations are fully compatible with v6.20.0.

## [6.19.8](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.7...v6.19.8) (2026-03-06)


### Bug Fixes

* add handoff command, run memory service, and context budget guard ([efa334c](https://github.com/zaxbysauce/opencode-swarm/commit/efa334cd2e6435eda93176f3f3325a6e1d21d895))
* add handoff command, run memory, and context budget guard ([1118edb](https://github.com/zaxbysauce/opencode-swarm/commit/1118edbac57535eb83552251adb8eddffc264cca))

## [6.19.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.6...v6.19.7) (2026-03-06)


### Bug Fixes

* **dist:** rebuild dist artifacts for update_task_status and write_retro tool additions ([03eb93a](https://github.com/zaxbysauce/opencode-swarm/commit/03eb93ac5bb5ef096bcb3a339cfb3351358abb27))
* expose update_task_status and write_retro tools, repair retro compatibility ([ec96421](https://github.com/zaxbysauce/opencode-swarm/commit/ec964215369bae5226e2c0cbb0abf46fce37e485))
* **tests:** correct phase_complete adversarial test expectations for RETROSPECTIVE_MISSING behavior ([bc0383f](https://github.com/zaxbysauce/opencode-swarm/commit/bc0383ff14577e4f4fd18152d001c6c41c5500bf))
* **tools:** expose update_task_status and write_retro, repair retro compatibility, harden architect prompt ([694dd16](https://github.com/zaxbysauce/opencode-swarm/commit/694dd1656bd34dc5ffbfac71c0587bd898c6b9a0))

## [6.19.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.5...v6.19.6) (2026-03-06)


### Bug Fixes

* **ci:** remove native tree-sitter devDeps that compiled from source on Windows ([9138137](https://github.com/zaxbysauce/opencode-swarm/commit/9138137309f81ae2ac4c2287f7da436d4f5446a7))
* harden pre_check_batch, diff, glob, placeholder-scan, and sast-scan ([11c40f5](https://github.com/zaxbysauce/opencode-swarm/commit/11c40f5a1d4886a9c88c2403b563a74c6a5a8dda))
* **lint:** resolve 5 biome errors introduced by Phase 1-4 hardening ([9dacdf3](https://github.com/zaxbysauce/opencode-swarm/commit/9dacdf360db80c4fb0e4bfd4e42d6dbde6ceb701))
* tool hardening and Windows CI native-dep removal ([e6155e0](https://github.com/zaxbysauce/opencode-swarm/commit/e6155e09bed9705c1970c6b0d61b16ef6b24d804))

## [6.19.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.4...v6.19.5) (2026-03-06)


### Bug Fixes

* phase completion reliability and workspace validation hardening ([4051d14](https://github.com/zaxbysauce/opencode-swarm/commit/4051d14b71d5f5cce5b8f479c534eac8817d436a))
* phase completion reliability and workspace validation hardening ([600e9bb](https://github.com/zaxbysauce/opencode-swarm/commit/600e9bb158e98f30e375ce784271f561492bcf98))

## [6.19.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.3...v6.19.4) (2026-03-05)


### Bug Fixes

* **lint:** remove CI-blocking biome errors in hooks ([3e8fe80](https://github.com/zaxbysauce/opencode-swarm/commit/3e8fe80bad25c2c4df6758c98798b7b4ac45ebe7))

## [6.19.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.2...v6.19.3) (2026-03-04)


### Bug Fixes

* **architect:** tier QA gates to reduce low-risk churn ([5e38b05](https://github.com/zaxbysauce/opencode-swarm/commit/5e38b05a492c72b823abf17874a155c9d74618aa))

## [6.19.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.1...v6.19.2) (2026-03-04)


### Bug Fixes

* **build:** remove misplaced src test artifact breaking declarations ([3bee31e](https://github.com/zaxbysauce/opencode-swarm/commit/3bee31ea841b6af5773478f2c514892666be10bb))

## [6.19.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.19.0...v6.19.1) (2026-03-04)


### Bug Fixes

* **release:** realign release-please baseline to v6.19.0 ([02c505a](https://github.com/zaxbysauce/opencode-swarm/commit/02c505a0aa73aca0c9a96c288f04dc6d3cbdedf2))

## [6.19.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.18.1...v6.19.0) (2026-03-04)


### Features

* v6.19.0 G�� Prompt-Quality & Adversarial Robustness Update ([0fdf2e8](https://github.com/zaxbysauce/opencode-swarm/commit/0fdf2e818846a0f2c66b8ff42cd650b8d923f0c1))

## v6.19.0 G�� Prompt-Quality & Adversarial Robustness Update

### Added
- **Critic Sounding Board mode** G�� Architect consults critic before escalating to user (UNNECESSARY/REPHRASE/APPROVED/RESOLVE verdicts)
- **Architect Escalation Discipline** G�� Three-tier escalation hierarchy (self-resolve G�� critic G�� user)
- **Adversarial detector patterns** G�� PRECEDENT_MANIPULATION, SELF_REVIEW, CONTENT_EXEMPTION, GATE_DELEGATION_BYPASS, VELOCITY_RATIONALIZATION
- **Intent reconstruction in mega-reviewer** G�� Reconstructs developer intent before evaluating changes
- **Complexity-scaled review depth** G�� TRIVIAL/MODERATE/COMPLEX classification determines review thoroughness
- **SME confidence-gated routing** G�� Architect routes LOW-confidence results to second opinion or user flag
- **meta.summary convention** G�� Agents include one-line summaries in state events for downstream consumption
- **Role-relevance tagging** G�� Agents tag outputs with [FOR: agent1, agent2] for future context filtering
- **Cross-agent verbosity controls** G�� Response length scales to finding complexity

### Improved
- **Critic DRIFT-CHECK** with trajectory-level evaluation, first-error focus, anti-rubber-stamp bias
- **Mega-reviewer three-tier review structure** (correctness G�� safety G�� quality)
- **SME confidence levels and staleness awareness**

### Added (Hotfix)
- **Coder self-audit checklist** G�� Pre-completion verification
- **Gate authority block** G�� Architect cannot self-judge task completion
- **Retry circuit breaker** G�� Architect intervenes after 3 coder rejections to simplify approach
- **Spec-writing discipline for destructive operations** G�� Mandatory error strategy, message accuracy, platform compatibility
- **SME platform awareness** G�� Cross-platform verification required for OS-interaction APIs

### JSONL Events
- `sounding_board_consulted` G�� Every sounding board invocation
- `architect_loop_detected` G�� Third occurrence of same impasse
- `precedent_manipulation_detected` G�� Highest-severity adversarial pattern
- `coder_self_audit` G�� End of every task
- `coder_retry_circuit_breaker` G�� Coder task rejected 3 times


## [6.18.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.18.0...v6.18.1) (2026-03-04)


### Bug Fixes

* retrospective schema mismatch G�� write_retro tool + /swarm write-retro command (v6.18.1) ([406a635](https://github.com/zaxbysauce/opencode-swarm/commit/406a6355648d5cfb1965d78fdc1f6c11370b01dd))

## [6.18.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.17.3...v6.18.0) (2026-03-04)


### Features

* robustness, discoverability & intelligence expansion (v6.18.0) ([f5fd2ef](https://github.com/zaxbysauce/opencode-swarm/commit/f5fd2ef7667165101aeaa76fd8b2209193c79ad3))

## [6.17.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.17.2...v6.17.3) (2026-03-03)


### Bug Fixes

* diagnostic signal fidelity G�� warnG��log reclassification and loadEvidence discriminated union (v6.17.3) ([986eed5](https://github.com/zaxbysauce/opencode-swarm/commit/986eed540328eb0803d70fdf9e7b61ebef22839a))

## [6.17.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.17.1...v6.17.2) (2026-03-03)


### Bug Fixes

* add bunx run subcommand for out-of-session plugin invocation (v6.17.2) ([847b0e4](https://github.com/zaxbysauce/opencode-swarm/commit/847b0e489f77370d64ea070739a5828732636a19))

## [6.17.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.17.0...v6.17.1) (2026-03-03)


### Bug Fixes

* wire knowledge migrate command, retrieval outcomes, and dark matter persistence (v6.17.1) ([98ce920](https://github.com/zaxbysauce/opencode-swarm/commit/98ce920dee309ba61aa8f92bb8a5d5ed4a5fb1ec))

## [6.17.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.16.1...v6.17.0) (2026-03-03)


### Features

* add two-tier cross-project knowledge base (v6.17.0) ([6f0e90d](https://github.com/zaxbysauce/opencode-swarm/commit/6f0e90d8aea5590d1fc1f613b5a894667a931779))

## [6.16.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.16.0...v6.16.1) (2026-03-02)


### Bug Fixes

* add spec lifecycle fixes G�� explicit override, stale detection, archival, plan ingestion gate (v6.16.1) ([6c94b6c](https://github.com/zaxbysauce/opencode-swarm/commit/6c94b6c3e00826af59dab961cfe15c5bf72ca436))

## [6.16.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.15.0...v6.16.0) (2026-03-02)

### Features

* **Multi-Language Support (11 languages, 3 tiers)** G�� Language profile abstraction in `src/lang/profiles.ts` covering TypeScript/JS, Python, Rust, Go (Tier 1), Java, Kotlin, C#/.NET, C/C++, Swift (Tier 2), Dart/Flutter, Ruby (Tier 3)
* **Profile-driven build detection** G�� `discoverBuildCommandsFromProfiles()` in `src/build/discovery.ts` picks highest-priority build binary per language profile; existing detection preserved as fallback
* **Profile-driven test framework detection** G�� 9 new detect functions in `src/tools/test-runner.ts`; 16 frameworks total (Go, Java/Maven, Java/Gradle, Kotlin, C#, CMake/ctest, Swift, Dart, Ruby RSpec/minitest)
* **Profile-driven lint detection** G�� `detectAdditionalLinter()` in `src/tools/lint.ts`; 10 detector functions (golangci-lint, Checkstyle, ktlint, dotnet-format, cppcheck, swiftlint, dart analyze, RuboCop, scalafmt, buf)
* **Package audit expansion** G�� govulncheck (Go), dotnet list package (C#), bundle-audit (Ruby), dart pub outdated (Dart) in `src/tools/pkg-audit.ts`; all 7 auditors normalized to unified result format
* **Semgrep SAST integration** G�� profile-driven language dispatch in `src/tools/sast-scan.ts`; auto-mode (`semgrep --config auto --lang`) for languages without native rulesets; soft warning when semgrep binary absent
* **Language-aware prompt injection** G�� coder and reviewer agents receive language-specific constraints and review checklists from task file paths via `getProfileForFile()` in `src/hooks/system-enhancer.ts`; both Path A and Path B inject for coder + reviewer
* **New Tree-sitter grammars** G�� Kotlin, Swift, Dart WASM grammars vendored in `src/lang/grammars/`; `LANGUAGE_WASM_MAP` updated in `src/lang/runtime.ts`
* **Graceful degradation** G�� all profile-driven tools skip with a soft warning when required binary is not on PATH; never a hard gate failure
* **200+ new tests** G�� `tests/unit/lang/`, `tests/integration/lang/`, `tests/unit/tools/`, `tests/unit/hooks/` covering profiles, detector, tool integration, and prompt injection

## [6.15.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.12...v6.15.0) (2026-03-02)


### Features

* add requirements-driven planning pipeline (v6.15.0) ([c2b6262](https://github.com/zaxbysauce/opencode-swarm/commit/c2b6262b62ebaa77b96fee13bae86b84f41576aa))

## [6.15.0](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.12...v6.15.0) (2026-03-02)

### Features

* SPECIFY mode for Architect G�� generate structured requirement specs (FR-###, SC-###) from feature descriptions (src/agents/architect.ts)
* CLARIFY-SPEC mode for Architect G�� resolve spec ambiguities one question at a time, max 8 questions (src/agents/architect.ts)
* Soft Spec Gate in PLAN mode G�� warns when planning without a spec and offers to create one or skip (src/agents/architect.ts)
* ANALYZE mode for Critic G�� audit plans against specs for gaps and gold-plating with FR-### coverage table (src/agents/critic.ts)
* DRIFT-CHECK mode for Critic G�� automatic requirement drift detection at phase boundaries in PHASE-WRAP (src/agents/critic.ts, src/agents/architect.ts)
* Project Governance G�� auto-detect MUST/SHOULD rules from project-instructions.md in DISCOVER mode (src/agents/architect.ts)
* Research Caching for SME G�� cache external URL lookups in context.md ## Research Sources to avoid redundant fetches (src/agents/sme.ts)
* External plan import path in SPECIFY mode G�� reverse-engineer spec from existing plan and validate task format (src/agents/architect.ts)
* New commands: /swarm specify, /swarm clarify, /swarm analyze (src/commands/specify.ts, src/commands/clarify.ts, src/commands/analyze.ts)
* Automated release notes pipeline G�� update-release-notes CI job populates GitHub release body from docs/releases/{tag}.md (.github/workflows/release-and-publish.yml)

## [6.14.12](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.11...v6.14.12) (2026-03-02)


### Bug Fixes

* harden context enforcement and stabilize cross-platform CI ([7e4cf0a](https://github.com/zaxbysauce/opencode-swarm/commit/7e4cf0a513e5dc1cd13ff3f7645d25a1942a9e2c))

## [6.14.12](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.11...v6.14.12) (2026-03-02)

### Features

* Hard context enforcement with priority pruning and agentG��switch reset (src/hooks/context-budget.ts)
* ProviderG��aware model limit resolution (src/hooks/model-limits.ts)
* Message priority classification tiers (src/hooks/message-priority.ts)
* Windows absolute path validation in utils (src/hooks/utils.ts)
* CI test timeout safeguard to prevent hangs ( .github/workflows/ci.yml )

### Bug Fixes

* Guardrails fixes for delegation and selfG��coding detection
* Minor stability improvements

## [6.14.11](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.10...v6.14.11) (2026-03-01)


### Bug Fixes

* add token fallback when OIDC publish fails ([549131d](https://github.com/zaxbysauce/opencode-swarm/commit/549131d4e0efeabb986e851191ef9dbb95f72d86))

## [6.14.10](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.9...v6.14.10) (2026-03-01)


### Bug Fixes

* force npm trusted publish via OIDC-only auth path ([199dbb5](https://github.com/zaxbysauce/opencode-swarm/commit/199dbb5026d35b76a39c22450115db4804495511))

## [6.14.9](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.8...v6.14.9) (2026-03-01)


### Bug Fixes

* use minimal npm trusted publisher workflow config ([d014a0c](https://github.com/zaxbysauce/opencode-swarm/commit/d014a0c7f415b871a0e4b6206e6489090f90edde))

## [6.14.8](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.7...v6.14.8) (2026-03-01)


### Bug Fixes

* clear setup-node auth token before npm trusted publish ([53ee183](https://github.com/zaxbysauce/opencode-swarm/commit/53ee183c2aedae0d3652119a01008e20f4641fbf))

## [6.14.7](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.6...v6.14.7) (2026-03-01)


### Bug Fixes

* set npm environment on publish job for trusted publisher OIDC ([c47b8e6](https://github.com/zaxbysauce/opencode-swarm/commit/c47b8e6975e96d45775bbcb51bb8646bc9b99fee))

## [6.14.6](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.5...v6.14.6) (2026-03-01)


### Bug Fixes

* suppress GITHUB_TOKEN injection in setup-node for OIDC npm publish ([923565c](https://github.com/zaxbysauce/opencode-swarm/commit/923565ca1a57c31b34be23610bb89c5c825502dc))

## [6.14.5](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.4...v6.14.5) (2026-03-01)


### Bug Fixes

* restore registry-url to setup-node to enable OIDC npm publish ([7d47e97](https://github.com/zaxbysauce/opencode-swarm/commit/7d47e97312c7091f6869fac60398c138928d13d5))

## [6.14.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.3...v6.14.4) (2026-03-01)


### Bug Fixes

* remove registry-url from setup-node to unblock OIDC npm publish ([3d17561](https://github.com/zaxbysauce/opencode-swarm/commit/3d1756154827fee6f0db22ec67fafbaab812e916))

## [6.14.3](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.2...v6.14.3) (2026-03-01)


### Bug Fixes

* switch publish-npm to OIDC trusted publishing (remove NPM_TOKEN, add provenance) ([5cfa728](https://github.com/zaxbysauce/opencode-swarm/commit/5cfa728537c1f07eb5d7d6475fee96f44e9d5764))

## [6.14.2](https://github.com/zaxbysauce/opencode-swarm/compare/v6.14.1...v6.14.2) (2026-03-01)


### Bug Fixes

* declare js-yaml devDependency and harden CI/publish workflows ([30e7fdf](https://github.com/zaxbysauce/opencode-swarm/commit/30e7fdf89a1b50ab3b7289023f0e1844b10d88c5))
* remove matrix false positive from ci-workflow-security expression injection check ([9950a40](https://github.com/zaxbysauce/opencode-swarm/commit/9950a40cbcaa9c5e4f511e8541812dff89f8c3c4))

## [6.13.4](https://github.com/zaxbysauce/opencode-swarm/compare/v6.13.3...v6.13.4) (2026-03-01)


### Features

* v6.13.3 retrospective enforcement & memory improvements ([3ce66cd](https://github.com/zaxbysauce/opencode-swarm/commit/3ce66cd3d2c5319a21682b5a42b8ca103fa3ca26))


### Bug Fixes

* add null guard in system-enhancer adversarial afterEach before rmSync ([af49674](https://github.com/zaxbysauce/opencode-swarm/commit/af49674fc2652197cc5c4e9916994faddb028dc0))
* resolve 10 pre-existing syntax-check test failures ([3460a34](https://github.com/zaxbysauce/opencode-swarm/commit/3460a34bc6b6db5aa83837b7e461a28012c9734e))
* stop test-plan-sync dirs leaking into project root ([c84cad0](https://github.com/zaxbysauce/opencode-swarm/commit/c84cad0d4675fdf2fd285c88ec03fe4d91d8aab8))
* use os.tmpdir() in tests to prevent temp dirs leaking into project root ([b32a0e1](https://github.com/zaxbysauce/opencode-swarm/commit/b32a0e103306b36fe6fafd0a8a3d2c893314b59b))

## [6.13.3] - 2026-02-28

### Bug Fixes
- **Retrospective gate:** `phase_complete` now requires a retrospective evidence bundle
  before allowing phase completion. Agents can no longer skip retrospectives.
- **Phase-scoped retro injection:** System enhancer now reads the previous phase's
  retrospective by phase number (not random recent file) and always injects lessons G��
  not just when `reviewer_rejections > 2`.
- **Deduplicated retro logic:** Extracted shared retrospective injection function from
  duplicated Path A / Path B code in system-enhancer.ts.

### Improvements
- **User directive capture:** New `user_directives` field in RetrospectiveEvidence schema
  captures user corrections with category and persistence scope.
- **Approach tracking:** New `approaches_tried` field tracks what was attempted and why
  approaches were abandoned, enabling future trajectory mining.
- **Pre-phase briefing:** Architect prompt now requires reading previous phase retrospective
  and printing a briefing acknowledgment before starting any new phase.
- **Coder retro injection:** Coder agent now receives condensed lessons_learned from the
  previous phase's retrospective.
- **Cross-project memory:** Phase 1 of any project now receives historical lessons from
  up to 3 recent retrospectives from prior projects in the same workspace, including
  carried-forward user directives.
- **Phase count guidance:** Architect prompt now discourages single-phase plans for large
  task sets (5+ tasks G�� 2+ phases, 10+ tasks G�� 3+ phases).
- **Plan ID tagging:** Retrospectives now include `plan_id` in metadata for reliable
  cross-project vs. same-plan filtering.

## [6.13.2] - 2026-02-28

### Added
- **`phase_complete` tool**: New enforcement gate that verifies all required agents (coder, reviewer, test_engineer) were dispatched before a phase completes. Emits structured `PhaseCompleteEvent` to `.swarm/events.jsonl`, resets per-phase dispatch tracking, and blocks or warns based on configurable policy (`enforce`/`warn`).
- **`exempt_tools` config**: `SummaryConfigSchema` now supports `exempt_tools` (default: `['retrieve_summary','task']`) to prevent summarization loops G�� outputs from those tools are never summarized.
- **Same-model adversarial detection**: New `AdversarialDetectionConfigSchema` and `src/hooks/adversarial-detector.ts`. Detects when coder and reviewer share the same underlying model and injects a warning or policy escalation into the reviewer's system prompt. Supports `warn`, `gate`, and `ignore` policies.
- **Swarm Briefing doc**: `docs/swarm-briefing.md` G�� 95-line LLM-readable pipeline briefing covering the 12-step pipeline, task format table, sizing rules, and example tasks.
- **Task Field Reference**: Inserted `## Task Field Reference` into `docs/planning.md` with FILE/TASK/CONSTRAINT/AC definitions, Good/Bad examples, and SMALL/MEDIUM/LARGE sizing guidance.

### Fixed
- **HF-1b G�� Architect test execution guardrail**: Architect agents now receive an injection preventing bulk `bun test` runs. Only specific test files for code modified in-session may be run, one at a time. Resolves crash-on-concurrent-test-run issue.
- **HF-1 scope refactor**: `baseRole` declaration hoisted out of block scope so it is shared between the HF-1 (coder/test_engineer no-verify) and HF-1b (architect no-bulk-test) guardrail blocks.

### Tests
- 46 new tests for HF-1b guardrails (`system-enhancer-hf1b.test.ts`, `system-enhancer-hf1b-adversarial.test.ts`)
- 400 tests across 17 files for Phases 1G��4 (phase_complete, summarization loop, adversarial detection, docs)

## [6.12.1](https://github.com/zaxbysauce/opencode-swarm/compare/v6.12.0...v6.12.1) (2026-02-28)


### Bug Fixes

* TypeScript errors from optional current_phase ([284bc5f](https://github.com/zaxbysauce/opencode-swarm/commit/284bc5f574ef87210063c0bc8abe3fcd165b5886))

## [6.13.1] - 2026-02-28

### Added
- **consolidateSystemMessages** utility to merge multiple system messages into one at index 0.
- **Test isolation helpers** `createIsolatedTestEnv` and `assertSafeForWrite`.
- Migration for v6.12 presets-format configs (inG��memory, with warning).

### Fixed
- `/swarm` command template: `{{arguments}}` G�� `$ARGUMENTS` with LLM noG��op instruction.
- `install()` default config: preset/presets schema G�� agents schema.
- DEFAULT_MODELS updates: `claude-sonnet-4-5` G�� `claude-sonnet-4-20250514`, `gemini-2.0-flash` G�� `gemini-2.5-flash`.

### Tests
- 20 new tests for consolidation utility.
- 14 new tests for isolation helper.

## [6.13.0] - 2026-02-28

### Added
- **Role-Scoped Tool Filtering**: AGENT_TOOL_MAP in src/config/constants.ts
  - Architect gets all 17+ tools
  - Other agents capped at 12 tools
  - Config option: tool_filter.enabled/overrides

- **Plan Cursor**: Compressed plan summary under 1,500 tokens
  - extractPlanCursor in src/hooks/extractors.ts
  - Priority 1 injection in system-enhancer
  - Config: plan_cursor.enabled/max_tokens/lookahead_tasks

- **Mode-Conditional System Injection**: detectArchitectMode in src/hooks/system-enhancer.ts
  - DISCOVER/PLAN/EXECUTE/PHASE-WRAP/UNKNOWN modes
  - DISCOVER mode suppresses: Plan Cursor, Decisions, Agent Context, Drift, Pre-Check
  - Phase Header always injects

- **Tool Output Truncation**: truncateToolOutput in src/utils/tool-output.ts
  - Config: tool_output.truncation_enabled/max_lines/per_tool
  - Only diff/symbols tools truncated by default
  - Footer with omitted lines count and retrieval guidance

- **ZodError Fixes**: src/config/plan-schema.ts
  - current_phase now optional with inference fallback
  - PhaseStatusSchema accepts both 'complete' and 'completed'
  - loadPlan guarded with try-catch in system-enhancer

### Tests
- 209 new tests across 6 test files

## [6.12.0] - 2026-02-27

### Added
- **Anti-Process-Violation Hardening**: Runtime detection hooks to catch architect workflow violations
  - Self-coding detection: Warns when architect uses write/edit tools directly instead of delegating to mega_coder
  - Gate tracking: Detects partial QA gate execution (skipping gates)
  - Self-fix detection: Warns when same agent fixes its own gate failure within 2 minutes
  - Batch detection: Detects "implement X and add Y" batching in delegation requests
  - Zero-coder-delegation detection: Catches when tasks complete without any coder delegation
  - Catastrophic violation warning: Warns when Phase >= 4 has zero reviewer calls

- **New state tracking fields** in `AgentSessionState`:
  - `architectWriteCount`: Tracks architect's direct code edits
  - `gateLog`: Tracks which QA gates have run
  - `reviewerCallCount`: Tracks mega_reviewer delegations
  - `lastGateFailure`: Records last failed gate for self-fix detection
  - `selfFixAttempted`: Flag for self-fix detection
  - `partialGateWarningIssued`: Dedup for partial gate warnings
  - `catastrophicPhaseWarnings`: Set of phases with catastrophic warnings
  - `lastCoderDelegationTaskId`: Tracks last delegated task for zero-delegation detection

- **Pipeline-tracker compliance escalation**: Phase >= 4 now includes explicit compliance reminders

### Changed
- **Architect prompt hardening**: Added 11 new enforcement blocks to the architect agent prompt:
  - ANTI-SELF-CODING RULES with concrete G��/G�� rationalization examples
  - Tool-usage boundary clarifying Rule 1 (DELEGATE all coding)
  - Self-coding pre-check in Rule 4 fallback
  - PARTIAL GATE RATIONALIZATIONS anti-pattern list
  - G�� TASK COMPLETION GATE hard-stop checklist
  - precheckbatch SCOPE BOUNDARY (Stage A gates only)
  - Rule 7 STAGE A / STAGE B restructure
  - CATASTROPHIC VIOLATION CHECK for zero-reviewer scenarios
  - GATE FAILURE RESPONSE RULES with structured rejection format
  - Rule 3 BATCHING DETECTION + split requirement
  - RETRY PROTOCOL with resume-at-step instruction

- **Delegation gate enhanced**: Batch detection now catches 8 patterns including verb+and+verb, "while you're at it", and compound task descriptions

### Fixed
- **Path traversal in `isOutsideSwarmDir`**: Now uses `path.resolve()` and `path.relative()` for proper normalization instead of simple prefix check (fixes `.swarm/../src/evil.ts` bypass)
- **Lint errors across codebase**: Fixed 30+ lint errors in checkpoint.ts, test-runner.ts, pkg-audit.ts, placeholder-scan.ts, syntax-check.ts, trigger.ts

### Security
- **Path traversal bypass fixed**: The `isOutsideSwarmDir` function in `guardrails.ts` now correctly detects traversal attempts like `.swarm/../src/evil.ts`, `../.swarm/../../etc/passwd`, and URL-encoded variants
- **135 adversarial security tests**: Comprehensive coverage of path traversal, prototype pollution, state mutation, gate bypass, and batch detection evasion attacks

### Tests
- **487 new v6.12 tests** across 8 test files:
  - `self-coding-detection.test.ts`: 40+ tests for self-coding, batch, self-fix detection
  - `gate-tracking.test.ts`: Gate tracking, reviewer count, delegation violation tests
  - `guardrails-catastrophic-warning.test.ts`: Catastrophic warning injection, deduplication, edge cases
  - `guardrails-v612-adversarial.test.ts`: Circuit breaker, config tampering, state pollution attacks
  - Plus updates to existing test files for new hook behaviors
- **34 new path traversal adversarial tests** in `guardrails-pathtraversal-adversarial.test.ts`

---

## v6.11.1 - Packaging Fix (2026-02-27)

### Fixes

- Remove `postinstall` hook to avoid Bun dependency during npm global install
- Grammars are bundled via `bun run build` into `dist/lang/grammars`

## v6.11.0 - Architect Prompt Hardening (2026-02-26)

### Workflow Hardening

#### MODE Labels G�� Clear Architect Workflow Phases
Renamed internal workflow headers from "Phase N" to explicit MODE labels:
- `MODE: RESUME` G�� Resume detection
- `MODE: CLARIFY` G�� Requirement clarification
- `MODE: DISCOVER` G�� Codebase exploration
- `MODE: CONSULT` G�� SME consultation
- `MODE: PLAN` G�� Plan creation
- `MODE: CRITIC-GATE` G�� Plan review checkpoint
- `MODE: EXECUTE` G�� Task implementation
- `MODE: PHASE-WRAP` G�� Phase completion

**NAMESPACE RULE**: MODE labels refer to architect's internal workflow. Project plan phases remain "Phase N" in plan.md.

#### G�� HARD STOP G�� Pre-Commit Checklist
Mandatory 4-item checklist before marking any task complete:
- [ ] All QA gates passed (lint:check, secretscan, sast_scan)
- [ ] Reviewer approval documented
- [ ] Tests pass with evidence
- [ ] No security findings

There is no override. A commit without a completed QA gate is a workflow violation.

#### Observable Output G�� Required Print Statements
All blocking steps (5c-5m) now require explicit output:
```
G�� REQUIRED: Print {description} on all blocking steps
```
Ensures visibility into gate progress and failure points.

### Task Quality Enforcement

#### Task Granularity Rules
Tasks classified as SMALL/MEDIUM/LARGE with decomposition requirements:
- **SMALL**: 1 file, single verb, <2 hours
- **MEDIUM**: 1-2 files, compound action, <4 hours
- **LARGE**: Must decompose into smaller tasks

#### Task Atomicity Checks
Critic validates tasks are not oversized:
- Max 2 files per task (otherwise decompose)
- No compound verbs ("and", "plus", "with") in task descriptions
- Clear acceptance criteria required

#### TASK COMPLETION CHECKLIST
Emit before marking task complete:
- Evidence written to `.swarm/evidence/{taskId}/`
- plan.md updated with `[x] task complete`
- Completion confirmation printed

### Failure Handling

#### FAILURE COUNTING
Retry counter with escalation after 5 failures:
```
RETRY #{count}/5
```

#### RETRY PROTOCOL
Structured rejection format on gate failure:
```
RETRY #{count}/5
FAILED GATE: {gate_name}
REASON: {specific failure}
REQUIRED FIX: {actionable instruction}
RESUME AT: {step_5x}
```

### Anti-Rationalization

#### ANTI-EXEMPTION RULES (8 patterns blocked)
The following rationalizations are explicitly blocked:
1. "It's a simple change"
2. "Just updating docs"
3. "Only a config tweak"
4. "Hotfix, no time for QA"
5. "The tests pass locally"
6. "I'll clean it up later"
7. "No logic changes"
8. "Already reviewed the pattern"

There are NO simple changes. There are NO exceptions to the QA gate sequence.

### Security

#### AUTHOR BLINDNESS WARNING
Added to coder prompt: warns against self-review bias and requires treating own code with same scrutiny as others'.

### Updated Phase 5 QA Gate Sequence

```
coder G�� diff G�� syntax_check G�� placeholder_scan G�� imports G�� 
lint fix G�� build_check G�� pre_check_batch (4 parallel: lint:check, secretscan, sast_scan, quality_budget) G�� 
reviewer G�� security review G�� verification tests G�� adversarial tests G�� coverage check G�� complete
```

**Note**: `secretscan` and `sast_scan` now run inside `pre_check_batch`, not as standalone steps.

### Files Changed
- `src/agents/architect.ts` G�� MODE labels, HARD STOP, observable output, anti-exemption rules
- `src/agents/critic.ts` G�� Task granularity checks, atomicity validation
- `src/agents/coder.ts` G�� Author blindness warning
- `tests/unit/agents/architect-gates.test.ts` G�� Gate sequence tests
- `tests/unit/agents/architect-v6-prompt.test.ts` G�� Prompt structure validation
- `tests/unit/agents/architect-workflow-security.test.ts` G�� Security gate tests
- `tests/unit/agents/architect-adversarial.test.ts` G�� Anti-rationalization tests

---

## v6.10.0 - Parallel Pre-Check Batch (2026-02-26)

### New Features

#### pre_check_batch - Parallel Verification Tooling

**4x faster QA gates** by running independent checks in parallel:

- **lint:check** - Code quality verification (hard gate)
- **secretscan** - Secret detection (hard gate)  
- **sast_scan** - Static security analysis with 63+ rules (hard gate)
- **quality_budget** - Maintainability threshold enforcement

**Benefits**:
- Reduces total gate time from ~60s (sequential) to ~15s (parallel)
- All tools run via `p-limit` with max 4 concurrent operations
- Individual tool timeouts (60s) prevent cascading failures
- Unified `gates_passed` boolean for simplified gate logic

### New Configuration

```json
{
  "pipeline": {
    "parallel_precheck": true  // default: true
  }
}
```

Set to `false` to run gates sequentially (useful for debugging or resource constraints).

### Updated Phase 5 QA Gate Sequence

```
coder G�� diff G�� syntax_check G�� placeholder_scan G�� imports G�� 
lint fix G�� build_check G�� pre_check_batch (parallel) G�� 
reviewer G�� security reviewer G�� test_engineer G�� coverage check
```

### System Hints

Architect receives hints about parallel vs sequential mode via system enhancer hook. Phase 5 prompt updated to use `pre_check_batch` after `build_check`.

### Dependencies

- Added `p-limit@7.3.0` for concurrency control

### Upgrade Guide

**No breaking changes.**

1. Update to v6.10.0
2. Parallel pre-check enabled by default
3. Set `pipeline.parallel_precheck: false` to disable if needed
4. Run `bun test` to verify installation

---

## v6.9.0 - Quality & Anti-Slop Tooling (2026-02-25)

### New Features

#### syntax_check - Tree-sitter Parse Validation
- Validates syntax across 9+ languages (JS/TS, Python, Go, Rust, Java, PHP, C, C++, C#)
- Uses Tree-sitter parsers for accurate error detection
- Runs before all other gates to catch syntax errors early

#### placeholder_scan - Anti-Slop Detection
- Detects TODO/FIXME/TBD/XXX comments in production code
- Identifies placeholder text and stub implementations
- Prevents shipping incomplete or "sloppy" code
- Configurable allow_globs for docs/tests directories

#### sast_scan - Static Security Analysis
- 63+ offline security rules across 9 languages
- High-signal, low false-positive detection
- Tier A: Built-in rules (always available)
- Tier B: Optional Semgrep integration (if on PATH)
- Rules cover: eval, command injection, deserialization, buffer overflow, etc.

#### sbom_generate - Dependency Tracking
- Generates CycloneDX v1.5 SBOMs
- Supports 8 ecosystems: Node.js, Python, Rust, Go, Java, .NET, Swift, Dart
- Parses lock files: package-lock.json, Cargo.lock, poetry.lock, go.sum, etc.
- Non-blocking evidence collection

#### build_check - Build Verification
- Runs repo-native build/typecheck commands
- Supports 10+ ecosystems with automatic detection
- Graceful skip when toolchain unavailable
- Captures build output for debugging

#### quality_budget - Maintainability Enforcement
- Enforces 4 quality metrics:
  - Complexity delta (cyclomatic complexity)
  - Public API delta (new exports)
  - Duplication ratio (copy-paste detection)
  - Test-to-code ratio (coverage proxy)
- Configurable thresholds per project
- Integrated with `/swarm benchmark --ci-gate`

### New Evidence Types
- `syntax` - Syntax check results
- `placeholder` - Placeholder scan findings
- `sast` - Security analysis findings
- `sbom` - Software Bill of Materials
- `build` - Build verification results
- `quality_budget` - Quality metrics and violations

### Configuration

New `gates` config section in `.opencode/swarm.json`:

```json
{
  "gates": {
    "syntax_check": { "enabled": true },
    "placeholder_scan": { "enabled": true },
    "sast_scan": { "enabled": true },
    "sbom_generate": { "enabled": true },
    "build_check": { "enabled": true },
    "quality_budget": {
      "enabled": true,
      "max_complexity_delta": 5,
      "max_public_api_delta": 10,
      "max_duplication_ratio": 0.05,
      "min_test_to_code_ratio": 0.3
    }
  }
}
```

### Complete QA Gate Sequence

```
coder G�� diff G�� syntax_check G�� placeholder_scan G�� imports G�� 
lint G�� secretscan G�� sast_scan G�� build_check G�� quality_budget G�� 
reviewer G�� security reviewer G�� test_engineer G�� coverage check
```

### Local-Only Guarantee

All v6.9.0 quality tools run **locally** without:
- Docker containers
- Network connections
- External APIs
- Cloud services

Optional enhancement: Semgrep (only if already installed on PATH)

### Upgrade Guide

**No breaking changes.**

1. Update to v6.9.0
2. New gates are enabled by default
3. Configure thresholds in `.opencode/swarm.json` (optional)
4. Run `bun test` to verify installation

### Stats
- 6 new tools
- 6 new evidence types
- 12 total evidence types
- 1,100+ tests passing
- 63 SAST rules
- 11 supported languages

---

## Previous Versions

### v6.8.x
- Evidence system
- Benchmark suite
- CI gate
