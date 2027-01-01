#!/usr/bin/env node
// Browser regression checks with deterministic provider fixtures; no real analytics is sent.
// Requires Playwright + Chromium, installed separately (not a website dependency).
// node scripts/check-analytics.mjs [--built]                       site/, or the _site made by `npm run build`
// node scripts/check-analytics.mjs --site /path/to/baseline/site   a version without analytics
// Anything the page's own security policy blocks counts as an error.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, extname } from "node:path";
import { createRequire } from "node:module";
import { mapLimit } from "../site/js/aggregator.js";
import { movieGroupKey } from "../site/js/models.js";
import { encodeSnapshot } from "../site/js/snapshot.js";
import { parseGscCinemas, parseGscShowtimes, parseTgvCinemas, parseTgvShowtimes } from "../site/js/providers.js";
import { parseXml } from "./xml.mjs";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const baseline = process.argv.includes("--site");
const site = resolve(baseline ? process.argv[process.argv.indexOf("--site") + 1] : process.argv.includes("--built") ? "_site" : "site");
const fixture = (name) => readFileSync(new URL(`../tests/fixtures/${name}`, import.meta.url), "utf8").replace(/^\uFEFF/, "");
const gscCinemas = parseGscCinemas(JSON.parse(fixture("gsc_locations.json")));
const tgvCinemas = parseTgvCinemas(JSON.parse(fixture("tgv_states.json")));
const gscShows = parseGscShowtimes(fixture("gsc_showtimes_120.xml"), gscCinemas[0], parseXml);
const tgvShows = parseTgvShowtimes(JSON.parse(fixture("tgv_sessions_PKL.json").replaceAll("2026-10-14", "2026-10-15")), tgvCinemas[0]);
const tomorrow = gscShows.map((s) => ({ ...s, business_date: "2026-10-16", start: s.start.replace("2026-10-16", "2026-10-17").replace("2026-10-15", "2026-10-16") }));
const concert = { ...gscShows[0], movie_title: "Test Concert", movie_key: "test concert", genres: ["Concert"] };
const cinemas = [...gscCinemas, ...tgvCinemas];
const snapshot = encodeSnapshot([
  { date: "2026-10-15", cinemas, showtimes: [...gscShows, ...tgvShows, concert], errors: [] },
  { date: "2026-10-16", cinemas, showtimes: tomorrow, errors: [] },
], "2026-10-15T04:00:00Z");
const origin = "https://edwardywy.github.io";
const mime = { ".html":"text/html", ".js":"text/javascript", ".css":"text/css", ".svg":"image/svg+xml", ".woff2":"font/woff2" };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: ["--disable-dev-shm-usage", "--disable-gpu"] });
try {
  const scenarios = [false, true].flatMap((mobile) => (baseline ? [false, true] : [false, true, "module", "delayed"]).map((blocked) => ({ mobile, blocked })));
  await mapLimit(scenarios, 3, async ({ mobile, blocked }) => {
    const context = await browser.newContext({ viewport: mobile ? {width:390,height:844} : {width:1280,height:900}, isMobile:mobile, hasTouch:mobile,
      geolocation:{latitude:3.14,longitude:101.69}, permissions:["geolocation"] });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    console.log(`Checking ${mobile ? "mobile" : "desktop"}, tag ${blocked === "module" ? "module-blocked" : blocked === "delayed" ? "module-delayed" : blocked ? "blocked" : "mocked"}`);
    await page.clock.install({ time: new Date("2026-10-15T04:00:00Z") });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => { if (/Content Security Policy/i.test(m.text())) errors.push(m.text()); });
    let delayAnalytics = blocked === "delayed";
    let releaseAnalytics;
    let moduleRequested;
    const moduleRequest = new Promise((resolve) => { moduleRequested = resolve; });
    let failSeats = false;
    const bookRequests = [];
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const send = (body, type="application/json") => route.fulfill({status:200,contentType:type,body});
      if (url.hostname === "www.googletagmanager.com") return blocked === true ? route.abort() : send("/* mocked Google tag: no visitor data sent */", "text/javascript");
      if (url.pathname.endsWith("/analytics.js")) {
        if (blocked === "module") return route.abort();
        if (delayAnalytics) {
          delayAnalytics = false;
          // Hold the first import until the deep-linked movie and an early interaction render.
          moduleRequested();
          await new Promise((resolve) => { releaseAnalytics = resolve; });
        }
      }
      if (url.origin === origin) {
        if (/\/data\/showtimes(\.v4)?\.json$/.test(url.pathname)) return send(JSON.stringify(snapshot));
        const path = url.pathname.replace(/^\/52frames\//, "") || "index.html";
        try { return route.fulfill({status:200,contentType:mime[extname(path)] || "application/octet-stream",body:readFileSync(resolve(site,path))}); }
        catch { return route.fulfill({status:404,body:""}); }
      }
      if (url.href.includes("SeatStatus") || url.href.endsWith("getseatplan")) {
        if (failSeats) return route.fulfill({status:503,body:"unavailable"});
        return send(fixture(url.href.includes("SeatStatus") ? "gsc_seats_120_hall5.xml" : "tgv_seatplan_BU0_indulge.json").replaceAll("0000000025", "twin").replaceAll("0000000026", "single"), url.href.includes("SeatStatus") ? "text/xml" : "application/json");
      }
      if (url.href.includes("Pricing")) return send(fixture("gsc_tickets.xml"),"text/xml");
      if (url.href.endsWith("gettickets")) return send(fixture("tgv_tickets.json"));
      if (url.href.includes("getShowTimesByLocation")) return send(fixture("gsc_showtimes_120.xml"),"text/xml");
      if (url.href.endsWith("moviesession_get")) return send(fixture("tgv_sessions_PKL.json").replaceAll("2026-10-14","2026-10-15"));
      if (url.href.includes("GetEpaymentLocations")) return send(fixture("gsc_locations.json"));
      if (url.href.includes("getstatecinema")) return send(fixture("tgv_states.json"));
      if (route.request().isNavigationRequest()) { bookRequests.push(url.href); return send("Booking destination", "text/html"); }
      return route.abort();
    });
    const deepLink = blocked === "delayed" ? `#/movie/${encodeURIComponent(movieGroupKey(gscShows[0]))}` : "";
    await page.goto(origin + "/52frames/?private=not-collected" + deepLink, {waitUntil:"domcontentloaded"});
    if (blocked === "delayed" && !baseline) {
      await moduleRequest;
      await page.locator("#m-schedule .trow").first().waitFor();
      assert.equal(await page.evaluate(() => window.dataLayer), undefined);
      await page.locator("#m-hall").selectOption({index:1}, {force:true});
      releaseAnalytics();
      await page.waitForFunction(() => window.dataLayer?.some(a => a[0] === "event" && a[1] === "movie_open"));
      const initialEvents = await page.evaluate(() => window.dataLayer.filter(a => a[0] === "event").map(a => [...a]));
      assert.equal(initialEvents.filter(a => a[1] === "movie_open").length, 1);
      assert.ok(initialEvents.some(a => a[1] === "filter_change" && a[2].control === "m-hall"));
      await page.keyboard.press("Escape");
      await page.locator("#sheet").waitFor({state:"hidden"});
    }
    await page.waitForFunction(() => document.querySelectorAll("#grid a.card").length >= 2);
    const count = () => page.locator("#grid a.card").count();
    const initial = await count();
    const searchEvents = () => page.evaluate(() => window.dataLayer?.filter(a => a[0] === "event" && a[1] === "search_used").length || 0);
    const select = async (id, value) => page.locator(`#${id}`).selectOption(value, {force:true});
    if (mobile) await page.locator("#filters-toggle").click();
    // Search, language search, clear, and keyboard shortcut.
    await page.locator("#q").fill("Go For Broke");
    await page.waitForTimeout(900);
    assert.equal(await count(),1);
    await page.locator("#clear-search").click();
    assert.equal(await count(),initial);
    const completedSearches = await searchEvents();
    await page.locator("#q").fill("Cantonese");
    assert.ok(await count() >= 1);
    await page.locator("#q").press("Escape");
    assert.equal(await count(),initial);
    await page.waitForTimeout(900);
    if (!baseline) assert.equal(await searchEvents(), completedSearches, "Escape cancels an abandoned search");
    await page.locator("#q").fill("Go For Broke");
    await page.locator("#clear-search").click();
    await page.waitForTimeout(900);
    if (!baseline) assert.equal(await searchEvents(), completedSearches, "Clear cancels an abandoned search");
    await page.locator("#q").blur();
    await page.keyboard.press("/");
    assert.equal(await page.locator("#q").evaluate((n)=>n===document.activeElement),true);
    await page.locator("#q").blur();
    // Content, region, chain, sort and cinema dropdowns.
    await page.locator("#hide-concerts").uncheck();
    assert.equal(await count(),initial+1);
    await page.locator("#hide-concerts").check();
    await select("region","Southern");
    assert.equal(await count(),0);
    await select("region","");
    // The chain pills sit at the top of the cinema dropdown.
    const cinemaMenu = page.locator("#cinema").locator("..").locator(".cselect-button");
    await cinemaMenu.click();
    await page.locator("#chains .toggle.tgv").click();
    await page.waitForFunction(()=>document.querySelectorAll("#grid a.card").length===2);
    await page.locator("#chains .toggle.tgv").click();
    await page.keyboard.press("Escape");
    await select("sort","title");
    // Exercise the real styled dropdown, then return to all cinemas.
    await page.locator("#region").locator("..").locator(".cselect-button").click();
    await page.getByRole("option",{name:"Klang Valley",exact:true}).click();
    assert.equal(await page.locator("#region").inputValue(),"Klang Valley");
    await select("region","");
    const cinemaValue = `GSC|${gscCinemas[0].name}`;
    assert.ok(cinemaValue);
    await select("cinema",[cinemaValue]);
    assert.equal(await count(),2);
    await select("cinema",[]);
    // Open movie, dates, subtitle details, grouping, cinema filtering and stars.
    await page.locator("#q").fill("Go For Broke");
    await page.locator("#grid a.card").first().click();
    await page.locator("#sheet").waitFor({state:"visible"});
    await page.locator("#m-schedule .trow").first().waitFor();
    assert.match(await page.locator("#m-title").textContent(),/Go For Broke/);
    assert.ok(await page.locator("#m-dates input").count()>=2);
    await page.locator('#m-dates input[value="2026-10-16"]').check({force:true});
    await page.locator('#m-dates input[value="2026-10-15"]').check({force:true});
    const allRows = await page.locator("#m-schedule .trow").count();
    await page.locator("#m-hall").selectOption({index:1}, {force:true});
    assert.ok(await page.locator("#m-schedule .trow").count() < allRows, "a hall type narrows the schedule");
    await select("m-hall",[]);
    assert.equal(await page.locator("#m-schedule .trow").count(), allRows);
    await page.locator('input[name=group][value=cinema]').check({force:true});
    await page.locator("#m-schedule .venue").first().waitFor();
    await select("m-sort","name");
    await page.locator("#m-schedule .star").first().click();
    assert.equal(await page.locator("#star-count").textContent(),"1");
    await select("m-cinema",["*starred"]);
    assert.ok(await page.locator("#m-schedule .venue").count()>=1);
    await select("m-cinema",[]);
    await page.locator('input[name=group][value=time]').check({force:true});
    // Both chains' seat previews are checked below using a movie specific to that chain.
    const preview = async (expectFailure=false) => {
      const target = page.locator("#m-schedule .seat-hold").first();
      await target.scrollIntoViewIfNeeded();
      if (mobile) {
        await target.dispatchEvent("pointerdown",{pointerType:"touch",clientX:50,clientY:100});
        await page.waitForTimeout(1600);
        await target.dispatchEvent("pointerup",{pointerType:"touch"});
      } else { await target.hover(); await page.waitForTimeout(1600); }
      await page.locator("#sheet .seatmap").waitFor({state:"visible"});
      if (expectFailure) await page.getByText(/Couldn't load seats:/).waitFor();
      else {
        await page.locator("#sheet .seatmap .seat-grid").waitFor();
        await page.waitForFunction(()=>document.querySelector(".seat-prices")?.textContent.includes("RM"));
      }
      // The post-hold touch click must not trigger booking.
      if (mobile) {
        const before=bookRequests.length;
        const allowed = await target.evaluate(node => node.dispatchEvent(new MouseEvent("click", {bubbles:true,cancelable:true})));
        assert.equal(allowed, false, "touch hold must cancel the following click");
        assert.equal(bookRequests.length,before);
      }
      await page.locator("#sheet .seatmap-close").click();
      if (!mobile) await page.mouse.move(0,0);
    };
    await preview();
    failSeats=true;
    await preview(true);
    failSeats=false;
    // Ordinary tap still opens the booking destination.
    const popupPromise=context.waitForEvent("page");
    const booking = page.locator("#m-schedule a.seat-hold").first();
    if (mobile) await booking.tap();
    else await booking.click();
    const popup=await popupPromise;
    await popup.waitForLoadState();
    assert.ok(bookRequests.length>=1);
    await popup.close();
    if (!mobile) {
      // Use real middle-button input, but stop its background tab at document level: the
      // headless test browser cannot reliably load background tabs. App handling runs first.
      await page.evaluate(() => document.addEventListener("auxclick", (event) => {
        window.middleClickWasPrevented = event.defaultPrevented;
        event.preventDefault();
      }, {once:true}));
      await booking.click({button:"middle"});
      assert.equal(await page.evaluate(() => window.middleClickWasPrevented), false, "app must preserve native middle-click navigation");
      await booking.dispatchEvent("auxclick", {button:2, bubbles:true,cancelable:true});
    }
    await page.keyboard.press("Escape");
    await page.locator("#sheet").waitFor({state:"hidden"});
    await page.locator("#clear-search").click();
    // Pick a TGV movie and ensure its map and price legend still render.
    const tgvTitle=tgvShows.find(s=>!gscShows.some(g=>g.movie_key===s.movie_key))?.movie_title;
    assert.ok(tgvTitle);
    await page.locator("#q").fill(tgvTitle);
    await page.locator("#grid a.card").first().click();
    await page.locator("#m-schedule .seat-hold").first().waitFor();
    await preview();
    await page.keyboard.press("Escape");
    await page.locator("#sheet").waitFor({state:"hidden"});
    await page.locator("#clear-search").click();
    // Location, saved stars, clearing stars, history and persistence.
    await page.locator("#locate").click();
    await page.waitForFunction(()=>document.querySelector("#locate").getAttribute("aria-pressed")==="true");
    await page.locator("#open-stars").click();
    await page.locator("#stars-mine .star").waitFor();
    await page.locator("#stars-mine .star").click();
    await page.locator("#stars-all .star").first().click();
    page.once("dialog",d=>d.accept());
    await page.locator("#stars-clear").click();
    assert.equal(await page.locator("#stars-mine .star").count(),0);
    await page.keyboard.press("Escape");
    await page.locator("#stars").waitFor({state:"hidden"});
    assert.deepEqual(errors,[]);
    if (!baseline && (blocked === false || blocked === "delayed")) {
      const events=await page.evaluate(()=>window.dataLayer.filter(a=>a[0]==="event").map(a=>a[1]));
      for (const name of ["page_view","search_used","filter_change","movie_open","cinema_star","stars_open","stars_clear","location_toggle","seat_preview_open","seat_preview_loaded","seat_preview_failed","booking_click"]) assert.ok(events.includes(name),`Missing ${name}`);
      assert.equal(events.filter(n=>n==="page_view").length,1);
      assert.equal(events.filter(n=>n==="booking_click").length,mobile ? 1 : 2, "touch holds must not count as booking clicks");
    }
    if (!baseline && blocked === true) assert.equal(await page.evaluate(()=>window.dataLayer.length),0);
    if (!baseline && blocked === "module") assert.equal(await page.evaluate(()=>window.dataLayer),undefined);
    // Saved stars survive a reload; the location doesn't (it's never stored).
    await page.locator("#open-stars").click();
    await page.locator("#stars-all .star").first().click();
    await page.keyboard.press("Escape");
    await page.reload();
    await page.waitForFunction(()=>document.querySelectorAll("#grid a.card").length>=2);
    assert.equal(await page.locator("#star-count").textContent(),"1");
    assert.equal(await page.locator("#locate").getAttribute("aria-pressed"),"false");
    assert.deepEqual(errors,[]);
    if (!baseline) {
      // A copied movie link keeps the cinema and hall type, also for someone who remembers another region and chain.
      const shown = () => page.evaluate(() => ({ count: document.querySelector("#m-count").textContent,
        picked: ["m-region", "m-cinema", "m-hall"].map((id) => [...document.getElementById(id).selectedOptions].map((o) => o.value)) }));
      await page.evaluate((hash) => { location.hash = hash; }, `#/movie/${encodeURIComponent(movieGroupKey(gscShows[0]))}`);
      await page.locator("#m-schedule .trow").first().waitFor();
      for (const id of ["m-cinema", "m-hall"]) await page.locator(`#${id}`).selectOption({index:1}, {force:true});
      await page.waitForFunction(() => /cinema=.*hall=/.test(location.hash));
      const sent = await shown();
      assert.ok(sent.picked[1][0] && sent.picked[2][0]);
      const link = page.url();
      await page.evaluate(() => localStorage.setItem("showtimes:place", JSON.stringify({ region: "East Coast", chains: ["TGV"] })));
      await page.goto("about:blank");
      await page.goto(link);
      await page.locator("#m-schedule .trow").first().waitFor();
      assert.deepEqual(await shown(), sent);
      assert.deepEqual(errors,[]);
    }
    console.log(`PASS ${baseline?"baseline":"analytics"} ${mobile?"mobile":"desktop"} tag=${blocked==="module"?"module-blocked":blocked==="delayed"?"module-delayed":blocked?"blocked":"mocked"}: search, filters, dates, grouping, stars, location, GSC/TGV seats/prices, failure, booking, dialogs; no page errors`);
    await context.close();
  });
} finally { await browser.close(); }
