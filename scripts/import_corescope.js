'use strict';

// One-time import of @[MapperBot] wardrive pings from CoreScope REST API.
//
// CoreScope returns one row per observer per packet. We group by packet hash,
// extract GPS from text, then upsert into coverage_cells.
//
// Usage (from VPS inside meshwar-map container or with DB access):
//   node scripts/import_corescope.js
//
// Env vars used (from .env):
//   DATABASE_URL, CORESCOPE_URL, CORESCOPE_API_KEY

const ngeohash = require('ngeohash');
const { isWithinArea } = require('../lib/aggregation');
const pg = require('../lib/db');

// CoreScope internal IP on shared Docker network: 172.18.0.8:3000
const CORESCOPE_URL = process.env.CORESCOPE_URL || 'http://172.18.0.8:3000';
const CORESCOPE_KEY = process.env.CORESCOPE_API_KEY;
const LAT_LON_RE = /@\[MapperBot\]\s+([\d.-]+),\s*([\d.-]+)/;
const PAGE = 100;

if (!CORESCOPE_KEY) {
  console.error('CORESCOPE_API_KEY env var required');
  process.exit(1);
}

function shardPrefix(hash) { return hash.substring(0, 3); }

function decayFactor(ts) {
  const age = (Date.now() - new Date(ts).getTime()) / 86400000;
  if (age > 90) return 0.2;
  if (age > 30) return 0.5;
  if (age > 14) return 0.7;
  if (age > 7)  return 0.85;
  return 1.0;
}

async function fetchPage(offset) {
  const url = `${CORESCOPE_URL}/api/packets?channel=%23wardriving&limit=${PAGE}&offset=${offset}`;
  const res = await fetch(url, { headers: { 'X-API-Key': CORESCOPE_KEY } });
  if (!res.ok) throw new Error(`CoreScope API ${res.status}: ${await res.text()}`);
  return res.json();
}

async function main() {
  // Page through all #wardriving packets, group by transmission hash
  const byHash = new Map();
  let offset = 0;
  let total = null;

  console.log('Fetching #wardriving packets from CoreScope...');
  do {
    const page = await fetchPage(offset);
    if (total === null) {
      total = page.total;
      console.log(`Total #wardriving observations: ${total}`);
    }

    for (const pkt of page.packets) {
      let decoded;
      try { decoded = JSON.parse(pkt.decoded_json); } catch { continue; }
      const text = decoded.text || '';
      const m = text.match(LAT_LON_RE);
      if (!m) continue;

      const h = pkt.hash;
      if (!byHash.has(h)) {
        byHash.set(h, {
          lat: parseFloat(m[1]),
          lon: parseFloat(m[2]),
          ts: pkt.timestamp || pkt.first_seen,
          observers: [],
        });
      }
      if (pkt.observer_name) {
        byHash.get(h).observers.push({
          name: pkt.observer_name,
          snr:  pkt.snr  ?? null,
          rssi: pkt.rssi ?? null,
        });
      }
    }

    offset += PAGE;
  } while (offset < total);

  console.log(`Found ${byHash.size} unique MapperBot pings`);

  // Translate to coverage cells
  const coverage = {};
  for (const { lat, lon, ts, observers } of byHash.values()) {
    if (!lat || !lon || !isWithinArea(lat, lon)) continue;
    const geohash = ngeohash.encode(lat, lon, 7);
    const timestamp = new Date(ts).toISOString();
    const bestSnr = observers.length > 0 ? Math.max(...observers.map(o => o.snr ?? -999)) : -999;

    if (!coverage[geohash]) {
      coverage[geohash] = {
        received: 0, lost: 0, samples: 0,
        repeaters: {},
        firstSeen: timestamp,
        lastUpdate: timestamp,
      };
    }
    const cell = coverage[geohash];

    if (bestSnr >= 0) {
      cell.received += 1;
      for (const obs of observers) {
        if (!obs.name || (obs.snr ?? -999) < 0) continue;
        const id = obs.name.split('-')[0].substring(0, 16);
        if (!cell.repeaters[id] || timestamp > cell.repeaters[id].lastSeen) {
          cell.repeaters[id] = { name: obs.name, snr: obs.snr, rssi: obs.rssi, lastSeen: timestamp };
        }
      }
    } else {
      cell.lost += 1;
    }

    cell.samples += 1;
    if (timestamp > cell.lastUpdate) cell.lastUpdate = timestamp;
    if (timestamp < cell.firstSeen)  cell.firstSeen  = timestamp;
  }

  const hashes = Object.keys(coverage);
  console.log(`Coverage cells to upsert: ${hashes.length}`);

  // Load existing cells for affected shards
  const prefixes = [...new Set(hashes.map(shardPrefix))];
  const ph = prefixes.map((_, i) => `$${i + 1}`).join(',');
  const { rows: existing } = await pg.query(
    `SELECT geohash, received, lost, samples, repeaters, first_seen, last_update
     FROM coverage_cells WHERE shard_prefix IN (${ph})`,
    prefixes
  );
  const existingMap = {};
  for (const r of existing) {
    existingMap[r.geohash] = {
      received:   parseFloat(r.received),
      lost:       parseFloat(r.lost),
      samples:    r.samples,
      repeaters:  r.repeaters || {},
      firstSeen:  r.first_seen,
      lastUpdate: r.last_update?.toISOString(),
    };
  }

  let created = 0, updated = 0;
  for (const [geohash, newCell] of Object.entries(coverage)) {
    const old = existingMap[geohash];
    let upsert;
    if (old) {
      const decay = decayFactor(old.lastUpdate);
      upsert = {
        geohash, prefix: shardPrefix(geohash),
        received:   old.received * decay + newCell.received,
        lost:       old.lost * decay + newCell.lost,
        samples:    old.samples + newCell.samples,
        repeaters:  { ...old.repeaters, ...newCell.repeaters },
        firstSeen:  old.firstSeen,
        lastUpdate: newCell.lastUpdate > old.lastUpdate ? newCell.lastUpdate : old.lastUpdate,
      };
      updated++;
    } else {
      upsert = { geohash, prefix: shardPrefix(geohash), ...newCell };
      created++;
    }

    await pg.query(
      `INSERT INTO coverage_cells
         (geohash, shard_prefix, received, lost, samples, repeaters,
          first_seen, last_update, app_version)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'corescope-import')
       ON CONFLICT (geohash) DO UPDATE SET
         received    = EXCLUDED.received,
         lost        = EXCLUDED.lost,
         samples     = EXCLUDED.samples,
         repeaters   = EXCLUDED.repeaters,
         last_update = EXCLUDED.last_update,
         app_version = EXCLUDED.app_version`,
      [
        upsert.geohash, upsert.prefix,
        upsert.received, upsert.lost, upsert.samples,
        JSON.stringify(upsert.repeaters),
        upsert.firstSeen, upsert.lastUpdate,
      ]
    );
  }

  // Rebuild shard_index
  await pg.query(
    `INSERT INTO shard_index (prefix, cells, samples, last_update, version)
     SELECT shard_prefix, COUNT(*), COALESCE(SUM(samples),0), MAX(last_update), 1
     FROM coverage_cells WHERE shard_prefix = ANY($1)
     GROUP BY shard_prefix
     ON CONFLICT (prefix) DO UPDATE SET
       cells       = EXCLUDED.cells,
       samples     = EXCLUDED.samples,
       last_update = EXCLUDED.last_update,
       version     = shard_index.version + 1`,
    [prefixes]
  );

  await pg.query(
    `INSERT INTO global_version (id, version) VALUES (1,1)
     ON CONFLICT (id) DO UPDATE SET version = global_version.version + 1`
  );

  console.log(`Done. Created: ${created}  Updated: ${updated}`);
  await pg.end().catch(() => {});
}

main().catch(err => { console.error(err); process.exit(1); });
