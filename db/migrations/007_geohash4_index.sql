-- Expression index for 4-char geohash sub-shard queries.
-- Allows the API to efficiently serve street-level viewport slices
-- without loading entire 3-char shards (~20k cells).
CREATE INDEX IF NOT EXISTS idx_coverage_geohash4
    ON coverage_cells ((LEFT(geohash, 4)));
