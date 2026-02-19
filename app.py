import json, re
from urllib.parse import urljoin
import pandas as pd
from bs4 import BeautifulSoup
from playwright.sync_api import sync_playwright

URL = "https://cejn.gov.me/tenders/view-tender/108560"

def clean_text(s: str) -> str:
    return re.sub(r"\s+", " ", (s or "").strip())

def extract_between(text: str, start_label: str, end_label: str) -> str:
    pattern = rf"{re.escape(start_label)}\s+(.*?)\s+{re.escape(end_label)}"
    m = re.search(pattern, text, flags=re.DOTALL)
    return clean_text(m.group(1)) if m else ""

def table_to_records(table_tag):
    rows = table_tag.find_all("tr")
    if not rows:
        return {"headers": [], "records": []}

    thead = table_tag.find("thead")
    if thead:
        headers = [clean_text(c.get_text(" ", strip=True)) for c in thead.find_all(["th","td"])]
        body_rows = table_tag.find("tbody").find_all("tr") if table_tag.find("tbody") else rows[1:]
    else:
        first = rows[0]
        th_count = len(first.find_all("th"))
        if th_count:
            headers = [clean_text(c.get_text(" ", strip=True)) for c in first.find_all(["th","td"])]
            body_rows = rows[1:]
        else:
            max_cols = max(len(r.find_all(["td","th"])) for r in rows)
            headers = [f"col_{i+1}" for i in range(max_cols)]
            body_rows = rows

    records = []
    for r in body_rows:
        cells = [clean_text(c.get_text(" ", strip=True)) for c in r.find_all(["td","th"])]
        if not cells:
            continue
        cells = cells[:len(headers)] + [""] * (len(headers) - len(cells))
        records.append(dict(zip(headers, cells)))

    return {"headers": headers, "records": records}

def extract_all_tables(soup):
    out = []
    for idx, t in enumerate(soup.find_all("table"), start=1):
        cap = t.find("caption")
        caption = clean_text(cap.get_text(" ", strip=True)) if cap else ""
        data = table_to_records(t)
        out.append({"table_index": idx, "caption": caption, "headers": data["headers"], "records": data["records"]})
    return out

def extract_links(soup, base_url):
    links = []
    for a in soup.find_all("a", href=True):
        links.append({
            "text": clean_text(a.get_text(" ", strip=True)),
            "url": urljoin(base_url, a["href"].strip())
        })
    # dedupe
    seen=set(); uniq=[]
    for l in links:
        k=(l["text"], l["url"])
        if k not in seen:
            seen.add(k); uniq.append(l)
    return uniq

def auto_scroll(page, max_rounds=40, pause_ms=450):
    last_height = page.evaluate("() => document.body.scrollHeight")
    for _ in range(max_rounds):
        page.evaluate("() => window.scrollTo(0, document.body.scrollHeight)")
        page.wait_for_timeout(pause_ms)
        new_height = page.evaluate("() => document.body.scrollHeight")
        if new_height == last_height:
            break
        last_height = new_height

def scrape_tender_sync(url):
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        ctx = browser.new_context(
            user_agent=("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
                        "(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"),
            locale="en-US"
        )
        page = ctx.new_page()
        page.goto(url, wait_until="networkidle", timeout=60_000)
        auto_scroll(page)

        html = page.content()
        browser.close()

    soup = BeautifulSoup(html, "lxml")
    full_text = clean_text(soup.get_text("\n", strip=True))
    tables = extract_all_tables(soup)
    links = extract_links(soup, url)

    naziv = extract_between(full_text, "Naziv", "PIB")
    opis_predmeta = extract_between(full_text, "Opis predmeta javne nabavke", "Vrsta predmeta")
    tender_id = url.rstrip("/").split("/")[-1]
    table_4 = next((t for t in tables if t.get("table_index") == 4), {"table_index": 4, "caption": "", "headers": [], "records": []})

    return {
        "url": url,
        "tender_id": tender_id,
        "page_title": clean_text(soup.title.get_text(" ", strip=True)) if soup.title else "",
        "narucilac_naziv": naziv,
        "opis_predmeta_javne_nabavke": opis_predmeta,
        "table_4": table_4,
        "links": links
    }

data = scrape_tender_sync(URL)

# Save JSON
out_json = f"cejn_tender_{data['tender_id']}_selected.json"
with open(out_json, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=2)

print("Saved:", out_json)
print("Naručilac (Naziv):", data.get("narucilac_naziv", ""))
print("Opis predmeta:", data.get("opis_predmeta_javne_nabavke", ""))
print("Links:", len(data["links"]))

# Save ONLY table 4
out_csv = f"cejn_{data['tender_id']}_table_04.csv"
df = pd.DataFrame(data["table_4"]["records"])
df.to_csv(out_csv, index=False, encoding="utf-8")
print("Saved:", out_csv)
