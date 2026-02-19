import { chromium } from "playwright";
import * as cheerio from "cheerio";
import { writeFileSync } from "node:fs";

const URL = process.env.URL ?? "https://cejn.gov.me/tenders/view-tender/108320";

const clean = (s: string) => (s ?? "").replace(/\s+/g, " ").trim();

function escapeRegExp(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractBetween(text: string, startLabel: string, endLabel: string) {
  const re = new RegExp(`${escapeRegExp(startLabel)}\\s+(.*?)\\s+${escapeRegExp(endLabel)}`, "s");
  const m = text.match(re);
  return m ? clean(m[1]) : "";
}

async function autoScroll(page: import("playwright").Page, maxRounds = 40, pauseMs = 450) {
  let lastHeight = await page.evaluate(() => document.body.scrollHeight);
  for (let i = 0; i < maxRounds; i++) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(pauseMs);
    const newHeight = await page.evaluate(() => document.body.scrollHeight);
    if (newHeight === lastHeight) break;
    lastHeight = newHeight;
  }
}

function tableToRecords($: cheerio.CheerioAPI, table: cheerio.Element) {
  const rows = $(table).find("tr").toArray();
  if (rows.length === 0) return { headers: [] as string[], records: [] as Record<string, string>[] };

  const thead = $(table).find("thead").first();
  let headers: string[] = [];
  let bodyRows: cheerio.Element[] = [];

  if (thead.length) {
    headers = thead
      .find("th,td")
      .toArray()
      .map((c) => clean($(c).text()));
    const tbody = $(table).find("tbody").first();
    bodyRows = (tbody.length ? tbody.find("tr") : $(table).find("tr").slice(1)).toArray();
  } else {
    const first = rows[0];
    const thCount = $(first).find("th").length;
    if (thCount) {
      headers = $(first)
        .find("th,td")
        .toArray()
        .map((c) => clean($(c).text()));
      bodyRows = rows.slice(1);
    } else {
      const maxCols = Math.max(...rows.map((r) => $(r).find("td,th").length));
      headers = Array.from({ length: maxCols }, (_, i) => `col_${i + 1}`);
      bodyRows = rows;
    }
  }

  const records: Record<string, string>[] = [];
  for (const r of bodyRows) {
    const cells = $(r)
      .find("td,th")
      .toArray()
      .map((c) => clean($(c).text()));
    if (cells.length === 0) continue;

    const normalized = cells.slice(0, headers.length);
    while (normalized.length < headers.length) normalized.push("");

    const rec: Record<string, string> = {};
    headers.forEach((h, i) => (rec[h] = normalized[i] ?? ""));
    records.push(rec);
  }

  return { headers, records };
}

function toCsv(headers: string[], records: Record<string, string>[]) {
  const esc = (v: string) => {
    const s = v ?? "";
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines: string[] = [];
  lines.push(headers.map(esc).join(","));
  for (const r of records) lines.push(headers.map((h) => esc(r[h] ?? "")).join(","));
  return lines.join("\n") + "\n";
}

async function main() {
  const tenderId = URL.replace(/\/+$/, "").split("/").pop() ?? "unknown";

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    locale: "en-US",
  });
  const page = await ctx.newPage();

  await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForFunction(() => document.querySelectorAll("table").length >= 4, null, { timeout: 60_000 });
  await autoScroll(page);

  const [html, innerText] = await Promise.all([
    page.content(),
    page.evaluate(() => document.body.innerText),
  ]);
  await browser.close();

  const $ = cheerio.load(html);
  const fullText = clean(innerText);

  const narucilacNaziv = extractBetween(fullText, "Naziv", "PIB");
  const opisPredmeta = extractBetween(fullText, "Opis predmeta javne nabavke", "Vrsta predmeta");

  const tables = $("table").toArray();
  const t4 = tables[3]; // 0-based (table_index=4)
  const table4 = t4 ? tableToRecords($, t4) : { headers: [], records: [] as Record<string, string>[] };

  const outJson = `cejn_tender_${tenderId}_selected_ts.json`;
  writeFileSync(
    outJson,
    JSON.stringify(
      {
        url: URL,
        tender_id: tenderId,
        narucilac_naziv: narucilacNaziv,
        opis_predmeta_javne_nabavke: opisPredmeta,
        table_4: { table_index: 4, headers: table4.headers, records: table4.records },
      },
      null,
      2,
    ),
    "utf-8",
  );

  const outCsv = `cejn_${tenderId}_table_04_ts.csv`;
  writeFileSync(outCsv, toCsv(table4.headers, table4.records), "utf-8");

  console.log("Saved:", outJson);
  console.log("Saved:", outCsv);
  console.log("Naziv:", narucilacNaziv);
  console.log("Opis predmeta:", opisPredmeta);
  console.log("Table4 rows:", table4.records.length);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

