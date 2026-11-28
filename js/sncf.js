// Retards officiels SNCF Voyageurs (GTFS-RT, licence ODbL), lus directement pour recouper l'autre source.
export const SNCF_URL = 'https://proxy.transport.data.gouv.fr/resource/sncf-gtfs-rt-trip-updates';

// Lecture minimale du format protobuf : seuls les champs utiles sont décodés.
function fields(buf) {
  const out = [];
  let i = 0;
  const varint = () => {
    let v = 0n, s = 0n, b;
    do { b = buf[i++]; v |= BigInt(b & 127) << s; s += 7n; } while (b & 128);
    return v;
  };
  while (i < buf.length) {
    const key = Number(varint()), n = key >> 3, wire = key & 7;
    if (wire === 0) out.push([n, Number(BigInt.asIntN(64, varint()))]);
    else if (wire === 2) { const len = Number(varint()); out.push([n, buf.subarray(i, i += len)]); }
    else if (wire === 5) i += 4;
    else if (wire === 1) i += 8;
    else throw new Error('flux illisible');
  }
  return out;
}
const first = (f, n) => f.find(x => x[0] === n)?.[1];
const text = b => b ? new TextDecoder().decode(b) : '';
const event = b => { const f = b ? fields(b) : []; return { delay: first(f, 1) ?? 0, time: (first(f, 2) ?? 0) * 1000 }; };

/** Flux -> Map numéro de train -> [{ cancelled, stops: [{ time, delay, skipped }] }] */
export function parseFeed(buf) {
  const feed = fields(buf), trains = new Map();
  const stamp = (first(fields(first(feed, 1)), 3) ?? 0) * 1000;
  for (const [n, raw] of feed) {
    if (n !== 2) continue;
    const update = first(fields(raw), 3);
    if (!update) continue;
    const u = fields(update), trip = fields(first(u, 1));
    const number = (text(first(trip, 1)).match(/^OCESN(\d+)/) || [])[1];
    if (!number) continue;
    const stops = u.filter(x => x[0] === 2).map(([, s]) => {
      const f = fields(s), arr = event(first(f, 2)), dep = event(first(f, 3));
      const e = dep.time ? dep : arr;
      return { time: e.time, delay: Math.round(e.delay / 60), skipped: first(f, 5) === 1 };
    });
    if (!trains.has(number)) trains.set(number, []);
    trains.get(number).push({ cancelled: first(trip, 4) === 3, stops });
  }
  return { stamp, trains };
}

/** Ce que dit la SNCF pour un train passant à l'instant `time` (ms), ou null. */
export function lookup(feed, name, time) {
  const number = (name.match(/\d{3,6}/) || [])[0];
  if (!number) return null;
  let best = null;
  for (const t of feed.trains.get(number) || []) {
    for (const s of t.stops) {
      const gap = Math.abs(s.time - time);
      if (s.time && gap < 3 * 36e5 && (!best || gap < best.gap)) best = { gap, delay: s.delay, cancelled: t.cancelled };
    }
  }
  return best && { delay: best.delay, cancelled: best.cancelled };
}

let cache = null;
export async function sncfFeed(fetcher = fetch) {
  if (cache && Date.now() - cache.got < 110000) return cache;
  const res = await fetcher(SNCF_URL);
  if (!res.ok) throw new Error(res.status);
  cache = { ...parseFeed(new Uint8Array(await res.arrayBuffer())), got: Date.now() };
  return cache;
}
