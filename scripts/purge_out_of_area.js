'use strict';

// Purge coverage cells beyond a radius (miles) from a center point.
// Defaults to AREA_RADIUS (200 miles) from Spokane, WA, the same limit uploads use.
//
// Usage:
//   node scripts/purge_out_of_area.js [--dry-run] [--miles 200]

const ngeohash = require('ngeohash');
const db = require('../lib/db');
const redis = require('../lib/redis');

const CENTER = { lat: 47.6588, lon: -117.4260 }; // Spokane, WA
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const milesIdx = args.indexOf('--miles');
const MAX_MILES = milesIdx !== -1 ? parseFloat(args[milesIdx + 1]) : 200;

function haversine(lat1, lon1, lat2, lon2) {
  const R = 3958.8;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180)
    * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function main() {
  console.log(`Radius: ${MAX_MILES} miles from Spokane${DRY_RUN ? ' [DRY RUN]' : ''}`);

  const { rows } = await db.query('SELECT geohash, shard_prefix FROM coverage_cells');
  console.log(`Total cells: ${rows.length}`);

  const toDelete = [];
  for (const { geohash, shard_prefix } of rows) {
    const { latitude, longitude } = ngeohash.decode(geohash);
    if (haversine(CENTER.lat, CENTER.lon, latitude, longitude) > MAX_MILES) {
      toDelete.push({ geohash, shard_prefix });
    }
  }

  console.log(`Cells outside ${MAX_MILES} miles: ${toDelete.length}`);
  if (toDelete.length === 0 || DRY_RUN) {
    if (DRY_RUN && toDelete.length > 0) {
      console.log('Sample cells that would be deleted:');
      for (const { geohash } of toDelete.slice(0, 5)) {
        const { latitude, longitude } = ngeohash.decode(geohash);
        const d = haversine(CENTER.lat, CENTER.lon, latitude, longitude);
        console.log(`  ${geohash}  ${latitude.toFixed(4)}, ${longitude.toFixed(4)}  (${Math.round(d)} mi)`);
      }
    }
    await db.end();
    await redis.quit();
    return;
  }

  // Delete in batches
  const hashes = toDelete.map(r => r.geohash);
  const BATCH = 500;
  for (let i = 0; i < hashes.length; i += BATCH) {
    const batch = hashes.slice(i, i + BATCH);
    const ph = batch.map((_, j) => `$${j + 1}`).join(',');
    await db.query(`DELETE FROM coverage_cells WHERE geohash IN (${ph})`, batch);
    process.stdout.write(`\rDeleted ${Math.min(i + BATCH, hashes.length)}/${hashes.length}...`);
  }
  console.log('\nDone deleting.');

  // Rebuild shard_index for affected shards (some may now be empty)
  const affectedPrefixes = [...new Set(toDelete.map(r => r.shard_prefix))];

  // Remove shards that are now empty
  await db.query(
    `DELETE FROM shard_index WHERE prefix = ANY($1)
     AND prefix NOT IN (SELECT DISTINCT shard_prefix FROM coverage_cells WHERE shard_prefix = ANY($1))`,
    [affectedPrefixes]
  );

  // Rebuild remaining
  await db.query(
    `INSERT INTO shard_index (prefix, cells, samples, last_update, version)
     SELECT shard_prefix, COUNT(*), COALESCE(SUM(samples),0), MAX(last_update), 1
     FROM coverage_cells WHERE shard_prefix = ANY($1)
     GROUP BY shard_prefix
     ON CONFLICT (prefix) DO UPDATE SET
       cells       = EXCLUDED.cells,
       samples     = EXCLUDED.samples,
       last_update = EXCLUDED.last_update,
       version     = shard_index.version + 1`,
    [affectedPrefixes]
  );

  await db.query(
    `INSERT INTO global_version (id, version) VALUES (1,1)
     ON CONFLICT (id) DO UPDATE SET version = global_version.version + 1`
  );

  // Flush Redis
  const cacheKeys = [
    'index', 'global_version',
    ...affectedPrefixes.map(p => `shard:${p}`),
    ...affectedPrefixes.map(p => `shard:slim:${p}`),
  ];
  await redis.del(...cacheKeys);

  console.log(`Purged ${toDelete.length} cells. Rebuilt ${affectedPrefixes.length} shards.`);
  await db.end();
  await redis.quit();
}

main().catch(err => { console.error(err); process.exit(1); });
