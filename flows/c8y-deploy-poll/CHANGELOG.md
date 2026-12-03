# Changelog

## [0.7.0](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.6.1...c8y-deploy-poll-v0.7.0) (2026-12-03)


### Features

* **c8y-deploy-poll:** only check occasionally for a missing deployment service ([#147](https://github.com/thin-edge/tedge-flows-examples/issues/147)) ([73ba8f0](https://github.com/thin-edge/tedge-flows-examples/commit/73ba8f0882c638b3143f10a2a32578a168c7c32e))

## [0.6.1](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.6.0...c8y-deploy-poll-v0.6.1) (2026-11-05)


### Bug Fixes

* **c8y-deploy-poll:** do not wait for the software update which installed the flow ([#144](https://github.com/thin-edge/tedge-flows-examples/issues/144)) ([8226036](https://github.com/thin-edge/tedge-flows-examples/commit/82260368a32efc5f17f9d0e87dd8b559d0a2ca9d))

## [0.6.0](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.5.2...c8y-deploy-poll-v0.6.0) (2026-11-04)


### Features

* **c8y-deploy-poll:** detect the package manager, OS and firmware updater of the device ([#142](https://github.com/thin-edge/tedge-flows-examples/issues/142)) ([5bd4f23](https://github.com/thin-edge/tedge-flows-examples/commit/5bd4f23d8efc65c044de4c420a8e5b2a3d5c590b))

## [0.5.2](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.5.1...c8y-deploy-poll-v0.5.2) (2026-10-09)


### Bug Fixes

* **c8y-deploy-poll:** recover from a deployment state whose command is no longer running ([#140](https://github.com/thin-edge/tedge-flows-examples/issues/140)) ([18dc123](https://github.com/thin-edge/tedge-flows-examples/commit/18dc123ebfa183851c41e1896087d8bbd317a4e4))

## [0.5.1](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.5.0...c8y-deploy-poll-v0.5.1) (2026-10-09)


### Bug Fixes

* **c8y-deploy-poll:** retry a dry run once when the local proxy returns 502 ([#138](https://github.com/thin-edge/tedge-flows-examples/issues/138)) ([9bb9bad](https://github.com/thin-edge/tedge-flows-examples/commit/9bb9bad02415cbabf21854a882f7713775e33e4a))

## [0.5.0](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.4.1...c8y-deploy-poll-v0.5.0) (2026-10-09)


### Features

* **c8y-deploy-poll:** use defaults targeted for a demo ([#136](https://github.com/thin-edge/tedge-flows-examples/issues/136)) ([25c4ec8](https://github.com/thin-edge/tedge-flows-examples/commit/25c4ec859549f2bf4b291b86282fa86b9479dbf3))

## [0.4.1](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.4.0...c8y-deploy-poll-v0.4.1) (2026-10-05)


### Bug Fixes

* **c8y-deploy:** keep the deployment twin consistent when the flows race ([#134](https://github.com/thin-edge/tedge-flows-examples/issues/134)) ([46aca9c](https://github.com/thin-edge/tedge-flows-examples/commit/46aca9ceac67c7e6972abc6bbf4a9b1918828d48))

## [0.4.0](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.3.0...c8y-deploy-poll-v0.4.0) (2026-09-26)


### Features

* **c8y-deploy:** report the installed version separately from the assigned version ([#132](https://github.com/thin-edge/tedge-flows-examples/issues/132)) ([3efc93f](https://github.com/thin-edge/tedge-flows-examples/commit/3efc93fefdb3091aa11c15fff788cfe60906221a))

## [0.3.0](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.2.0...c8y-deploy-poll-v0.3.0) (2026-09-25)


### Features

* **c8y-deploy-poll:** add a reset topic to retry a version after giving up ([#130](https://github.com/thin-edge/tedge-flows-examples/issues/130)) ([1697c27](https://github.com/thin-edge/tedge-flows-examples/commit/1697c273d4a08303081bd27f47a4ff5c2ae67955))

## [0.2.0](https://github.com/thin-edge/tedge-flows-examples/compare/c8y-deploy-poll-v0.1.0...c8y-deploy-poll-v0.2.0) (2026-09-24)


### Features

* add Cumulocity deployment flows (experimental) ([#124](https://github.com/thin-edge/tedge-flows-examples/issues/124)) ([cefa059](https://github.com/thin-edge/tedge-flows-examples/commit/cefa059293fb1d7c3353d100732fc4f14cfbac0d))
