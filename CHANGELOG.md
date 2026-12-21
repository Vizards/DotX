# Changelog

## [0.1.6](https://github.com/Vizards/DotX/compare/v0.1.5...v0.1.6) (2026-12-21)


### Bug Fixes

* capture async user message notifications ([#30](https://github.com/Vizards/DotX/issues/30)) ([e2257ff](https://github.com/Vizards/DotX/commit/e2257ff1b9fa2dfea56fbb47489240c36ae7c879))

## [0.1.5](https://github.com/Vizards/DotX/compare/v0.1.4...v0.1.5) (2026-12-14)


### Bug Fixes

* **deps:** update ws, cross-spawn and wrangler to resolve security advisories ([#28](https://github.com/Vizards/DotX/issues/28)) ([4ac6450](https://github.com/Vizards/DotX/commit/4ac6450d29b405271d5565eed3befe9e4fb3d803))
* **desktop:** decouple macOS owner process and support native speed/plan mode ([#25](https://github.com/Vizards/DotX/issues/25)) ([7fcc91c](https://github.com/Vizards/DotX/commit/7fcc91c78955223f062e0dc0d735c2b7f33c0f39))

## [0.1.4](https://github.com/Vizards/DotX/compare/v0.1.3...v0.1.4) (2026-12-03)


### Bug Fixes

* **desktop:** keep permissions and async asks available without coordination ([#19](https://github.com/Vizards/DotX/issues/19)) ([e70ab03](https://github.com/Vizards/DotX/commit/e70ab03d26a986b71a409504e06ee8de2480b395))
* retry after device disconnect ([#18](https://github.com/Vizards/DotX/issues/18)) ([ed7e962](https://github.com/Vizards/DotX/commit/ed7e9622603e6f985a532aa25bfbed080a53edc2))

## [0.1.3](https://github.com/Vizards/DotX/compare/v0.1.2...v0.1.3) (2026-11-11)


### Features

* **desktop:** add native Windows support ([#12](https://github.com/Vizards/DotX/issues/12)) ([e0aea23](https://github.com/Vizards/DotX/commit/e0aea23744d616e5753c95f714dc7b4ac0dbc04b))
* make Cloudflare the primary browser sign-in method ([#13](https://github.com/Vizards/DotX/issues/13)) ([b23fba9](https://github.com/Vizards/DotX/commit/b23fba92f07f1d9ab3ade496f1de9e4338f6f0b6))


### Bug Fixes

* make guide links work in GitHub and release packages ([#17](https://github.com/Vizards/DotX/issues/17)) ([5a676bd](https://github.com/Vizards/DotX/commit/5a676bd93e2a07e3a48de946427738d8f9ef08b9))
* preserve guide links in source and release packages ([5a676bd](https://github.com/Vizards/DotX/commit/5a676bd93e2a07e3a48de946427738d8f9ef08b9))
* secure Wrangler dependencies and reuse the available CLI ([#16](https://github.com/Vizards/DotX/issues/16)) ([54622c1](https://github.com/Vizards/DotX/commit/54622c184a083b19bcf88469119ed2761bc921a4))

## [0.1.2](https://github.com/Vizards/DotX/compare/v0.1.1...v0.1.2) (2026-11-03)


### Bug Fixes

* **oauth:** return retryable errors for transient client metadata failures ([#9](https://github.com/Vizards/DotX/issues/9)) ([459535f](https://github.com/Vizards/DotX/commit/459535f3585990ab5bcd4ebc11f07b4200544a7d))

## [0.1.1](https://github.com/Vizards/DotX/compare/v0.1.0...v0.1.1) (2026-10-31)


### Features

* add Muse personal agent connection guide ([#6](https://github.com/Vizards/DotX/issues/6)) ([0f66818](https://github.com/Vizards/DotX/commit/0f66818a2eac5e42154de212bf68dbd71cbc2124))

## [0.1.0](https://github.com/Vizards/DotX/compare/v0.0.1...v0.1.0) (2026-10-30)


### ⚠ BREAKING CHANGES

* upgrading from 0.0.1 requires a fresh DotX Server installation, Desktop enrollment and Personal Agent authorization. The wire protocol changes from 4 to 5. Native Codex accounts, projects and conversations are preserved.

### Features

* redesign DotX authentication and client enrollment ([#3](https://github.com/Vizards/DotX/issues/3)) ([d60dac5](https://github.com/Vizards/DotX/commit/d60dac59522eff1e875f8a0f8e49468c46233599))

## 0.0.1 (2026-10-22)


### Features

* add opt-in dev release discovery ([986da52](https://github.com/Vizards/DotX/commit/986da52171641166bbbf3b132c80b303b15aec65))
* expose DotX usage instructions as a tool ([bb9039b](https://github.com/Vizards/DotX/commit/bb9039b26fb3b7ea3b8c5271b7b5f051df66d70d))
* initialize DotX desktop and self-hosted MCP service ([17f51a7](https://github.com/Vizards/DotX/commit/17f51a7d20e6920403ba322bea0e14f2115c8bc8))
* load MCP guidance by task goal ([7659c34](https://github.com/Vizards/DotX/commit/7659c343404d0eadde7de481f5ef29dbc739dbbc))
* prepare Personal Agent onboarding and product branding ([965af00](https://github.com/Vizards/DotX/commit/965af00a27215837a3ed1a2ce29cd0f8ffce0e3f))
* simplify authorization pages and grant full DotX access ([1b0e38e](https://github.com/Vizards/DotX/commit/1b0e38ede107d7ebe1888d505911e4a695385fc7))


### Bug Fixes

* clarify native activation and support RC prereleases ([7f6af94](https://github.com/Vizards/DotX/commit/7f6af947b80e5ce3b01d8e953cac5a9379777694))
* coordinate update permissions before delegating work ([54db915](https://github.com/Vizards/DotX/commit/54db91558a65ceedf2eca2ddd5a5119c0e4b80d0))
* describe opt-in discovery in prerelease notes ([0ef49d3](https://github.com/Vizards/DotX/commit/0ef49d365304958373e11dbf34bc1b258c5e9d5e))
* keep one active desktop connector per installation ([4f8f3f9](https://github.com/Vizards/DotX/commit/4f8f3f9e1f4dd823f6a8841b53001048ee642c93))
* link update guidance to web-readable release source ([876a532](https://github.com/Vizards/DotX/commit/876a5323332dcb382f3edfd7710dd2bc31881e75))
* preserve native fetch receiver in Workers discovery ([f5d1071](https://github.com/Vizards/DotX/commit/f5d1071bc5262c4d1ce5a1bb0094c364d53c4810))
* retire stale connector routes and clarify invocation guidance ([7a144b2](https://github.com/Vizards/DotX/commit/7a144b2e1d5cc85f9bfe9bbd8116b77c55144acf))
* scope event subscriptions to a single native turn ([9810ad8](https://github.com/Vizards/DotX/commit/9810ad81dfc09b658f1e66dcc743e7b6eeaddd6e))
* validate generated releases and upload correct asset types ([89077d9](https://github.com/Vizards/DotX/commit/89077d916bc02994c5b0be10f1761874f0c5403f))
