const fs = require("fs");

const LOLALYTICS_API = "https://a1.lolalytics.com/mega/";
const PATCH = "30";
const TIER = "emerald_plus";
const QUEUE = "ranked";
const REGION = "all";
const TOP_N = 30;
const MIN_DUO_GAMES = 300;
const CONCURRENCY = Number(process.env.CONCURRENCY || 8);

const OUTPUT_FILE = "./bot-duo-data.json";
const OUTPUT_JS_FILE = "./bot-duo-data.js";

const TRADITIONAL_ADC_SLUGS = [
  "aphelios", "ashe", "caitlyn", "corki", "draven",
  "ezreal", "jhin", "jinx", "kaisa", "kalista",
  "kogmaw", "lucian", "missfortune", "nilah", "samira",
  "senna", "sivir", "smolder", "tristana", "twitch",
  "varus", "vayne", "xayah", "yunara", "zeri"
];

// Always include these supports in the main matrix columns even if outside top-N by games
const REQUIRED_MATRIX_SUPPORT_SLUGS = ["brand"];

const KEY_OVERRIDES = {
  MonkeyKing: "wukong"
};

const API_SLUG_OVERRIDES = {
  MonkeyKing: "wukong",
  Nunu: "nunu&willump"
};

function toIconKey(ddragonId) {
  if (KEY_OVERRIDES[ddragonId]) return KEY_OVERRIDES[ddragonId];
  return ddragonId.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function toApiSlug(ddragonId) {
  if (API_SLUG_OVERRIDES[ddragonId]) return API_SLUG_OVERRIDES[ddragonId];
  return ddragonId.toLowerCase().replace(/[^a-z0-9]/g, "");
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: {
      "Accept": "application/json",
      "User-Agent": "elfpoles-duo-fetcher/1.0"
    }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function lolalytics(ep, params = {}) {
  const url = new URL(LOLALYTICS_API);
  const all = { ep, v: "1", patch: PATCH, tier: TIER, queue: QUEUE, region: REGION, ...params };
  for (const [k, v] of Object.entries(all)) {
    url.searchParams.set(k, String(v));
  }
  return fetchJson(url.toString());
}

async function loadChampionMap() {
  const versions = await fetchJson("https://ddragon.leagueoflegends.com/api/versions.json");
  const latest = versions[0];
  const champData = (await fetchJson(`https://ddragon.leagueoflegends.com/cdn/${latest}/data/en_US/champion.json`)).data;

  const map = new Map();
  for (const champ of Object.values(champData)) {
    const id = Number(champ.key);
    map.set(id, {
      id,
      name: champ.name,
      key: toIconKey(champ.id),
      apiSlug: toApiSlug(champ.id)
    });
  }
  return map;
}

function parseTierlist(tierlist, champMap) {
  const rows = [];
  for (const [cidText, row] of Object.entries(tierlist.cid || {})) {
    const id = Number(cidText);
    const meta = champMap.get(id);
    if (!meta) continue;
    rows.push({
      id,
      key: meta.key,
      apiSlug: meta.apiSlug,
      name: meta.name,
      games: Number(row.games),
      wr: Math.round(Number(row.wr) * 100) / 100,
      pr: Math.round(Number(row.pr) * 100) / 100
    });
  }
  return rows;
}

function selectAdcs(tierlist, champMap) {
  const rows = parseTierlist(tierlist, champMap);
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const selected = [];
  const seen = new Set();

  for (const slug of TRADITIONAL_ADC_SLUGS) {
    const found = byKey.get(slug);
    if (found) {
      selected.push(found);
      seen.add(found.id);
    }
  }

  const fillers = rows
    .filter((r) => !seen.has(r.id))
    .sort((a, b) => b.games - a.games);

  for (const f of fillers) {
    if (selected.length >= TOP_N) break;
    selected.push(f);
  }

  return selected.sort((a, b) => a.name.localeCompare(b.name));
}

function selectMatrixSupports(allSupportRows) {
  const byKey = new Map(allSupportRows.map((r) => [r.key, r]));
  const top = [...allSupportRows]
    .sort((a, b) => b.games - a.games)
    .slice(0, TOP_N);

  const topIds = new Set(top.map((r) => r.id));
  for (const slug of REQUIRED_MATRIX_SUPPORT_SLUGS) {
    const req = byKey.get(slug);
    if (req && !topIds.has(req.id)) {
      top.push(req);
      topIds.add(req.id);
    }
  }

  return top.sort((a, b) => a.name.localeCompare(b.name));
}

async function fetchSupportDuosFor(adc) {
  const data = await lolalytics("build-team", { c: adc.apiSlug, lane: "bottom" });
  const rows = (data.team && data.team.support) || [];
  const bySupportId = new Map();
  for (const row of rows) {
    bySupportId.set(Number(row[0]), {
      wr: Number(row[1]),
      d1: Number(row[2]),
      d2: Number(row[3]),
      pr: Number(row[4]),
      games: Number(row[5])
    });
  }
  return bySupportId;
}

async function main() {
  console.log("Fetching Data Dragon champions & Lolalytics bottom/support tierlists...");
  const [champMap, bottomList, supportList] = await Promise.all([
    loadChampionMap(),
    lolalytics("list", { lane: "bottom" }),
    lolalytics("list", { lane: "support" })
  ]);

  const baselineAvgWr = Math.round(Number(bottomList.avgWr) * 100) / 100;
  const adcs = selectAdcs(bottomList, champMap);
  const allSupportRows = parseTierlist(supportList, champMap);
  const matrixSupports = selectMatrixSupports(allSupportRows);
  const matrixSupportKeys = new Set(matrixSupports.map((s) => s.key));

  console.log(`Selected ${adcs.length} ADCs x ${matrixSupports.length} Matrix Supports (${allSupportRows.length} total searchable supports, baseline avgWr=${baselineAvgWr}%)`);

  const duoByAdcId = new Map();
  let idx = 0;

  async function worker() {
    while (true) {
      const myIdx = idx++;
      if (myIdx >= adcs.length) break;
      const adc = adcs[myIdx];
      try {
        const map = await fetchSupportDuosFor(adc);
        duoByAdcId.set(adc.id, map);
        process.stdout.write(`OK ${adc.key} (${map.size} supports)\n`);
      } catch (err) {
        process.stdout.write(`FAIL ${adc.key} (${err.message})\n`);
        duoByAdcId.set(adc.id, new Map());
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

  // Include ALL supports that have at least one >= MIN_DUO_GAMES pairing with any ADC
  const duos = [];
  const usedSupportIds = new Set(matrixSupports.map((s) => s.id));

  for (const adc of adcs) {
    const supMap = duoByAdcId.get(adc.id) || new Map();
    for (const sup of allSupportRows) {
      const duo = supMap.get(sup.id);
      if (!duo || duo.games < MIN_DUO_GAMES) continue;
      usedSupportIds.add(sup.id);
      const wrRounded = Math.round(duo.wr * 100) / 100;
      const expRounded = Math.round((adc.wr + sup.wr - baselineAvgWr) * 100) / 100;
      const deltaRounded = Math.round((wrRounded - expRounded) * 100) / 100;
      duos.push({
        a: adc.key,
        s: sup.key,
        wr: wrRounded,
        exp: expRounded,
        d: deltaRounded,
        n: Math.round(duo.games)
      });
    }
  }

  const allSupports = allSupportRows
    .filter((s) => usedSupportIds.has(s.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  const stripApiSlug = ({ id, key, name, games, wr, pr }) => ({ id, key, name, games, wr, pr });

  const payload = {
    metadata: {
      source: "lolalytics.com",
      window: "Last 30 Days",
      tier: "Emerald+",
      queue: "Ranked Solo/Duo",
      patch: PATCH,
      baselineAvgWr,
      minDuoGames: MIN_DUO_GAMES,
      metric: "synergy_delta = duo_wr - (adc_wr + support_wr - baseline_avg_wr)",
      fetchedAt: new Date().toISOString()
    },
    adcs: adcs.map(stripApiSlug),
    supports: matrixSupports.map(stripApiSlug),
    allSupports: allSupports.map(stripApiSlug),
    duos
  };

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(payload, null, 2));
  fs.writeFileSync(OUTPUT_JS_FILE, `window.__BOT_DUO_DATA__ = ${JSON.stringify(payload)};\n`);
  console.log(`Done. Saved ${duos.length} bot-lane duos across ${allSupports.length} supports (${matrixSupports.length} in matrix, brand included=${matrixSupportKeys.has("brand")}).`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
