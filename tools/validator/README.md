# Copied validator

A copy of the Axolotl Tapper app's own pack rules, so the market checks packs exactly like the app loads them:
`tools/validate_skin.{py,js}`, `lib/core/{manifest,keyboards,variants,items}.js` and the JSON (no art) of the
`pixel-axolotl` reference skin for rig `axolotl-v1`. Same paths as in the app repo, so the imports work unchanged.
MIT licensed (LICENSE-MIT). Copy them again whenever the app's skin or item format changes.
