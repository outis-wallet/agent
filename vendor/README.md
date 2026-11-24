# Vendored packages

`starkware-libs-starknet-privacy-sdk-0.14.3-rc.8-cddb3a27.tgz` is StarkWare's STRK20 SDK
(`@starkware-libs/starknet-privacy-sdk`, Apache-2.0, with its licence inside the package), built from
[starkware-libs/starknet-privacy](https://github.com/starkware-libs/starknet-privacy) at commit
`f9256c5e37682d37437e69a795ddd51d924c9b97`. It is not on the public npm registry.

It differs from StarkWare's build in the entry points of its `package.json`: `./discovery` (finding
notes through a Starknet node), `./simulation` and `./utils` are added, so that they can be imported
without the test helpers they ship next to.

`@outis-wallet/agent-cli` is the only package here that uses it, for its `private` commands, and
bundles it into `dist/outis.mjs`.
