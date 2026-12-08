# Catalog provenance

`catalog.json` is generated from the local `apl-ref-tournament-runner` files
`src/renderer/mods.json` and `getModSettingDefinitions()` in
`src/renderer/tournament/builder.mjs`, inspected 2026-09-27.
The upstream MIT license is retained in `LICENSE-apl-ref.txt`.

The catalog is bundled, not fetched during editing. Its mode flags, incompatible
mods and parameter definitions supply the editor controls and validation.
New lazer mods or changed bounds require a catalog update and verification.
The MM policy additionally excludes autoplay/automation, key-changing mods,
Dual Stages and mandatory NF. Cover is allowed in mania.
