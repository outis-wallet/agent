# Third-party code in this package

`dist/outis.mjs` is one bundled file. It contains this package's own code (MIT, see `LICENSE`) and
the code of the packages it is built from.

## StarkWare's STRK20 privacy SDK

`@starkware-libs/starknet-privacy-sdk` 0.14.3-rc.8, built from
[starkware-libs/starknet-privacy](https://github.com/starkware-libs/starknet-privacy) at commit
`f9256c5e37682d37437e69a795ddd51d924c9b97`. The `private` commands use it to build and prove the
account's actions in a privacy pool.

It is licensed under the Apache License, Version 2.0. A copy is in
`licenses/starknet-privacy-sdk.LICENSE`. Its code is bundled unchanged. The build this repository
vendors (`vendor/` at the repository's root) differs from StarkWare's only in the entry points its
`package.json` lists.
