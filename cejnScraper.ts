import { storage } from '../storage';
import type { InsertProcurementPlan } from '@shared/schema';
import { chromium, Browser } from 'playwright';
import { sendPlanNotifications } from './notificationService';

// Set environment variable to ignore SSL certificate errors for CEJN
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

export async function createBrowser(): Promise<Browser> {
  const chromiumPath = process.env.CHROMIUM_PATH || '/nix/store/zi4f80l169xlmivz8vja8wlphq74qqk0-chromium-125.0.6422.141/bin/chromium';
  console.log('Using Chromium at:', chromiumPath);
  return await chromium.launch({ 
    headless: true,
    executablePath: chromiumPath,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--ignore-certificate-errors',
      '--ignore-certificate-errors-spki-list'
    ]
  });
}

async function closeBrowser(browser: Browser | null): Promise<void> {
  if (browser) {
    try {
      await browser.close();
    } catch (e) {
      // Ignore close errors
    }
  }
}

interface ScraperConfig {
  count: number;
  intervalMinutes: number;
}

let scraperConfig: ScraperConfig = {
  count: 50,
  intervalMinutes: 5
};

let isRunning = false;
let scraperInterval: NodeJS.Timeout | null = null;
let newPlanIds: string[] = [];
let previousPlanIds: Set<string> = new Set();

export function getScraperConfig(): ScraperConfig {
  return { ...scraperConfig };
}

export function setScraperConfig(config: Partial<ScraperConfig>): ScraperConfig {
  scraperConfig = { ...scraperConfig, ...config };
  return { ...scraperConfig };
}

export function getNewPlanIds(): string[] {
  const ids = [...newPlanIds];
  newPlanIds = [];
  return ids;
}

export function startAutoScraper(): void {
  if (scraperInterval) {
    clearInterval(scraperInterval);
  }
  
  console.log(`Starting auto-scraper: will fetch ${scraperConfig.count} plans every ${scraperConfig.intervalMinutes} minutes`);
  
  runScraper().then(() => {
    console.log('Initial scrape completed');
  }).catch(err => {
    console.error('Initial scrape failed:', err);
  });
  
  scraperInterval = setInterval(async () => {
    if (!isRunning) {
      try {
        await runScraper();
      } catch (err) {
        console.error('Scheduled scrape failed:', err);
      }
    }
  }, scraperConfig.intervalMinutes * 60 * 1000);
}

export function stopAutoScraper(): void {
  if (scraperInterval) {
    clearInterval(scraperInterval);
    scraperInterval = null;
  }
}

interface RawPlan {
  id: string;
  year: string;
  ca_name: string;
  title: string;
  publish_date: string;
  change_date: string;
  status: string;
  link: string;
  keywords: string;
  details: string;
}

async function fetchPlansFromCEJN(count: number, retryCount: number = 0): Promise<RawPlan[]> {
  const MAX_RETRIES = 3;
  let browserInstance: Browser | null = null;
  let page = null;
  try {
    console.log('Launching headless browser to scrape CEJN portal...');
    browserInstance = await createBrowser();
    page = await browserInstance.newPage();
    
    // Set realistic browser context
    await page.setViewportSize({ width: 1920, height: 1080 });
    
    // Ignore HTTPS errors at page level
    await page.context().setExtraHTTPHeaders({
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9,sr;q=0.8,me;q=0.7'
    });
    
    console.log('Navigating to CEJN portal...');
    await page.goto('https://cejn.gov.me/tenders', { 
      waitUntil: 'domcontentloaded',
      timeout: 180000  // 3 minutes - CEJN is extremely slow
    });
    
    console.log('Page loaded, waiting for Angular app to render...');
    
    // Wait for Angular app to render - CEJN takes 15+ seconds to load content
    await page.waitForTimeout(20000);
    
    // Wait for table to load with long timeout
    await page.waitForSelector('table tbody tr', { timeout: 60000 });
    
    console.log('Table found, extracting data...');
    
    const plans = await page.evaluate((maxCount: number) => {
      const rows = document.querySelectorAll('table tbody tr');
      const results: any[] = [];
      
      rows.forEach((row, index) => {
        if (index >= maxCount) return;
        
        const cells = row.querySelectorAll('td');
        if (cells.length >= 6) {
          const id = cells[0]?.textContent?.trim() || '';
          const title = cells[1]?.textContent?.trim() || '';
          const contractType = cells[2]?.textContent?.trim() || '';
          const procedureType = cells[3]?.textContent?.trim() || '';
          const authority = cells[4]?.textContent?.trim() || '';
          const publishDate = cells[5]?.textContent?.trim() || '';
          const status = cells[6]?.textContent?.trim() || 'Published';
          
          if (/^\d{5,6}$/.test(id)) {
            results.push({
              id,
              title,
              contractType,
              procedureType,
              authority,
              publishDate,
              status
            });
          }
        }
      });
      
      return results;
    }, count);
    
    await page.close();
    
    if (plans.length === 0) {
      console.log('No plans found on CEJN portal');
      await closeBrowser(browserInstance);
      return [];
    }
    
    console.log(`Successfully scraped ${plans.length} tenders from CEJN portal`);
    
    // Get existing plans to check which ones need detail fetching
    const { plans: existingPlans } = (await storage.getAllProcurementPlans('', 1, 10000)) as any;
    const existingPlanMap = new Map<string, any>((existingPlans ?? []).map((p: any) => [p.planId, p]));
    
    // Find new plans that need detail fetching
    const newPlansFound = plans.filter((p: any) => !existingPlanMap.has(p.id));
    // Find existing plans that have no details stored yet
    const plansNeedingDetails = plans.filter((p: any) => {
      const existing = existingPlanMap.get(p.id);
      if (!existing) return false;
      return !existing.details || existing.details.trim().length === 0;
    });
    
    const plansToFetchDetails = [...newPlansFound, ...plansNeedingDetails];
    console.log(`Found ${newPlansFound.length} new plans and ${plansNeedingDetails.length} plans missing details that need detail fetching, ${plans.length - plansToFetchDetails.length} existing plans with details`);
    
    const results: RawPlan[] = [];
    
    for (const plan of plans) {
      const needsDetailFetch = plansToFetchDetails.some((p: any) => p.id === plan.id);
      const existingPlan = existingPlanMap.get(plan.id);
      
      let details = '';
      let keywords = '';
      
      if (needsDetailFetch && browserInstance) {
        try {
          const detailResult = await fetchPlanDetails(plan.id, browserInstance);
          if (detailResult.details.length > 0) {
            details = detailResult.details;
            keywords = detailResult.keywords;
            console.log(`Fetched details for plan ${plan.id}: ${details.length} chars`);
          }
        } catch (error: any) {
          console.log(`Error fetching detail page for plan ${plan.id}: ${error.message}`);
        }
      } else if (existingPlan?.details && existingPlan.details.trim().length > 0) {
        details = existingPlan.details;
      }
      
      if (!keywords) {
        // Deterministic keywords from CEJN sections:
        // - "Naziv" (first value after it, before "PIB")
        // - "Opis predmeta javne nabavke" (first value after it, before "Vrsta predmeta")
        keywords = extractKeywordsFromSections(plan.title || '', plan.authority || '', details);
      }
      
      const year = plan.publishDate.split('.').pop() || new Date().getFullYear().toString();
      
      results.push({
        id: plan.id,
        year,
        ca_name: plan.authority,
        title: plan.title,
        publish_date: plan.publishDate,
        change_date: plan.publishDate,
        status: plan.status,
        link: `https://cejn.gov.me/tenders/view-tender/${plan.id}`,
        keywords: keywords,
        details: details
      });
    }
    
    console.log(`Completed processing ${results.length} plans`);
    
    // Close browser after successful scrape
    await closeBrowser(browserInstance);
    
    return results;
    
  } catch (error: any) {
    console.error('Error scraping CEJN portal with Playwright:', error?.message || error);
    if (page) await page.close().catch(() => {});
    
    // Close browser on error
    await closeBrowser(browserInstance);
    
    // Retry on timeout, network, or browser connection errors
    const isRetryable = error?.name === 'TimeoutError' || 
                        error?.message?.includes('Timeout') ||
                        error?.message?.includes('closed') ||
                        error?.message?.includes('disconnected') ||
                        error?.message?.includes('certificate');
    
    if (retryCount < MAX_RETRIES && isRetryable) {
      const delay = 30000 + (retryCount * 20000); // 30s, 50s, 70s - CEJN is very slow
      console.log(`Retrying scrape attempt ${retryCount + 1}/${MAX_RETRIES} after ${delay/1000}s...`);
      await new Promise(resolve => setTimeout(resolve, delay));
      return fetchPlansFromCEJN(count, retryCount + 1);
    }
    
    return [];
  }
}


export function extractKeywordsFromSections(title: string, caName: string, details: string): string {
  if (!details || details.trim().length === 0) return '';

  // If details is already stored as structured JSON, prefer that (most reliable).
  try {
    const parsed = JSON.parse(details);
    const naziv = (parsed?.narucilac_naziv ?? parsed?.narucilacNaziv ?? '').toString().trim();
    const opis = (parsed?.opis_predmeta_javne_nabavke ?? parsed?.opisPredmeta ?? '').toString().trim();
    if (naziv || opis) return [naziv, opis].filter(Boolean).join(', ');
  } catch {
    // ignore
  }

  const extractBetween = (text: string, startLabel: string, endLabel: string) => {
    const re = new RegExp(`${startLabel}\\s+(.*?)\\s+${endLabel}`, 's');
    const m = text.match(re);
    return m?.[1]?.replace(/\s+/g, ' ').trim() || '';
  };

  const naziv = extractBetween(details, 'Naziv', 'PIB');
  const opis = extractBetween(details, 'Opis predmeta javne nabavke', 'Vrsta predmeta');

  // Use exactly these extracted sections as "keywords"
  return [naziv, opis].filter(Boolean).join(', ');
}

interface DetailResult {
  keywords: string;
  details: string;
}

export async function fetchPlanDetails(planId: string, browserInstance: Browser, retryAttempt: number = 0): Promise<DetailResult> {
  const MAX_DETAIL_RETRIES = 3;
  let detailPage = null;
  try {
    const detailUrl = `https://cejn.gov.me/tenders/view-tender/${planId}`;
    detailPage = await browserInstance.newPage();
    
    await detailPage.setViewportSize({ width: 1920, height: 1080 });
    
    // CEJN is extremely slow - use long timeout
    await detailPage.goto(detailUrl, { 
      waitUntil: 'domcontentloaded',
      timeout: 120000  // 2 minutes per detail page
    });
    
    // Wait for Angular app to render content - CEJN takes 15+ seconds
    await detailPage.waitForTimeout(15000);
    
    // Wait specifically for the Angular lot-subject-details component to render
    try {
      await detailPage.waitForSelector('app-view-lot-subject-details, .predmet-nabavke-fix, .lotTableView, .mat-table', { 
        timeout: 30000 
      });
      console.log(`[Detail ${planId}] Found lot-subject-details component`);
    } catch {
      console.log(`[Detail ${planId}] lot-subject-details not found after 30s, continuing with available content`);
    }
    
    // Extra wait for Angular tables to fully populate with data
    await detailPage.waitForTimeout(3000);
    
    // Click any expandable/accordion sections to reveal hidden content
    try {
      const expandButtons = await detailPage.$$('mat-expansion-panel-header, .mat-expansion-panel-header, [aria-expanded="false"], .accordion-button, button[data-toggle], .expand, .collapse, .toggle, details:not([open])');
      for (const btn of expandButtons) {
        try {
          await btn.click();
          await detailPage.waitForTimeout(500);
        } catch {}
      }
    } catch {}
    
    // Wait after expanding sections
    await detailPage.waitForTimeout(2000);
    
    // Scroll through the page in 2 passes to trigger lazy-loaded content
    for (let pass = 0; pass < 2; pass++) {
      await detailPage.evaluate(async () => {
        const totalHeight = document.body.scrollHeight;
        const step = Math.floor(totalHeight / 4);
        for (let i = 0; i <= totalHeight; i += step) {
          window.scrollTo(0, i);
          await new Promise(r => setTimeout(r, 400));
        }
        window.scrollTo(0, document.body.scrollHeight);
      });
      await detailPage.waitForTimeout(1500);
    }
    
    // Scroll back to top
    await detailPage.evaluate(() => window.scrollTo(0, 0));
    await detailPage.waitForTimeout(500);
    
    // Wait for network to settle (Angular may still be loading data)
    try {
      await detailPage.waitForLoadState('networkidle', { timeout: 8000 });
    } catch {}
    
    const extracted = await detailPage.evaluate(() => {
      const clean = (s: string) => (s ?? '').replace(/\s+/g, ' ').trim();

      const innerText = document.body?.innerText || '';

      // Deterministic "between labels" extraction on visible text
      const extractBetween = (text: string, startLabel: string, endLabel: string) => {
        const re = new RegExp(`${startLabel}\\s+(.*?)\\s+${endLabel}`, 's');
        const m = text.match(re);
        return m?.[1] ? clean(m[1]) : '';
      };

      const narucilacNaziv = extractBetween(innerText, 'Naziv', 'PIB');
      const opisPredmeta = extractBetween(innerText, 'Opis predmeta javne nabavke', 'Vrsta predmeta');

      // Extract ONLY Table 4 (0-based index 3) from DOM
      const tableEls = Array.from(document.querySelectorAll('table'));
      const table4 = tableEls[3] as HTMLTableElement | undefined;

      const parseTable = (table?: HTMLTableElement) => {
        if (!table) return { headers: [] as string[], records: [] as Record<string, string>[] };

        const allRows = Array.from(table.querySelectorAll('tr'));
        if (allRows.length === 0) return { headers: [], records: [] };

        // Headers: prefer thead, else first row
        const theadCells = Array.from(table.querySelectorAll('thead th, thead td'));
        let headers = theadCells.map(c => clean((c as HTMLElement).innerText || c.textContent || ''));

        let bodyRows: HTMLTableRowElement[] = [];
        if (headers.length > 0) {
          const tbodyRows = Array.from(table.querySelectorAll('tbody tr')) as HTMLTableRowElement[];
          bodyRows = tbodyRows.length ? tbodyRows : (allRows.slice(1) as HTMLTableRowElement[]);
        } else {
          const firstRow = allRows[0] as HTMLTableRowElement;
          headers = Array.from(firstRow.querySelectorAll('th,td')).map(c => clean((c as HTMLElement).innerText || c.textContent || ''));
          bodyRows = allRows.slice(1) as HTMLTableRowElement[];
        }

        const records: Record<string, string>[] = [];
        for (const r of bodyRows) {
          const cells = Array.from(r.querySelectorAll('td,th')).map(c => clean((c as HTMLElement).innerText || c.textContent || ''));
          if (cells.length === 0) continue;
          const normalized = cells.slice(0, headers.length);
          while (normalized.length < headers.length) normalized.push('');
          const rec: Record<string, string> = {};
          headers.forEach((h, i) => (rec[h] = normalized[i] ?? ''));
          records.push(rec);
        }

        return { headers, records };
      };

      const parsed = parseTable(table4);

      return {
        innerTextLength: innerText.length,
        narucilacNaziv,
        opisPredmeta,
        table4: {
          table_index: 4,
          headers: parsed.headers,
          records: parsed.records,
        },
      };
    });

    console.log(
      `[Detail ${planId}] Extracted Naziv=${extracted.narucilacNaziv ? 'YES' : 'NO'} | Opis=${extracted.opisPredmeta ? 'YES' : 'NO'} | Table4Rows=${extracted.table4.records.length}`
    );
    
    await detailPage.close();

    const detailsObj = {
      narucilac_naziv: extracted.narucilacNaziv,
      opis_predmeta_javne_nabavke: extracted.opisPredmeta,
      table_4: extracted.table4,
    };

    const keywordString = [extracted.narucilacNaziv, extracted.opisPredmeta].filter(Boolean).join(', ');

    return {
      keywords: keywordString,
      details: JSON.stringify(detailsObj)
    };
    
  } catch (error: any) {
    if (detailPage) await detailPage.close().catch(() => {});
    
    if (retryAttempt < MAX_DETAIL_RETRIES && 
        (error.message?.includes('Timeout') || error.message?.includes('timeout'))) {
      const delay = 10000 + (retryAttempt * 10000);
      console.log(`Retrying detail fetch for plan ${planId}, attempt ${retryAttempt + 1}/${MAX_DETAIL_RETRIES} after ${delay/1000}s...`);
      await new Promise(resolve => setTimeout(resolve, delay));
      return fetchPlanDetails(planId, browserInstance, retryAttempt + 1);
    }
    
    throw error;
  }
}

async function backfillMissingDetails(): Promise<number> {
  const BATCH_SIZE = 5;
  let totalBackfilled = 0;
  
  try {
    const plansWithoutDetails = await storage.getPlansWithoutDetails(BATCH_SIZE);
    
    if (plansWithoutDetails.length === 0) {
      return 0;
    }
    
    console.log(`[Backfill] Found ${plansWithoutDetails.length} plans missing details, processing batch...`);
    
    let browserInstance: Browser | null = null;
    try {
      browserInstance = await createBrowser();
      
      for (const plan of plansWithoutDetails) {
        try {
          const detailResult = await fetchPlanDetails(plan.planId, browserInstance);
          if (detailResult.details.length > 0) {
            const keywords = detailResult.keywords || extractKeywordsFromSections(plan.title || '', plan.caName || '', detailResult.details);
            
            await storage.importProcurementPlans([{
              planId: plan.planId,
              year: plan.year,
              caName: plan.caName,
              title: plan.title,
              publishDate: plan.publishDate,
              changeDate: plan.changeDate,
              status: plan.status,
              link: plan.link,
              keywords: keywords,
              details: detailResult.details
            }]);
            
            totalBackfilled++;
            console.log(`[Backfill] Fetched details for plan ${plan.planId}: ${detailResult.details.length} chars`);
          }
        } catch (error: any) {
          console.log(`[Backfill] Error fetching details for plan ${plan.planId}: ${error.message}`);
        }
      }
    } finally {
      await closeBrowser(browserInstance);
    }
    
    // Check if there are more plans to backfill
    const remaining = await storage.getPlansWithoutDetails(1);
    if (remaining.length > 0) {
      console.log(`[Backfill] ${totalBackfilled} plans backfilled this batch. More plans still need details.`);
    } else {
      console.log(`[Backfill] ${totalBackfilled} plans backfilled. All plans now have details!`);
    }
    
  } catch (error) {
    console.error('[Backfill] Error during backfill:', error);
  }
  
  return totalBackfilled;
}

export async function runScraper(): Promise<number> {
  if (isRunning) {
    console.log('Scraper is already running, skipping this run');
    return 0;
  }
  
  isRunning = true;
  
  try {
    console.log(`Starting CEJN scraper, fetching ${scraperConfig.count} plans...`);
    const plans = await fetchPlansFromCEJN(scraperConfig.count);
    
    if (plans.length === 0) {
      console.log('No plans to process');
      isRunning = false;
      
      // Still run backfill even if main scrape found no new plans
      await backfillMissingDetails();
      return 0;
    }
    
    // Build set of current plan IDs for comparison
    const currentPlanIds = new Set(plans.map(p => p.id));
    const currentPlanIdArray = Array.from(currentPlanIds);
    
    // Detect new plans (not seen in previous run)
    const detectedNewPlanIds: string[] = [];
    if (previousPlanIds.size > 0) {
      for (const id of currentPlanIdArray) {
        if (!previousPlanIds.has(id)) {
          detectedNewPlanIds.push(id);
        }
      }
      if (detectedNewPlanIds.length > 0) {
        console.log(`Detected ${detectedNewPlanIds.length} new plan(s):`, detectedNewPlanIds);
        newPlanIds = [...newPlanIds, ...detectedNewPlanIds];
        
        // Send email notifications for new plans
        try {
          const newPlanObjects = plans
            .filter(p => detectedNewPlanIds.includes(p.id))
            .map(p => ({
              id: 0,
              planId: p.id,
              year: p.year,
              caName: p.ca_name,
              title: p.title,
              publishDate: p.publish_date,
              changeDate: p.change_date,
              status: p.status,
              link: p.link,
              keywords: p.keywords,
              createdAt: new Date()
            }));
          await sendPlanNotifications(newPlanObjects);
        } catch (notifError) {
          console.error('Failed to send plan notifications:', notifError);
        }
      }
    }
    
    // Update previous plan IDs for next comparison
    previousPlanIds = currentPlanIds;
    
    // Import plans to database
    const planDataArray = plans.map(plan => ({
      planId: plan.id,
      year: plan.year,
      caName: plan.ca_name,
      title: plan.title,
      publishDate: plan.publish_date,
      changeDate: plan.change_date,
      status: plan.status,
      link: plan.link,
      keywords: plan.keywords,
      details: plan.details || null
    }));
    
    await storage.importProcurementPlans(planDataArray);
    
    console.log(`Scraper completed: ${plans.length} plans imported/updated`);
    isRunning = false;
    
    // After main scrape, backfill missing details for older plans
    await backfillMissingDetails();
    
    return plans.length;
    
  } catch (error) {
    console.error('Scraper error:', error);
    isRunning = false;
    return 0;
  }
}
