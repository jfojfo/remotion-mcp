# Broken overlays

Each directory is copied **on top of** a copy of `../basic` by the tests:

| Overlay | Expected failure |
| --- | --- |
| `syntax/` | `src/Broken.tsx` has a syntax error → `BUNDLE_FAILED`, log names `src/Broken.tsx` |
| `missing-import/` | imports a package that is not installed → `BUNDLE_FAILED` |
| `missing-asset/` | composition `MissingAsset` loads `public/does-not-exist.png` → `ASSET_LOAD_FAILED` |
| `timeout-render/` | composition `Hang` never calls `continueRender()` → `OPERATION_TIMEOUT` |
| `timeout-metadata/` | `calculateMetadata` never resolves → `list_compositions` returns `OPERATION_TIMEOUT` |
