# Geographic Data Attribution & Provenance

## Copernicus DEM GLO-30 (Elevation Data)
- **Source:** Airbus Defence and Space / European Space Agency via Copernicus DEM GLO-30 Public COG Registry (`https://copernicus-dem-30m.s3.amazonaws.com/`) and Microsoft Planetary Computer STAC API (`https://planetarycomputer.microsoft.com/api/stac/v1`)
- **License:** Open Access under European Union space data policy — © Copernicus DEM contributors / Airbus Defence and Space.
- **Acquired Assets:**
  - `Copernicus_DSM_COG_10_N34_00_W007_00_DEM.tif` (25,902,926 bytes)
  - `Copernicus_DSM_COG_10_N33_00_W007_00_DEM.tif` (43,831,848 bytes)
- **Local Path:** `/data/dem/`
- **Preprocessed Runtime Grid:** `/public/data/rabat-dem-grid.json` (generated via `node scripts/preprocess-dem.mjs`, EPSG:4326 / EGM2008 meters, Predictor=3 decoded).

## OpenStreetMap Data (ODbL 1.0)

- **Source:** OpenStreetMap contributors via Overpass API (`https://maps.mail.ru/osm/tools/overpass/api/interpreter`)
- **License:** Open Database License (ODbL) v1.0 (`https://opendatacommons.org/licenses/odbl/`) — © OpenStreetMap contributors (`https://www.openstreetmap.org/copyright`)
- **Snapshot Timestamp:** `2026-12-09T03:57:46Z`
- **Import Pipeline:** Reproducible via `node scripts/import-rabat-osm.mjs`, producing `src/data/osm/rabatOsmData.ts`.

### Verified Features Imported

1. **Hassan / Central Rabat District (`lat 34.016..34.030, lon -6.834..-6.815` -> chunks `[-7..9, -8..6]`)**
   - Road network: 773 connected graph nodes and 953 road segments (`trunk`, `primary`, `secondary`, `tertiary`, `residential` / `unclassified`) filtered to the largest connected component.
   - Verified landmarks:
     - **Tour Hassan** (OSM way `253426261`) at local `(296.31, -182.06)`
     - **Mausolée Mohammed V** (OSM way `278577671`) at local `(422.13, -17.86)`
    - Verified Hassan precinct building footprints: 195 OSM building bounding boxes (`lat 34.020..34.026, lon -6.827..-6.819`).

2. **Hydrography Across the 13 km × 13 km World (`lat 33.964..34.082, lon -6.898..-6.755`)**
   - **Oued Bou Regreg** river polygon (OSM way `8692302`, simplified to 272 vertices).
   - **Atlantic Coastline** chained from verified OSM `natural=coastline` ways (`185209108` through `208145446`) into a closed offshore boundary polygon (386 vertices).

## Non-OSM Placeholder & Procedural Regions

The following remain **coarse approximations or procedural placeholders** and are NOT represented as surveyed street-level maps:
- Outer Rabat districts outside chunks `[-7..9, -8..6]` (including Agdal, Hay Riad, outer urban infill, and greenbelt) still use procedural grid roads and deterministic placeholder blocks.
- Central civic plaza chunks `(0, 0)` and `(0, 1)` are intentionally preserved obstacle-free around the existing gameplay spawn and test missions.
- Terrain elevation remains flat (`y = 0` on dry land, `y = -0.35` to `-0.6` on water surfaces/beds) pending a verified DEM elevation milestone.
