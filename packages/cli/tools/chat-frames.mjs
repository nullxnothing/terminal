#!/usr/bin/env node
// The site's Claude tab: a two-turn conversation where Claude calls the Terminal MCP connector. Every tool
// result comes from the REAL McpTools handlers (packages/mcp/src/server.ts) running in-process over a data
// layer whose transport replays a recorded fixture, so the numbers on the page are what the connector
// returned. The assistant prose is a template filled only from those results.
//
//   node packages/cli/tools/chat-frames.mjs                 replay the fixture, write site/chat.json
//   DEXTERM_LIVE=1 node packages/cli/tools/chat-frames.mjs --record
//                                                           re-record the fixture from the keyless live APIs
//   node packages/cli/tools/chat-frames.mjs --out FILE      write somewhere else
//
// Determinism: Date.now is pinned to the fixture's recordedAt for the whole run (record pins it to the start
// second), so every age, URL and timestamp the tools compute is the same on every replay.
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FixtureStore, createDataLayer, liveTransport, recordingTransport, replayTransport } from '@dexterm/data';
import { McpTools } from '@dexterm/mcp';
import { unlimitedBuckets } from '../src/feed.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..', '..');
const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const record = argv.includes('--record');
const FIXTURE = resolve(repo, 'packages', 'data', 'fixtures', 'chat-sample.json');
const out = resolve(opt('--out', resolve(repo, 'site', 'chat.json')));

if (record && process.env.DEXTERM_LIVE !== '1') {
  console.error('refusing to touch the network: set DEXTERM_LIVE=1 to re-record the chat fixture');
  process.exit(2);
}
if (!record && !existsSync(FIXTURE)) {
  console.error(`missing ${FIXTURE}: record it once with DEXTERM_LIVE=1 node packages/cli/tools/chat-frames.mjs --record`);
  process.exit(2);
}

// ---------------------------------------------------------------- data layer + pinned clock
const store = record ? new FixtureStore() : FixtureStore.load(FIXTURE);
const T0 = record ? Math.floor(Date.now() / 1000) * 1000 : Date.parse(store.recordedAt);
const realNow = Date.now;
Date.now = () => T0;
const transport = record
  ? recordingTransport(liveTransport(), store, { maxRequests: 40, onRequest: (n, req, res) => console.error(`#${n} ${res.status} ${req.url.slice(0, 120)}`) })
  : replayTransport(store);
const data = createDataLayer({ transport, buckets: unlimitedBuckets(), disabled: ['pumpfun'] });
const mcp = new McpTools(data, () => ({ screen: 'claude' }));

const SERVER = 'terminal';
const turns = [];
async function tool(name, input) {
  return mcp.call(name, input);
}

// ---------------------------------------------------------------- formatting (values only from results)
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
function usd(v) {
  v = num(v);
  if (v === null) return 'n/a';
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
}
const pct = (v) => { v = num(v); return v === null ? 'n/a' : `${v > 0 ? '+' : ''}${Math.abs(v) >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(1)}%`; };
const floor2 = (v) => `${(Math.floor(v * 100) / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
const int = (v) => Math.round(v).toLocaleString('en-US');
/** Strip the prompt firewall wrapper the tools put around untrusted strings (symbols, risk text). */
const plain = (s) => (typeof s === 'string' ? s.replace(/<\/?untrusted[^>]*>/g, '').trim() : s);

/** The risk cell for one screener row: the strongest audit fact the row carries, worded, never a guess. */
function riskOf(r) {
  const a = r.audit;
  if (!a) return { label: 'no audit', level: 'unknown' };
  if (a.freezeAuthority === true && a.mintAuthority === true) return { label: 'mint + freeze on', level: 'high' };
  if (a.freezeAuthority === true) return { label: 'freeze authority on', level: 'high' };
  if (a.mintAuthority === true) return { label: 'mint authority on', level: 'high' };
  if (num(a.top10Pct) !== null && a.top10Pct >= 40) return { label: `top 10 hold ${a.top10Pct.toFixed(0)}%`, level: 'warn' };
  if (num(a.lpLockedPct) !== null && a.lpLockedPct < 50) return { label: `LP ${a.lpLockedPct.toFixed(0)}% locked`, level: 'warn' };
  return { label: 'authorities revoked', level: 'low' };
}

// ---------------------------------------------------------------- turn 1: trending + one flag
try {
  const q1 = "What's trending on Solana right now? Flag anything risky.";
  turns.push({ role: 'user', text: q1 });
  const scr = await tool('screener_query', { preset: 'trending', limit: 5 });
  const rows = (scr.rows ?? []).slice(0, 5);
  if (!rows.length) throw new Error(`screener_query returned no rows: ${JSON.stringify(scr.errors ?? scr)}`);
  const table = rows.map((r) => {
    const risk = riskOf(r);
    return { symbol: plain(r.symbol), mint: r.mint, mcap: usd(r.mcap), change24h: pct(r.priceChange?.h24), risk: risk.label, level: risk.level };
  });
  turns.push({
    role: 'tool', server: SERVER, name: 'screener_query', input: { preset: 'trending', limit: 5 },
    summary: `${rows.length} trending tokens`,
    result: { preset: scr.preset, source: rows[0].source, ageSec: rows[0].ageSec, rows: rows.map((r) => ({ symbol: plain(r.symbol), mint: r.mint, mcap: r.mcap, liquidityUsd: r.liquidityUsd, priceChange: r.priceChange, audit: r.audit })) },
  });
  const flagged = table.find((t) => t.level === 'high') ?? table.find((t) => t.level === 'warn');
  const flagRow = flagged ? rows[table.indexOf(flagged)] : null;
  const blocks = [
    { type: 'p', text: `Here are the top ${rows.length} by volume right now, from the Terminal screener:` },
    { type: 'table', head: ['Token', 'Mcap', '24h', 'Risk'], rows: table.map((t) => [t.symbol, t.mcap, t.change24h, t.risk]), levels: table.map((t) => t.level) },
  ];
  if (flagged) {
    const a = flagRow.audit;
    const facts = [];
    if (a.freezeAuthority === true) facts.push('its freeze authority is still enabled, so the issuer can freeze holder accounts');
    if (a.mintAuthority === true) facts.push('its mint authority is still enabled, so supply can grow');
    if (num(a.top10Pct) !== null && a.top10Pct >= 40) facts.push(`the top 10 wallets hold ${a.top10Pct.toFixed(1)}% of supply`);
    if (num(a.lpLockedPct) !== null && a.lpLockedPct < 50) facts.push(`only ${a.lpLockedPct.toFixed(0)}% of its LP is locked`);
    blocks.push({ type: 'p', strong: `Flag: ${flagged.symbol}.`, text: ` ${facts.join(', and ')}.`.replace(/^ (\w)/, (m, c) => ` ${c.toUpperCase()}`) });
  } else {
    blocks.push({ type: 'p', text: 'None of the five carries an audit red flag in this read: mint and freeze authorities are revoked and no top 10 holds 40% or more.' });
  }
  turns.push({ role: 'assistant', blocks });

  // ---------------------------------------------------------------- turn 2: dossier + rugcheck on the top row
  const top = rows[0];
  const sym = plain(top.symbol);
  turns.push({ role: 'user', text: 'Pull a dossier on the top one. Is it a rug?' });
  const dos = await tool('get_dossier', { mint: top.mint });
  turns.push({ role: 'tool', server: SERVER, name: 'get_dossier', input: { mint: top.mint }, summary: `${sym} dossier`, result: trimDossier(dos) });
  const rug = await tool('rugcheck', { mint: top.mint });
  turns.push({ role: 'tool', server: SERVER, name: 'rugcheck', input: { mint: top.mint }, summary: rug.error ? 'rugcheck unavailable' : `score ${rug.scoreNormalised ?? rug.score}`, result: trimRug(rug) });
  turns.push({ role: 'assistant', blocks: verdict(sym, dos, rug) });
} finally {
  data.close();
}

function trimDossier(d) {
  if (d.error) return { error: d.error };
  const m = d.market ?? {};
  const pair = m.pair ?? {};
  const tape = d.tape && !d.tape.error ? { window: d.tape.window, count: d.tape.count, buys: d.tape.buys, sells: d.tape.sells, distinctWallets: d.tape.distinctWallets, top2WalletVolumeSharePct: d.tape.top2WalletVolumeSharePct, source: d.tape.source } : d.tape;
  return {
    mint: d.mint,
    market: { symbol: plain(m.token?.symbol), name: plain(m.token?.name), launchpad: m.token?.launchpad, priceUsd: pair.priceUsd, mcap: pair.mcapResolved?.value ?? pair.mcap, liquidityUsd: pair.liquidityUsd, priceChange: pair.priceChange, volumeH24: pair.volume?.h24, source: pair.source },
    audit: m.audit ? { mintAuthority: m.audit.mintAuthority, freezeAuthority: m.audit.freezeAuthority, top10Pct: m.audit.top10Pct } : null,
    concentration: d.concentration && !d.concentration.error ? { top10PctExLp: d.concentration.top10PctExLp, holderCount: d.concentration.holderCount, source: d.concentration.source } : d.concentration,
    security: d.security && !d.security.error ? { scoreNormalised: d.security.scoreNormalised, lpLockedPct: d.security.lpLockedPct, risks: (d.security.risks ?? []).length, source: d.security.source } : d.security,
    candles: d.candles && !d.candles.error ? { interval: d.candles.interval, bars: d.candles.bars, summary: { changePct: d.candles.summary?.changePct, drawdownFromHighPct: d.candles.summary?.drawdownFromHighPct, volumeUsd: d.candles.summary?.volumeUsd } } : d.candles,
    tape,
    creator: d.creator ? { tier: d.creator.tier, note: d.creator.note } : null,
    availability: d.availability ? { present: d.availability.present, missing: d.availability.missing, canVerdict: d.availability.canVerdict } : null,
  };
}
function trimRug(r) {
  if (r.error) return { error: r.error };
  return { mint: r.mint, score: r.score, scoreNormalised: r.scoreNormalised, lpLockedPct: r.lpLockedPct, tokenProgram: r.tokenProgram, risks: (r.risks ?? []).map((k) => ({ name: plain(k.name), level: k.level })), source: r.source };
}
/** The verdict, stated only from get_dossier and rugcheck. It never calls a token safe. */
function verdict(sym, dos, rug) {
  const audit = dos.market?.audit ?? {};
  const risks = rug.error ? [] : (rug.risks ?? []);
  const lp = num(rug.lpLockedPct) ?? num(dos.security?.lpLockedPct);
  const mechanics = [];
  if (audit.mintAuthority === true) mechanics.push('the mint authority is still on');
  if (audit.freezeAuthority === true) mechanics.push('the freeze authority is still on');
  if (lp !== null && lp < 50) mechanics.push(`only ${floor2(lp)} of the LP is locked`);
  for (const k of risks) if (k.level === 'danger') mechanics.push(`RugCheck flags ${plain(k.name)}`);
  const blocks = [];
  blocks.push(mechanics.length
    ? { type: 'p', strong: `${sym} shows rug mechanics.`, text: ` In what Terminal returned, ${mechanics.join(', and ')}.` }
    : { type: 'p', strong: `No rug mechanics in what Terminal returned for ${sym}.`, text: ' The contract checks come back clean:' });
  const reasons = [];
  if (audit.mintAuthority === false && audit.freezeAuthority === false) reasons.push(['Authorities revoked.', ' Nobody can mint more supply or freeze holder accounts.']);
  if (!rug.error && num(rug.scoreNormalised) !== null) reasons.push([`RugCheck ${rug.scoreNormalised}/100.`, risks.length ? ` It lists ${risks.map((k) => plain(k.name)).join(', ')}.` : ' A low risk score with no risks listed.']);
  if (lp !== null && lp >= 50) reasons.push([`LP ${floor2(lp)} locked.`, lp >= 99 ? ' RugCheck reports nearly all pool liquidity locked.' : '']);
  const c = dos.concentration;
  if (c && !c.error && num(c.top10PctExLp) !== null) reasons.push([`Top 10 hold ${c.top10PctExLp.toFixed(1)}%.`, num(c.holderCount) !== null ? ` Spread across ${int(c.holderCount)} holders.` : '']);
  if (reasons.length) blocks.push({ type: 'ol', items: reasons.slice(0, 3) });
  // the market side: what the chart and tape say, which the contract checks cannot
  const s = dos.candles?.summary;
  const t = dos.tape && !dos.tape.error ? dos.tape : null;
  const market = [];
  if (s && num(s.drawdownFromHighPct) !== null && s.drawdownFromHighPct <= -50) market.push(`it trades ${Math.abs(s.drawdownFromHighPct).toFixed(1)}% below its high across the last ${dos.candles.bars} hourly candles`);
  if (t && num(t.top2WalletVolumeSharePct) !== null && t.top2WalletVolumeSharePct >= 30) market.push(`two wallets made ${t.top2WalletVolumeSharePct.toFixed(1)}% of the last ${t.count} trades by volume`);
  if (market.length) blocks.push({ type: 'p', text: `The risk is in the market instead: ${market.join(', and ')}.` });
  const unavailable = dos.availability?.knownUnavailable ?? [];
  if (unavailable.some((u) => /^dev-history/.test(u))) blocks.push({ type: 'p', dim: true, text: 'Dev history (prior rugs, bundles, snipers) needs a Helius or Birdeye key, so it is not in this read.' });
  return blocks;
}

// ---------------------------------------------------------------- write
Date.now = realNow;
if (record) {
  store.save(FIXTURE, `recorded by packages/cli/tools/chat-frames.mjs --record; ${transport.count()} live requests`);
  // save() stamps the wall clock; replays pin Date.now to recordedAt, so it must be the pinned T0
  const saved = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  saved.recordedAt = new Date(T0).toISOString();
  writeFileSync(FIXTURE, JSON.stringify(saved, null, 1) + '\n');
  console.error(`saved ${store.size} entries to ${FIXTURE}`);
}
const doc = { generatedAt: new Date(T0).toISOString(), source: 'fixtures', fixture: 'packages/data/fixtures/chat-sample.json', generator: 'packages/cli/tools/chat-frames.mjs', title: 'Trending on Solana', server: SERVER, turns };
writeFileSync(out, JSON.stringify(doc, null, 1) + '\n');
console.log(`wrote ${out}: ${turns.length} turns`);
