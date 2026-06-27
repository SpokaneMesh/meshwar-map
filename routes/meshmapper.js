'use strict';

const express = require('express');
const router = express.Router();
const ngeohash = require('ngeohash');
const db = require('../lib/db');
const redis = require('../lib/redis');
const { internalError } = require('../lib/auth');
const { shardPrefix, decayFactor, isWithinArea } = require('../lib/aggregation');
const { createRateLimiter } = require('../lib/rateLimit');

const rateLimiter = createRateLimiter(redis, { max: 60, window: 60, keyPrefix: 'mm_rl' });

// Parse "4e(12.25),77(-3.0)" → [{id:'4e', snr:12.25}, {id:'77', snr:-3.0}]
function parseHeardRepeats(str) {
  if (!str || str === 'None') return [];
  return str.split(',').flatMap(part => {
    const m = part.trim().match(/^(\w+)\(([^)]+)\)$/);
    return m ? [{ id: m[1], snr: parseFloat(m[2]) }] : [];
  });
}

// Translate MeshMapper TX/RX pings → coverage cells (same shape as aggregateSamples output)
function translatePings(pings) {
  const coverage = {};
  const now = new Date().toISOString();

  for (const ping of pings) {
    if (ping.type !== 'TX' && ping.type !== 'RX') continue;
    if (!ping.lat || !ping.lon || !isWithinArea(ping.lat, ping.lon)) continue;

    const hash = ngeohash.encode(ping.lat, ping.lon, 7);
    const ts = ping.timestamp ? new Date(ping.timestamp * 1000).toISOString() : now;

    if (!coverage[hash]) {
      coverage[hash] = {
        received: 0, lost: 0, samples: 0,
        repeaters: {},
        firstSeen: ts,
        lastUpdate: ts,
        appVersion: 'meshmapper',
      };
    }

    const cell = coverage[hash];
    const heard = parseHeardRepeats(ping.heard_repeats);

    if (heard.length > 0) {
      cell.received += 1;
      for (const r of heard) {
        if (!cell.repeaters[r.id] || ts > cell.repeaters[r.id].lastSeen) {
          cell.repeaters[r.id] = { name: r.id, snr: r.snr, rssi: null, lastSeen: ts };
        }
      }
    } else {
      cell.lost += 1;
    }

    cell.samples += 1;
    if (ts > cell.lastUpdate) cell.lastUpdate = ts;
  }

  return coverage;
}

// POST /api/meshmapper
// Accepts MeshMapper custom API endpoint format:
//   Headers: X-API-Key: <contributor token>
//   Body:    { "data": [ {type, lat, lon, timestamp, heard_repeats, ...} ] }
router.post('/', rateLimiter, async (req, res) => {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey) return res.status(401).json({ error: 'X-API-Key header required' });

  try {
    const authResult = await db.query(
      `SELECT ct.user_id, ct.active, u.enabled
       FROM contributor_tokens ct
       JOIN admin_users u ON ct.user_id = u.id
       WHERE ct.key = $1`,
      [apiKey.toUpperCase()]
    );
    const authRow = authResult.rows[0];
    if (!authRow || !authRow.active || !authRow.enabled) {
      return res.status(401).json({ error: 'Invalid or disabled token' });
    }
    const userId = authRow.user_id;

    const { data } = req.body;
    if (!Array.isArray(data) || data.length === 0) {
      return res.status(400).json({ error: 'data array required' });
    }

    const newCoverage = translatePings(data);
    if (Object.keys(newCoverage).length === 0) {
      return res.json({ success: true, cellsCreated: 0, cellsUpdated: 0 });
    }

    const affectedPrefixes = [...new Set(Object.keys(newCoverage).map(shardPrefix))];
    const ph = affectedPrefixes.map((_, i) => `$${i + 1}`).join(',');

    const existingRows = await db.query(
      `SELECT geohash, received, lost, samples, repeaters, first_seen, last_update, app_version
       FROM coverage_cells WHERE shard_prefix IN (${ph})`,
      affectedPrefixes
    );

    const existing = {};
    for (const row of existingRows.rows) {
      existing[row.geohash] = {
        received:   parseFloat(row.received),
        lost:       parseFloat(row.lost),
        samples:    row.samples,
        repeaters:  row.repeaters,
        firstSeen:  row.first_seen,
        lastUpdate: row.last_update?.toISOString(),
        appVersion: row.app_version,
      };
    }

    let cellsCreated = 0, cellsUpdated = 0, pointsEarned = 0, scoredNewCells = 0;
    const upserts = [];

    for (const [hash, newCell] of Object.entries(newCoverage)) {
      const old = existing[hash];

      let basePts;
      if (!old)                  { basePts = 10; scoredNewCells++; }
      else if (old.samples < 10) { basePts = 5; }
      else if (old.samples < 50) { basePts = 2; }
      else                       { basePts = 0; }
      pointsEarned += basePts + (newCell.received > 0 ? 2 : 0);

      if (old) {
        const decay = decayFactor(old.lastUpdate);
        upserts.push({
          hash,
          prefix:     shardPrefix(hash),
          received:   old.received * decay + newCell.received,
          lost:       old.lost * decay + newCell.lost,
          samples:    old.samples + newCell.samples,
          repeaters:  { ...old.repeaters, ...newCell.repeaters },
          firstSeen:  old.firstSeen,
          lastUpdate: newCell.lastUpdate > old.lastUpdate ? newCell.lastUpdate : old.lastUpdate,
          appVersion: 'meshmapper',
        });
        cellsUpdated++;
      } else {
        upserts.push({ hash, prefix: shardPrefix(hash), ...newCell });
        cellsCreated++;
      }
    }

    for (const cell of upserts) {
      await db.query(
        `INSERT INTO coverage_cells
           (geohash, shard_prefix, received, lost, samples, repeaters,
            first_seen, last_update, app_version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (geohash) DO UPDATE SET
           received    = EXCLUDED.received,
           lost        = EXCLUDED.lost,
           samples     = EXCLUDED.samples,
           repeaters   = EXCLUDED.repeaters,
           last_update = EXCLUDED.last_update,
           app_version = EXCLUDED.app_version`,
        [
          cell.hash, cell.prefix,
          cell.received, cell.lost, cell.samples,
          JSON.stringify(cell.repeaters),
          cell.firstSeen, cell.lastUpdate, cell.appVersion,
        ]
      );
    }

    await db.query(
      `INSERT INTO shard_index (prefix, cells, samples, last_update, version)
       SELECT shard_prefix,
              COUNT(*) AS cells,
              COALESCE(SUM(samples), 0) AS samples,
              MAX(last_update) AS last_update,
              1
       FROM coverage_cells
       WHERE shard_prefix = ANY($1)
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

    const cacheKeys = [
      'index', 'global_version',
      ...affectedPrefixes.map(p => `shard:${p}`),
      ...affectedPrefixes.map(p => `shard:slim:${p}`),
    ];
    await redis.del(...cacheKeys);

    const affectedHashes = Object.keys(newCoverage);
    if (affectedHashes.length) {
      const ph2 = affectedHashes.map((_, i) => `($1, $${i + 2}, NOW())`).join(',');
      await db.query(
        `INSERT INTO user_contributions (user_id, geohash, updated_at) VALUES ${ph2}
         ON CONFLICT (user_id, geohash) DO UPDATE SET updated_at = NOW()`,
        [userId, ...affectedHashes]
      );
    }

    if (pointsEarned > 0) {
      await db.query(
        'UPDATE admin_users SET total_points = total_points + $1 WHERE id = $2',
        [pointsEarned, userId]
      );
      await db.query(
        'INSERT INTO point_events (user_id, points, new_cells) VALUES ($1, $2, $3)',
        [userId, pointsEarned, scoredNewCells]
      );
    }

    return res.json({ success: true, cellsCreated, cellsUpdated });

  } catch (err) {
    internalError(res, err, 'POST /api/meshmapper');
  }
});

module.exports = router;
