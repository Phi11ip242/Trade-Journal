(function(){
  "use strict";

  // Your Supabase project and the journal's name live in config.js. The
  // publishable key is meant to be public: Row Level Security in the
  // database only lets the signed-in owner read or write their own rows.
  var CONFIG = (typeof window !== "undefined" && window.JOURNAL_CONFIG) || {};
  var SUPABASE_URL = String(CONFIG.supabaseUrl || "");
  var SUPABASE_KEY = String(CONFIG.supabaseKey || "");
  var APP_NAME = String(CONFIG.appName || "Trade Journal");
  var CONFIGURED = /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(SUPABASE_URL) && SUPABASE_KEY.length > 20;

  var SESSIONS = ["Asia", "London", "New York"];
  // Session by entry time. Cut-offs are fixed in London time so UK daylight
  // saving moves them for you: Asia before 07:00, London 07:00–12:59,
  // New York from 13:00 (London). In SAST that is 09:00 / 15:00 in our
  // winter (Nov–Mar) and 08:00 / 14:00 while the UK is on summer time.
  function londonHour(d){
    try{
      var h = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", hour: "2-digit", hourCycle: "h23" }).format(d);
      return parseInt(h, 10);
    }catch(e){ return (d.getUTCHours() + 24) % 24; }
  }
  // Session for an entry date + time on this device's clock (SAST).
  function sessionForEntry(date, time){
    if(!date || !/^\d{2}:\d{2}$/.test(time || "")) return "";
    var d = new Date(date + "T" + time + ":00");
    return isNaN(d) ? "" : sessionAt(d);
  }
  function sessionAt(d){
    var h = londonHour(d || new Date());
    return h < 7 ? "Asia" : h < 13 ? "London" : "New York";
  }
  // The three opens we trade, on this device's clock (SAST): Asia 20:00,
  // London 02:00 and NYSE 09:30 New York time — 03:00 / 09:00 / 16:30 in our
  // winter, an hour earlier while the US is on summer time.
  function nyHour(d){
    try{ return parseInt(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(d), 10); }
    catch(e){ return (d.getUTCHours() + 19) % 24; }
  }
  function opensOn(date){
    var d = new Date(date + "T12:00:00");
    if(isNaN(d)) d = new Date();
    var ahead = (d.getHours() - nyHour(d) + 24) % 24;
    return [["Asia open", 20 * 60], ["London open", 2 * 60], ["NYSE open", 9 * 60 + 30]].map(function(o){
      return { name: o[0], min: (o[1] + ahead * 60) % 1440 };
    });
  }
  // An entry at `time` that is 1–`within` minutes before an open → { name, gap }.
  function openSoonAfter(date, time, within){
    if(!date || !/^\d{2}:\d{2}$/.test(time || "")) return null;
    var m = +time.slice(0, 2) * 60 + +time.slice(3), hit = null;
    opensOn(date).forEach(function(o){
      var gap = (o.min - m + 1440) % 1440;
      if(gap > 0 && gap <= (within || 15)) hit = { name: o.name, gap: gap };
    });
    return hit;
  }
  function sessionCutoffsText(){
    var now = new Date();
    var off = (londonHour(now) - now.getHours() + 24) % 24;   // hours London is behind local time
    function at(lh, m){ var h = (lh - off + 24) % 24; return (h < 10 ? "0" : "") + h + (m || ":00"); }
    return "<strong>Asia</strong> before " + at(7) + " · <strong>London</strong> " + at(7) + "–" + at(12, ":59") + " · <strong>New York</strong> from " + at(13) +
      "<br>Pick it by when you <em>entered</em> the trade, not when you log it.";
  }
  var DIRECTIONS = ["Buy", "Sell"];
  var SOURCES = ["Premium", "Aaron", "Thomas", "Lina", "Own Trade", "Brother"];   // system trades = Own Trade + a system tag (trade.system)
  // Renamed 23 Nov 2026 (all three are Grind Room traders): old stored names map on load.
  var RENAMED_SOURCES = { "Grind Room": "Aaron", "Institutional": "Thomas" };
  // Sources no longer traded: old trades keep them so the history and
  // balance stay right, but they can't be picked for new trades.
  var OLD_SOURCES = ["AJ"];
  var ALL_SOURCES = SOURCES.concat(OLD_SOURCES);
  // Broker accounts. Each keeps its own deposit, deposits/withdrawals,
  // balance, drawdown and lot sizes. The first one is where trades without
  // an account (e.g. from a Johnson Journal backup) belong.
  var DEFAULT_ACCOUNTS = [
    { id: "acc-ava", name: "AvaTrade", startingDeposit: 1000, adjustment: 0 },
    { id: "acc-kudo", name: "Kudo", startingDeposit: 0, adjustment: 0 }
  ];
  // Weak = the shift isn't confirmed yet: weak bull still counts bearish, weak bear still counts bullish.
  var BIASES = ["Bullish", "Weak bull", "Bearish", "Weak bear", "Ranging"];
  var BIAS_FRAMES = [["daily", "Daily"], ["h4", "4H"], ["h1", "1H"], ["m15", "15M"]];
  // Risk per single trade by source, % of balance: the default the sizer
  // starts at, and the most it allows.
  var SOURCE_RISK = {
    "Premium":       { def: 20, max: 30 },
    "Aaron":         { def: 10, max: 30 },
    "Thomas":        { def: 10, max: 30 },
    "Own Trade":     { def: 5,  max: 20 },
    "Lina":          { def: 5,  max: 20 },  // Grind Room S/R trader, Callisto guideline 5%
    "Brother":       { def: 1,  max: 20 },  // trades from my brother's calls
    "Systems":       { def: 5,  max: 20 }   // the 4 coded gold systems; sized like own trades
  };
  var CLOSE_TYPES = ["SL", "Force Close", "TP1", "TP2", "TP3", "TP4", "TP5", "TP6", "TP7", "TP8", "TP9", "TP10", "Full TP", "BE", "Trail SL"];   // Trail SL = a trailed stop in profit (not a loss)

  // Used when a trade's pair isn't in the Settings pair list (same as the
  // Excel's IFERROR default), so a calc never comes out as NaN.
  var FALLBACK_PIP_SIZE = 0.1;
  var FALLBACK_USD_PER_PIP = 10;

  // Split entries: same date/pair/direction/source and entries closer than
  // this many pips (of that pair's pip size — 8.00 on gold) are one idea.
  var IDEA_ENTRY_GAP_PIPS = 80;

  // Split-entry risk planner defaults: Premium legs (100-pip stop from the
  // worst entry, entries ~20 pips apart) and Grind Room legs (Aaron's
  // 120-pip structure, entries ~10 pips apart).
  var SPLIT_STOPS_DEFAULT = { premium: [100, 80, 60, 50], grind: [120, 110, 100, 90, 80, 70] };
  var SPLIT_RISK_LEVELS = [20, 30];   // % of balance: normal max, absolute max

  // Position sizing plans (Position Sizing tab). Risk is % of the balance
  // for the WHOLE idea (all legs together). Signals are capped at 20%.
  var SIZING_DEFAULTS = {
    own: 10,            // Own Trade risk %
    brother: 1,         // Brother's calls risk %
    premium: 5,         // Premium risk % (5% from 16 Dec 2026, until ~30 ideas earn more)
    grindLive: 20,      // Grind Room live (Zoom) risk %
    grindSignal: 10,    // Grind Room signal risk % (5 entries together, 120-pip stop)
    lina: 5,            // Lina (Grind Room, support & resistance) risk %
    inst: 5,            // IT / Thomas risk % (5% from 16 Dec 2026)
    layer: 25,          // pips between layered entries (Own, Premium, IT): 20–25
    grindLiveStop: 120, // Grind live stop from the worst entry: usually 120, sometimes 130–150
    instStop: 100,      // (old) IT stop setting — Thomas now uses the fixed SIGNAL_STOP
    linaStop: 100,      // Lina's stop: 100, 150, 200 or 250 pips
    v: 2                // settings version: 2 = Premium, Thomas and Lina reset to 5% once (16 Dec 2026)
  };
  var SIZING_RISK_KEYS = ["own", "brother", "premium", "grindLive", "grindSignal", "inst", "lina"];
  var SIZING_LIMITS = {
    own: [0.1, 30], brother: [0.1, 20], premium: [0.1, 20], grindLive: [0.1, 20], grindSignal: [0.1, 20], inst: [0.1, 20], lina: [0.1, 20],
    layer: [20, 25], grindLiveStop: [100, 150], instStop: [10, 100], linaStop: [100, 250], v: [0, 99]
  };
  var LINA_STOPS = [100, 150, 200, 250];
  // Premium and Thomas: one hard 110-pip stop (their SL plus a 10-pip
  // buffer), lots sized so that stop loses exactly the set risk.
  var SIGNAL_STOP = 110;

  var OWN_PREM_STOP = 100;          // Own Trade and Premium: 100-pip max stop from the first entry
  var GRIND_SIGNAL_STOP = 130;      // Grind Room signal: Aaron's SL is ~120 from NOW; sized on 130 so a fill a few pips off stays inside the risk
  var GRIND_LIVE_LEGS = 8, GRIND_SIGNAL_LEGS = 5, GRIND_LAYER = 10;
  // Aaron signals: all 5 positions go in together (at NOW if price is inside
  // the zone, else limits at the zone edge closest to price), each with its
  // own TP. Backtest of 174 signals: this beat layering every 10 pips.
  var GRIND_SIGNAL_TPS = [50, 100, 150, 200, 500];
  var LAST_LEG_MIN_STOP = 50;       // a layered entry must stay at least 50 pips from the stop

  // Milestones unlock by themselves from the trades — no targets, no
  // deadlines. Amounts in USD.
  var MILESTONES = {
    day:     [500, 1000, 2000, 5000, 10000, 20000],
    week:    [500, 1000, 2000, 5000, 10000, 20000, 50000, 100000],
    month:   [5000, 10000, 20000, 50000, 100000, 200000, 400000],
    balance: [5000, 10000, 20000, 30000, 50000, 100000, 250000, 500000, 1000000]
  };
  // Streaks: an idea within this many dollars of 0 is breakeven and neither
  // extends nor breaks a win or loss streak.
  var STREAK_BE_USD = 1;

  // ---------- small helpers ----------
  function round2(v){ return Math.round((v + Number.EPSILON) * 100) / 100; }

  // A 0..1 rate as a percent, rounded once to 1 decimal (6/13 -> 46.2).
  // Every percent shown or exported goes through this, never round2 first.
  function pct1(rate){ return Math.round(Math.round(rate * 1e7) / 1e4) / 10; }

  // Strips binary float noise (15.000000000000002 -> 15) so threshold checks
  // like "stop > 100 pips" behave the way the numbers read.
  function clean(v){ return Math.round(v * 1e6) / 1e6; }

  // Finite number or null. Empty strings and junk become null, never NaN.
  function num(v){
    if(v === null || v === undefined || v === "") return null;
    var n = typeof v === "number" ? v : parseFloat(v);
    return isFinite(n) ? n : null;
  }

  function str(v){ return (v === null || v === undefined) ? "" : String(v); }

  function fmtDateLocal(d){
    var m = String(d.getMonth()+1).padStart(2,"0");
    var day = String(d.getDate()).padStart(2,"0");
    return d.getFullYear() + "-" + m + "-" + day;
  }

  function todayStr(){ return fmtDateLocal(new Date()); }

  // Monday-Sunday range containing the given date, as local YYYY-MM-DD strings.
  function getWeekRange(d){
    var day = d.getDay(); // 0 = Sunday .. 6 = Saturday
    var diffToMonday = day === 0 ? -6 : 1 - day;
    var monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() + diffToMonday);
    var sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
    return { start: fmtDateLocal(monday), end: fmtDateLocal(sunday) };
  }

  function makeId(){
    return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 9);
  }

  // ---------- starter Psychology chapters ----------
  // Edited in the app (Edit button on each tab) and saved with the settings.
  // Body text: "- " bullets, "1. " numbered steps, "## " sub-headings,
  // "> " a note, **bold**, and a blank line between paragraphs.
  var DEFAULT_BOOKS = {
    psychology: [
      { title: "Trust the plan", body:
        "- **Judge the day by whether you followed the plan, not by the profit.** Following the plan and losing is a good day. Gambling and winning is not.\n" +
        "- All plans lose sometimes. Losses are data.\n" +
        "- Same entries, same risk, same stops, same management — every time. Boring is the goal.\n" +
        "- Confidence comes from reps. The journal is the evidence.\n" +
        "- Goals are milestones, not deadlines. Time pressure makes you chase." },
      { title: "The traps", body:
        "- **Revenge trading** — \"one more trade will win it back\" is how one loss becomes three.\n" +
        "- **Covering a trade** — never open the opposite trade to hedge one you're scared of. Trust it or close it.\n" +
        "- **FOMO / late entries** — a missed entry is a missed entry.\n" +
        "- **Profit chasing** — jumping in early on a weak setup for a \"better\" price.\n" +
        "- **Fearing out** — closing a valid trade because it pulls back. The stop is the plan.\n" +
        "- **Breakeven too early** — before 1R you get tapped out right before the move.\n" +
        "- **Fiddling with the stop** — once it's at breakeven, leave it.\n" +
        "- **Panic closes** — usually a sign the position was too big. Size so you can sit through the full stop.\n" +
        "- **Sizing up after wins** — two wins, bigger lots, one loss and you're net down." },
      { title: "Habits", body:
        "- Check the lot size before every entry.\n" +
        "- Stop loss in with the order — never \"I'll add it in a second\".\n" +
        "- Write the plan and the emotion in the journal for every trade.\n" +
        "- Read this tab once a week and mark it as read." }
    ]
  };
  function defaultBook(kind){
    return DEFAULT_BOOKS[kind].map(function(c, i){ return { id: kind + "-" + (i + 1), title: c.title, body: c.body }; });
  }

  // A book (Psychology) is a list of chapters: { id, title, body }.
  function normalizeBook(v){
    if(!Array.isArray(v)) return null;
    return v.filter(function(c){ return c && typeof c === "object"; }).map(function(c){
      return { id: str(c.id) || makeId(), title: str(c.title), body: str(c.body) };
    });
  }

  // ---------- settings + trade shapes ----------
  function defaultSettings(){
    return {
      startingDeposit: 1000,
      depositsWithdrawals: 0,
      riskOwnPremium: 20,      // % — Own Trade and Premium
      riskGrindInst: 5,        // % — Grind Room and Institutional
      defaultStop: 100,        // pips
      maxDrawdown: 30,         // %
      // Split-entry risk planner: one stop distance (pips) per leg, worst
      // entry first. Edited on the Position Sizing tab.
      splitStopsPremium: SPLIT_STOPS_DEFAULT.premium.slice(),
      splitStopsGrind: SPLIT_STOPS_DEFAULT.grind.slice(),
      pairs: [{ pair: "XAUUSD", pipSize: FALLBACK_PIP_SIZE, usdPerPip: FALLBACK_USD_PER_PIP }],
      sizing: Object.assign({}, SIZING_DEFAULTS),
      accounts: DEFAULT_ACCOUNTS.map(function(a){ return Object.assign({}, a); }),
      psychology: defaultBook("psychology"),
      psychReadAt: "",         // last time the Psychology tab was marked as read
      backtests: [],                      // practice trades (Backtest tab)
      btStories: [],                      // quick replay stories (Backtest tab): date + what I saw
      btSessions: [],                     // session backtests: bias, pools, story and the trade (Backtest tab)
      preCheck: null,                     // pre-session checklist (Backtest tab); null = the default below
      reviewRules: null,                  // end-of-day review rules (Day Review tab); null = REVIEW_RULES_DEFAULT
      dayReviews: [],                     // one end-of-day review per trading day
      smcLog: [],                         // SMC session backtest (Backtest tab): one record per date + session
      orbLog: [],                         // ORB Tester: one record per date + session
      orbIdeas: null,                     // ORB Tester test ideas; null = the starter list
      orbRules: null,                     // ORB Tester rules; null = ORB rules v1
      emaLog: [],                         // EMA Tester: one record per day (London open to New York close)
      sysLog: [],                         // Systems tab: one record per system trade (Gold 30 / Late Fade / Evening Fade)
      sysDays: [],                        // Systems tab day log: one record per day checked, bias + what happened per box
      botTrades: [],                      // All Systems tab: trades imported from the bots' weekly CSV files (USDJPY, NQ VWAP, NQ noise)
      sysStatus: {},                      // All Systems tab: Live / Demo / Off per system + the history of changes
      msGrowth: 40,                       // Milestones sizing plan: the yearly growth used for "time to reach"
      propAccounts: [],                   // Prop Firms tab: every challenge / funded account bought
      propPayouts: [],                    // Prop Firms tab: payouts received
      propPlan: {},                       // Prop Firms tab: plan steps ticked off (step id -> date)
      propBudget: 0,                      // Prop Firms tab: most to spend on attempts
      sysHealth: { checked: [], scope: "real" }, // Systems health check: dates it was reviewed (+ the verdict then), and which trades it reads
      orbShow: null,                      // ORB Tester sessions shown; null = Asia, London and NY
      hiddenTabs: HIDE_TABS_DEFAULT.slice(), // tabs hidden from the tab bar (Settings → Tabs)
      emaNotes: "",                       // EMA Tester: free notes / rules in progress
      emaCfg: null                        // EMA Tester: TP ladder + default SL; null = 50/100/150/200/200, 100 pips
    };
  }

  // Risk % and max drawdown must be above 0 and at most 100; the default
  // stop must be above 0. The two money fields take any number.
  function settingValid(key, n){
    if(key === "riskOwnPremium" || key === "riskGrindInst" || key === "maxDrawdown") return n > 0 && n <= 100;
    if(key === "defaultStop") return n > 0;
    return true;
  }

  // Copies every field of `obj` that isn't in `known`, untouched — so data
  // this version doesn't use (overDailyLimit, ui, ...) survives a save.
  function extraFields(obj, known){
    var out = {};
    if(obj && typeof obj === "object" && !Array.isArray(obj)){
      Object.keys(obj).forEach(function(k){
        if(known.indexOf(k) === -1) out[k] = obj[k];
      });
    }
    return out;
  }

  // Tabs that can be hidden while focusing on one thing (Settings → Tabs).
  // Hidden on 14 Dec 2026 to focus on the SMC backtest; nothing is deleted.
  var HIDEABLE_TABS = [["systems", "Gold ORB System"], ["ema", "EMA Tester"]];
  // Taken out of the journal (24 Dec 2026). Their data stays in settings and in the JSON export.
  var REMOVED_TABS = ["backtest", "orb", "review"];
  // 16 Dec 2026: focus switched to ORB + EMA, so the SMC Backtest and Day Review are hidden.
  var HIDE_TABS_DEFAULT = ["backtest", "review"];
  var TABS_V = 2;
  var SM_START = "2026-07-01";   // SMC backtest starts here (fresh start, 14 Dec 2026)

  var SETTINGS_KEYS = ["startingDeposit", "depositsWithdrawals", "riskOwnPremium", "riskGrindInst", "defaultStop", "maxDrawdown",
    "splitStopsPremium", "splitStopsGrind", "pairs", "cashFlows", "sizing", "accounts", "psychology", "psychReadAt", "backtests", "btStories", "btSessions", "preCheck", "reviewRules", "dayReviews"];

  // ---- quick replay stories ----
  // The fast way to backtest: pick the date, write what you saw. Structure
  // (which fields are worth recording) gets decided later from these.
  function normalizeStory(x){
    x = x || {};
    return {
      id: str(x.id) || makeId(),
      date: /^\d{4}-\d{2}-\d{2}$/.test(str(x.date)) ? str(x.date) : todayStr(),
      model: BT_MODELS.indexOf(x.model) === -1 ? "" : x.model,
      story: str(x.story).slice(0, 20000),
      createdAt: Number(x.createdAt) || Date.now(),
      updatedAt: Number(x.updatedAt) || Number(x.createdAt) || Date.now()
    };
  }

  // ---- pre-session checklist ----
  var PRECHECK_DEFAULT = {
    intro: "Arrive at the chart 20 min before the session starts. Have everything ready: phone charged, laptop and screens on, the 3 charts (XAU, XAG, EUR) refreshed and clean for the session.",
    steps: [
      { t: "News", d: "Check if there's news for the day and flag any high-impact (red folder) news." },
      { t: "XAU bias + fresh FVGs", d: "Check XAU Daily, 4H, 1H, 15M and line up the most recent structure biases. While doing this, mark any fresh, high-value FVGs you want to trade from. Important: we never trade TO something, we trade FROM something — we need a base to go off." },
      { t: "Liquidity pools", d: "Check the liquidity pools above and below price: what's been taken out recently and what's left open to go get. Mark the ones that are open." },
      { t: "SMT with the other pairs", d: "Mark XAG and EUR's liquidity pools to see if they're the same or different. If an SMT is already happening, react and look for an entry. Same with the FVGs: if we're already in a fresh POI, see if you can look for an entry straight away." },
      { t: "Tell the story", d: "If there's no reason to act now: what do you see? Price, what's above, what's below, where does it need to go for us to do anything — liquidity, FVGs and so on." },
      { t: "Patience and execution", d: "Wait for your POIs and setups to form, don't chase them. Execute once the setup forms and everything aligns (or mostly aligns for a weaker setup). Ask: am I willing to lose on this setup right here? Yes → enter. No → patience, wait for a better setup." }
    ]
  };
  function normalizePreCheck(p){
    if(!p || !Array.isArray(p.steps)) return null;
    var steps = p.steps.map(function(x){ return { t: str(x && x.t).slice(0, 120), d: str(x && x.d).slice(0, 2000) }; }).filter(function(x){ return x.t || x.d; }).slice(0, 20);
    return steps.length ? { intro: str(p.intro).slice(0, 2000), steps: steps } : null;
  }

  // ---- end-of-day review ----
  // One review per trading day: every rule marked Kept / Broke / N/A with a
  // note on each slip, plus what went well and tomorrow's focus. Rules with an
  // "auto" check are worked out from the Trade Log and only need confirming.
  var REVIEW_WHEN = { always: "Every day", any: "Days I traded", own: "Own trades", aaron: "Aaron trades", signals: "Thomas / Lina / Premium" };
  var REVIEW_RULES_DEFAULT = [
    { id: "aaron-close", t: "Aaron: 'position closed' → I close everything, even in the red", when: "aaron", auto: "" },
    { id: "aaron-be", t: "Aaron: BE called → my SL to his entry (close if price is already past it)", when: "aaron", auto: "" },
    { id: "aaron-reentry", t: "Aaron: a re-entry is a new trade — only if I can get in near his entry", when: "aaron", auto: "" },
    { id: "signals-zone", t: "Thomas / Lina / Premium: only entered in their zone — no zone, no trade", when: "signals", auto: "" },
    { id: "risk", t: "Every trade sized to its planned risk (Position Sizing)", when: "any", auto: "risk" },
    { id: "grade", t: "Own trades: only A+ / A go live — B goes in the backtest", when: "own", auto: "grade" },
    { id: "two-losses", t: "2 own losses = done with own trades for the day", when: "own", auto: "twoLoss" },
    { id: "open-news", t: "No own entry in the 15 min before an open (Asia / London / NYSE) or red-folder news", when: "own", auto: "open" },
    { id: "precheck", t: "Pre-session checklist done 20 min before I traded", when: "any", auto: "" },
    { id: "fomo", t: "No FOMO or revenge entries — a missed move is missed", when: "any", auto: "" },
    { id: "logged", t: "Every trade logged in full (SL on all; time and grade on own trades)", when: "any", auto: "logged" }
  ];
  var REVIEW_AUTOS = ["risk", "grade", "twoLoss", "open", "logged"];
  var REVIEW_STATES = ["kept", "broke", "na"];
  function normalizeReviewRules(v){
    if(!Array.isArray(v)) return null;
    var seen = {};
    var out = v.map(function(r){
      r = r || {};
      return { id: str(r.id) || makeId(), t: str(r.t).trim().slice(0, 200), when: REVIEW_WHEN[r.when] ? r.when : "always",
        auto: REVIEW_AUTOS.indexOf(r.auto) === -1 ? "" : r.auto };
    }).filter(function(r){ if(!r.t || seen[r.id]) return false; seen[r.id] = 1; return true; }).slice(0, 40);
    return out.length ? out : null;
  }
  function normalizeDayReview(x){
    x = x || {};
    return {
      date: /^\d{4}-\d{2}-\d{2}$/.test(str(x.date)) ? str(x.date) : "",
      items: (Array.isArray(x.items) ? x.items : []).map(function(it){
        it = it || {};
        return { id: str(it.id), t: str(it.t).slice(0, 200), s: REVIEW_STATES.indexOf(it.s) === -1 ? "" : it.s, note: str(it.note).slice(0, 2000) };
      }).filter(function(it){ return it.id; }),
      other: str(x.other).slice(0, 4000),
      well: str(x.well).slice(0, 4000),
      focus: str(x.focus).slice(0, 2000),
      createdAt: Number(x.createdAt) || Date.now(),
      updatedAt: Number(x.updatedAt) || Number(x.createdAt) || Date.now()
    };
  }
  function normalizeDayReviews(v){
    var byDate = {};
    (Array.isArray(v) ? v : []).map(normalizeDayReview).forEach(function(r){
      if(r.date && (!byDate[r.date] || byDate[r.date].updatedAt < r.updatedAt)) byDate[r.date] = r;
    });
    return Object.keys(byDate).sort().map(function(k){ return byDate[k]; });
  }

  // ---- setup grade rubric (1 Dec 2026) ----
  // Basics: trade FROM a POI — a major pool swept or a fresh HTF FVG. Without one: C.
  // A+ = pool swept + SMT + HTF FVG, with a clear bias (not a tie), not in the
  //      15 min before an open or news.
  // A  = pool swept + SMT or HTF FVG, with the bias; or the full A+ set but
  //      counter-trend / tied bias / just before an open.
  // B  = anything else from a POI (one confluence, no sweep…). B and C stay in the backtest.
  function rubricGrade(f){
    if(!f.sweep && !f.fvg) return { grade: "C", miss: ["no pool swept and no HTF FVG"] };
    var miss = [];
    if(!f.sweep) miss.push("no liquidity swept");
    if(!f.smt) miss.push("no SMT");
    if(!f.fvg) miss.push("no HTF FVG");
    var withBias = f.trend === "With trend" && !f.tied;
    if(!withBias) miss.push(f.tied ? "tied bias" : f.trend === "Counter trend" ? "counter-trend" : "no bias read");
    if(f.nearOpen) miss.push("just before the " + f.nearOpen);
    var full = f.sweep && f.smt && f.fvg;
    if(full && withBias && !f.nearOpen) return { grade: "A+", miss: [] };
    if(full || (f.sweep && (f.smt || f.fvg) && withBias)) return { grade: "A", miss: miss };
    return { grade: "B", miss: miss };
  }
  // From a Trade Log trade: only when its confirmation has the structured
  // lines a backtest copy writes (Confluences:, Swept:, SMT:, With/Counter trend).
  function rubricFromTrade(t){
    var c = str(t && t.confirmation);
    if(!/Confluences:|With trend|Counter trend|Swept:|SMT:|HTF FVG:/.test(c)) return null;
    var near = openSoonAfter(t.date, sbTime(t.time), 15);
    return rubricGrade({ sweep: /Liquidity sweep|Swept:/.test(c), smt: /\bSMT\b/.test(c), fvg: /HTF FVG/.test(c),
      trend: /With trend/.test(c) ? "With trend" : /Counter trend/.test(c) ? "Counter trend" : "", tied: /tied bias/i.test(c), nearOpen: near ? near.name : "" });
  }

  // ---- session backtests ----
  // One record = one session read (bias, liquidity pools, what I see) plus the
  // trade taken from it, or "No trade". Lists are tap-chips so a session is
  // logged in under a minute; free text stays for the story.
  var SB_TFS = ["1D", "4H", "1H", "15M"];
  var SB_BIAS_STATES = ["Bull", "Weak bull", "Bear", "Weak bear"];   // tap order after blank
  var SB_POOLS = ["PDH", "PDL", "PWH", "PWL", "PMH", "PML", "Asia high", "Asia low", "London high", "London low", "NYSE high", "NYSE low", "Equal highs", "Equal lows"];
  var SB_POOL_RENAME = { "NY AM high": "NYSE high", "NY AM low": "NYSE low", "NY high": "NYSE high", "NY low": "NYSE low" };
  function sbPoolName(p){ return SB_POOL_RENAME[p] || p; }
  // Liquidity as 1st/2nd above and 1st/2nd below price; each can stack several
  // pools at one price (e.g. PDH + Asia high), with the date they formed.
  var SB_HIGHS = ["PDH", "PWH", "PMH", "Asia high", "London high", "NYSE high", "Equal highs"];
  var SB_LOWS = ["PDL", "PWL", "PML", "Asia low", "London low", "NYSE low", "Equal lows"];
  var SB_SLOTS = [["a1", "1st above"], ["a2", "2nd above"], ["b1", "1st below"], ["b2", "2nd below"]];
  var SB_SLOT_KEYS = SB_SLOTS.map(function(x){ return x[0]; });
  function sbSlotName(k){ var f = SB_SLOTS.filter(function(x){ return x[0] === k; })[0]; return f ? f[1] : k === "other" ? "Other" : ""; }
  function normalizeLiq(l){
    l = l || {}; var out = {};
    SB_SLOTS.forEach(function(sl){
      var k = sl[0], v = l[k] || {};
      out[k] = { pools: pickList((Array.isArray(v.pools) ? v.pools : []).map(sbPoolName), k.charAt(0) === "a" ? SB_HIGHS : SB_LOWS),
        price: num(v.price), formed: /^\d{4}-\d{2}-\d{2}$/.test(str(v.formed)) ? str(v.formed) : "" };
    });
    return out;
  }
  function sbSlotText(slot){ return slot && slot.pools.length ? slot.pools.join(" + ") : ""; }
  var SB_CONFLUENCES = ["Liquidity sweep", "SMT", "HTF FVG above/below", "Inside HTF FVG", "IFVG", "Failed FVG"];
  var SB_SMT_PAIRS = ["XAU swept", "XAU held", "XAG swept", "XAG held", "EUR swept", "EUR held"];
  var SB_LTFS = ["1M", "3M", "5M", "15M", "30M", "1H", "4H", "1D"];
  var SB_OBSTACLES = ["None", "1M FVG", "3M FVG", "5M FVG", "15M FVG"];
  var SB_CONFIRMS = ["1M CHoCH + retest", "3M CHoCH + retest", "5M CHoCH + retest", "1M IFVG", "3M IFVG", "5M IFVG", "Engulfing candle", "BOS + retest"];
  var SB_SL_REASONS = ["Structure + buffer", "Structure, no buffer", "Fixed pips", "Other"];
  var SB_OUTCOMES = ["TP hit", "BE", "SL hit", "Closed manually", "Still open"];
  var SB_GRADES = ["A+", "A", "B", "C"];
  var SB_TAKEN = ["Backtest", "Missed live", "Taken live"];
  function pickList(v, list){ return (Array.isArray(v) ? v : []).filter(function(x, i, a){ return list.indexOf(x) !== -1 && a.indexOf(x) === i; }); }
  function pickOne(v, list){ return list.indexOf(v) === -1 ? "" : v; }
  function normalizeSB(x){
    x = x || {};
    var cleanBias = function(src){ var o = {}; SB_TFS.forEach(function(t){ var v = src && src[t]; o[t] = SB_BIAS_STATES.indexOf(v) !== -1 ? v : ""; }); return o; };
    var bias = cleanBias(x.bias);
    var biasUpdates = (Array.isArray(x.biasUpdates) ? x.biasUpdates : []).slice(0, 20).map(function(u){ return { time: str(u && u.time).slice(0, 10), bias: cleanBias(u && u.bias) }; });
    var pools = {}; Object.keys(x.pools || {}).forEach(function(k){ var p = sbPoolName(k), v = x.pools[k]; if(SB_POOLS.indexOf(p) !== -1 && (v === "above" || v === "below")) pools[p] = v; });
    var dir = x.direction === "Buy" || x.direction === "Sell" ? x.direction : "";
    return {
      id: str(x.id) || makeId(),
      date: /^\d{4}-\d{2}-\d{2}$/.test(str(x.date)) ? str(x.date) : todayStr(),
      session: pickOne(x.session, SESSIONS) || "Asia",
      taken: pickOne(x.taken, SB_TAKEN) || "Backtest",
      bias: bias, pools: pools,
      biasTime: str(x.biasTime).slice(0, 10),            // when the first (pre-session) read was made
      biasUpdates: biasUpdates,                         // later reads in the session: [{time, bias}]                         // old style (before 1st/2nd slots), kept for old logs
      liq: normalizeLiq(x.liq),
      poolsNote: str(x.poolsNote).slice(0, 500),
      story: str(x.story).slice(0, 20000),
      direction: dir,                                   // "" = no trade this session
      confluences: pickList(x.confluences, SB_CONFLUENCES),
      sweep: pickOne(sbPoolName(x.sweep), SB_POOLS),
      sweepSlot: pickOne(x.sweepSlot, SB_SLOT_KEYS),
      smt: pickList(x.smt, SB_SMT_PAIRS), smtTf: pickOne(x.smtTf, SB_LTFS),
      fvgTfs: pickList(x.fvgTfs, SB_LTFS),
      obstacles: pickList(x.obstacles, SB_OBSTACLES),
      confirms: pickList(x.confirms, SB_CONFIRMS),
      entry: num(x.entry), time: sbTime(x.time) || str(x.time).slice(0, 10),
      sl: num(x.sl), slReason: pickOne(x.slReason, SB_SL_REASONS),
      tp: num(x.tp), tpTarget: pickOne(sbPoolName(x.tpTarget), SB_POOLS.concat(["Other"])),
      tpSlot: pickOne(x.tpSlot, SB_SLOT_KEYS.concat(["other"])),
      plan: str(x.plan).slice(0, 5000),
      outcome: pickOne(x.outcome, SB_OUTCOMES),
      mfe: num(x.mfe), mae: num(x.mae), beAt: num(x.beAt), exitTime: str(x.exitTime).slice(0, 10),
      mfeOpen: !!x.mfeOpen,                             // still watching how far it runs
      copiedAt: Number(x.copiedAt) || 0,                // when it was copied into the Trade Log
      beClose: num(x.beClose),                          // closest price it came back to after BE (only logged when it came close)
      grade: pickOne(x.grade, SB_GRADES),
      notes: str(x.notes).slice(0, 10000),
      createdAt: Number(x.createdAt) || Date.now(),
      updatedAt: Number(x.updatedAt) || Number(x.createdAt) || Date.now()
    };
  }
  // Bias call from the four timeframes. A WEAK shift isn't confirmed yet, so
  // it still counts for the old side (weak bull = bearish, weak bear = bullish).
  // Majority wins; a tie (e.g. 2 v 2) goes to the highest timeframe, flagged
  // as mixed so you know to be extra careful.
  function sbTfSide(v){ return v === "Bull" || v === "Weak bear" ? "Buys" : v === "Bear" || v === "Weak bull" ? "Sells" : ""; }
  function sbBias(b){
    var buys = 0, sells = 0;
    SB_TFS.forEach(function(t){ var s = sbTfSide(b[t]); if(s === "Buys") buys++; if(s === "Sells") sells++; });
    if(!buys && !sells) return { call: "", mixed: false };
    if(buys !== sells) return { call: buys > sells ? "Buys" : "Sells", mixed: false };
    for(var i = 0; i < SB_TFS.length; i++){ var s = sbTfSide(b[SB_TFS[i]]); if(s) return { call: s, mixed: true, by: SB_TFS[i] }; }
    return { call: "", mixed: false };
  }
  function sbBiasCall(b){ return sbBias(b).call; }
  // All bias reads of a session in order: the pre-session one, then the updates.
  function sbBiasRows(x){ return [{ time: x.biasTime || "", bias: x.bias }].concat(x.biasUpdates || []); }
  // The read that applied when the trade was taken: the last one at or before
  // the entry time (no entry time = the latest read).
  function sbBiasAt(x){
    var rows = sbBiasRows(x), t = (x.time || "").replace(".", ":").trim();
    if(!t) return rows[rows.length - 1].bias;
    var pick = rows[0].bias;
    rows.forEach(function(r){ var rt = (r.time || "").replace(".", ":").trim(); if(!rt || rt <= t) pick = r.bias; });
    return pick;
  }
  // What's still missing on a logged trade, so it can be finished later.
  function sbTodo(x){
    if(!x.direction) return [];
    var t = [];
    if(!x.outcome) t.push("outcome");
    else if(x.outcome === "Still open") t.push("still open");
    if(x.mfe === null) t.push("max in favour"); else if(x.mfeOpen) t.push("max in favour (still running)");
    if(x.mae === null) t.push("max against");
    if(x.outcome === "BE" && x.beAt === null) t.push("BE at");
    if(x.outcome && x.outcome !== "Still open" && !x.exitTime) t.push("hit time");
    return t;
  }
  // Colour per outcome: green TP, orange BE, red SL, blue manual close, grey open.
  function sbOutCls(o){ return o === "TP hit" ? "o-tp" : o === "BE" ? "o-be" : o === "SL hit" ? "o-sl" : o === "Closed manually" ? "o-man" : o === "Still open" ? "o-open" : ""; }
  // "18.:25" / "1825" / "8:05" -> "18:25" / "08:05"
  function sbTime(t){
    var dgt = str(t).replace(/\D/g, "");
    if(dgt.length === 3) dgt = "0" + dgt;
    if(dgt.length !== 4) return "";
    var h = +dgt.slice(0, 2), m = +dgt.slice(2);
    return h < 24 && m < 60 ? dgt.slice(0, 2) + ":" + dgt.slice(2) : "";
  }
  // The session an entry belongs to comes from its time (same cut-offs as the Trade Log).
  function sbSessionOf(x){ return sessionForEntry(x.date, sbTime(x.time)) || x.session || "Asia"; }
  // Backtests are one log per DAY now. Older logs kept one story/bias/pools per
  // session: merge those per day once (stories joined in session order, bias reads
  // in time order, the latest session's pools) so nothing is lost.
  function sbMergeDays(list){
    var byDate = {};
    list.forEach(function(x){ (byDate[x.date] = byDate[x.date] || []).push(x); });
    Object.keys(byDate).forEach(function(d){
      var g = byDate[d];
      var keyOf = function(x){ return JSON.stringify([x.story, x.bias, x.biasTime, x.biasUpdates, x.liq, x.poolsNote]); };
      if(g.every(function(x){ return keyOf(x) === keyOf(g[0]); })) return;
      var order = function(x){ return SESSIONS.indexOf(x.session) * 1e13 + x.createdAt; };
      var uniq = []; g.slice().sort(function(a, b){ return order(a) - order(b); }).forEach(function(x){ if(!uniq.some(function(u){ return keyOf(u) === keyOf(x); })) uniq.push(x); });
      var story = [], seen = {};
      uniq.forEach(function(x){ var t = (x.story || "").trim(); if(t && !seen[t]){ seen[t] = 1; story.push(uniq.length > 1 ? "[" + x.session + "]\n" + t : t); } });
      var openAt = { "Asia": "03:00", "London": "09:00", "New York": "16:30" };
      var reads = [];
      uniq.forEach(function(x, i){ sbBiasRows(x).forEach(function(r, j){ reads.push({ time: r.time || (j === 0 ? (x.biasTime || openAt[x.session] || "") : ""), bias: r.bias }); }); });
      reads = reads.filter(function(r, i){ return i === 0 || JSON.stringify(r.bias) !== JSON.stringify(reads[i - 1].bias); });
      var last = uniq[uniq.length - 1];
      var shared = { story: story.join("\n\n"), bias: reads[0].bias, biasTime: reads[0].time, biasUpdates: reads.slice(1),
        liq: last.liq, poolsNote: last.poolsNote };
      g.forEach(function(x){ Object.assign(x, JSON.parse(JSON.stringify(shared))); });
    });
    return list;
  }
  function sbCalc(x){
    var pip = 0.1, sgn = x.direction === "Sell" ? -1 : 1;
    var slP = (x.entry !== null && x.sl !== null) ? (x.entry - x.sl) * sgn / pip : null;
    var tpP = (x.entry !== null && x.tp !== null) ? (x.tp - x.entry) * sgn / pip : null;
    var rr = (slP > 0 && tpP > 0) ? tpP / slP : null;
    var bx = sbBias(sbBiasAt(x)), call = bx.call;
    var trend = !x.direction ? "No trade" : !call ? "No bias" : ((call === "Buys") === (x.direction === "Buy") ? "With trend" : "Counter trend");
    // R: TP = planned R:R, SL = -1, BE = 0; manual closes and open trades aren't counted.
    var r = x.outcome === "TP hit" ? rr : x.outcome === "SL hit" ? -1 : x.outcome === "BE" ? 0 : null;
    var mfeR = (x.mfe !== null && slP > 0) ? x.mfe / slP : null;
    var bePrice = (x.beAt !== null && x.entry !== null) ? x.entry + sgn * x.beAt * pip : null;
    // How many pips the pullback after BE stayed away from the entry (BE line).
    // Positive = it held; 0 or less = the chart itself touched BE.
    var beGap = (x.beClose !== null && x.entry !== null) ? (x.beClose - x.entry) * sgn / pip : null;
    return { slPips: slP, tpPips: tpP, rr: rr, call: call, mixed: !!(x.direction && bx.mixed), trend: trend, r: r, mfeR: mfeR, bePrice: bePrice, beGap: beGap };
  }

  // ---- SMC session backtest (Backtest tab) ----
  // One record per date + session (Asia / London / NY, 3 hours from the open,
  // on the chart 20 minutes before). The pre-session read (bias per TF, the
  // 1st/2nd pools above and below, HTF FVGs marked, the plan) and the story,
  // then any number of entries. Two losses end the session; entries outside
  // the window or after the 2nd loss are flagged as rule breaks.
  var SM_SESSIONS = ["Asia", "London", "NY"];
  var SM_PLANS = ["Wait for liquidity", "SMT already happening", "Trade from HTF FVG", "Nothing clear"];
  var SM_REASONS = ["No pool swept", "Price never reached a POI", "No confirmation", "No retest", "Against my bias", "RR didn't fit", "News", "Other"];
  var SM_POIS = ["FVG", "iFVG", "OB", "BB"];
  var SM_POI_TFS = ["5M", "15M", "1H", "4H", "1D"];
  var SM_SMT_TFS = ["5M", "15M", "1H", "4H"];
  var SM_CONFIRMS = ["CHoCH + retest", "CHoCH + retest + engulfing", "iFVG", "Engulfing", "BOS + retest"];
  var SM_CONFIRM_TFS = ["1M", "3M", "5M", "15M"];
  var SM_RESULTS = ["TP", "SL", "BE", "Trailed SL hit", "Closed early", "Still open"];
  // Trade management: every SL move (BE or trail) and partial close, with why.
  var SM_STEP_ACTIONS = ["Move SL", "Partial close"];
  var SM_STEP_REASONS = ["BE rule (+50 / +30 pips)", "Structure shift", "New swing formed", "R target hit", "Reached area / pool", "News coming", "Session ending", "Other"];
  var SM_STEP_PCTS = ["25", "33", "50", "75"];
  function normalizeSmcStep(x){
    x = x && typeof x === "object" ? x : {};
    var pct = num(x.pct);
    return { id: str(x.id) || makeId(), time: str(x.time).slice(0, 5), action: pickOne(x.action, SM_STEP_ACTIONS) || "Move SL",
      price: num(x.price), pct: pct !== null && pct > 0 && pct <= 100 ? pct : null, now: num(x.now), reason: pickOne(x.reason, SM_STEP_REASONS) };
  }
  var SM_TPAT = ["1st above", "2nd above", "1st below", "2nd below", "Other"];
  function stepsText(e){
    return (e.steps || []).map(function(st){
      return (st.time ? st.time + " " : "") + (st.action === "Partial close" ? "Partial " + (st.pct || "?") + "% at " : "SL to ") + (st.price === null ? "?" : st.price) + (st.reason ? " (" + st.reason + ")" : "");
    }).join("; ");
  }
  function normalizeSmcEntry(e){
    e = e && typeof e === "object" ? e : {};
    return { id: str(e.id) || makeId(), time: str(e.time).slice(0, 5), taken: pickOne(e.taken, SB_TAKEN) || "Backtest", dir: pickOne(e.dir, DIRECTIONS),
      sweep: pickOne(e.sweep, SB_SLOT_KEYS), poi: pickOne(e.poi, SM_POIS), poiTf: pickOne(e.poiTf, SM_POI_TFS),
      smt: pickList(e.smt, SB_SMT_PAIRS), smtTf: pickOne(e.smtTf, SM_SMT_TFS),
      confirm: pickOne(e.confirm, SM_CONFIRMS), confirmTf: pickOne(e.confirmTf, SM_CONFIRM_TFS),
      price: num(e.price), sl: num(e.sl), tp: num(e.tp), tpAt: pickOne(e.tpAt, SM_TPAT),
      grade: pickOne(e.grade, SB_GRADES), result: pickOne(e.result, SM_RESULTS), exit: num(e.exit),
      mfe: num(e.mfe), mae: num(e.mae), note: str(e.note).slice(0, 2000), copiedAt: Number(e.copiedAt) || 0,
      steps: Array.isArray(e.steps) ? e.steps.slice(0, 20).map(normalizeSmcStep) : [] };
  }
  function normalizeSmcSession(s){
    s = s && typeof s === "object" ? s : {};
    var bias = {}; SB_TFS.forEach(function(t){ bias[t] = pickOne(s.bias && s.bias[t], SB_BIAS_STATES); });
    return { id: str(s.id) || makeId(), date: /^\d{4}-\d{2}-\d{2}$/.test(str(s.date)) ? str(s.date) : "", session: pickOne(s.session, SM_SESSIONS),
      bias: bias, liq: normalizeLiq(s.liq), fvgs: str(s.fvgs).slice(0, 500), plan: pickOne(s.plan, SM_PLANS), news: str(s.news).slice(0, 200),
      story: str(s.story).slice(0, 20000), noSetup: s.noSetup === true, reason: pickOne(s.reason, SM_REASONS),
      entries: Array.isArray(s.entries) ? s.entries.slice(0, 30).map(normalizeSmcEntry) : [], updatedAt: num(s.updatedAt) || 0 };
  }
  function normalizeSmcLog(v){
    if(!Array.isArray(v)) return [];
    var by = {};
    v.map(normalizeSmcSession).filter(function(s){ return s.date && s.session; }).forEach(function(s){
      var k = s.date + "|" + s.session;
      if(!by[k] || s.updatedAt >= by[k].updatedAt) by[k] = s;
    });
    return Object.keys(by).sort().map(function(k){ return by[k]; });
  }
  // Open of each session (minutes after midnight, this device's clock = SAST).
  function smOpen(date, sess){ var o = opensOn(date); return o[SM_SESSIONS.indexOf(sess)].min; }
  function smMin(t){ var m = /^(\d{2}):(\d{2})$/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : null; }
  // Minutes from the open (negative = before it), or null without a time.
  function smRel(date, sess, time){
    var m = smMin(time); if(m === null) return null;
    return ((m - smOpen(date, sess) + 1440 + 720) % 1440) - 720;
  }
  // Everything that works itself out for the entries of one session, in time order.
  function smcCalc(s){
    var call = sbBias(s.bias), pip = FALLBACK_PIP_SIZE, losses = 0, stopAt = -1;
    var order = s.entries.map(function(e, i){ return { e: e, i: i, rel: smRel(s.date, s.session, e.time) }; });
    order.sort(function(a, b){ return (a.rel === null ? 1e9 : a.rel) - (b.rel === null ? 1e9 : b.rel) || a.i - b.i; });
    var out = [];
    order.forEach(function(o, k){
      var e = o.e, sign = e.dir === "Sell" ? -1 : 1, c = { i: o.i, n: k, rel: o.rel, risk: null, plannedR: null, r: null, trend: "", flags: [], warn: "" };
      if(e.price !== null && e.sl !== null && e.price !== e.sl) c.risk = Math.abs(e.price - e.sl);
      if(c.risk && e.tp !== null) c.plannedR = Math.round(Math.abs(e.tp - e.price) / c.risk * 100) / 100;
      // R from what was actually done: partials at their price, the rest where it closed
      // (TP, the original SL, entry for BE, the last moved SL, or the exit price).
      var left = 1, partR = 0, lastSl = e.sl, moves = [], firstMove = null;
      e.steps.forEach(function(st){
        if(st.action === "Partial close" && st.price !== null && st.pct && c.risk){
          var take = Math.min(st.pct / 100, left); partR += take * (st.price - e.price) * sign / c.risk; left -= take;
        }
        if(st.action === "Move SL" && st.price !== null){
          lastSl = st.price; moves.push(st);
          if(!firstMove) firstMove = st;
        }
      });
      var exitPx = e.result === "TP" ? e.tp : e.result === "SL" ? e.sl : e.result === "BE" ? e.price : e.result === "Trailed SL hit" ? lastSl : e.result === "Closed early" ? e.exit : null;
      if(c.risk && exitPx !== null && e.price !== null) c.r = Math.round((partR + left * (exitPx - e.price) * sign / c.risk) * 100) / 100;
      c.partR = e.steps.some(function(st){ return st.action === "Partial close"; }) && c.risk ? Math.round(partR * 100) / 100 : null;
      c.left = Math.round(left * 100);
      c.moves = moves.length;
      c.lastSl = moves.length ? lastSl : null;
      c.lockedPips = moves.length && e.price !== null ? Math.round((lastSl - e.price) * sign / pip) : null;
      c.firstMovePips = firstMove && firstMove.now !== null && e.price !== null ? Math.round((firstMove.now - e.price) * sign / pip) : null;
      c.finalReason = e.result === "Trailed SL hit" && moves.length ? moves[moves.length - 1].reason : "";
      // What the trail kept over sitting at BE (the rest closing at entry).
      c.trailVsBe = e.result === "Trailed SL hit" && c.risk && e.price !== null ? Math.round(left * (lastSl - e.price) * sign / c.risk * 100) / 100 : null;
      c.captured = c.r !== null && c.risk && e.mfe > 0 ? Math.round(c.r * (c.risk / pip) / e.mfe * 100) : null;
      c.trend = !e.dir ? "" : !call.call ? "No bias" : (call.call === "Buys") === (e.dir === "Buy") ? "With trend" : "Counter trend";
      c.tied = !!(e.dir && call.mixed);
      if(o.rel !== null && (o.rel < -20 || o.rel > 180)) c.flags.push("outside the window");
      if(stopAt !== -1) c.flags.push("after the 2-loss stop");
      if(c.r !== null && c.r < 0 && ++losses === 2) stopAt = k;
      if(e.dir && e.price !== null){
        if(e.sl !== null && (e.sl - e.price) * sign > 0) c.warn = "SL is on the wrong side for a " + e.dir.toLowerCase();
        else if(e.tp !== null && (e.tp - e.price) * sign < 0) c.warn = "TP is on the wrong side for a " + e.dir.toLowerCase();
      }
      c.riskPips = c.risk ? c.risk / pip : null;
      var near = openSoonAfter(s.date, e.time, 15);
      c.rubric = e.dir ? rubricGrade({ sweep: !!e.sweep, smt: e.smt.length > 0, fvg: (e.poi === "FVG" || e.poi === "iFVG") && ["15M", "1H", "4H", "1D"].indexOf(e.poiTf) !== -1,
        trend: c.trend, tied: c.tied, nearOpen: near ? near.name : "" }) : null;
      out[o.i] = c;
    });
    return { call: call, losses: losses, stopped: stopAt !== -1, list: out };
  }
  function smReviewed(s){ return s.noSetup || s.entries.some(function(e){ return e.result && e.result !== "Still open"; }); }
  function smEntryUsed(e){ return !!(e.time || e.dir || e.sweep || e.poi || e.smt.length || e.confirm || e.price !== null || e.result || e.grade); }
  function smTodo(s){ return s.entries.filter(function(e){ return smEntryUsed(e) && (!e.result || e.result === "Still open"); }).length; }

  // Rubric grade for a day-backtest entry, from its chips.
  function rubricFromSB(x){
    if(!x || !x.direction) return null;
    var has = function(k){ return x.confluences.indexOf(k) !== -1; };
    var c = sbCalc(x), near = openSoonAfter(x.date, sbTime(x.time), 15);
    return rubricGrade({ sweep: has("Liquidity sweep") || !!x.sweepSlot, smt: has("SMT") || x.smt.length > 0,
      fvg: has("HTF FVG above/below") || has("Inside HTF FVG") || x.fvgTfs.length > 0,
      trend: c.trend, tied: c.mixed, nearOpen: near ? near.name : "" });
  }

  // ---- backtests ----
  // Practice trades from replay/backtesting. Kept apart from real trades: they
  // never touch balances, P/L or any real stat. Stored with the settings, so
  // they go into the JSON backup too.
  var BT_MODELS = ["Own (SMC)", "Aaron EMAs", "AMD", "SMT", "ORB", "Other"];
  // ORB (opening range breakout): the first 15M candle after the open is the
  // range, a 5M candle closing outside it is the breakout, then entry on the
  // retest or straight on the break. These fields only show for model "ORB".
  // The three opens, all set on New York time (Asia 20:00, London 02:00, NYSE
  // 09:30 ET), so in SAST they all move an hour earlier together from mid-March
  // to early November.
  var ORB_OPENS = ["Asia (03:00)", "London (09:00)", "New York (16:30)", "Other"];
  var ORB_CANDLES = ["Big body (displacement)", "Normal", "Small / wicky"];
  var ORB_FVG = ["Yes", "No"];
  var ORB_ENTRIES = ["Retest", "No retest (on the break)"];
  var ORB_RETESTS = ["Touched the level", "Wicked back inside", "Closed back inside", "Into the FVG"];
  var ORB_STOPS = ["Range midpoint", "Other side of range", "Breakout candle", "Retest candle / structure"];
  var ORB_NEWS = ["No red folder", "Red folder day"];
  var ORB_WIDTHS = ["Under 100", "100–150", "150–200", "200–300", "300+"];   // pips; gold 15M open candle median: Asia ~115, London ~95, NY ~170
  function orbWidthBucket(w){ return w === null ? "—" : w < 100 ? "Under 100" : w < 150 ? "100–150" : w < 200 ? "150–200" : w < 300 ? "200–300" : "300+"; }
  var BT_CONFIRMATIONS = ["CHoCH + retest", "CHoCH + engulfing", "iFVG", "Engulfing", "EMA tap", "Other", "None"];
  var BT_CONFLUENCES = ["HTF POI", "Fresh POI", "Liquidity sweep", "Session high/low", "Devil's mark", "SMT", "FVG", "Order block", "EMA tap", "Displacement"];
  var BT_RESULTS = ["TP hit", "SL hit", "Breakeven", "Closed manually"];
  var BT_KEYS = ["id", "createdAt", "updatedAt", "date", "time", "pair", "direction", "session", "model", "bias",
    "confluences", "confirmation", "confirmationNote", "entry", "stopLoss", "takeProfit", "result", "exit", "mfePips",
    "mistakes", "lessons", "link", "status", "beAt", "notes", "grade", "taken", "mistakeTags", "maePips",
    "orbOpen", "orbHigh", "orbLow", "orbBreakTime", "orbCandle", "orbFvg", "orbEntry", "orbRetest", "orbRetestTime", "orbStop", "orbNews"];
  var BT_STATUSES = ["Closed", "Open"];
  var BT_GRADES = ["A+", "A", "B"];
  var BT_TAKEN = ["Replay / study", "Taken live", "Missed live"];
  // The patterns from the journal notes, as tags so they can be counted.
  var BT_MISTAKES = ["Hesitated / fear", "Entered early", "Chased price", "No confirmation", "Against bias",
    "BE too early", "Closed too early", "Moved SL", "Wrong lot size", "Overtraded"];
  function normalizeBacktest(b){
    b = (b && typeof b === "object") ? b : {};
    var bias = (b.bias && typeof b.bias === "object") ? b.bias : {};
    var createdAt = num(b.createdAt); if(createdAt === null) createdAt = Date.now();
    var updatedAt = num(b.updatedAt);
    function bv(v){ return v === "Bullish" || v === "Bearish" ? v : ""; }
    return Object.assign(extraFields(b, BT_KEYS), {
      id: str(b.id) || makeId(),
      createdAt: createdAt,
      updatedAt: updatedAt === null ? createdAt : updatedAt,
      date: /^\d{4}-\d{2}-\d{2}$/.test(str(b.date)) ? str(b.date) : "",
      time: str(b.time).slice(0, 10),
      pair: str(b.pair) || "XAUUSD",
      direction: b.direction === "Sell" ? "Sell" : "Buy",
      session: SESSIONS.indexOf(b.session) === -1 ? "" : b.session,
      model: BT_MODELS.indexOf(b.model) === -1 ? "Other" : b.model,
      bias: { daily: bv(bias.daily), h4: bv(bias.h4), h1: bv(bias.h1), m15: bv(bias.m15) },
      confluences: Array.isArray(b.confluences) ? b.confluences.filter(function(c){ return BT_CONFLUENCES.indexOf(c) !== -1; }) : [],
      confirmation: BT_CONFIRMATIONS.indexOf(b.confirmation) === -1 ? "None" : b.confirmation,
      confirmationNote: str(b.confirmationNote),
      entry: num(b.entry), stopLoss: num(b.stopLoss), takeProfit: num(b.takeProfit),
      result: BT_RESULTS.indexOf(b.result) === -1 ? "Closed manually" : b.result,
      exit: num(b.exit), mfePips: num(b.mfePips),
      mistakes: str(b.mistakes), lessons: str(b.lessons), link: str(b.link),
      status: b.status === "Open" ? "Open" : "Closed",   // Open = still playing out; left out of the stats
      beAt: num(b.beAt),                                  // price where the stop would go to breakeven
      notes: str(b.notes),
      grade: BT_GRADES.indexOf(b.grade) === -1 ? "" : b.grade,
      taken: BT_TAKEN.indexOf(b.taken) === -1 ? "Replay / study" : b.taken,
      mistakeTags: Array.isArray(b.mistakeTags) ? b.mistakeTags.filter(function(m){ return BT_MISTAKES.indexOf(m) !== -1; }) : [],
      maePips: num(b.maePips),                            // how far it went against before the result
      orbOpen: ORB_OPENS.indexOf(b.orbOpen) === -1 ? "" : b.orbOpen,
      orbHigh: num(b.orbHigh), orbLow: num(b.orbLow),       // the 15M opening candle
      orbBreakTime: str(b.orbBreakTime).slice(0, 10),
      orbCandle: ORB_CANDLES.indexOf(b.orbCandle) === -1 ? "" : b.orbCandle,
      orbFvg: ORB_FVG.indexOf(b.orbFvg) === -1 ? "" : b.orbFvg,
      orbEntry: ORB_ENTRIES.indexOf(b.orbEntry) === -1 ? "" : b.orbEntry,
      orbRetest: ORB_RETESTS.indexOf(b.orbRetest) === -1 ? "" : b.orbRetest,
      orbRetestTime: str(b.orbRetestTime).slice(0, 10),
      orbStop: ORB_STOPS.indexOf(b.orbStop) === -1 ? "" : b.orbStop,
      orbNews: ORB_NEWS.indexOf(b.orbNews) === -1 ? "" : b.orbNews
    });
  }
  // Derived numbers for one backtest: stop and result in pips, R, planned R:R,
  // and how many bias timeframes agree with the direction.
  function backtestCalc(b, settings){
    var spec = pairSpec(settings, b.pair);
    var dir = b.direction === "Sell" ? -1 : 1;
    var stopPips = (b.entry !== null && b.stopLoss !== null) ? Math.abs(b.entry - b.stopLoss) / spec.pipSize : null;
    var isOpen = b.status === "Open";
    var exitPrice = isOpen ? null : b.exit !== null ? b.exit
      : b.result === "TP hit" ? b.takeProfit
      : b.result === "SL hit" ? b.stopLoss
      : b.result === "Breakeven" ? b.entry : null;
    var resultPips = (b.entry !== null && exitPrice !== null) ? (exitPrice - b.entry) * dir / spec.pipSize : null;
    var r = (resultPips !== null && stopPips) ? resultPips / stopPips : null;
    var plannedRR = (b.entry !== null && b.takeProfit !== null && stopPips) ? (b.takeProfit - b.entry) * dir / spec.pipSize / stopPips : null;
    var want = dir === 1 ? "Bullish" : "Bearish";
    var aligned = ["daily", "h4", "h1", "m15"].filter(function(k){ return b.bias[k] === want; }).length;
    var outcome = r === null ? "open" : r > 0.05 ? "win" : r < -0.05 ? "loss" : "be";
    // Breakeven trigger: how far in favour (pips and R) the stop goes to entry.
    var bePips = (b.entry !== null && b.beAt !== null) ? (b.beAt - b.entry) * dir / spec.pipSize : null;
    var beR = (bePips !== null && stopPips) ? bePips / stopPips : null;
    // "Managed R": the same trade run with your partials ladder (10% at
    // 20/40/60, 20% at 100, 10% at 150/200 pips) and the BE point; the rest
    // (40%) exits with the trade — at TP, at BE once BE was reached, at the
    // stop otherwise, or at the manual exit. Uses max pips in favour.
    var managedR = null;
    if(!isOpen && stopPips && r !== null){
      var mfe = b.mfePips !== null ? Math.max(0, b.mfePips) : Math.max(0, resultPips);
      var tpPips = b.result === "TP hit" && resultPips > 0 ? resultPips : null;
      var cap = tpPips !== null ? Math.min(mfe, tpPips) : mfe;
      var banked = 0, left = 1;
      PARTIAL_LADDER.forEach(function(lv){ if(lv.pct !== null && lv.pips <= cap){ banked += lv.pct * lv.pips; left -= lv.pct; } });
      var beHit = bePips !== null && bePips > 0 && mfe >= bePips;
      var restExit = b.result === "TP hit" ? resultPips :
        b.result === "SL hit" ? (beHit ? 0 : resultPips) :
        b.result === "Breakeven" ? 0 : resultPips;
      managedR = (banked + left * restExit) / stopPips;
    }
    // ORB: width of the 15M opening candle, its midpoint, and the stop as a
    // share of that width.
    var hasRange = b.orbHigh !== null && b.orbLow !== null && b.orbHigh > b.orbLow;
    var orbWidth = hasRange ? (b.orbHigh - b.orbLow) / spec.pipSize : null;
    var orbMid = hasRange ? (b.orbHigh + b.orbLow) / 2 : null;
    var orbStopShare = (orbWidth && stopPips !== null) ? stopPips / orbWidth : null;
    var dailyBias = !b.bias.daily ? "No daily bias set" : b.bias.daily === want ? "With daily bias" : "Against daily bias";
    return { stopPips: stopPips, resultPips: resultPips, r: r, plannedRR: plannedRR, aligned: aligned, outcome: outcome,
      isOpen: isOpen, bePips: bePips, beR: beR, managedR: managedR,
      orbWidth: orbWidth, orbMid: orbMid, orbStopShare: orbStopShare, dailyBias: dailyBias };
  }

  function normalizeSizing(v){
    v = (v && typeof v === "object") ? v : {};
    var out = Object.assign({}, SIZING_DEFAULTS);
    Object.keys(SIZING_DEFAULTS).forEach(function(k){
      var n = num(v[k]), lim = SIZING_LIMITS[k];
      if(n !== null && n >= lim[0] && n <= lim[1]) out[k] = n;
    });
    // One-time reset (16 Dec 2026): Premium, Thomas and Lina to 5% from the journal data review.
    if(!((num(v.v) || 0) >= 2)){ out.premium = 5; out.inst = 5; out.lina = 5; }
    out.v = SIZING_DEFAULTS.v;
    return out;
  }
  function sizingValid(key, n){
    var lim = SIZING_LIMITS[key];
    return !!lim && n !== null && n >= lim[0] && n <= lim[1];
  }

  // ---- deposits / withdrawals ledger ----
  // Dated money in or out of the account. Not trading P/L: they move the
  // balance but never count toward P/L, win rate or ROI. Saved entries are
  // locked; they can only be changed after an explicit unlock.
  var FLOW_KEYS = ["id", "account", "date", "type", "amount", "note", "createdAt"];
  function normalizeFlow(f){
    f = (f && typeof f === "object") ? f : {};
    var amount = num(f.amount);
    var createdAt = num(f.createdAt);
    return Object.assign(extraFields(f, FLOW_KEYS), {
      id: str(f.id) || makeId(),
      account: str(f.account),
      date: str(f.date),
      type: f.type === "withdrawal" ? "withdrawal" : "deposit",
      amount: amount !== null ? Math.abs(amount) : 0,
      note: str(f.note),
      createdAt: createdAt === null ? Date.now() : createdAt
    });
  }
  // Signed amount: deposits add, withdrawals take away.
  function flowAmount(f){ return f.type === "withdrawal" ? -f.amount : f.amount; }
  function sortedFlows(settings){
    return (settings.cashFlows || []).slice().sort(function(a, b){
      return a.date < b.date ? -1 : a.date > b.date ? 1 : a.createdAt - b.createdAt;
    });
  }

  // A list of stop distances: every value a number above 0, at least one.
  // Anything else is null (and the default list is kept).
  function stopList(v){
    if(!Array.isArray(v) || !v.length) return null;
    var out = v.map(num);
    return out.every(function(n){ return n !== null && n > 0; }) ? out : null;
  }

  function normalizeSettings(s){
    s = (s && typeof s === "object") ? s : {};
    var d = Object.assign(extraFields(s, SETTINGS_KEYS), defaultSettings());
    ["startingDeposit", "depositsWithdrawals", "riskOwnPremium", "riskGrindInst", "defaultStop", "maxDrawdown"].forEach(function(k){
      var n = num(s[k]);
      if(n !== null && settingValid(k, n)) d[k] = n;
    });
    ["splitStopsPremium", "splitStopsGrind"].forEach(function(k){
      var list = stopList(s[k]);
      if(list) d[k] = list;
    });
    d.sizing = normalizeSizing(s.sizing);
    d.cashFlows = Array.isArray(s.cashFlows) ? s.cashFlows.map(normalizeFlow).filter(function(f){ return f.date && f.amount > 0; }) : [];

    // Accounts. Settings from before accounts existed (a Johnson Journal
    // backup) had one deposit for the whole journal: that becomes AvaTrade,
    // with Kudo added empty.
    var accounts = Array.isArray(s.accounts) ? s.accounts.filter(function(a){ return a && typeof a === "object"; }).map(function(a){
      var dep = num(a.startingDeposit), adj = num(a.adjustment), com = num(a.commission);
      return { id: str(a.id) || makeId(), name: str(a.name).trim() || "Account",
        startingDeposit: dep === null ? 0 : dep, adjustment: adj === null ? 0 : adj,
        // Broker commission in $ per 1 lot, open + close together (MTrading M.Pro: 4). Taken off each closed trade's P/L.
        commission: com === null || com < 0 ? 0 : com };
    }) : [];
    if(!accounts.length){
      accounts = DEFAULT_ACCOUNTS.map(function(a){ return Object.assign({}, a); });
      accounts[0].startingDeposit = d.startingDeposit;
      accounts[0].adjustment = d.depositsWithdrawals;
    }
    // One-time (22 Dec 2026): MTrading charges $4 a lot round trip (checked against MT5); it was left at 0.
    if(s.fixMtComm !== true) accounts.forEach(function(a){ if(/mtrading/i.test(a.name) && !a.commission) a.commission = 4; });
    d.fixMtComm = true;
    d.accounts = accounts;
    var accIds = accounts.map(function(a){ return a.id; });
    d.cashFlows.forEach(function(f){ if(accIds.indexOf(f.account) === -1) f.account = accIds[0]; });
    // The journal-wide deposit = every account together (what "All accounts" shows).
    d.startingDeposit = round2(sum(accounts.map(function(a){ return a.startingDeposit; })));
    d.depositsWithdrawals = round2(sum(accounts.map(function(a){ return a.adjustment; })));

    d.backtests = Array.isArray(s.backtests) ? s.backtests.map(normalizeBacktest) : [];
    d.btStories = Array.isArray(s.btStories) ? s.btStories.map(normalizeStory).filter(function(x){ return x.story; }) : [];
    d.btSessions = Array.isArray(s.btSessions) ? sbMergeDays(s.btSessions.map(normalizeSB)) : [];
    d.preCheck = normalizePreCheck(s.preCheck);
    d.reviewRules = normalizeReviewRules(s.reviewRules);
    d.dayReviews = normalizeDayReviews(s.dayReviews);
    d.smcLog = normalizeSmcLog(s.smcLog);
    d.orbLog = normalizeOrbLog(s.orbLog);
    // One-time fix (16 Dec 2026): ORB entries are taken on the 5M body close; earlier ones were logged as 1M
    // at the 1M candle before the close (e.g. 15:49). Move them to 5M at the close time (15:50). Prices unchanged.
    if(!(Number(s.orbTfV) >= 1)){
      d.orbLog.forEach(function(x){ x.entries.forEach(function(e){
        if(e.tf !== "1M") return;
        e.tf = "5M";
        var m = /^(\d{2}):(\d{2})$/.exec(e.time || "");
        if(m && +m[2] % 5 === 4){ var t = (+m[1] * 60 + +m[2] + 1) % 1440; e.time = (t < 600 ? "0" : "") + Math.floor(t / 60) + ":" + (t % 60 < 10 ? "0" : "") + (t % 60); }
      }); });
    }
    d.orbTfV = 1;
    d.orbRBasis = s.orbRBasis === "sl" ? "sl" : "100";
    d.orbIdeas = normalizeOrbIdeas(s.orbIdeas);
    d.orbRules = normalizeOrbRules(s.orbRules);
    d.emaLog = normalizeEmaLog(s.emaLog);
    d.sysLog = normalizeSysLog(s.sysLog);
    d.sysDays = normalizeSysDays(s.sysDays);
    d.btFill = Number(s.btFill) || 0;
    d.botTrades = normalizeBotTrades(s.botTrades);
    d.sysStatus = normalizeSysStatus(s.sysStatus);
    d.msGrowth = Math.min(200, Math.max(1, Number(s.msGrowth) || 40));
    d.propAccounts = normalizePropAccounts(s.propAccounts);
    d.propPayouts = normalizePropPayouts(s.propPayouts);
    d.propPlan = normalizePropPlan(s.propPlan);
    d.propBudget = Math.max(0, Number(s.propBudget) || 0);          // one-time backtest fills already merged (bt-fill-N.json)
    var sh = (s.sysHealth && typeof s.sysHealth === "object") ? s.sysHealth : {};
    d.sysHealth = { scope: sh.scope === "all" ? "all" : "real",
      checked: (Array.isArray(sh.checked) ? sh.checked : []).filter(function(c){ return c && /^\d{4}-\d{2}-\d{2}$/.test(c.date || ""); }).slice(-60)
        .map(function(c){ return { date: c.date, verdict: ["Continue", "Caution", "Pause"].indexOf(c.verdict) >= 0 ? c.verdict : "", note: String(c.note || "").slice(0, 500) }; }) };
    d.tabsV = TABS_V;
    d.hiddenTabs = Array.isArray(s.hiddenTabs) && (Number(s.tabsV) || 0) >= TABS_V ? s.hiddenTabs.filter(function(x){ return HIDEABLE_TABS.some(function(t){ return t[0] === x; }); }) : HIDE_TABS_DEFAULT.slice();
    d.orbShow = Array.isArray(s.orbShow) ? s.orbShow.filter(function(x){ return ["Asia", "London", "NY", "NYPM"].indexOf(x) >= 0; }) : null;
    // One-time (16 Dec 2026): NY PM added to the ORB Tester and switched on for testing.
    if(d.orbShow && !(Number(s.orbShowV) >= 2) && d.orbShow.indexOf("NYPM") < 0) d.orbShow.push("NYPM");
    // One-time (17 Dec 2026): only London and New York for now; Asia and NY PM can be switched back on.
    if(!(Number(s.orbShowV) >= 3)) d.orbShow = ["London", "NY"];
    d.orbShowV = 3;
    if(d.orbShow && !d.orbShow.length) d.orbShow = null;
    d.emaNotes = str(s.emaNotes).slice(0, 20000);
    d.emaCfg = s.emaCfg ? normalizeEmaCfg(s.emaCfg) : null;
    var book = normalizeBook(s.psychology);
    if(book) d.psychology = book;
    d.psychReadAt = /^\d{4}-\d{2}-\d{2}$/.test(str(s.psychReadAt)) ? str(s.psychReadAt) : "";
    if(Array.isArray(s.pairs)){
      var pairs = s.pairs.map(function(p){
        p = p || {};
        var size = num(p.pipSize), usd = num(p.usdPerPip);
        return Object.assign(extraFields(p, ["pair", "pipSize", "usdPerPip"]), {
          pair: str(p.pair).trim(),
          pipSize: size !== null && size > 0 ? size : FALLBACK_PIP_SIZE,
          usdPerPip: usd !== null && usd > 0 ? usd : FALLBACK_USD_PER_PIP
        });
      }).filter(function(p){ return p.pair !== ""; });
      if(pairs.length) d.pairs = pairs;
    }
    return d;
  }

  // Cleans the fields in the trade model and keeps any other stored field
  // exactly as it is (mfePrice from before MFE was dropped, overDailyLimit,
  // status). Anything derived (pips, P/L, idea, balance) is recalculated on
  // render and never stored.
  var TRADE_KEYS = ["id", "createdAt", "updatedAt", "date", "session", "pair", "direction", "source", "account", "bias",
    "confirmation", "entry", "stopLoss", "closes", "lesson", "newIdea", "grade", "rr", "time", "system"];
  var GRADES = ["A+", "A", "B", "C"];
  var STATUSES = ["Open", "Closed"];

  function normalizeTrade(t){
    t = (t && typeof t === "object") ? t : {};
    var bias = (t.bias && typeof t.bias === "object") ? t.bias : {};
    var createdAt = num(t.createdAt);
    if(createdAt === null) createdAt = Date.now();
    var updatedAt = num(t.updatedAt);
    return Object.assign(extraFields(t, TRADE_KEYS), {
      id: str(t.id) || makeId(),
      createdAt: createdAt,
      updatedAt: updatedAt === null ? createdAt : updatedAt,
      date: str(t.date),
      session: str(t.session),
      pair: str(t.pair),
      direction: t.direction === "Sell" ? "Sell" : "Buy",
      // system trades are Own Trades with a system tag (the first ones were sent as source "Systems")
      source: str(t.source) === "Systems" ? "Own Trade" : (RENAMED_SOURCES[str(t.source)] || str(t.source)),
      system: str(t.system) || (str(t.source) === "Systems" ? str(t.confirmation).split(" · ")[0] : ""),
      account: str(t.account),
      bias: Object.assign(extraFields(bias, ["daily", "h4", "h1", "m15"]), {
        daily: str(bias.daily),
        h4: str(bias.h4),
        h1: str(bias.h1),
        m15: str(bias.m15)
      }),
      confirmation: str(t.confirmation),
      entry: num(t.entry),
      stopLoss: num(t.stopLoss),
      closeDate: /^\d{4}-\d{2}-\d{2}$/.test(String(t.closeDate || "")) && String(t.closeDate) > str(t.date) ? String(t.closeDate) : "",
      closes: (Array.isArray(t.closes) ? t.closes : []).map(function(c){
        c = c || {};
        return Object.assign(extraFields(c, ["type", "price", "lots"]), { type: str(c.type), price: num(c.price), lots: num(c.lots) });
      }),
      lesson: str(t.lesson),
      newIdea: t.newIdea === true,  // ticked: this trade starts a new idea even if it sits close to the last one
      grade: GRADES.indexOf(t.grade) === -1 ? "" : t.grade,  // own trades: setup quality A+ / A / B
      rr: num(t.rr) > 0 ? num(t.rr) : null,                  // own & brother: planned reward-to-risk (3 = 1:3)
      time: /^\d{2}:\d{2}$/.test(str(t.time)) ? str(t.time) : ""   // entry time (your clock), sets the session
    });
  }

  // ---------- pure calculations ----------
  // Digits after the point in a number as written: 0.1 -> 1, 0.0001 -> 4.
  function decimalsOf(n){
    var parts = String(n).split("e-");
    var dot = parts[0].indexOf(".");
    var digits = dot === -1 ? 0 : parts[0].length - dot - 1;
    return digits + (parts[1] ? parseInt(parts[1], 10) : 0);
  }

  // Prices show one decimal more than the pip size: 2 for XAUUSD (0.1),
  // 5 for EURUSD (0.0001).
  function specFor(pipSize, usdPerPip){
    return { pipSize: pipSize, usdPerPip: usdPerPip, priceDp: decimalsOf(pipSize) + 1 };
  }

  function pairSpec(settings, pair){
    var list = (settings && Array.isArray(settings.pairs)) ? settings.pairs : [];
    for(var i = 0; i < list.length; i++){
      if(list[i] && list[i].pair === pair){
        var size = num(list[i].pipSize), usd = num(list[i].usdPerPip);
        return specFor(
          size !== null && size > 0 ? size : FALLBACK_PIP_SIZE,
          usd !== null && usd > 0 ? usd : FALLBACK_USD_PER_PIP
        );
      }
    }
    return specFor(FALLBACK_PIP_SIZE, FALLBACK_USD_PER_PIP);
  }

  function dirSign(direction){ return direction === "Buy" ? 1 : -1; }

  // pips(price) = (price − entry) / pipSize × dir. Null if either price is missing.
  function pips(direction, entry, price, pipSize){
    entry = num(entry); price = num(price);
    if(entry === null || price === null) return null;
    return clean((price - entry) / pipSize * dirSign(direction));
  }

  function closePL(pipCount, lots, usdPerPip){
    lots = num(lots);
    if(pipCount === null || lots === null) return null;
    return pipCount * lots * usdPerPip;
  }

  // Everything derivable from one trade on its own.
  function tradeCalc(t, settings){
    var spec = pairSpec(settings, t.pair);
    var sum = 0, lots = 0;
    var closes = (t.closes || []).map(function(c){
      var p = pips(t.direction, t.entry, c.price, spec.pipSize);
      var pl = closePL(p, c.lots, spec.usdPerPip);
      if(pl !== null) sum += pl;
      lots += num(c.lots) || 0;
      return { type: c.type, price: c.price, lots: c.lots, pips: p, pl: pl === null ? null : round2(pl) };
    });
    // Trades saved before the Open/Closed status existed have none: they are
    // Open until they have a close, as before.
    var isOpen = t.status === "Open" || closes.length === 0;
    var slPips = pips(t.direction, t.entry, t.stopLoss, spec.pipSize);
    // Commission: the account's $ per lot (round trip) × the lots closed. 0 on accounts without one (e.g. AvaTrade).
    var acc = accountById(settings, accountIdOf(t, settings));
    var fee = acc && acc.commission ? round2(acc.commission * (clean(lots) || 0)) : 0;
    return {
      spec: spec,
      isOpen: isOpen,
      closes: closes,
      lots: clean(lots),
      commission: fee,
      // netUsd = the broker's own net $ for the whole trade (bot imports): used as-is so the balance matches MT5
      grossPl: isOpen ? null : (typeof t.netUsd === "number" && isFinite(t.netUsd) ? round2(t.netUsd + fee) : round2(sum)),
      pl: isOpen ? null : (typeof t.netUsd === "number" && isFinite(t.netUsd) ? round2(t.netUsd) : round2(sum - fee)),
      slPips: slPips,
      stopDistance: slPips === null ? null : Math.abs(slPips)
    };
  }

  // ---------- accounts ----------
  // A trade with no account (logged before accounts existed, or from a
  // Johnson Journal backup) or on a removed account belongs to the first.
  function accountIdOf(t, settings){
    var list = settings.accounts || [];
    for(var i = 0; i < list.length; i++) if(list[i].id === t.account) return t.account;
    return list.length ? list[0].id : "";
  }
  function accountById(settings, id){
    return (settings.accounts || []).filter(function(a){ return a.id === id; })[0] || null;
  }
  // Settings narrowed to one account ("" = all accounts added together):
  // its starting money and its deposits/withdrawals. The rest is shared.
  function viewSettings(settings, accountId){
    var list = (settings.accounts || []).filter(function(a){ return !accountId || a.id === accountId; });
    return Object.assign({}, settings, {
      startingDeposit: round2(sum(list.map(function(a){ return a.startingDeposit; }))),
      depositsWithdrawals: round2(sum(list.map(function(a){ return a.adjustment; }))),
      cashFlows: (settings.cashFlows || []).filter(function(f){ return !accountId || f.account === accountId; })
    });
  }
  function viewTrades(trades, settings, accountId){
    return accountId ? trades.filter(function(t){ return accountIdOf(t, settings) === accountId; }) : trades;
  }

  function sortChronological(trades){
    return trades.slice().sort(function(a, b){
      if(a.date !== b.date) return a.date < b.date ? -1 : 1;
      if(a.createdAt !== b.createdAt) return (a.createdAt || 0) - (b.createdAt || 0);
      return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
    });
  }

  // The gap is compared in price units (80 × 0.1 is exactly 8), so gold
  // groups exactly as it did with the old fixed gap of 8.
  function sameIdea(prev, t, settings){
    if(!prev || t.newIdea) return false;
    var a = num(prev.entry), b = num(t.entry);
    if(a === null || b === null) return false;
    return prev.date === t.date &&
      prev.pair === t.pair &&
      prev.direction === t.direction &&
      prev.source === t.source &&
      accountIdOf(prev, settings) === accountIdOf(t, settings) &&
      (Math.abs(b - a) < IDEA_ENTRY_GAP_PIPS * pairSpec(settings, t.pair).pipSize || sameStop(prev, t));
  }
  // Legs of one signal share its stop, even when the ladder spreads the
  // entries wider than the gap (e.g. Aaron's sells from 3704 up to 3723,
  // all with SL 3726). A stop parked at the trade's own entry (BE) doesn't count.
  function sameStop(prev, t){
    var sa = num(prev.stopLoss), sb = num(t.stopLoss);
    return sa !== null && sb !== null && sa === sb && sa !== num(prev.entry) && sb !== num(t.entry);
  }

  // The plan stop distance for a source, in pips from the idea's WORST entry:
  // Grind Room / Institutional use the Grind ladder's first stop (120),
  // Premium the Premium ladder's (100), Own Trade the default stop (100).
  // Grind Room 120 (Aaron), IT the IT stop setting (max 100), Premium and
  // Own Trade 100.
  function planStopPips(source, settings){
    var sz = settings.sizing || SIZING_DEFAULTS;
    if(source === "Aaron") return GRIND_SIGNAL_STOP;
    if(source === "Premium" || source === "Thomas") return SIGNAL_STOP;
    if(source === "Lina") return sz.linaStop || 100;
    return OWN_PREM_STOP;
  }

  // The other legs of the idea a draft trade would belong to, found with the
  // same grouping the journal uses. editing = the stored trade being edited
  // (left out, its createdAt keeps the draft in its place), or null.
  function ideaLegsFor(draft, trades, settings, editing){
    if(!draft.date || !draft.pair || !draft.direction || !draft.source || draft.entry === null) return [];
    var probe = Object.assign({}, draft, {
      id: "__probe__", closes: [], status: "Open",
      createdAt: editing ? editing.createdAt : Date.now()
    });
    var list = trades.filter(function(t){ return !editing || t.id !== editing.id; }).concat([probe]);
    var d = derive(list, settings);
    var idea = d.ideaById[d.byId[probe.id].idea];
    return idea.tradeIds
      .filter(function(id){ return id !== probe.id; })
      .map(function(id){ return d.byId[id].trade; });
  }

  // One stop for the whole basket. A leg that already has a real stop (not
  // one parked at its own entry for breakeven) sets it for the idea, as long
  // as this entry stays within the plan distance of it; otherwise (a new
  // worst entry) it is the plan stop from the worst entry of the idea.
  function planStop(draft, legs, settings){
    var sign = dirSign(draft.direction);
    var spec = pairSpec(settings, draft.pair);
    var pipCount = planStopPips(draft.source, settings);
    for(var i = legs.length - 1; i >= 0; i--){
      var s = num(legs[i].stopLoss), e = num(legs[i].entry);
      if(s === null || e === null || s === e) continue;
      var dist = (draft.entry - s) * sign / spec.pipSize;
      if(dist > 0 && dist <= pipCount + 1e-6) return { price: s, fromLeg: true };
      break;
    }
    var entries = legs.map(function(l){ return num(l.entry); })
      .concat([draft.entry])
      .filter(function(v){ return v !== null; });
    var worst = sign > 0 ? Math.max.apply(null, entries) : Math.min.apply(null, entries);
    return {
      price: Number((worst - sign * pipCount * spec.pipSize).toFixed(spec.priceDp)),
      fromLeg: false, worst: worst, pips: pipCount
    };
  }

  // lots(risk, stop) = balance × risk / (stop × usdPerPip), rounded DOWN to 0.01.
  function lotsFor(balance, riskPct, stopPips, usdPerPip){
    var x = balance * (riskPct / 100) / (stopPips * usdPerPip);
    if(!isFinite(x) || x <= 0) return 0;
    return Math.floor(x * 100 + 1e-9) / 100;
  }

  function riskDollars(lots, stopPips, usdPerPip){
    return round2(lots * stopPips * usdPerPip);
  }

  // The risk % of a whole idea for a source, from the sizing settings.
  function riskPctForSource(source, settings, balance){
    var sz = (settings && settings.sizing) || SIZING_DEFAULTS;
    if(source === "Own Trade" || source === "Systems") return sz.own;
    if(source === "Brother") return sz.brother;
    if(source === "Premium") return sz.premium;
    if(source === "Aaron") return sz.grindSignal;
    if(source === "Thomas") return sz.inst;
    if(source === "Lina") return sz.lina;
    return null;
  }

  // One lot size for every leg so that all legs stopped out together lose
  // the idea's risk: lots = balance × risk / (sum of leg stops × $/pip),
  // rounded DOWN to 0.01. stops[i] = pips from leg i's entry to the stop,
  // offsets[i] = pips from the first entry toward the stop.
  function layerPlan(stops, offsets, balance, riskPct, usdPerPip, nearest){
    var total = sum(stops);
    var lots = lotsFor(balance, riskPct, total, usdPerPip);
    if(nearest){
      // round to the NEAREST 0.01 (5 small legs would otherwise lose up to
      // half the risk to rounding down); the table shows the real risk %.
      var x = balance * (riskPct / 100) / (total * usdPerPip);
      lots = isFinite(x) && x > 0 ? Math.round(x * 100) / 100 : 0;
    }
    var risk = riskDollars(lots, total, usdPerPip);
    return {
      legs: stops.map(function(st, i){
        return { n: i + 1, offset: offsets[i], stop: st, lots: lots, risk: riskDollars(lots, st, usdPerPip) };
      }),
      lots: lots,
      totalLots: round2(lots * stops.length),
      totalStop: total,
      risk: risk,
      riskPct: balance > 0 ? risk / balance : null,
      tooSmall: lots < 0.01
    };
  }

  // Partials for Own Trade and Premium: TP distances from the FIRST entry
  // (deeper entries are further in profit at the same price). 10% of each
  // entry at TP1–TP3, 20% at TP4, the rest (50%) is managed by hand toward
  // TP5/TP6 10% each; the last 30% is the runner, managed by hand.
  // Closes round to 0.01 (at least 0.01 while lots remain).
  var PARTIAL_LADDER = [
    { tp: "TP1", pips: 20, pct: 0.10 },
    { tp: "TP2", pips: 40, pct: 0.10 },
    { tp: "TP3", pips: 60, pct: 0.10 },
    { tp: "TP4", pips: 100, pct: 0.20 },
    { tp: "TP5", pips: 150, pct: 0.10 },
    { tp: "TP6", pips: 200, pct: 0.10 },
    { tp: "Runner", pips: null, pct: null }
  ];
  function partialPlan(plan, usdPerPip){
    var lots = plan.lots, left = lots, banked = 0;
    var offsets = plan.legs.map(function(l){ return l.offset; });
    function pipsAll(p){ return sum(offsets.map(function(o){ return p + o; })); }
    return PARTIAL_LADDER.map(function(lv){
      if(lv.pct === null){
        // Runner: what's left on every entry, valued at this level.
        return { tp: lv.tp, pips: lv.pips, manage: true, close: round2(left), total: round2(left * offsets.length),
          value: lv.pips === null ? null : round2(left * pipsAll(lv.pips) * usdPerPip), banked: round2(banked) };
      }
      var c = Math.round(lots * lv.pct * 100) / 100;
      if(c < 0.01 && left >= 0.01) c = 0.01;
      c = Math.min(round2(c), round2(left));
      left = round2(left - c);
      var got = round2(c * pipsAll(lv.pips) * usdPerPip);
      banked = round2(banked + got);
      return { tp: lv.tp, pips: lv.pips, manage: false, close: c, total: round2(c * offsets.length), value: got, banked: banked, left: left };
    });
  }


  // ---- sizing balance + own-trade daily stop ----
  // Fixed risk on the current balance (the loss protocol was removed on
  // 18 Nov). One rule stays: a full stop-loss on an own trade = no more own
  // trades that day (signals still allowed).
  function lossProtocol(derived, today){
    var ownStopDay = {};
    derived.ideas.forEach(function(idea){
      if(idea.closedCount < idea.tradeIds.length) return;
      if(idea.source === "Own Trade" && idea.hitSL && idea.pl < 0) ownStopDay[idea.date] = true;
    });
    return { state: "normal", sizingBalance: derived.account.balance, riskMult: 1, ownDoneToday: !!ownStopDay[today] };
  }

  // Every plan of the Position Sizing tab for a balance.
  function sizingPlans(balance, settings, usdPerPip, riskMult){
    var sz = Object.assign({}, settings.sizing || SIZING_DEFAULTS);
    if(riskMult && riskMult !== 1){
      SIZING_RISK_KEYS.forEach(function(k){ sz[k] = round2(sz[k] * riskMult); });
    }
    var L = sz.layer;
    function single(stop, risk){ return layerPlan([stop], [0], balance, risk, usdPerPip); }
    function three(stop, risk){
      return layerPlan([stop, stop - L, stop - 2 * L], [0, L, 2 * L], balance, risk, usdPerPip);
    }
    function ladder(stop, legs, risk){
      var st = [], off = [];
      for(var i = 0; i < legs; i++){ st.push(stop - i * GRIND_LAYER); off.push(i * GRIND_LAYER); }
      return layerPlan(st, off, balance, risk, usdPerPip);
    }
    function together(stop, tps, risk){
      var st = tps.map(function(){ return stop; }), off = tps.map(function(){ return 0; });
      var pl = layerPlan(st, off, balance, risk, usdPerPip, true);
      pl.legs.forEach(function(l, i){ l.tp = tps[i]; l.together = true; });
      return pl;
    }
    var linaStop = sz.linaStop || 100;
    return {
      own: { risk: sz.own, single: single(OWN_PREM_STOP, sz.own), three: three(OWN_PREM_STOP, sz.own) },
      brother: { risk: sz.brother, single: single(OWN_PREM_STOP, sz.brother), three: three(OWN_PREM_STOP, sz.brother) },
      premium: { risk: sz.premium, stop: SIGNAL_STOP, single: single(SIGNAL_STOP, sz.premium), three: three(SIGNAL_STOP, sz.premium) },
      grindLive: { risk: sz.grindLive, stop: sz.grindLiveStop, plan: ladder(sz.grindLiveStop, GRIND_LIVE_LEGS, sz.grindLive) },
      grindSignal: { risk: sz.grindSignal, stop: GRIND_SIGNAL_STOP, plan: together(GRIND_SIGNAL_STOP, GRIND_SIGNAL_TPS, sz.grindSignal) },
      lina: { risk: sz.lina, stop: linaStop, single: single(linaStop, sz.lina), three: three(linaStop, sz.lina) },
      inst: { risk: sz.inst, stop: SIGNAL_STOP, single: single(SIGNAL_STOP, sz.inst), three: three(SIGNAL_STOP, sz.inst) }
    };
  }

  // A typed risk % for a source: null if not above 0, capped at the max.
  function clampRisk(source, pct){
    pct = num(pct);
    if(pct === null || !(pct > 0) || !SOURCE_RISK[source]) return null;
    return Math.min(pct, SOURCE_RISK[source].max);
  }

  // One pass over the whole journal: trade numbers, ideas, running balance
  // and the account position. Every view reads from this.
  // The day a trade's P/L counts on (daily / weekly / monthly P/L, the Trade Log's day headers): the day it
  // closed, like MT5's history, when that was after the entry day; otherwise the entry day.
  function plDateOf(t){ return t && t.closeDate && t.closeDate > t.date ? t.closeDate : (t ? t.date : ""); }
  function derive(trades, settings){
    var base = settings.startingDeposit + settings.depositsWithdrawals;
    var rows = [], byId = {}, ideas = [], ideaById = {};
    var cumulative = 0, peak = round2(base), maxIdea = 0;
    // The last trade (and its idea) per account: legs of one idea are on one
    // account, even when another account's trade comes in between.
    var prevBy = {}, prevIdeaBy = {};
    // Deposits/withdrawals count from the start of their date. They move the
    // balance and the peak by the same amount, so a withdrawal never shows
    // up as drawdown and a deposit never as profit.
    var flows = sortedFlows(settings), fi = 0, netFlows = 0, deposited = base;
    function applyFlowsUpTo(date){
      while(fi < flows.length && (date === null || flows[fi].date <= date)){
        var amt = flowAmount(flows[fi]);
        netFlows = round2(netFlows + amt);
        if(amt > 0) deposited = round2(deposited + amt);
        peak = round2(Math.max(peak + amt, base + netFlows + cumulative));
        fi++;
      }
    }

    sortChronological(trades).forEach(function(t, i){
      applyFlowsUpTo(t.date);
      var calc = tradeCalc(t, settings);
      var acc = accountIdOf(t, settings);
      var ideaNo = sameIdea(prevBy[acc], t, settings) ? prevIdeaBy[acc] : maxIdea + 1;
      if(ideaNo > maxIdea) maxIdea = ideaNo;

      var idea = ideaById[ideaNo];
      if(!idea){
        // Every trade in an idea shares its date, pair, direction and source.
        idea = ideaById[ideaNo] = { id: ideaNo, date: t.date, source: t.source, account: acc, tradeIds: [], closedCount: 0, pl: 0,
          balanceBefore: round2(base + netFlows + cumulative), hitSL: false, allBE: true };
        ideas.push(idea);
      }
      idea.tradeIds.push(t.id);
      if(!loggedBE(t)) idea.allBE = false;

      var balanceAfter = null;
      if(calc.pl !== null){
        cumulative = round2(cumulative + calc.pl);
        balanceAfter = round2(base + netFlows + cumulative);
        if(balanceAfter > peak) peak = balanceAfter;
        idea.closedCount++;
        idea.pl = round2(idea.pl + calc.pl);
        if((t.closes || []).some(function(c){ return c.type === "SL"; })) idea.hitSL = true;
      }

      var row = { n: i + 1, trade: t, calc: calc, idea: ideaNo, balanceAfter: balanceAfter, account: acc };
      rows.push(row);
      byId[t.id] = row;
      prevBy[acc] = t;
      prevIdeaBy[acc] = ideaNo;
    });

    applyFlowsUpTo(null);
    var balance = round2(base + netFlows + cumulative);
    var stopLine = round2(peak * (1 - settings.maxDrawdown / 100));

    return {
      rows: rows,          // chronological
      flows: flows,        // the ledger, oldest first (period returns by close day need it)
      byId: byId,
      ideas: ideas,
      ideaById: ideaById,
      account: {
        base: round2(base),
        netFlows: netFlows,           // deposits minus withdrawals from the ledger
        deposited: deposited,         // starting deposit + every ledger deposit
        closedPL: cumulative,
        balance: balance,
        peak: peak,
        drawdownPct: peak > 0 ? clean((peak - balance) / peak * 100) : 0,
        stopLine: stopLine,
        stopped: balance <= stopLine
      }
    };
  }

  // Every close on the trade is typed BE.
  function loggedBE(t){
    return !!(t && t.closes && t.closes.length && t.closes.every(function(c){ return c.type === "BE"; }));
  }

  // ---------- dashboard stats ----------
  function sum(list){ return list.reduce(function(s, v){ return s + v; }, 0); }
  function mean(list){ return list.length ? sum(list) / list.length : null; }

  // Win/loss summary of a list of P/L values — used for trades and for ideas.
  // Anything that can't be computed (no wins, no losses) is null, never NaN.
  // Items are P/L numbers or { pl, allBE } (see ideaResult for the BE rule).
  function winLossStats(items){
    var pls = items.map(function(x){ return x !== null && typeof x === "object" ? x.pl : x; });
    var wins = items.filter(function(x){ return ideaResult(x) === "W"; }).map(function(x){ return typeof x === "object" ? x.pl : x; });
    var losses = items.filter(function(x){ return ideaResult(x) === "L"; }).map(function(x){ return typeof x === "object" ? x.pl : x; });
    var avgWin = mean(wins), avgLoss = mean(losses);
    var ratio = (avgWin !== null && avgLoss !== null) ? avgWin / Math.abs(avgLoss) : null;
    return {
      count: pls.length,
      wins: wins.length,
      losses: losses.length,
      be: pls.length - wins.length - losses.length,
      // Breakeven ideas cost nothing, so they are left out: wins ÷ (wins + losses).
      winRate: (wins.length + losses.length) ? wins.length / (wins.length + losses.length) : null,
      avgWin: avgWin,
      avgLoss: avgLoss,
      biggestWin: wins.length ? Math.max.apply(null, wins) : null,
      biggestLoss: losses.length ? Math.min.apply(null, losses) : null,
      ratio: ratio,
      breakevenWinRate: ratio === null ? null : 1 / (1 + ratio)
    };
  }

  var MIN_IDEAS_FOR_VERDICT = 30;

  // An idea is judged only once every trade in it is closed.
  function ideaClosed(i){ return i.closedCount === i.tradeIds.length; }

  // Core stats are by idea: an idea's P/L is the sum of its trades (Win > 0,
  // Loss < 0, BE = 0). Net P/L and balance stay the total of every closed
  // trade, so they match the trade numbers exactly; closed trades in
  // still-open ideas are reported separately.
  function dashboardStats(derived){
    var closed = derived.rows.filter(function(r){ return r.calc.pl !== null; });
    var pls = closed.map(function(r){ return r.calc.pl; });

    function group(names, key){
      return names.map(function(name){
        var list = closed.filter(function(r){ return r.trade[key] === name; })
                         .map(function(r){ return r.calc.pl; });
        return { name: name, trades: list.length, net: round2(sum(list)), avg: mean(list) };
      });
    }

    var closedIdeas = derived.ideas.filter(ideaClosed);
    var openIdeas = derived.ideas.filter(function(i){ return !ideaClosed(i); });

    var core = winLossStats(closedIdeas);
    core.closedTrades = pls.length;
    core.net = round2(sum(pls));
    core.balance = derived.account.balance;
    core.openIdeas = openIdeas.length;
    core.openIdeasPL = round2(sum(openIdeas.map(function(i){ return i.pl; })));
    core.openIdeasClosedTrades = sum(openIdeas.map(function(i){ return i.closedCount; }));
    core.verdict = core.count < MIN_IDEAS_FOR_VERDICT ? "Too few ideas — keep logging" :
      (core.net > 0 ? "Profitable so far" : "Losing so far");

    // Per source, over the same closed ideas: net is the sum of those ideas'
    // P/L, avg is per idea. Wins/losses/BE use the same rule as the
    // Milestones streaks (an idea within $1 of zero is breakeven), and the
    // win rate leaves breakeven ideas out: wins / (wins + losses).
    var bySource = ALL_SOURCES.filter(function(name){
      return SOURCES.indexOf(name) !== -1 || closedIdeas.some(function(i){ return i.source === name; });
    }).map(function(name){
      var its = closedIdeas.filter(function(i){ return i.source === name; });
      var list = its.map(function(i){ return i.pl; });
      var wins = its.filter(function(v){ return ideaResult(v) === "W"; }).length;
      var losses = its.filter(function(v){ return ideaResult(v) === "L"; }).length;
      return { name: name, ideas: list.length, wins: wins, losses: losses, be: list.length - wins - losses,
        winRate: (wins + losses) ? wins / (wins + losses) : null,
        net: round2(sum(list)), avg: mean(list) };
    });

    // Own trades by setup grade (an idea's grade = the first graded leg).
    var ownIdeas = closedIdeas.filter(function(i){ return i.source === "Own Trade"; });
    function ideaGrade(i){
      for(var k = 0; k < i.tradeIds.length; k++){ var r = derived.byId[i.tradeIds[k]]; if(r && r.trade.grade) return r.trade.grade; }
      return "Not graded";
    }
    var byGrade = GRADES.concat(["Not graded"]).map(function(name){
      var its = ownIdeas.filter(function(i){ return ideaGrade(i) === name; });
      var list = its.map(function(i){ return i.pl; });
      var wins = its.filter(function(v){ return ideaResult(v) === "W"; }).length;
      var losses = its.filter(function(v){ return ideaResult(v) === "L"; }).length;
      return { name: name, ideas: list.length, wins: wins, losses: losses, be: list.length - wins - losses,
        winRate: (wins + losses) ? wins / (wins + losses) : null, net: round2(sum(list)), avg: mean(list) };
    });

    // Point 0 is the balance before any trade; then one point per closed trade.
    var equity = [{ n: 0, balance: derived.account.base }].concat(closed.map(function(r, i){
      return { n: i + 1, balance: r.balanceAfter };
    }));

    return {
      core: core,
      bySession: group(SESSIONS, "session"),
      bySource: bySource,
      byGrade: byGrade,
      equity: equity
    };
  }

  // ---------- position sizing ----------
  var SIZING_STOPS = [30, 50, 70, 100];
  var LADDER_FROM = 3, LADDER_TO = 10;   // tenths of a lot: 0.3 → 1.0

  // Lots + the dollars actually at risk for those (rounded-down) lots.
  // Null when the risk % or the stop isn't a positive number.
  function sizeFor(balance, riskPct, stopPips, usdPerPip){
    if(!(riskPct > 0) || !(stopPips > 0)) return null;
    var lots = lotsFor(balance, riskPct, stopPips, usdPerPip);
    return { lots: lots, risk: riskDollars(lots, stopPips, usdPerPip) };
  }

  // Sizes are worked out for the first pair in the Settings list, at the
  // risk % picked in the sizer (riskPct).
  function sizingStats(derived, settings, riskPct){
    var pair = settings.pairs.length ? settings.pairs[0].pair : "";
    var usd = pairSpec(settings, pair).usdPerPip;
    var balance = derived.account.balance;
    var stop = settings.defaultStop;

    var ladder = [];
    for(var i = LADDER_FROM; i <= LADDER_TO; i++){
      var lots = i / 10;
      var risk = stop > 0 ? round2(lots * stop * usd) : null;
      var needed = (risk !== null && riskPct > 0) ? round2(risk / (riskPct / 100)) : null;
      ladder.push({
        lots: lots,
        risk: risk,
        needed: needed,
        unlocked: needed !== null && balance >= needed,
        shortfall: needed === null ? null : round2(needed - balance)
      });
    }

    return {
      pair: pair,
      usdPerPip: usd,
      stop: stop,
      size: sizeFor(balance, riskPct, stop, usd),
      byStop: SIZING_STOPS.map(function(s){
        return { stop: s, size: sizeFor(balance, riskPct, s, usd) };
      }),
      ladder: ladder
    };
  }

  // ---------- weekly review ----------
  var MAX_STOP_PIPS = 100;

  // Every number uses closed trades only, and ideas only once every trade in
  // them is closed (as on the dashboard). `logged` counts all trades, open
  // ones included, just to tell whether the week has anything to show.
  function weeklyStats(derived, range){
    var rows = derived.rows.filter(function(r){ var d = plDateOf(r.trade); return d >= range.start && d <= range.end; });
    var pls = rows.filter(function(r){ return r.calc.pl !== null; }).map(function(r){ return r.calc.pl; });
    var ideas = {};
    rows.forEach(function(r){
      var idea = derived.ideaById[r.idea];
      if(ideaClosed(idea)) ideas[r.idea] = true;
    });
    return {
      logged: rows.length,
      trades: pls.length,
      ideas: Object.keys(ideas).length,
      closed: pls.length,
      net: round2(sum(pls)),
      // By idea, over the same fully closed ideas as the dashboard.
      winRate: winLossStats(Object.keys(ideas).map(function(id){ return derived.ideaById[id]; })).winRate
    };
  }

  // ---------- split-entry risk planner ----------
  // The risk % of the balance is spread over every leg at the SAME lot size:
  // lots per leg = balance × risk / (sum of the legs' stop pips × usdPerPip),
  // rounded DOWN to 0.01. Each leg risks lots × its own stop.
  function splitPlan(balance, riskPct, stops, usdPerPip){
    var totalPips = sum(stops);
    var lots = lotsFor(balance, riskPct, totalPips, usdPerPip);
    var cumulative = 0;
    var legs = stops.map(function(stop, i){
      var risk = riskDollars(lots, stop, usdPerPip);
      cumulative = round2(cumulative + risk);
      return { leg: i + 1, stop: stop, risk: risk, cumulative: cumulative };
    });
    return {
      riskPct: riskPct,
      maxRisk: round2(balance * riskPct / 100),
      totalPips: totalPips,
      lots: lots,
      totalLots: round2(lots * stops.length),
      legs: legs,
      total: cumulative,
      pctOfBalance: balance > 0 ? cumulative / balance : null,
      // Even the 0.01 minimum on every leg would go over the risk.
      tooSmall: lots === 0,
      minRisk: riskDollars(0.01, totalPips, usdPerPip)
    };
  }

  // ---------- milestones + records ----------
  // "YYYY-MM-DD" as a local date (new Date("YYYY-MM-DD") would be UTC).
  function parseLocalDate(s){
    var p = String(s).split("-");
    return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }

  var PERIOD_KEY = {
    day: function(date){ return date; },
    week: function(date){ return getWeekRange(parseLocalDate(date)).start; },   // Monday
    month: function(date){ return date.slice(0, 7); }                           // YYYY-MM
  };

  // Net P/L per day / week / month, oldest first. Every closed trade counts
  // on its idea's date (all trades in an idea share it), so the totals match
  // Net P/L and the balance exactly.
  function periodTotals(rows, kind){
    var list = [], byKey = {};
    rows.slice().sort(function(a, b){ var x = plDateOf(a.trade), y = plDateOf(b.trade); return x < y ? -1 : x > y ? 1 : a.n - b.n; }).forEach(function(r){
      var key = PERIOD_KEY[kind](plDateOf(r.trade));
      if(!byKey[key]){ byKey[key] = { key: key, pl: 0 }; list.push(byKey[key]); }
      byKey[key].pl = round2(byKey[key].pl + r.calc.pl);
    });
    return list;
  }

  // P/L and return per day / week / month, oldest first. ROI is the
  // period's P/L over the balance at the start of that period (the balance
  // before its first closed trade), so deposits made earlier count.
  function periodReturns(derived, kind){
    var list = [], byKey = {}, cum = 0, flows = derived.flows || [], fi = 0, net = 0, base = derived.account.base;
    // In order of the day each trade's P/L counts on (its close day, as in MT5); the start balance of a period
    // = deposit + ledger up to that day + every P/L counted before it.
    derived.rows.filter(function(r){ return r.calc.pl !== null; })
      .sort(function(a, b){ var x = plDateOf(a.trade), y = plDateOf(b.trade); return x < y ? -1 : x > y ? 1 : a.n - b.n; })
      .forEach(function(r){
      var d = plDateOf(r.trade), key = PERIOD_KEY[kind](d);
      while(fi < flows.length && flows[fi].date <= d){ net = round2(net + flowAmount(flows[fi])); fi++; }
      var p = byKey[key];
      if(!p){
        p = byKey[key] = { key: key, pl: 0, startBalance: round2(base + net + cum) };
        list.push(p);
      }
      p.pl = round2(p.pl + r.calc.pl);
      cum = round2(cum + r.calc.pl);
    });
    list.forEach(function(p){ p.roi = p.startBalance > 0 ? p.pl / p.startBalance : null; });
    return list;
  }

  function averageReturn(periods){
    if(!periods.length) return null;
    var rois = periods.filter(function(p){ return p.roi !== null; });
    return {
      count: periods.length,
      pl: round2(sum(periods.map(function(p){ return p.pl; })) / periods.length),
      roi: rois.length ? sum(rois.map(function(p){ return p.roi; })) / rois.length : null
    };
  }

  // The steady per-period rate that turns the deposit into the current
  // closed balance over the calendar periods from the first trade to the
  // last (weeks or months without trades still count).
  function compoundedRate(derived, periods, kind){
    if(!periods.length || !(derived.account.base > 0)) return null;
    var first = periods[0].key, last = periods[periods.length - 1].key, n;
    if(kind === "week"){
      n = Math.round((parseLocalDate(last) - parseLocalDate(first)) / (7 * 864e5)) + 1;
    }else{
      n = (Number(last.slice(0, 4)) - Number(first.slice(0, 4))) * 12 + Number(last.slice(5, 7)) - Number(first.slice(5, 7)) + 1;
    }
    // Chain the period returns, so deposits and withdrawals don't count as
    // growth. With no ledger entries this equals balance / deposit.
    var growth = 1;
    periods.forEach(function(p){ if(p.roi !== null) growth *= 1 + p.roi; });
    if(!(growth > 0)) return null;
    return { count: n, roi: Math.pow(growth, 1 / n) - 1 };
  }

  function bestWorst(periods){
    var best = null, worst = null;
    periods.forEach(function(p){
      if(!best || p.pl > best.pl) best = p;
      if(!worst || p.pl < worst.pl) worst = p;
    });
    return { best: best, worst: worst };
  }

  // Each threshold unlocks on the first period whose P/L reaches it.
  function unlockPeriods(periods, thresholds){
    return thresholds.map(function(t){
      for(var i = 0; i < periods.length; i++){
        if(periods[i].pl >= t) return { amount: t, unlocked: true, key: periods[i].key, value: periods[i].pl };
      }
      return { amount: t, unlocked: false };
    });
  }

  // Each balance level unlocks on the first closed trade that takes the
  // balance (deposits included) to it, or at the start if the deposit
  // already covers it.
  function unlockBalance(derived, thresholds){
    var closed = derived.rows.filter(function(r){ return r.calc.pl !== null; });
    var base = derived.account.base;
    return thresholds.map(function(t){
      if(base >= t) return { amount: t, unlocked: true, key: closed.length ? closed[0].trade.date : null, value: base };
      for(var i = 0; i < closed.length; i++){
        if(closed[i].balanceAfter >= t) return { amount: t, unlocked: true, key: closed[i].trade.date, value: closed[i].balanceAfter };
      }
      return { amount: t, unlocked: false };
    });
  }

  // Win / loss / breakeven for a trade or an idea. Logged as BE (every close
  // typed "BE") is breakeven whatever the P/L — slippage or a basket that
  // came out a few dollars either side. Otherwise within $1 of zero is BE.
  // Takes a P/L number, or an object with .pl and .allBE.
  function ideaResult(x){
    if(x !== null && typeof x === "object"){
      if(x.allBE) return "BE";
      x = x.pl;
    }
    return x > STREAK_BE_USD ? "W" : (x < -STREAK_BE_USD ? "L" : "BE");
  }

  // Win / loss streaks over fully closed ideas, oldest first. Breakeven
  // ideas are skipped: they neither extend nor break a streak.
  function streakStats(ideas){
    var longest = { W: null, L: null }, run = null, be = 0;
    ideas.forEach(function(i){
      var r = ideaResult(i);
      if(r === "BE"){ be++; return; }
      if(run && run.type === r){
        run.count++;
        run.end = i.date;
      }else{
        run = { type: r, count: 1, start: i.date, end: i.date };
      }
      var best = longest[r];
      if(!best || run.count > best.count) longest[r] = { type: r, count: run.count, start: run.start, end: run.end };
    });
    return { longestWin: longest.W, longestLoss: longest.L, current: run, be: be };
  }

  // Milestone tracks always use the whole account; `source` (optional)
  // narrows only the records.
  function milestoneStats(derived, source){
    var closedRows = derived.rows.filter(function(r){ return r.calc.pl !== null; });
    var all = {
      day: periodTotals(closedRows, "day"),
      week: periodTotals(closedRows, "week"),
      month: periodTotals(closedRows, "month")
    };

    var recRows = source ? closedRows.filter(function(r){ return r.trade.source === source; }) : closedRows;
    var recIdeas = derived.ideas.filter(function(i){ return ideaClosed(i) && (!source || i.source === source); });
    var pls = recIdeas.map(function(i){ return i.pl; });
    var wins = recIdeas.filter(function(v){ return ideaResult(v) === "W"; }).map(function(i){ return i.pl; });
    var losses = recIdeas.filter(function(v){ return ideaResult(v) === "L"; }).map(function(i){ return i.pl; });

    return {
      tracks: {
        day: unlockPeriods(all.day, MILESTONES.day),
        week: unlockPeriods(all.week, MILESTONES.week),
        month: unlockPeriods(all.month, MILESTONES.month),
        balance: unlockBalance(derived, MILESTONES.balance)
      },
      balance: derived.account.balance,
      records: {
        day: bestWorst(periodTotals(recRows, "day")),
        week: bestWorst(periodTotals(recRows, "week")),
        month: bestWorst(periodTotals(recRows, "month")),
        streaks: streakStats(recIdeas),
        ideas: recIdeas.length,
        wins: wins.length,
        losses: losses.length,
        be: pls.length - wins.length - losses.length,
        winRate: (wins.length + losses.length) ? wins.length / (wins.length + losses.length) : null,
        avgWin: mean(wins),
        avgLoss: mean(losses)
      }
    };
  }

  var Calc = {
    viewSettings: viewSettings,
    viewTrades: viewTrades,
    accountIdOf: accountIdOf,
    settingValid: settingValid,
    weeklyStats: weeklyStats,
    sizeFor: sizeFor,
    sizingStats: sizingStats,
    splitPlan: splitPlan,
    milestoneStats: milestoneStats,
    MILESTONES: MILESTONES,
    dashboardStats: dashboardStats,
    round2: round2,
    pct1: pct1,
    num: num,
    getWeekRange: getWeekRange,
    defaultSettings: defaultSettings,
    normalizeSettings: normalizeSettings,
    normalizeTrade: normalizeTrade,
    pairSpec: pairSpec,
    pips: pips,
    closePL: closePL,
    tradeCalc: tradeCalc,
    sortChronological: sortChronological,
    lotsFor: lotsFor,
    riskDollars: riskDollars,
    riskPctForSource: riskPctForSource,
    clampRisk: clampRisk,
    layerPlan: layerPlan,
    sizingPlans: sizingPlans,
    lossProtocol: lossProtocol,
    partialPlan: partialPlan,
    normalizeSizing: normalizeSizing,
    SOURCE_RISK: SOURCE_RISK,
    derive: derive
  };
  (typeof window !== "undefined" ? window : globalThis).CallistoCalc = Calc;

  // Everything below needs a browser.
  if(typeof document === "undefined") return;

  // ---------- persistence: Supabase ----------
  // Trades and settings live in the cloud, one row per trade plus one
  // settings row. The journal is loaded into memory after sign-in; every
  // view keeps working on the in-memory `trades` / `settings` exactly as
  // before, and saveTrades() / saveSettings() push changes up.
  // Not set up yet (config.js still has the placeholders): no client, and
  // the sign-in box explains what to do instead.
  var sb = CONFIGURED && window.supabase ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null;
  document.title = APP_NAME;
  Array.prototype.forEach.call(document.querySelectorAll("[data-app-name]"), function(el){ el.textContent = APP_NAME; });

  var trades = [];
  var settings = defaultSettings();
  var userId = null;
  var loaded = false;            // this user's journal is in memory

  // id -> JSON of each trade as last confirmed saved. A save sends only
  // what differs from this, so anything that failed goes again next time.
  var cloudTrades = {};
  var tradeSaving = false, tradeAgain = false, tradeError = "";
  var settingsTimer = null, settingsDirty = false, settingsSaving = false, settingsError = "";

  var elSync = document.getElementById("sync-status");

  function errText(err){
    return (err && (err.message || err.error_description)) || String(err || "Unknown error");
  }
  function check(res){
    if(res && res.error) throw res.error;
    return res;
  }

  function hasUnsaved(){
    if(!loaded) return false;
    var d = tradeDiff();
    return tradeSaving || settingsSaving || settingsDirty || d.upserts.length > 0 || d.deletes.length > 0;
  }

  function refreshSync(){
    var state = "", text = "", title = "";
    if(loaded){
      var err = tradeError || settingsError;
      if(err){ state = "error"; text = "Not saved — tap to retry"; title = err; }
      else if(tradeSaving || settingsSaving || settingsDirty){ state = "saving"; text = "Saving…"; }
      else { state = "saved"; text = "Saved"; }
    }
    elSync.textContent = text;
    elSync.title = title;
    elSync.dataset.state = state;
    elSync.hidden = !loaded;
  }

  function tradeDiff(){
    var current = {}, upserts = [], deletes = [], stamp = new Date().toISOString();
    trades.forEach(function(t){
      var json = JSON.stringify(t);
      current[t.id] = json;
      if(cloudTrades[t.id] !== json) upserts.push({ id: t.id, user_id: userId, data: t, updated_at: stamp });
    });
    Object.keys(cloudTrades).forEach(function(id){
      if(!Object.prototype.hasOwnProperty.call(current, id)) deletes.push(id);
    });
    return { current: current, upserts: upserts, deletes: deletes };
  }

  function saveTrades(){
    if(!loaded) return;
    if(tradeSaving){ tradeAgain = true; return; }
    var diff = tradeDiff();
    if(!diff.upserts.length && !diff.deletes.length){ refreshSync(); return; }

    tradeSaving = true;
    tradeAgain = false;
    refreshSync();
    var job = Promise.resolve();
    if(diff.upserts.length){
      job = job.then(function(){ return sb.from("trades").upsert(diff.upserts).then(check); });
    }
    if(diff.deletes.length){
      job = job.then(function(){ return sb.from("trades").delete().in("id", diff.deletes).then(check); });
    }
    job.then(function(){
      diff.upserts.forEach(function(r){ cloudTrades[r.id] = diff.current[r.id]; });
      diff.deletes.forEach(function(id){ delete cloudTrades[id]; });
      tradeError = "";
    }, function(err){
      console.error("Saving trades failed", err);
      tradeError = errText(err);
    }).then(function(){
      tradeSaving = false;
      // Changes made while this save was running go up straight away; a
      // failure waits for the next change, a tap on the status, or reconnect.
      if(tradeAgain && !tradeError) saveTrades();
      refreshSync();
    });
  }

  function saveSettings(){
    if(!loaded) return;
    settingsDirty = true;
    clearTimeout(settingsTimer);
    settingsTimer = setTimeout(flushSettings, 600);   // typing in Settings = one save
    refreshSync();
  }

  function flushSettings(){
    clearTimeout(settingsTimer);
    settingsTimer = null;
    if(!loaded || !settingsDirty || settingsSaving) return;
    settingsDirty = false;
    settingsSaving = true;
    refreshSync();
    sb.from("settings")
      .upsert({ user_id: userId, data: settings, updated_at: new Date().toISOString() })
      .then(check)
      .then(function(){ settingsError = ""; }, function(err){
        console.error("Saving settings failed", err);
        settingsDirty = true;
        settingsError = errText(err);
      })
      .then(function(){
        settingsSaving = false;
        if(settingsDirty && !settingsError) flushSettings();
        refreshSync();
      });
  }

  function retrySaves(){
    tradeError = "";
    settingsError = "";
    saveTrades();
    flushSettings();
    refreshSync();
  }
  elSync.addEventListener("click", function(){ if(elSync.dataset.state === "error") retrySaves(); });
  window.addEventListener("online", retrySaves);
  window.addEventListener("beforeunload", function(ev){
    if(hasUnsaved()){ ev.preventDefault(); ev.returnValue = ""; }
  });

  // Supabase returns at most 1000 rows per request, so read in pages.
  function fetchAllTrades(){
    var PAGE = 1000, rows = [];
    function page(from){
      return sb.from("trades").select("id,data").order("id").range(from, from + PAGE - 1)
        .then(check)
        .then(function(res){
          var got = res.data || [];
          rows = rows.concat(got);
          return got.length === PAGE ? page(from + PAGE) : rows;
        });
    }
    return page(0);
  }

  // ---------- tab switching ----------
  var tabButtons = Array.prototype.slice.call(document.querySelectorAll("nav.tabs button"));
  var tabNav = document.querySelector("nav.tabs");
  var renderers = {};   // view name -> render function, filled in per view
  var btBadgeHook = null;   // updates the "unfinished backtests" count on the Backtest tab

  // ---------- active account ----------
  // Every tab shows one account ("" = all accounts added together). The
  // choice is remembered on this device only.
  var ACTIVE_KEY = "tj-active-account";
  var activeAccount = "";
  try { activeAccount = window.localStorage.getItem(ACTIVE_KEY) || ""; } catch(e){}
  var elAcct = document.getElementById("acct-switch");
  function validActive(){
    if(activeAccount && !accountById(settings, activeAccount)) activeAccount = "";
    return activeAccount;
  }
  function viewS(){ return viewSettings(settings, validActive()); }
  function deriveView(){ return derive(viewTrades(trades, settings, validActive()), viewS()); }
  function deriveAccount(id){ return derive(viewTrades(trades, settings, id), viewSettings(settings, id)); }
  function accountName(id){ var a = accountById(settings, id); return a ? a.name : ""; }
  function multiAccount(){ return settings.accounts.length > 1; }
  // Sizing always works on one account: the one picked at the top, or the
  // first account when "All accounts" is showing.
  function sizingAccount(){ return validActive() || (settings.accounts[0] ? settings.accounts[0].id : ""); }
  function renderAcctSwitch(){
    validActive();
    elAcct.innerHTML = (multiAccount() ? '<option value="">All accounts</option>' : "") + settings.accounts.map(function(a){
      return '<option value="' + escapeHtml(a.id) + '">' + escapeHtml(a.name) + "</option>";
    }).join("");
    if(!multiAccount() && settings.accounts.length) activeAccount = settings.accounts[0].id;
    elAcct.value = activeAccount;
  }
  function currentView(){
    var b = tabButtons.filter(function(x){ return x.classList.contains("active"); })[0];
    return b ? b.dataset.view : "list";
  }
  elAcct.addEventListener("change", function(){
    activeAccount = elAcct.value;
    try { window.localStorage.setItem(ACTIVE_KEY, activeAccount); } catch(e){}
    var v = currentView();
    if(renderers[v]) renderers[v]();
  });

  function applyHiddenTabs(){
    var hid = settings.hiddenTabs || [];
    tabButtons.forEach(function(btn){ btn.hidden = hid.indexOf(btn.dataset.view) !== -1 || REMOVED_TABS.indexOf(btn.dataset.view) !== -1; });
  }
  function showView(name){
    applyHiddenTabs();
    if((settings.hiddenTabs || []).indexOf(name) !== -1 || REMOVED_TABS.indexOf(name) !== -1) name = "list";
    renderAcctSwitch();
    tabButtons.forEach(function(btn){
      var active = btn.dataset.view === name;
      btn.classList.toggle("active", active);
      document.getElementById("view-" + btn.dataset.view).classList.toggle("hidden", !active);
      // On a phone the tab bar scrolls sideways — keep the active tab in view.
      if(active) tabNav.scrollLeft = btn.offsetLeft - (tabNav.clientWidth - btn.offsetWidth) / 2;
    });
    if(renderers[name]) renderers[name]();
    if(btBadgeHook) btBadgeHook();
    if(rvBadgeHook) rvBadgeHook();
  }
  tabButtons.forEach(function(btn){
    btn.addEventListener("click", function(){
      var moved = btn.classList.contains("active") === false;
      showView(btn.dataset.view);
      if(moved) window.scrollTo(0, 0);           // a new tab starts at its top, not where the last tab was scrolled to
    });
  });

  // ---------- pre-session checklist (Backtest tab) ----------
  // Tick the steps as you go; ticks live in this browser only and clear
  // themselves 3 hours after the first tick (one session), or with Reset.
  (function(){
    function $(id){ return document.getElementById(id); }
    var box = $("pc"); if(!box) return;
    var KEY = "tj-precheck-ticks", editing = false;
    function data(){ return settings.preCheck || PRECHECK_DEFAULT; }
    function ticks(){
      try{ var v = JSON.parse(localStorage.getItem(KEY) || "null"); if(v && Date.now() - v.at < 3 * 3600 * 1000) return v.on || []; }catch(e){}
      return [];
    }
    function setTicks(on){ try{ var v = JSON.parse(localStorage.getItem(KEY) || "null"); var at = (v && on.length && Date.now() - v.at < 3 * 3600 * 1000) ? v.at : Date.now();
      localStorage.setItem(KEY, JSON.stringify({ at: at, on: on })); }catch(e){} }
    function render(){
      var d = data(), on = ticks();
      $("pc-progress").textContent = on.length ? on.length + "/" + d.steps.length + " done" : "";
      $("pc-progress").className = "pc-progress" + (on.length >= d.steps.length ? " all" : "");
      if(editing){
        $("pc-body").innerHTML = '<div class="field"><label for="pc-intro">Before you start</label><textarea id="pc-intro" rows="3"></textarea></div>' +
          '<div class="field field-gap"><label for="pc-steps">Steps — one per block: first line is the step name, the lines under it the detail; leave an empty line between steps</label><textarea id="pc-steps" rows="16"></textarea></div>' +
          '<div class="form-actions field-gap"><button type="button" class="primary" id="pc-save">Save checklist</button><button type="button" class="ghost" id="pc-cancel">Cancel</button><button type="button" class="ghost" id="pc-default">Back to my original list</button></div>';
        $("pc-intro").value = d.intro;
        $("pc-steps").value = d.steps.map(function(x){ return x.t + "\n" + x.d; }).join("\n\n");
        return;
      }
      var fr = (settings.dayReviews || []).filter(function(r){ return r.focus.trim() && r.date <= todayStr(); }).sort(function(a, b){ return a.date < b.date ? 1 : -1; })[0];
      $("pc-body").innerHTML = (fr ? '<p class="pc-focus"><strong>Focus from your ' + (fr.date === todayStr() ? "review today" : "last review (" + escapeHtml(fr.date) + ")") + ":</strong> " + escapeHtml(fr.focus.trim()) + "</p>" : "") +
        (d.intro ? '<p class="pc-intro">' + escapeHtml(d.intro) + "</p>" : "") +
        '<ol class="pc-list">' + d.steps.map(function(x, i){
          var done = on.indexOf(i) !== -1;
          return '<li class="' + (done ? "done" : "") + '"><label><input type="checkbox" data-i="' + i + '"' + (done ? " checked" : "") + '><span><strong>' + escapeHtml(x.t) + "</strong>" +
            (x.d ? '<span class="pc-d">' + escapeHtml(x.d) + "</span>" : "") + "</span></label></li>";
        }).join("") + "</ol>" +
        '<div class="form-actions field-gap"><button type="button" class="ghost small" id="pc-reset">Reset ticks</button><button type="button" class="ghost small" id="pc-edit">Edit checklist</button></div>';
    }
    box.addEventListener("change", function(ev){
      var cb = ev.target.closest("input[data-i]"); if(!cb) return;
      var on = ticks(), i = +cb.dataset.i, k = on.indexOf(i);
      if(cb.checked && k === -1) on.push(i); if(!cb.checked && k !== -1) on.splice(k, 1);
      setTicks(on); render();
    });
    box.addEventListener("click", function(ev){
      var id = ev.target.id;
      if(id === "pc-reset"){ try{ localStorage.removeItem(KEY); }catch(e){} render(); }
      else if(id === "pc-edit"){ editing = true; render(); }
      else if(id === "pc-cancel"){ editing = false; render(); }
      else if(id === "pc-default"){ $("pc-intro").value = PRECHECK_DEFAULT.intro; $("pc-steps").value = PRECHECK_DEFAULT.steps.map(function(x){ return x.t + "\n" + x.d; }).join("\n\n"); }
      else if(id === "pc-save"){
        var steps = $("pc-steps").value.replace(/\r/g, "").split(/\n\s*\n/).map(function(block){
          var lines = block.trim().split("\n"); return { t: (lines.shift() || "").trim(), d: lines.join("\n").trim() };
        }).filter(function(x){ return x.t || x.d; });
        settings.preCheck = normalizePreCheck({ intro: $("pc-intro").value.trim(), steps: steps });
        saveSettings(); editing = false;
        try{ localStorage.removeItem(KEY); }catch(e){}
        render();
      }
    });
    var prev = renderers.backtest;
    renderers.backtest = function(){ if(prev) prev(); if(!editing) render(); };
  })();

  // ---------- SMC session backtest (Backtest tab) ----------
  (function(){
    function $(id){ return document.getElementById(id); }
    var view = $("view-backtest"); if(!view) return;
    var curDate = "", curSess = "Asia", filter = "", armed = "";
    var NAMES = { Asia: "Asia", London: "London", NY: "New York" };
    var SLOT_LABEL = { a2: "2nd above", a1: "1st above", b1: "1st below", b2: "2nd below" };

    function log(){ return settings.smcLog || (settings.smcLog = []); }
    function find(date, sess){ return log().filter(function(s){ return s.date === date && s.session === sess; })[0] || null; }
    function blank(sess){ return normalizeSmcSession({ date: curDate, session: sess }); }
    function rec(){
      var s = find(curDate, curSess);
      if(!s){ s = blank(curSess); settings.smcLog = log().concat([s]); }
      return s;
    }
    function touch(s){ s.updatedAt = Date.now(); saveSettings(); }
    function shift(date, n){ var d = parseLocalDate(date); do { d.setDate(d.getDate() + n); } while(d.getDay() === 0 || d.getDay() === 6); return fmtDateLocal(d); }
    function isWeekday(date){ var d = parseLocalDate(date).getDay(); return d > 0 && d < 6; }
    function dayLabel(date){ var d = parseLocalDate(date); return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear(); }
    function hm(min){ min = (min + 1440) % 1440; var h = Math.floor(min / 60), m = min % 60; return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m; }
    function fmtN(v, d){ return v === null || v === undefined || !isFinite(v) ? "—" : v.toFixed(d === undefined ? 2 : d); }
    function fmtR(v){ return v === null || v === undefined ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "R"; }
    function rCls(v){ return v > 0 ? "pos" : v < 0 ? "neg" : ""; }
    function numVal(v){ return v === null ? "" : String(v); }
    function closed(date){ return /closed/.test(OT_DAYS_OFF[date] || ""); }
    function chips(g, items, sel, e, opt){
      opt = opt || {};
      return items.map(function(it){
        var on = Array.isArray(sel) ? sel.indexOf(it) !== -1 : sel === it;
        return '<button type="button" class="bt-chip' + (on ? " on" : "") + (opt.cls ? " " + opt.cls(it) : "") + '" aria-pressed="' + on + '" data-g="' + g + '"' +
          (e === undefined || e === null ? "" : ' data-e="' + e + '"') + (opt.extra ? " " + opt.extra : "") + ' data-v="' + escapeHtml(it) + '">' + escapeHtml(opt.label ? opt.label(it) : it) + "</button>";
      }).join("");
    }
    function inp(k, val, ph, e, mode, cls){
      return '<input type="text" class="' + (cls || "") + '" inputmode="' + (mode || "decimal") + '" data-k="' + k + '"' + (e === undefined || e === null ? "" : ' data-e="' + e + '"') +
        ' value="' + escapeHtml(val) + '" placeholder="' + escapeHtml(ph || "") + '">';
    }
    function resultCls(it){ return it === "TP" ? "ot-tp" : it === "SL" ? "ot-sl" : it === "BE" ? "ot-be" : ""; }
    function dirCls(it){ return it === "Buy" ? "ot-buy" : "ot-sell"; }
    function biasCls(it){ return /bull/i.test(it) ? "ot-buy" : "ot-sell"; }
    function slotName(s, k){ var t = sbSlotText(s.liq[k]); return SLOT_LABEL[k] + (t ? " · " + t : ""); }

    // ----- status of a session -----
    function status(s){
      if(!s) return { cls: "ot-none", text: "Not tested" };
      var c = smcCalc(s);
      if(s.noSetup) return { cls: "ot-none", text: "No setup" };
      var rs = c.list.filter(Boolean).map(function(x){ return x.r; }).filter(function(r){ return r !== null; });
      var n = s.entries.filter(function(e){ return e.result; }).length;
      if(!n) return smEntryUsed(s.entries[0] || normalizeSmcEntry({})) || s.story || SB_TFS.some(function(t){ return s.bias[t]; }) ? { cls: "todo", text: "In progress" } : { cls: "ot-none", text: "Not tested" };
      var tot = rs.length ? sum(rs) : 0;
      return { cls: tot > 0 ? "ok" : tot < 0 ? "bad" : "ot-none", text: n + " trade" + (n === 1 ? "" : "s") + " · " + fmtR(tot) + (c.stopped ? " · stopped" : "") };
    }

    // ----- render the day -----
    function renderTabs(){
      $("sm-tabs").innerHTML = SM_SESSIONS.map(function(x){
        var o = smOpen(curDate, x), st = status(find(curDate, x));
        return '<button type="button" role="tab" class="sm-tab' + (x === curSess ? " on" : "") + '" aria-selected="' + (x === curSess) + '" data-sess="' + x + '">' +
          "<strong>" + NAMES[x] + "</strong><span>" + hm(o) + "–" + hm(o + 180) + '</span><span class="rv-pill ' + st.cls + '">' + escapeHtml(st.text) + "</span></button>";
      }).join("");
    }
    function renderDay(){
      $("sm-date").value = curDate;
      $("sm-date-label").textContent = dayLabel(curDate);
      var off = OT_DAYS_OFF[curDate] || (!isWeekday(curDate) ? "Weekend — no sessions" : "");
      $("sm-closed").hidden = !off; $("sm-closed").textContent = off;
      renderTabs(); renderSession();
    }
    function prevSession(){
      var i = SM_SESSIONS.indexOf(curSess);
      return i > 0 ? find(curDate, SM_SESSIONS[i - 1]) : find(shift(curDate, -1), "NY");
    }
    function renderSession(){
      var saved = find(curDate, curSess), s = saved || blank(curSess), o = smOpen(curDate, curSess), c = smcCalc(s);
      var call = c.call, bTxt = !call.call ? "No bias read yet" : "Bias: <strong>" + call.call + "</strong>" + (call.mixed ? ' <span class="ot-warn">tied — the ' + call.by + " decides, take extra care</span>" : "");
      var hasRead = SB_TFS.some(function(t){ return s.bias[t]; }) || SB_SLOT_KEYS.some(function(k){ return s.liq[k].pools.length || s.liq[k].price !== null; });
      var prev = prevSession();
      var h = '<div class="sm-head"><div><strong>' + NAMES[curSess] + "</strong> " +
        '<span class="ot-times">on the chart ' + hm(o - 20) + " · window " + hm(o) + "–" + hm(o + 180) + " · hard cut " + hm(o + 180) + "</span></div></div>";
      if(c.stopped) h += '<div class="sm-banner bad"><strong>2 losses — session done.</strong> Leave the chart and come back for the next session.</div>';
      // 1 · before the session
      h += '<div class="ot-step">1 · Before the session <span class="hint">(from ' + hm(o - 20) + ")</span></div>" +
        (!hasRead && prev && (SB_TFS.some(function(t){ return prev.bias[t]; }) || SB_SLOT_KEYS.some(function(k){ return prev.liq[k].pools.length; })) ?
          '<div class="form-actions"><button type="button" class="ghost small" data-act="copyprev">Start from the ' + NAMES[prev.session] + (prev.date !== curDate ? " (" + prev.date + ")" : "") + " read</button></div>" : "") +
        '<div class="sm-grid"><div><span class="label sm-lbl">Bias per timeframe</span>' +
        SB_TFS.map(function(t){ return '<div class="sm-bias"><span class="sm-tf">' + t + '</span><div class="bt-chips">' + chips("bias", SB_BIAS_STATES, s.bias[t], null, { cls: biasCls, extra: 'data-tf="' + t + '"' }) + "</div></div>"; }).join("") +
        '<div class="ot-calc" data-calc="bias">' + bTxt + "</div></div>" +
        '<div><span class="label sm-lbl">Liquidity pools</span>' +
        ["a2", "a1", "b1", "b2"].map(function(k){
          var sl = s.liq[k], pools = k.charAt(0) === "a" ? SB_HIGHS : SB_LOWS;
          return '<div class="sm-slot"><div class="sm-slot-h"><span>' + SLOT_LABEL[k] + "</span>" + inp("liqPrice", numVal(sl.price), "price", null, "decimal", "sm-price") .replace('data-k="liqPrice"', 'data-k="liqPrice" data-slot="' + k + '"') + "</div>" +
            '<div class="bt-chips">' + chips("pool", pools, sl.pools, null, { extra: 'data-slot="' + k + '"' }) + "</div></div>";
        }).join("") + "</div></div>" +
        '<div class="ot-row"><span class="label">HTF FVGs marked (fresh, high value)</span><input type="text" data-k="fvgs" value="' + escapeHtml(s.fvgs) + '" placeholder="e.g. 1H FVG 2641–2645 below, 4H FVG 2668 above"></div>' +
        '<div class="ot-row"><span class="label">News</span><input type="text" data-k="news" value="' + escapeHtml(s.news) + '" placeholder="e.g. CPI 15:30 — or none"></div>' +
        '<div class="ot-row"><span class="label">The plan</span><div class="bt-chips">' + chips("plan", SM_PLANS, s.plan) + "</div></div>" +
        '<div class="ot-row"><span class="label">What I see — the story</span><textarea data-k="story" class="bts-story" rows="5" placeholder="' + hm(o - 20) + " XAU bullish on 1H, Asia high above… SKIP: lines for setups you passed on" + '">' + escapeHtml(s.story) + "</textarea>" +
        '<div class="sb-note-row field-gap"><input type="text" id="sm-note-time" inputmode="numeric" placeholder="' + hm(o + 10) + '" aria-label="Chart time"><input type="text" id="sm-note-text" placeholder="Quick note at this chart time…" aria-label="Note"><button type="button" class="ghost small" data-act="note">Add</button></div></div>';
      // 2 · trades
      h += '<div class="ot-step">2 · Trades in the window <span class="hint">(' + hm(o - 20) + "–" + hm(o + 180) + ")</span></div>" +
        '<div class="ot-row"><div class="bt-chips"><button type="button" class="bt-chip' + (!s.noSetup ? " on" : "") + '" data-act="trade">Took trades</button>' +
        '<button type="button" class="bt-chip' + (s.noSetup ? " on" : "") + '" data-act="nosetup">No setup in the window</button></div></div>';
      if(s.noSetup) h += '<div class="ot-row"><span class="label">Why no setup</span><div class="bt-chips">' + chips("reason", SM_REASONS, s.reason) + "</div></div>";
      else {
        var entries = s.entries.length ? s.entries : [normalizeSmcEntry({})];
        h += entries.map(function(e, i){ return entryBlock(s, e, i, c.list[i]); }).join("") +
          (c.stopped ? '<div class="form-actions"><span class="hint">Two losses — no more entries this session.</span><button type="button" class="ghost small" data-act="add">Log one anyway (rule break)</button></div>' : '<div class="form-actions"><button type="button" class="ghost small" data-act="add">+ Add another trade</button></div>');
      }
      h += '<div class="sm-banner">Hard cut at <strong>' + hm(o + 180) + "</strong>. Still in a trade? Manage it to risk-free, then leave the chart.</div>" +
        (saved ? '<div class="form-actions"><button type="button" class="ghost small danger" data-act="clear">' + (armed === "clear" ? "Tap again to clear this session" : "Clear session") + "</button></div>" : "");
      $("sm-session").innerHTML = h;
    }
    function entryCalc(s, e, c){
      if(!c) return "";
      var bits = [];
      if(c.rel !== null) bits.push(c.rel < 0 ? "<strong>" + (-c.rel) + " min</strong> before the open" : "<strong>" + c.rel + " min</strong> after the open");
      if(c.trend) bits.push("<strong>" + c.trend + "</strong>" + (c.tied ? " (tied bias)" : ""));
      if(c.riskPips) bits.push("Risk <strong>" + fmtN(c.riskPips, 0) + " pips</strong>");
      bits.push("Planned <strong>" + (c.plannedR === null ? "—" : c.plannedR.toFixed(2) + "R") + "</strong>");
      if(e.result) bits.push('Result <strong class="' + rCls(c.r) + '">' + (e.result === "Still open" ? "open" : fmtR(c.r)) + "</strong>");
      var lines = '<div>' + bits.join(" · ") + "</div>";
      var mg = [];
      if(c.partR !== null) mg.push("Partials <strong>" + fmtR(c.partR) + "</strong> · " + c.left + "% left");
      if(c.lockedPips !== null) mg.push("SL moved " + c.moves + "× — last at <strong>" + (c.lockedPips > 0 ? "+" : "") + c.lockedPips + " pips</strong>" + (c.lockedPips > 0 ? " locked" : c.lockedPips === 0 ? " (BE)" : ""));
      if(c.firstMovePips !== null) mg.push("First move at <strong>+" + c.firstMovePips + " pips</strong> in profit");
      if(c.trailVsBe !== null) mg.push("Trail vs BE <strong class=\"" + rCls(c.trailVsBe) + "\">" + fmtR(c.trailVsBe) + "</strong>");
      if(c.captured !== null) mg.push("Caught <strong>" + c.captured + "%</strong> of the max move");
      if(mg.length) lines += "<div>" + mg.join(" · ") + "</div>";
      if(e.result === "Trailed SL hit" && !c.moves) lines += '<div class="ot-warn">Add the SL move that got hit (+ SL move / partial)</div>';
      if(c.rubric) lines += "<div>Rubric says <strong>" + c.rubric.grade + "</strong>" + (c.rubric.miss.length ? " — " + escapeHtml(c.rubric.miss.join(", ")) : "") + (e.grade && e.grade !== c.rubric.grade ? ' <span class="ot-warn">(you picked ' + e.grade + ")</span>" : "") + "</div>";
      if(c.flags.length) lines += '<div class="neg">Rule break: ' + c.flags.join(" and ") + "</div>";
      if(c.warn) lines += '<div class="ot-warn">' + escapeHtml(c.warn) + "</div>";
      return lines;
    }
    function entryBlock(s, e, i, c){
      var label = (["1st", "2nd", "3rd"][i] || (i + 1) + "th") + " trade";
      return '<div class="ot-entry' + (c && c.flags.length ? " sm-broke" : "") + '" data-e="' + i + '">' +
        '<div class="ot-entry-head"><strong>' + label + '</strong><span class="sm-acts">' +
          (e.taken === "Taken live" && e.dir ? '<button type="button" class="ghost small" data-act="copy" data-e="' + i + '">' + (e.copiedAt ? "Copied ✓ again" : "Copy to Trade Log") + "</button>" : "") +
          (s.entries.length > 1 || smEntryUsed(e) ? '<button type="button" class="ghost small danger" data-act="del" data-e="' + i + '">' + (armed === "del|" + i ? "Tap again to remove" : "Remove") + "</button>" : "") + "</span></div>" +
        '<div class="ot-prices sm-top"><label>Entry time ' + inp("time", e.time, hm(smOpen(curDate, curSess) + 25), i, "numeric") + '</label><div class="sm-chiprow"><span class="label">This was</span><div class="bt-chips">' + chips("taken", SB_TAKEN, e.taken, i) + "</div></div></div>" +
        '<div class="ot-row"><span class="label">Direction</span><div class="bt-chips">' + chips("dir", DIRECTIONS, e.dir, i, { cls: dirCls }) + "</div></div>" +
        '<div class="ot-row"><span class="label">Trading from — liquidity swept</span><div class="bt-chips">' + chips("sweep", ["a2", "a1", "b1", "b2"], e.sweep, i, { label: function(k){ return slotName(s, k); } }) + "</div></div>" +
        '<div class="ot-row"><span class="label">POI · timeframe</span><div class="bt-chips">' + chips("poi", SM_POIS, e.poi, i) + '<span class="ot-sep"></span>' + chips("poiTf", SM_POI_TFS, e.poiTf, i) + "</div></div>" +
        '<div class="ot-row"><span class="label">SMT · timeframe</span><div class="bt-chips">' + chips("smt", SB_SMT_PAIRS, e.smt, i) + '<span class="ot-sep"></span>' + chips("smtTf", SM_SMT_TFS, e.smtTf, i) + "</div></div>" +
        '<div class="ot-row"><span class="label">Confirmation · timeframe</span><div class="bt-chips">' + chips("confirm", SM_CONFIRMS, e.confirm, i) + '<span class="ot-sep"></span>' +
          chips("confirmTf", SM_CONFIRM_TFS, e.confirmTf, i) + "</div></div>" +
        '<div class="ot-row"><span class="label">Grade</span><div class="bt-chips">' + chips("grade", SB_GRADES, e.grade, i) + "</div></div>" +
        '<div class="ot-prices"><label>Entry ' + inp("price", numVal(e.price), "", i) + "</label><label>SL " + inp("sl", numVal(e.sl), "", i) + "</label><label>TP " + inp("tp", numVal(e.tp), "", i) + "</label></div>" +
        '<div class="ot-row"><span class="label">TP at</span><div class="bt-chips">' + chips("tpAt", SM_TPAT, e.tpAt, i) + "</div></div>" +
        stepsBlock(e, i) +
        '<div class="ot-row"><span class="label">Result <span class="hint">— how the rest of the position closed</span></span><div class="bt-chips">' + chips("result", SM_RESULTS, e.result, i, { cls: resultCls }) + "</div></div>" +
        (e.result === "Closed early" ? '<div class="ot-prices"><label>Exit price ' + inp("exit", numVal(e.exit), "", i) + "</label></div>" : "") +
        '<div class="ot-prices"><label>Max pips in favour ' + inp("mfe", numVal(e.mfe), "how far it ran", i) + "</label><label>Max pips against " + inp("mae", numVal(e.mae), "worst heat", i) + "</label></div>" +
        '<div class="ot-row"><input type="text" data-k="note" data-e="' + i + '" value="' + escapeHtml(e.note) + '" placeholder="Note on this trade (management, mistakes…)"></div>' +
        '<div class="ot-calc" data-calc="e' + i + '">' + entryCalc(s, e, c) + "</div></div>";
    }
    function stepsBlock(e, i){
      return '<div class="sm-mgmt"><span class="label sm-lbl">Management — BE, trailing SL and partials</span>' +
        e.steps.map(function(st, j){
          var partial = st.action === "Partial close";
          return '<div class="sm-step" data-st="' + j + '">' +
            '<div class="sm-step-top"><input type="text" class="sm-step-time" inputmode="numeric" data-sk="time" data-e="' + i + '" data-st="' + j + '" value="' + escapeHtml(st.time) + '" placeholder="time">' +
            '<div class="bt-chips">' + chips("stepAction", SM_STEP_ACTIONS, st.action, i, { extra: 'data-st="' + j + '"' }) + "</div>" +
            '<button type="button" class="ghost small danger" data-act="delstep" data-e="' + i + '" data-st="' + j + '" aria-label="Remove this step">✕</button></div>' +
            '<div class="ot-prices"><label>' + (partial ? "Closed at" : "New SL") + ' <input type="text" inputmode="decimal" data-sk="price" data-e="' + i + '" data-st="' + j + '" value="' + escapeHtml(numVal(st.price)) + '"></label>' +
              '<label>Price at the time <input type="text" inputmode="decimal" data-sk="now" data-e="' + i + '" data-st="' + j + '" value="' + escapeHtml(numVal(st.now)) + '" placeholder="optional"></label></div>' +
            (partial ? '<div class="ot-row"><span class="label">% of the position</span><div class="bt-chips">' + chips("stepPct", SM_STEP_PCTS, st.pct === null ? "" : String(st.pct), i, { extra: 'data-st="' + j + '"', label: function(x){ return x + "%"; } }) + "</div></div>" : "") +
            '<div class="ot-row"><span class="label">Why</span><div class="bt-chips">' + chips("stepReason", SM_STEP_REASONS, st.reason, i, { extra: 'data-st="' + j + '"' }) + "</div></div></div>";
        }).join("") +
        '<div class="form-actions"><button type="button" class="ghost small" data-act="addstep" data-e="' + i + '">+ SL move / partial</button></div></div>';
    }
    // While typing: only the worked-out bits change, so the field keeps focus.
    function refreshCalc(){
      var s = find(curDate, curSess); if(!s) return;
      var c = smcCalc(s);
      s.entries.forEach(function(e, i){ var el = view.querySelector('[data-calc="e' + i + '"]'); if(el) el.innerHTML = entryCalc(s, e, c.list[i]); });
      renderTabs();
    }
    function entryAt(s, i){ while(s.entries.length <= i) s.entries.push(normalizeSmcEntry({})); return s.entries[i]; }
    var SESSION_ONE = { plan: SM_PLANS, reason: SM_REASONS };
    var ENTRY_ONE = { taken: SB_TAKEN, dir: DIRECTIONS, sweep: SB_SLOT_KEYS, poi: SM_POIS, poiTf: SM_POI_TFS, smtTf: SM_SMT_TFS, confirm: SM_CONFIRMS, confirmTf: SM_CONFIRM_TFS, grade: SB_GRADES, tpAt: SM_TPAT, result: SM_RESULTS };
    var NUM_KEYS = { price: 1, sl: 1, tp: 1, exit: 1, mfe: 1, mae: 1 };
    function rerender(){ var y = window.scrollY; renderSession(); renderTabs(); statsSoon(); window.scrollTo(0, y); }

    $("sm-tabs").addEventListener("click", function(ev){
      var b = ev.target.closest("[data-sess]"); if(!b) return;
      curSess = b.dataset.sess; armed = ""; renderTabs(); renderSession();
    });
    $("sm-session").addEventListener("click", function(ev){
      var btn = ev.target.closest("button"); if(!btn) return;
      var act = btn.dataset.act, g = btn.dataset.g, v = btn.dataset.v;
      if(act !== "clear" && act !== "del") armed = "";
      if(g){
        var s = rec();
        if(btn.dataset.e !== undefined){
          var e = entryAt(s, +btn.dataset.e);
          if(g === "smt"){ var k = e.smt.indexOf(v); if(k === -1) e.smt.push(v); else e.smt.splice(k, 1); }
          else if(g === "stepAction" || g === "stepReason" || g === "stepPct"){
            var st = e.steps[+btn.dataset.st]; if(!st) return;
            if(g === "stepAction") st.action = v;
            else if(g === "stepReason") st.reason = st.reason === v ? "" : v;
            else st.pct = st.pct === +v ? null : +v;
          }
          else if(ENTRY_ONE[g]){
            e[g] = e[g] === v ? (g === "taken" ? "Backtest" : "") : v;
          }
        } else if(g === "bias"){ var tf = btn.dataset.tf; s.bias[tf] = s.bias[tf] === v ? "" : v; }
        else if(g === "pool"){ var sl = s.liq[btn.dataset.slot], j = sl.pools.indexOf(v); if(j === -1) sl.pools.push(v); else sl.pools.splice(j, 1); }
        else if(SESSION_ONE[g]) s[g] = s[g] === v ? "" : v;
        touch(s); rerender(); return;
      }
      if(act === "addstep" || act === "delstep"){
        var sx = rec(), ex = entryAt(sx, +btn.dataset.e);
        if(act === "addstep"){
          ex.steps.push(normalizeSmcStep({ action: "Move SL" }));
        } else ex.steps.splice(+btn.dataset.st, 1);
        touch(sx); rerender(); return;
      }
      if(act === "copyprev"){
        var p = prevSession(), s1 = rec(); if(!p) return;
        s1.bias = JSON.parse(JSON.stringify(p.bias)); s1.liq = JSON.parse(JSON.stringify(p.liq)); if(!s1.fvgs) s1.fvgs = p.fvgs;
        touch(s1); rerender(); return;
      }
      if(act === "note"){
        var t = sbTime($("sm-note-time").value), txt = $("sm-note-text").value.trim(); if(!txt) return;
        var s2 = rec(); s2.story = (s2.story.trim() ? s2.story.replace(/\s+$/, "") + "\n" : "") + (t ? t + " " : "") + txt;
        touch(s2); rerender(); var n = $("sm-note-text"); if(n) n.focus(); return;
      }
      if(act === "trade" || act === "nosetup"){ var s3 = rec(); s3.noSetup = act === "nosetup"; touch(s3); rerender(); return; }
      if(act === "add"){ var s4 = rec(); entryAt(s4, Math.max(1, s4.entries.length)); touch(s4); rerender(); return; }
      if(act === "del"){
        if(armed !== "del|" + btn.dataset.e){ armed = "del|" + btn.dataset.e; rerender(); return; }
        armed = ""; var s5 = rec(); s5.entries.splice(+btn.dataset.e, 1); touch(s5); rerender(); return;
      }
      if(act === "clear"){
        if(armed !== "clear"){ armed = "clear"; rerender(); return; }
        armed = ""; settings.smcLog = log().filter(function(x){ return !(x.date === curDate && x.session === curSess); }); saveSettings(); rerender(); return;
      }
      if(act === "copy"){
        var s6 = find(curDate, curSess); if(!s6) return;
        var e6 = s6.entries[+btn.dataset.e]; if(!e6) return;
        e6.copiedAt = Date.now(); touch(s6);
        openTradeFromSmc(s6, e6);
      }
    });
    $("sm-session").addEventListener("input", function(ev){
      var t = ev.target, sk = t.dataset.sk;
      if(sk){
        var ss = rec(), st = (entryAt(ss, +t.dataset.e).steps || [])[+t.dataset.st]; if(!st) return;
        st[sk] = sk === "time" ? t.value.slice(0, 5) : num(t.value.replace(",", "."));
        touch(ss); refreshCalc(); statsSoon(); return;
      }
      var k = t.dataset.k; if(!k) return;
      var s = rec();
      if(k === "liqPrice"){ s.liq[t.dataset.slot].price = num(t.value.replace(",", ".")); touch(s); return; }
      var val = NUM_KEYS[k] ? num(t.value.replace(",", ".")) : t.value;
      if(t.dataset.e !== undefined){ var e = entryAt(s, +t.dataset.e); e[k] = k === "time" ? str(val).slice(0, 5) : val; }
      else s[k] = val;
      touch(s); refreshCalc(); statsSoon();
    });
    // Tidy a typed time ("1652" → "16:52") when leaving the field.
    $("sm-session").addEventListener("change", function(ev){
      var t = ev.target;
      if(t.dataset.sk === "time"){
        var s0 = find(curDate, curSess), e0 = s0 && s0.entries[+t.dataset.e], st0 = e0 && e0.steps[+t.dataset.st];
        var td = sbTime(t.value); if(st0 && td){ st0.time = td; t.value = td; touch(s0); }
        return;
      }
      if(t.dataset.k !== "time") return;
      var s = find(curDate, curSess); if(!s) return;
      var e = s.entries[+t.dataset.e]; if(!e) return;
      var tidy = sbTime(t.value); if(tidy && tidy !== e.time){ e.time = tidy; t.value = tidy; touch(s); refreshCalc(); }
    });
    var statsTimer = null;
    function statsSoon(){ clearTimeout(statsTimer); statsTimer = setTimeout(renderStats, 500); }

    function go(date, sess){
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return;
      curDate = date; if(sess) curSess = sess; armed = ""; renderDay(); renderDays();
    }
    $("sm-prev").addEventListener("click", function(){ go(shift(curDate, -1)); });
    $("sm-next").addEventListener("click", function(){ go(shift(curDate, 1)); });
    $("sm-date").addEventListener("change", function(){ go($("sm-date").value); });
    function nextToTest(){
      var done = log().filter(smReviewed).sort(function(a, b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : SM_SESSIONS.indexOf(a.session) - SM_SESSIONS.indexOf(b.session); });
      if(!done.length) return { date: SM_START, sess: "Asia" };
      var last = done[done.length - 1], i = SM_SESSIONS.indexOf(last.session);
      if(i < 2) return { date: last.date, sess: SM_SESSIONS[i + 1] };
      var d = shift(last.date, 1); while(closed(d)) d = shift(d, 1);
      return { date: d, sess: "Asia" };
    }
    $("sm-resume").addEventListener("click", function(){ var n = nextToTest(); go(n.date, n.sess); });

    // Clear every SMC backtest (two taps). Download a backup first.
    var clearAllArmed = false;
    function renderClearAll(){
      var b = $("sm-clear-all"); if(!b) return;
      var n = log().length;
      b.hidden = !n;
      b.textContent = clearAllArmed ? "Tap again — this deletes all " + n + " session" + (n === 1 ? "" : "s") + " for good" : "Clear all SMC backtests (" + n + ")";
    }
    if($("sm-clear-all")) $("sm-clear-all").addEventListener("click", function(){
      if(!clearAllArmed){ clearAllArmed = true; renderClearAll(); return; }
      clearAllArmed = false;
      settings.smcLog = []; saveSettings();
      var n = nextToTest(); curDate = n.date; curSess = n.sess; armed = "";
      renderDay(); renderStats();
    });

    // ----- stats -----
    function tradeRows(){
      var rows = [];
      log().forEach(function(s){
        if(s.noSetup || (filter && s.session !== filter)) return;
        var c = smcCalc(s);
        s.entries.forEach(function(e, i){ if(e.result && e.result !== "Still open") rows.push({ s: s, e: e, c: c.list[i] }); });
      });
      return rows.sort(function(a, b){ return a.s.date < b.s.date ? -1 : a.s.date > b.s.date ? 1 : SM_SESSIONS.indexOf(a.s.session) - SM_SESSIONS.indexOf(b.s.session) || (a.c.rel || 0) - (b.c.rel || 0); });
    }
    function summary(rows){
      var rs = rows.map(function(r){ return r.c.r; }).filter(function(v){ return v !== null; });
      var mf = rows.map(function(r){ return r.e.mfe; }).filter(function(v){ return v !== null; });
      // Win / loss by the R actually made (a trailed SL in profit is a win).
      var tp = rows.filter(function(r){ return r.c.r > 0; }).length, sl = rows.filter(function(r){ return r.c.r < 0; }).length;
      return { n: rows.length, tp: tp, sl: sl, be: rows.filter(function(r){ return r.c.r === 0; }).length,
        win: tp + sl ? tp / (tp + sl) : null, avgR: rs.length ? mean(rs) : null, totR: rs.length ? sum(rs) : null, mfe: mf.length ? mean(mf) : null };
    }
    function table(title, rows, keyFn, order){
      var g = {};
      rows.forEach(function(r){ var ks = keyFn(r); (Array.isArray(ks) ? (ks.length ? ks : ["—"]) : [ks || "—"]).forEach(function(k){ (g[k] = g[k] || []).push(r); }); });
      var keys = order.concat(["—"]).filter(function(k){ return g[k]; });
      if(!keys.length) return "";
      return '<div class="bt-break"><h3>' + escapeHtml(title) + '</h3><div class="mini-scroll"><table class="mini-table">' +
        "<thead><tr><th></th><th>Trades</th><th>Win % (excl. BE)</th><th>Avg R</th><th>Total R</th><th>Avg max pips</th></tr></thead><tbody>" +
        keys.map(function(k){
          var s = summary(g[k]);
          return "<tr><td>" + escapeHtml(k) + "</td><td>" + s.n + "</td><td>" + fmtPct(s.win) + "</td>" +
            '<td class="' + rCls(s.avgR) + '">' + fmtR(s.avgR) + '</td><td class="' + rCls(s.totR) + '">' + fmtR(s.totR) + "</td><td>" + fmtN(s.mfe, 0) + "</td></tr>";
        }).join("") + "</tbody></table></div></div>";
    }
    // Every SL move and partial, by reason: how many, and how many pips they locked.
    function stepsTable(rows){
      var g = {};
      rows.forEach(function(r){
        var sign = r.e.dir === "Sell" ? -1 : 1;
        r.e.steps.forEach(function(st){
          var k = (st.action === "Partial close" ? "Partial · " : "SL · ") + (st.reason || "no reason");
          var x = g[k] || (g[k] = { n: 0, pips: [] }); x.n++;
          if(st.price !== null && r.e.price !== null) x.pips.push((st.price - r.e.price) * sign / FALLBACK_PIP_SIZE);
        });
      });
      var keys = Object.keys(g).sort(); if(!keys.length) return "";
      return '<div class="bt-break"><h3>SL moves and partials by reason</h3><div class="mini-scroll"><table class="mini-table"><thead><tr><th></th><th>Times</th><th>Avg pips vs entry</th></tr></thead><tbody>' +
        keys.map(function(k){ var p = g[k].pips; return "<tr><td>" + escapeHtml(k) + "</td><td>" + g[k].n + "</td><td>" + (p.length ? (mean(p) > 0 ? "+" : "") + Math.round(mean(p)) : "—") + "</td></tr>"; }).join("") +
        "</tbody></table></div></div>";
    }
    function timeBucket(rel){ return rel === null ? "" : rel < 0 ? "Before the open" : rel < 30 ? "0–30 min" : rel < 60 ? "30–60 min" : rel < 120 ? "1–2 hours" : rel <= 180 ? "2–3 hours" : "After the cut"; }
    function renderStats(){
      clearTimeout(statsTimer);
      renderDays(); updateBadge(); renderClearAll();
      $("sm-filter").innerHTML = [["", "All"], ["Asia", "Asia"], ["London", "London"], ["NY", "New York"]].map(function(x){
        return '<button type="button" class="bt-chip' + (filter === x[0] ? " on" : "") + '" data-f="' + x[0] + '">' + x[1] + "</button>";
      }).join("");
      var sessions = log().filter(function(s){ return smReviewed(s) && (!filter || s.session === filter); });
      var noSetup = sessions.filter(function(s){ return s.noSetup; });
      var stopped = sessions.filter(function(s){ return !s.noSetup && smcCalc(s).stopped; }).length;
      var rows = tradeRows(), s = summary(rows);
      var broke = rows.filter(function(r){ return r.c.flags.length; }), sb = summary(broke), clean = summary(rows.filter(function(r){ return !r.c.flags.length; }));
      $("sm-tiles").innerHTML =
        statCard("smSess", "Sessions tested", String(sessions.length), noSetup.length + " with no setup · " + stopped + " stopped at 2 losses") +
        statCard("smRate", "Setup rate", sessions.length ? fmtPct((sessions.length - noSetup.length) / sessions.length) : "—", "sessions with a trade") +
        statCard("smN", "Trades", String(s.n), s.tp + " won · " + s.sl + " lost · " + s.be + " BE") +
        statCard("smWin", "Win rate", fmtPct(s.win), "wins / (wins + losses), BE left out") +
        statCard("smAvg", "Avg R per trade", '<span class="' + rCls(s.avgR) + '">' + fmtR(s.avgR) + "</span>", "expectancy") +
        statCard("smTot", "Total R", '<span class="' + rCls(s.totR) + '">' + fmtR(s.totR) + "</span>") +
        statCard("smPerSess", "Avg R per session", sessions.length && s.totR !== null ? fmtR(s.totR / sessions.length) : "—", "no-setup sessions count as 0") +
        statCard("smRules", "Rule breaks", String(broke.length), broke.length ? fmtR(sb.totR) + " from them · " + fmtR(clean.totR) + " without them" : "outside the window / after 2 losses") +
        statCard("smMfe", "Avg max pips in favour", fmtN(s.mfe, 0), "held vs your TP") +
        (function(){
          var trailed = rows.filter(function(r){ return r.c.trailVsBe !== null; }), cap = rows.map(function(r){ return r.c.captured; }).filter(function(v){ return v !== null; });
          var managed = rows.filter(function(r){ return r.e.steps.length; }).length;
          return statCard("smTrail", "Trailing vs BE", trailed.length ? fmtR(sum(trailed.map(function(r){ return r.c.trailVsBe; }))) : "—",
              trailed.length ? "kept over BE on " + trailed.length + " trailed trade" + (trailed.length === 1 ? "" : "s") : "R the trailed SL kept over sitting at BE") +
            statCard("smCap", "Share of the move caught", cap.length ? Math.round(mean(cap)) + "%" : "—", managed + " trade" + (managed === 1 ? "" : "s") + " managed (SL moves / partials)");
        })();
      renderChart(rows);
      var wd = ["Mon", "Tue", "Wed", "Thu", "Fri"];
      var reasons = {};
      noSetup.forEach(function(x){ var k = x.reason || "—"; reasons[k] = (reasons[k] || 0) + 1; });
      var reasonKeys = SM_REASONS.concat(["—"]).filter(function(k){ return reasons[k]; });
      $("sm-breakdowns").innerHTML = rows.length || noSetup.length ?
        (filter ? "" : table("By session", rows, function(r){ return NAMES[r.s.session]; }, ["Asia", "London", "New York"])) +
        table("Time after the open", rows, function(r){ return timeBucket(r.c.rel); }, ["Before the open", "0–30 min", "30–60 min", "1–2 hours", "2–3 hours", "After the cut"]) +
        table("Grade", rows, function(r){ return r.e.grade; }, SB_GRADES) +
        table("Rubric grade", rows, function(r){ return r.c.rubric ? r.c.rubric.grade : ""; }, SB_GRADES) +
        table("With or against the bias", rows, function(r){ return r.c.trend + (r.c.tied ? " (tied)" : ""); }, ["With trend", "With trend (tied)", "Counter trend", "Counter trend (tied)", "No bias"]) +
        table("Trading from", rows, function(r){ return r.e.sweep && r.e.poi ? "Sweep + POI" : r.e.sweep ? "Sweep only" : r.e.poi ? "POI only" : ""; }, ["Sweep + POI", "Sweep only", "POI only"]) +
        table("Pool swept", rows, function(r){ return r.e.sweep ? SLOT_LABEL[r.e.sweep] : ""; }, ["1st above", "2nd above", "1st below", "2nd below"]) +
        table("POI", rows, function(r){ return r.e.poi; }, SM_POIS) +
        table("POI timeframe", rows, function(r){ return r.e.poiTf; }, SM_POI_TFS) +
        table("SMT", rows, function(r){ return r.e.smt.length ? "SMT" : "No SMT"; }, ["SMT", "No SMT"]) +
        table("Confirmation", rows, function(r){ return r.e.confirm; }, SM_CONFIRMS) +
        table("Confirmation timeframe", rows, function(r){ return r.e.confirmTf; }, SM_CONFIRM_TFS) +
        table("POI timeframe → confirmation timeframe", rows, function(r){ return r.e.poiTf && r.e.confirmTf ? r.e.poiTf + " → " + r.e.confirmTf : ""; }, (function(){ var o = []; SM_POI_TFS.forEach(function(a){ SM_CONFIRM_TFS.forEach(function(b){ o.push(a + " → " + b); }); }); return o; })()) +
        table("Trade number in the session", rows, function(r){ return ["1st", "2nd", "3rd"][r.c.n] || "4th+"; }, ["1st", "2nd", "3rd", "4th+"]) +
        table("How the trade ended", rows, function(r){ return r.e.result; }, SM_RESULTS) +
        table("Management", rows, function(r){ var m = r.c.moves, p = r.c.partR !== null; return m && p ? "SL moved + partials" : m ? "SL moved, no partials" : p ? "Partials only" : "Left alone"; }, ["Left alone", "SL moved, no partials", "Partials only", "SL moved + partials"]) +
        table("Why the trailed SL was set (trades stopped by it)", rows, function(r){ return r.c.finalReason; }, SM_STEP_REASONS) +
        table("First SL move at (pips in profit)", rows, function(r){ var p = r.c.firstMovePips; return p === null ? "" : p < 30 ? "Under 30" : p < 50 ? "30–50" : p < 100 ? "50–100" : p < 200 ? "100–200" : "200+"; }, ["Under 30", "30–50", "50–100", "100–200", "200+"]) +
        stepsTable(rows) +
        table("Rule breaks", rows, function(r){ return r.c.flags.length ? r.c.flags.map(function(f){ return f.charAt(0).toUpperCase() + f.slice(1); }) : "No break"; }, ["No break", "Outside the window", "After the 2-loss stop"]) +
        table("Backtest / live / missed", rows, function(r){ return r.e.taken; }, SB_TAKEN) +
        table("Weekday", rows, function(r){ return wd[parseLocalDate(r.s.date).getDay() - 1]; }, wd) +
        (reasonKeys.length ? '<div class="bt-break"><h3>Why no setup (sessions)</h3><table class="mini-table"><tbody>' +
          reasonKeys.map(function(k){ return "<tr><td>" + escapeHtml(k) + "</td><td>" + reasons[k] + "</td></tr>"; }).join("") + "</tbody></table></div>" : "")
        : '<div class="hint">Stats show up here as you test sessions. Judge nothing before about 30 trades.</div>';
    }
    function renderChart(rows){
      var el = $("sm-chart");
      var pts = [{ n: 0, r: 0 }], run = 0;
      rows.forEach(function(r){ if(r.c.r === null) return; run += r.c.r; pts.push({ n: pts.length, r: Math.round(run * 100) / 100, row: r }); });
      if(pts.length < 3){ el.innerHTML = ""; return; }
      var W = el.clientWidth || 600, H = W < 500 ? 190 : 220, N = pts.length - 1;
      var vals = pts.map(function(p){ return p.r; });
      var lo = Math.min(0, Math.min.apply(null, vals)), hi = Math.max(0, Math.max.apply(null, vals));
      var pad = (hi - lo) * 0.08 || 1, step = niceStep(hi - lo + pad * 2, 4);
      var y0 = Math.floor((lo - pad) / step) * step, y1 = Math.ceil((hi + pad) / step) * step;
      var mL = 46, mR = 12, mT = 10, mB = 34, pw = W - mL - mR, ph = H - mT - mB;
      function x(n){ return mL + n / N * pw; }
      function y(v){ return mT + (y1 - v) / (y1 - y0) * ph; }
      var svg = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Running total R after each backtest trade">';
      for(var v = y0; v <= y1 + step / 1000; v += step){
        svg += '<line class="' + (Math.abs(v) < step / 1000 ? "axis-line" : "grid-line") + '" x1="' + mL + '" x2="' + (W - mR) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
          '<text x="' + (mL - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + (Math.round(v * 100) / 100) + "R</text>";
      }
      var xStep = Math.max(1, Math.ceil(niceStep(N, Math.max(1, Math.floor(pw / 46)))));
      for(var n = 0; n <= N; n += xStep) svg += '<text x="' + x(n) + '" y="' + (mT + ph + 16) + '" text-anchor="middle">' + n + "</text>";
      svg += '<text x="' + (mL + pw / 2) + '" y="' + (H - 3) + '" text-anchor="middle">Trade #</text>';
      svg += '<path class="eq-line" d="' + pts.map(function(p, i){ return (i ? "L" : "M") + x(p.n).toFixed(1) + " " + y(p.r).toFixed(1); }).join(" ") + '"/>';
      if(pw / N >= 14) pts.forEach(function(p){ svg += '<circle class="eq-dot" r="3.5" cx="' + x(p.n).toFixed(1) + '" cy="' + y(p.r).toFixed(1) + '"><title>' +
        (p.row ? escapeHtml(p.row.s.date + " " + NAMES[p.row.s.session] + ": " + fmtR(p.row.c.r) + " → ") : "") + fmtR(p.r) + "</title></circle>"; });
      el.innerHTML = svg + "</svg>" + '<div class="chart-key"><span><i></i>Running total R (' + (filter ? NAMES[filter] : "all sessions") + ")</span></div>";
    }
    $("sm-filter").addEventListener("click", function(ev){ var b = ev.target.closest("[data-f]"); if(!b) return; filter = b.dataset.f; renderStats(); });

    // ----- days tested -----
    function renderDays(){
      var by = {};
      log().forEach(function(s){ if(status(s).text !== "Not tested") (by[s.date] = by[s.date] || []).push(s); });
      var days = Object.keys(by).sort().reverse();
      $("sm-days").innerHTML = days.length ? days.slice(0, 40).map(function(d){
        var tot = 0, any = false;
        var parts = SM_SESSIONS.map(function(x){
          var s = by[d].filter(function(y){ return y.session === x; })[0], lab = x === "NY" ? "NY" : x;
          if(!s || !smReviewed(s)) return '<span class="ot-dm" data-d="' + d + '" data-s="' + x + '">' + lab + " ·</span>";
          if(s.noSetup) return '<span class="ot-dm">' + lab + " –</span>";
          var c = smcCalc(s), rs = c.list.filter(Boolean).map(function(z){ return z.r; }).filter(function(r){ return r !== null; });
          var t = rs.length ? sum(rs) : 0; tot += t; any = true;
          return '<span class="ot-dm ' + rCls(t) + '">' + lab + " " + fmtR(t) + (c.list.some(function(z){ return z && z.flags.length; }) ? " ⚑" : "") + "</span>";
        }).join("");
        return '<button type="button" class="rv-li ot-li' + (d === curDate ? " on" : "") + '" data-d="' + d + '"><span>' + dayLabel(d) + "</span>" +
          '<span class="ot-dparts">' + parts + '</span><span class="rv-li-pl ' + (any ? rCls(tot) : "") + '">' + (any ? fmtR(tot) : "—") + "</span></button>";
      }).join("") + (days.length > 40 ? '<div class="hint">Showing the latest 40 days.</div>' : "") :
        '<div class="hint">No sessions tested yet. Tap <strong>Next session to test</strong> to start from 1 July 2026.</div>';
    }
    $("sm-days").addEventListener("click", function(ev){
      var b = ev.target.closest("button[data-d]"); if(b){ go(b.dataset.d); view.scrollIntoView({ behavior: "smooth" }); }
    });

    function updateBadge(){
      var n = log().reduce(function(a, s){ return a + smTodo(s); }, 0);
      var tab = $("tab-backtest"); if(!tab) return;
      var b = tab.querySelector(".tab-count");
      if(n && !b){ b = document.createElement("span"); b.className = "tab-count"; tab.appendChild(b); }
      if(b){ if(n){ b.textContent = n; b.title = n + " backtest trade" + (n === 1 ? "" : "s") + " without a result"; } else b.remove(); }
    }
    btBadgeHook = updateBadge;

    // ----- CSV (one row per trade, plus no-setup sessions) -----
    $("sm-csv").addEventListener("click", function(){
      var head = ["Date", "Day", "Session", "Bias 1D", "Bias 4H", "Bias 1H", "Bias 15M", "Bias call", "Tied", "1st above", "2nd above", "1st below", "2nd below", "HTF FVGs", "Plan", "News",
        "Result", "No-setup reason", "Trade #", "Time", "Min after open", "This was", "Direction", "With/against bias", "Swept", "POI", "POI TF", "SMT", "SMT TF", "Confirmation", "Confirmation TF",
        "Grade", "Rubric", "Entry", "SL", "TP", "TP at", "Exit", "Planned R", "R", "Max pips for", "Max pips against", "Management", "Partials R", "Last SL", "Trail vs BE", "% of move caught", "Rule breaks", "Trade note", "Story"];
      var out = [head];
      function slot(s, k){ var sl = s.liq[k]; return sbSlotText(sl) + (sl.price !== null ? " @ " + sl.price : ""); }
      log().filter(smReviewed).sort(function(a, b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : SM_SESSIONS.indexOf(a.session) - SM_SESSIONS.indexOf(b.session); }).forEach(function(s){
        var c = smcCalc(s), day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][parseLocalDate(s.date).getDay()];
        var base = [s.date, day, NAMES[s.session], s.bias["1D"], s.bias["4H"], s.bias["1H"], s.bias["15M"], c.call.call, c.call.mixed ? "yes" : "", slot(s, "a1"), slot(s, "a2"), slot(s, "b1"), slot(s, "b2"), s.fvgs, s.plan, s.news];
        if(s.noSetup){ out.push(base.concat(["No setup", s.reason], new Array(31).fill(""), [s.story])); return; }
        s.entries.forEach(function(e, i){
          if(!e.result) return;
          var x = c.list[i];
          out.push(base.concat([e.result, "", x.n + 1, e.time, x.rel, e.taken, e.dir, x.trend + (x.tied ? " (tied)" : ""), e.sweep ? SLOT_LABEL[e.sweep] : "", e.poi, e.poiTf, e.smt.join(" "), e.smtTf,
            e.confirm, e.confirmTf, e.grade, x.rubric ? x.rubric.grade : "", e.price, e.sl, e.tp, e.tpAt, e.exit, x.plannedR, x.r, e.mfe, e.mae, stepsText(e), x.partR, x.lastSl, x.trailVsBe, x.captured, x.flags.join("; "), e.note, i === 0 ? s.story : ""]));
        });
      });
      var csv = out.map(function(r){ return r.map(function(v){ v = v === null || v === undefined ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(","); }).join("\n");
      var url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      var a = document.createElement("a"); a.href = url; a.download = "smc-backtest-" + todayStr() + ".csv";
      document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
    });

    var prevRender = renderers.backtest;
    renderers.backtest = function(){
      if(prevRender) prevRender();
      if(!curDate){ var n = nextToTest(); curDate = n.date > todayStr() ? todayStr() : n.date; curSess = n.sess; }
      renderDay(); renderStats();
    };
  })();

  // ---------- rulebook ----------
  // Static content in index.html; chapters are <details>. The chapter links
  // open the chapter they jump to.
  (function(){
    var chapters = Array.prototype.slice.call(document.querySelectorAll(".rb-chapter"));
    function setAll(open){ chapters.forEach(function(d){ d.open = open; }); }
    document.getElementById("rb-open-all").addEventListener("click", function(){ setAll(true); });
    document.getElementById("rb-close-all").addEventListener("click", function(){ setAll(false); });
    document.getElementById("rb-toc").addEventListener("click", function(ev){
      var a = ev.target.closest("a");
      if(!a) return;
      ev.preventDefault();
      var target = document.getElementById(a.getAttribute("href").slice(1));
      if(!target) return;
      target.open = true;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  })();

  // ---------- Psychology (editable chapters) ----------
  // Chapters live in settings.psychology. Read mode
  // shows them as collapsible chapters; Edit turns each into a title box
  // and a text box, saved as you type.
  function inlineMarkup(text){
    return escapeHtml(text).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  }
  // "- " bullets, "1. " steps, "## " sub-heading, "> " note, blank line = new paragraph.
  function renderBody(body){
    var html = "", list = null, para = [];
    function flushPara(){ if(para.length){ html += "<p>" + para.join("<br>") + "</p>"; para = []; } }
    function flushList(){ if(list){ html += "</" + list + ">"; list = null; } }
    String(body || "").split(/\r?\n/).forEach(function(line){
      var t = line.trim(), m;
      if(t === ""){ flushPara(); flushList(); return; }
      if((m = /^[-*]\s+(.*)$/.exec(t))){
        flushPara();
        if(list !== "ul"){ flushList(); html += "<ul>"; list = "ul"; }
        html += "<li>" + inlineMarkup(m[1]) + "</li>";
      }else if((m = /^\d+[.)]\s+(.*)$/.exec(t))){
        flushPara();
        if(list !== "ol"){ flushList(); html += '<ol class="rb-steps">'; list = "ol"; }
        html += "<li>" + inlineMarkup(m[1]) + "</li>";
      }else if((m = /^##\s+(.*)$/.exec(t))){
        flushPara(); flushList();
        html += '<h3 class="rb-sub">' + inlineMarkup(m[1]) + "</h3>";
      }else if((m = /^>\s?(.*)$/.exec(t))){
        flushPara(); flushList();
        html += '<p class="rb-note">' + inlineMarkup(m[1]) + "</p>";
      }else{
        flushList();
        para.push(inlineMarkup(t));
      }
    });
    flushPara(); flushList();
    return html || '<p class="neutral">Empty — tap Edit to write this chapter.</p>';
  }

  function setupBook(kind){
    var root = document.getElementById("book-" + kind);
    var editing = false;
    var openIds = {};   // chapter id -> open, kept across re-renders

    function chapters(){ return settings[kind]; }
    function save(){ saveSettings(); }

    function render(){
      var list = chapters();
      var head = root.querySelector(".book-head");
      var body = root.querySelector(".book-body");
      head.querySelector(".book-edit").textContent = editing ? "Done" : "Edit";
      head.querySelector(".book-tools").hidden = editing || !list.length;
      var toc = head.querySelector(".rb-toc");
      toc.hidden = editing || !list.length;
      toc.innerHTML = list.map(function(c, i){
        return '<a href="#" data-jump="' + escapeHtml(c.id) + '">' + escapeHtml(c.title || "Chapter " + (i + 1)) + "</a>";
      }).join("");

      if(!editing){
        body.innerHTML = list.length ? list.map(function(c, i){
          var open = openIds[c.id] !== undefined ? openIds[c.id] : i === 0;
          return '<details class="panel rb-chapter" data-id="' + escapeHtml(c.id) + '"' + (open ? " open" : "") + ">" +
            "<summary>" + (i + 1) + " · " + escapeHtml(c.title || "Untitled") + "</summary>" +
            '<div class="rb-text">' + renderBody(c.body) + "</div></details>";
        }).join("") : '<div class="panel empty-state">No chapters yet — tap Edit to add one.</div>';
        return;
      }

      body.innerHTML = list.map(function(c, i){
        return '<div class="panel book-edit-card" data-id="' + escapeHtml(c.id) + '">' +
          '<div class="book-edit-row">' +
            '<input type="text" class="be-title" value="' + escapeHtml(c.title) + '" placeholder="Chapter title" aria-label="Chapter title">' +
            '<button type="button" class="ghost small" data-act="up"' + (i === 0 ? " disabled" : "") + ' aria-label="Move up">&uarr;</button>' +
            '<button type="button" class="ghost small" data-act="down"' + (i === list.length - 1 ? " disabled" : "") + ' aria-label="Move down">&darr;</button>' +
            '<button type="button" class="ghost small danger" data-act="delete">Delete</button>' +
          "</div>" +
          '<textarea class="be-body" rows="' + Math.max(5, Math.min(18, c.body.split("\n").length + 2)) + '" aria-label="Chapter text">' + escapeHtml(c.body) + "</textarea>" +
        "</div>";
      }).join("") +
      '<div class="book-edit-foot">' +
        '<button type="button" data-act="add">+ Add chapter</button>' +
        '<span class="hint">Formatting: start a line with "- " for a bullet, "1. " for a step, "## " for a sub-heading, "> " for a note. **Bold** with double stars. Saves as you type.</span>' +
      "</div>";
    }

    root.querySelector(".book-edit").addEventListener("click", function(){
      editing = !editing;
      render();
    });
    root.querySelector(".book-open-all").addEventListener("click", function(){
      chapters().forEach(function(c){ openIds[c.id] = true; });
      render();
    });
    root.querySelector(".book-close-all").addEventListener("click", function(){
      chapters().forEach(function(c){ openIds[c.id] = false; });
      render();
    });
    root.querySelector(".rb-toc").addEventListener("click", function(ev){
      var a = ev.target.closest("a[data-jump]");
      if(!a) return;
      ev.preventDefault();
      var target = root.querySelector('.rb-chapter[data-id="' + a.dataset.jump + '"]');
      if(!target) return;
      target.open = true;
      openIds[a.dataset.jump] = true;
      target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    root.addEventListener("toggle", function(ev){
      var d = ev.target;
      if(d.classList && d.classList.contains("rb-chapter")) openIds[d.dataset.id] = d.open;
    }, true);

    root.addEventListener("input", function(ev){
      var card = ev.target.closest(".book-edit-card");
      if(!card) return;
      var c = chapters().filter(function(x){ return x.id === card.dataset.id; })[0];
      if(!c) return;
      if(ev.target.classList.contains("be-title")) c.title = ev.target.value;
      else if(ev.target.classList.contains("be-body")) c.body = ev.target.value;
      save();
    });
    root.addEventListener("click", function(ev){
      var btn = ev.target.closest("button[data-act]");
      if(!btn || !editing) return;
      var list = chapters(), act = btn.dataset.act;
      if(act === "add"){
        var id = makeId();
        list.push({ id: id, title: "", body: "" });
        save(); render();
        var inp = root.querySelector('.book-edit-card[data-id="' + id + '"] .be-title');
        if(inp) inp.focus();
        return;
      }
      var card = btn.closest(".book-edit-card");
      var i = list.findIndex(function(x){ return x.id === card.dataset.id; });
      if(i === -1) return;
      if(act === "delete"){
        if(!window.confirm('Delete the chapter "' + (list[i].title || "Untitled") + '"?')) return;
        list.splice(i, 1);
      }else if(act === "up" && i > 0){
        list.splice(i - 1, 0, list.splice(i, 1)[0]);
      }else if(act === "down" && i < list.length - 1){
        list.splice(i + 1, 0, list.splice(i, 1)[0]);
      }else return;
      save(); render();
    });

    return {
      render: function(){ editing = false; render(); },
      reset: function(){
        if(!window.confirm("Replace every chapter with the starter version? Your edits on this tab will be lost.")) return;
        settings[kind] = defaultBook(kind);
        openIds = {};
        save(); editing = false; render();
      }
    };
  }

  var psychology = setupBook("psychology");
  document.getElementById("ps-reset").addEventListener("click", psychology.reset);

  // Psychology: read once a week. The marker shows when it was last read.
  var elPsRead = document.getElementById("ps-read");
  var elPsLast = document.getElementById("ps-last");
  function renderPsychology(){
    psychology.render();
    var last = settings.psychReadAt;
    var age = last ? Math.floor((parseLocalDate(todayStr()) - parseLocalDate(last)) / 864e5) : null;
    elPsLast.className = "ps-last" + (age === null || age >= 7 ? " due" : "");
    elPsLast.textContent = last ?
      "Last read " + (age === 0 ? "today" : age === 1 ? "yesterday" : age + " days ago") + (age >= 7 ? " — time for this week's read." : ".") :
      "Not marked as read yet.";
    elPsRead.disabled = age === 0;
  }
  renderers.psychology = renderPsychology;
  elPsRead.addEventListener("click", function(){
    settings.psychReadAt = todayStr();
    saveSettings();
    renderPsychology();
  });


  // ---------- formatting ----------
  function escapeHtml(s){
    if(s === null || s === undefined) return "";
    return String(s).replace(/[&<>"']/g, function(c){
      return ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[c];
    });
  }

  function fmtUsd(v){
    if(v === null || v === undefined || isNaN(v)) return "—";
    var abs = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return (v < 0 ? "-" : "") + "$" + abs;
  }

  function fmtMoney(v){
    if(v === null || v === undefined || isNaN(v)) return "—";
    var cls = v > 0 ? "pos" : (v < 0 ? "neg" : "neutral");
    return '<span class="' + cls + '">' + fmtUsd(v) + "</span>";
  }

  function fmtPips(v){
    if(v === null || v === undefined || isNaN(v)) return "—";
    return (v > 0 ? "+" : "") + v.toFixed(1);
  }

  function fmtPrice(v, spec){
    if(v === null || v === undefined || isNaN(v)) return "—";
    return Number(v).toFixed(spec.priceDp);
  }

  function fmtLots(v){
    if(v === null || v === undefined || isNaN(v)) return "—";
    return v.toFixed(2);
  }

  // ---------- segmented buttons ----------
  // Options are plain strings, or { value, label } when the stored value
  // (an id) differs from what's shown.
  function fillSeg(el, options){
    var keep = segGet(el);
    el.innerHTML = options.map(function(o){
      var v = typeof o === "string" ? o : o.value, l = typeof o === "string" ? o : o.label;
      return '<button type="button" data-value="' + escapeHtml(v) + '" aria-pressed="false">' + escapeHtml(l) + "</button>";
    }).join("");
    segSet(el, keep);
  }
  function buildSeg(el, options, allowNone){
    fillSeg(el, options);
    el.addEventListener("click", function(ev){
      var btn = ev.target.closest("button");
      if(!btn) return;
      var v = btn.dataset.value;
      segSet(el, (allowNone && segGet(el) === v) ? "" : v);
      updateLive();
    });
  }

  function segGet(el){
    var btn = el.querySelector("button.on");
    return btn ? btn.dataset.value : "";
  }

  function segSet(el, value){
    Array.prototype.forEach.call(el.querySelectorAll("button"), function(btn){
      var on = btn.dataset.value === value;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }

  // ---------- log trade form ----------
  var form = document.getElementById("trade-form");
  var elFormTitle = document.getElementById("form-title");
  var elDate = document.getElementById("f-date");
  var elCloseDate = document.getElementById("f-close-date");   // optional: the day it closed, when later than the entry day

  var elPair = document.getElementById("f-pair");
  var elDirection = document.getElementById("f-direction");
  var elSession = document.getElementById("f-session");
  var elSource = document.getElementById("f-source");
  var elBiasRows = document.getElementById("f-bias");
  var elConfirmation = document.getElementById("f-confirmation");
  var elEntry = document.getElementById("f-entry");
  var elSL = document.getElementById("f-sl");
  var elSLPips = document.getElementById("f-sl-pips");
  var elSLNote = document.getElementById("f-sl-note");
  var elSLApplyWrap = document.getElementById("f-sl-apply-wrap");
  var elSLApply = document.getElementById("f-sl-apply");
  var elSLApplyText = document.getElementById("f-sl-apply-text");
  var elWarnings = document.getElementById("f-warnings");
  var elSizeHint = document.getElementById("f-size-hint");
  var elStatus = document.getElementById("f-status");
  var elStatusHint = document.getElementById("f-status-hint");
  var elCloses = document.getElementById("f-closes");
  var elClosesEmpty = document.getElementById("f-closes-empty");
  var elCloseTotals = document.getElementById("f-close-totals");
  var elLesson = document.getElementById("f-lesson");
  var elNewIdea = document.getElementById("f-new-idea");
  var elFormError = document.getElementById("form-error");
  var btnSubmit = document.getElementById("btn-submit");
  var btnClear = document.getElementById("btn-clear");
  var btnCancelEdit = document.getElementById("btn-cancel-edit");
  var btnAddClose = document.getElementById("btn-add-close");

  var editingId = null;
  // True while the Stop Loss box is filled by the app (plan stop); typing a
  // stop turns it off, clearing the box turns it back on.
  var slAuto = true;
  var formDerived = derive(trades, settings);
  var elAccount = document.getElementById("f-account");
  var elPlanHint = document.getElementById("f-plan");
  var elBias = {};
  buildSeg(elAccount, [], false);
  // Account buttons come from Settings, so they're rebuilt whenever the
  // form is shown.
  function refreshAccountChoices(){
    fillSeg(elAccount, settings.accounts.map(function(a){ return { value: a.id, label: a.name }; }));
    if(!segGet(elAccount) && settings.accounts.length === 1) segSet(elAccount, settings.accounts[0].id);
  }

  buildSeg(elDirection, DIRECTIONS, false);
  buildSeg(elSession, SESSIONS, false);
  buildSeg(elSource, SOURCES, false);
  buildSeg(elStatus, STATUSES, false);
  var elGrade = document.getElementById("f-grade"), elGradeWrap = document.getElementById("f-grade-wrap");
  var elRR = document.getElementById("f-rr"), elRRWrap = document.getElementById("f-rr-wrap"), elRRPlan = document.getElementById("f-rr-plan");
  document.getElementById("f-session-hint").innerHTML = sessionCutoffsText();
  buildSeg(elGrade, GRADES, true);
  BIAS_FRAMES.forEach(function(frame){
    var label = document.createElement("span");
    label.className = "label";
    label.textContent = frame[1];
    var seg = document.createElement("div");
    seg.className = "seg";
    seg.setAttribute("role", "group");
    seg.setAttribute("aria-label", frame[1] + " bias");
    buildSeg(seg, BIASES, true);
    elBiasRows.appendChild(label);
    elBiasRows.appendChild(seg);
    elBias[frame[0]] = seg;
  });

  // Rebuilt whenever the form is shown, since the pair list lives in Settings.
  // A trade logged on a pair that was later removed keeps its pair on edit.
  function refreshPairOptions(selected){
    var names = settings.pairs.map(function(p){ return p.pair; });
    if(selected && names.indexOf(selected) === -1) names.push(selected);
    elPair.innerHTML = names.map(function(n){
      return '<option value="' + escapeHtml(n) + '">' + escapeHtml(n) + "</option>";
    }).join("");
    elPair.value = selected || names[0] || "";
  }

  // ---- close rows ----
  function closeRowEls(){
    return Array.prototype.slice.call(elCloses.querySelectorAll(".close-row"));
  }

  function nextUnusedTP(){
    var used = closeRowEls().map(function(row){ return row.querySelector(".c-type").value; });
    for(var i = 1; i <= 10; i++){
      if(used.indexOf("TP" + i) === -1) return "TP" + i;
    }
    return "Full TP";
  }

  function addCloseRow(c){
    var row = document.createElement("div");
    row.className = "close-row";
    row.innerHTML =
      '<select class="c-type" aria-label="Close type">' +
        CLOSE_TYPES.map(function(t){ return "<option>" + escapeHtml(t) + "</option>"; }).join("") +
      "</select>" +
      '<input type="number" step="any" inputmode="decimal" class="c-price" placeholder="Price" aria-label="Close price">' +
      '<input type="number" step="any" inputmode="decimal" class="c-lots" placeholder="Lots" aria-label="Close lots">' +
      '<div class="c-out num"><span class="c-pips">—</span><span class="c-pl">—</span></div>' +
      '<button type="button" class="c-remove" title="Remove this close" aria-label="Remove this close">&times;</button>';

    var type = row.querySelector(".c-type");
    var price = row.querySelector(".c-price");
    type.value = c ? c.type : nextUnusedTP();
    if(c){
      price.value = c.price === null ? "" : c.price;
      row.querySelector(".c-lots").value = c.lots === null ? "" : c.lots;
    }

    // SL closes at the stop, BE closes at entry.
    type.addEventListener("change", function(){
      if(type.value === "SL" && elSL.value !== "") price.value = elSL.value;
      else if(type.value === "BE" && elEntry.value !== "") price.value = elEntry.value;
      updateLive();
    });
    row.querySelector(".c-remove").addEventListener("click", function(){
      row.remove();
      updateLive();
    });

    elCloses.appendChild(row);
    return row;
  }

  btnAddClose.addEventListener("click", function(){
    var row = addCloseRow(null);
    updateLive();
    row.querySelector(".c-price").focus();
  });

  // ---- read + live readouts ----
  function readForm(){
    var bias = {};
    BIAS_FRAMES.forEach(function(frame){ bias[frame[0]] = segGet(elBias[frame[0]]); });
    return {
      date: elDate.value,
      closeDate: elCloseDate ? elCloseDate.value : "",
      session: segGet(elSession),
      pair: elPair.value,
      direction: segGet(elDirection),
      source: segGet(elSource),
      account: segGet(elAccount),
      status: segGet(elStatus),
      bias: bias,
      confirmation: elConfirmation.value.trim(),
      entry: num(elEntry.value),
      stopLoss: num(elSL.value),
      closes: closeRowEls().map(function(row){
        return {
          type: row.querySelector(".c-type").value,
          price: num(row.querySelector(".c-price").value),
          lots: num(row.querySelector(".c-lots").value)
        };
      }),
      lesson: elLesson.value.trim(),
      newIdea: elNewIdea.checked,
      grade: (segGet(elSource) === "Own Trade" || segGet(elSource) === "Brother") ? segGet(elGrade) : "",
      rr: (segGet(elSource) === "Own Trade" || segGet(elSource) === "Brother") && num(elRR.value) > 0 ? num(elRR.value) : null
    };
  }

  function editingTrade(){
    return editingId ? trades.find(function(x){ return x.id === editingId; }) || null : null;
  }

  // Fill the plan stop while the box is on auto, and offer to give the same
  // stop to the idea's other legs. Returns those legs.
  function updateStop(draft){
    var legs = ideaLegsFor(draft, trades, settings, editingTrade());
    var ready = draft.date && draft.pair && draft.direction && draft.source && draft.entry !== null;
    var plan = ready ? planStop(draft, legs, settings) : null;

    if(slAuto){
      elSL.value = plan ? plan.price : "";
      draft.stopLoss = plan ? plan.price : null;
    }
    if(slAuto && plan){
      elSLNote.textContent = plan.fromLeg ?
        "Auto: same stop as the other legs of this idea." :
        "Auto: " + plan.pips + " pips from the worst entry (" + plan.worst + ").";
    }else{
      elSLNote.textContent = slAuto ? "Auto-fills from entry, direction and source." : "";
    }

    var others = draft.stopLoss === null ? [] : legs.filter(function(l){ return num(l.stopLoss) !== draft.stopLoss; });
    elSLApplyWrap.hidden = others.length === 0;
    elSLApplyText.textContent = "Also set this stop on the other " +
      (others.length === 1 ? "leg" : others.length + " legs") + " of this idea";
    return legs;
  }

  // Grind Room / Institutional plan to 120 pips, the rest to 100.
  // Grind Room live can run to 150; IT/Own/Premium max 100.
  function maxStopFor(source){
    if(source === "Aaron") return SIZING_LIMITS.grindLiveStop[1];
    return source === "" ? MAX_STOP_PIPS : Math.max(MAX_STOP_PIPS, planStopPips(source, settings));
  }

  function updateLive(){
    elGradeWrap.hidden = segGet(elSource) !== "Own Trade" && segGet(elSource) !== "Brother";
    elRRWrap.hidden = elGradeWrap.hidden;
    var draft = readForm();
    // Loss protocol and lot sizes come from the trade's own account.
    var formAcc = draft.account || sizingAccount();
    formDerived = deriveAccount(formAcc);
    updateStop(draft);
    var calc = tradeCalc(draft, settings);
    // Signed pips mean nothing until a direction is picked.
    var hasDir = draft.direction !== "";

    if(calc.slPips === null) elSLPips.textContent = "—";
    else elSLPips.textContent = (hasDir ? fmtPips(calc.slPips) : calc.stopDistance.toFixed(1)) + " pips";
    elRRPlan.innerHTML = rrPlanText(draft, calc);

    var warnings = [];
    var maxStop = maxStopFor(draft.source);
    if(calc.stopDistance !== null && calc.stopDistance > maxStop){
      warnings.push("Stop is " + calc.stopDistance.toFixed(1) + " pips — the rule is " + maxStop + " maximum.");
    }
    if(draft.confirmation === ""){
      warnings.push("No confirmation written. No valid confirmation = no trade.");
    }
    if(!editingTrade()){
      var protW = lossProtocol(formDerived, todayStr());
      if(draft.source === "Own Trade" && protW.ownDoneToday) warnings.push("Own trade hit a full stop today — no more own trades today (signals are fine).");
    }
    elWarnings.innerHTML = warnings.map(function(w){
      return '<div class="warn">' + escapeHtml(w) + "</div>";
    }).join("");

    if(draft.source === "" || !(calc.stopDistance > 0)){
      elSizeHint.textContent = "Size: pick a source and enter entry + stop.";
    }else{
      var prot = lossProtocol(formDerived, todayStr());
      var riskPct = round2(riskPctForSource(draft.source, settings) * prot.riskMult);
      if(riskPct !== null){
      var size = sizeFor(prot.sizingBalance, riskPct, calc.stopDistance, calc.spec.usdPerPip);
      var plans = sizingPlans(prot.sizingBalance, settings, calc.spec.usdPerPip, prot.riskMult);
      var layered = draft.source === "Own Trade" ? "3 entries: " + fmtLots(plans.own.three.lots) + " each" :
        draft.source === "Brother" ? "3 entries: " + fmtLots(plans.brother.three.lots) + " each" :
        draft.source === "Premium" ? "3 entries: " + fmtLots(plans.premium.three.lots) + " each" :
        draft.source === "Lina" ? "3 entries: " + fmtLots(plans.lina.three.lots) + " each" :
        draft.source === "Aaron" ? "signal 5 together: " + fmtLots(plans.grindSignal.plan.lots) + " each · live 8 legs: " + fmtLots(plans.grindLive.plan.lots) + " each" :
        draft.source === "Thomas" ? "3 entries: " + fmtLots(plans.inst.three.lots) + " each" : "";
      elSizeHint.innerHTML =
        "1 entry: <strong>" + (size ? fmtLots(size.lots) + " lots · " + escapeHtml(fmtUsd(size.risk)) + " risk" : "—") + "</strong> " +
        "(" + riskPct + "% of " + (multiAccount() ? escapeHtml(accountName(formAcc)) + "'s " : "") + escapeHtml(fmtUsd(prot.sizingBalance)) + " at " + calc.stopDistance.toFixed(1) + " pips" +
        ")" +
        (layered ? " · " + escapeHtml(layered) + " (Position Sizing has the full plan)" : "");
      }
    }


    elPlanHint.hidden = true;
    var rows = closeRowEls();
    rows.forEach(function(row, i){
      var c = calc.closes[i];
      row.querySelector(".c-pips").textContent = hasDir && c.pips !== null ? fmtPips(c.pips) + " pips" : "—";
      row.querySelector(".c-pl").innerHTML = hasDir ? fmtMoney(c.pl) : "—";
    });
    elStatusHint.textContent = draft.status === "Open" ?
      "Open trades can have blank or partial closes and count in no stats until marked Closed." :
      "Closed needs at least one close, each with a price and lots.";
    elClosesEmpty.hidden = rows.length > 0;
    elCloseTotals.innerHTML = rows.length === 0 ? "" :
      "Total: " + fmtLots(calc.lots) + " lots · " + (hasDir ? fmtMoney(calc.pl) : "—") +
      (hasDir && calc.commission > 0 && calc.pl !== null ? ' <span class="hint">(after ' + escapeHtml(fmtUsd(calc.commission)) + " commission)</span>" : "");
  }

  // Target and R levels for a planned R:R: where 1R (the usual BE point),
  // 2R, ... and the target sit for this entry and stop.
  function rrPlanText(draft, calc){
    if(!draft.rr) return "Set the R:R you're aiming for (e.g. 3 = 1:3) to see the target and the 1R / 2R levels.";
    if(!draft.direction || draft.entry === null || !(calc.stopDistance > 0)) return "Target 1:" + draft.rr + " — enter direction, entry and stop to see the levels.";
    var d = dirSign(draft.direction), step = calc.stopDistance * calc.spec.pipSize, dp = calc.spec.priceDp;
    var lv = [];
    for(var r = 1; r < draft.rr && r <= 10; r++) lv.push(r + "R " + (draft.entry + d * r * step).toFixed(dp));
    var tp = draft.entry + d * draft.rr * step;
    return "<strong>Target 1:" + draft.rr + " → TP " + tp.toFixed(dp) + "</strong> (" + fmtPips(round2(draft.rr * calc.stopDistance)) + " pips)" +
      (lv.length ? " · " + escapeHtml(lv.join(" · ")) : "");
  }

  function renderForm(){
    // Keep the chosen pair unless it has since been removed or renamed in
    // Settings (a trade being edited falls back to its own pair).
    var keep = elPair.value;
    var editing = editingId ? trades.find(function(x){ return x.id === editingId; }) : null;
    var listed = settings.pairs.some(function(p){ return p.pair === keep; });
    if(!listed && !(editing && editing.pair === keep)) keep = editing ? editing.pair : "";
    refreshPairOptions(keep);
    refreshAccountChoices();
    // A new trade starts on the account shown at the top.
    if(!editing && !segGet(elAccount) && validActive()) segSet(elAccount, validActive());
    updateLive();
  }
  renderers["new"] = renderForm;

  // Runs before the form's own input handler (target before bubbling).
  elSL.addEventListener("input", function(){ slAuto = elSL.value === ""; });
  form.addEventListener("input", updateLive);

  // ---- reset / fill ----
  function clearInvalid(){
    elFormError.hidden = true;
    Array.prototype.forEach.call(form.querySelectorAll(".invalid"), function(el){
      el.classList.remove("invalid");
    });
  }

  function resetForm(){
    pendingTime = "";
    if(typeof pendingTime !== "undefined") pendingTime = "";
    editingId = null;
    fillSeg(elSource, SOURCES);
    form.reset();
    clearInvalid();
    elDate.value = todayStr(); if(elCloseDate) elCloseDate.value = "";
    refreshPairOptions("");
    [elDirection, elSession, elSource, elGrade].forEach(function(seg){ segSet(seg, ""); });
    refreshAccountChoices();
    segSet(elAccount, validActive() || (settings.accounts.length === 1 ? settings.accounts[0].id : ""));
    segSet(elStatus, "Open");

    BIAS_FRAMES.forEach(function(frame){ segSet(elBias[frame[0]], ""); });
    elCloses.innerHTML = "";
    slAuto = true;
    elSLApply.checked = true;
    elFormTitle.textContent = "Log Trade";
    btnSubmit.textContent = "Save Trade";
    btnCancelEdit.hidden = true;
    updateLive();
  }

  function fillFormFromTrade(t){
    elDate.value = t.date; if(elCloseDate) elCloseDate.value = t.closeDate || "";
    refreshPairOptions(t.pair);
    segSet(elDirection, t.direction);
    segSet(elSession, t.session);
    // An old source (e.g. AJ) is offered only while editing a trade that has it.
    fillSeg(elSource, OLD_SOURCES.indexOf(t.source) !== -1 ? SOURCES.concat([t.source]) : SOURCES);
    segSet(elSource, t.source);
    segSet(elGrade, t.grade || "");
    elRR.value = t.rr === null || t.rr === undefined ? "" : t.rr;
    refreshAccountChoices();
    segSet(elAccount, accountIdOf(t, settings));
    segSet(elStatus, tradeCalc(t, settings).isOpen ? "Open" : "Closed");
    BIAS_FRAMES.forEach(function(frame){ segSet(elBias[frame[0]], t.bias[frame[0]]); });
    elConfirmation.value = t.confirmation;
    elEntry.value = t.entry === null ? "" : t.entry;
    elSL.value = t.stopLoss === null ? "" : t.stopLoss;
    // A stored stop is kept as typed; a trade saved without one gets the plan stop.
    slAuto = t.stopLoss === null;
    elCloses.innerHTML = "";
    t.closes.forEach(addCloseRow);
    elLesson.value = t.lesson;
    elNewIdea.checked = !!t.newIdea;
  }

  // A "Taken live" backtest entry -> a new trade in the Log Trade form, so the
  // live trade only needs its lots and closes. Nothing is saved until you save it.
  function tradeFromBacktest(x){
    var map = { "Bull": "Bullish", "Bear": "Bearish", "Weak bull": "Weak bull", "Weak bear": "Weak bear" };
    var b = sbBiasAt(x), c = sbCalc(x);
    var bias = { daily: map[b["1D"]] || "", h4: map[b["4H"]] || "", h1: map[b["1H"]] || "", m15: map[b["15M"]] || "" };
    var slot = function(k){ return k ? sbSlotName(k) + (sbSlotText(x.liq[k]) ? " (" + sbSlotText(x.liq[k]) + ")" : "") : ""; };
    var conf = [
      c.trend + (c.mixed && c.trend !== "No bias" ? " (tied bias)" : ""),
      x.confluences.length ? "Confluences: " + x.confluences.join(", ") : "",
      x.sweepSlot ? "Swept: " + slot(x.sweepSlot) : "",
      x.smt.length ? "SMT: " + x.smt.join(", ") + (x.smtTf ? " (" + x.smtTf + ")" : "") : "",
      x.fvgTfs.length ? "HTF FVG: " + x.fvgTfs.join("/") : "",
      x.confirms.length ? "Confirmation: " + x.confirms.join(", ") : "",
      x.slReason ? "SL: " + x.slReason : "",
      x.tp !== null ? "TP " + x.tp + (x.tpSlot ? " — " + (x.tpSlot === "other" ? "other" : slot(x.tpSlot)) : "") : ""
    ].filter(Boolean).join("\n");
    var pair = (settings.pairs || []).map(function(p){ return p.pair; }).filter(function(p){ return /XAU/i.test(p); })[0] || "XAUUSD";
    return normalizeTrade({ date: x.date, time: sbTime(x.time), session: sbSessionOf(x), pair: pair, direction: x.direction, source: "Own Trade",
      account: validActive() || (settings.accounts && settings.accounts[0] ? settings.accounts[0].id : ""), bias: bias, confirmation: conf,
      entry: x.entry, stopLoss: x.sl, closes: [], lesson: x.notes || "", grade: x.grade, rr: c.rr ? Math.round(c.rr * 100) / 100 : null });
  }
  var pendingTime = "";
  function openTradeFromBacktest(x){
    var t = tradeFromBacktest(x);
    resetForm();
    fillFormFromTrade(t);
    pendingTime = t.time;
    elFormTitle.textContent = "Log Trade — from backtest " + x.date + (x.time ? " " + x.time : "");
    showView("new");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // A 'Taken live' trade from the SMC session backtest → the Log Trade form,
  // with confirmation lines the rubric reads (With trend, Swept:, SMT:, HTF FVG:).
  function tradeFromSmc(s, e){
    var map = { "Bull": "Bullish", "Bear": "Bearish", "Weak bull": "Weak bull", "Weak bear": "Weak bear" };
    var c = smcCalc(s), x = c.list[s.entries.indexOf(e)] || {};
    var labels = { a1: "1st above", a2: "2nd above", b1: "1st below", b2: "2nd below" };
    var slot = function(k){ return labels[k] + (sbSlotText(s.liq[k]) ? " (" + sbSlotText(s.liq[k]) + ")" : ""); };
    var conf = [
      (x.trend || "") + (x.tied && x.trend !== "No bias" ? " (tied bias)" : ""),
      e.sweep ? "Swept: " + slot(e.sweep) : "",
      e.poi ? (e.poi === "FVG" || e.poi === "iFVG") && ["15M", "1H", "4H", "1D"].indexOf(e.poiTf) !== -1 ? "HTF FVG: " + e.poiTf + " " + e.poi : "POI: " + (e.poiTf ? e.poiTf + " " : "") + e.poi : "",
      e.smt.length ? "SMT: " + e.smt.join(", ") + (e.smtTf ? " (" + e.smtTf + ")" : "") : "",
      e.confirm ? "Confirmation: " + (e.confirmTf ? e.confirmTf + " " : "") + e.confirm : "",
      e.tp !== null ? "TP " + e.tp + (e.tpAt ? " — " + e.tpAt : "") : ""
    ].filter(Boolean).join("\n");
    var pair = (settings.pairs || []).map(function(p){ return p.pair; }).filter(function(p){ return /XAU/i.test(p); })[0] || "XAUUSD";
    return normalizeTrade({ date: s.date, time: sbTime(e.time), session: sessionForEntry(s.date, sbTime(e.time)) || (s.session === "NY" || s.session === "NYPM" ? "New York" : s.session), pair: pair, direction: e.dir, source: "Own Trade",
      account: validActive() || (settings.accounts && settings.accounts[0] ? settings.accounts[0].id : ""),
      bias: { daily: map[s.bias["1D"]] || "", h4: map[s.bias["4H"]] || "", h1: map[s.bias["1H"]] || "", m15: map[s.bias["15M"]] || "" }, confirmation: conf,
      entry: e.price, stopLoss: e.sl, closes: [], lesson: [e.note, e.steps.length ? "Management: " + stepsText(e) : ""].filter(Boolean).join("\n"), grade: e.grade, rr: x.plannedR || null });
  }
  function openTradeFromSmc(s, e){
    var t = tradeFromSmc(s, e);
    resetForm();
    fillFormFromTrade(t);
    pendingTime = t.time;
    elFormTitle.textContent = "Log Trade — from backtest " + s.date + (e.time ? " " + e.time : "");
    showView("new");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // A live ORB trade → the Log Trade form, so it's only typed once.
  function openTradeFromOrb(s, e){
    var c = orbCalc(s, e, FALLBACK_PIP_SIZE);
    var conf = ["ORB " + (s.session === "NY" ? "New York" : s.session) + (s.high !== null ? ": high " + s.high + ", low " + s.low : ""),
      e.setup || e.setupNote ? "Setup: " + [e.setup, e.setupNote].filter(Boolean).join(" — ") : "",
      e.trigger || e.triggerNote ? "Trigger: " + [e.trigger, e.triggerNote].filter(Boolean).join(" — ") : "", c.withBreak ? c.withBreak : "", c.vsMid ? "Price vs midline: " + c.vsMid : "",
      e.slAt || e.slNote ? "SL: " + [e.slAt, e.slNote].filter(Boolean).join(" — ") : "",
      e.tp !== null ? "TP " + e.tp + (e.target ? " — " + e.target : "") + (e.tpNote ? " — " + e.tpNote : "") : ""].filter(Boolean).join("\n");
    var pair = (settings.pairs || []).map(function(p){ return p.pair; }).filter(function(p){ return /XAU/i.test(p); })[0] || "XAUUSD";
    var t = normalizeTrade({ date: s.date, time: sbTime(e.time), session: sessionForEntry(s.date, sbTime(e.time)) || (s.session === "NY" || s.session === "NYPM" ? "New York" : s.session), pair: pair, direction: e.dir,
      source: "Own Trade", account: validActive() || (settings.accounts && settings.accounts[0] ? settings.accounts[0].id : ""),
      confirmation: conf, entry: e.price, stopLoss: e.sl, closes: [], lesson: [s.notes, (e.steps || []).length ? "SL moves: " + orbStepsText(e) : "", e.resultNote ? "How it played out: " + e.resultNote : ""].filter(Boolean).join("\n"),
      grade: e.grade, rr: c.plannedR || null });
    resetForm();
    fillFormFromTrade(t);
    pendingTime = t.time;
    elFormTitle.textContent = "Log Trade — from ORB Tester " + s.date + (e.time ? " " + e.time : "");
    showView("new");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function startEdit(id){
    var t = trades.find(function(x){ return x.id === id; });
    if(!t) return;
    resetForm();
    editingId = id;
    fillFormFromTrade(t);
    elFormTitle.textContent = "Edit Trade — " + t.date;
    btnSubmit.textContent = "Update Trade";
    btnCancelEdit.hidden = false;
    showView("new");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  btnClear.addEventListener("click", function(){ resetForm(); });
  btnCancelEdit.addEventListener("click", function(){
    resetForm();
    showView("list");
    window.scrollTo(0, 0);
  });

  // ---- save ----
  function validateForm(draft){
    var errors = [];
    function need(ok, el, msg){
      if(ok) return;
      el.classList.add("invalid");
      errors.push(msg);
    }
    need(draft.date !== "", elDate, "Date");
    need(draft.pair !== "", elPair, "Pair");
    need(draft.direction !== "", elDirection, "Direction");
    need(draft.session !== "", elSession, "Session");
    need(draft.account !== "", elAccount, "Account");
    need(draft.source !== "", elSource, "Source");
    need(draft.entry !== null, elEntry, "Entry");
    need(draft.status !== "", elStatus, "Status");

    var messages = errors.length ? ["Still needed: " + errors.join(", ") + "."] : [];

    // An Open trade counts in no stats, so its closes may be blank or partial.
    if(draft.status !== "Closed") return messages;

    if(draft.closes.length === 0){
      messages.push("A Closed trade needs at least one close — add one or mark the trade Open.");
    }
    // A half-filled close would count as a $0 close, so it can't be saved.
    var badRows = 0;
    closeRowEls().forEach(function(row, i){
      var c = draft.closes[i];
      var price = row.querySelector(".c-price"), lots = row.querySelector(".c-lots");
      if(c.price === null){ price.classList.add("invalid"); }
      if(c.lots === null || c.lots <= 0){ lots.classList.add("invalid"); }
      if(c.price === null || c.lots === null || c.lots <= 0) badRows++;
    });
    if(badRows){
      messages.push("Every close on a Closed trade needs a price and lots above 0 — fill it in, remove the row, or mark the trade Open.");
    }
    return messages;
  }

  form.addEventListener("submit", function(e){
    e.preventDefault();
    clearInvalid();

    var draft = readForm();
    var messages = validateForm(draft);
    if(messages.length){
      elFormError.textContent = messages.join(" ");
      elFormError.hidden = false;
      elFormError.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }

    var now = Date.now();
    var existing = editingId ? trades.find(function(x){ return x.id === editingId; }) : null;
    // One stop for the basket: optionally copy it onto the idea's other legs.
    if(draft.stopLoss !== null && !elSLApplyWrap.hidden && elSLApply.checked){
      ideaLegsFor(draft, trades, settings, existing).forEach(function(leg){
        if(num(leg.stopLoss) === draft.stopLoss) return;
        var i = trades.indexOf(leg);
        if(i !== -1) trades[i] = normalizeTrade(Object.assign({}, leg, { stopLoss: draft.stopLoss, updatedAt: now }));
      });
    }
    if(existing){
      draft.id = existing.id;
      draft.createdAt = existing.createdAt;
    }else{
      draft.id = makeId();
      draft.createdAt = now;
      if(pendingTime) draft.time = pendingTime;   // entry time carried over from a backtest copy
    }
    pendingTime = "";
    draft.updatedAt = now;
    // The form's fields on top of the stored trade, so fields the form
    // doesn't show (overDailyLimit, ...) are kept.
    var record = normalizeTrade(existing ? Object.assign({}, existing, draft) : draft);
    // A bot trade's MT5 net $ only holds while its closes are the bot's: change them by hand and the $ is worked out again
    if(existing && typeof existing.netUsd === "number" && JSON.stringify(existing.closes) !== JSON.stringify(record.closes)) delete record.netUsd;

    if(existing){
      trades[trades.indexOf(existing)] = record;
    }else{
      trades.push(record);
    }
    saveTrades();

    resetForm();
    showView("list");
    window.scrollTo(0, 0);                         // back to the top of the Trade Log, where the newest trades are
  });

  // ---------- trade log: filters ----------
  var ffSession = document.getElementById("ff-session");
  var ffSource = document.getElementById("ff-source");
  var ffDirection = document.getElementById("ff-direction");
  var ffResult = document.getElementById("ff-result");
  var ffFrom = document.getElementById("ff-from");
  var ffTo = document.getElementById("ff-to");
  var ffClear = document.getElementById("ff-clear");
  var RESULTS = ["Win", "Loss", "BE", "Open"];

  function fillFilter(el, options){
    el.innerHTML = '<option value="">All</option>' + options.map(function(o){
      return "<option>" + escapeHtml(o) + "</option>";
    }).join("");
  }
  fillFilter(ffSession, SESSIONS);
  fillFilter(ffSource, ALL_SOURCES.concat(["Systems"]));   // "Systems" = only trades with a system tag (they also count as Own Trade)
  function srcMatch(t){ var v = ffSource.value; return !v || (v === "Systems" ? !!t.system : t.source === v); }
  fillFilter(ffDirection, DIRECTIONS);
  fillFilter(ffResult, RESULTS);

  [ffSession, ffSource, ffDirection, ffResult, ffFrom, ffTo, document.getElementById("ff-view")].forEach(function(el){
    el.addEventListener("change", renderTable);
  });
  ffClear.addEventListener("click", function(){
    [ffSession, ffSource, ffDirection, ffResult, ffFrom, ffTo].forEach(function(el){ el.value = ""; });
    renderTable();
  });

  function resultOf(calc, t){
    if(calc.pl === null) return "Open";
    var r = ideaResult({ pl: calc.pl, allBE: loggedBE(t) });
    return r === "W" ? "Win" : r === "L" ? "Loss" : "BE";
  }

  function matchesFilters(row){
    var t = row.trade;
    if(ffSession.value && t.session !== ffSession.value) return false;
    if(!srcMatch(t)) return false;
    if(ffDirection.value && t.direction !== ffDirection.value) return false;
    if(ffResult.value && resultOf(row.calc, row.trade) !== ffResult.value) return false;
    if(ffFrom.value && t.date < ffFrom.value) return false;
    if(ffTo.value && t.date > ffTo.value) return false;
    return true;
  }

  // ---------- trade log: table ----------
  var tableWrap = document.getElementById("table-wrap");
  var tableBody = document.getElementById("table-body");
  var emptyState = document.getElementById("empty-state");
  var expandedIds = new Set();
  var TABLE_COLUMNS = 11;
  var BIAS_CHIPS = [["daily", "D"], ["h4", "4H"], ["h1", "1H"], ["m15", "15"]];
  var BIAS_CLASS = { Bullish: "bull", Bearish: "bear", Ranging: "range", "Weak bull": "bull weak", "Weak bear": "bear weak" };

  function biasChips(bias){
    return '<span class="bias-chips">' + BIAS_CHIPS.map(function(c){
      var value = bias[c[0]];
      return '<span class="chip ' + (BIAS_CLASS[value] || "") + '" title="' + escapeHtml(c[1] + ": " + (value || "not set")) + '">' + c[1] + "</span>";
    }).join("") + "</span>";
  }

  function fmtRoi(rate){
    if(rate === null || rate === undefined || !isFinite(rate)) return "—";
    var v = pct1(rate);
    var cls = v > 0 ? "pos" : (v < 0 ? "neg" : "neutral");
    return '<span class="' + cls + '">' + (v > 0 ? "+" : "") + v.toFixed(1) + "%</span>";
  }

  function fmtDayLabel(date){
    return parseLocalDate(date).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  }

  function renderDayHeader(date, p){
    return '<tr class="day-row"><td colspan="' + TABLE_COLUMNS + '">' +
      '<span class="day-date">' + escapeHtml(fmtDayLabel(date)) + "</span>" +
      '<span class="day-stats">' + (p ?
        "Day P/L " + fmtMoney(p.pl) + ' <span class="day-sep">·</span> ROI ' + fmtRoi(p.roi) :
        '<span class="neutral">No closed trades</span>') + "</span>" +
    "</td></tr>";
  }

  function renderRow(r){
    var t = r.trade, c = r.calc;
    var open = expandedIds.has(t.id);
    return (
      '<tr class="trade-row' + (open ? " open" : "") + '" data-id="' + escapeHtml(t.id) + '">' +
        '<td class="r trade-no">' + r.n + "</td>" +
        '<td class="col-date">' + escapeHtml(t.date) + (t.time ? ' <span class="muted">' + escapeHtml(t.time) + "</span>" : "") + "</td>" +
        "<td>" + escapeHtml(t.session) + "</td>" +
        '<td class="' + (t.direction === "Buy" ? "dir-buy" : "dir-sell") + '">' + escapeHtml(t.direction) + "</td>" +
        "<td>" + escapeHtml(t.source) + (t.system ? ' <span class="grade-tag sys-tag" title="' + escapeHtml(t.system) + '">System</span>' : "") + (t.grade ? ' <span class="grade-tag">' + escapeHtml(t.grade) + "</span>" : "") +
          (t.rr ? ' <span class="grade-tag rr-tag">1:' + escapeHtml(String(t.rr)) + "</span>" : "") +
          (multiAccount() && !validActive() ? '<span class="acct-tag">' + escapeHtml(accountName(r.account)) + "</span>" : "") + "</td>" +
        "<td>" + biasChips(t.bias) + "</td>" +
        '<td class="r">' + fmtPrice(t.entry, c.spec) + "</td>" +
        '<td class="r">' + fmtPips(c.slPips) + "</td>" +
        '<td class="r">' + (c.isOpen ? "—" : fmtLots(c.lots)) + "</td>" +
        '<td class="r">' + (c.isOpen ? '<span class="badge">Open</span>' : fmtMoney(c.pl)) + "</td>" +
        '<td class="r">' + r.idea + "</td>" +
      "</tr>" +
      '<tr class="detail-row"' + (open ? "" : " hidden") + ">" +
        '<td colspan="' + TABLE_COLUMNS + '">' + (open ? renderDetail(r) : "") + "</td>" +
      "</tr>"
    );
  }

  function renderDetail(r){
    var t = r.trade, c = r.calc;

    var meta =
      "<span>Pair <b>" + escapeHtml(t.pair) + "</b></span>" +
      (multiAccount() ? "<span>Account <b>" + escapeHtml(accountName(r.account)) + "</b></span>" : "") +
      "<span>Stop loss <b>" + fmtPrice(t.stopLoss, c.spec) + "</b></span>";

    var closes = "";
    if(c.isOpen){
      closes = '<div class="detail-block hint">' + (c.closes.length ?
        "This trade is Open — not counted in any stats until marked Closed via Edit." :
        "No closes yet — this trade is Open. Add closes via Edit.") + "</div>";
    }
    if(c.closes.length){
      closes +=
        '<table class="closes-table num">' +
          '<thead><tr><th>Type</th><th class="r">Price</th><th class="r">Lots</th><th class="r">Pips</th><th class="r">$</th></tr></thead>' +
          "<tbody>" + c.closes.map(function(cl){
            return "<tr>" +
              "<td>" + escapeHtml(cl.type) + "</td>" +
              '<td class="r">' + fmtPrice(cl.price, c.spec) + "</td>" +
              '<td class="r">' + fmtLots(cl.lots) + "</td>" +
              '<td class="r">' + fmtPips(cl.pips) + "</td>" +
              '<td class="r">' + fmtMoney(cl.pl) + "</td>" +
            "</tr>";
          }).join("") + "</tbody>" +
          '<tfoot><tr><td>Total</td><td></td><td class="r">' + fmtLots(c.lots) + '</td><td></td><td class="r">' + fmtMoney(c.pl) + "</td></tr></tfoot>" +
        "</table>";
    }

    function block(label, text){
      return '<div class="detail-block"><div class="d-label">' + label + '</div><div class="d-value">' +
        (text ? escapeHtml(text) : '<span class="neutral">—</span>') + "</div></div>";
    }

    return (
      '<div class="detail-inner">' +
        '<div class="detail-meta num">' + meta + "</div>" +
        closes +
        block("Confirmation", t.confirmation) +
        block("Mistake / Lesson", t.lesson) +
        '<div class="detail-actions">' +
          '<button type="button" class="small edit-btn">Edit</button>' +
          '<button type="button" class="small danger delete-btn">Delete</button>' +
        "</div>" +
      "</div>"
    );
  }

  // ---------- trade log: ideas view ----------
  // One row per idea: how big the idea really was against the plan risk for
  // its source. Uses the same filters (Result filters the idea's result).
  var ffView = document.getElementById("ff-view");
  var ideaWrap = document.getElementById("idea-wrap");
  var ideaBody = document.getElementById("idea-body");
  var ideaSummary = document.getElementById("idea-summary");
  function ideaRows(d){
    var map = {}, order = [];
    d.rows.forEach(function(r){
      var t = r.trade;
      if(ffSession.value && t.session !== ffSession.value) return;
      if(!srcMatch(t)) return;
      if(ffDirection.value && t.direction !== ffDirection.value) return;
      if(ffFrom.value && t.date < ffFrom.value) return;
      if(ffTo.value && t.date > ffTo.value) return;
      var g = map[r.idea];
      if(!g){ g = map[r.idea] = { id: r.idea, date: t.date, source: t.source, dir: t.direction, legs: 0, lots: 0, riskSL: 0, pl: 0, open: false }; order.push(g); }
      g.legs++;
      g.lots += r.calc.lots || 0;
      if(r.calc.slPips !== null && r.calc.slPips < 0) g.riskSL += Math.abs(r.calc.slPips) * (r.calc.lots || 0) * r.calc.spec.usdPerPip;
      if(r.calc.pl === null) g.open = true; else g.pl += r.calc.pl;
      if(!loggedBE(t)) g.notBE = true;
    });
    return order.map(function(g){
      var idea = d.ideaById[g.id] || {};
      var bal = idea.balanceBefore > 0 ? idea.balanceBefore : null;
      g.plan = riskPctForSource(g.source, settings, bal);
      g.riskPct = bal ? g.riskSL / bal * 100 : null;
      g.plPct = bal ? g.pl / bal * 100 : null;
      g.r = g.riskSL > 0 && !g.open ? g.pl / g.riskSL : null;
      var gr = ideaResult({ pl: g.pl, allBE: !g.notBE });
      g.result = g.open ? "Open" : gr === "W" ? "Win" : gr === "L" ? "Loss" : "BE";
      // Over plan: the stop risked more than the plan, or the loss was bigger
      // than it (0.5% slack for rounding).
      var lim = g.plan === null ? null : g.plan + 0.5;
      g.over = lim !== null && ((g.riskPct !== null && g.riskPct > lim) || (g.plPct !== null && -g.plPct > lim));
      return g;
    }).filter(function(g){ return !ffResult.value || g.result === ffResult.value; });
  }
  function renderIdeas(d){
    var list = ideaRows(d).reverse();
    var pct = function(v){ return v === null ? "—" : v.toFixed(1) + "%"; };
    ideaBody.innerHTML = list.map(function(g){
      var check = g.plan === null ? '<span class="neutral">—</span>' :
        g.over ? '<span class="chk over">Over plan</span>' : '<span class="chk ok">Within plan</span>';
      return "<tr>" +
        '<td class="r">' + g.id + "</td>" +
        '<td class="col-date">' + escapeHtml(g.date) + "</td>" +
        "<td>" + escapeHtml(g.source) + "</td>" +
        "<td>" + escapeHtml(g.dir) + "</td>" +
        '<td class="r">' + g.legs + "</td>" +
        '<td class="r">' + fmtLots(round2(g.lots)) + "</td>" +
        '<td class="r">' + (g.plan === null ? "—" : g.plan + "%") + "</td>" +
        '<td class="r">' + (g.riskSL > 0 ? escapeHtml(fmtUsd(round2(g.riskSL))) + ' <span class="neutral">' + pct(g.riskPct) + "</span>" : '<span class="neutral">—</span>') + "</td>" +
        '<td class="r">' + (g.open ? '<span class="neutral">open</span>' : fmtMoney(round2(g.pl)) + ' <span class="neutral">' + pct(g.plPct) + "</span>") + "</td>" +
        '<td class="r">' + (g.r === null ? "—" : (g.r > 0 ? "+" : "") + g.r.toFixed(2) + "R") + "</td>" +
        '<td><span class="res res-' + g.result.toLowerCase() + '">' + g.result + "</span></td>" +
        "<td>" + check + "</td>" +
      "</tr>";
    }).join("");
    var W = list.filter(function(g){ return g.result === "Win"; }).length,
        L = list.filter(function(g){ return g.result === "Loss"; }).length,
        B = list.filter(function(g){ return g.result === "BE"; }).length,
        O = list.filter(function(g){ return g.over; }).length;
    ideaSummary.innerHTML = list.length ? "<strong>" + list.length + "</strong> ideas · " + W + " won · " + L + " lost · " + B + " BE · " +
      (O ? '<span class="chk over">' + O + " over plan</span>" : '<span class="chk ok">all within plan</span>') +
      '<span class="neutral"> — risk at SL uses the stop logged on each leg; plan % is your current setting for that source.</span>' : "";
    ideaWrap.hidden = list.length === 0;
    emptyState.hidden = list.length !== 0;
    emptyState.textContent = list.length ? "" : (d.rows.length ? "No ideas match these filters." : 'No trades logged yet. Log your first trade from the "+ Log Trade" tab.');
  }

  function renderTable(){
    var d = deriveView();
    var ideasMode = ffView.value === "ideas";
    if(ideasMode){ tableWrap.hidden = true; renderIdeas(d); return; }
    ideaWrap.hidden = true; ideaSummary.innerHTML = "";
    // Newest first; the # column keeps the chronological number from derive().
    var list = d.rows.filter(matchesFilters).sort(function(a, b){ var x = plDateOf(a.trade), y = plDateOf(b.trade); return x < y ? 1 : x > y ? -1 : b.n - a.n; });

    // A header row before each day: that day's P/L and return on the
    // balance it started with (all of the day's closed trades, not just
    // the ones the filters show).
    var days = {};
    periodReturns(d, "day").forEach(function(p){ days[p.key] = p; });
    var html = "", lastDate = null;
    list.forEach(function(r){
      if(plDateOf(r.trade) !== lastDate){
        lastDate = plDateOf(r.trade);
        html += renderDayHeader(lastDate, days[lastDate]);
      }
      html += renderRow(r);
    });
    tableBody.innerHTML = html;
    tableWrap.hidden = list.length === 0;
    emptyState.hidden = list.length !== 0;
    if(d.rows.length === 0){
      emptyState.textContent = 'No trades logged yet. Log your first trade from the "+ Log Trade" tab.';
    }else if(list.length === 0){
      emptyState.textContent = "No trades match these filters.";
    }else{
      emptyState.textContent = "";
    }
  }
  renderers.list = renderTable;

  function deleteTrade(id){
    var ok = window.confirm("Delete this trade? This cannot be undone.");
    if(!ok) return;
    trades = trades.filter(function(t){ return t.id !== id; });
    expandedIds.delete(id);
    if(editingId === id) resetForm();
    saveTrades();
    renderTable();
  }

  tableBody.addEventListener("click", function(ev){
    var detail = ev.target.closest("tr.detail-row");
    if(detail){
      var id = detail.previousElementSibling.dataset.id;
      if(ev.target.closest(".edit-btn")) startEdit(id);
      else if(ev.target.closest(".delete-btn")) deleteTrade(id);
      return;
    }
    var row = ev.target.closest("tr.trade-row");
    if(!row) return;
    if(expandedIds.has(row.dataset.id)) expandedIds.delete(row.dataset.id);
    else expandedIds.add(row.dataset.id);
    renderTable();
  });

  // ---------- dashboard ----------
  var dashEmpty = document.getElementById("dash-empty");
  var dashBody = document.getElementById("dash-body");
  var elEquityChart = document.getElementById("equity-chart");
  var elEquityReadout = document.getElementById("equity-readout");

  function fmtPct(v){
    if(v === null || v === undefined || !isFinite(v)) return "—";
    return pct1(v).toFixed(1) + "%";
  }

  function fmtRatio(v){
    if(v === null || v === undefined || !isFinite(v)) return "—";
    return v.toFixed(2);
  }

  function statCard(key, label, valueHtml, sub){
    return (
      '<div class="stat-card" data-stat="' + key + '">' +
        '<span class="label">' + escapeHtml(label) + "</span>" +
        '<div class="value">' + valueHtml + "</div>" +
        (sub ? '<div class="sub">' + escapeHtml(sub) + "</div>" : "") +
      "</div>"
    );
  }

  // Own & brother trades with a planned R:R: what was planned vs what the
  // closes actually made (in R) and how often the target was reached.
  function rrSummary(d){
    var rows = viewTrades(trades, settings, validActive()).filter(function(t){ return t.rr && (t.source === "Own Trade" || t.source === "Brother"); });
    var done = [];
    rows.forEach(function(t){
      var c = tradeCalc(t, settings);
      if(c.isOpen || !(c.stopDistance > 0)) return;
      var lots = 0, wp = 0, best = null;
      c.closes.forEach(function(x){
        if(x.pips === null || !(num(x.lots) > 0)) return;
        lots += num(x.lots); wp += x.pips * num(x.lots);
        best = best === null ? x.pips : Math.max(best, x.pips);
      });
      if(!lots) return;
      done.push({ plan: t.rr, real: wp / lots / c.stopDistance, hit: best !== null && best >= t.rr * c.stopDistance * 0.98 });
    });
    if(!done.length) return "<p class=\"hint\">Planned R:R — set a target R:R on own and brother trades in Log Trade and this shows planned vs realised R.</p>";
    var avg = function(a){ return a.reduce(function(x, y){ return x + y; }, 0) / a.length; };
    return "<p class=\"hint\"><strong>Planned R:R</strong> (own &amp; brother, " + done.length + " closed trade" + (done.length === 1 ? "" : "s") + "): " +
      "avg plan 1:" + avg(done.map(function(x){ return x.plan; })).toFixed(1) +
      " · avg realised " + avg(done.map(function(x){ return x.real; })).toFixed(2) + "R" +
      " · target reached " + Math.round(100 * done.filter(function(x){ return x.hit; }).length / done.length) + "%</p>";
  }

  function groupTable(el, firstHeader, groups){
    el.innerHTML =
      "<thead><tr><th>" + firstHeader + "</th><th>Trades</th><th>Net P/L</th><th>Avg P/L</th></tr></thead>" +
      "<tbody>" + groups.map(function(g){
        return '<tr data-group="' + escapeHtml(g.name) + '">' +
          "<td>" + escapeHtml(g.name) + "</td>" +
          "<td>" + g.trades + "</td>" +
          "<td>" + (g.trades ? fmtMoney(g.net) : "—") + "</td>" +
          "<td>" + (g.trades ? fmtMoney(round2(g.avg)) : "—") + "</td>" +
        "</tr>";
      }).join("") + "</tbody>";
  }

  function winLossCards(prefix, s, countLabel){
    return (
      statCard(prefix + "count", countLabel, String(s.count)) +
      statCard(prefix + "wins", "Wins", String(s.wins)) +
      statCard(prefix + "losses", "Losses", String(s.losses)) +
      statCard(prefix + "winRate", "Win rate (excl. BE)", fmtPct(s.winRate))
    );
  }

  function avgCards(prefix, s){
    return (
      statCard(prefix + "avgWin", "Avg win", s.avgWin === null ? "—" : fmtMoney(round2(s.avgWin))) +
      statCard(prefix + "avgLoss", "Avg loss", s.avgLoss === null ? "—" : fmtMoney(round2(s.avgLoss)))
    );
  }

  function ratioCards(prefix, s){
    return (
      statCard(prefix + "ratio", "Win/loss size ratio", fmtRatio(s.ratio), "avg win ÷ avg loss") +
      statCard(prefix + "breakeven", "Breakeven win rate", fmtPct(s.breakevenWinRate), "needed at this ratio")
    );
  }

  function returnCard(key, label, p, sub){
    return statCard(key, label, p ? fmtMoney(p.pl) + ' <span class="roi">' + fmtRoi(p.roi) + "</span>" : "—", sub);
  }

  function compoundCard(key, label, c, unit){
    return statCard(key, label, c ? fmtRoi(c.roi) : "—", c ? "steady rate over " + c.count + " " + unit + ", losses included" : "");
  }

  function returnsTable(el, firstHeader, periods, labelFn){
    el.innerHTML =
      "<thead><tr><th>" + firstHeader + "</th><th>Start balance</th><th>P/L</th><th>ROI</th></tr></thead>" +
      "<tbody>" + periods.slice().reverse().map(function(p){
        return "<tr><td>" + escapeHtml(labelFn(p.key)) + "</td>" +
          "<td>" + escapeHtml(fmtUsd(p.startBalance)) + "</td>" +
          "<td>" + fmtMoney(p.pl) + "</td>" +
          "<td>" + fmtRoi(p.roi) + "</td></tr>";
      }).join("") + "</tbody>";
  }

  function renderReturns(d){
    var days = periodReturns(d, "day"), weeks = periodReturns(d, "week"), months = periodReturns(d, "month");
    var today = todayStr();
    function find(list, key){ return list.filter(function(p){ return p.key === key; })[0] || null; }
    var thisDay = find(days, today);
    var thisWeek = find(weeks, PERIOD_KEY.week(today));
    var thisMonth = find(months, PERIOD_KEY.month(today));
    var base = d.account.deposited;
    var lifetime = { pl: d.account.closedPL, roi: base > 0 ? d.account.closedPL / base : null };
    var avgDay = averageReturn(days), avgWeek = averageReturn(weeks), avgMonth = averageReturn(months);

    document.getElementById("dash-returns").innerHTML =
      returnCard("today", "Today", thisDay, thisDay ? "" : "no closed trades today") +
      returnCard("week", "This week", thisWeek, thisWeek ? "" : "no closed trades this week") +
      returnCard("month", "This month", thisMonth, thisMonth ? "" : "no closed trades this month") +
      returnCard("lifetime", "Lifetime", lifetime, "on " + fmtUsd(base) + " deposited") +
      returnCard("avgDay", "Avg trading day", avgDay, avgDay ? "over " + avgDay.count + " days" : "") +
      returnCard("avgWeek", "Avg week", avgWeek, avgWeek ? "over " + avgWeek.count + " weeks" : "") +
      returnCard("avgMonth", "Avg month", avgMonth, avgMonth ? "over " + avgMonth.count + " months" : "") +
      compoundCard("compWeek", "Compounded / week", compoundedRate(d, weeks, "week"), "weeks") +
      compoundCard("compMonth", "Compounded / month", compoundedRate(d, months, "month"), "months");

    returnsTable(document.getElementById("dash-months"), "Month", months, function(k){
      return parseLocalDate(k + "-01").toLocaleDateString("en-GB", { month: "long", year: "numeric" });
    });
    returnsTable(document.getElementById("dash-weeks"), "Week of", weeks, function(k){
      return parseLocalDate(k).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
    });
  }

  function renderDash(){
    var d = deriveView();
    var s = dashboardStats(d);

    // Net P/L, balance and the equity curve come from closed trades, so show
    // the dashboard as soon as one trade is closed, even if its idea isn't.
    var none = s.core.closedTrades === 0;
    dashEmpty.hidden = !none;
    dashBody.hidden = none;
    if(none) return;

    var c = s.core;
    document.getElementById("dash-core").innerHTML =
      winLossCards("", c, "Closed ideas") +
      statCard("be", "Breakeven", String(c.be)) +
      statCard("net", "Net P/L", fmtMoney(c.net), "all closed trades") +
      statCard("balance", "Balance", escapeHtml(fmtUsd(c.balance))) +
      avgCards("", c) +
      statCard("biggestWin", "Best idea", c.biggestWin === null ? "—" : fmtMoney(c.biggestWin)) +
      statCard("biggestLoss", "Worst idea", c.biggestLoss === null ? "—" : fmtMoney(c.biggestLoss)) +
      ratioCards("", c);

    var coreNote = document.getElementById("dash-core-note");
    coreNote.hidden = c.openIdeas === 0;
    coreNote.innerHTML = c.openIdeas === 0 ? "" :
      c.openIdeas + (c.openIdeas === 1 ? " idea is" : " ideas are") + " still open and not counted in the idea stats. " +
      (c.openIdeasClosedTrades ?
        "Closed trades in open ideas (" + c.openIdeasClosedTrades + ") add " + fmtMoney(c.openIdeasPL) + ", which is included in Net P/L and Balance." :
        "No trades in open ideas are closed yet.");

    var verdict = document.getElementById("dash-verdict");
    verdict.textContent = c.verdict;
    verdict.className = "verdict" + (c.verdict === "Profitable so far" ? " good" : (c.verdict === "Losing so far" ? " bad" : ""));

    renderReturns(d);

    groupTable(document.getElementById("dash-session"), "Session", s.bySession);

    var gradeRows = s.byGrade.filter(function(g){ return g.ideas || g.name !== "Not graded"; });
    document.getElementById("dash-grade").innerHTML =
      "<thead><tr><th>Grade</th><th>Ideas</th><th>Wins</th><th>Losses</th><th>BE</th><th>Win rate (excl. BE)</th><th>Net P/L</th><th>Avg P/L</th></tr></thead>" +
      "<tbody>" + gradeRows.map(function(g){
        return "<tr><td>" + escapeHtml(g.name) + "</td><td>" + g.ideas + "</td><td>" + g.wins + "</td><td>" + g.losses + "</td><td>" + g.be + "</td>" +
          "<td>" + fmtPct(g.winRate) + "</td><td>" + (g.ideas ? fmtMoney(g.net) : "—") + "</td><td>" + (g.ideas ? fmtMoney(round2(g.avg)) : "—") + "</td></tr>";
      }).join("") + "</tbody>";

    document.getElementById("dash-rr").innerHTML = rrSummary(d);

    document.getElementById("dash-source").innerHTML =
      "<thead><tr><th>Source</th><th>Ideas</th><th>Wins</th><th>Losses</th><th>BE</th><th title='Wins ÷ (wins + losses); breakeven ideas (within $1 of zero) are left out'>Win rate (excl. BE)</th><th>Net P/L</th><th>Avg P/L</th></tr></thead>" +
      "<tbody>" + s.bySource.map(function(g){
        return '<tr data-group="' + escapeHtml(g.name) + '">' +
          "<td>" + escapeHtml(g.name) + "</td>" +
          "<td>" + g.ideas + "</td>" +
          "<td>" + g.wins + "</td>" +
          "<td>" + g.losses + "</td>" +
          "<td>" + g.be + "</td>" +
          "<td>" + fmtPct(g.winRate) + "</td>" +
          "<td>" + (g.ideas ? fmtMoney(g.net) : "—") + "</td>" +
          "<td>" + (g.ideas ? fmtMoney(round2(g.avg)) : "—") + "</td>" +
        "</tr>";
      }).join("") + "</tbody>";

    renderEquity(s.equity, d.account.stopLine);
  }
  renderers.dash = renderDash;

  // ---- equity curve (inline SVG, drawn at the container's real pixel width
  //      so the text stays readable on a phone) ----
  function niceStep(range, targetTicks){
    var raw = range / targetTicks;
    var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var f = raw / mag;
    return (f <= 1 ? 1 : (f <= 2 ? 2 : (f <= 5 ? 5 : 10))) * mag;
  }

  function fmtAxisUsd(v, step){
    var digits = step < 1 ? 2 : 0;
    return (v < 0 ? "-" : "") + "$" + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function renderEquity(points, stopLine){
    var W = elEquityChart.clientWidth || 600;
    var H = W < 500 ? 220 : 260;
    var N = points.length - 1;

    var values = points.map(function(p){ return p.balance; }).concat([stopLine]);
    var lo = Math.min.apply(null, values), hi = Math.max.apply(null, values);
    var pad = (hi - lo) * 0.08 || 1;
    var step = niceStep(hi - lo + pad * 2, 4);
    var y0 = Math.floor((lo - pad) / step) * step;
    var y1 = Math.ceil((hi + pad) / step) * step;

    var ticks = [];
    for(var v = y0; v <= y1 + step / 1000; v += step) ticks.push(v);
    var longest = Math.max.apply(null, ticks.map(function(t){ return fmtAxisUsd(t, step).length; }));

    var mL = longest * 6.6 + 14, mR = 14, mT = 12, mB = 40;
    var pw = W - mL - mR, ph = H - mT - mB;
    function x(n){ return mL + (N === 0 ? 0 : n / N * pw); }
    function y(val){ return mT + (y1 - val) / (y1 - y0) * ph; }

    var svg = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Equity curve: running balance after each closed trade, with the stop-trading line">';

    ticks.forEach(function(t){
      svg += '<line class="grid-line" x1="' + mL + '" x2="' + (W - mR) + '" y1="' + y(t) + '" y2="' + y(t) + '"/>' +
        '<text x="' + (mL - 8) + '" y="' + (y(t) + 4) + '" text-anchor="end">' + fmtAxisUsd(t, step) + "</text>";
    });

    // x axis: whole trade numbers, thinned so labels never touch.
    var xStep = Math.max(1, niceStep(N, Math.max(1, Math.floor(pw / 46))));
    xStep = Math.ceil(xStep);
    svg += '<line class="axis-line" x1="' + mL + '" x2="' + (W - mR) + '" y1="' + (mT + ph) + '" y2="' + (mT + ph) + '"/>';
    for(var n = 0; n <= N; n += xStep){
      svg += '<text x="' + x(n) + '" y="' + (mT + ph + 16) + '" text-anchor="middle">' + n + "</text>";
    }
    svg += '<text x="' + (mL + pw / 2) + '" y="' + (H - 4) + '" text-anchor="middle">Closed trade #</text>';

    svg += '<line class="stop-line" x1="' + mL + '" x2="' + (W - mR) + '" y1="' + y(stopLine) + '" y2="' + y(stopLine) + '"/>';

    svg += '<path class="eq-line" d="' + points.map(function(p, i){
      return (i ? "L" : "M") + x(p.n).toFixed(1) + " " + y(p.balance).toFixed(1);
    }).join(" ") + '"/>';
    // Dots only while they have room — crowded dots would hide the line.
    if(N === 0 || pw / N >= 14){
      points.forEach(function(p){
        svg += '<circle class="eq-dot" r="4" cx="' + x(p.n).toFixed(1) + '" cy="' + y(p.balance).toFixed(1) + '"/>';
      });
    }

    svg += '<line class="crosshair" y1="' + mT + '" y2="' + (mT + ph) + '" visibility="hidden"/>' +
      '<circle class="eq-focus" r="5" visibility="hidden"/>' +
      '<rect class="hit" x="' + mL + '" y="' + mT + '" width="' + pw + '" height="' + ph + '" fill="transparent"/>' +
      "</svg>";

    elEquityChart.innerHTML = svg +
      '<div class="chart-key"><span><i></i>Balance</span><span><i class="dashed"></i>Stop-trading line ' +
      escapeHtml(fmtUsd(stopLine)) + "</span></div>";

    var crosshair = elEquityChart.querySelector(".crosshair");
    var focus = elEquityChart.querySelector(".eq-focus");
    var hit = elEquityChart.querySelector(".hit");

    function readout(p){
      var label = p.n === 0 ? "Start" : "After closed trade " + p.n;
      elEquityReadout.innerHTML = escapeHtml(label) + ": <b>" + escapeHtml(fmtUsd(p.balance)) + "</b>";
    }
    function showPoint(ev){
      var px = ev.clientX - elEquityChart.getBoundingClientRect().left;
      var idx = N === 0 ? 0 : Math.round((px - mL) / pw * N);
      var p = points[Math.max(0, Math.min(N, idx))];
      crosshair.setAttribute("x1", x(p.n)); crosshair.setAttribute("x2", x(p.n));
      focus.setAttribute("cx", x(p.n)); focus.setAttribute("cy", y(p.balance));
      crosshair.setAttribute("visibility", "visible");
      focus.setAttribute("visibility", "visible");
      readout(p);
    }
    function clearPoint(){
      crosshair.setAttribute("visibility", "hidden");
      focus.setAttribute("visibility", "hidden");
      readout(points[N]);
    }
    hit.addEventListener("pointermove", showPoint);
    hit.addEventListener("pointerdown", showPoint);
    hit.addEventListener("pointerleave", clearPoint);
    readout(points[N]);
  }

  var resizeQueued = false;
  window.addEventListener("resize", function(){
    if(resizeQueued) return;
    resizeQueued = true;
    window.requestAnimationFrame(function(){
      resizeQueued = false;
      if(!document.getElementById("view-dash").classList.contains("hidden")) renderDash();
    });
  });

  // ---------- position sizing + settings ----------
  var settingInputs = Array.prototype.slice.call(document.querySelectorAll("[data-setting]"));
  var elPairRows = document.getElementById("s-pairs");
  var elPairNew = document.getElementById("s-pair-new");
  var elPairError = document.getElementById("s-pair-error");

  // ---- sizing plans ----
  var sizingInputs = Array.prototype.slice.call(document.querySelectorAll("[data-sizing]"));
  var elSzError = document.getElementById("sz-error");
  var elPlanCards = document.getElementById("plan-cards");

  function legTable(plan, opts){
    opts = opts || {};
    if(plan.tooSmall){
      return '<div class="warn">Below 0.01 lots per leg at this balance — use fewer entries.</div>';
    }
    var hasTp = plan.legs.some(function(l){ return l.tp; });
    var rows = plan.legs.map(function(l){
      return "<tr><td>" + l.n + "</td>" +
        "<td>" + (l.together ? "together" : l.offset === 0 ? "first" : "+" + l.offset + " pips") + "</td>" +
        "<td>" + l.stop + " pips</td>" +
        (hasTp ? "<td>+" + l.tp + " pips</td>" : "") +
        "<td>" + fmtLots(l.lots) + "</td>" +
        "<td>" + escapeHtml(fmtUsd(l.risk)) + "</td></tr>";
    }).join("");
    return '<div class="mini-scroll"><table class="mini-table plan-table">' +
      "<thead><tr><th>Entry</th><th>Layer</th><th>Stop</th>" + (hasTp ? "<th>TP</th>" : "") + "<th>Lots</th><th>Risk $</th></tr></thead>" +
      "<tbody>" + rows + "</tbody>" +
      "<tfoot><tr><td colspan=\"" + (hasTp ? 4 : 3) + "\">" + (plan.legs.length > 1 ? "All " + plan.legs.length + " entries" : "Total") + "</td>" +
      "<td>" + fmtLots(plan.totalLots) + "</td>" +
      "<td>" + escapeHtml(fmtUsd(plan.risk)) + (plan.riskPct !== null ? " · " + fmtPct(plan.riskPct) : "") + "</td></tr></tfoot>" +
      "</table></div>";
  }

  // Partials for ONE position of `lots`: 10% at TP1–TP3, 20% at TP4, then
  // the rest is managed. Pips are from that position's own entry.
  function partialsCard(title, lots, usd, sub){
    if(!(lots >= 0.01)) {
      return '<div class="partials-card"><h4>' + escapeHtml(title) + '</h4><div class="hint">Below 0.01 lots at this balance.</div></div>';
    }
    var plan = { lots: lots, legs: [{ offset: 0 }] };
    var rows = partialPlan(plan, usd).map(function(r){
      if(r.manage){
        return '<tr class="pt-manage"><td>' + r.tp + "</td><td>" + (r.pips === null ? "—" : r.pips) + "</td>" +
          "<td>" + (r.close > 0 ? fmtLots(r.close) + " left" : "nothing left") + "</td>" +
          '<td colspan="2">manage it</td></tr>';
      }
      return "<tr><td>" + r.tp + "</td><td>" + r.pips + "</td>" +
        "<td>" + (r.close > 0 ? fmtLots(r.close) : "— (none left)") + "</td>" +
        "<td>" + (r.close > 0 ? escapeHtml(fmtUsd(r.value)) : "—") + "</td>" +
        '<td class="muted">' + escapeHtml(fmtUsd(r.banked)) + "</td></tr>";
    }).join("");
    return '<div class="partials-card">' +
      '<div class="plan-block-head"><h4>' + escapeHtml(title) + '</h4><span class="plan-lots">' + fmtLots(lots) + " lots</span></div>" +
      (sub ? '<div class="hint">' + escapeHtml(sub) + "</div>" : "") +
      '<div class="mini-scroll"><table class="mini-table plan-table">' +
      "<thead><tr><th>TP</th><th>Pips</th><th>Close</th><th title='What this close makes'>This close</th><th title='Running total of everything closed so far'>Total banked</th></tr></thead>" +
      "<tbody>" + rows + "</tbody></table></div>" +
    "</div>";
  }

  function renderPartials(p, usd){
    document.getElementById("partials-cards").innerHTML =
      partialsCard("Own — 1 entry", p.own.single.lots, usd, "") +
      partialsCard("Own — 3 entries, per leg", p.own.three.lots, usd, "Do this on each of the 3 legs.") +
      partialsCard("Premium & Thomas — 1 entry", p.premium.single.lots, usd, "");
  }

  function planBlock(title, plan, note, tag){
    return '<div class="plan-block">' +
      '<div class="plan-block-head"><h4>' + escapeHtml(title) + "</h4>" +
        (plan && !plan.tooSmall ? '<span class="plan-lots">' + fmtLots(plan.lots) + (plan.legs.length > 1 ? " each" : " lots") + "</span>" : "") +
        (tag ? '<span class="plan-tag">' + escapeHtml(tag) + "</span>" : "") +
      "</div>" +
      (note ? '<div class="hint">' + note + "</div>" : "") +
      (plan ? legTable(plan) : "") +
    "</div>";
  }

  function planCard(key, title, risk, sub, bodyHtml, extra){
    return '<div class="panel plan-card" data-plan="' + key + '">' +
      '<div class="plan-card-head"><h3>' + escapeHtml(title) + "</h3>" +
        '<span class="plan-risk">' + (typeof risk === "number" ? risk + "% risk" : escapeHtml(risk)) + "</span></div>" +
      (sub ? '<div class="hint">' + sub + "</div>" : "") +
      (extra || "") + bodyHtml +
    "</div>";
  }

  function renderSizingOutputs(){
    var accId = sizingAccount();
    var d = deriveAccount(accId);
    var a = d.account;
    document.getElementById("size-stand-title").textContent = multiAccount() ? "Where you stand — " + accountName(accId) : "Where you stand";
    var accNote = document.getElementById("size-acct-note");
    accNote.hidden = !!validActive() || !multiAccount();
    accNote.textContent = "Showing " + accountName(accId) + ". Pick an account at the top to size for another one.";
    var pair = settings.pairs.length ? settings.pairs[0].pair : "";
    var usd = pairSpec(settings, pair).usdPerPip;
    var prot = lossProtocol(d, todayStr());
    var protEl = document.getElementById("protocol-panel");
    protEl.hidden = !prot.ownDoneToday;
    protEl.innerHTML = prot.ownDoneToday ? '<div class="warn">Own trade hit a full stop today — no more own trades today. Signals are fine.</div>' : "";
    var p = sizingPlans(prot.sizingBalance, settings, usd, prot.riskMult);
    var sz = settings.sizing;
    var L = sz.layer;

    document.getElementById("size-stand").innerHTML =
      statCard("closedPL", "Closed P/L", fmtMoney(a.closedPL)) +
      statCard("balance", "Current balance", escapeHtml(fmtUsd(a.balance))) +
      statCard("peak", "Peak balance", escapeHtml(fmtUsd(a.peak))) +
      statCard("drawdown", "Drawdown from peak", a.drawdownPct.toFixed(1) + "%") +
      statCard("stopLine", "Stop-trading line", escapeHtml(fmtUsd(a.stopLine))) +
      statCard("status", "Status", a.stopped ? "STOP — drawdown limit hit" : "OK to trade")
        .replace('class="stat-card"', 'class="stat-card ' + (a.stopped ? "status-stop" : "status-ok") + '"');

    var layerNote = "Layered toward the stop every " + L + " pips inside a 50-pip zone; the last entry stays " +
      (OWN_PREM_STOP - 2 * L) + " pips from the stop.";
    // The signal rules for Premium, Thomas and Lina (16 Dec 2026).
    var SIGNAL_RULES = "<strong>They're out = I'm out</strong>, even on a 20-pip scalp or before BE — take the smaller loss. " +
      "<strong>They go BE = I go BE</strong> (or manage it myself, never wider). Partials with their calls where the lots allow.";
    function signalCard(key, title, c, extra){
      return planCard(key, title, c.risk,
        "Hard SL " + SIGNAL_STOP + " pips from the entry (their SL + a 10-pip buffer), sized so it loses exactly this risk. " + SIGNAL_RULES + (extra || ""),
        planBlock("1 entry — full size", c.single, "The whole position in at the start, so the partials and the big moves are full size.", "the rule") +
        planBlock("3 entries", c.three, "Only if you split: every " + L + " pips in drawdown; the last entry stays " + (SIGNAL_STOP - 2 * L) + " pips from the stop. At BE, close the worst leg."));
    }

    elPlanCards.innerHTML =
      planCard("own", "Own trades", p.own.risk,
        "Max stop 100 pips from the first entry. One entry, or three layered entries.",
        planBlock("1 entry", p.own.single, "Stop 100 pips.") +
        planBlock("3 entries", p.own.three, layerNote)) +

      planCard("brother", "Brother's calls", p.brother.risk,
        "Same rules as own trades — 100-pip max stop. Take it only when the setup also fits your own model.",
        planBlock("1 entry", p.brother.single, "Stop 100 pips.") +
        planBlock("3 entries", p.brother.three, layerNote)) +

      signalCard("premium", "Premium (Nick)", p.premium) +

      planCard("grindSignal", "Aaron — signal", p.grindSignal.risk,
        "All " + GRIND_SIGNAL_LEGS + " positions together: at NOW if price is already inside his zone, otherwise limits at the zone edge closest to price (never chase past it). Sized on a " + GRIND_SIGNAL_STOP + "-pip stop (his SL is about 120 — the extra 10 covers a fill a few pips off), each position its own TP. Leave unfilled limits until he closes the trade; BE when he calls it. Signals only — live (Zoom) stays as below.",
        planBlock(GRIND_SIGNAL_LEGS + " entries together", p.grindSignal.plan, "Lots rounded to the nearest 0.01 — the total shows the real risk.")) +

      planCard("grindLive", "Aaron — live (Zoom)", p.grindLive.risk,
        GRIND_LIVE_LEGS + " entries every " + GRIND_LAYER + " pips; stop measured from the worst entry — usually 120–130, rarely 150.",
        planBlock(GRIND_LIVE_LEGS + " entries · " + p.grindLive.stop + "-pip stop", p.grindLive.plan, ""),
        '<div class="seg plan-seg" role="group" aria-label="Live stop">' + [120, 130, 150].map(function(v){
          return '<button type="button" data-live-stop="' + v + '" class="' + (p.grindLive.stop === v ? "on" : "") + '">' + v + " pips</button>";
        }).join("") + "</div>") +

      planCard("lina", "Lina", p.lina.risk,
        "Support &amp; resistance trader. Pick her stop for this trade — the lots change so that stop still loses exactly this risk. " + SIGNAL_RULES +
          " If the lots are too small to partial: BE to secure it, then a simple plan — half at her first target, the rest to her TP.",
        planBlock("1 entry · " + p.lina.stop + "-pip stop", p.lina.single, "") +
        planBlock("3 entries", p.lina.three, "Layered toward the stop every " + L + " pips; the last entry stays " + (p.lina.stop - 2 * L) + " pips from the stop."),
        '<div class="seg plan-seg" role="group" aria-label="Lina stop">' + LINA_STOPS.map(function(v){
          return '<button type="button" data-lina-stop="' + v + '" class="' + (p.lina.stop === v ? "on" : "") + '">' + v + " pips</button>";
        }).join("") + "</div>") +

      signalCard("inst", "Thomas", p.inst);

    renderPartials(p, usd);
  }



  function sizingError(msg){
    elSzError.textContent = msg;
    elSzError.hidden = !msg;
  }
  var SIZING_MSG = {
    own: "Own-trade risk must be between 0.1% and 30%.",
    brother: "Brother risk must be between 0.1% and 20%.",
    lina: "Lina risk must be between 0.1% and 20%.",
    premium: "Signal risk must be between 0.1% and 20%.",
    grindLive: "Signal risk must be between 0.1% and 20%.",
    grindSignal: "Signal risk must be between 0.1% and 20%.",
    inst: "Signal risk must be between 0.1% and 20%.",
    layer: "The layer gap must be 20–25 pips (3 entries in a 50-pip zone).",
    instStop: "IT stop must be 10–100 pips.",
    linaStop: "Lina's stop must be 100, 150, 200 or 250 pips."
  };
  function setSizing(key, value){
    var n = num(value);
    if(!sizingValid(key, n)){ sizingError(SIZING_MSG[key] || ""); return false; }
    sizingError("");
    settings.sizing = Object.assign({}, settings.sizing);
    settings.sizing[key] = n;
    saveSettings();
    return true;
  }
  sizingInputs.forEach(function(input){
    input.addEventListener("input", function(){
      if(setSizing(input.dataset.sizing, input.value)) renderSizingOutputs();
    });
    input.addEventListener("change", function(){
      input.value = settings.sizing[input.dataset.sizing];
      sizingError("");
    });
  });
  elPlanCards.addEventListener("click", function(ev){
    var ls = ev.target.closest("button[data-lina-stop]");
    if(ls){ if(setSizing("linaStop", ls.dataset.linaStop)) renderSizingOutputs(); return; }
    var b = ev.target.closest("button[data-live-stop]");
    if(!b) return;
    if(setSizing("grindLiveStop", b.dataset.liveStop)) renderSizingOutputs();
  });
  // The IT stop box is re-drawn with the cards, so apply it on change.
  elPlanCards.addEventListener("change", function(ev){
    var inp = ev.target.closest("[data-sizing-inline]");
    if(!inp) return;
    setSizing(inp.dataset.sizingInline, inp.value);
    renderSizingOutputs();
  });
  elPlanCards.addEventListener("keydown", function(ev){
    if(ev.key === "Enter" && ev.target.closest("[data-sizing-inline]")) ev.target.blur();
  });

  function renderPairRows(){
    var only = settings.pairs.length === 1;
    elPairRows.innerHTML = settings.pairs.map(function(p, i){
      return (
        '<div class="pair-row" data-index="' + i + '">' +
          '<div class="field"><label for="p-name-' + i + '">Pair</label>' +
            '<input type="text" id="p-name-' + i + '" class="p-name" value="' + escapeHtml(p.pair) + '"></div>' +
          '<div class="field"><label for="p-size-' + i + '">Pip size</label>' +
            '<input type="number" step="any" inputmode="decimal" id="p-size-' + i + '" class="p-size" value="' + p.pipSize + '"></div>' +
          '<div class="field"><label for="p-usd-' + i + '">$ per pip per lot</label>' +
            '<input type="number" step="any" inputmode="decimal" id="p-usd-' + i + '" class="p-usd" value="' + p.usdPerPip + '"></div>' +
          '<button type="button" class="p-remove" aria-label="Remove ' + escapeHtml(p.pair) + '"' +
            (only ? ' disabled title="At least one pair is needed"' : ' title="Remove this pair"') + ">&times;</button>" +
        "</div>"
      );
    }).join("");
  }

  // ---- accounts editor ----
  var elAcctRows = document.getElementById("s-accounts");
  var elAcctNew = document.getElementById("s-acct-new");
  var elAcctError = document.getElementById("s-acct-error");
  function showErr(el, msg){ el.textContent = msg; el.hidden = !msg; }

  function accountUse(id){
    return trades.filter(function(t){ return accountIdOf(t, settings) === id; }).length +
      (settings.cashFlows || []).filter(function(f){ return f.account === id; }).length;
  }
  var acctConfirm = null;   // id of the account whose delete is being confirmed
  function renderAccountRows(){
    var only = settings.accounts.length === 1;
    elAcctRows.innerHTML = settings.accounts.map(function(a){
      var used = accountUse(a.id);
      var nT = trades.filter(function(t){ return accountIdOf(t, settings) === a.id; }).length;
      var nF = (settings.cashFlows || []).filter(function(f){ return f.account === a.id; }).length;
      var confirmBox = acctConfirm === a.id ?
        '<div class="a-confirm">Delete <strong>' + escapeHtml(a.name) + "</strong> for good, with its " +
          nT + " trade" + (nT === 1 ? "" : "s") + " and " + nF + " deposit" + (nF === 1 ? "" : "s") + "/withdrawal" + (nF === 1 ? "" : "s") +
          "? It can't be undone — Export JSON first if you might want it back." +
          '<div class="a-confirm-acts"><button type="button" class="danger a-confirm-yes">Delete ' + escapeHtml(a.name) + '</button>' +
          '<button type="button" class="ghost a-confirm-no">Cancel</button></div></div>' : "";
      return '<div class="pair-row acct-row" data-id="' + escapeHtml(a.id) + '">' +
        '<div class="field"><label>Account</label><input type="text" class="a-name" value="' + escapeHtml(a.name) + '" aria-label="Account name"></div>' +
        '<div class="field"><label>Starting deposit ($)</label><input type="number" step="any" inputmode="decimal" class="a-dep" value="' + a.startingDeposit + '"></div>' +
        '<div class="field"><label>Adjustment ($)</label><input type="number" step="any" inputmode="decimal" class="a-adj" value="' + a.adjustment + '"></div>' +
        '<div class="field"><label title="Broker commission for 1 lot, open and close together (MTrading: 4)">Commission ($/lot)</label><input type="number" step="any" inputmode="decimal" class="a-com" value="' + (a.commission || 0) + '"></div>' +
        '<button type="button" class="p-remove a-remove" aria-label="Remove ' + escapeHtml(a.name) + '"' +
          (only ? ' disabled title="At least one account is needed"' : used ? ' title="Delete this account and everything on it"' : ' title="Remove this account"') + ">&times;</button>" +
        confirmBox +
      "</div>";
    }).join("");
  }
  function nameTaken(list, name, exceptId){
    return list.some(function(x){ return x.id !== exceptId && x.name.toLowerCase() === name.toLowerCase(); });
  }
  function afterAccountChange(){
    var tot = viewSettings(settings, "");
    settings.startingDeposit = tot.startingDeposit;
    settings.depositsWithdrawals = tot.depositsWithdrawals;
    saveSettings();
    renderAcctSwitch();
    renderAccountRows();
    renderFlows();
    renderSizingOutputs();
  }
  elAcctRows.addEventListener("change", function(ev){
    var row = ev.target.closest(".pair-row"); if(!row) return;
    var a = accountById(settings, row.dataset.id); if(!a) return;
    showErr(elAcctError, "");
    if(ev.target.classList.contains("a-name")){
      var name = ev.target.value.trim();
      if(!name) return showErr(elAcctError, "An account needs a name.");
      if(nameTaken(settings.accounts, name, a.id)) return showErr(elAcctError, name + " is already an account.");
      a.name = name;
    }else{
      var n = num(ev.target.value);
      if(n === null) return showErr(elAcctError, "Enter a number (0 is fine).");
      if(ev.target.classList.contains("a-dep")){
        if(n < 0) return showErr(elAcctError, "The starting deposit can't be below 0.");
        a.startingDeposit = n;
      }else if(ev.target.classList.contains("a-com")){
        if(n < 0) return showErr(elAcctError, "Commission can't be below 0.");
        a.commission = n;
        afterAccountChange(); renderTable(); return;
      }else a.adjustment = n;
    }
    afterAccountChange();
  });
  elAcctRows.addEventListener("click", function(ev){
    var row = ev.target.closest(".pair-row"); if(!row) return;
    var id = row.dataset.id;
    if(ev.target.closest(".a-confirm-no")){ acctConfirm = null; renderAccountRows(); return; }
    if(ev.target.closest(".a-confirm-yes")){ deleteAccount(id); return; }
    var btn = ev.target.closest(".a-remove"); if(!btn || btn.disabled) return;
    if(settings.accounts.length <= 1) return;
    if(accountUse(id)){ acctConfirm = id; renderAccountRows(); return; }
    settings.accounts = settings.accounts.filter(function(a){ return a.id !== id; });
    afterAccountChange();
  });
  // Removes an account with every trade and deposit/withdrawal on it. Trades
  // go first: a trade whose account no longer exists would otherwise fall
  // back to the first account and land in its balance.
  function deleteAccount(id){
    if(settings.accounts.length <= 1 || !accountById(settings, id)) return;
    trades = trades.filter(function(t){ return accountIdOf(t, settings) !== id; });
    settings.cashFlows = (settings.cashFlows || []).filter(function(f){ return f.account !== id; });
    settings.accounts = settings.accounts.filter(function(a){ return a.id !== id; });
    if(activeAccount === id) activeAccount = "";
    acctConfirm = null;
    saveTrades();
    afterAccountChange();
    renderTable();
  }
  function addAccount(){
    var name = elAcctNew.value.trim();
    if(!name) return showErr(elAcctError, "Type the account name first.");
    if(nameTaken(settings.accounts, name, "")) return showErr(elAcctError, name + " is already an account.");
    settings.accounts.push({ id: makeId(), name: name, startingDeposit: 0, adjustment: 0, commission: 0 });
    elAcctNew.value = "";
    showErr(elAcctError, "");
    afterAccountChange();
  }
  document.getElementById("s-acct-add").addEventListener("click", addAccount);
  elAcctNew.addEventListener("keydown", function(ev){ if(ev.key === "Enter"){ ev.preventDefault(); addAccount(); } });

  function renderSizing(){
    settingInputs.forEach(function(input){ input.value = settings[input.dataset.setting]; });
    sizingInputs.forEach(function(input){ input.value = settings.sizing[input.dataset.sizing]; });
    sizingError("");
    elPairError.hidden = true;
    showErr(elAcctError, "");
    renderAccountRows();
    renderPairRows();
    renderFlows();
    renderTabChips();
    renderSizingOutputs();
  }
  renderers.sizing = renderSizing;

  // ---- Settings → Tabs: show / hide tabs ----
  function renderTabChips(){
    var el = document.getElementById("s-tabs"); if(!el) return;
    var hid = settings.hiddenTabs || [];
    el.innerHTML = HIDEABLE_TABS.map(function(t){
      var shown = hid.indexOf(t[0]) === -1;
      return '<button type="button" class="bt-chip' + (shown ? " on" : "") + '" aria-pressed="' + shown + '" data-tab="' + t[0] + '">' +
        escapeHtml(t[1]) + (shown ? " · shown" : " · hidden") + "</button>";
    }).join("");
  }
  (function(){
    var el = document.getElementById("s-tabs"); if(!el) return;
    el.addEventListener("click", function(ev){
      var b = ev.target.closest("[data-tab]"); if(!b) return;
      var hid = (settings.hiddenTabs || []).slice(), i = hid.indexOf(b.dataset.tab);
      if(i === -1) hid.push(b.dataset.tab); else hid.splice(i, 1);
      settings.hiddenTabs = hid; saveSettings();
      applyHiddenTabs(); renderTabChips();
    });
  })();

  // ---- deposits / withdrawals ledger ----
  var elCfAccount = document.getElementById("cf-account");
  var elCfDate = document.getElementById("cf-date");
  var elCfType = document.getElementById("cf-type");
  var elCfAmount = document.getElementById("cf-amount");
  var elCfNote = document.getElementById("cf-note");
  var elCfError = document.getElementById("cf-error");
  var elCfTable = document.getElementById("cf-table");
  var unlockedFlows = {};   // id -> true while being edited; never saved, so a reload re-locks everything

  function cfError(msg){
    elCfError.textContent = msg;
    elCfError.hidden = !msg;
  }

  function accountOptions(selected){
    return settings.accounts.map(function(a){
      return '<option value="' + escapeHtml(a.id) + '"' + (a.id === selected ? " selected" : "") + ">" + escapeHtml(a.name) + "</option>";
    }).join("");
  }
  function renderFlows(){
    if(!elCfDate.value) elCfDate.value = todayStr();
    var keepAcc = elCfAccount.value || sizingAccount();
    elCfAccount.innerHTML = accountOptions(keepAcc);
    if(keepAcc) elCfAccount.value = keepAcc;
    var list = sortedFlows(settings).reverse();
    if(!list.length){
      elCfTable.innerHTML = '<tbody><tr><td class="flow-empty">No deposits or withdrawals logged yet.</td></tr></tbody>';
      return;
    }
    var totIn = 0, totOut = 0;
    list.forEach(function(f){ if(f.type === "deposit") totIn += f.amount; else totOut += f.amount; });
    elCfTable.innerHTML =
      "<thead><tr><th>Account</th><th>Date</th><th>Type</th><th>Amount</th><th>Note</th><th></th></tr></thead><tbody>" +
      list.map(function(f){
        var signed = flowAmount(f);
        if(!unlockedFlows[f.id]){
          return '<tr data-id="' + escapeHtml(f.id) + '">' +
            "<td>" + escapeHtml(accountName(f.account)) + "</td>" +
            "<td>" + escapeHtml(fmtDayLabel(f.date)) + "</td>" +
            "<td>" + (f.type === "deposit" ? "Deposit" : "Withdrawal") + "</td>" +
            '<td class="' + (signed < 0 ? "neg" : "pos") + '">' + escapeHtml((signed < 0 ? "−" : "+") + fmtUsd(f.amount)) + "</td>" +
            '<td class="flow-note">' + escapeHtml(f.note) + "</td>" +
            '<td><span class="flow-lock" title="Locked">🔒</span> <button type="button" class="ghost small" data-act="unlock">Unlock</button></td>' +
          "</tr>";
        }
        return '<tr data-id="' + escapeHtml(f.id) + '" class="flow-editing">' +
          '<td><select data-f="account" aria-label="Account">' + accountOptions(f.account) + "</select></td>" +
          '<td><input type="date" data-f="date" value="' + escapeHtml(f.date) + '" aria-label="Date"></td>' +
          '<td><select data-f="type" aria-label="Type"><option value="deposit"' + (f.type === "deposit" ? " selected" : "") + '>Deposit</option><option value="withdrawal"' + (f.type === "withdrawal" ? " selected" : "") + ">Withdrawal</option></select></td>" +
          '<td><input type="number" step="any" min="0" inputmode="decimal" data-f="amount" value="' + f.amount + '" aria-label="Amount"></td>' +
          '<td><input type="text" data-f="note" value="' + escapeHtml(f.note) + '" aria-label="Note"></td>' +
          '<td><button type="button" class="small primary" data-act="lock">Save &amp; lock</button> <button type="button" class="ghost small danger" data-act="delete">Delete</button></td>' +
        "</tr>";
      }).join("") +
      '</tbody><tfoot><tr><td colspan="3">Total</td><td>' + escapeHtml("+" + fmtUsd(round2(totIn)) + " / −" + fmtUsd(round2(totOut))) + "</td><td colspan=\"2\"></td></tr></tfoot>";
  }

  function flowFromInputs(account, date, type, amountStr, note){
    var amount = num(amountStr);
    if(!accountById(settings, account)) return { error: "Pick the account the money went into or came out of." };
    if(!date) return { error: "Pick the date of the deposit or withdrawal." };
    if(amount === null || !(amount > 0)) return { error: "Enter an amount above $0." };
    return { flow: { account: account, date: date, type: type, amount: round2(amount), note: str(note).trim() } };
  }

  document.getElementById("cf-add").addEventListener("click", function(){
    var r = flowFromInputs(elCfAccount.value, elCfDate.value, elCfType.value, elCfAmount.value, elCfNote.value);
    if(r.error){ cfError(r.error); return; }
    cfError("");
    settings.cashFlows = (settings.cashFlows || []).concat([normalizeFlow(r.flow)]);
    elCfAmount.value = "";
    elCfNote.value = "";
    saveSettings();
    renderFlows();
    renderSizingOutputs();
  });

  elCfTable.addEventListener("click", function(ev){
    var btn = ev.target.closest("button[data-act]");
    if(!btn) return;
    var tr = btn.closest("tr");
    var id = tr.dataset.id;
    var act = btn.dataset.act;
    if(act === "unlock"){
      unlockedFlows[id] = true;
      renderFlows();
      return;
    }
    if(act === "delete"){
      // Two taps: the first arms the button, the second deletes.
      if(btn.dataset.armed !== "1"){ btn.dataset.armed = "1"; btn.textContent = "Tap again to delete"; return; }
      settings.cashFlows = settings.cashFlows.filter(function(f){ return f.id !== id; });
      delete unlockedFlows[id];
    }else if(act === "lock"){
      var get = function(k){ return tr.querySelector('[data-f="' + k + '"]').value; };
      var r = flowFromInputs(get("account"), get("date"), get("type"), get("amount"), get("note"));
      if(r.error){ cfError(r.error); return; }
      settings.cashFlows = settings.cashFlows.map(function(f){
        return f.id === id ? normalizeFlow(Object.assign({}, f, r.flow)) : f;
      });
      delete unlockedFlows[id];
    }
    cfError("");
    saveSettings();
    renderFlows();
    renderSizingOutputs();
  });

  // Settings apply as you type; a blank, non-numeric or out-of-range field
  // keeps the last good value and snaps back to it when you leave the field.
  settingInputs.forEach(function(input){
    input.addEventListener("input", function(){
      var n = num(input.value);
      if(n === null || !settingValid(input.dataset.setting, n)) return;
      settings[input.dataset.setting] = n;
      saveSettings();
      renderSizingOutputs();
    });
    input.addEventListener("change", function(){
      input.value = settings[input.dataset.setting];
    });
  });

  function pairError(msg){
    elPairError.textContent = msg;
    elPairError.hidden = !msg;
  }

  function pairNameTaken(name, exceptIndex){
    return settings.pairs.some(function(p, i){ return i !== exceptIndex && p.pair === name; });
  }

  elPairRows.addEventListener("change", function(ev){
    var row = ev.target.closest(".pair-row");
    if(!row) return;
    var i = Number(row.dataset.index), p = settings.pairs[i];
    pairError("");

    if(ev.target.classList.contains("p-name")){
      var name = ev.target.value.trim();
      if(name === "") pairError("A pair needs a name.");
      else if(pairNameTaken(name, i)) pairError(name + " is already in the list.");
      else if(name !== p.pair){
        // Carry the new name onto every trade logged on this pair.
        trades.forEach(function(t){ if(t.pair === p.pair) t.pair = name; });
        saveTrades();
        p.pair = name;
      }
    }else{
      var n = num(ev.target.value);
      if(n === null || n <= 0) pairError("Pip size and $ per pip must be above 0.");
      else if(ev.target.classList.contains("p-size")) p.pipSize = n;
      else p.usdPerPip = n;
    }
    saveSettings();
    renderPairRows();
    renderSizingOutputs();
  });

  elPairRows.addEventListener("click", function(ev){
    var btn = ev.target.closest(".p-remove");
    if(!btn || settings.pairs.length <= 1) return;
    var index = Number(btn.closest(".pair-row").dataset.index);
    var name = settings.pairs[index].pair;
    var used = trades.filter(function(t){ return t.pair === name; }).length;
    if(used){
      pairError("Used by " + used + (used === 1 ? " trade" : " trades") + " — " + name + " can't be removed.");
      return;
    }
    settings.pairs.splice(index, 1);
    pairError("");
    saveSettings();
    renderPairRows();
    renderSizingOutputs();
  });

  function addPair(){
    var name = elPairNew.value.trim();
    if(name === ""){ pairError("Type a pair name first."); return; }
    if(pairNameTaken(name, -1)){ pairError(name + " is already in the list."); return; }
    settings.pairs.push({ pair: name, pipSize: FALLBACK_PIP_SIZE, usdPerPip: FALLBACK_USD_PER_PIP });
    elPairNew.value = "";
    pairError("");
    saveSettings();
    renderPairRows();
    renderSizingOutputs();
  }
  document.getElementById("s-pair-add").addEventListener("click", addPair);
  elPairNew.addEventListener("keydown", function(ev){
    if(ev.key === "Enter"){ ev.preventDefault(); addPair(); }
  });

  // ---------- milestones ----------
  var MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  var elMsSource = document.getElementById("ms-source");
  var msSource = "";
  elMsSource.innerHTML = '<option value="">All sources</option>' + SOURCES.map(function(o){
    return '<option value="' + escapeHtml(o) + '">' + escapeHtml(o) + "</option>";
  }).join("");
  elMsSource.addEventListener("change", function(){ msSource = elMsSource.value; renderMilestones(); });

  function fmtAmount(v){
    if(v >= 1000000) return "$" + (v / 1000000) + "M";
    if(v >= 1000) return "$" + (v / 1000) + "k";
    return "$" + v;
  }
  function fmtDay(key){
    if(!key) return "";
    var d = parseLocalDate(key);
    return d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
  }
  function fmtPeriod(kind, key){
    if(!key) return "";
    if(kind === "week") return "Week of " + fmtDay(key);
    if(kind === "month"){ var p = key.split("-"); return MONTHS[Number(p[1]) - 1] + " " + p[0]; }
    return fmtDay(key);
  }
  // The last calendar day of a period, for the "NEW" tag (unlocked in the
  // last 7 days).
  function periodEnd(kind, key){
    var d = parseLocalDate(kind === "month" ? key + "-01" : key);
    if(kind === "week") d.setDate(d.getDate() + 6);
    if(kind === "month") d = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    return d;
  }
  function isRecent(kind, key){
    if(!key) return false;
    var age = (new Date() - periodEnd(kind, key)) / 86400000;
    return age <= 7;
  }

  var MS_NOUN = { day: "day", week: "week", month: "month", balance: "balance" };

  function badges(kind, list){
    return list.map(function(m){
      var label = fmtAmount(m.amount) + " " + MS_NOUN[kind];
      if(!m.unlocked){
        return '<div class="ms-badge locked" data-amount="' + m.amount + '"><div class="ms-amt">' + escapeHtml(label) + "</div>" +
          '<div class="ms-sub">Locked</div></div>';
      }
      var when = kind === "balance" ? fmtDay(m.key) : fmtPeriod(kind, m.key);
      return '<div class="ms-badge unlocked" data-amount="' + m.amount + '">' +
        (isRecent(kind === "balance" ? "day" : kind, m.key) ? '<span class="ms-new">NEW</span>' : "") +
        '<div class="ms-amt">' + escapeHtml(label) + "</div>" +
        '<div class="ms-sub">' + escapeHtml(when ? "Unlocked " + when : "Unlocked") + "</div>" +
        '<div class="ms-sub">' + (kind === "balance" ? escapeHtml(fmtUsd(m.value)) : "with " + fmtMoney(m.value)) + "</div>" +
      "</div>";
    }).join("");
  }

  function recordCard(key, label, rec, kind){
    if(!rec) return statCard(key, label, "—");
    return statCard(key, label, fmtMoney(rec.pl), fmtPeriod(kind, rec.key));
  }
  function streakCard(key, label, st){
    if(!st) return statCard(key, label, "—");
    return statCard(key, label, String(st.count) + (st.count === 1 ? " idea" : " ideas"),
      st.start === st.end ? fmtDay(st.start) : fmtDay(st.start) + " – " + fmtDay(st.end));
  }

  function renderMilestones(){
    var d = deriveView();
    var m = milestoneStats(d, msSource);

    renderSystemMilestones(d);
    var r = m.records, cur = r.streaks.current;
    document.getElementById("ms-records").innerHTML =
      recordCard("bestDay", "Best day", r.day.best, "day") +
      recordCard("bestWeek", "Best week", r.week.best, "week") +
      recordCard("bestMonth", "Best month", r.month.best, "month") +
      recordCard("worstDay", "Worst day", r.day.worst, "day") +
      recordCard("worstWeek", "Worst week", r.week.worst, "week") +
      recordCard("worstMonth", "Worst month", r.month.worst, "month") +
      streakCard("winStreak", "Longest win streak", r.streaks.longestWin) +
      streakCard("lossStreak", "Longest losing streak", r.streaks.longestLoss) +
      statCard("current", "Current streak", cur ? cur.count + (cur.type === "W" ? (cur.count === 1 ? " win" : " wins") : (cur.count === 1 ? " loss" : " losses")) + " in a row" : "—") +
      statCard("ideas", "Closed ideas", String(r.ideas), r.wins + " W · " + r.losses + " L · " + r.be + " BE") +
      statCard("winRate", "Win rate", fmtPct(r.winRate), "wins ÷ (wins + losses), BE left out") +
      statCard("avgWin", "Avg win", r.avgWin === null ? "—" : fmtMoney(round2(r.avgWin))) +
      statCard("avgLoss", "Avg loss", r.avgLoss === null ? "—" : fmtMoney(round2(r.avgLoss)));
  }
  renderers.milestones = renderMilestones;

  // Systems first: results, streaks, rules and milestones per system and strategy (R), then the Trade Log groups ($).
  var msScope = "real";
  function renderSystemMilestones(d){
    var sc = document.getElementById("ms-sys-scope"); if(!sc) return;
    sc.innerHTML = [["real", "Live + forward"], ["bt", "Backtest"], ["all", "All"]].map(function(m){
      return '<button type="button" class="bt-chip' + (msScope === m[0] ? " on" : "") + '" data-msscope="' + m[0] + '">' + m[1] + "</button>"; }).join("");
    var list = syScopeList(msScope);
    document.getElementById("ms-systems").innerHTML = syTrades(list).length ? sySummaryTable(list) : '<div class="hint">No finished ' + SY_FAMILY + " trades " + (msScope === "bt" ? "in backtests" : msScope === "all" ? "yet" : "live yet") + ".</div>";
    var s = sySummary(list), cards = [];
    [10, 25, 50, 100, 250, 500].forEach(function(m){ cards.push([m + " trades", s.counts[m], s.counts[m] ? "Reached " + fmtDay(s.counts[m]) : s.n + " so far"]); });
    [5, 10, 25, 50, 100].forEach(function(m){ cards.push(["+" + m + "R in total", s.rHits[m], s.rHits[m] ? "Reached " + fmtDay(s.rHits[m]) : "now " + syFmtR(s.tot)]); });
    document.getElementById("ms-sys-ms").innerHTML =
      '<div class="ms-badge ' + (s.high ? "unlocked" : "locked") + '">' + (s.high && isRecent("day", s.high.date) ? '<span class="ms-new">NEW</span>' : "") + '<div class="ms-amt">Equity high</div><div class="ms-sub">' +
        (s.high ? escapeHtml(syFmtR(s.high.r) + " on " + fmtDay(s.high.date)) : "none yet") + "</div></div>" +
      '<div class="ms-badge ' + (s.bestW ? "unlocked" : "locked") + '"><div class="ms-amt">Best win run</div><div class="ms-sub">' + s.bestW + " in a row</div></div>" +
      cards.map(function(x){ return '<div class="ms-badge ' + (x[1] ? "unlocked" : "locked") + '">' + (x[1] && isRecent("day", x[1]) ? '<span class="ms-new">NEW</span>' : "") +
        '<div class="ms-amt">' + escapeHtml(x[0]) + '</div><div class="ms-sub">' + escapeHtml(x[2]) + "</div></div>"; }).join("");
    // where the risk plan changes size (what the bot does), from the account the system trades on
    var mt = (settings.accounts || []).filter(function(a){ return /mtrading/i.test(a.name); })[0], bal = mt ? deriveAccount(mt.id).account.balance : null;
    document.getElementById("ms-riskplan").innerHTML = "Risk plan: 0.01 × 5 until $2,500, then 2% a trade, then 1% from $10,000." +
      (bal !== null ? " " + escapeHtml(mt.name) + " is at " + escapeHtml(fmtUsd(bal)) + (bal < 2500 ? ", so the bot stays at 0.01 × 5." : bal < 10000 ? ", so the bot risks 2%." : ", so the bot risks 1%.") : "");
    var gEl = document.getElementById("ms-growth"); if(gEl && document.activeElement !== gEl) gEl.value = settings.msGrowth || 40;
    document.getElementById("ms-plan").innerHTML = msPlanHtml(bal, settings.msGrowth || 40) +
      '<div class="hint field-gap">' + (bal !== null ? escapeHtml(mt.name) + " is at " + escapeHtml(fmtUsd(bal)) + ". " : "") +
      "Every system risks a fixed share of the shared balance, so wins make every system's next trade bigger and losses make it smaller: that is the compounding. " +
      "Backtest (2020–26, 1% each): the live pair grew about 64% a year compounded with a worst drawdown of −13%; plan on far less live. At the gold bot's 0.01 × 5 on a small account, the same drawdowns are about 4–5 times deeper.</div>";
    document.getElementById("ms-groups").innerHTML = groupsTable(d, null);
  }
  document.getElementById("ms-growth").addEventListener("change", function(ev){ settings.msGrowth = Math.min(200, Math.max(1, Number(ev.target.value) || 40)); saveSettings(); renderMilestones(); });
  document.getElementById("ms-sys-scope").addEventListener("click", function(ev){ var b = ev.target.closest("[data-msscope]"); if(!b) return; msScope = b.dataset.msscope; renderMilestones(); });

  // ---------- weekly review ----------
  var weekOffset = 0;   // 0 = this week, -1 = last week, ...
  var WEEK_WIN_RATE_LABEL = "Win rate (by idea, excl. BE)";
  var btnWkPrev = document.getElementById("wk-prev");
  var btnWkNext = document.getElementById("wk-next");
  var btnWkPdf = document.getElementById("wk-pdf");
  var btnWkXlsx = document.getElementById("wk-xlsx");

  function shownWeekRange(){
    var d = new Date();
    d.setDate(d.getDate() + weekOffset * 7);
    return getWeekRange(d);
  }

  // Rules followed this week on the system trades (live + forward test).
  function weekRulesCard(range){
    var tr = syTrades(syScopeList("real").filter(function(e){ return e.date >= range.start && e.date <= range.end; }));
    if(!tr.length) return "";
    var ok = tr.filter(function(e){ return e.rulesOk; }).length;
    return statCard("wkRules", "Rules followed (" + SY_FAMILY + ")", '<span class="' + (ok === tr.length ? "pos" : "neg") + '">' + ok + " of " + tr.length + "</span>", "trades marked as by the rules");
  }
  function renderWeekSystems(range){
    var box = document.getElementById("wk-systems"); if(!box) return;
    var real = syScopeList("real"), wk = real.filter(function(e){ return e.date >= range.start && e.date <= range.end; });
    var bt = syTrades(syScopeList("bt").filter(function(e){ return e.date >= range.start && e.date <= range.end; })).length;
    var h = syHealth(real, todayStr());
    var vText = { Continue: "trading like 2020–26", Caution: "stay at minimum size and keep logging", Pause: "minimum size only, or stop, and review" }[h.verdict];
    box.innerHTML =
      '<div class="sy-hc-verdict hc-' + h.verdict.toLowerCase() + '"><b>' + SY_FAMILY + ": " + (h.n < 30 && h.verdict === "Continue" ? "Early days" : h.verdict) + "</b><span>" +
        escapeHtml(h.n < 30 ? h.n + " live trade" + (h.n === 1 ? "" : "s") + " so far; most health lines need about 30." : vText) + "</span></div>" +
      '<h3 class="field-gap">This week (live + forward test)</h3>' + (syTrades(wk).length ? sySummaryTable(wk) : '<div class="hint">No finished system trades this week.</div>') +
      (bt ? '<div class="hint">Plus ' + bt + " backtest trade" + (bt === 1 ? "" : "s") + " logged this week.</div>" : "") +
      '<h3 class="field-gap">Each strategy\'s health (all live trades so far)</h3>' + syStrategyHealthTable(real) +
      '<h3 class="field-gap">Systems vs own trades vs signals this week ($)</h3>' + groupsTable(deriveView(), range);
  }
  function renderWeekly(){
    var range = shownWeekRange();
    var w = weeklyStats(deriveView(), range);

    document.getElementById("week-range-label").textContent =
      (weekOffset === 0 ? "This week · " : "") + range.start + " to " + range.end;
    btnWkNext.disabled = weekOffset >= 0;
    btnWkPdf.disabled = btnWkXlsx.disabled = w.logged === 0;
    document.getElementById("weekly-stats-grid").innerHTML =
      statCard("wkTrades", "Trades", String(w.trades)) +
      statCard("wkIdeas", "Ideas", String(w.ideas)) +
      statCard("wkNet", "Net P/L", w.closed ? fmtMoney(w.net) : "—") +
      statCard("wkWinRate", WEEK_WIN_RATE_LABEL, fmtPct(w.winRate)) +
      weekRulesCard(range);

    document.getElementById("weekly-empty").hidden = w.logged !== 0;
    renderWeekSystems(range);
  }
  renderers.weekly = renderWeekly;

  // ---------- end-of-day review (Day Review tab) ----------
  // Pick a day: its trades (every account) with what the auto checks found,
  // then each rule Kept / Broke / N/A. Every tap saves straight away, so a
  // review can't be lost; the tab badge counts trading days not reviewed yet.
  var rvBadgeHook = null;
  (function(){
    function $(id){ return document.getElementById(id); }
    var view = $("view-review"); if(!view) return;
    var curDate = todayStr(), editingRules = false, rulesDraft = null, clearArmed = false, cache = null;

    function rules(){ return settings.reviewRules || REVIEW_RULES_DEFAULT; }
    function reviews(){ return settings.dayReviews || (settings.dayReviews = []); }
    function reviewFor(date){ return reviews().filter(function(r){ return r.date === date; })[0] || null; }
    function dayLabel(date){
      var d = parseLocalDate(date);
      return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
    }
    function shiftDate(date, n){ var d = parseLocalDate(date); d.setDate(d.getDate() + n); return fmtDateLocal(d); }

    // Trades of every account, by date: rows and ideas (with their legs).
    function index(){
      if(cache) return cache;
      var byDate = {};
      function day(k){ return byDate[k] || (byDate[k] = { rows: [], ideas: [] }); }
      (settings.accounts || []).forEach(function(a){
        var dv = deriveAccount(a.id);
        dv.rows.forEach(function(r){ day(r.trade.date).rows.push(r); });
        dv.ideas.forEach(function(i){
          day(i.date).ideas.push({ idea: i, legs: i.tradeIds.map(function(id){ return dv.byId[id]; }).filter(Boolean) });
        });
      });
      return (cache = byDate);
    }
    function tradingDays(){ return Object.keys(index()).filter(function(k){ return index()[k].rows.length; }).sort(); }
    function dayPL(date){
      var d = index()[date]; if(!d) return null;
      var c = d.rows.filter(function(r){ return r.calc.pl !== null; });
      return c.length ? round2(sum(c.map(function(r){ return r.calc.pl; }))) : null;
    }

    function ideaInfo(x){
      var legs = x.legs, t0 = legs[0].trade;
      var times = legs.map(function(r){ return sbTime(r.trade.time); }).filter(Boolean).sort();
      var closed = legs.filter(function(r){ return r.calc.pl !== null; });
      var open = legs.some(function(r){ return r.calc.isOpen; });
      var grade = ""; legs.forEach(function(r){ if(!grade && r.trade.grade) grade = r.trade.grade; });
      var rub = null; legs.some(function(r){ return !!(rub = rubricFromTrade(r.trade)); });
      return { source: x.idea.source, dir: t0.direction, time: times[0] || "", legs: legs, pl: closed.length ? round2(sum(closed.map(function(r){ return r.calc.pl; }))) : null,
        res: open ? "Open" : ideaResult(x.idea), grade: grade, rubric: rub, idea: x.idea };
    }
    function ideaName(f){ return (f.time ? f.time + " " : "") + f.source + " " + f.dir; }
    function mins(t){ return +t.slice(0, 2) * 60 + +t.slice(3); }

    // What the Trade Log says about the day's rules.
    function evaluate(date){
      var d = index()[date] || { rows: [], ideas: [] };
      var ideas = d.ideas.map(ideaInfo);
      var src = {}; d.rows.forEach(function(r){ src[r.trade.source] = 1; });
      var has = { always: true, any: d.rows.length > 0, own: !!src["Own Trade"], aaron: !!src["Aaron"], signals: !!(src["Thomas"] || src["Lina"] || src["Premium"]) };
      var flags = {};
      function flag(i, why){ (flags[i] = flags[i] || []).push(why); }
      var own = ideas.map(function(f, i){ return { f: f, i: i }; }).filter(function(o){ return o.f.source === "Own Trade"; });
      var seq = own.slice();
      if(seq.every(function(o){ return o.f.time; })) seq.sort(function(a, b){ return mins(a.f.time) - mins(b.f.time); });
      var A = { risk: [], grade: [], twoLoss: [], open: [], logged: [] };

      ideas.forEach(function(f, i){
        var pct = riskPctForSource(f.source, settings, f.idea.balanceBefore);
        if(pct){
          var risk = 0, n = 0;
          f.legs.forEach(function(r){ if(r.calc.stopDistance && r.calc.lots){ risk += r.calc.lots * r.calc.stopDistance * r.calc.spec.usdPerPip; n++; } });
          var plan = f.idea.balanceBefore * pct / 100;
          if(n && plan > 0 && risk > plan * 1.25 + 0.5){
            A.risk.push(ideaName(f) + ": risked " + fmtUsd(round2(risk)) + " vs the plan's " + fmtUsd(round2(plan)) + " (" + pct + "%)");
            flag(i, "over risk");
          }
        }
        var miss = [];
        if(f.legs.some(function(r){ return num(r.trade.stopLoss) === null; })) miss.push("SL");
        if(f.source === "Own Trade"){ if(!f.time) miss.push("time"); if(!f.grade) miss.push("grade"); }
        if(miss.length){ A.logged.push(ideaName(f) + ": no " + miss.join(", ")); flag(i, "no " + miss.join("/")); }
      });
      own.forEach(function(o){
        var f = o.f;
        if(f.grade === "B" || f.grade === "C"){ A.grade.push(ideaName(f) + " was graded " + f.grade); flag(o.i, "grade " + f.grade); }
        else if(f.rubric && (f.rubric.grade === "B" || f.rubric.grade === "C")){
          A.grade.push(ideaName(f) + " logged " + (f.grade || "ungraded") + ", the rubric says " + f.rubric.grade + " (" + f.rubric.miss.join(", ") + ")");
          flag(o.i, "rubric " + f.rubric.grade);
        }
        var near = openSoonAfter(date, f.time, 15);
        if(near){ A.open.push(ideaName(f) + " — " + near.gap + " min before the " + near.name); flag(o.i, near.gap + " min before " + near.name.replace(" open", "")); }
      });
      var losses = 0;
      seq.forEach(function(o){
        if(losses >= 2){ A.twoLoss.push(ideaName(o.f) + " was taken after " + losses + " own losses"); flag(o.i, "after 2 losses"); }
        if(o.f.res === "L") losses++;
      });

      // Things the log can't decide but worth a second look.
      var H = {};
      function hint(id, s){ (H[id] = H[id] || []).push(s); }
      var aaron = ideas.filter(function(f){ return f.source === "Aaron"; });
      aaron.forEach(function(f){ if(f.idea.hitSL) hint("aaron-close", ideaName(f) + " hit its full SL (" + fmtUsd(f.pl) + ") — did Aaron close or call BE before that?"); });
      if(aaron.length >= 3) hint("aaron-reentry", aaron.length + " Aaron ideas today — were the re-entries near his price?");
      for(var k = 1; k < seq.length; k++){
        var a = seq[k - 1].f, b = seq[k].f;
        if(a.time && b.time && a.dir !== b.dir && mins(b.time) - mins(a.time) <= 60) hint("fomo", "Flipped " + a.dir + " → " + b.dir + " within the hour (" + a.time + " → " + b.time + ")");
      }
      if(own.length >= 3) hint("fomo", own.length + " own trades today");

      var res = {};
      rules().forEach(function(r){
        var applies = !!has[r.when], finds = r.auto ? A[r.auto] : [];
        res[r.id] = { applies: applies, auto: r.auto && applies ? (finds.length ? "broke" : "kept") : "", why: finds, hint: H[r.id] || [] };
      });
      return { ideas: ideas, flags: flags, res: res, any: d.rows.length > 0 };
    }

    // Rule rows to show for a day: the current rules, then any rule the saved
    // review has that was removed since.
    function ruleRows(rv){
      var list = rules().map(function(r){ return { id: r.id, t: r.t, auto: r.auto }; });
      if(rv) rv.items.forEach(function(it){ if(!list.some(function(r){ return r.id === it.id; })) list.push({ id: it.id, t: it.t, auto: "", gone: true }); });
      return list;
    }
    function stateOf(rv, ev, id){
      var it = rv && rv.items.filter(function(x){ return x.id === id; })[0];
      if(it) return it;
      var r = ev.res[id];
      return { id: id, s: !r ? "" : !r.applies ? "na" : r.auto, note: "" };
    }
    function counts(rv, ev){
      var c = { kept: 0, broke: 0, na: 0, open: 0 };
      ruleRows(rv).forEach(function(r){ var s = stateOf(rv, ev, r.id).s; c[s || "open"]++; });
      return c;
    }
    // Saves the day's review, creating it (with every suggestion filled in) on the first change.
    function ensure(date){
      var rv = reviewFor(date);
      if(rv) return rv;
      var ev = evaluate(date);
      rv = normalizeDayReview({ date: date, items: ruleRows(null).map(function(r){ var s = stateOf(null, ev, r.id); return { id: r.id, t: r.t, s: s.s, note: "" }; }) });
      reviews().push(rv);
      settings.dayReviews = normalizeDayReviews(reviews());
      return reviewFor(date);
    }
    function touch(rv){ rv.updatedAt = Date.now(); saveSettings(); updateBadge(); }

    var OUT = { W: ["o-tp", "Win"], L: ["o-sl", "Loss"], BE: ["o-be", "BE"], Open: ["o-open", "Open"] };
    function renderDay(ev){
      var pl = dayPL(curDate), srcCount = {};
      ev.ideas.forEach(function(f){ srcCount[f.source] = (srcCount[f.source] || 0) + 1; });
      var head = Object.keys(srcCount).map(function(k){ return srcCount[k] + " " + k + (srcCount[k] === 1 ? " idea" : " ideas"); }).join(" · ");
      $("rv-day").innerHTML = !ev.any ? '<p class="hint">No trades logged on this day. You can still review it (a no-trade day can break or keep rules too).</p>' :
        '<div class="rv-sum">' + escapeHtml(head) + ' · Day P/L ' + fmtMoney(pl) + "</div>" +
        '<div class="rv-ideas">' + ev.ideas.map(function(f, i){
          var o = OUT[f.res] || OUT.Open, fl = ev.flags[i] || [];
          return '<div class="rv-idea' + (fl.length ? " flagged" : "") + '">' +
            '<span class="rv-time">' + escapeHtml(f.time || "--:--") + "</span>" +
            '<span class="rv-src">' + escapeHtml(f.source) + " " + escapeHtml(f.dir) + (f.legs.length > 1 ? ' <span class="hint">×' + f.legs.length + "</span>" : "") + "</span>" +
            '<span class="sb-out ' + o[0] + '">' + o[1] + "</span>" +
            '<span class="rv-pl">' + fmtMoney(f.pl) + "</span>" +
            (f.source === "Own Trade" ? '<span class="rv-grade">' + escapeHtml(f.grade || "no grade") + (f.rubric && f.rubric.grade !== f.grade ? ' <span class="hint">rubric ' + f.rubric.grade + "</span>" : "") + "</span>" : "") +
            '<button type="button" class="ghost small" data-edit="' + escapeHtml(f.legs[0].trade.id) + '">Open</button>' +
            (fl.length ? '<span class="rv-flags">⚠ ' + escapeHtml(fl.join(" · ")) + "</span>" : "") +
          "</div>";
        }).join("") + "</div>";
    }

    function renderRules(ev){
      if(editingRules) return renderEditor();
      var rv = reviewFor(curDate), c = counts(rv, ev);
      $("rv-score").innerHTML = (c.broke ? '<span class="rv-pill bad">' + c.broke + " broken</span>" : '<span class="rv-pill ok">No rule broken</span>') +
        (c.open ? ' <span class="rv-pill todo">' + c.open + " to answer</span>" : "") + ' <span class="hint">' + (rv ? "Saved" : "Not started — tap anything to save") + "</span>";
      $("rv-rules").innerHTML = ruleRows(rv).map(function(r){
        var st = stateOf(rv, ev, r.id), info = ev.res[r.id] || { applies: true, auto: "", why: [], hint: [] };
        var auto = "";
        if(r.auto && info.applies){
          auto = info.why.length ? '<div class="rv-auto bad">Auto check: ' + info.why.map(escapeHtml).join("<br>") + "</div>" :
            '<div class="rv-auto ok">Auto check: nothing found' + (r.id === "open-news" ? " near an open — news is yours to check" : "") + "</div>";
          if(rv && st.s === "kept" && info.auto === "broke") auto += '<div class="rv-auto bad">You marked it kept, but the auto check now finds a break.</div>';
        }
        var hints = (info.hint || []).map(function(h){ return '<div class="rv-hint">Check: ' + escapeHtml(h) + "</div>"; }).join("");
        return '<div class="rv-rule s-' + (st.s || "open") + '" data-id="' + escapeHtml(r.id) + '">' +
          '<div class="rv-rule-top"><div class="rv-t">' + escapeHtml(r.t) + (r.auto ? ' <span class="rv-tag">auto</span>' : "") + (r.gone ? ' <span class="rv-tag">removed rule</span>' : "") +
            (!info.applies && !rv ? ' <span class="hint">· didn\'t apply today</span>' : "") + "</div>" +
          '<div class="bt-chips rv-states">' + [["kept", "Kept"], ["broke", "Broke"], ["na", "N/A"]].map(function(x){
            return '<button type="button" class="bt-chip rv-st rv-' + x[0] + (st.s === x[0] ? " on" : "") + '" aria-pressed="' + (st.s === x[0]) + '" data-s="' + x[0] + '">' + x[1] + "</button>";
          }).join("") + "</div></div>" + auto + hints +
          (st.s === "broke" ? '<input type="text" class="rv-note" placeholder="What happened, and what I\'ll do next time" value="' + escapeHtml(st.note || "") + '">' : "") +
        "</div>";
      }).join("");
      ["other", "well", "focus"].forEach(function(k){ var el = $("rv-" + k); if(document.activeElement !== el) el.value = rv ? rv[k] : ""; });
      $("rv-clear").hidden = !rv;
      $("rv-clear").textContent = clearArmed ? "Tap again to clear this review" : "Clear this review";
    }

    function renderEditor(){
      $("rv-score").innerHTML = '<span class="hint">Editing rules — past reviews keep what they were marked.</span>';
      $("rv-rules").innerHTML = rulesDraft.map(function(r, i){
        return '<div class="rv-edit-row" data-i="' + i + '"><input type="text" class="rv-ed-t" value="' + escapeHtml(r.t) + '" placeholder="The rule">' +
          '<select class="rv-ed-w">' + Object.keys(REVIEW_WHEN).map(function(k){ return '<option value="' + k + '"' + (r.when === k ? " selected" : "") + ">" + escapeHtml(REVIEW_WHEN[k]) + "</option>"; }).join("") + "</select>" +
          (r.auto ? '<span class="rv-tag">auto</span>' : "") +
          '<button type="button" class="ghost small" data-ed="up" aria-label="Move up">↑</button><button type="button" class="ghost small danger" data-ed="del" aria-label="Remove">✕</button></div>';
      }).join("") +
        '<div class="form-actions field-gap"><button type="button" class="ghost small" data-ed="add">+ Add rule</button><button type="button" class="ghost small" data-ed="default">Back to the default rules</button></div>' +
        '<div class="form-actions field-gap"><button type="button" class="primary" data-ed="save">Save rules</button><button type="button" class="ghost" data-ed="cancel">Cancel</button></div>';
    }

    function renderProgress(){
      var revs = reviews().slice().sort(function(a, b){ return a.date < b.date ? -1 : 1; });
      var broke = function(rv){ return rv.items.filter(function(it){ return it.s === "broke"; }).length; };
      var today = todayStr(), days = tradingDays(), from30 = shiftDate(today, -30);
      var recent = days.filter(function(d){ return d >= from30 && d < today; });
      var unrev = recent.filter(function(d){ return !reviewFor(d); });
      var last30 = revs.filter(function(r){ return r.date >= from30; });
      var clean = last30.filter(function(r){ return !broke(r); }).length;
      var streak = 0;
      for(var i = revs.length - 1; i >= 0 && !broke(revs[i]); i--) streak++;
      var best = 0, run = 0;
      revs.forEach(function(r){ run = broke(r) ? 0 : run + 1; if(run > best) best = run; });
      var wk = getWeekRange(new Date()), lwk = getWeekRange(parseLocalDate(shiftDate(wk.start, -7)));
      var inWk = function(w){ return sum(revs.filter(function(r){ return r.date >= w.start && r.date <= w.end; }).map(broke)); };
      var plOf = function(list){ var v = list.map(function(r){ return dayPL(r.date); }).filter(function(x){ return x !== null; }); return v.length ? mean(v) : null; };
      var cleanDays = revs.filter(function(r){ return !broke(r); }), breakDays = revs.filter(function(r){ return broke(r); });
      $("rv-tiles").innerHTML =
        statCard("rvDays", "Days reviewed", String(revs.length), unrev.length ? unrev.length + " trading day" + (unrev.length === 1 ? "" : "s") + " not reviewed (30d)" : "All recent trading days reviewed") +
        statCard("rvClean", "Clean days (30d)", last30.length ? Math.round(clean / last30.length * 100) + "%" : "—", last30.length ? clean + " of " + last30.length + " with no rule broken" : "") +
        statCard("rvStreak", "Clean streak", String(streak), "Best: " + best) +
        statCard("rvWeek", "Rules broken this week", String(inWk(wk)), "Last week: " + inWk(lwk)) +
        statCard("rvPlClean", "Avg day, no breaks", fmtMoney(plOf(cleanDays)), cleanDays.length + " days") +
        statCard("rvPlBroke", "Avg day, with breaks", fmtMoney(plOf(breakDays)), breakDays.length + " days");

      // Breaks per week, last 8 weeks.
      var weeks = [];
      for(var w = 7; w >= 0; w--){
        var r = getWeekRange(parseLocalDate(shiftDate(wk.start, -7 * w)));
        var inR = revs.filter(function(x){ return x.date >= r.start && x.date <= r.end; });
        weeks.push({ start: r.start, n: sum(inR.map(broke)), days: inR.length });
      }
      var max = Math.max.apply(null, weeks.map(function(x){ return x.n; }).concat([1]));
      $("rv-weeks").innerHTML = weeks.some(function(x){ return x.days; }) ? '<h4>Rules broken per week</h4>' + weeks.map(function(x){
        return '<div class="rv-bar"><span class="rv-bar-l">' + escapeHtml(fmtDayShort(x.start)) + '</span><span class="rv-bar-t"><span style="width:' + (x.n / max * 100) + '%"></span></span><span class="rv-bar-n">' +
          (x.days ? x.n + " · " + x.days + " day" + (x.days === 1 ? "" : "s") : '<span class="hint">no reviews</span>') + "</span></div>";
      }).join("") : "";

      // Which rules break most.
      var per = {};
      revs.forEach(function(rv){ rv.items.forEach(function(it){
        var p = per[it.id] = per[it.id] || { t: it.t, broke: 0, kept: 0, last: "" };
        if(it.s === "broke"){ p.broke++; p.last = rv.date; } else if(it.s === "kept") p.kept++;
      }); });
      rules().forEach(function(r){ if(per[r.id]) per[r.id].t = r.t; });
      var ids = Object.keys(per).filter(function(k){ return per[k].broke; }).sort(function(a, b){ return per[b].broke - per[a].broke || (per[a].last < per[b].last ? 1 : -1); });
      $("rv-most").innerHTML = ids.length ? '<h4>Most broken rules</h4><table class="mini-table rv-most-t"><thead><tr><th>Rule</th><th>Broken</th><th>Kept</th><th>Last broken</th></tr></thead><tbody>' +
        ids.map(function(k){ var p = per[k]; return "<tr><td>" + escapeHtml(p.t) + '</td><td class="neg">' + p.broke + "</td><td>" + p.kept + "</td><td>" + escapeHtml(fmtDayShort(p.last)) + "</td></tr>"; }).join("") +
        "</tbody></table>" : (revs.length ? '<p class="hint">No rule broken in any review yet.</p>' : "");

      // Recent days: reviews and trading days still to review.
      var dates = days.filter(function(d){ return d >= shiftDate(today, -14); });
      revs.forEach(function(r){ if(dates.indexOf(r.date) === -1) dates.push(r.date); });
      dates.sort().reverse();
      $("rv-list").innerHTML = dates.length ? dates.slice(0, 40).map(function(d){
        var rv = reviewFor(d), n = rv ? broke(rv) : 0, pl = dayPL(d);
        var names = rv ? rv.items.filter(function(it){ return it.s === "broke"; }).map(function(it){ return it.t.split(/[—:→]/)[0].trim(); }) : [];
        return '<button type="button" class="rv-li' + (d === curDate ? " on" : "") + '" data-date="' + d + '"><span class="rv-li-d">' + escapeHtml(dayLabel(d)) + "</span>" +
          (!rv ? '<span class="rv-pill todo">Not reviewed</span>' : n ? '<span class="rv-pill bad">' + n + " broken</span>" : '<span class="rv-pill ok">Clean</span>') +
          '<span class="rv-li-pl">' + (pl === null ? "" : fmtMoney(pl)) + "</span>" +
          '<span class="rv-li-why">' + escapeHtml(names.join(" · ")) + "</span></button>";
      }).join("") : '<p class="hint">Nothing logged yet.</p>';
    }
    function fmtDayShort(date){ if(!date) return ""; var d = parseLocalDate(date); return d.getDate() + " " + MONTHS[d.getMonth()]; }

    function render(){
      cache = null;
      $("rv-date").value = curDate;
      $("rv-date-label").textContent = dayLabel(curDate) + (curDate === todayStr() ? " · today" : "");
      $("rv-next").disabled = curDate >= todayStr();
      var ev = evaluate(curDate);
      renderDay(ev);
      renderRules(ev);
      renderProgress();
      $("rv-edit-rules").hidden = editingRules;
    }
    function go(date){ if(!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return; curDate = date > todayStr() ? todayStr() : date; clearArmed = false; render(); }
    // Previous / next day with trades (or a review); skips empty days.
    function step(dir){
      var list = tradingDays(); reviews().forEach(function(r){ if(list.indexOf(r.date) === -1) list.push(r.date); }); list.sort();
      var pick = null;
      if(dir < 0){ for(var i = list.length - 1; i >= 0; i--) if(list[i] < curDate){ pick = list[i]; break; } }
      else { for(var j = 0; j < list.length; j++) if(list[j] > curDate){ pick = list[j]; break; } }
      go(pick || (dir > 0 ? todayStr() : shiftDate(curDate, -1)));
    }

    $("rv-prev").addEventListener("click", function(){ step(-1); });
    $("rv-next").addEventListener("click", function(){ step(1); });
    $("rv-today").addEventListener("click", function(){ go(todayStr()); });
    $("rv-date").addEventListener("change", function(){ go($("rv-date").value); });
    $("rv-list").addEventListener("click", function(ev){ var b = ev.target.closest("[data-date]"); if(b){ go(b.dataset.date); $("rv-day-panel").scrollIntoView({ block: "start", behavior: "smooth" }); } });
    $("rv-day").addEventListener("click", function(ev){ var b = ev.target.closest("[data-edit]"); if(b) startEdit(b.dataset.edit); });

    $("rv-rules").addEventListener("click", function(ev){
      if(editingRules) return editorClick(ev);
      var b = ev.target.closest(".rv-st"); if(!b) return;
      var id = b.closest(".rv-rule").dataset.id, rv = ensure(curDate);
      var it = rv.items.filter(function(x){ return x.id === id; })[0];
      if(!it){ var r = ruleRows(rv).filter(function(x){ return x.id === id; })[0]; it = { id: id, t: r ? r.t : id, s: "", note: "" }; rv.items.push(it); }
      it.s = it.s === b.dataset.s ? "" : b.dataset.s;
      touch(rv); render();
      if(it.s === "broke"){ var inp = view.querySelector('.rv-rule[data-id="' + id + '"] .rv-note'); if(inp) inp.focus(); }
    });
    $("rv-rules").addEventListener("input", function(ev){
      if(!ev.target.classList.contains("rv-note")) return;
      var id = ev.target.closest(".rv-rule").dataset.id, rv = ensure(curDate);
      rv.items.forEach(function(x){ if(x.id === id) x.note = ev.target.value.slice(0, 2000); });
      touch(rv);
    });
    ["other", "well", "focus"].forEach(function(k){
      $("rv-" + k).addEventListener("input", function(){
        var had = !!reviewFor(curDate), rv = ensure(curDate);
        rv[k] = $("rv-" + k).value.slice(0, k === "focus" ? 2000 : 4000);
        touch(rv);
        if(!had){ cache = null; renderRules(evaluate(curDate)); renderProgress(); }
      });
    });
    $("rv-rest-kept").addEventListener("click", function(){
      var rv = ensure(curDate), ev = evaluate(curDate);
      ruleRows(rv).forEach(function(r){
        var it = rv.items.filter(function(x){ return x.id === r.id; })[0];
        if(!it){ it = { id: r.id, t: r.t, s: "", note: "" }; rv.items.push(it); }
        if(!it.s) it.s = ev.res[r.id] && !ev.res[r.id].applies ? "na" : "kept";
      });
      touch(rv); render();
    });
    $("rv-clear").addEventListener("click", function(){
      if(!clearArmed){ clearArmed = true; render(); return; }
      clearArmed = false;
      settings.dayReviews = reviews().filter(function(r){ return r.date !== curDate; });
      saveSettings(); updateBadge(); render();
    });

    // ---- editing the rule list ----
    $("rv-edit-rules").addEventListener("click", function(){ editingRules = true; rulesDraft = rules().map(function(r){ return Object.assign({}, r); }); render(); });
    function readEditor(){
      Array.prototype.forEach.call(view.querySelectorAll(".rv-edit-row"), function(row){
        var r = rulesDraft[+row.dataset.i]; if(!r) return;
        r.t = row.querySelector(".rv-ed-t").value; r.when = row.querySelector(".rv-ed-w").value;
      });
    }
    function editorClick(ev){
      var b = ev.target.closest("[data-ed]"); if(!b) return;
      readEditor();
      var row = b.closest(".rv-edit-row"), i = row ? +row.dataset.i : -1, a = b.dataset.ed;
      if(a === "del") rulesDraft.splice(i, 1);
      else if(a === "up" && i > 0){ var x = rulesDraft[i]; rulesDraft[i] = rulesDraft[i - 1]; rulesDraft[i - 1] = x; }
      else if(a === "add") rulesDraft.push({ id: makeId(), t: "", when: "always", auto: "" });
      else if(a === "default") rulesDraft = REVIEW_RULES_DEFAULT.map(function(r){ return Object.assign({}, r); });
      else if(a === "cancel"){ editingRules = false; }
      else if(a === "save"){
        var list = normalizeReviewRules(rulesDraft);
        settings.reviewRules = list && JSON.stringify(list) !== JSON.stringify(REVIEW_RULES_DEFAULT) ? list : null;
        saveSettings(); editingRules = false;
      }
      render();
      if(a === "add"){ var ins = view.querySelectorAll(".rv-ed-t"); if(ins.length) ins[ins.length - 1].focus(); }
    }

    function updateBadge(){
      var tab = $("tab-review"); if(!tab) return;
      cache = null;
      var today = todayStr(), from = shiftDate(today, -7);
      var n = tradingDays().filter(function(d){ return d >= from && d < today && !reviewFor(d); }).length;
      var b = tab.querySelector(".tab-count");
      if(n && !b){ b = document.createElement("span"); b.className = "tab-count"; tab.appendChild(b); }
      if(b){ if(n){ b.textContent = n; b.title = n + " trading day" + (n === 1 ? "" : "s") + " not reviewed"; } else b.remove(); }
    }
    rvBadgeHook = updateBadge;
    renderers.review = render;
  })();

  // ---------- ORB Tester ----------
  // Replay tester for the 15-minute opening range at the three opens (Asia,
  // London, NYSE) — the same fields as the ORB Backtest sheet. Per session:
  // the box (high/low → midline, range, size) and the context; then each entry.
  // Planned R, R, price vs the midline and with/against the first break work
  // themselves out. Stored in settings.orbLog (one record per date + session),
  // settings.orbIdeas and settings.orbRules (null = the starter versions).
  // NYPM = New York PM: its ORB is the first 15M candle from 13:30 New York time (4h after the NYSE open).
  var OT_SESSIONS = ["Asia", "London", "NY", "NYPM"];
  function otName(x){ return x === "NY" ? "New York" : x === "NYPM" ? "NY PM" : x; }
  // SMT read at the break: gold's 5M body close outside the ORB, and whether silver and XAUEUR closed outside the same side.
  var OT_SMT_SIDE = ["High", "Low"], OT_SMT_YN = ["Broke too", "Didn't break"];
  function otSmt(e){
    if(!e || !e.xauBreak || !e.xagBreak || !e.eurBreak) return null;
    var all = e.xagBreak === "Broke too" && e.eurBreak === "Broke too";
    var failed = [e.xagBreak === "Didn't break" ? "XAG" : "", e.eurBreak === "Didn't break" ? "XAUEUR" : ""].filter(Boolean);
    var up = e.xauBreak === "High";
    var dir = all ? (up ? "Buy" : "Sell") : (up ? "Sell" : "Buy");
    return { type: all ? "Continuation (all 3 broke)" : "SMT failure (reversal)", dir: dir,
      failed: failed.join(" + "),
      text: all ? "All 3 closed outside the ORB " + e.xauBreak.toLowerCase() + " → continuation " + dir.toLowerCase()
                : failed.join(" and ") + " didn't break the " + e.xauBreak.toLowerCase() + " → " + (up ? "bearish" : "bullish") + " SMT → " + dir.toLowerCase() };
  }
  // Sessions shown in the ORB Tester (settings.orbShow); null = all three.
  function otShown(){ var v = settings.orbShow; return Array.isArray(v) && v.length ? OT_SESSIONS.filter(function(x){ return v.indexOf(x) >= 0; }) : OT_SESSIONS.slice(); }
  var OT_TREND = ["Up", "Down", "Range"];
  var OT_BIAS_TF = ["Up", "Down", "Ranging"];
  // 5-position ladder (16 Dec 2026): legs close at TP1–TP4 (pips from the entry), the 5th is the runner;
  // SL to BE on what's left once +50 is hit. The 1-position comparison = the same trade held to +200 with BE at +50.
  // Runner (5th leg): TP at +500; once TP4 (+200) hits its SL goes to +100 automatically, then it's
  // trailed with structure at roughly half the open profit (+300 → +150).
  var OT_LADDER_TPS = [50, 100, 150, 200], OT_LADDER_BE = 50, OT_SINGLE_TP = 200, OT_RUNNER_TP = 500, OT_RUNNER_LOCK = 100;
  // Sizing stop (17 Dec 2026): every ORB trade is sized as if the SL were 100 pips. The SL starts at 100 and moves
  // to closer structure if there is any. R is worked out both ways: on the 100-pip size (what the account makes)
  // and on the actual SL (the trade's own R:R). A blank SL = 100 pips.
  var OT_SIZE_PIPS = 100;
  function otRBasis(){ return settings.orbRBasis === "sl" ? "sl" : "100"; }
  // Where the SL sat, from its distance: 100 pips, or closer = structure.
  function otSlAt(c){ var p = c.riskPips; return p === null || p === undefined ? "" : p > OT_SIZE_PIPS + 0.5 ? "Past 100 pips" : p >= OT_SIZE_PIPS - 0.5 ? "100 pips" : "Structure"; }
  // Setup: what was tapped, otherwise what the SMT read says (all 3 broke = continuation, one didn't = failure).
  function otSetupOf(e){
    if(OT_SETUP_PICK.indexOf(e.setup) >= 0) return e.setup;
    var sm = otSmt(e);
    if(sm) return sm.failed ? "Breakout failure (reversal)" : "Breakout continuation";
    return e.setup === "Failed move (break-back)" ? "Breakout failure (reversal)" : "";
  }
  var OT_HITS = ["0", "1", "2", "3", "4", "5"];
  var OT_BIAS_KEYS = [["h4", "4H"], ["h1", "1H"], ["m30", "30M"], ["m15", "15M"]];
  var OT_BREAK = ["High", "Low", "None"];
  var OT_NEWS = ["None", "Red folder"];
  var OT_REASONS = ["No bias", "Break against the bias", "No break", "Chopped inside range", "No pattern", "No confirmation candle", "News spike", "Range too big", "Other"];
  var OT_SETUPS = ["Breakout continuation", "Breakout failure (reversal)", "Break & retest (BNR)", "Three-bar", "Structure break", "Failed move (break-back)", "Midline reject", "Midline reclaim"];
  // 17 Dec 2026: only two setups now, and a 1-position trade ends TP, SL, BE or closed early (no SL management).
  var OT_SETUP_PICK = ["Breakout continuation", "Breakout failure (reversal)"];
  var OT_RESULT_PICK = ["TP", "SL", "BE", "Closed early"];
  var OT_TF = ["1M", "2M", "5M", "15M"];
  var OT_SLAT = ["Other side of range", "Midline", "Three-bar candle 2", "Structure", "Fixed"];
  var OT_TARGET = ["Midline", "Range high/low", "Next structure", "Fixed 2R", "Trailed"];
  var OT_RESULT = ["TP", "SL", "BE", "Trailed SL hit", "Closed early"];
  // How price behaved inside the 15-min box, whether the first break held,
  // what made you click, and every SL move after entry (with why).
  var OT_INRANGE = ["Drifting up (HH/HL)", "Drifting down (LH/LL)", "Two-sided chop", "One big candle"];
  var OT_HELD = ["Held", "Failed (back inside)"];
  var OT_TRIGGERS = ["Big-body candle close", "Close back inside", "Wick rejection", "Retest hold", "Consolidation break", "Three-bar", "Engulfing", "Morning / evening star", "CHoCH", "iFVG"];
  var OT_SILVER = ["Broke same way", "Lagged", "Not checked"];
  var OT_DAYTYPE = ["Trend", "Range / chop", "V reversal"];
  var OT_GRADES = ["A+", "A", "B"];
  var OT_SIZES = ["<60", "60–100", "100–150", "150+"];
  var OT_STATUS = ["Watching", "Testing", "Kept", "Dropped", "Known"];
  var OT_DAYS_OFF = {
    "2026-01-01": "New Year — market closed", "2026-04-03": "Good Friday — market closed", "2026-12-25": "Christmas — market closed",
    "2026-01-19": "US holiday — NY thin", "2026-02-16": "US holiday — NY thin", "2026-05-25": "US holiday — NY thin",
    "2026-06-19": "US holiday — NY thin", "2026-07-03": "US holiday — NY thin", "2026-09-07": "US holiday — NY thin",
    "2026-11-26": "US Thanksgiving — NY thin", "2026-12-28": "UK holiday — London thin"
  };
  var OT_IDEAS_DEFAULT = [
    ["Between the midline and the ORB high = bullish, between the midline and the ORB low = bearish; beyond the high/low = trending", "'Price vs midline' is set from the entry price; compare the rows in the stats", "Watching"],
    ["Failed break: price breaks out, a candle closes back inside, trade the other way", "First break held? = Failed; Setup = Failed move. Coded test 2014–2022: best idea so far in Asia, weak in NY", "Testing"],
    ["Big-body 1M close out of the range = the move is real", "Entry trigger = Big-body candle close; compare with the other triggers", "Watching"],
    ["Chop inside the range (LH/LL) = weakness on that side, break goes the other way", "Inside the range = Drifting down / up; compare with the first break direction", "Watching"],
    ["Morning / evening star at an ORB edge or the midline", "Entry trigger = Morning / evening star", "Watching"],
    ["Trades ran 3–6R before turning in the first 5 replays: hold or trail beyond 2R?", "Log every SL move with its reason; Max R for shows what holding would have given", "Watching"],
    ["BE when a candle closes through the midline in my favour", "Log the SL move with reason 'Midline crossed' and compare BE-stopped trades vs where price went", "Watching"],
    ["Narrower ranges did better in the coded test (60–100 pips best in one version)", "Range size is filled in automatically", "Watching"]
  ];
  var OT_RULES_DEFAULT = [
    ["Sessions (SAST)", "Asia 03:00, London 09:00, NY 16:30; an hour earlier while the US is on summer time (mid-March to early November). The tester shows the right times for each day. Trade until 3 hours after the open."],
    ["Bias first", "Before the open, read the EMA order (25/50/100/200) on 4H, 1H, 30M and 15M. All 4 agree = A, 3 with none against = B, anything else = no bias. No bias = no trade."],
    ["What I read", "The 15-minute ORB (first candle, wicks included) and the 5M for the break; the 1M only to fine-tune the entry. No SMT, no silver."],
    ["The box", "ORB high, ORB low and the midline (half-way). Type high and low; midline and range size fill in themselves."],
    ["Midline", "Between the midline and the ORB high = bullish, between the midline and the ORB low = bearish. Beyond the high or low = trending that way."],
    ["Breaks", "The trade: a 5M body candle close (BCC) outside the range in the direction of the bias. A break against the bias is not traded. A wick out and back is not a break. A close back inside = the break failed."],
    ["Setups", "Breakout continuation · Break & retest of the ORB edge · Failed move (close back inside → the other way) · Midline reject / reclaim · Three-bar · Structure break."],
    ["Entry triggers", "Big-body candle close · close back inside · wick rejection · retest hold · consolidation break · engulfing · morning / evening star."],
    ["Stop and target", "Stop at the invalidation: the midline, the other side of the pattern, or the structure. Target the next ORB level (midline / range high or low) or a fixed 1.5–2R; 1.5R minimum."],
    ["Management", "Log every SL move with its time and reason (BE on a midline close in my favour, trail under new structure). Max R for tells us later whether holding beats the fixed target."],
    ["Grade (BEFORE the result)", "A+ = clean 1M pattern at an ORB level + BCC confirmation + room to the target ≥ 2R. A = clean pattern. B = anything forced."],
    ["Notes", "Write the read in my own words. Anything I want to test → Test ideas. Change rules only between blocks of ~30 trades, one at a time."]
  ];
  function otPick(list, v){ return list.indexOf(v) === -1 ? "" : v; }
  function otTime(v){ var m = /^(\d{1,2}):?(\d{2})$/.exec(str(v).trim()); return m && +m[1] < 24 && +m[2] < 60 ? (m[1].length === 1 ? "0" : "") + m[1] + ":" + m[2] : ""; }
  function normalizeOrbEntry(e){
    e = e && typeof e === "object" ? e : {};
    var hits = num(e.hits);
    return { id: str(e.id) || makeId(), dir: otPick(DIRECTIONS, e.dir), setup: otPick(OT_SETUPS, e.setup), tf: e.tf === undefined ? "5M" : otPick(OT_TF, e.tf),   // new entries: the 5M close is the entry
      // 5 positions (ladder) by default for new entries; older single-position entries with a result stay single.
      ladder: e.ladder === undefined ? !e.result : e.ladder === true,
      xauBreak: otPick(OT_SMT_SIDE, e.xauBreak), xagBreak: otPick(OT_SMT_YN, e.xagBreak), eurBreak: otPick(OT_SMT_YN, e.eurBreak),
      hits: hits !== null && hits >= 0 && hits <= 5 ? Math.round(hits) : null,
      time: str(e.time).slice(0, 5), price: num(e.price), sl: num(e.sl), tp: num(e.tp),
      slAt: otPick(OT_SLAT, e.slAt), target: otPick(OT_TARGET, e.target), result: otPick(OT_RESULT, e.result), exit: num(e.exit),
      maxFor: num(e.maxFor), maxAgainst: num(e.maxAgainst), grade: otPick(OT_GRADES, e.grade), trigger: otPick(OT_TRIGGERS, e.trigger),
      steps: Array.isArray(e.steps) ? e.steps.slice(0, 20).map(normalizeOrbStep) : [],
      // A setup seen but not taken: logged with what it would have done, kept out of the real stats.
      missed: e.missed === true, inTrade: e.missed === true && e.inTrade === true, missedWhy: str(e.missedWhy).slice(0, 1000), copiedAt: Number(e.copiedAt) || 0,
      // Free text next to the buttons: one button is the main pick, the note says everything else that happened.
      setupNote: str(e.setupNote).slice(0, 600), triggerNote: str(e.triggerNote).slice(0, 600), slNote: str(e.slNote).slice(0, 600),
      tpNote: str(e.tpNote).slice(0, 600), resultNote: str(e.resultNote).slice(0, 600) };
  }
  // One SL move after entry: when, where to, why.
  function normalizeOrbStep(x){
    x = x && typeof x === "object" ? x : {};
    // The reason is typed for now; once ~30 trades show the common ones they become buttons.
    // An older button choice carries over as the typed text.
    return { id: str(x.id) || makeId(), time: str(x.time).slice(0, 5), sl: num(x.sl), reason: str(x.reason).slice(0, 300) };
  }
  // Where a moved SL sits against the entry: still a (smaller) loss = De-risk,
  // at the entry (within 1 pip) = BE, past it = In profit; further away than
  // the original stop = Widened.
  var OT_STAGES = ["Widened", "De-risk", "BE", "In profit"];
  function orbStepStage(e, st){
    if(!st || st.sl === null || e.price === null || !e.dir) return "";
    var sign = e.dir === "Sell" ? -1 : 1, d = (st.sl - e.price) * sign / FALLBACK_PIP_SIZE;
    if(Math.abs(d) < 1) return "BE";
    if(d > 0) return "In profit";
    return e.sl !== null && (st.sl - e.sl) * sign < 0 ? "Widened" : "De-risk";
  }
  function orbStepsText(e){
    return (e.steps || []).map(function(st){ var g = orbStepStage(e, st); return (st.time ? st.time + " " : "") + "SL to " + (st.sl === null ? "?" : st.sl) + (g ? " [" + g + "]" : "") + (st.reason ? " (" + st.reason.replace(/[;\n]+/g, ",") + ")" : ""); }).join("; ");
  }
  function normalizeOrbSession(s){
    s = s && typeof s === "object" ? s : {};
    return { id: str(s.id) || makeId(), date: /^\d{4}-\d{2}-\d{2}$/.test(str(s.date)) ? str(s.date) : "", session: otPick(OT_SESSIONS, s.session),
      high: num(s.high), low: num(s.low), trend: otPick(OT_TREND, s.trend),
      // Pre-open bias from the EMA order (25/50/100/200) on each timeframe — same read as the EMA Tester.
      h4: otPick(OT_BIAS_TF, s.h4), h1: otPick(OT_BIAS_TF, s.h1), m30: otPick(OT_BIAS_TF, s.m30), m15: otPick(OT_BIAS_TF, s.m15),
      h4o: str(s.h4o).slice(0, 40), h1o: str(s.h1o).slice(0, 40), m30o: str(s.m30o).slice(0, 40), m15o: str(s.m15o).slice(0, 40), firstBreak: otPick(OT_BREAK, s.firstBreak), news: otPick(OT_NEWS, s.news),
      inRange: otPick(OT_INRANGE, s.inRange), held: otPick(OT_HELD, s.held), breakTime: str(s.breakTime).slice(0, 5), failTime: str(s.failTime).slice(0, 5),
      noSetup: s.noSetup === true, reason: otPick(OT_REASONS, s.reason),
      entries: Array.isArray(s.entries) ? s.entries.map(normalizeOrbEntry) : [],
      silver: otPick(OT_SILVER, s.silver), dayType: otPick(OT_DAYTYPE, s.dayType), notes: str(s.notes), updatedAt: num(s.updatedAt) || 0,
      // Live = traded in real time on the account; otherwise a replay backtest. Closed = saved and folded away.
      live: s.live === true, closed: s.closed === true };
  }
  // One record per date + session (the newest wins).
  function normalizeOrbLog(v){
    if(!Array.isArray(v)) return [];
    var by = {};
    v.map(normalizeOrbSession).filter(function(s){ return s.date && s.session; }).forEach(function(s){
      var k = s.date + "|" + s.session;
      if(!by[k] || s.updatedAt >= by[k].updatedAt) by[k] = s;
    });
    return Object.keys(by).sort().map(function(k){ return by[k]; });
  }
  function otDefaultIdeas(){
    return OT_IDEAS_DEFAULT.map(function(x, i){ return { id: "seed-" + i, date: "2026-12-03", idea: x[0], how: x[1], status: x[2], trades: "", result: "" }; });
  }
  function normalizeOrbIdeas(v){
    if(!Array.isArray(v)) return null;
    return v.filter(function(x){ return x && typeof x === "object"; }).map(function(x){
      return { id: str(x.id) || makeId(), date: /^\d{4}-\d{2}-\d{2}$/.test(str(x.date)) ? str(x.date) : todayStr(), idea: str(x.idea), how: str(x.how),
        status: otPick(OT_STATUS, x.status) || "Watching", trades: str(x.trades), result: str(x.result) };
    });
  }
  function normalizeOrbRules(v){
    if(!Array.isArray(v)) return null;
    return v.filter(function(x){ return Array.isArray(x) && (str(x[0]).trim() || str(x[1]).trim()); }).map(function(x){ return [str(x[0]).trim(), str(x[1]).trim()]; });
  }
  function otSizeOf(p){ return p === null ? "" : p < 60 ? "<60" : p < 100 ? "60–100" : p < 150 ? "100–150" : "150+"; }
  // Everything that works itself out for one entry of a session.
  function orbCalc(s, e, pip){
    pip = pip || FALLBACK_PIP_SIZE;
    var box = s.high !== null && s.low !== null && s.high > s.low;
    var mid = box ? (s.high + s.low) / 2 : null, rangePips = box ? (s.high - s.low) / pip : null;
    var out = { mid: mid, rangePips: rangePips, size: otSizeOf(rangePips), risk: null, plannedR: null, r: null, vsMid: "", withTrend: "", withBreak: "", withBias: "", warn: "", lastSl: null, moves: 0 };
    var bias = emaBias(s);
    out.bias = bias;
    out.biasLabel = bias.dir ? (bias.dir === "Buy" ? "Buy " : "Sell ") + bias.grade : bias.grade === "C" ? "Mixed (C)" : "";
    if(!e) return out;
    // No direction tapped: read it from the SL side (SL below the entry = buy).
    var dirOf = e.dir || (e.price !== null && e.sl !== null && e.sl !== e.price ? (e.sl < e.price ? "Buy" : "Sell") : "");
    var sign = dirOf === "Sell" ? -1 : 1;
    var sl = e.sl !== null ? e.sl : e.price !== null && e.dir ? e.price - sign * OT_SIZE_PIPS * pip : null;
    out.slDefault = e.sl === null && sl !== null;
    if(e.price !== null && sl !== null && e.price !== sl) out.risk = Math.abs(e.price - sl);
    if(out.risk && e.tp !== null) out.plannedR = Math.round(Math.abs(e.tp - e.price) / out.risk * 100) / 100;
    if(e.result === "TP") out.r = out.plannedR;
    // Ladder: legs that hit TP1..TPn bank those pips; the rest close at the exit price if given,
    // otherwise at BE (once TP1 / +50 was hit) or at the SL (nothing hit).
    if(e.ladder && e.hits !== null && out.risk){
      var rp = out.risk / pip, n = OT_LADDER_TPS.length + 1, sum = 0, ex = e.exit !== null ? (e.exit - e.price) * sign / pip : null;
      var tps = OT_LADDER_TPS.concat([OT_RUNNER_TP]);
      // "5" with a close price typed = TP4 hit and the runner closed at that price (only a blank close means the +500 TP).
      var hits = e.hits === 5 && ex !== null ? 4 : e.hits;
      for(var h = 0; h < hits; h++) sum += tps[h];
      // What's left: closed at the typed price; else the runner at its +100 lock (after TP4),
      // BE (after TP1) or the SL (nothing hit).
      var rest = ex !== null ? ex : hits >= 4 ? OT_RUNNER_LOCK : hits >= 1 ? 0 : -rp;
      sum += (n - hits) * rest;
      out.ladder = true;
      out.r = Math.round(sum / (n * rp) * 100) / 100;
      // Same trade with the runner closed at TP4 (+200) instead: is the runner worth keeping?
      out.r2 = hits >= OT_LADDER_TPS.length ? Math.round((OT_LADDER_TPS.reduce(function(a, b){ return a + b; }, 0) + OT_SINGLE_TP) / (n * rp) * 100) / 100 : out.r;
      out.r1 = e.hits >= OT_LADDER_TPS.length ? Math.round(OT_SINGLE_TP / rp * 100) / 100 :
        ex !== null ? Math.round(ex / rp * 100) / 100 : e.hits >= 1 ? 0 : -1;
      out.plannedR = Math.round(tps.reduce(function(a, b){ return a + b; }, 0) / (n * rp) * 100) / 100;
    }
    else if(out.ladder){ /* r set by the ladder above */ }
    else if(e.result === "SL") out.r = -1;
    else if(e.result === "BE") out.r = 0;
    else if(e.result === "Closed early" && out.risk && e.exit !== null) out.r = Math.round((e.exit - e.price) * sign / out.risk * 100) / 100;
    var moved = (e.steps || []).filter(function(st){ return st.sl !== null; });
    out.moves = moved.length;
    if(moved.length) out.lastSl = moved[moved.length - 1].sl;
    // Furthest stage the stop reached, and the stage of the stop that was live at the end.
    out.stage = moved.reduce(function(best, st){ var g = orbStepStage(e, st); return OT_STAGES.indexOf(g) > OT_STAGES.indexOf(best) ? g : best; }, "");
    out.lastStage = moved.length ? orbStepStage(e, moved[moved.length - 1]) : "";
    out.lastSlPips = moved.length && e.price !== null ? Math.round((out.lastSl - e.price) * sign / FALLBACK_PIP_SIZE) : null;
    // Trailed SL hit: the result is wherever the last moved SL was.
    if(!out.ladder && e.result === "Trailed SL hit" && out.risk && out.lastSl !== null) out.r = Math.round((out.lastSl - e.price) * sign / out.risk * 100) / 100;
    if(mid !== null && e.price !== null) out.vsMid = e.price >= mid ? "Above" : "Below";
    if(s.trend && e.dir) out.withTrend = s.trend === "Range" ? "Range" : (s.trend === "Up") === (e.dir === "Buy") ? "With" : "Against";
    out.smt = otSmt(e);
    out.withSmt = out.smt && dirOf ? (out.smt.dir === dirOf ? "Followed the SMT read" : "Against the SMT read") : "";
    if(dirOf && out.biasLabel) out.withBias = !bias.dir ? "No bias" : bias.dir === dirOf ? "With the bias" : "Against the bias";
    if(s.firstBreak && e.dir) out.withBreak = s.firstBreak === "None" ? "No break" : (s.firstBreak === "High") === (e.dir === "Buy") ? "With the break" : "Against the break";
    if(e.dir && e.price !== null){
      if(e.sl !== null && (e.sl - e.price) * sign > 0) out.warn = "SL is on the wrong side for a " + e.dir.toLowerCase();
      else if(e.tp !== null && (e.tp - e.price) * sign < 0) out.warn = "TP is on the wrong side for a " + e.dir.toLowerCase();
      else if(e.result === "Trailed SL hit" && out.lastSl === null) out.warn = "Add the SL move(s) below so the trailed result can be worked out";
    }
    else if(!e.dir && dirOf) out.warn = "No direction tapped — worked out as a " + dirOf.toLowerCase() + " from the SL";
    // Both ways: R on the actual SL, and R on the 100-pip size (same pips ÷ 100).
    var rp = out.risk ? out.risk / pip : null;
    out.riskPips = rp;
    function on100(v){ return v === null || v === undefined || !rp ? v : Math.round(v * rp / OT_SIZE_PIPS * 100) / 100; }
    out.rSl = out.r; out.r1Sl = out.r1; out.r2Sl = out.r2; out.plannedRSl = out.plannedR;
    out.r100 = on100(out.r); out.r1_100 = on100(out.r1); out.r2_100 = on100(out.r2); out.plannedR100 = on100(out.plannedR);
    if(otRBasis() === "100"){ out.r = out.r100; out.r1 = out.r1_100; out.r2 = out.r2_100; out.plannedR = out.plannedR100; }
    if(!out.warn && rp !== null && rp > OT_SIZE_PIPS + 0.5) out.warn = "SL is " + Math.round(rp) + " pips — past the " + OT_SIZE_PIPS + "-pip size, so a full loss costs " + (Math.round(rp) / OT_SIZE_PIPS).toFixed(2) + "R";
    return out;
  }
  function otEntryUsed(e){ return !!(e.dir || e.setup || e.trigger || e.tf || e.time || e.price !== null || e.sl !== null || e.tp !== null || e.slAt || e.target || e.result || e.exit !== null || e.maxFor !== null || e.maxAgainst !== null || e.grade || (e.steps && e.steps.length)); }
  // Not-taken entries (kept out of the real stats): outside the session times, or a break while already in a trade.
  // Which trade of the session this is (0 = 1st), counted by entry time among the taken entries, not by the order they were logged.
  function otRank(s, e){
    function key(o){ var m = /^(\d{1,2})[:;h.](\d{2})/.exec(o.x.time || ""); return m ? +m[1] * 60 + +m[2] : 10000 + o.i; }
    var list = s.entries.map(function(x, i){ return { x: x, i: i }; }).filter(function(o){ return !o.x.missed; });
    list.sort(function(a, b){ return key(a) - key(b) || a.i - b.i; });
    for(var k = 0; k < list.length; k++) if(list[k].x === e) return k;
    return 0;
  }
  function otOrdinal(k){ return ["1st", "2nd", "3rd"][k] || (k + 1) + "th"; }
  function otSkipName(e){ return e.inTrade ? "Already in a trade" : "Out of session"; }
  function orbKind(s, e){ return (s.live ? "Live" : "Backtest") + " " + (e && e.missed ? otSkipName(e).toLowerCase() : "taken"); }
  function otReviewed(s){ return s.noSetup || s.entries.some(function(e){ return e.result; }); }

  (function(){
    function $(id){ return document.getElementById(id); }
    var view = $("view-orb"); if(!view) return;
    var curDate = "", filter = "", mode = "", armed = "", ideaEdit = null, rulesEdit = false;
    function modeOk(s){ return !mode || (mode === "live") === !!s.live; }

    function log(){ return settings.orbLog || (settings.orbLog = []); }
    function ideas(){ return settings.orbIdeas || otDefaultIdeas(); }
    function rules(){ return settings.orbRules || OT_RULES_DEFAULT; }
    function pip(){ var p = (settings.pairs || []).filter(function(x){ return x.pair === "XAUUSD"; })[0]; return p && p.pipSize > 0 ? p.pipSize : FALLBACK_PIP_SIZE; }
    function find(date, sess){ return log().filter(function(s){ return s.date === date && s.session === sess; })[0] || null; }
    function rec(sess){
      var s = find(curDate, sess);
      if(!s){ s = normalizeOrbSession({ date: curDate, session: sess, live: curDate >= todayStr() }); settings.orbLog = log().concat([s]); }
      return s;
    }
    function touch(s){ s.updatedAt = Date.now(); saveSettings(); }
    function isWeekday(date){ var d = parseLocalDate(date).getDay(); return d > 0 && d < 6; }
    function shift(date, n){ var d = parseLocalDate(date); do { d.setDate(d.getDate() + n); } while(d.getDay() === 0 || d.getDay() === 6); return fmtDateLocal(d); }
    function dayLabel(date){ var d = parseLocalDate(date); return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear(); }
    function hm(min){ min = (min + 1440) % 1440; var h = Math.floor(min / 60), m = min % 60; return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m; }
    function times(date){
      var o = opensOn(date);
      return { Asia: o[0].min, London: o[1].min, NY: o[2].min, NYPM: (o[2].min + 240) % 1440 };
    }
    function fmtN(v, d){ return v === null || v === undefined || !isFinite(v) ? "—" : v.toFixed(d === undefined ? 2 : d); }
    function fmtR(v){ return v === null || v === undefined ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "R"; }
    function rCls(v){ return v > 0 ? "pos" : v < 0 ? "neg" : ""; }
    function numVal(v){ return v === null ? "" : String(v); }
    function chips(g, items, sel, e, cls, extra){
      var labels = Array.isArray(extra) ? extra : null; if(labels) extra = "";
      return items.map(function(it, n){
        var on = sel === it;
        return '<button type="button" class="bt-chip' + (on ? " on" : "") + (cls ? " " + cls(it) : "") + '" aria-pressed="' + on + '" data-g="' + g + '"' +
          (e === undefined ? "" : ' data-e="' + e + '"') + (extra ? " " + extra : "") + ' data-v="' + escapeHtml(it) + '">' + escapeHtml(labels ? labels[n] : it) + "</button>";
      }).join("");
    }
    function inp(k, val, ph, e, mode){
      return '<input type="text" inputmode="' + (mode || "decimal") + '" data-k="' + k + '"' + (e === undefined ? "" : ' data-e="' + e + '"') +
        ' value="' + escapeHtml(val) + '" placeholder="' + escapeHtml(ph || "") + '">';
    }
    function resultCls(it){ return it === "TP" ? "ot-tp" : it === "SL" ? "ot-sl" : it === "BE" ? "ot-be" : ""; }

    // ----- one session card -----
    function sessionSummary(s){
      if(!s || !otReviewed(s)) return s && (s.high !== null || s.entries.some(otEntryUsed)) ? '<span class="rv-pill todo">In progress</span>' : '<span class="rv-pill ot-none">Not tested</span>';
      var nmiss = s.entries.filter(function(e){ return e.missed && e.result; }).length;
      if(s.noSetup) return '<span class="rv-pill ot-none">No setup' + (s.reason ? " · " + escapeHtml(s.reason) : "") + (nmiss ? " · " + nmiss + " not taken" : "") + "</span>";
      var taken = s.entries.filter(function(e){ return !e.missed; }), nm = s.entries.filter(function(e){ return e.missed && e.result; }).length;
      var rs = taken.map(function(e){ return orbCalc(s, e, pip()).r; }).filter(function(r){ return r !== null; });
      var tot = rs.length ? sum(rs) : null, n = taken.filter(function(e){ return e.result; }).length;
      var miss = nm ? " · " + nm + " not taken" : "";
      if(!n) return '<span class="rv-pill ot-none">No trade' + miss + "</span>";
      return '<span class="rv-pill ' + (tot > 0 ? "ok" : tot < 0 ? "bad" : "ot-none") + '">' + n + " trade" + (n === 1 ? "" : "s") + " · " + fmtR(tot) + miss + "</span>";
    }
    // A saved session folds into one line per entry; Edit opens it again.
    function closedHtml(s, name, t){
      var lines = s.noSetup ? ['<div class="ot-line">No setup' + (s.reason ? " · " + escapeHtml(s.reason) : "") + "</div>"] : [];
      s.entries.forEach(function(e){
        if(!otEntryUsed(e) || (s.noSetup && !e.missed)) return;
        var c = orbCalc(s, e, pip());
        lines.push('<div class="ot-line' + (e.missed ? " ot-line-missed" : "") + '"><span class="ot-kind">' + orbKind(s, e) + "</span> " +
          escapeHtml([e.dir, e.time, e.price !== null ? "@ " + e.price : "", otSetupOf(e)].filter(Boolean).join(" · ")) +
          ' → <strong class="' + rCls(c.r) + '">' + (e.result ? escapeHtml(e.result) + " " + fmtR(c.r) : "no result yet") + "</strong></div>");
      });
      return '<div class="ot-card ot-closed-card" data-s="' + s.session + '">' +
        '<div class="ot-head"><div><strong>' + name + '</strong> <span class="ot-times">ORB ' + hm(t) + "–" + hm(t + 15) + (s.live ? ' · <span class="ot-live">LIVE</span>' : "") + "</span></div>" +
        '<div data-sum>' + sessionSummary(s) + "</div></div>" +
        (s.high !== null && s.low !== null ? '<div class="ot-line hint">ORB ' + s.high + " – " + s.low + "</div>" : "") +
        lines.join("") + (s.notes ? '<div class="ot-line hint">' + escapeHtml(s.notes.length > 160 ? s.notes.slice(0, 160) + "…" : s.notes) + "</div>" : "") +
        '<div class="form-actions"><span class="ot-saved">✓ Saved</span><button type="button" class="ghost small" data-act="edit">Edit</button></div></div>';
    }
    function biasText(s){
      var b = emaBias(s);
      if(!b.text) return '<span class="hint">Set the EMA order on all 4 timeframes.</span>';
      return '<strong class="et-bias-' + (b.grade || "C") + '">' + escapeHtml(b.text) + "</strong>" +
        (b.dir ? ' <span class="hint">— only take the ' + b.dir.toLowerCase() + " break (5M body close outside the ORB).</span>" : ' <span class="hint">— no bias, no trade.</span>');
    }
    function cardHtml(sess){
      var saved = find(curDate, sess), s = saved || normalizeOrbSession({ date: curDate, session: sess, live: curDate >= todayStr() });
      var t = times(curDate)[sess], c0 = orbCalc(s, null, pip());
      var name = otName(sess);
      if(saved && saved.closed) return closedHtml(saved, name, t);
      var entries = s.entries.length ? s.entries : [normalizeOrbEntry({})];
      var h = '<div class="ot-card' + (s.live ? " ot-live-card" : "") + '" data-s="' + sess + '">' +
        '<div class="ot-head"><div><strong>' + name + '</strong> <span class="ot-times">ORB ' + hm(t) + "–" + hm(t + 15) + " · trade to " + hm(t + 180) + "</span></div>" +
        '<div data-sum>' + sessionSummary(find(curDate, sess)) + "</div></div>" +
        '<div class="ot-row"><div class="bt-chips">' +
          '<button type="button" class="bt-chip' + (!s.live ? " on" : "") + '" data-act="mode" data-v="bt">Backtest (replay)</button>' +
          '<button type="button" class="bt-chip ot-live-chip' + (s.live ? " on" : "") + '" data-act="mode" data-v="live">Live</button></div></div>' +
        // EMA bias logging dropped (18 Dec 2026): the coded backtest works the EMA order out from the data instead.
        // Bias already logged stays stored and in the CSV.
        '<div class="ot-step">1 · The box <span class="hint">(first 15-min candle, wicks included)</span></div>' +
        '<div class="ot-box">' +
          '<label>ORB high ' + inp("high", numVal(s.high), "e.g. 2652.40") + "</label>" +
          '<label>ORB low ' + inp("low", numVal(s.low), "e.g. 2644.10") + "</label>" +
          '<div class="ot-calc" data-calc="box">' + boxText(c0) + "</div>" +
        "</div>" +
        '<div class="ot-step">2 · What happened</div>' +
        '<div class="ot-row"><div class="bt-chips">' +
          '<button type="button" class="bt-chip' + (!s.noSetup ? " on" : "") + '" data-act="trade">Took a trade</button>' +
          '<button type="button" class="bt-chip' + (s.noSetup ? " on" : "") + '" data-act="nosetup">No setup</button></div></div>';
      if(s.noSetup){
        h += '<div class="ot-row"><span class="label">Why no setup</span><div class="bt-chips">' + chips("reason", OT_REASONS, s.reason) + "</div></div>" +
          s.entries.map(function(e, i){ return e.missed ? entryBlock(s, e, i) : ""; }).join("") +
          '<div class="form-actions"><button type="button" class="ghost small" data-act="addmissed">+ Log an out-of-session trade</button></div>';
      } else {
        h += entries.map(function(e, i){ return entryBlock(s, e, i); }).join("") +
          '<div class="form-actions"><button type="button" class="ghost small" data-act="add">+ Add another entry</button></div>';
      }
      h += '<div class="ot-step">3 · Notes</div>' +
        '<div class="ot-row ot-notes"><textarea data-k="notes" rows="2" placeholder="Anything weird or not normal you saw this session">' + escapeHtml(s.notes) + "</textarea></div>" +
        '<div class="form-actions">' + (saved ? '<button type="button" class="primary small" data-act="close">Save &amp; close</button>' : "") +
          (saved ? '<button type="button" class="ghost small danger" data-act="clear">' + (armed === "clear|" + sess ? "Tap again to clear this session" : "Clear session") + "</button>" : "") + "</div>" +
        "</div>";
      return h;
    }
    function boxText(c){
      return c.mid === null ? '<span class="hint">Midline and range fill in from the high and low</span>' :
        "Midline <strong>" + fmtN(c.mid) + "</strong> · Range <strong>" + fmtN(c.rangePips, 0) + " pips</strong> · Size <strong>" + escapeHtml(c.size) + "</strong>";
    }
    function entryCalcText(s, e){
      var c = orbCalc(s, e, pip()), bits = [];
      if(c.vsMid) bits.push("Price vs midline <strong>" + c.vsMid + "</strong>");
      function both(a, b){ return '<strong class="' + rCls(a) + '">' + fmtR(a) + "</strong> on 100 · " + '<span class="' + rCls(b) + '">' + fmtR(b) + "</span> on the SL"; }
      if(c.risk) bits.push("SL <strong>" + fmtN(c.riskPips, 0) + " pips</strong>" + (c.slDefault ? " (blank = 100)" : "") + " · at <strong>" + otSlAt(c).toLowerCase() + "</strong> · sized for " + OT_SIZE_PIPS);
      bits.push("Planned " + (c.plannedR100 === null ? "<strong>—</strong>" : both(c.plannedR100, c.plannedRSl)));
      if(c.ladder) bits.push("5 positions " + both(c.r100, c.rSl) + " · 1 position to +200 " + both(c.r1_100, c.r1Sl));
      else if(e.result) bits.push("Result " + both(c.r100, c.rSl));
      return bits.join(" · ") + (c.warn ? '<div class="ot-warn">' + escapeHtml(c.warn) + "</div>" : "");
    }
    function noteBox(k, e, i, ph){
      return '<textarea class="ot-note" data-k="' + k + '" data-e="' + i + '" rows="1" placeholder="' + ph + '">' + escapeHtml(e[k] || "") + "</textarea>";
    }
    function entryBlock(s, e, i){
      var label = (s.live ? "Live · " : "") + (e.missed ? otSkipName(e) : otOrdinal(otRank(s, e)) + " entry");
      var setup = otSetupOf(e);
      // Notes typed in the old boxes (setup / trigger / SL / target / why missed) stay visible here.
      var old = [e.setupNote, e.triggerNote, e.slNote, e.tpNote, e.missedWhy].filter(function(x){ return x && String(x).trim(); });
      return '<div class="ot-entry' + (e.missed ? " ot-missed" : "") + '" data-e="' + i + '">' +
        '<div class="ot-entry-head"><strong>' + label + "</strong>" +
          (i > 0 || s.entries.length > 1 || e.missed ? '<button type="button" class="ghost small danger" data-act="del" data-e="' + i + '">' + (armed === "del|" + s.session + "|" + i ? "Tap again to remove" : "Remove") + "</button>" : "") + "</div>" +
        '<div class="ot-row"><div class="bt-chips">' +
          '<button type="button" class="bt-chip' + (!e.missed ? " on" : "") + '" data-act="taken" data-e="' + i + '">Took it</button>' +
          '<button type="button" class="bt-chip' + (e.missed && e.inTrade ? " on" : "") + '" data-act="intrade" data-e="' + i + '">Already in a trade</button>' +
          '<button type="button" class="bt-chip' + (e.missed && !e.inTrade ? " on" : "") + '" data-act="missed" data-e="' + i + '">Out of session</button>' +
          (s.live && !e.missed && e.dir && e.price !== null ? '<span class="ot-sep"></span><button type="button" class="ghost small" data-act="copy" data-e="' + i + '">' + (e.copiedAt ? "Copied ✓ — copy again" : "Copy to Trade Log") + "</button>" : "") +
          "</div></div>" +
        (e.missed ? '<div class="hint">' + (e.inTrade ? "A break while you were already in a trade — logged to see if taking every break helps or hurts" : "A setup outside the session times — logged to see what it would have made") + ", kept out of your real stats.</div>" : "") +
        '<div class="ot-row"><span class="label">Setup' + (setup && !e.setup ? ' <span class="hint">— from the SMT read</span>' : "") + '</span><div class="bt-chips">' + chips("setup", OT_SETUP_PICK, setup, i) + "</div></div>" +
        '<div class="ot-row"><span class="label">Entry trigger <span class="hint">— gold 5M body close (BCC) outside the ORB</span></span><div class="bt-chips">' + chips("xauBreak", OT_SMT_SIDE, e.xauBreak, i, null, ["5M BCC above the ORB high", "5M BCC below the ORB low"]) + "</div></div>" +
        smtBlock(e, i) +
        '<div class="ot-row"><span class="label">Direction · entry TF</span><div class="bt-chips">' + chips("dir", DIRECTIONS, e.dir, i, function(it){ return it === "Buy" ? "ot-buy" : "ot-sell"; }) +
          '<span class="ot-sep"></span>' + chips("tf", OT_TF, e.tf, i) + "</div></div>" +
        '<div class="ot-row"><span class="label">Positions</span><div class="bt-chips">' +
          '<button type="button" class="bt-chip' + (e.ladder ? " on" : "") + '" data-act="ladder" data-v="5" data-e="' + i + '">5 positions (ladder)</button>' +
          '<button type="button" class="bt-chip' + (!e.ladder ? " on" : "") + '" data-act="ladder" data-v="1" data-e="' + i + '">1 position</button></div></div>' +
        '<div class="ot-prices">' +
          "<label>Time " + inp("time", e.time, hm(times(curDate)[s.session] + 22), i, "numeric") + "</label>" +
          "<label>Entry " + inp("price", numVal(e.price), "", i) + "</label>" +
          "<label>SL " + inp("sl", numVal(e.sl), "blank = 100 pips", i) + "</label>" +
          (e.ladder ? "" : "<label>TP " + inp("tp", numVal(e.tp), "", i) + "</label>") +
        "</div>" +
        '<div class="hint">SL: 100 pips, or closer structure if there is any. TP1 hit = the rest goes BE; otherwise it\'s the SL.</div>' +
        (e.ladder ?
          '<div class="ot-row ot-ladder"><span class="label">TPs hit <span class="hint">— TP1 +50 · TP2 +100 · TP3 +150 · TP4 +200 · 5 = runner TP +500. SL to BE on the rest at +50; at TP4 the runner\'s SL goes to +100, then trail it with structure (about half the open profit: +300 → +150)</span></span>' +
            '<div class="bt-chips">' + chips("hits", OT_HITS, e.hits === null ? "" : String(e.hits), i, function(it){ return it === "0" ? "ot-sl" : it === "5" ? "ot-tp" : ""; }, ["0", "1", "2", "3", "4", "5 · runner TP"]) + "</div>" +
            '<div class="ot-prices"><label>Runner / rest closed at <span class="hint">(blank = BE after TP1, +100 for the runner after TP4, or the SL if 0 hit)</span> ' + inp("exit", numVal(e.exit), "price it closed at", i) + "</label></div></div>" :
          '<div class="ot-row"><span class="label">Result</span><div class="bt-chips">' + chips("result", OT_RESULT_PICK, e.result, i, resultCls) + "</div></div>" +
          (e.result === "Closed early" ? '<div class="ot-prices"><label>Exit price ' + inp("exit", numVal(e.exit), "", i) + "</label></div>" : "")) +
        '<div class="ot-row">' + noteBox("resultNote", e, i, "How it played out — e.g. TP2 then the runner went BE") +
          (old.length ? '<div class="hint">Earlier notes: ' + escapeHtml(old.join(" · ")) + "</div>" : "") + "</div>" +
        '<div class="ot-calc" data-calc="e' + i + '">' + entryCalcText(s, e) + "</div>" +
        "</div>";
    }

    // Gold breaks the ORB on a 5M body close; did silver and XAUEUR close outside the same side?
    function smtBlock(e, i){
      var sm = otSmt(e);
      var warn = sm && e.dir && e.dir !== sm.dir ? '<div class="ot-warn">You took a ' + e.dir.toLowerCase() + " — the SMT read says " + sm.dir.toLowerCase() + ".</div>" : "";
      return '<div class="ot-row ot-smt"><span class="label">SMT at the break <span class="hint">— 5M body close (BCC) outside the ORB</span></span>' +
        '<div class="ot-smt-line"><span>Silver (XAG)</span><div class="bt-chips">' + chips("xagBreak", OT_SMT_YN, e.xagBreak, i) + "</div></div>" +
        '<div class="ot-smt-line"><span>XAUEUR</span><div class="bt-chips">' + chips("eurBreak", OT_SMT_YN, e.eurBreak, i) + "</div></div>" +
        (sm ? '<div class="ot-smt-read"><strong>' + escapeHtml(sm.type) + "</strong> — " + escapeHtml(sm.text) + "</div>" : '<div class="hint">' + (e.xauBreak ? "" : "Pick the entry trigger above, then silver and XAUEUR. ") + 'All 3 broke = continuation with the break. One of them didn\'t = SMT failure, trade the reversal.</div>') +
        warn + "</div>";
    }
    function stageBadge(g){
      return g ? '<span class="rv-pill ' + (g === "In profit" ? "ok" : g === "BE" ? "ot-none" : g === "Widened" ? "bad" : "todo") + '">' + g + "</span>" : "";
    }
    function stepsBlock(e, i){
      return '<div class="sm-mgmt"><span class="label sm-lbl">Management — every SL move (BE or trail), with time and why</span>' +
        e.steps.map(function(st, j){
          var ex = 'data-st="' + j + '"';
          return '<div class="sm-step" data-st="' + j + '">' +
            '<div class="sm-step-top"><input type="text" class="sm-step-time" inputmode="numeric" data-sk="time" data-e="' + i + '" ' + ex + ' value="' + escapeHtml(st.time) + '" placeholder="time">' +
            '<label>New SL <input type="text" inputmode="decimal" data-sk="sl" data-e="' + i + '" ' + ex + ' value="' + escapeHtml(numVal(st.sl)) + '"></label>' +
            '<span class="ot-stage" data-stage="' + i + '-' + j + '">' + stageBadge(orbStepStage(e, st)) + '</span>' +
            '<button type="button" class="ghost small danger" data-act="delstep" data-e="' + i + '" ' + ex + ' aria-label="Remove this SL move">✕</button></div>' +
            '<div class="ot-row"><input type="text" data-sk="reason" data-e="' + i + '" ' + ex + ' value="' + escapeHtml(st.reason) + '" placeholder="Why here? e.g. midline closed in my favour, under the new higher low"></div></div>';
        }).join("") +
        '<div class="form-actions"><button type="button" class="ghost small" data-act="addstep" data-e="' + i + '">+ SL move</button></div></div>';
    }

    function renderDay(){
      $("ot-date").value = curDate;
      $("ot-date-label").textContent = dayLabel(curDate);
      var off = OT_DAYS_OFF[curDate] || (!isWeekday(curDate) ? "Weekend — no sessions" : "");
      $("ot-closed").hidden = !off; $("ot-closed").textContent = off;
      $("ot-sessions").innerHTML = otShown().map(cardHtml).join("");
      renderShow();
    }
    function refreshCard(sess){
      var el = view.querySelector('.ot-card[data-s="' + sess + '"]');
      if(el) el.outerHTML = cardHtml(sess);
    }
    // While typing: only the worked-out bits change, so the field keeps focus.
    function refreshCalc(sess){
      var el = view.querySelector('.ot-card[data-s="' + sess + '"]'); if(!el) return;
      var s = find(curDate, sess); if(!s) return;
      el.querySelector('[data-calc="box"]').innerHTML = boxText(orbCalc(s, null, pip()));
      s.entries.forEach(function(e, i){
        var c = el.querySelector('[data-calc="e' + i + '"]'); if(c) c.innerHTML = entryCalcText(s, e);
        (e.steps || []).forEach(function(st, j){ var b = el.querySelector('[data-stage="' + i + '-' + j + '"]'); if(b) b.innerHTML = stageBadge(orbStepStage(e, st)); });
      });
      el.querySelector("[data-sum]").innerHTML = sessionSummary(s);
    }

    function entryAt(s, i){
      while(s.entries.length <= i) s.entries.push(normalizeOrbEntry({}));
      return s.entries[i];
    }
    var SESSION_CHIPS = { h4: OT_BIAS_TF, h1: OT_BIAS_TF, m30: OT_BIAS_TF, m15: OT_BIAS_TF, trend: OT_TREND, firstBreak: OT_BREAK, news: OT_NEWS, reason: OT_REASONS, silver: OT_SILVER, dayType: OT_DAYTYPE, inRange: OT_INRANGE, held: OT_HELD };
    // Ladder entries: the result follows the TPs hit and the close price.
    function syncLadder(e){
      if(!e.ladder) return;
      e.result = e.hits === null ? "" : e.exit !== null && e.hits < 5 ? "Closed early" : e.hits === 0 ? "SL" : "TP";
    }
    var ENTRY_CHIPS = { xauBreak: OT_SMT_SIDE, xagBreak: OT_SMT_YN, eurBreak: OT_SMT_YN, grade: OT_GRADES, setup: OT_SETUPS, trigger: OT_TRIGGERS, dir: DIRECTIONS, tf: OT_TF, slAt: OT_SLAT, target: OT_TARGET, result: OT_RESULT };
    var NUM_KEYS = { high: 1, low: 1, price: 1, sl: 1, tp: 1, exit: 1, maxFor: 1, maxAgainst: 1 };

    $("ot-sessions").addEventListener("click", function(ev){
      var card = ev.target.closest(".ot-card"); if(!card) return;
      var sess = card.dataset.s, btn = ev.target.closest("button"); if(!btn) return;
      var act = btn.dataset.act, g = btn.dataset.g;
      if(act !== "clear" && act !== "del") armed = "";
      if(g){
        var s = rec(sess), v = btn.dataset.v;
        if(btn.dataset.e !== undefined){
          var e = entryAt(s, +btn.dataset.e);
          if(g === "hits"){ e.hits = e.hits === +v ? null : +v; syncLadder(e); }
          else if(ENTRY_CHIPS[g]) e[g] = e[g] === v ? "" : v;
        } else if(SESSION_CHIPS[g]){
          s[g] = s[g] === v ? "" : v;
          if(g === "firstBreak" && s.firstBreak !== "High" && s.firstBreak !== "Low"){ s.held = ""; s.breakTime = ""; s.failTime = ""; }
          if(g === "held" && s.held !== "Failed (back inside)") s.failTime = "";
        }
        touch(s); refreshCard(sess); renderStats(); return;
      }
      if(act === "nosetup" || act === "trade"){
        var s2 = rec(sess); s2.noSetup = act === "nosetup"; touch(s2); refreshCard(sess); renderStats(); return;
      }
      if(act === "add"){
        var s3 = rec(sess); entryAt(s3, Math.max(1, s3.entries.length)); touch(s3); refreshCard(sess); return;
      }
      if(act === "mode"){
        var s9 = rec(sess); s9.live = btn.dataset.v === "live"; touch(s9); refreshCard(sess); renderStats(); return;
      }
      if(act === "close" || act === "edit"){
        var s10 = find(curDate, sess); if(!s10) return;
        s10.closed = act === "close"; touch(s10); refreshCard(sess); renderStats(); return;
      }
      if(act === "copy"){
        var s11 = find(curDate, sess), e11 = s11 && s11.entries[+btn.dataset.e]; if(!e11) return;
        e11.copiedAt = Date.now(); touch(s11); openTradeFromOrb(s11, e11); return;
      }
      if(act === "addmissed"){
        var s7 = rec(sess); s7.entries.push(normalizeOrbEntry({ missed: true })); touch(s7); refreshCard(sess); return;
      }
      if(act === "taken" || act === "missed" || act === "intrade"){
        var s8 = rec(sess), e8 = entryAt(s8, +btn.dataset.e); e8.missed = act !== "taken"; e8.inTrade = act === "intrade"; touch(s8); refreshCard(sess); renderStats(); return;
      }
      if(act === "ladder"){
        var s9 = rec(sess), e9 = entryAt(s9, +btn.dataset.e), lad = btn.dataset.v === "5";
        if(e9.ladder !== lad){ e9.ladder = lad; e9.hits = null; e9.result = ""; }
        touch(s9); refreshCard(sess); renderStats(); return;
      }
      if(act === "addstep" || act === "delstep"){
        var s5 = rec(sess), e5 = entryAt(s5, +btn.dataset.e);
        if(act === "addstep") e5.steps.push(normalizeOrbStep({}));
        else e5.steps.splice(+btn.dataset.st, 1);
        touch(s5); refreshCard(sess); renderStats(); return;
      }
      if(act === "del"){
        var key = "del|" + sess + "|" + btn.dataset.e;
        if(armed !== key){ armed = key; refreshCard(sess); return; }
        armed = ""; var s4 = rec(sess); s4.entries.splice(+btn.dataset.e, 1); touch(s4); refreshCard(sess); renderStats(); return;
      }
      if(act === "clear"){
        if(armed !== "clear|" + sess){ armed = "clear|" + sess; refreshCard(sess); return; }
        armed = ""; settings.orbLog = log().filter(function(x){ return !(x.date === curDate && x.session === sess); });
        saveSettings(); refreshCard(sess); renderStats(); return;
      }
    });
    $("ot-sessions").addEventListener("input", function(ev){
      var t = ev.target;
      if(t.dataset.sk){
        var sc = rec(t.closest(".ot-card").dataset.s), st = entryAt(sc, +t.dataset.e).steps[+t.dataset.st]; if(!st) return;
        if(t.dataset.sk === "sl") st.sl = num(t.value.replace(",", ".")); else if(t.dataset.sk === "reason") st.reason = t.value.slice(0, 300); else st.time = str(t.value).slice(0, 5);
        touch(sc); refreshCalc(sc.session); statsSoon(); return;
      }
      var k = t.dataset.k; if(!k) return;
      var card = t.closest(".ot-card"), sess = card.dataset.s, s = rec(sess);
      if(EMA_ORDER_KEYS[k]){ emaOrderApply(s, k, t.value, card, biasText); touch(s); statsSoon(); return; }
      var val = NUM_KEYS[k] ? num(t.value.replace(",", ".")) : t.value;
      if(t.dataset.e !== undefined){
        var e = entryAt(s, +t.dataset.e);
        e[k] = k === "time" ? str(val).slice(0, 5) : val;
        if(k === "exit") syncLadder(e);
      } else s[k] = k === "breakTime" || k === "failTime" ? str(val).slice(0, 5) : val;
      touch(s); refreshCalc(sess); statsSoon();
    });
    // Tidy a typed time ("1652" → "16:52") when leaving the field.
    $("ot-sessions").addEventListener("change", function(ev){
      var t = ev.target, k = t.dataset.k, sk = t.dataset.sk;
      if(k !== "time" && k !== "breakTime" && k !== "failTime" && sk !== "time") return;
      var s = find(curDate, t.closest(".ot-card").dataset.s); if(!s) return;
      var obj = k === "breakTime" || k === "failTime" ? s : s.entries[+t.dataset.e];
      if(obj && sk === "time") obj = obj.steps[+t.dataset.st];
      if(!obj) return;
      var key = sk === "time" ? "time" : k;
      var tidy = otTime(t.value); if(tidy && tidy !== obj[key]){ obj[key] = tidy; t.value = tidy; touch(s); }
    });
    var statsTimer = null;
    function statsSoon(){ clearTimeout(statsTimer); statsTimer = setTimeout(renderStats, 500); }

    function go(date){
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return;
      curDate = date; armed = ""; renderDay(); renderDays();
    }
    $("ot-prev").addEventListener("click", function(){ go(shift(curDate, -1)); });
    $("ot-next").addEventListener("click", function(){ go(shift(curDate, 1)); });
    $("ot-date").addEventListener("change", function(){ go($("ot-date").value); });
    function nextToTest(){
      // Replay progress only: live sessions don't move the backtest forward.
      var done = log().filter(function(s){ return otReviewed(s) && !s.live; }).map(function(s){ return s.date; }).sort();
      var d = done.length ? done[done.length - 1] : "2026-01-01";
      // Stay on the last day while it still has sessions to test.
      var last = done.length ? otShown().filter(function(x){ var s = find(d, x); return !(s && otReviewed(s)); }) : [];
      if(done.length && last.length && !/closed/.test(OT_DAYS_OFF[d] || "")) return d;
      d = shift(d, 1);
      while(/closed/.test(OT_DAYS_OFF[d] || "")) d = shift(d, 1);
      return d;
    }
    $("ot-resume").addEventListener("click", function(){ go(nextToTest()); });

    // Clear every ORB test (two taps) to start the edge test fresh. Download a backup first.
    var clearAllArmed = false;
    function renderClearAll(){
      var b = $("ot-clear-all"); if(!b) return;
      var n = log().length;
      b.hidden = !n;
      b.textContent = clearAllArmed ? "Tap again — this deletes all " + n + " logged session" + (n === 1 ? "" : "s") + " for good" : "Clear all ORB tests (" + n + ")";
    }
    if($("ot-clear-all")) $("ot-clear-all").addEventListener("click", function(){
      if(!clearAllArmed){ clearAllArmed = true; renderClearAll(); return; }
      clearAllArmed = false;
      settings.orbLog = []; saveSettings();
      go(nextToTest()); renderStats();
    });
    var showArmed = false;
    function renderShow(){
      var el = $("ot-show"); if(!el) return;
      var shown = otShown(), hidden = OT_SESSIONS.filter(function(x){ return shown.indexOf(x) < 0; });
      var nHidden = log().filter(function(x){ return hidden.indexOf(x.session) >= 0; }).length;
      el.innerHTML = '<span class="label">Sessions I\'m testing</span><div class="bt-chips">' + OT_SESSIONS.map(function(x){
          var on = shown.indexOf(x) >= 0;
          return '<button type="button" class="bt-chip' + (on ? " on" : "") + '" aria-pressed="' + on + '" data-show="' + x + '">' + otName(x) + "</button>"; }).join("") +
        (nHidden ? '<button type="button" class="ghost small danger" data-act="purge">' + (showArmed ? "Tap again — deletes " + nHidden + " logged " + hidden.join(" & ") + " session" + (nHidden === 1 ? "" : "s") + " for good" : "Delete my " + hidden.join(" & ") + " logs (" + nHidden + ")") + "</button>" : "") +
        "</div>";
    }
    $("ot-show").addEventListener("click", function(ev){
      var b = ev.target.closest("button"); if(!b) return;
      if(b.dataset.show){
        var cur = otShown(), x = b.dataset.show, i = cur.indexOf(x);
        if(i >= 0){ if(cur.length === 1) return; cur.splice(i, 1); } else cur.push(x);
        settings.orbShow = cur.length === OT_SESSIONS.length ? null : cur; showArmed = false; saveSettings(); renderDay(); renderStats(); return;
      }
      if(b.dataset.act === "purge"){
        if(!showArmed){ showArmed = true; renderShow(); return; }
        showArmed = false;
        var shown = otShown();
        settings.orbLog = log().filter(function(x){ return shown.indexOf(x.session) >= 0; });
        saveSettings(); renderDay(); renderStats(); return;
      }
    });
    $("ot-today").addEventListener("click", function(){ go(todayStr()); });

    // ----- stats -----
    function tradeRows(missed){
      var rows = [];
      log().forEach(function(s){
        if((s.noSetup && !missed) || (filter && s.session !== filter) || !modeOk(s)) return;
        var n = 0;
        s.entries.forEach(function(e){
          if(!e.result || !!e.missed !== !!missed) return;
          rows.push({ s: s, e: e, n: e.missed ? n++ : otRank(s, e), c: orbCalc(s, e, pip()) });
        });
      });
      var ord = { Asia: 0, London: 1, NY: 2, NYPM: 3 };
      return rows.sort(function(a, b){ return a.s.date < b.s.date ? -1 : a.s.date > b.s.date ? 1 : ord[a.s.session] - ord[b.s.session] || a.n - b.n; });
    }
    function summary(rows){
      var rs = rows.map(function(r){ return r.c.r; }).filter(function(v){ return v !== null; });
      var mf = rows.map(function(r){ return r.e.maxFor; }).filter(function(v){ return v !== null; });
      var tp = rows.filter(function(r){ return r.e.result === "TP"; }).length;
      var won = rows.filter(function(r){ return r.c.r !== null && r.c.r > 0; }).length;   // TP, trailed or closed in profit
      return { n: rows.length, tp: tp, sl: rows.filter(function(r){ return r.e.result === "SL"; }).length, be: rows.filter(function(r){ return r.e.result === "BE"; }).length,
        win: rows.length ? won / rows.length : null, avgR: rs.length ? mean(rs) : null, totR: rs.length ? sum(rs) : null, maxFor: mf.length ? mean(mf) : null };
    }
    function table(title, rows, keyFn, order){
      var g = {};
      rows.forEach(function(r){ var k = keyFn(r) || "—"; (g[k] = g[k] || []).push(r); });
      var keys = order.concat(["—"]).filter(function(k){ return g[k]; });
      if(!keys.length) return "";
      return '<div class="bt-break"><h3>' + escapeHtml(title) + '</h3><div class="mini-scroll"><table class="mini-table">' +
        "<thead><tr><th></th><th>Trades</th><th>Win %</th><th>Avg R</th><th>Total R</th></tr></thead><tbody>" +
        keys.map(function(k){
          var s = summary(g[k]);
          return "<tr><td>" + escapeHtml(k) + "</td><td>" + s.n + "</td><td>" + fmtPct(s.win) + "</td>" +
            '<td class="' + rCls(s.avgR) + '">' + fmtR(s.avgR) + '</td><td class="' + rCls(s.totR) + '">' + fmtR(s.totR) + "</td></tr>";
        }).join("") + "</tbody></table></div></div>";
    }
    // 5 positions (as traded) vs the same trades held as 1 position to +200 (BE at +50).
    function ladderCompare(rows){
      var lr = rows.filter(function(r){ return r.c.ladder; });
      if(!lr.length) return "";
      function line(name, key){
        var v = lr.map(function(r){ return r.c[key]; }), tot = v.reduce(function(a, b){ return a + b; }, 0);
        var w = v.filter(function(x){ return x > 0; }).length, be = v.filter(function(x){ return x === 0; }).length;
        return "<tr><td>" + name + "</td><td>" + v.length + "</td><td>" + fmtPct(w / v.length) + "</td><td>" + fmtPct(be / v.length) + "</td>" +
          '<td class="' + rCls(tot / v.length) + '">' + fmtR(Math.round(tot / v.length * 100) / 100) + '</td><td class="' + rCls(tot) + '">' + fmtR(Math.round(tot * 100) / 100) + "</td></tr>";
      }
      var with5 = lr.filter(function(r){ return r.c.withBias === "With the bias"; });
      return '<div class="bt-break"><h3>Runner or not: 5 positions vs closing at +200</h3><div class="hint">Same trades, same entry and SL. Runner closed at TP4 = all 5 positions out by +200. 1 position = held to +200 with BE at +50. ' + (otRBasis() === "100" ? "R on the 100-pip size." : "R on the actual SL.") + '</div><div class="mini-scroll"><table class="mini-table">' +
        "<thead><tr><th></th><th>Trades</th><th>In profit</th><th>BE</th><th>Avg R</th><th>Total R</th></tr></thead><tbody>" +
        line("5 positions (ladder)", "r") + line("5 positions, runner closed at TP4 (+200)", "r2") + line("1 position to +200", "r1") + "</tbody></table></div></div>";
    }
    // "Is it an edge?" — the stats that say whether the average is real or luck, each with a reminder of what it means.
    function edgeHtml(rows){
      var rs = rows.map(function(r){ return r.c.r; }).filter(function(v){ return v !== null && v !== undefined; });
      var n = rs.length;
      if(n < 2) return '<div class="hint">The edge stats show up once you have a few trades.</div>';
      var m = mean(rs), sd = Math.sqrt(rs.reduce(function(a, v){ return a + (v - m) * (v - m); }, 0) / (n - 1));
      var se = sd / Math.sqrt(n), t = se > 0 ? m / se : null;
      var won = rs.filter(function(v){ return v > 0; }).reduce(function(a, v){ return a + v; }, 0);
      var lost = -rs.filter(function(v){ return v < 0; }).reduce(function(a, v){ return a + v; }, 0);
      var cum = 0, peak = 0, dd = 0, run = 0, streak = 0, wrun = 0, wstreak = 0;
      rs.forEach(function(v){
        cum += v; peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum);
        if(v < 0){ run++; streak = Math.max(streak, run); wrun = 0; }
        else if(v > 0){ wrun++; wstreak = Math.max(wstreak, wrun); run = 0; }
      });
      var need = m > 0 && sd > 0 ? Math.ceil(Math.pow(2 * sd / m, 2)) : null;
      var verdict = t === null ? "—" : n < 20 ? "Too few trades to judge yet" : t < 1 ? "Looks like noise so far" : t < 2 ? "Could still be luck" : t < 3 ? "Likely a real edge" : "Strong — very unlikely to be luck";
      function r2(v){ return Math.round(v * 100) / 100; }
      return '<h3 class="ot-edge-title">Is it an edge? <span class="hint">(' + (otRBasis() === "100" ? "R on the 100-pip size" : "R on the actual SL") + ", taken trades only)</span></h3>" +
        '<div class="stats-grid">' +
        statCard("otT", "t-score", t === null ? "—" : '<span class="' + (t >= 2 ? "pos" : "") + '">' + t.toFixed(2) + "</span>",
          verdict + ". Avg R ÷ (SD ÷ √trades): how far the average sits above zero in noise units. 2+ = about 95% sure it isn't luck") +
        statCard("otCI", "95% range of avg R", fmtR(r2(m - 2 * se)) + " to " + fmtR(r2(m + 2 * se)),
          "Where your true avg R most likely sits. If the low end is above 0, the edge is probably real") +
        statCard("otPF", "Profit factor", lost > 0 ? (won / lost).toFixed(2) : won > 0 ? "No losses yet" : "—",
          "Total R won ÷ total R lost. Above 1 makes money; 1.5+ good; 2+ strong") +
        statCard("otSD", "Standard deviation", sd.toFixed(2) + "R",
          "How spread out single trades are around the average. Bigger = bumpier equity and more trades needed to trust it") +
        statCard("otNeed", "Trades needed", need === null ? "—" : String(need) + (n >= need ? " ✓" : " (have " + n + ")"),
          "How many trades it takes for this avg R and SD to reach a t-score of 2") +
        statCard("otDD", "Max drawdown", dd > 0 ? "−" + dd.toFixed(2) + "R" : "0R",
          "The biggest drop from a high point in total R. At 5% risk, −5R ≈ −23% of the account") +
        statCard("otWStreak", "Longest winning streak", '<span class="' + (wstreak ? "pos" : "") + '">' + wstreak + "</span>",
          "Most wins in a row (BE doesn't break a streak). Enjoy it, but don't size up because of it") +
        statCard("otStreak", "Longest losing streak", String(streak),
          "Most losses in a row (BE doesn't break a streak). Expect longer ones over time") +
        "</div>";
    }
    // Max trades per session: only the first 1, 2 or 3 taken trades of each session (by entry time) vs all of them.
    function capCompare(rows){
      if(!rows.some(function(r){ return r.n >= 1; })) return "";
      function line(name, cap){
        var t = summary(rows.filter(function(r){ return r.n < cap; }));
        return "<tr><td>" + name + "</td><td>" + t.n + "</td><td>" + fmtPct(t.win) + '</td><td class="' + rCls(t.avgR) + '">' + fmtR(t.avgR) + '</td><td class="' + rCls(t.totR) + '">' + fmtR(t.totR) + "</td></tr>";
      }
      return '<div class="bt-break"><h3>Max trades per session</h3><div class="hint">Only the first 1, 2 or 3 trades of each session (by entry time), vs taking them all.</div><div class="mini-scroll"><table class="mini-table">' +
        "<thead><tr><th></th><th>Trades</th><th>Win %</th><th>Avg R</th><th>Total R</th></tr></thead><tbody>" +
        line("1 per session", 1) + line("Max 2", 2) + line("Max 3", 3) + line("All taken", Infinity) + "</tbody></table></div></div>";
    }
    // One trade at a time (what you took) vs also taking every break that came while already in a trade.
    function everyBreak(rows, irows){
      if(!irows.length) return "";
      function line(name, rr){
        var t = summary(rr);
        return "<tr><td>" + name + "</td><td>" + t.n + "</td><td>" + fmtPct(t.win) + '</td><td class="' + rCls(t.avgR) + '">' + fmtR(t.avgR) + '</td><td class="' + rCls(t.totR) + '">' + fmtR(t.totR) + "</td></tr>";
      }
      return '<div class="bt-break"><h3>One trade at a time vs every break</h3><div class="hint">The breaks you skipped while already in a trade, added to what you took.</div><div class="mini-scroll"><table class="mini-table">' +
        "<thead><tr><th></th><th>Trades</th><th>Win %</th><th>Avg R</th><th>Total R</th></tr></thead><tbody>" +
        line("One trade at a time (taken)", rows) + line("The skipped breaks alone", irows) + line("Every break (both)", rows.concat(irows)) + "</tbody></table></div></div>";
    }
    // Not-taken setups: what each would have made.
    function missedHtml(mrows, title){
      if(!mrows.length) return "";
      return '<div class="bt-break ot-missed-list"><h3>' + title + ' — what they would have made</h3><div class="mini-scroll"><table class="mini-table"><thead><tr><th>Day</th><th>Session</th><th></th><th>Setup</th><th>Time</th><th>R</th></tr></thead><tbody>' +
        mrows.slice().reverse().map(function(r){
          return "<tr><td>" + escapeHtml(r.s.date) + "</td><td>" + otName(r.s.session) + "</td><td>" + (r.s.live ? "Live" : "Backtest") + "</td><td>" + escapeHtml(otSetupOf(r.e) || "—") +
            "</td><td>" + escapeHtml(r.e.time || "—") + '</td><td class="' + rCls(r.c.r) + '">' + fmtR(r.c.r) + "</td></tr>";
        }).join("") + "</tbody></table></div></div>";
    }
    function renderStats(){
      renderClearAll();
      clearTimeout(statsTimer);
      renderDays();
      $("ot-filter").innerHTML = [["", "Backtest + live"], ["bt", "Backtest"], ["live", "Live"]].map(function(x){
        return '<button type="button" class="bt-chip' + (mode === x[0] ? " on" : "") + '" data-m="' + x[0] + '">' + x[1] + "</button>";
      }).join("") + '<span class="ot-sep"></span>' + [["", "All sessions"], ["Asia", "Asia"], ["London", "London"], ["NY", "New York"], ["NYPM", "NY PM"]].map(function(x){
        return '<button type="button" class="bt-chip' + (filter === x[0] ? " on" : "") + '" data-f="' + x[0] + '">' + x[1] + "</button>";
      }).join("") + '<span class="ot-sep"></span>' + [["100", "R on the 100-pip size"], ["sl", "R on the actual SL"]].map(function(x){
        return '<button type="button" class="bt-chip' + (otRBasis() === x[0] ? " on" : "") + '" data-rb="' + x[0] + '">' + x[1] + "</button>";
      }).join("");
      var sessions = log().filter(function(s){ return otReviewed(s) && (!filter || s.session === filter) && modeOk(s); });
      var noSetup = sessions.filter(function(s){ return s.noSetup; });
      var withTrade = sessions.filter(function(x){ return !x.noSetup && x.entries.some(function(e){ return e.result && !e.missed; }); }).length;
      var rows = tradeRows(), s = summary(rows), mrows = tradeRows(true);
      var orows = mrows.filter(function(r){ return !r.e.inTrade; }), irows = mrows.filter(function(r){ return r.e.inTrade; });
      var ms = summary(orows), is = summary(irows);
      var ranges = sessions.map(function(x){ return orbCalc(x, null, pip()).rangePips; }).filter(function(v){ return v !== null; });
      $("ot-tiles").innerHTML =
        statCard("otSess", "Sessions tested", String(sessions.length), noSetup.length + " with no setup") +
        statCard("otRate", "Setup rate", sessions.length ? fmtPct(withTrade / sessions.length) : "—", "sessions with a trade") +
        statCard("otN", "Trades", String(s.n), s.tp + " TP · " + s.sl + " SL · " + s.be + " BE") +
        statCard("otWin", "Win rate", fmtPct(s.win), "trades closed in profit") +
        statCard("otAvg", "Avg R per trade", '<span class="' + rCls(s.avgR) + '">' + fmtR(s.avgR) + "</span>", "expectancy · " + (otRBasis() === "100" ? "on the 100-pip size" : "on the actual SL")) +
        statCard("otTot", "Total R", '<span class="' + rCls(s.totR) + '">' + fmtR(s.totR) + "</span>") +
        statCard("otPerSess", "Avg R per session", sessions.length && s.totR !== null ? fmtR(s.totR / sessions.length) : "—", "counting no-setup sessions as 0") +
        statCard("otRange", "Avg range", ranges.length ? fmtN(mean(ranges), 0) + " pips" : "—") +
        statCard("otMissed", "Out of session", String(ms.n), ms.n ? "would have made " + fmtR(ms.totR) + " · not in your stats" : "setups outside the session times") +
        statCard("otInTrade", "Already in a trade", String(is.n), is.n ? "would have made " + fmtR(is.totR) + " · not in your stats" : "breaks skipped while in a trade");
      $("ot-edge").innerHTML = edgeHtml(rows);
      renderChart(rows);
      var wd = ["Mon", "Tue", "Wed", "Thu", "Fri"];
      var reasons = {};
      noSetup.forEach(function(x){ var k = x.reason || "—"; reasons[k] = (reasons[k] || 0) + 1; });
      var reasonKeys = OT_REASONS.concat(["—"]).filter(function(k){ return reasons[k]; });
      $("ot-breakdowns").innerHTML = (rows.length || noSetup.length || mrows.length ?
        (filter ? "" : table("By session", rows, function(r){ return otName(r.s.session); }, ["Asia", "London", "New York", "NY PM"])) +
        ladderCompare(rows) + capCompare(rows) + everyBreak(rows, irows) +
        table("SMT setup", rows, function(r){ return r.c.smt ? r.c.smt.type : ""; }, ["Continuation (all 3 broke)", "SMT failure (reversal)"]) +
        table("SMT failure — which metal didn't break", rows.filter(function(r){ return r.c.smt && r.c.smt.failed; }), function(r){ return r.c.smt.failed; }, ["XAG", "XAUEUR", "XAG + XAUEUR"]) +
        table("Followed the SMT read?", rows, function(r){ return r.c.withSmt; }, ["Followed the SMT read", "Against the SMT read"]) +
        table("Setup", rows, function(r){ return otSetupOf(r.e); }, OT_SETUP_PICK) +
        table("Entry trigger (which side gold broke)", rows, function(r){ return r.e.xauBreak ? "5M BCC " + (r.e.xauBreak === "High" ? "above the ORB high" : "below the ORB low") : ""; }, ["5M BCC above the ORB high", "5M BCC below the ORB low"]) +
        table("By trade number in the session (by entry time)", rows, function(r){ return ["1st", "2nd", "3rd"][r.n] || "4th+"; }, ["1st", "2nd", "3rd", "4th+"]) +
        table("SL at", rows, function(r){ return otSlAt(r.c); }, ["Structure", "100 pips", "Past 100 pips"]) +
        table("Range size (pips)", rows, function(r){ return r.c.size; }, OT_SIZES) +
        table("Price vs midline at entry", rows, function(r){ return r.c.vsMid; }, ["Above", "Below"]) +
        table("Weekday", rows, function(r){ return wd[parseLocalDate(r.s.date).getDay() - 1]; }, wd) +
        (reasonKeys.length ? '<div class="bt-break"><h3>Why no setup (sessions)</h3><table class="mini-table"><tbody>' +
          reasonKeys.map(function(k){ return "<tr><td>" + escapeHtml(k) + "</td><td>" + reasons[k] + "</td></tr>"; }).join("") + "</tbody></table></div>" : "")
        : '<div class="hint">Stats show up here as you test sessions. Judge nothing before about 30 trades.</div>') + missedHtml(irows, "Already in a trade") + missedHtml(orows, "Out of session");
    }
    function renderChart(rows){
      var el = $("ot-chart");
      var pts = [{ n: 0, r: 0 }], run = 0;
      rows.forEach(function(r){ if(r.c.r === null) return; run += r.c.r; pts.push({ n: pts.length, r: Math.round(run * 100) / 100, row: r }); });
      if(pts.length < 3){ el.innerHTML = ""; return; }
      var W = el.clientWidth || 600, H = W < 500 ? 190 : 220, N = pts.length - 1;
      var vals = pts.map(function(p){ return p.r; });
      var lo = Math.min(0, Math.min.apply(null, vals)), hi = Math.max(0, Math.max.apply(null, vals));
      var pad = (hi - lo) * 0.08 || 1, step = niceStep(hi - lo + pad * 2, 4);
      var y0 = Math.floor((lo - pad) / step) * step, y1 = Math.ceil((hi + pad) / step) * step;
      var mL = 46, mR = 12, mT = 10, mB = 34, pw = W - mL - mR, ph = H - mT - mB;
      function x(n){ return mL + n / N * pw; }
      function y(v){ return mT + (y1 - v) / (y1 - y0) * ph; }
      var svg = '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Running total R after each ORB trade">';
      for(var v = y0; v <= y1 + step / 1000; v += step){
        svg += '<line class="' + (Math.abs(v) < step / 1000 ? "axis-line" : "grid-line") + '" x1="' + mL + '" x2="' + (W - mR) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
          '<text x="' + (mL - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + (Math.round(v * 100) / 100) + "R</text>";
      }
      var xStep = Math.max(1, Math.ceil(niceStep(N, Math.max(1, Math.floor(pw / 46)))));
      for(var n = 0; n <= N; n += xStep) svg += '<text x="' + x(n) + '" y="' + (mT + ph + 16) + '" text-anchor="middle">' + n + "</text>";
      svg += '<text x="' + (mL + pw / 2) + '" y="' + (H - 3) + '" text-anchor="middle">Trade #</text>';
      svg += '<path class="eq-line" d="' + pts.map(function(p, i){ return (i ? "L" : "M") + x(p.n).toFixed(1) + " " + y(p.r).toFixed(1); }).join(" ") + '"/>';
      if(pw / N >= 14) pts.forEach(function(p){ svg += '<circle class="eq-dot" r="3.5" cx="' + x(p.n).toFixed(1) + '" cy="' + y(p.r).toFixed(1) + '"><title>' +
        (p.row ? escapeHtml(p.row.s.date + " " + p.row.s.session + ": " + fmtR(p.row.c.r) + " → ") : "") + fmtR(p.r) + "</title></circle>"; });
      el.innerHTML = svg + "</svg>" + '<div class="chart-key"><span><i></i>Running total R (' + (filter ? otName(filter) : "all sessions") + ")</span></div>";
    }
    $("ot-filter").addEventListener("click", function(ev){
      var m = ev.target.closest("[data-m]"); if(m){ mode = m.dataset.m; renderStats(); return; }
      var rb = ev.target.closest("[data-rb]"); if(rb){ settings.orbRBasis = rb.dataset.rb; saveSettings(); renderStats(); return; }
      var b = ev.target.closest("[data-f]"); if(!b) return;
      filter = b.dataset.f; renderStats();
    });

    // ----- days tested -----
    function renderDays(){
      var by = {};
      log().forEach(function(s){ if(otReviewed(s) || s.high !== null || s.entries.some(otEntryUsed)) (by[s.date] = by[s.date] || []).push(s); });
      var days = Object.keys(by).sort().reverse();
      $("ot-days").innerHTML = days.length ? days.slice(0, 40).map(function(d){
        var tot = 0, any = false;
        var parts = otShown().map(function(x){
          var s = by[d].filter(function(y){ return y.session === x; })[0];
          var lab = (x === "NYPM" ? "NY PM" : x) + (s && s.live ? " (live)" : "");
          if(!s || !otReviewed(s)) return '<span class="ot-dm">' + lab + " ·</span>";
          var taken = s.entries.filter(function(e){ return e.result && !e.missed; });
          if(s.noSetup || !taken.length) return '<span class="ot-dm">' + lab + " –" + (s.entries.some(function(e){ return e.missed && e.result; }) ? " (not taken)" : "") + "</span>";
          var rs = taken.map(function(e){ return orbCalc(s, e, pip()).r; }).filter(function(r){ return r !== null; });
          var t = rs.length ? sum(rs) : 0; tot += t; any = true;
          return '<span class="ot-dm ' + rCls(t) + '">' + lab + " " + fmtR(t) + "</span>";
        }).join("");
        return '<button type="button" class="rv-li ot-li' + (d === curDate ? " on" : "") + '" data-d="' + d + '"><span>' + dayLabel(d) + "</span>" +
          '<span class="ot-dparts">' + parts + '</span><span class="rv-li-pl ' + (any ? rCls(tot) : "") + '">' + (any ? fmtR(tot) : "—") + "</span></button>";
      }).join("") + (days.length > 40 ? '<div class="hint">Showing the latest 40 days.</div>' : "") :
        '<div class="hint">No days tested yet. Tap <strong>Next day to test</strong> to start from 2 January 2026.</div>';
    }
    $("ot-days").addEventListener("click", function(ev){
      var b = ev.target.closest("[data-d]"); if(b){ go(b.dataset.d); view.scrollIntoView({ behavior: "smooth" }); }
    });

    // ----- CSV (one row per entry, plus no-setup sessions) -----
    $("ot-csv").addEventListener("click", function(){
      var head = ["Date", "Day", "Session", "Entry", "Taken or not", "ORB high", "ORB low", "Midline", "Range (pips)", "Range size", "4H", "1H", "30M", "15M", "Bias", "4H order", "1H order", "30M order", "15M order",
        "Result", "No-setup reason", "Setup", "Entry trigger", "XAG", "XAUEUR", "SMT setup", "SMT direction", "Direction", "Entry TF", "Entry time", "Entry price", "SL", "SL pips", "SL at", "TP (1 position)", "Positions", "TPs hit", "Runner / rest closed at",
        "Planned R (100-pip size)", "Planned R (actual SL)", "R (100-pip size)", "R (actual SL)", "R if 1 position to +200 (100-pip size)", "R if 1 position to +200 (actual SL)", "R if the runner closed at +200 (100-pip size)", "Price vs midline", "Trade notes", "Session notes"];
      var out = [head];
      log().filter(otReviewed).sort(function(a, b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : OT_SESSIONS.indexOf(a.session) - OT_SESSIONS.indexOf(b.session); }).forEach(function(s){
        var c0 = orbCalc(s, null, pip()), day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][parseLocalDate(s.date).getDay()];
        var base = [s.date, day, s.session];
        var box = [s.high, s.low, c0.mid === null ? "" : c0.mid.toFixed(2), c0.rangePips === null ? "" : Math.round(c0.rangePips), c0.size, s.h4, s.h1, s.m30, s.m15, c0.biasLabel, s.h4o, s.h1o, s.m30o, s.m15o];
        var tail = [s.notes];
        if(s.noSetup) out.push(base.concat(["1st", s.live ? "Live" : "Backtest"], box, ["No setup", s.reason], new Array(26).fill(""), tail));
        var n = 0;
        s.entries.forEach(function(e){
          if(!e.result || (s.noSetup && !e.missed)) return;
          var c = orbCalc(s, e, pip());
          var notes = [e.resultNote, e.setupNote, e.triggerNote, e.slNote, e.tpNote, e.missedWhy].filter(function(x){ return x && String(x).trim(); }).join(" | ");
          out.push(base.concat([e.missed ? otSkipName(e) : otOrdinal(otRank(s, e)), orbKind(s, e)], box, [e.result, "", otSetupOf(e),
            e.xauBreak ? "5M BCC " + (e.xauBreak === "High" ? "above the ORB high" : "below the ORB low") : "", e.xagBreak, e.eurBreak, c.smt ? c.smt.type : "", c.smt ? c.smt.dir : "",
            e.dir, e.tf, e.time, e.price, e.sl, c.riskPips === null ? "" : Math.round(c.riskPips), otSlAt(c), e.ladder ? "" : e.tp, e.ladder ? "5" : "1", e.hits === null ? "" : e.hits, e.exit,
            c.plannedR100, c.plannedRSl, c.r100, c.rSl, c.ladder ? c.r1_100 : "", c.ladder ? c.r1Sl : "", c.ladder ? c.r2_100 : "", c.vsMid, notes], tail));
          if(!e.missed) n++;
        });
      });
      var csv = out.map(function(r){ return r.map(function(v){ v = v === null || v === undefined ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(","); }).join("\n");
      var url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      var a = document.createElement("a"); a.href = url; a.download = "orb-tester-" + todayStr() + ".csv";
      document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
    });

    renderers.orb = function(){
      if(!curDate) curDate = nextToTest() > todayStr() ? todayStr() : nextToTest();
      renderDay(); renderStats();
    };
  })();

  // ---------- EMA Tester ----------
  // Backtest (and later live) Aaron-style EMA trades: one record per day, London open to the
  // New York close. Each trade is a basket of up to 5 positions with one SL and a TP ladder
  // (default +50 / +100 / +150 / +200 / +200 pips from the average entry, worst position closed
  // first). Almost everything else is free text for now. Stored in settings.emaLog / emaCfg.
  var ET_TRENDS = ["Up", "Down", "Ranging"];
  var ET_REST = ["Net BE", "SL", "Exit price"];
  var ET_MAX_LEGS = 5;
  var ET_CFG_DEFAULT = { ladder: [50, 100, 150, 200, 500], slPips: 100 };
  var ET_TP_CHOICES = [50, 100, 150, 200, 500];
  var ET_NOTE_KEYS = ["clusterNote", "trendNote", "entryNote", "slNote", "tpNote", "mgmtNote", "resultNote", "missedWhy"];
  function normalizeEmaCfg(c){
    c = c && typeof c === "object" ? c : {};
    var lad = Array.isArray(c.ladder) ? c.ladder.map(Number).filter(function(v){ return isFinite(v) && v > 0; }).slice(0, ET_MAX_LEGS) : [];
    var sl = Number(c.slPips);
    return { ladder: lad.length ? lad : ET_CFG_DEFAULT.ladder.slice(), slPips: isFinite(sl) && sl > 0 ? Math.round(sl) : ET_CFG_DEFAULT.slPips };
  }
  function normalizeEmaEntry(e){
    e = e && typeof e === "object" ? e : {};
    var legs = Array.isArray(e.legs) ? e.legs.slice(0, ET_MAX_LEGS).map(num) : [];
    while(legs.length < ET_MAX_LEGS) legs.push(null);
    var old = num(e.price);
    if(legs.every(function(v){ return v === null; }) && old !== null) legs[0] = old;   // single-entry trades from before baskets
    var hits = e.hits === null || e.hits === undefined || e.hits === "" ? null : Math.max(0, Math.min(ET_MAX_LEGS, Math.round(Number(e.hits))));
    var rest = ET_REST.indexOf(e.rest) >= 0 ? e.rest : "";
    // Older single-entry results carry over.
    if(hits === null && !rest && e.result){
      if(e.result === "TP"){ hits = legs.filter(function(v){ return v !== null; }).length || 1; }
      else if(e.result === "SL"){ hits = 0; rest = "SL"; }
      else if(e.result === "BE"){ hits = 0; rest = "Net BE"; }
      else { hits = 0; rest = "Exit price"; }
    }
    // Per position result: "" (open / not set), a TP in pips ("50", "100", …), "BE" (net BE = average entry), "SL" or "X" (exit price in legExit).
    // TP1–TP5 / BE / SL / TS (trail SL) / X (closed by hand) / R (still open) / NF (not filled); "50", "100"… = older TP-in-pips results
    var legOut = Array.isArray(e.legOut) ? e.legOut.slice(0, ET_MAX_LEGS).map(function(v){ v = str(v); return /^\d+$/.test(v) || /^TP[1-5]$/.test(v) || ["BE", "SL", "X", "NF", "TS", "R"].indexOf(v) >= 0 ? v : ""; }) : [];
    while(legOut.length < ET_MAX_LEGS) legOut.push("");
    var legExit = Array.isArray(e.legExit) ? e.legExit.slice(0, ET_MAX_LEGS).map(num) : [];
    while(legExit.length < ET_MAX_LEGS) legExit.push(null);
    var fill5 = function(a, f){ a = Array.isArray(a) ? a.slice(0, ET_MAX_LEGS).map(f) : []; while(a.length < ET_MAX_LEGS) a.push(f(null)); return a; };
    var legLots = fill5(e.legLots, function(v){ v = num(v); return v !== null && v > 0 ? v : null; });
    var legFill = fill5(e.legFill, function(v){ return v === "M" || v === "L" ? v : ""; });
    var logIds = fill5(e.logIds, function(v){ return str(v); });
    var out = { id: str(e.id) || makeId(), missed: e.missed === true, dir: e.dir === "Buy" || e.dir === "Sell" ? e.dir : "",
      time: str(e.time).slice(0, 5), legs: legs, sl: num(e.sl), legOut: legOut, legExit: legExit, legLots: legLots, legFill: legFill, logIds: logIds, account: str(e.account),
      orderType: e.orderType === "Market" || e.orderType === "Limits" ? e.orderType : "",
      maxFor: num(e.maxFor), maxAgainst: num(e.maxAgainst), copiedAt: Number(e.copiedAt) || 0,
      slAuto: e.slAuto === true ? true : e.slAuto === false ? false : num(e.sl) === null };   // SL follows the worst entry (100 pips) until typed by hand
    // Baskets logged as "how many hit TP + where the rest closed" become per-position results (worst first).
    if(legOut.every(function(v){ return !v; }) && hits !== null && !isNaN(hits) && out.dir){
      var lad = normalizeEmaCfg(settings && settings.emaCfg).ladder, dd = out.dir === "Sell" ? -1 : 1;
      var order = legs.map(function(v, k){ return k; }).filter(function(k){ return legs[k] !== null; }).sort(function(a, b){ return (legs[b] - legs[a]) * dd; });
      order.forEach(function(k, pos){
        if(pos < hits) out.legOut[k] = String(lad[Math.min(pos, lad.length - 1)]);
        else { out.legOut[k] = rest === "SL" ? "SL" : rest === "Exit price" ? "X" : "BE"; if(rest === "Exit price") out.legExit[k] = num(e.exit); }
      });
    }
    ET_NOTE_KEYS.forEach(function(k){ out[k] = str(e[k]).slice(0, 2000); });
    return out;
  }
  function normalizeEmaDay(d){
    d = d && typeof d === "object" ? d : {};
    var tr = function(v){ return ET_TRENDS.indexOf(v) >= 0 ? v : ""; };
    return { id: str(d.id) || makeId(), date: /^\d{4}-\d{2}-\d{2}$/.test(str(d.date)) ? d.date : todayStr(), live: d.live === true,
      h4: tr(d.h4), h1: tr(d.h1), m30: tr(d.m30), m15: tr(d.m15), bias: ["Up", "Down", "None"].indexOf(d.bias) >= 0 ? d.bias : "",
      h4o: str(d.h4o).slice(0, 40), h1o: str(d.h1o).slice(0, 40), m30o: str(d.m30o).slice(0, 40), m15o: str(d.m15o).slice(0, 40), preNotes: str(d.preNotes).slice(0, 4000), levelsNotes: str(d.levelsNotes).slice(0, 4000),
      dayNotes: str(d.dayNotes).slice(0, 4000), entries: Array.isArray(d.entries) ? d.entries.slice(0, 30).map(normalizeEmaEntry) : [],
      updatedAt: Number(d.updatedAt) || 0 };
  }
  function normalizeEmaLog(v){
    var seen = {};
    return (Array.isArray(v) ? v : []).map(normalizeEmaDay).filter(function(d){ if(seen[d.date]) return false; seen[d.date] = 1; return true; });
  }
  function emaCfg(){ return normalizeEmaCfg(settings.emaCfg); }
  // SA time: Asia before 09:00, London 09:00–15:29, New York from 15:30.
  var ET_SESSIONS = ["Asia", "London", "NY"];
  function emaSession(time){ var m = /^(\d{1,2}):(\d{2})$/.exec(time || ""); if(!m) return ""; var t = +m[1] * 60 + +m[2]; return t < 9 * 60 ? "Asia" : t < 15 * 60 + 30 ? "London" : "NY"; }
  function emaSessionName(s){ return s === "NY" ? "New York" : s; }
  // Bias from the EMA order on 4H / 1H / 30M / 15M: all four one way = A, three with none against = B, otherwise mixed.
  // EMA order typed top to bottom as it sits on the chart, e.g. "25 50 100 200"
  // (P = price, optional). Every pair of EMAs is checked: the faster one above
  // the slower one counts +1, below counts -1; score = total / 6, from +1 to -1.
  // Up = perfect 25 > 50 > 100 > 200 (and price above the 25 if P is typed),
  // Down = the exact reverse (price below the 25), anything else = Ranging.
  var EMA_ORDER_KEYS = { h4o: "h4", h1o: "h1", m30o: "m30", m15o: "m15" };
  function emaOrderRead(text){
    var toks = (str(text).toUpperCase().match(/P(RICE)?|\d+/g) || []).map(function(t){ return t.charAt(0) === "P" ? "P" : String(+t); });
    if(!toks.length) return { trend: "", score: null, text: "" };
    var emas = toks.filter(function(t){ return t !== "P"; });
    var ok = emas.length === 4 && ["25", "50", "100", "200"].every(function(x){ return emas.indexOf(x) >= 0; });
    if(!ok) return { trend: "", score: null, text: "List all 4 — 25 50 100 200 — top to bottom" };
    var sc = 0;
    for(var i = 0; i < 4; i++) for(var j = i + 1; j < 4; j++) sc += +emas[i] < +emas[j] ? 1 : -1;
    var score = Math.round(sc / 6 * 100) / 100, pi = toks.indexOf("P"), i25 = toks.indexOf("25");
    var trend = score === 1 && (pi < 0 || pi < i25) ? "Up" : score === -1 && (pi < 0 || pi > i25) ? "Down" : "Ranging";
    var why = score === 1 && trend === "Ranging" ? " — price under the 25" : score === -1 && trend === "Ranging" ? " — price above the 25" : "";
    return { trend: trend, score: score, text: trend + " (" + (score > 0 ? "+" : "") + score.toFixed(2) + ")" + why };
  }
  // One timeframe row: the typed order, what it reads as, and the Up/Down/Ranging chips (still tappable).
  function emaOrderRow(k, label, order, chipsHtml, rowCls){
    var rd = emaOrderRead(order);
    return '<div class="' + (rowCls || "ot-row") + ' ema-order-row"><span class="label">' + label + "</span>" +
      '<div class="ema-order"><input type="text" inputmode="text" autocomplete="off" data-k="' + k + 'o" value="' + escapeHtml(order || "") + '" placeholder="EMAs top to bottom, e.g. 25 50 100 200">' +
      '<span class="ema-order-read" data-oread="' + k + 'o">' + escapeHtml(rd.text) + "</span></div>" +
      '<div class="bt-chips">' + chipsHtml + "</div></div>";
  }
  // Apply a typed order without re-rendering (so typing isn't interrupted).
  function emaOrderApply(rec, k, val, root, biasHtml){
    var tf = EMA_ORDER_KEYS[k]; if(!tf) return false;
    rec[k] = str(val).slice(0, 40);
    var rd = emaOrderRead(val);
    if(rd.trend) rec[tf] = rd.trend;
    var span = root.querySelector('[data-oread="' + k + '"]'); if(span) span.textContent = rd.text;
    root.querySelectorAll('button[data-g="' + tf + '"]').forEach(function(b){ var on = b.dataset.v === rec[tf]; b.classList.toggle("on", on); b.setAttribute("aria-pressed", on); });
    var bx = root.querySelector('[data-calc="bias"]'); if(bx) bx.innerHTML = biasHtml(rec);
    return true;
  }
  function emaBias(d){
    if(d.bias === "Up") return { dir: "Buy", grade: "A", text: "Bias UP — looking for buys" };
    if(d.bias === "Down") return { dir: "Sell", grade: "A", text: "Bias DOWN — looking for sells" };
    if(d.bias === "None") return { dir: "", grade: "C", text: "No clear bias" };
    var tfs = [d.h4, d.h1, d.m30, d.m15], up = 0, dn = 0, set = 0;
    tfs.forEach(function(v){ if(v){ set++; if(v === "Up") up++; else if(v === "Down") dn++; } });
    if(!set) return { dir: "", grade: "", text: "" };
    if(set < 4) return { dir: "", grade: "", text: "Set all 4 timeframes to get the bias" };
    if(up === 4) return { dir: "Buy", grade: "A", text: "Bias BUY — all 4 timeframes agree (A)" };
    if(dn === 4) return { dir: "Sell", grade: "A", text: "Bias SELL — all 4 timeframes agree (A)" };
    if(up === 3 && dn === 0) return { dir: "Buy", grade: "B", text: "Lean BUY — 3 of 4 up, none down (B)" };
    if(dn === 3 && up === 0) return { dir: "Sell", grade: "B", text: "Lean SELL — 3 of 4 down, none up (B)" };
    return { dir: "", grade: "C", text: set < 4 ? "Set all 4 timeframes to get the bias" : "Mixed — no clear bias (C: skip or small)" };
  }
  function emaLegs(e){ return e.legs.filter(function(v){ return v !== null; }); }
  // A trade logged without Buy/Sell but with an SL: the SL's side tells the direction.
  function emaFixDir(e){
    if(e.dir || e.sl === null) return;
    var L = emaLegs(e); if(!L.length) return;
    if(e.sl > Math.max.apply(null, L)) e.dir = "Sell"; else if(e.sl < Math.min.apply(null, L)) e.dir = "Buy";
  }
  // Fixed SL: 100 pips (the setting) from the worst filled entry, unless typed by hand.
  function emaAutoSl(e){
    if(!e.slAuto || !e.dir) return;
    var c = emaCalc(e); if(c.worst === null) return;
    e.sl = Math.round((c.worst + (e.dir === "Buy" ? -1 : 1) * emaCfg().slPips * FALLBACK_PIP_SIZE) * 100) / 100;
  }
  // Basket maths. Legs are sorted worst first (highest buy / lowest sell); leg k closes at TP k,
  // where TP k = average entry + ladder[k] pips. Legs past the TPs hit close where "rest" says.
  // Planned close price of position k for an outcome (TPs from the average entry, worst position first).
  function emaPlanPx(e, c, k, o){
    if(c.avg === null) return null;
    var P = FALLBACK_PIP_SIZE, d = e.dir === "Sell" ? -1 : 1, lad = emaCfg().ladder, px = null;
    if(/^TP[1-5]$/.test(o)) px = c.avg + d * lad[Math.min(+o.slice(2) - 1, lad.length - 1)] * P;
    else if(/^\d+$/.test(o)) px = c.avg + d * (+o) * P;
    else if(o === "BE") px = c.avg;
    else if(o === "SL") px = e.sl;
    else if(o === "TS") px = c.avg + d * 100 * P;                 // runner trailed out at +100 unless you type the price
    return px === null ? null : Math.round(px * 100) / 100;
  }
  function emaCalc(e){
    var P = FALLBACK_PIP_SIZE, cfg = emaCfg(), out = { n: 0, avg: null, tps: [], slPips: null, risk: null, plannedR: null, pips: null, usd: null, r: null, warn: "", worst: null,
      legPips: [null, null, null, null, null], legPx: [null, null, null, null, null], rank: [null, null, null, null, null], hit: 0, open: 0, running: 0, noFill: false };
    var idx = []; e.legs.forEach(function(v, k){ if(v !== null && e.legOut[k] !== "NF") idx.push(k); });
    out.n = idx.length;
    out.noFill = !idx.length && e.legs.some(function(v, k){ return v !== null && e.legOut[k] === "NF"; });
    if(!idx.length || !e.dir) return out;
    var d = e.dir === "Sell" ? -1 : 1;
    var order = idx.slice().sort(function(a, b){ return (e.legs[b] - e.legs[a]) * d; });      // worst first
    order.forEach(function(k, pos){ out.rank[k] = pos; });
    out.worst = e.legs[order[0]];
    out.avg = Math.round(idx.reduce(function(s, k){ return s + e.legs[k]; }, 0) / idx.length * 100) / 100;
    out.tps = order.map(function(_, pos){ return Math.round((out.avg + d * cfg.ladder[Math.min(pos, cfg.ladder.length - 1)] * P) * 100) / 100; });
    if(e.sl === null) return out;
    if(idx.some(function(k){ return (e.legs[k] - e.sl) * d <= 0; })){ out.warn = "SL is on the wrong side of an entry for a " + e.dir.toLowerCase(); return out; }
    out.slPips = Math.round(Math.abs(out.worst - e.sl) / P);
    out.risk = idx.reduce(function(s, k){ return s + Math.abs(e.legs[k] - e.sl); }, 0);
    out.plannedR = Math.round(order.reduce(function(s, k, pos){ return s + (out.tps[pos] - e.legs[k]) * d; }, 0) / out.risk * 100) / 100;
    var pnl = 0, usd = 0, any = false, missingExit = false;
    idx.forEach(function(k){
      var o = e.legOut[k];
      if(!o){ out.open++; return; }
      if(o === "R"){ out.open++; out.running++; return; }
      if(/^\d+$/.test(o) || /^TP[1-5]$/.test(o)) out.hit++;
      var px = e.legExit[k] !== null ? e.legExit[k] : (o === "X" ? null : emaPlanPx(e, out, k, o));   // the typed MT5 price wins
      if(px === null){ missingExit = true; return; }
      any = true; out.legPx[k] = px;
      var lp = (px - e.legs[k]) * d; out.legPips[k] = Math.round(lp / P); pnl += lp;
      usd += lp * (e.legLots[k] || 0.01) * 100;
    });
    if(!any) return out;
    if(out.open || missingExit){
      out.warn = out.running ? "Still open — the result counts once every position is closed" :
        out.open ? out.open + " position" + (out.open === 1 ? " still needs" : "s still need") + " a result" : "Type the exit price for the position closed by hand";
      return out;
    }
    out.pips = Math.round(pnl / P);
    out.usd = Math.round(usd * 100) / 100;
    out.r = Math.round(pnl / out.risk * 100) / 100;
    return out;
  }
  // Live EMA trade -> one Trade Log trade per filled position (Own Trade), like the Systems tab. Sending again updates them.
  function emaAccount(e){
    var list = settings.accounts || [];
    if(e.account && list.some(function(a){ return a.id === e.account; })) return e.account;
    var act = validActive(); if(act) return act;
    var mt = list.filter(function(a){ return /mtrading/i.test(a.name); })[0];
    return mt ? mt.id : (list[0] ? list[0].id : "");
  }
  function sendEmaToTradeLog(day, e){
    var c = emaCalc(e), now = Date.now(), time = sbTime(e.time), acct = emaAccount(e);
    var pair = (settings.pairs || []).map(function(p){ return p.pair; }).filter(function(p){ return /XAU/i.test(p); })[0] || "XAUUSD";
    var bias = emaBias(day), first = true, sent = 0;
    for(var k = 0; k < ET_MAX_LEGS; k++){
      var id = e.logIds[k], old = id ? trades.filter(function(t){ return t.id === id; })[0] : null;
      var use = e.legs[k] !== null && e.legOut[k] !== "NF";
      if(!use){ if(old) trades.splice(trades.indexOf(old), 1); e.logIds[k] = ""; continue; }
      var o = e.legOut[k], px = c.legPx[k], rank = c.rank[k];
      var type = /^TP[1-5]$/.test(o) ? o : /^\d+$/.test(o) ? "TP" + (rank + 1) : o === "BE" ? "BE" : o === "SL" ? "SL" : o === "TS" ? "Trail SL" : o === "X" ? "Force Close" : "";
      var closed = !!type && px !== null, lots = e.legLots[k] || 0.01;
      var rec = normalizeTrade(Object.assign({}, old || {}, {
        id: old ? old.id : makeId(), createdAt: old ? old.createdAt : now + k, updatedAt: now,
        date: day.date, time: time, session: sessionForEntry(day.date, time) || (old ? old.session : emaSessionName(emaSession(e.time) || "London")), pair: pair, direction: e.dir,
        source: "Own Trade", account: acct, entry: e.legs[k], stopLoss: e.sl,
        confirmation: "EMA Tester · " + (e.legFill[k] === "L" ? "limit" : e.legFill[k] === "M" ? "market" : "entry") + " · plan TP" + (rank + 1) + (c.tps[rank] !== undefined ? " " + c.tps[rank].toFixed(2) : "") +
          " · SL " + (e.sl === null ? "" : e.sl.toFixed(2)) + (bias.text ? " · " + bias.text : ""),
        closes: closed ? [{ type: type, price: px, lots: lots }] : [],
        status: closed ? "Closed" : "Open", newIdea: first,
        lesson: old ? old.lesson : (first ? [e.entryNote ? "Entry: " + e.entryNote : "", e.mgmtNote ? "Management: " + e.mgmtNote : "", e.resultNote ? "How it played out: " + e.resultNote : ""].filter(Boolean).join("\n") : "")
      }));
      if(old) trades[trades.indexOf(old)] = rec; else trades.push(rec);
      e.logIds[k] = rec.id; first = false; sent++;
    }
    e.account = acct; e.copiedAt = now;
    saveTrades();
    return sent;
  }
  function openTradeFromEma(day, e){
    var c = emaCalc(e);
    var bias = emaBias(day);
    var conf = ["EMA Tester" + (day.h4 || day.h1 || day.m30 || day.m15 ? " · trend 4H " + (day.h4 || "?") + " / 1H " + (day.h1 || "?") + " / 30M " + (day.m30 || "?") + " / 15M " + (day.m15 || "?") : "") + (bias.text ? " · " + bias.text : ""),
      c.n ? c.n + " positions: " + emaLegs(e).join(", ") + " (avg " + c.avg + ")" : "",
      e.clusterNote ? "EMAs: " + e.clusterNote : "", e.trendNote ? "Trend: " + e.trendNote : "", e.entryNote ? "Entry: " + e.entryNote : "",
      e.slNote ? "SL: " + e.slNote : "", c.tps.length ? "TPs " + c.tps.join(" / ") + (e.tpNote ? " — " + e.tpNote : "") : ""].filter(Boolean).join("\n");
    var pair = (settings.pairs || []).map(function(p){ return p.pair; }).filter(function(p){ return /XAU/i.test(p); })[0] || "XAUUSD";
    var t = normalizeTrade({ date: day.date, time: sbTime(e.time), session: sessionForEntry(day.date, sbTime(e.time)) || emaSessionName(emaSession(e.time) || "London"), pair: pair, direction: e.dir,
      source: "Own Trade", account: validActive() || (settings.accounts && settings.accounts[0] ? settings.accounts[0].id : ""),
      confirmation: conf, entry: c.avg, stopLoss: e.sl, closes: [], lesson: [e.mgmtNote ? "Management: " + e.mgmtNote : "", e.resultNote ? "How it played out: " + e.resultNote : "", day.dayNotes].filter(Boolean).join("\n"),
      rr: c.plannedR || null });
    resetForm();
    fillFormFromTrade(t);
    pendingTime = t.time;
    elFormTitle.textContent = "Log Trade — from EMA Tester " + day.date + (e.time ? " " + e.time : "");
    showView("new");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  (function(){
    function $(id){ return document.getElementById(id); }
    var view = $("view-ema"); if(!view) return;
    var curDate = "", mode = "", armed = "";
    function log(){ return settings.emaLog || (settings.emaLog = []); }
    function find(date){ return log().filter(function(d){ return d.date === date; })[0] || null; }
    function rec(){
      var d = find(curDate);
      if(!d){ d = normalizeEmaDay({ date: curDate, live: curDate >= todayStr() }); settings.emaLog = log().concat([d]); }
      return d;
    }
    function touch(d){ d.updatedAt = Date.now(); saveSettings(); var el = $("et-saved"); if(el) el.textContent = "✓ Saved"; }
    function shift(date, n){ var d = parseLocalDate(date); do { d.setDate(d.getDate() + n); } while(d.getDay() === 0 || d.getDay() === 6); return fmtDateLocal(d); }
    function dayLabel(date){ var d = parseLocalDate(date); return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear(); }
    function fmtR(v){ return v === null || v === undefined ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "R"; }
    function rCls(v){ return v > 0 ? "pos" : v < 0 ? "neg" : ""; }
    function numVal(v){ return v === null ? "" : String(v); }
    function chips(g, items, sel, e, labels){
      return items.map(function(it, k){
        var on = String(sel) === String(it);
        return '<button type="button" class="bt-chip' + (on ? " on" : "") + (g === "dir" ? (it === "Buy" ? " ot-buy" : " ot-sell") : g === "rest" ? (it === "SL" ? " ot-sl" : it === "Net BE" ? " ot-be" : "") : "") +
          '" aria-pressed="' + on + '" data-g="' + g + '"' + (e === undefined ? "" : ' data-e="' + e + '"') + ' data-v="' + escapeHtml(String(it)) + '">' + escapeHtml(labels ? labels[k] : String(it)) + "</button>";
      }).join("");
    }
    function inp(k, val, ph, e, mode2, extra){
      return '<input type="text" inputmode="' + (mode2 || "decimal") + '" data-k="' + k + '"' + (e === undefined ? "" : ' data-e="' + e + '"') + (extra || "") + ' value="' + escapeHtml(val) + '" placeholder="' + escapeHtml(ph || "") + '">';
    }
    function note(k, val, ph, e, rows){
      return '<textarea class="ot-note" data-k="' + k + '"' + (e === undefined ? "" : ' data-e="' + e + '"') + ' rows="' + (rows || 1) + '" placeholder="' + escapeHtml(ph) + '">' + escapeHtml(val || "") + "</textarea>";
    }
    function etBiasHtml(d){ var b = emaBias(d); return b.text ? '<div class="et-bias et-bias-' + (b.grade || "x") + '">' + b.text + "</div>" : ""; }
    function used(e){ return !!(e.dir || e.time || emaLegs(e).length || e.hits !== null || ET_NOTE_KEYS.some(function(k){ return e[k]; })); }
    function done(e){ var c = emaCalc(e); return c.r !== null; }

    // Aaron's rule: one loss per session, then done for that session.
    // Two losses in a day = done for the day (hard rule). Earlier losses are trades closed before this one's time.
    function lossesEarlier(d, i){
      var e = d.entries[i]; if(e.missed || !e.time) return 0;
      return d.entries.filter(function(o, j){ if(j === i || o.missed || !o.time || o.time >= e.time) return false; var r = emaCalc(o).r; return r !== null && r < 0; }).length;
    }
    function dayLimitBroken(d, i){ return lossesEarlier(d, i) >= 2; }
    function lossBefore(d, i){
      var e = d.entries[i], s = emaSession(e.time); if(!s || e.missed) return false;
      return d.entries.some(function(o, j){ if(j === i || o.missed || emaSession(o.time) !== s || !o.time || o.time >= e.time) return false; var r = emaCalc(o).r; return r !== null && r < 0; });
    }
    function calcText(d, e, i){
      var c = emaCalc(e), bits = [];
      var s = emaSession(e.time); if(s) bits.push(emaSessionName(s));
      if(c.n) bits.push(c.n + " position" + (c.n === 1 ? "" : "s") + (c.avg !== null ? " · avg <strong>" + c.avg + "</strong>" : ""));
      if(c.slPips !== null) bits.push("SL <strong>" + c.slPips + " pips</strong> from the worst entry");
      var h = bits.join(" · ");
      if(c.tps.length) h += '<div>TPs (worst position first): ' + c.tps.map(function(tp, k){ return "<strong>" + tp + "</strong>"; }).join(" · ") + (c.plannedR !== null ? " · if all hit <strong>" + c.plannedR.toFixed(2) + "R</strong>" : "") + "</div>";
      if(c.noFill) h += '<div><strong>Limits not filled</strong> — no trade, left out of the win/loss stats.</div>';
      if(c.r !== null) h += '<div>Result <strong class="' + rCls(c.r) + '">' + fmtR(c.r) + "</strong> · " + (c.pips > 0 ? "+" : "") + c.pips + " pips · " + (c.usd >= 0 ? "+$" : "−$") + Math.abs(c.usd).toFixed(2) + " at 0.01 lots each</div>";
      if(c.warn) h += '<div class="warn">' + escapeHtml(c.warn) + "</div>";
      if(dayLimitBroken(d, i)) h += '<div class="warn">Two losses a day — there were already 2 losses today before this trade, so this one breaks the rule.</div>';
      else if(lossBefore(d, i)) h += '<div class="warn">Already a loss in ' + emaSessionName(s) + " before this trade. One loss per session: step away and only take a fresh setup later (closer to or in the next session).</div>";
      return h;
    }
    // One loss per session (Asia / London / New York): first losing trade closes that session.
    function sessionStatus(d){
      return ET_SESSIONS.map(function(s){
        var taken = d.entries.filter(function(e){ return !e.missed && emaSession(e.time) === s; }).sort(function(a, b){ return a.time < b.time ? -1 : 1; });
        var loss = taken.filter(function(e){ var r = emaCalc(e).r; return r !== null && r < 0; })[0];
        var txt = loss ? "done — loss at " + loss.time : taken.length ? taken.length + " trade" + (taken.length === 1 ? "" : "s") + " · no loss" : "no trades yet";
        return '<span class="et-sess' + (loss ? " done" : "") + '">' + emaSessionName(s) + ": " + txt + "</span>";
      }).join("");
    }
    function saveNow(){
      var d = rec(); d.updatedAt = Date.now(); saveSettings(); flushSettings();
      var el = $("et-saved"); if(el) el.textContent = "Saving…";
      var tries = 0, t = setInterval(function(){
        tries++;
        if((!settingsSaving && !settingsDirty) || settingsError || tries > 50){
          clearInterval(t);
          var el2 = $("et-saved"); if(!el2) return;
          var now = new Date();
          el2.textContent = settingsError ? "Couldn't save: " + settingsError : "✓ Saved at " + String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
        }
      }, 200);
    }
    function entryBlock(d, e, i){
      var cfg = emaCfg(), n = ET_MAX_LEGS;
      var label = (d.live ? "Live · " : "") + (e.missed ? "Missed setup" : "Trade " + (d.entries.filter(function(x, j){ return !x.missed && j <= i; }).length));
      var c = emaCalc(e), tpChoices = ET_TP_CHOICES.concat(cfg.ladder).filter(function(v, k, a){ return a.indexOf(v) === k; }).sort(function(a, b){ return a - b; });
      // One position, Systems-tab style: entry, lots, how it filled, where it closed, the MT5 exit price.
      function legRow(v, k){
        var o = e.legOut[k], rk = c.rank[k], planTp = rk === null ? "" : "TP" + Math.min(rk + 1, 5);
        var ch = function(act, val, label, cls, on){ return '<button type="button" class="bt-chip' + (cls || "") + (on ? " on" : "") + '" aria-pressed="' + on + '" data-act="' + act + '" data-e="' + i + '" data-leg="' + k + '" data-v="' + val + '">' + label + "</button>"; };
        var outs = [1, 2, 3, 4, 5].map(function(n){ var nm = "TP" + n, on = o === nm || (/^\d+$/.test(o) && rk !== null && rk + 1 === n); return ch("lo", nm, nm, " ot-tp" + (nm === planTp && !on && !o ? " sy-sugg" : ""), on); }).join("") +
          ch("lo", "BE", "BE", " ot-be", o === "BE") + ch("lo", "SL", "SL", " ot-sl", o === "SL") + ch("lo", "TS", "Trail SL", "", o === "TS") +
          ch("lo", "X", "Closed by hand", "", o === "X") + ch("lo", "R", "Still open", " sy-run", o === "R");
        var plan = o && o !== "R" && o !== "NF" && o !== "X" ? emaPlanPx(e, c, k, o) : null;
        return '<div class="et-leg sy-leg' + (o === "NF" ? " et-leg-nf" : "") + '">' +
          '<label>#' + (k + 1) + " " + inp("leg", numVal(v), k === 0 ? "entry" : "", i, "decimal", ' data-leg="' + k + '"') + "</label>" +
          '<label>Lots <input type="text" inputmode="decimal" class="sy-lots" data-k="ll" data-e="' + i + '" data-leg="' + k + '" value="' + numVal(e.legLots[k]) + '" placeholder="0.01"></label>' +
          '<div class="bt-chips">' + ch("lf", "M", "Market", "", e.legFill[k] === "M" && o !== "NF") + ch("lf", "L", "Limit", "", e.legFill[k] === "L" && o !== "NF") + ch("lf", "NF", "Not filled", " et-nf", o === "NF") + "</div>" +
          (o === "NF" ? "" :
            '<span class="sy-gets">' + (rk !== null && c.tps[rk] !== undefined ? "Plan <b>" + planTp + "</b> " + c.tps[rk].toFixed(2) : "") + "</span>" +
            '<div class="bt-chips">' + outs + "</div>" +
            '<label class="et-legx">Exit ' + inp("lx", numVal(e.legExit[k]), plan === null ? "price from MT5" : plan.toFixed(2), i, "decimal", ' data-leg="' + k + '"') + "</label>") +
          '<span class="et-legp" data-lp="' + i + "-" + k + '">' + (c.legPips[k] === null ? "" : (c.legPips[k] > 0 ? "+" : "") + c.legPips[k] + " pips") + "</span></div>";
      }
      var accts = settings.accounts || [], acctNow = emaAccount(e);
      var quick = []; for(var q = 0; q <= ET_MAX_LEGS; q++) quick.push(q);
      return '<div class="ot-entry' + (e.missed ? " ot-missed" : "") + '" data-e="' + i + '">' +
        '<div class="ot-entry-head"><strong>' + label + "</strong>" +
          '<span><button type="button" class="ghost small" data-act="save">Save</button> <button type="button" class="ghost small danger" data-act="del" data-e="' + i + '">' + (armed === "del|" + i ? "Tap again to remove" : "Remove") + "</button></span></div>" +
        '<div class="ot-row"><div class="bt-chips">' +
          '<button type="button" class="bt-chip' + (!e.missed ? " on" : "") + '" data-act="taken" data-e="' + i + '">Took it</button>' +
          '<button type="button" class="bt-chip' + (e.missed ? " on" : "") + '" data-act="missed" data-e="' + i + '">Missed it</button>' +
          '<span class="ot-sep"></span>' + chips("dir", ["Buy", "Sell"], e.dir, i) +
          (d.live && !e.missed && e.dir && emaLegs(e).length ? '<span class="ot-sep"></span><button type="button" class="ghost small" data-act="send" data-e="' + i + '">' + (e.copiedAt ? "Sent ✓ — send again to update" : "Send to Trade Log") + "</button>" : "") +
        "</div></div>" +
        (e.missed ? '<div class="ot-row"><span class="label">Why I missed it</span>' + note("missedWhy", e.missedWhy, "What held you back, and what would make you take it next time", i, 2) + "</div>" : "") +
        (!e.dir ? '<div class="warn">Pick Buy or Sell — the SL and Send to Trade Log need it.</div>' : "") +
        '<div class="ot-prices"><label>Time ' + inp("time", e.time, "e.g. 10:44", i, "numeric") + "</label></div>" +
        (d.live && !e.missed && accts.length > 1 ? '<div class="ot-row"><span class="label">Account</span><div class="bt-chips">' + accts.map(function(a){ var on = a.id === acctNow;
            return '<button type="button" class="bt-chip' + (on ? " on" : "") + '" aria-pressed="' + on + '" data-act="acct" data-e="' + i + '" data-v="' + escapeHtml(a.id) + '">' + escapeHtml(a.name) + "</button>"; }).join("") + "</div></div>" : "") +
        '<div class="ot-row"><span class="label">EMAs — which ones, and what they meant to you</span>' + note("clusterNote", e.clusterNote, "e.g. 5M 100, rejected from it before; or 15M 200 + 30M 100 + 1H 50 all at 3607 untouched", i, 2) + "</div>" +
        '<div class="ot-row"><span class="label">Trigger — what made you click</span>' + note("entryNote", e.entryNote, "e.g. wicked into the 5M 100 twice, then CISD + engulfing on the 5M", i, 2) + "</div>" +
        '<div class="ot-row"><span class="label">Positions <span class="hint">— prices from MT5: entry, lots, market or limit, where it closed, and the exit price (the grey price is the plan)</span></span>' +
          '<div class="et-legs">' + e.legs.map(legRow).join("") + "</div>" +
          '<div class="form-actions"><button type="button" class="ghost small" data-act="fill5" data-e="' + i + '">Same price for all 5</button></div>' +
          '<div class="et-quick"><span class="hint">Quick fill, worst position first — how many hit their TP (the rest get BE):</span><div class="bt-chips">' +
            quick.map(function(q){ return '<button type="button" class="bt-chip" data-act="quick" data-e="' + i + '" data-v="' + q + '">' + (q === 0 ? "None" : q) + "</button>"; }).join("") +
            '<button type="button" class="bt-chip" data-act="quick" data-e="' + i + '" data-v="clear">Clear results</button></div></div></div>' +
        '<div class="ot-prices"><label>SL ' + inp("sl", numVal(e.sl), e.dir ? "" : "pick Buy or Sell", i) + "</label>" +
          '<span class="hint">' + (e.slAuto ? "auto: " + cfg.slPips + " pips from the worst entry" : 'typed by hand · <button type="button" class="linklike" data-act="slauto" data-e="' + i + '">back to auto ' + cfg.slPips + " pips</button>") + "</span></div>" +
        '<div class="hint et-fixed">Management (fixed): TPs ' + cfg.ladder.map(function(v){ return "+" + v; }).join(" / ") + " pips, worst position first · break-even on the rest at TP1 (+" + cfg.ladder[0] + ") · runner trailed.</div>" +
        '<div class="ot-row"><span class="label">How it played out</span>' + note("resultNote", e.resultNote, "e.g. TP1–TP4 hit, runner trailed out at +100", i) + "</div>" +
        '<div class="ot-calc" data-calc="' + i + '">' + calcText(d, e, i) + "</div>" +
      "</div>";
    }
    function renderDay(){
      $("et-date").value = curDate;
      $("et-date-label").textContent = dayLabel(curDate);
      var wd = parseLocalDate(curDate).getDay(), off = wd === 0 || wd === 6;
      var d = find(curDate) || normalizeEmaDay({ date: curDate, live: curDate >= todayStr() });
      d.entries.forEach(emaFixDir);
      $("et-day").innerHTML = off ? '<div class="ot-closed">Weekend — no trading</div>' :
        '<div class="ot-card' + (d.live ? " ot-live-card" : "") + '">' +
          '<div class="ot-head"><div><strong>Pre-London 08:40 → New York open 16:30</strong></div>' +
            '<div class="bt-chips"><button type="button" class="bt-chip' + (!d.live ? " on" : "") + '" data-act="mode" data-v="bt">Backtest</button><button type="button" class="bt-chip' + (d.live ? " on" : "") + '" data-act="mode" data-v="live">Live</button></div></div>' +
          '<div class="ot-row"><span class="label">Bias</span><div class="bt-chips">' + chips("bias", ["Up", "Down", "None"], d.bias || (emaBias(d).dir === "Buy" ? "Up" : emaBias(d).dir === "Sell" ? "Down" : ""), undefined, ["Up — buys", "Down — sells", "No clear bias"]) + "</div>" +
            note("preNotes", d.preNotes, "The story: how the EMAs look, what Asia did, which side you want to trade", undefined, 2) + "</div>" +
          '<div class="ot-row"><span class="label">EMA levels I\'m watching <span class="hint">— and what they mean to you</span></span>' + note("levelsNotes", d.levelsNotes, "e.g. 3768 = 15M 200 + 30M 100 + 1H 50 (sell zone); 3741 = 5M 800 + 15M 200 (buy zone)", undefined, 2) + "</div>" +
          '<div class="et-sessions">' + sessionStatus(d) + '<span class="hint">One loss per session, then done for that session.</span></div>' +
          d.entries.map(function(e, i){ return entryBlock(d, e, i); }).join("") +
          '<div class="form-actions"><button type="button" class="ghost small" data-act="add">+ Trade</button><button type="button" class="ghost small" data-act="addmissed">+ Missed setup</button></div>' +
          '<div class="ot-row"><span class="label">Day notes / lessons</span>' + note("dayNotes", d.dayNotes, "Anything you noticed today — what worked, what to test next", undefined, 2) + "</div>" +
          '<div class="form-actions"><button type="button" class="primary small" data-act="save">Save</button><span class="ot-saved" id="et-saved">' + (find(curDate) ? "✓ Saved" : "") + "</span>" +
            (find(curDate) ? '<button type="button" class="ghost small danger" data-act="clear">' + (armed === "clear" ? "Tap again to clear this day" : "Clear day") + "</button>" : "") + "</div>" +
        "</div>";
    }
    function refreshCalc(){
      var d = find(curDate); if(!d) return;
      var ss = view.querySelector(".et-sessions"); if(ss) ss.innerHTML = sessionStatus(d) + '<span class="hint">One loss per session, then done for that session.</span>';
      d.entries.forEach(function(e, i){
        var el = view.querySelector('[data-calc="' + i + '"]'); if(el) el.innerHTML = calcText(d, e, i);
        var c = emaCalc(e);
        c.legPips.forEach(function(v, k){ var s = view.querySelector('[data-lp="' + i + "-" + k + '"]'); if(s) s.textContent = v === null ? "" : (v > 0 ? "+" : "") + v + " pips"; });
      });
    }

    // ----- stats -----
    function modeOk(d){ return !mode || (mode === "live") === !!d.live; }
    function rows(missed){
      var out = [];
      log().filter(modeOk).forEach(function(d){ d.entries.forEach(function(e){ if(!!e.missed === missed && done(e)) out.push({ d: d, e: e, c: emaCalc(e) }); }); });
      return out.sort(function(a, b){ return a.d.date < b.d.date ? -1 : a.d.date > b.d.date ? 1 : (a.e.time < b.e.time ? -1 : 1); });
    }
    function agg(list){
      var rs = list.map(function(x){ return x.c.r; }).filter(function(r){ return r !== null; });
      var w = rs.filter(function(r){ return r > 0; }).length, l = rs.filter(function(r){ return r < 0; }).length, be = rs.filter(function(r){ return r === 0; }).length;
      var ps = list.map(function(x){ return x.c.pips; }).filter(function(p){ return p !== null; });
      return { n: list.length, w: w, l: l, be: be, win: w + l ? w / (w + l) : null, avg: rs.length ? sum(rs) / rs.length : null, tot: rs.length ? sum(rs) : null, pips: ps.length ? sum(ps) : null };
    }
    function table(title, groups){
      return '<div class="bt-break"><h3>' + title + '</h3><table class="bt-table"><thead><tr><th></th><th>Trades</th><th>W · BE · L</th><th>Win rate</th><th>Avg R</th><th>Total R</th><th>Pips</th></tr></thead><tbody>' +
        groups.map(function(g){ var a = agg(g[1]); return "<tr><td>" + escapeHtml(g[0]) + "</td><td>" + a.n + "</td><td>" + a.w + " · " + a.be + " · " + a.l + "</td><td>" + (a.win === null ? "—" : Math.round(a.win * 100) + "%") +
          '</td><td class="' + rCls(a.avg) + '">' + fmtR(a.avg) + '</td><td class="' + rCls(a.tot) + '">' + fmtR(a.tot) + '</td><td class="' + rCls(a.pips) + '">' + (a.pips === null ? "—" : (a.pips > 0 ? "+" : "") + a.pips) + "</td></tr>"; }).join("") + "</tbody></table></div>";
    }
    // ----- live track record (always live trades only, whatever the filter) -----
    var ET_CHECKPOINT = 30;
    function emaTfCount(note){
      var m = String(note || "").toUpperCase().match(/\b(1M|3M|5M|15M|30M|1H|2H|4H|D1|1D|DAILY)\b/g) || [];
      var seen = {}; m.forEach(function(x){ seen[x === "1D" || x === "DAILY" ? "D1" : x] = 1; });
      return Object.keys(seen).length;
    }
    function emaLevelKind(e){
      var n = emaTfCount(e.clusterNote);
      return n >= 2 ? "Cluster (2+ timeframes)" : n === 1 ? "Single timeframe" : "Level not noted";
    }
    function emaLiveRows(){
      var out = [];
      log().filter(function(d){ return d.live; }).forEach(function(d){ d.entries.forEach(function(e){ if(!e.missed && done(e)) out.push({ d: d, e: e, c: emaCalc(e) }); }); });
      return out.sort(function(a, b){ return a.d.date < b.d.date ? -1 : a.d.date > b.d.date ? 1 : ((a.e.time || "") < (b.e.time || "") ? -1 : 1); });
    }
    function emaTrack(list){
      var rs = list.map(function(x){ return x.c.r; });
      var n = rs.length, avg = n ? sum(rs) / n : null, sd = null, t = null;
      if(n > 1){ var m = avg; sd = Math.sqrt(rs.reduce(function(s, r){ return s + (r - m) * (r - m); }, 0) / (n - 1)); t = sd > 0 ? avg / sd * Math.sqrt(n) : null; }
      var cum = 0, peak = 0, dd = 0, run = 0, worstRun = 0, curve = [0];
      rs.forEach(function(r){ cum += r; curve.push(cum); peak = Math.max(peak, cum); dd = Math.max(dd, peak - cum); if(r < 0){ run++; worstRun = Math.max(worstRun, run); } else if(r > 0) run = 0; });
      var usd = list.map(function(x){ return x.c.usd; }).filter(function(v){ return v !== null; });
      var w = rs.filter(function(r){ return r > 0; }).length, l = rs.filter(function(r){ return r < 0; }).length;
      return { n: n, avg: avg, sd: sd, t: t, tot: n ? cum : null, dd: dd, worstRun: worstRun, curve: curve, usd: usd.length ? sum(usd) : null, w: w, l: l, win: w + l ? w / (w + l) : null };
    }
    function emaCurveSvg(curve){
      if(curve.length < 2) return "";
      var W = 600, H = 150, pad = 8, lo = Math.min.apply(null, curve.concat([0])), hi = Math.max.apply(null, curve.concat([0]));
      if(hi - lo < 1){ hi += 0.5; lo -= 0.5; }
      var x = function(i){ return pad + i * (W - 2 * pad) / (curve.length - 1); }, y = function(v){ return H - pad - (v - lo) / (hi - lo) * (H - 2 * pad); };
      var pts = curve.map(function(v, i){ return x(i).toFixed(1) + "," + y(v).toFixed(1); }).join(" ");
      return '<div class="et-curve-head">Running total, in R, one step per live trade</div>' +
        '<svg class="et-curve" viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none" role="img" aria-label="Live EMA results, running total in R">' +
        '<line x1="0" x2="' + W + '" y1="' + y(0).toFixed(1) + '" y2="' + y(0).toFixed(1) + '" class="et-curve-zero" vector-effect="non-scaling-stroke"/>' +
        '<polyline points="' + pts + '" class="et-curve-line" vector-effect="non-scaling-stroke"/></svg>';
    }
    function renderLive(){
      var box = $("et-live"); if(!box) return;
      var list = emaLiveRows(), k = emaTrack(list), n = k.n;
      if(!n){ box.innerHTML = '<div class="hint">No finished live EMA trades yet. Mark a day as LIVE and fill in how each position closed.</div>'; return; }
      var pct = Math.min(100, Math.round(n / ET_CHECKPOINT * 100));
      var status = n < ET_CHECKPOINT ? "Building data: " + n + " of " + ET_CHECKPOINT + " live trades" :
        (k.avg > 0 && k.t !== null && k.t >= 1.5 ? "Checkpoint passed: can join a prop account at 0.5% risk" : "Checkpoint not passed: keep it at minimum size and keep logging");
      var tTxt = k.t === null ? "—" : k.t.toFixed(2);
      box.innerHTML =
        '<div class="et-check"><div class="et-check-bar"><span style="width:' + pct + '%"></span></div><div class="et-check-txt">' + escapeHtml(status) + "</div></div>" +
        '<div class="stats-grid field-gap">' +
          statCard("etLN", "Live trades", String(n), k.w + " W · " + (n - k.w - k.l) + " BE · " + k.l + " L") +
          statCard("etLAvg", "Avg R a trade", '<span class="' + rCls(k.avg) + '">' + fmtR(k.avg) + "</span>", "after the real fills") +
          statCard("etLTot", "Total", '<span class="' + rCls(k.tot) + '">' + fmtR(k.tot) + "</span>", k.usd === null ? "" : (k.usd < 0 ? "−$" : "+$") + Math.abs(k.usd).toFixed(2) + " before commission") +
          statCard("etLWin", "Win rate", k.win === null ? "—" : Math.round(k.win * 100) + "%", "break-evens left out") +
          statCard("etLT", "Proof so far (t)", tTxt, "2 = proven; needs about 30 trades to mean much") +
          statCard("etLDD", "Worst drawdown", k.dd ? "−" + k.dd.toFixed(2) + "R" : "0R", "longest losing run: " + k.worstRun) +
        "</div>" +
        '<div class="field-gap">' + emaCurveSvg(k.curve) + "</div>" +
        '<div class="bt-breakdowns field-gap">' +
          table("Live trades by EMA level (from your cluster note)", ["Cluster (2+ timeframes)", "Single timeframe", "Level not noted"].map(function(g){ return [g, list.filter(function(x){ return emaLevelKind(x.e) === g; })]; }).filter(function(g){ return g[1].length; })) +
          table("Live trades by direction", ["Buy", "Sell"].map(function(g){ return [g, list.filter(function(x){ return x.e.dir === g; })]; }).filter(function(g){ return g[1].length; })) +
        "</div>" +
        '<div class="bt-break field-gap"><h3>Every live trade, newest first</h3><table class="bt-table"><thead><tr><th>Date</th><th>Time</th><th>Trade</th><th>EMA level</th><th>R</th><th>$</th></tr></thead><tbody>' +
          list.slice().reverse().map(function(x){
            var dt = parseLocalDate(x.d.date);
            return "<tr><td>" + dt.getDate() + " " + MONTHS[dt.getMonth()] + "</td><td>" + escapeHtml(x.e.time || "—") + "</td><td>" + escapeHtml(x.e.dir) + "</td><td>" + escapeHtml((x.e.clusterNote || "—").slice(0, 40)) +
              '</td><td class="' + rCls(x.c.r) + '">' + fmtR(x.c.r) + '</td><td class="' + rCls(x.c.usd) + '">' + (x.c.usd === null ? "—" : (x.c.usd < 0 ? "−$" : "+$") + Math.abs(x.c.usd).toFixed(2)) + "</td></tr>";
          }).join("") + "</tbody></table></div>";
    }
    function renderStats(){
      renderLive();
      $("et-filter").innerHTML = [["", "Backtest + live"], ["bt", "Backtest"], ["live", "Live"]].map(function(m){
        return '<button type="button" class="bt-chip' + (mode === m[0] ? " on" : "") + '" data-m="' + m[0] + '">' + m[1] + "</button>"; }).join("");
      var t = rows(false), ms = rows(true), a = agg(t), nMiss = 0, days = log().filter(modeOk).filter(function(d){ return d.entries.some(used) || d.preNotes; }).length;
      log().filter(modeOk).forEach(function(d){ nMiss += d.entries.filter(function(e){ return e.missed && used(e); }).length; });
      var noFills = 0; log().filter(modeOk).forEach(function(d){ noFills += d.entries.filter(function(e){ return !e.missed && emaCalc(e).noFill; }).length; });
      var breaks = [], dayBreaks = []; log().filter(modeOk).forEach(function(d){ d.entries.forEach(function(e, i){ if(!e.missed && done(e)){ if(dayLimitBroken(d, i)) dayBreaks.push({ d: d, e: e, c: emaCalc(e) }); else if(lossBefore(d, i)) breaks.push({ d: d, e: e, c: emaCalc(e) }); } }); });
      var hitsDist = [0, 0, 0, 0, 0, 0]; t.forEach(function(x){ hitsDist[Math.min(5, x.c.hit)]++; });
      $("et-tiles").innerHTML =
        statCard("etDays", "Days logged", String(days)) +
        statCard("etN", "Trades", String(a.n), a.w + " W · " + a.be + " BE · " + a.l + " L") +
        statCard("etWin", "Win rate", a.win === null ? "—" : Math.round(a.win * 100) + "%", "BE left out") +
        statCard("etAvg", "Avg R", '<span class="' + rCls(a.avg) + '">' + fmtR(a.avg) + "</span>") +
        statCard("etTot", "Total R", '<span class="' + rCls(a.tot) + '">' + fmtR(a.tot) + "</span>", a.pips === null ? "" : (a.pips > 0 ? "+" : "") + a.pips + " pips") +
        statCard("etHits", "TPs reached", a.n ? hitsDist.map(function(v, k){ return v ? v + "× " + (k === 0 ? "none" : k + " TP" + (k === 1 ? "" : "s")) : ""; }).filter(Boolean).join(" · ") : "—", "trades by how many positions hit a TP") +
        statCard("etMiss", "Missed setups", String(nMiss), ms.length ? ms.length + " with a result: " + fmtR(agg(ms).tot) : "") +
        statCard("etNofill", "Limits not filled", String(noFills), "no trade — not in the stats") +
        statCard("etBreak", "Same session after a loss", String(breaks.length), breaks.length ? "their result: " + fmtR(agg(breaks).tot) : "one loss per session kept") +
        statCard("etDayBreak", "Trades after 2 losses in a day", String(dayBreaks.length), dayBreaks.length ? "rule breaks: " + fmtR(agg(dayBreaks).tot) : "2 losses a day = done, kept");
      function by(f, keys){ return keys.map(function(k){ return [k, t.filter(function(x){ return f(x) === k; })]; }).filter(function(g){ return g[1].length; }); }
      var biasKey = function(x){ var b = emaBias(x.d); if(!b.grade || !x.e.dir) return "Bias not set"; if(!b.dir) return "Mixed day (C)"; return b.dir === x.e.dir ? "With the bias (" + b.grade + ")" : "Against the bias"; };
      $("et-breakdowns").innerHTML = t.length ? table("By session", by(function(x){ return emaSessionName(emaSession(x.e.time)) || "No time"; }, ["Asia", "London", "New York", "No time"])) +
        table("By direction", by(function(x){ return x.e.dir || "Not set"; }, ["Buy", "Sell", "Not set"])) +
        table("By entry type", by(function(x){ return x.e.orderType || "Not set"; }, ["Market", "Limits", "Not set"])) +
        table("With / against the day's EMA bias", by(biasKey, ["With the bias (A)", "With the bias (B)", "Mixed day (C)", "Against the bias", "Bias not set"])) : '<div class="hint">No finished trades yet — pick how many positions hit their TP and it shows up here.</div>';
      $("et-days").innerHTML = log().filter(function(d){ return d.entries.some(used) || d.preNotes || d.levelsNotes; }).sort(function(x, y){ return x.date < y.date ? 1 : -1; }).map(function(d){
        var tk = d.entries.filter(function(e){ return !e.missed && done(e); }), rs = tk.map(function(e){ return emaCalc(e).r; }).filter(function(r){ return r !== null; });
        var tot = rs.length ? sum(rs) : null, nm = d.entries.filter(function(e){ return e.missed; }).length;
        return '<button type="button" class="rv-li" data-date="' + d.date + '"><span>' + dayLabel(d.date) + (d.live ? ' · <span class="ot-live">LIVE</span>' : "") + "</span><span>" +
          tk.length + " trade" + (tk.length === 1 ? "" : "s") + (nm ? " · " + nm + " missed" : "") + (tot !== null ? ' · <strong class="' + rCls(tot) + '">' + fmtR(tot) + "</strong>" : "") + "</span></button>";
      }).join("") || '<div class="hint">No days logged yet.</div>';
      if(document.activeElement !== $("et-notes")) $("et-notes").value = settings.emaNotes || "";
      var cfg = emaCfg();
      if(document.activeElement !== $("et-ladder")) $("et-ladder").value = cfg.ladder.join(", ");
      if(document.activeElement !== $("et-slpips")) $("et-slpips").value = cfg.slPips;
    }
    var statsTimer = null;
    function statsSoon(){ clearTimeout(statsTimer); statsTimer = setTimeout(renderStats, 500); }

    // ----- events -----
    function entryAt(d, i){ while(d.entries.length <= i) d.entries.push(normalizeEmaEntry({})); return d.entries[i]; }
    $("et-day").addEventListener("click", function(ev){
      var btn = ev.target.closest("button"); if(!btn) return;
      var act = btn.dataset.act, g = btn.dataset.g;
      if(act !== "del" && act !== "clear") armed = "";
      if(g){
        var d = rec(), v = btn.dataset.v;
        if(btn.dataset.e !== undefined){
          var e = entryAt(d, +btn.dataset.e);
          if(g === "hits"){ v = +v; e.hits = e.hits === v ? null : v; }
          else e[g] = e[g] === v ? "" : v;
          if(g === "dir") emaAutoSl(e);
        }
        else d[g] = d[g] === v ? "" : v;
        touch(d); renderDay(); renderStats(); return;
      }
      if(act === "mode"){ var d1 = rec(); d1.live = btn.dataset.v === "live"; touch(d1); renderDay(); renderStats(); return; }
      if(act === "add" || act === "addmissed"){ var d2 = rec(); d2.entries.push(normalizeEmaEntry({ missed: act === "addmissed" })); touch(d2); renderDay(); return; }
      if(act === "slauto"){ var dsa = rec(), esa = entryAt(dsa, +btn.dataset.e); esa.slAuto = true; emaAutoSl(esa); touch(dsa); renderDay(); renderStats(); return; }
      if(act === "taken" || act === "missed"){ var d3 = rec(); entryAt(d3, +btn.dataset.e).missed = act === "missed"; touch(d3); renderDay(); renderStats(); return; }
      if(act === "save"){ saveNow(); return; }
      if(act === "lo"){
        var dl = rec(), el = entryAt(dl, +btn.dataset.e), kl = +btn.dataset.leg;
        el.legOut[kl] = el.legOut[kl] === btn.dataset.v ? "" : btn.dataset.v;
        touch(dl); renderDay(); renderStats(); return;
      }
      if(act === "quick"){
        var dq = rec(), eq = entryAt(dq, +btn.dataset.e);
        if(btn.dataset.v === "clear"){ for(var z = 0; z < ET_MAX_LEGS; z++){ if(eq.legOut[z] !== "NF"){ eq.legOut[z] = ""; eq.legExit[z] = null; } } }
        else {
          if(!eq.dir){ var qEl = view.querySelector('[data-calc="' + btn.dataset.e + '"]'); if(qEl) qEl.innerHTML = '<div class="warn">Pick Buy or Sell first.</div>'; return; }
          var lad = emaCfg().ladder, dq2 = eq.dir === "Sell" ? -1 : 1, nHit = +btn.dataset.v;
          var ord = []; eq.legs.forEach(function(v, k){ if(v !== null && eq.legOut[k] !== "NF") ord.push(k); });
          ord.sort(function(a, b){ return (eq.legs[b] - eq.legs[a]) * dq2; });
          ord.forEach(function(k, pos){ eq.legOut[k] = pos < nHit ? "TP" + Math.min(pos + 1, 5) : "BE"; });
        }
        touch(dq); renderDay(); renderStats(); return;
      }
      if(act === "fill5"){
        var d7 = rec(), e7 = entryAt(d7, +btn.dataset.e), first = emaLegs(e7)[0];
        if(first === undefined) return;
        for(var k = 0; k < ET_MAX_LEGS; k++) e7.legs[k] = first;
        emaAutoSl(e7); touch(d7); renderDay(); renderStats(); return;
      }
      if(act === "slp"){
        var d4 = rec(), e4 = entryAt(d4, +btn.dataset.e), c4 = emaCalc(e4);
        if(!e4.dir || c4.worst === null){ var cEl = view.querySelector('[data-calc="' + btn.dataset.e + '"]'); if(cEl) cEl.innerHTML = '<div class="warn">Pick Buy or Sell and type at least one entry price first.</div>'; return; }
        e4.sl = Math.round((c4.worst + (e4.dir === "Buy" ? -1 : 1) * (+btn.dataset.p) * FALLBACK_PIP_SIZE) * 100) / 100; touch(d4); renderDay(); renderStats(); return;
      }
      if(act === "lf"){
        var dfl = rec(), efl = entryAt(dfl, +btn.dataset.e), kf = +btn.dataset.leg, vf = btn.dataset.v;
        if(vf === "NF"){ efl.legOut[kf] = efl.legOut[kf] === "NF" ? "" : "NF"; if(efl.legOut[kf] === "NF") efl.legExit[kf] = null; }
        else { efl.legFill[kf] = efl.legFill[kf] === vf ? "" : vf; if(efl.legOut[kf] === "NF") efl.legOut[kf] = ""; }
        // the trade's entry type follows the positions: any limit = Limits, all market = Market
        var fl = []; efl.legs.forEach(function(v, z){ if(v !== null && efl.legOut[z] !== "NF" && efl.legFill[z]) fl.push(efl.legFill[z]); });
        emaAutoSl(efl);
        if(fl.indexOf("L") >= 0 || efl.legs.some(function(v, z){ return v !== null && efl.legOut[z] === "NF"; })) efl.orderType = "Limits"; else if(fl.length) efl.orderType = "Market";
        touch(dfl); renderDay(); renderStats(); return;
      }
      if(act === "acct"){ var da = rec(), ea = entryAt(da, +btn.dataset.e); ea.account = btn.dataset.v; touch(da); renderDay(); return; }
      if(act === "send"){
        var d5 = find(curDate), e5 = d5 && d5.entries[+btn.dataset.e]; if(!e5) return;
        if(e5.sl === null){ var sEl = view.querySelector('[data-calc="' + btn.dataset.e + '"]'); if(sEl) sEl.innerHTML = '<div class="warn">Type the SL first.</div>'; return; }
        var nSent = sendEmaToTradeLog(d5, e5); touch(d5); renderDay();
        var okEl = view.querySelector('[data-calc="' + btn.dataset.e + '"]'); if(okEl) okEl.insertAdjacentHTML("afterbegin", '<div class="sy-sent">✓ ' + nSent + " position" + (nSent === 1 ? "" : "s") + " in the Trade Log as Own Trade</div>");
        return;
      }
      if(act === "del"){
        var key = "del|" + btn.dataset.e;
        if(armed !== key){ armed = key; renderDay(); return; }
        armed = ""; var d6 = rec(); d6.entries.splice(+btn.dataset.e, 1); touch(d6); renderDay(); renderStats(); return;
      }
      if(act === "clear"){
        if(armed !== "clear"){ armed = "clear"; renderDay(); return; }
        armed = ""; settings.emaLog = log().filter(function(x){ return x.date !== curDate; }); saveSettings(); renderDay(); renderStats(); return;
      }
    });
    var NUMS = { sl: 1, exit: 1, maxFor: 1, maxAgainst: 1, leg: 1, lx: 1, ll: 1 };
    $("et-day").addEventListener("input", function(ev){
      var tg = ev.target, k = tg.dataset.k; if(!k) return;
      if(EMA_ORDER_KEYS[k]){ var dd = rec(); emaOrderApply(dd, k, tg.value, $("et-day"), etBiasHtml); touch(dd); statsSoon(); return; }
      var d = rec(), val = NUMS[k] ? num(tg.value.replace(",", ".")) : tg.value;
      if(tg.dataset.e !== undefined){
        var e = entryAt(d, +tg.dataset.e);
        if(k === "leg"){ e.legs[+tg.dataset.leg] = val; if(e.slAuto){ emaAutoSl(e); var slIn = $("et-day").querySelector('input[data-k="sl"][data-e="' + tg.dataset.e + '"]'); if(slIn && document.activeElement !== slIn) slIn.value = e.sl === null ? "" : String(e.sl); } }
        else if(k === "sl"){ e.sl = val; e.slAuto = false; }
        else if(k === "lx") e.legExit[+tg.dataset.leg] = val;
        else if(k === "ll") e.legLots[+tg.dataset.leg] = val !== null && val > 0 ? val : null;
        else e[k] = k === "time" ? str(val).slice(0, 5) : val;
      }
      else d[k] = val;
      touch(d); refreshCalc(); statsSoon();
    });
    $("et-day").addEventListener("change", function(ev){
      var tg = ev.target;
      if(tg.dataset.k !== "time") return;
      var d = find(curDate), e = d && d.entries[+tg.dataset.e]; if(!e) return;
      var m = /^(\d{1,2}):?(\d{2})$/.exec(tg.value.trim());
      if(m && +m[1] < 24 && +m[2] < 60){ var tidy = (m[1].length < 2 ? "0" : "") + m[1] + ":" + m[2]; if(tidy !== e.time){ e.time = tidy; tg.value = tidy; touch(d); refreshCalc(); statsSoon(); } }
    });
    function go(date){ curDate = date; armed = ""; renderDay(); }
    $("et-prev").addEventListener("click", function(){ go(shift(curDate, -1)); });
    $("et-next").addEventListener("click", function(){ go(shift(curDate, 1)); });
    $("et-date").addEventListener("change", function(){ if(this.value) go(this.value); });
    $("et-today").addEventListener("click", function(){ go(todayStr()); });
    $("et-days").addEventListener("click", function(ev){ var b = ev.target.closest("[data-date]"); if(b){ go(b.dataset.date); window.scrollTo({ top: 0, behavior: "smooth" }); } });
    $("et-filter").addEventListener("click", function(ev){ var b = ev.target.closest("[data-m]"); if(!b) return; mode = b.dataset.m; renderStats(); });
    $("et-notes").addEventListener("input", function(){ settings.emaNotes = this.value.slice(0, 20000); saveSettings(); });
    function saveCfg(){
      var lad = $("et-ladder").value.split(/[^0-9.]+/).map(Number).filter(function(v){ return v > 0; });
      settings.emaCfg = normalizeEmaCfg({ ladder: lad, slPips: $("et-slpips").value });
      saveSettings(); renderDay(); statsSoon();
    }
    $("et-ladder").addEventListener("change", saveCfg);
    $("et-slpips").addEventListener("change", saveCfg);

    // ----- CSV: one row per trade or missed setup -----
    $("et-csv").addEventListener("click", function(){
      var head = ["Date", "Day", "Backtest or live", "Taken or missed", "Session", "Bias", "Story", "EMA levels watched", "Direction", "Time", "Entry type",
        "Positions", "Entry 1", "Entry 2", "Entry 3", "Entry 4", "Entry 5", "Average entry", "SL", "SL pips (worst entry)", "TP ladder", "R if all TPs hit",
        "Result 1", "Result 2", "Result 3", "Result 4", "Result 5", "Positions that hit TP", "Pips", "R",
        "EMAs (what they meant)", "Trigger", "How it played out", "Why missed", "Day notes"];
      var out = [head];
      log().slice().sort(function(a, b){ return a.date < b.date ? -1 : 1; }).forEach(function(d){
        var day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][parseLocalDate(d.date).getDay()], b = emaBias(d);
        d.entries.filter(used).forEach(function(e){
          emaFixDir(e);
          var c = emaCalc(e);
          out.push([d.date, day, d.live ? "Live" : "Backtest", e.missed ? "Missed" : "Taken", emaSession(e.time), b.dir === "Buy" ? "Up" : b.dir === "Sell" ? "Down" : b.grade ? "None" : "", d.preNotes, d.levelsNotes, e.dir, e.time, e.orderType,
            c.noFill ? "Not filled" : c.n].concat(e.legs, [c.avg, e.sl, c.slPips, c.tps.join(" / "), c.plannedR],
            e.legOut.map(function(o, k){ return /^TP[1-5]$/.test(o) ? o : /^\d+$/.test(o) ? "TP +" + o : o === "BE" ? "Net BE" : o === "SL" ? "SL" : o === "TS" ? "Trail SL" : o === "R" ? "Open" : o === "X" ? "Exit " + (e.legExit[k] === null ? "?" : e.legExit[k]) : o === "NF" ? "Not filled" : ""; }),
            [c.hit, c.pips, c.r, e.clusterNote, e.entryNote, e.resultNote, e.missedWhy, d.dayNotes]));
        });
      });
      var csv = out.map(function(r){ return r.map(function(v){ v = v === null || v === undefined ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(","); }).join("\n");
      var url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      var a = document.createElement("a"); a.href = url; a.download = "ema-tester-" + todayStr() + ".csv";
      document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
    });

    renderers.ema = function(){
      if(!curDate){ var d = new Date(); while(d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1); curDate = fmtDateLocal(d); }
      renderDay(); renderStats();
    };
  })();

  // ---------- Systems tab (19 Dec 2026) ----------
  // Forward test of the four coded gold systems. One record per trade in settings.sysLog.
  var SY_SYSTEMS = [
    { key: "MF", name: "Gold Midday Fade", orb: 15, offset: -165, kind: "fade", tested: { avg: 0.176, win: 73.6, perYear: 52 },
      what: "15-minute box at 06:45 New York (12:45 SAST in US summer, 13:45 SAST in US winter), added 21 Dec 2026. Up-bias: buy a close below the box. Down-bias: sell a close above it." },
    { key: "G30", name: "Gold 30", orb: 30, offset: 0, kind: "with", tested: { avg: 0.217, win: 73.1, perYear: 35 },
      what: "30-minute ORB at the New York open. Trade the break in the bias direction." },
    { key: "LF", name: "Gold Late Fade", orb: 15, offset: 60, kind: "fade", tested: { avg: 0.104, win: 68.9, perYear: 25 },
      what: "15-minute ORB one hour after the open. Up-bias: buy a close below the ORB. Down-bias: sell a close above it." },
    { key: "EF", name: "Gold Evening Fade", orb: 15, offset: 120, kind: "fade", tested: { avg: 0.202, win: 77.6, perYear: 26 },
      what: "Same as Late Fade, on a 15-minute ORB two hours after the open." }
  ];
  var SY_TESTED_ALL = { avg: 0.178, win: 73.4, perYear: 139 };   // all four together, one trade at risk, 2-SL stop, 2020–Dec 2026
  // Per-system figures above are from the same four-together run (21 Dec 2026 recheck: a trade only frees the next one once TP1 has really hit; gap fills on stops).
  var SY_MODES = ["Backtest", "Forward test", "Live"];
  var SY_RESULTS = [["Straight SL", -1], ["TP1 then BE", 0.1], ["TP2 then BE", 0.3], ["TP3 then BE", 0.6],
    ["TP4, runner out at +100", 1.2], ["TP4, runner out at +150", 1.3], ["TP4, runner out at +200", 1.4], ["TP5 (+500)", 2], ["Closed early", null], ["Still running", null]];   // still running = not counted until it's finished
  function syResultNames(){ return SY_RESULTS.map(function(r){ return r[0]; }); }
  function normalizeSysEntry(e){
    e = e && typeof e === "object" ? e : {};
    var pick = function(list, v){ return list.indexOf(v) >= 0 ? v : ""; };
    var tm = /^(\d{2}):(\d{2})$/.exec(str(e.candle));
    return { id: str(e.id) || makeId(), date: /^\d{4}-\d{2}-\d{2}$/.test(str(e.date)) ? e.date : todayStr(),
      system: pick(SY_SYSTEMS.map(function(x){ return x.name; }), e.system), mode: pick(SY_MODES, e.mode) || "Backtest",
      bias: pick(["Up", "Down"], e.bias), aligned: e.aligned === true, orbHigh: num(e.orbHigh), orbLow: num(e.orbLow),
      candle: tm ? e.candle : "", entry: num(e.entry), result: pick(syResultNames(), e.result), earlyR: num(e.earlyR),
      skipped: e.skipped === true, rulesOk: e.rulesOk === true, notes: str(e.notes).slice(0, 4000),
      // Live trades: the 5 real positions from MT5 (lots, exit price, how each closed) and the Trade Log legs they were sent to
      positions: (Array.isArray(e.positions) ? e.positions : []).slice(0, 5).map(function(p){ p = p || {};
        return { entry: num(p.entry), entryAuto: p.entryAuto !== false && num(p.entry) === null ? true : p.entryAuto === true,
                 lots: num(p.lots), exit: num(p.exit), how: SY_HOW.indexOf(p.how) >= 0 ? p.how : "", auto: p.auto === true }; }),
      logIds: (Array.isArray(e.logIds) ? e.logIds : []).slice(0, 5).map(str), account: str(e.account),
      botGid: str(e.botGid).slice(0, 40),   // the gold bot's trade id when the entry came from GoldSystems_trades.csv
      createdAt: Number(e.createdAt) || Date.now(), updatedAt: Number(e.updatedAt) || 0 };
  }
  var SY_HOW = ["TP1", "TP2", "TP3", "TP4", "TP5", "BE", "SL", "Trail SL", "Force Close", "Running"];   // Running = position still open
  var SY_TPS = [50, 100, 150, 200, 500];
  function syPx(v){ return Math.round(v * 100) / 100; }
  // The basket of 5 fills, the way Phillip runs it live:
  //  - worst fill gets TP1, next worst TP2 ... best fill is the runner (TP5); each TP measured from that position's own entry
  //  - one SL for the whole group: 100 pips from the WORST fill (better fills risk a few cents less)
  //  - after TP1 the other 4 share one basket BE = their average entry (by lots); it doesn't move until the runner trails
  // A position with no fill typed uses the trade's entry.
  function syFill(e){
    while(e.positions.length < 5) e.positions.push({ entry: null, entryAuto: false, lots: null, exit: null, how: "", auto: false });
    e.positions.forEach(function(p){ if(p.lots === null) p.lots = 0.01; });
  }
  function syEntryOf(e, p){ return p.entry !== null ? p.entry : e.entry; }
  function syGroup(e){
    var dir = syDir(e); if(!dir || !e.positions || e.positions.length < 5) return null;
    var s = dir === "Buy" ? 1 : -1, en = e.positions.map(function(p){ return syEntryOf(e, p); });
    for(var i = 0; i < 5; i++) if(en[i] === null) return null;
    // worst first: a buy filled higher is worse, a sell filled lower is worse
    var order = [0, 1, 2, 3, 4].sort(function(a, b){ return s * (en[b] - en[a]) || a - b; });
    var rank = []; order.forEach(function(idx, k){ rank[idx] = k; });
    var sl = syPx(en[order[0]] - s * 10), bl = 0, be = 0;
    order.slice(1).forEach(function(idx){ var l = e.positions[idx].lots > 0 ? e.positions[idx].lots : 0.01; be += en[idx] * l; bl += l; });
    be = syPx(be / bl);
    return { dir: dir, s: s, en: en, rank: rank, sl: sl, be: be, tp: en.map(function(v, idx){ return syPx(v + s * SY_TPS[rank[idx]] * 0.1); }) };
  }
  var SY_RUN = { "TP4, runner out at +100": 100, "TP4, runner out at +150": 150, "TP4, runner out at +200": 200 };
  // The planned price for how a position closed (used only as a hint / until the real close is typed).
  function syPlanPrice(e, g, i, how){
    if(!g || !how) return null;
    var tk = /^TP([1-5])$/.exec(how);
    if(tk) return syPx(g.en[i] + g.s * SY_TPS[+tk[1] - 1] * 0.1);   // any TP the person picks, from this position's own entry
    if(how === "BE") return g.be;
    if(how === "SL") return g.sl;
    if(how === "Trail SL") return syPx(g.en[i] + g.s * (SY_RUN[e.result] || 100) * 0.1);
    return null;
  }
  // How each position closed for a result (worst fill first): tapping a result sets these, never the prices.
  function syPlanHows(e){
    var g = syGroup(e); if(!g) return null;
    var tp = function(i){ return "TP" + (g.rank[i] + 1); };
    var n = { "TP1 then BE": 1, "TP2 then BE": 2, "TP3 then BE": 3 }[e.result];
    if(e.result === "Straight SL") return [0, 1, 2, 3, 4].map(function(){ return "SL"; });
    if(n) return [0, 1, 2, 3, 4].map(function(i){ return g.rank[i] < n ? tp(i) : "BE"; });
    if(SY_RUN[e.result]) return [0, 1, 2, 3, 4].map(function(i){ return g.rank[i] < 4 ? tp(i) : "Trail SL"; });
    if(e.result === "TP5 (+500)") return [0, 1, 2, 3, 4].map(tp);
    return null;
  }
  // Exit used for a position: the typed close, else the planned price of how it closed (flagged as plan).
  function syExitOf(e, g, i){
    var p = e.positions[i];
    if(p.exit !== null) return { px: p.exit, plan: false };
    var px = syPlanPrice(e, g, i, p.how);
    return px === null ? null : { px: px, plan: true };
  }
  // Real result of a live trade from its 5 positions: $ and R before commission.
  // R = $ result / $ at risk to the group SL (1 lot = $10 a pip).
  function syActual(e){
    var g = syGroup(e); if(!g) return null;
    var usd = 0, lots = 0, risk = 0, plan = 0, open = 0;
    for(var i = 0; i < 5; i++){
      var p = e.positions[i];
      if(p.how === "Running" && p.lots > 0){ open++; risk += Math.abs(g.en[i] - g.sl) * p.lots * 100; lots += p.lots; continue; }   // still open: nothing banked yet
      var x = syExitOf(e, g, i);
      if(!x || !(p.lots > 0)) return null;
      if(x.plan) plan++;
      usd += (x.px - g.en[i]) * g.s * p.lots * 100; risk += Math.abs(g.en[i] - g.sl) * p.lots * 100; lots += p.lots;
    }
    return { usd: Math.round(usd * 100) / 100, r: risk > 0 ? usd / risk : 0, lots: Math.round(lots * 100) / 100, risk: Math.round(risk * 100) / 100, plan: plan, open: open };
  }
  function normalizeSysDay(d){
    d = d && typeof d === "object" ? d : {};
    var checks = {};
    SY_SYSTEMS.forEach(function(sys){
      var c = (d.checks && d.checks[sys.key]) || {};
      var bias = ["Up", "Down", "No bias"].indexOf(c.bias) >= 0 ? c.bias : "";
      checks[sys.key] = { bias: bias, off: (Array.isArray(c.off) ? c.off : []).filter(function(t){ return ["15M", "30M", "1H", "4H"].indexOf(t) >= 0; }),
        outcome: ["No bias", "No trigger", "Skipped (in a trade)", "Traded"].indexOf(c.outcome) >= 0 ? c.outcome : (bias === "No bias" ? "No bias" : "") };
    });
    return { date: /^\d{4}-\d{2}-\d{2}$/.test(str(d.date)) ? d.date : todayStr(), mode: ["Backtest", "Forward test", "Live"].indexOf(d.mode) >= 0 ? d.mode : "Backtest",
      checks: checks, notes: str(d.notes).slice(0, 4000), updatedAt: Number(d.updatedAt) || 0 };
  }
  function normalizeSysDays(v){ var seen = {}; return (Array.isArray(v) ? v : []).slice(0, 5000).map(normalizeSysDay).filter(function(d){ if(seen[d.date]) return false; seen[d.date] = 1; return true; }); }
  function normalizeSysLog(v){ return (Array.isArray(v) ? v : []).slice(0, 5000).map(normalizeSysEntry); }
  // US summer time (New York): second Sunday in March to the first Sunday in November.
  function syUsSummer(date){
    var d = parseLocalDate(date), y = d.getFullYear();
    var nth = function(month, n){ var x = new Date(y, month, 1); x.setDate(1 + (7 - x.getDay()) % 7 + 7 * (n - 1)); return x; };
    return d >= nth(2, 2) && d < nth(10, 1);
  }
  function syHm(min){ min = ((min % 1440) + 1440) % 1440; return (min < 600 ? "0" : "") + Math.floor(min / 60) + ":" + (min % 60 < 10 ? "0" : "") + (min % 60); }
  function syTimes(sys, date){
    var open = (syUsSummer(date) ? 15 * 60 + 30 : 16 * 60 + 30) + sys.offset;
    return { start: syHm(open), end: syHm(open + sys.orb), first: syHm(open + sys.orb), last: syHm(open + 175), startMin: open };
  }
  function syTimesHint(sys, date){
    if(!sys) return "";
    var t = syTimes(sys, date);
    return "ORB " + t.start + "–" + t.end + " · bias check at " + t.start + " · trigger candles " + t.first + " to " + t.last;
  }
  function sySys(name){ return SY_SYSTEMS.filter(function(x){ return x.name === name; })[0] || null; }
  function syDir(e){ return e.bias === "Up" ? "Buy" : e.bias === "Down" ? "Sell" : ""; }
  function syRunning(e){ return e.result === "Still running" || (e.positions || []).some(function(p){ return p.how === "Running"; }); }
  function syR(e){
    if(syRunning(e)) return null;                       // not finished: kept out of every stat until it is
    if(e.mode === "Live"){ var a = syActual(e); if(a) return Math.round(a.r * 1000) / 1000; }
    var r = SY_RESULTS.filter(function(x){ return x[0] === e.result; })[0];
    if(!r) return null;
    return r[1] === null ? e.earlyR : r[1];
  }
  // What the entered numbers say about the rules: warnings, not blocks.
  function syChecks(e){
    var out = [], sys = sySys(e.system);
    if(!sys) return out;
    var t = syTimes(sys, e.date);
    if(e.candle){
      var m = +e.candle.slice(0, 2) * 60 + +e.candle.slice(3);
      if(m < t.startMin + sys.orb || m > t.startMin + 175) out.push("Trigger candle " + e.candle + " is outside the window (" + t.first + " to " + t.last + " on this date).");
      else if(m % 5) out.push("Trigger candles are 5M candles: the label should end in 0 or 5.");
    }
    if(e.bias && e.entry !== null && e.orbHigh !== null && e.orbLow !== null){
      if(e.orbHigh <= e.orbLow) out.push("ORB high should be above the ORB low.");
      else {
        var buy = e.bias === "Up";
        var ok = sys.kind === "with" ? (buy ? e.entry > e.orbHigh : e.entry < e.orbLow) : (buy ? e.entry < e.orbLow : e.entry > e.orbHigh);
        if(!ok) out.push(sys.kind === "with" ? (buy ? "Gold 30 buys a close ABOVE the ORB high." : "Gold 30 sells a close BELOW the ORB low.")
          : (buy ? sys.name + " buys a close BELOW the ORB low (against the up-bias)." : sys.name + " sells a close ABOVE the ORB high (against the down-bias)."));
      }
    }
    if(e.bias && !e.aligned) out.push("Tick that all four timeframes lined up — if they didn't, there's no trade.");
    return out;
  }
  function syStats(list){
    var rs = list.map(syR).filter(function(r){ return r !== null; });
    var n = rs.length, tot = 0, peak = 0, dd = 0, run = 0, worst = 0, win = 0, sl = 0;
    rs.forEach(function(r){ tot += r; peak = Math.max(peak, tot); dd = Math.max(dd, peak - tot); if(r > 0.05){ win++; run = 0; } else if(r < -0.5){ sl++; run++; worst = Math.max(worst, run); } });
    var ok = list.filter(function(e){ return e.rulesOk; }).length;
    return { n: n, tot: tot, avg: n ? tot / n : null, win: n ? 100 * win / n : null, sl: n ? 100 * sl / n : null, dd: dd, streak: worst, rules: list.length ? 100 * ok / list.length : null };
  }

  // ---- Systems health check ----
  // Early warnings that the 2020-26 gold market (where the 4 systems were proven) is changing. Each line compares the
  // recent trades with what the coded test saw: 2020-26 (good years) vs 2013-19 (when the same rules made nothing).
  // Status: ok / warn / bad / wait (not enough trades yet). Verdict: Continue / Caution / Pause.
  var SY_TP3 = ["TP3 then BE", "TP4, runner out at +100", "TP4, runner out at +150", "TP4, runner out at +200", "TP5 (+500)"];
  function syHealth(list, today){
    var tr = list.filter(function(e){ return !e.skipped && sySys(e.system) && syR(e) !== null; })
      .sort(function(a, b){ return (a.date + (a.candle || "")) < (b.date + (b.candle || "")) ? -1 : 1; });
    var rs = tr.map(syR), n = rs.length;
    var last = function(k){ return tr.slice(-k); }, mean = function(a){ return a.length ? a.reduce(function(x, y){ return x + y; }, 0) / a.length : null; };
    // equity: drawdown now, trades since the last high, SL streak now
    var eq = 0, peak = 0, since = 0, run = 0, maxRun = 0;
    rs.forEach(function(r){ eq += r; if(eq >= peak - 1e-9){ peak = eq; since = 0; } else since++; if(r < -0.5){ run++; maxRun = Math.max(maxRun, run); } else if(r > 0.05) run = 0; });
    var ddNow = peak - eq;
    var l100 = rs.slice(-100), l50 = last(50);
    var tp1 = l50.filter(function(e){ var r = syR(e); return e.result ? e.result !== "Straight SL" && !(e.result === "Closed early" && r <= 0) : r > 0.05; }).length;
    var sl = l50.filter(function(e){ return syR(e) < -0.5; }).length;
    var tp3 = l50.filter(function(e){ return SY_TP3.indexOf(e.result) >= 0 || (syR(e) >= 0.55 && !e.result); }).length;
    // setups a month: the last 3 full calendar months that have any logged day
    var ym = (today || "").slice(0, 7), months = {};
    tr.forEach(function(e){ var m = e.date.slice(0, 7); if(m < ym) months[m] = (months[m] || 0) + 1; });
    var mk = Object.keys(months).sort().slice(-3), perMonth = mk.length ? mk.reduce(function(a, m){ return a + months[m]; }, 0) / mk.length : null;
    function grade(v, okF, badF, minN, haveN){ if(v === null || haveN < minN) return "wait"; return okF(v) ? "ok" : badF(v) ? "bad" : "warn"; }
    var pct = function(k, of){ return of ? 100 * k / of : null; };
    var lines = [
      { key: "avg100", name: "Avg R, last 100 trades", val: mean(l100), fmt: "r", good: "never below +0.03R", bad: "fell to −0.14R",
        st: grade(mean(l100), function(v){ return v >= 0.05; }, function(v){ return v < 0; }, 30, n), need: 30,
        note: n < 100 ? "over the " + n + " trades so far" : "" },
      { key: "dd", name: "Drawdown now", val: n ? ddNow : null, fmt: "R", good: "max 8.4R", bad: "up to 17.2R",
        st: grade(n ? ddNow : null, function(v){ return v < 6; }, function(v){ return v > 10; }, 1, n), need: 1 },
      { key: "streak", name: "SLs in a row (now · worst)", val: n ? run : null, val2: maxRun, fmt: "n", good: "max 3", bad: "up to 6",
        st: grade(n ? Math.max(run, maxRun) : null, function(v){ return v <= 2; }, function(v){ return v >= 5; }, 1, n), need: 1 },
      { key: "since", name: "Trades since the last equity high", val: n ? since : null, fmt: "n", good: "max 82", bad: "up to 393",
        st: grade(n ? since : null, function(v){ return v < 80; }, function(v){ return v > 120; }, 1, n), need: 1 },
      { key: "tp1", name: "TP1 hit, last 50 trades", val: pct(tp1, l50.length), fmt: "%", good: "69–78%", bad: "61–68%",
        st: grade(pct(tp1, l50.length), function(v){ return v >= 69; }, function(v){ return v < 65; }, 30, n), need: 30 },
      { key: "sl", name: "Full SL, last 50 trades", val: pct(sl, l50.length), fmt: "%", good: "22–31%", bad: "30–39%",
        st: grade(pct(sl, l50.length), function(v){ return v <= 31; }, function(v){ return v > 35; }, 30, n), need: 30 },
      { key: "tp3", name: "Reached TP3 or further, last 50", val: pct(tp3, l50.length), fmt: "%", good: "25–39%", bad: "19–31%",
        st: grade(pct(tp3, l50.length), function(v){ return v >= 28; }, function(v){ return v < 22; }, 30, n), need: 30 },
      { key: "month", name: "Trades a month (last 3 full months)", val: perMonth, fmt: "m", good: "median 10", bad: "median 6",
        st: mk.length < 3 ? "wait" : perMonth >= 8 ? "ok" : perMonth < 6 ? "bad" : "warn", need: 0, note: mk.length < 3 ? "needs 3 full months" : "" }
    ];
    var bad = lines.filter(function(l){ return l.st === "bad"; }).length, warn = lines.filter(function(l){ return l.st === "warn"; }).length;
    var a100 = lines[0], dd = lines[1];
    var verdict = (a100.st === "bad" && n >= 50 && dd.val > 10) || bad >= 3 ? "Pause" : (bad >= 1 || warn >= 2) ? "Caution" : "Continue";
    return { n: n, lines: lines, bad: bad, warn: warn, verdict: verdict };
  }


  // ---------- system families (one tab each); the 4 gold strategies are one family ----------
  var SY_FAMILY = "Gold ORB System";
  function syScopeList(scope){
    return (settings.sysLog || []).filter(function(e){
      if(scope === "bt") return e.mode === "Backtest";
      if(scope === "all") return true;
      return e.mode === "Live" || e.mode === "Forward test";
    });
  }
  // Finished trades in time order with their R.
  function syTrades(list){
    return list.filter(function(e){ return !e.skipped && sySys(e.system) && syR(e) !== null; })
      .sort(function(a, b){ return (a.date + (a.candle || "")) < (b.date + (b.candle || "")) ? -1 : 1; });
  }
  // Wins / losses / streaks / rules / milestones for a list of system trades (R).
  function sySummary(list){
    var tr = syTrades(list), rs = tr.map(syR), n = rs.length;
    var w = 0, l = 0, be = 0, tot = 0, run = null, best = { W: 0, L: 0 }, ok = 0, eq = 0, peak = 0, high = null, counts = {}, rHits = {};
    tr.forEach(function(e, k){
      var r = rs[k], t = r > 0.02 ? "W" : r < -0.02 ? "L" : "BE";
      tot += r; if(t === "W") w++; else if(t === "L") l++; else be++;
      if(t !== "BE"){ run = run && run.type === t ? { type: t, count: run.count + 1 } : { type: t, count: 1 }; if(run.count > best[t]) best[t] = run.count; }
      if(e.rulesOk) ok++;
      eq += r; if(eq > peak + 1e-9){ peak = eq; high = { r: peak, date: e.date }; }
      [10, 25, 50, 100, 250, 500].forEach(function(m){ if(k + 1 === m) counts[m] = e.date; });
      [5, 10, 25, 50, 100].forEach(function(m){ if(!rHits[m] && eq >= m) rHits[m] = e.date; });
    });
    return { n: n, w: w, l: l, be: be, win: w + l ? w / (w + l) : null, avg: n ? tot / n : null, tot: n ? tot : null,
      bestW: best.W, bestL: best.L, now: run, rules: n ? ok / n : null, rulesOk: ok, high: high, counts: counts, rHits: rHits, last: rs };
  }
  // A guide per strategy: recent avg R against what it made in the test (the basket check is the main one).
  function syStrategyHealth(sys, list){
    var s = sySummary(list.filter(function(e){ return e.system === sys.name; }));
    var rec = s.last.slice(-30), avg = rec.length ? rec.reduce(function(a, b){ return a + b; }, 0) / rec.length : null;
    var run = 0, worst = 0; s.last.forEach(function(r){ if(r < -0.5){ run++; worst = Math.max(worst, run); } else if(r > 0.05) run = 0; });
    var st = s.n < 20 ? "wait" : avg < 0 || run >= 4 ? "bad" : avg < sys.tested.avg / 2 || run >= 3 ? "warn" : "ok";
    return { sys: sys, n: s.n, avg: avg, slNow: run, slWorst: worst, st: st };
  }
  function syFmtR(v){ return v === null || v === undefined || isNaN(v) ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "R"; }
  function syRCls(v){ return v > 0 ? "pos" : v < 0 ? "neg" : ""; }
  var SY_HC_LABEL = { ok: "OK", warn: "Watch", bad: "Warning", wait: "Not enough yet" };
  function syStrategyHealthTable(list){
    return '<div class="table-wrap"><table class="mini-table sy-hc-table"><thead><tr><th>Strategy</th><th>Trades</th><th>Avg R, last 30</th><th>Tested avg</th><th>SLs in a row (now · worst)</th><th>Status</th></tr></thead><tbody>' +
      SY_SYSTEMS.map(function(sys){ var h = syStrategyHealth(sys, list);
        return "<tr><td>" + escapeHtml(sys.name) + "</td><td>" + h.n + '</td><td class="' + syRCls(h.avg) + '">' + syFmtR(h.avg) + "</td><td>" + syFmtR(sys.tested.avg) + "</td><td>" + h.slNow + " · " + h.slWorst +
          '</td><td><span class="hc-pill hc-' + h.st + '">' + SY_HC_LABEL[h.st] + "</span></td></tr>"; }).join("") + "</tbody></table></div>" +
      '<div class="hint">Per strategy it\'s a guide: Watch = last 30 trades under half the tested average, or 3 SLs in a row; Warning = below 0R, or 4 in a row. Needs 20 trades. Decide on the basket check above.</div>';
  }
  // Results table for the 4 strategies + the family, from a list of system log entries.
  function sySummaryTable(list){
    var row = function(name, s, cls){
      var now = s.now ? s.now.count + (s.now.type === "W" ? " W" : " L") : "—";
      return '<tr class="' + (cls || "") + '"><td>' + escapeHtml(name) + "</td><td>" + s.n + "</td><td>" + s.w + " · " + s.be + " · " + s.l + "</td><td>" + (s.win === null ? "—" : Math.round(s.win * 100) + "%") +
        '</td><td class="' + syRCls(s.avg) + '">' + syFmtR(s.avg) + '</td><td class="' + syRCls(s.tot) + '">' + syFmtR(s.tot) + "</td><td>" + s.bestW + "</td><td>" + s.bestL + "</td><td>" + now + "</td><td>" + (s.rules === null ? "—" : Math.round(s.rules * 100) + "%") + "</td></tr>";
    };
    return '<div class="table-wrap"><table class="bt-table sy-sum"><thead><tr><th></th><th>Trades</th><th>W · BE · L</th><th>Win rate</th><th>Avg R</th><th>Total R</th><th>Best win run</th><th>Worst losing run</th><th>Now</th><th>Rules followed</th></tr></thead><tbody>' +
      row(SY_FAMILY + " (all 4)", sySummary(list), "sy-sum-fam") +
      SY_SYSTEMS.map(function(sys){ return row(sys.name, sySummary(list.filter(function(e){ return e.system === sys.name; })), "sy-sum-sub"); }).join("") + "</tbody></table></div>";
  }
  // Trade Log ideas grouped: the system (and each strategy), own manual trades, each signal source. $ by idea.
  function ideaGroupKey(d, idea){
    var r = d.byId[idea.tradeIds[0]], t = r && r.trade;
    if(t && t.system && sySys(t.system)) return t.system;
    return idea.source === "Own Trade" ? "Own trades (manual)" : (idea.source || "Other");
  }
  function groupsTable(d, range){
    var ideas = d.ideas.filter(function(i){ return ideaClosed(i) && (!range || (i.date >= range.start && i.date <= range.end)); });
    var by = {}; ideas.forEach(function(i){ var k = ideaGroupKey(d, i); (by[k] = by[k] || []).push(i); });
    var sysNames = SY_SYSTEMS.map(function(s){ return s.name; });
    var fam = []; sysNames.forEach(function(n){ fam = fam.concat(by[n] || []); });
    fam.sort(function(a, b){ return a.id - b.id; });
    var rows = [];
    if(fam.length) rows.push([SY_FAMILY + " (all 4)", fam, "sy-sum-fam"]);
    sysNames.forEach(function(n){ if(by[n]) rows.push([n, by[n], "sy-sum-sub"]); });
    Object.keys(by).filter(function(k){ return sysNames.indexOf(k) < 0; }).sort(function(a, b){ return a === "Own trades (manual)" ? -1 : b === "Own trades (manual)" ? 1 : a < b ? -1 : 1; })
      .forEach(function(k){ rows.push([k, by[k], ""]); });
    if(!rows.length) return '<div class="hint">No closed trades' + (range ? " this week" : "") + ".</div>";
    return '<div class="table-wrap"><table class="bt-table sy-sum"><thead><tr><th></th><th>Ideas</th><th>W · BE · L</th><th>Win rate</th><th>Net</th><th>Avg per idea</th><th>Best win run</th><th>Worst losing run</th><th>Now</th></tr></thead><tbody>' +
      rows.map(function(g){
        var list = g[1], st = winLossStats(list), sk = streakStats(list), net = round2(sum(list.map(function(i){ return i.pl; })));
        var now = sk.current ? sk.current.count + " " + sk.current.type : "—";
        return '<tr class="' + g[2] + '"><td>' + escapeHtml(g[0]) + "</td><td>" + st.count + "</td><td>" + st.wins + " · " + st.be + " · " + st.losses + "</td><td>" + fmtPct(st.winRate) + "</td><td>" + fmtMoney(net) + "</td><td>" + fmtMoney(round2(net / list.length)) +
          "</td><td>" + (sk.longestWin ? sk.longestWin.count : 0) + "</td><td>" + (sk.longestLoss ? sk.longestLoss.count : 0) + "</td><td>" + now + "</td></tr>";
      }).join("") + "</tbody></table></div>";
  }

  (function(){
    function $(id){ return document.getElementById(id); }
    var view = $("view-systems"); if(!view) return;
    var date = "", statMode = "", ed = null, tdraft = null, armed = "";
    var SY_OUT = ["No trigger", "Skipped (in a trade)", "Traded"], SY_TFS = ["15M", "30M", "1H", "4H"];
    var SHORT = { MF: "Midday Fade", G30: "Gold 30", LF: "Late Fade", EF: "Evening Fade" };
    function log(){ return settings.sysLog || (settings.sysLog = []); }
    function days(){ return settings.sysDays || (settings.sysDays = []); }
    function fmtR(v){ return v === null || v === undefined || isNaN(v) ? "—" : (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + "R"; }
    function rCls(v){ return v > 0 ? "pos" : v < 0 ? "neg" : ""; }
    function pc(v){ return v === null ? "—" : v.toFixed(0) + "%"; }
    function sysByKey(k){ return SY_SYSTEMS.filter(function(x){ return x.key === k; })[0]; }
    function rec(){ var hit = days().filter(function(x){ return x.date === date; })[0]; return hit || null; }
    function recOrNew(){ return rec() || normalizeSysDay({ date: date, mode: lastMode() }); }
    function lastMode(){ var d = days().slice().sort(function(a, b){ return (b.updatedAt || 0) - (a.updatedAt || 0); })[0]; return d ? d.mode : "Backtest"; }
    function tradesOn(d, name){ return log().filter(function(e){ return e.date === d && e.system === name; }).sort(function(a, b){ return a.candle < b.candle ? -1 : 1; }); }
    function putRec(r){
      r.updatedAt = Date.now();
      settings.sysDays = days().filter(function(x){ return x.date !== r.date; }).concat([normalizeSysDay(r)]);
      saveSettings(); $("sy-day-saved").textContent = "✓ Saved " + r.date;
    }
    function syncOutcome(r, sys){
      var c = r.checks[sys.key], t = tradesOn(r.date, sys.name);
      var taken = t.filter(function(e){ return !e.skipped; }).length, sk = t.length - taken;
      if(taken){ c.outcome = "Traded"; if(!c.bias) c.bias = t[0].bias || c.bias; }
      else if(sk){ c.outcome = "Skipped (in a trade)"; if(!c.bias) c.bias = t[0].bias || c.bias; }
      else if(c.outcome === "Traded" || c.outcome === "Skipped (in a trade)") c.outcome = "";
    }
    function nextWeekday(d, step){
      var x = parseLocalDate(d);
      do { x.setDate(x.getDate() + step); } while(x.getDay() === 0 || x.getDay() === 6);
      return x.getFullYear() + "-" + (x.getMonth() < 9 ? "0" : "") + (x.getMonth() + 1) + "-" + (x.getDate() < 10 ? "0" : "") + x.getDate();
    }

    function renderCards(){
      var summer = syUsSummer(date);
      $("sy-cards").innerHTML = SY_SYSTEMS.map(function(sys){
        var t = syTimes(sys, date);
        return '<div class="sy-card"><h3>' + escapeHtml(sys.name) + '</h3><div class="sy-what">' + escapeHtml(sys.what) + "</div>" +
          '<table class="mini-table"><tbody><tr><td>Bias check + box start</td><td>' + t.start + "</td></tr><tr><td>Box end</td><td>" + t.end + "</td></tr>" +
          "<tr><td>Trigger candles</td><td>" + t.first + " – " + t.last + '</td></tr></tbody></table>' +
          '<div class="sy-tested">Tested: ' + fmtR(sys.tested.avg) + " a trade · TP1 hit " + sys.tested.win + "% · ~" + sys.tested.perYear + " trades a year</div></div>";
      }).join("") + '<div class="hint">Times shown for ' + escapeHtml(date) + " (US " + (summer ? "summer" : "winter") + " time).</div>";
    }

    function chip(attrs, label, on, extra){ return '<button type="button" class="bt-chip' + (extra || "") + (on ? " on" : "") + '" aria-pressed="' + !!on + '" ' + attrs + ">" + escapeHtml(label) + "</button>"; }
    function levels(e){
      var dir = syDir(e); if(!dir || e.entry === null) return "Type the entry to see the SL and TPs.";
      var lv = function(p){ return (Math.round((e.entry + (dir === "Buy" ? 1 : -1) * p * 0.1) * 100) / 100).toFixed(2); };
      return dir + " · SL " + lv(-100) + " · TP1 " + lv(50) + " · TP2 " + lv(100) + " · TP3 " + lv(150) + " · TP4 " + lv(200) + " · TP5 " + lv(500);
    }
    function inp(k, val, ph, im){ return '<input type="text" inputmode="' + (im || "decimal") + '" data-k="' + k + '" value="' + escapeHtml(val === null || val === undefined ? "" : String(val)) + '" placeholder="' + escapeHtml(ph || "") + '">'; }
    function accOptions(sel){
      return (settings.accounts || []).map(function(a){ return '<option value="' + escapeHtml(a.id) + '"' + (a.id === sel ? " selected" : "") + ">" + escapeHtml(a.name) + "</option>"; }).join("");
    }
    function defaultAccount(){
      var list = settings.accounts || [], act = validActive();
      if(act) return act;
      var mt = list.filter(function(a){ return /mtrading/i.test(a.name); })[0];
      return mt ? mt.id : (list[0] ? list[0].id : "");
    }
    function actualText(e){
      var a = syActual(e);
      if(!a) return "Tap how each position closed (and type the closes) to see the real result. Still in the trade? Tap \"Still open\" on the ones still running.";
      if(a.open) return "Still running: " + (a.usd >= 0 ? "+$" : "−$") + Math.abs(a.usd).toFixed(2) + " banked on " + (5 - a.open) + " closed position" + (5 - a.open === 1 ? "" : "s") + ", " + a.open + " still open. It counts in the stats once all are closed.";
      return "Result: " + (a.usd >= 0 ? "+$" : "−$") + Math.abs(a.usd).toFixed(2) + " · " + fmtR(a.r) + " on " + a.lots.toFixed(2) + " lots, $" + a.risk.toFixed(2) + " at risk (before commission)" +
        (a.plan ? " — " + a.plan + " exit" + (a.plan === 1 ? "" : "s") + " still at the plan price, type the real close" + (a.plan === 1 ? "" : "s") : "");
    }
    function groupText(e){
      var g = syGroup(e);
      return g ? "Group SL " + g.sl.toFixed(2) + " (100 pips from the worst fill) · basket BE after TP1 " + g.be.toFixed(2) : "Type the entry to see the group SL and basket BE.";
    }
    function legPips(e, g, i){
      if(e.positions[i].how === "Running") return "open";
      var x = g ? syExitOf(e, g, i) : null; if(!x) return "";
      var v = Math.round((x.px - g.en[i]) * g.s * 10 * 10) / 10;
      return (v > 0 ? "+" : "") + v + " pips" + (x.plan ? " (plan)" : "");
    }
    function legRow(e, g, i){
      var p = e.positions[i], tpName = g ? "TP" + (g.rank[i] + 1) : "TP";
      var hint = syPlanPrice(e, g, i, p.how);
      var chip = function(v, label, cls){ var on = p.how === v;
        return '<button type="button" class="bt-chip' + (cls || "") + (on ? " on" : "") + '" aria-pressed="' + on + '" data-act="phow" data-pi="' + i + '" data-v="' + v + '">' + label + "</button>"; };
      return '<div class="et-leg sy-leg">' +
        '<label>#' + (i + 1) + ' <input type="text" inputmode="decimal" data-pk="entry" data-pi="' + i + '" value="' + (p.entry === null ? "" : p.entry.toFixed(2)) + '" placeholder="' + (e.entry === null ? "entry" : e.entry.toFixed(2)) + '"></label>' +
        '<label>Lots <input type="text" inputmode="decimal" class="sy-lots" data-pk="lots" data-pi="' + i + '" value="' + (p.lots === null ? "" : p.lots) + '"></label>' +
        '<span class="sy-gets" data-gets="' + i + '">' + (g ? "Plan <b>" + tpName + "</b> " + g.tp[i].toFixed(2) : "") + "</span>" +
        '<div class="bt-chips">' + [1, 2, 3, 4, 5].map(function(k){ var nm = "TP" + k; return chip(nm, nm, " ot-tp" + (nm === tpName && p.how !== nm ? " sy-sugg" : "")); }).join("") + chip("BE", "BE", " ot-be") + chip("SL", "SL", " ot-sl") + chip("Trail SL", "Trail SL", "") + chip("Force Close", "Closed by hand", "") + chip("Running", "Still open", " sy-run") + "</div>" +
        '<label class="et-legx">Exit <input type="text" inputmode="decimal" data-pk="exit" data-pi="' + i + '" value="' + (p.exit === null ? "" : p.exit.toFixed(2)) + '" placeholder="' + (hint === null ? "price" : hint.toFixed(2)) + '"></label>' +
        '<span class="et-legp" data-lp="' + i + '">' + legPips(e, g, i) + "</span></div>";
    }
    function positionsHtml(e){
      syFill(e);
      var g = syGroup(e);
      var linked = (e.logIds || []).filter(function(id){ return trades.some(function(t){ return t.id === id; }); }).length;
      return '<div class="sy-pos field-gap"><label>Your 5 positions (prices from MT5)</label>' +
        '<div class="hint">Type each fill (empty = the trade entry). "Plan" is the TP each fill gets by order (worst fill TP1 … best fill the runner). Tap the TP it really closed at — any of TP1–TP5 — and type the real close; the grey price is the planned level.</div>' +
        '<div class="sy-group" id="sy-group">' + escapeHtml(groupText(e)) + "</div>" +
        '<div class="et-legs">' + [0, 1, 2, 3, 4].map(function(i){ return legRow(e, g, i); }).join("") + "</div>" +
        '<div class="form-actions"><button type="button" class="ghost small" data-act="fill5">Same entry for all 5</button></div>' +
        '<div class="sy-actual" id="sy-actual">' + escapeHtml(actualText(e)) + "</div>" +
        '<div class="sy-send"><label>Account <select data-k="account">' + accOptions(e.account || defaultAccount()) + "</select></label>" +
        '<button type="button" class="primary small" data-act="tsend">' + (linked ? "Save & update Trade Log" : "Save & copy to Trade Log") + "</button>" +
        '<span class="hint">' + (linked ? "Linked to " + linked + " positions in the Trade Log." : "Adds the 5 positions to the Trade Log as one idea: Own Trade, tagged System, session filled in.") + "</span>" +
        "</div></div>";
    }
    // Refresh the worked-out bits without re-rendering the inputs (keeps the cursor while typing).
    function refreshPos(){
      if(!tdraft || !tdraft.positions || !tdraft.positions.length) return;
      syFill(tdraft); var g = syGroup(tdraft);
      tdraft.positions.forEach(function(p, i){
        var q = function(sel){ return view.querySelector("#sy-ed " + sel); };
        var gc = q('[data-gets="' + i + '"]'); if(gc) gc.innerHTML = g ? "Plan <b>TP" + (g.rank[i] + 1) + "</b> " + g.tp[i].toFixed(2) : "";
        var en = q('input[data-pk="entry"][data-pi="' + i + '"]'); if(en) en.placeholder = tdraft.entry === null ? "entry" : tdraft.entry.toFixed(2);
        var ex = q('input[data-pk="exit"][data-pi="' + i + '"]'); if(ex){ var h = syPlanPrice(tdraft, g, i, p.how); ex.placeholder = h === null ? "price" : h.toFixed(2); }
        if(g) [1, 2, 3, 4, 5].forEach(function(k){ var b = q('[data-act="phow"][data-pi="' + i + '"][data-v="TP' + k + '"]'); if(b) b.classList.toggle("sy-sugg", g.rank[i] + 1 === k && p.how !== "TP" + k); });
        var lp = q('[data-lp="' + i + '"]'); if(lp) lp.textContent = legPips(tdraft, g, i);
      });
      var gr = $("sy-group"); if(gr) gr.textContent = groupText(tdraft);
      var ac = $("sy-actual"); if(ac) ac.textContent = actualText(tdraft);
      var rE = view.querySelector("#sy-ed .sy-r"); if(rE){ var r2 = syR(tdraft); rE.className = "sy-r " + rCls(r2); rE.textContent = r2 === null ? "" : fmtR(r2); }
    }
    function editorHtml(sys){
      var e = tdraft, t = syTimes(sys, date), r = syR(e), warns = syChecks(e), live = recOrNew().mode === "Live";
      return '<div class="sy-ed" id="sy-ed">' +
        '<div class="grid">' +
          '<div class="field"><label>Box high</label>' + inp("orbHigh", e.orbHigh, "e.g. 4153.70") + "</div>" +
          '<div class="field"><label>Box low</label>' + inp("orbLow", e.orbLow, "e.g. 4147.27") + "</div>" +
          '<div class="field"><label>Trigger candle (5M label)</label>' + inp("candle", e.candle, t.first, "numeric") + "</div>" +
          '<div class="field"><label>Entry (the candle\u2019s close)</label>' + inp("entry", e.entry, "price") + "</div>" +
        "</div>" +
        '<div class="sy-levels field-gap" data-calc="1">' + escapeHtml(levels(e)) + "</div>" +
        '<div class="warn-list">' + warns.map(function(w){ return '<div class="warn">' + escapeHtml(w) + "</div>"; }).join("") + "</div>" +
        '<div class="field field-gap"><label>Result</label><div class="bt-chips">' + syResultNames().map(function(n){ return chip('data-res="' + escapeHtml(n) + '"', n, e.result === n, n === "Straight SL" ? " ot-sl" : ""); }).join("") + "</div>" +
          (e.result === "Closed early" ? '<div class="field field-gap"><label>R when closed (all five parts together, e.g. 0.4 or -0.5)</label>' + inp("earlyR", e.earlyR, "R") + "</div>" : "") +
          '<div class="sy-r ' + rCls(r) + '">' + (r === null ? "" : fmtR(r)) + "</div></div>" +
        (live ? positionsHtml(e) : "") +
        '<label class="check-row"><input type="checkbox" data-k="rulesOk"' + (e.rulesOk ? " checked" : "") + "> I followed every rule on this one</label>" +
        '<label class="check-row"><input type="checkbox" data-k="skipped"' + (e.skipped ? " checked" : "") + "> Skipped — already in a trade that wasn't at BE (kept out of the trade stats)</label>" +
        '<div class="field field-gap"><label>Trade notes</label><textarea class="ot-note" data-k="notes" rows="2">' + escapeHtml(e.notes) + "</textarea></div>" +
        '<div class="form-actions field-gap"><button type="button" class="primary small" data-act="tsave">Save trade</button><button type="button" class="ghost small" data-act="tcancel">Cancel</button>' +
          (ed.id !== "new" ? '<button type="button" class="ghost small danger" data-act="tdel">' + (armed === "tdel" ? "Tap again to delete" : "Delete trade") + "</button>" : "") + "</div></div>";
    }
    function renderRows(){
      var r = recOrNew(), wk = parseLocalDate(date).getDay();
      $("sy-day-mode").innerHTML = SY_MODES.map(function(m){ return chip('data-mode="' + m + '"', m, r.mode === m); }).join("");
      // 2 SLs back to back today = done for the day (BE trades break the run)
      var dayT = log().filter(function(e){ return e.date === date && !e.skipped && e.result; }).sort(function(a, b){ return a.candle < b.candle ? -1 : 1; });
      var run2 = 0; dayT.forEach(function(e){ var v = syR(e); if(v !== null && v <= -0.5) run2++; else if(v !== null) run2 = 0; });
      var stop = run2 >= 2 ? '<div class="warn"><b>2 SLs back to back today — done for the day.</b> No more trades from any box.</div>' : "";
      $("sy-rows").innerHTML = stop + (wk === 0 || wk === 6 ? '<div class="warn">That date is a weekend — no boxes.</div>' : "") + SY_SYSTEMS.map(function(sys){
        var c = r.checks[sys.key], t = syTimes(sys, date), trades = tradesOn(date, sys.name), bias = c.bias === "Up" || c.bias === "Down";
        return '<div class="sy-dayrow"><div class="sy-dayhead"><b>' + escapeHtml(sys.name) + '</b><span class="hint">bias check ' + t.start + " · box " + t.start + "–" + t.end + " · triggers " + t.first + "–" + t.last + "</span></div>" +
          '<div class="bt-chips">' + ["Up", "Down", "No bias"].map(function(b){ return chip('data-bias="' + b + '" data-sys="' + sys.key + '"', b, c.bias === b); }).join("") + "</div>" +
          (c.bias === "No bias" ? '<div class="sy-sub"><span class="hint">Out of line:</span>' + SY_TFS.map(function(tf){ return chip('data-off="' + tf + '" data-sys="' + sys.key + '"', tf, c.off.indexOf(tf) >= 0, " small"); }).join("") + "</div>" : "") +
          (bias ? '<div class="sy-sub"><span class="hint">What happened:</span>' + SY_OUT.map(function(o){ return chip('data-out="' + o + '" data-sys="' + sys.key + '"', o, c.outcome === o, " small"); }).join("") + "</div>" : "") +
          (trades.length ? '<div class="sy-trades">' + trades.map(function(e){ var rr = syR(e);
            return '<button type="button" class="sy-trade' + (ed && ed.id === e.id ? " on" : "") + '" data-edit="' + escapeHtml(e.id) + '" data-sys="' + sys.key + '">' + escapeHtml([e.candle || "?", syDir(e), e.entry !== null ? "@ " + e.entry : "", syRunning(e) ? "still running" : (e.result || "no result yet"), e.skipped ? "skipped" : ""].filter(Boolean).join(" · ")) +
              (rr === null ? "" : ' <strong class="' + rCls(rr) + '">' + fmtR(rr) + "</strong>") + "</button>"; }).join("") + "</div>" : "") +
          (ed && ed.sys === sys.key ? editorHtml(sys) : (bias ? '<div><button type="button" class="ghost small" data-add="' + sys.key + '">+ Add trade</button></div>' : "")) +
          "</div>";
      }).join("");
      var n = $("sy-day-notes"); if(document.activeElement !== n) n.value = r.notes || "";
    }

    function health(){ return settings.sysHealth || (settings.sysHealth = { checked: [], scope: "real" }); }
    function renderHealth(){
      var box = $("sy-health"); if(!box) return;
      var hs = health(), today = todayStr();
      var list = log().filter(function(e){ return hs.scope === "all" || e.mode === "Live" || e.mode === "Forward test"; });
      var h = syHealth(list, today);
      var lastCheck = hs.checked.length ? hs.checked[hs.checked.length - 1] : null;
      var daysSince = lastCheck ? Math.round((new Date(today + "T12:00:00") - new Date(lastCheck.date + "T12:00:00")) / 864e5) : null;
      var due = daysSince === null || daysSince >= 30;
      var fmt = function(l){
        if(l.val === null) return "—";
        if(l.fmt === "r") return fmtR(l.val);
        if(l.fmt === "R") return l.val.toFixed(1) + "R";
        if(l.fmt === "%") return l.val.toFixed(0) + "%";
        if(l.fmt === "m") return l.val.toFixed(1);
        return String(l.val) + (l.val2 !== undefined ? " · " + l.val2 : "");
      };
      var lab = { ok: "OK", warn: "Watch", bad: "Warning", wait: "Not enough yet" };
      var vText = {
        Continue: "Trading like 2020–26. Keep your normal size.",
        Caution: "Stay at the minimum size (0.01 × 5) and keep logging. Check again next month.",
        Pause: "Minimum size only, or stop. Keep logging days without trading and review it together before going back."
      }[h.verdict];
      box.innerHTML =
        '<div class="sy-hc-top">' +
          (h.n < 30 && h.verdict === "Continue"
            ? '<div class="sy-hc-verdict hc-continue"><b>Early days</b><span>' + escapeHtml("Only " + h.n + " trade" + (h.n === 1 ? "" : "s") + " so far — most lines need about 30 before they count. Keep going at your planned size and keep an eye on the drawdown and SL-streak lines.") + "</span></div>"
            : '<div class="sy-hc-verdict hc-' + h.verdict.toLowerCase() + '"><b>' + h.verdict + "</b><span>" + escapeHtml(vText) + "</span></div>") +
          '<div class="sy-hc-scope bt-chips">' + chip('data-hscope="real"', "Live + forward test", hs.scope === "real") + chip('data-hscope="all"', "Include backtests", hs.scope === "all") + "</div>" +
        "</div>" +
        (due ? '<div class="sy-hc-due">Monthly health check ' + (lastCheck ? "due — last one " + daysSince + " days ago (" + escapeHtml(lastCheck.date) + ")" : "not done yet") + ". Read the lines below, then tap \"Mark checked\".</div>" : "") +
        '<div class="table-wrap"><table class="mini-table sy-hc-table"><thead><tr><th>Sign</th><th>Now</th><th>Status</th><th>Good years 2020–26</th><th>Bad years 2013–19</th></tr></thead><tbody>' +
        h.lines.map(function(l){
          return "<tr><td>" + escapeHtml(l.name) + (l.note ? '<div class="hint">' + escapeHtml(l.note) + "</div>" : "") + '<div class="hc-ref">Good years ' + escapeHtml(l.good) + " · bad " + escapeHtml(l.bad) + "</div></td><td>" + fmt(l) + '</td><td><span class="hc-pill hc-' + l.st + '">' + lab[l.st] + "</span></td><td>" + escapeHtml(l.good) + "</td><td>" + escapeHtml(l.bad) + "</td></tr>";
        }).join("") + "</tbody></table></div>" +
        '<div class="sy-hc-rules hint"><b>How it decides:</b> Continue = no warnings and at most 1 "watch". Caution = any warning, or 2+ "watch". Pause = avg R over the last 100 below 0 together with a drawdown over 10R, or 3+ warnings. One bad week means nothing — judge it monthly. Lines need about 30 trades before they count.</div>' +
        '<div class="sy-hc-check"><input type="text" id="sy-hc-note" placeholder="Note for this check (optional): what you decided and why">' +
          '<button type="button" class="primary small" data-act="hcheck">Mark checked today</button></div>' +
        (hs.checked.length ? '<div class="hint">Checks: ' + hs.checked.slice(-6).reverse().map(function(c){ return escapeHtml(c.date) + " " + escapeHtml(c.verdict) + (c.note ? " — " + escapeHtml(c.note) : ""); }).join(" · ") + "</div>" : "") +
        '<h3 class="field-gap">Each strategy</h3>' + syStrategyHealthTable(list);
    }
    function renderStats(){
      renderHealth();
      $("sy-filter").innerHTML = [["", "All"]].concat(SY_MODES.map(function(m){ return [m, m]; })).map(function(m){ return chip('data-m="' + escapeHtml(m[0]) + '"', m[1], statMode === m[0]); }).join("");
      var dl = days().filter(function(d){ return !statMode || d.mode === statMode; });
      var tl = log().filter(function(e){ return !e.skipped && (!statMode || e.mode === statMode); });
      var rows = SY_SYSTEMS.map(function(sys){
        var ch = dl.map(function(d){ return d.checks[sys.key]; }).filter(function(c){ return c.bias; });
        var bd = ch.filter(function(c){ return c.bias === "Up" || c.bias === "Down"; }).length;
        return [sys.name, ch.length, bd, syStats(tl.filter(function(e){ return e.system === sys.name; })), sys.tested];
      });
      var allCh = 0, allB = 0; rows.forEach(function(x){ allCh += x[1]; allB += x[2]; });
      rows.push(["All four", allCh, allB, syStats(tl.filter(function(e){ return sySys(e.system); })), SY_TESTED_ALL]);
      var sk = syStats(log().filter(function(e){ return e.skipped && (!statMode || e.mode === statMode); }));
      $("sy-stats").innerHTML = '<div class="table-wrap"><table class="mini-table sy-table"><thead><tr><th>Box</th><th>Box checks</th><th>Bias</th><th>Trades</th><th>TP1 hit</th><th>Straight SL</th><th>Avg R</th><th>Tested avg</th><th>Total R</th><th>Max DD</th><th>Worst SL streak</th><th>Rules followed</th></tr></thead><tbody>' +
        rows.map(function(x){ var s = x[3]; return "<tr" + (x[0] === "All four" ? ' class="sy-total"' : "") + "><td>" + escapeHtml(x[0]) + "</td><td>" + x[1] + "</td><td>" + x[2] + (x[1] ? " (" + Math.round(100 * x[2] / x[1]) + "%)" : "") + "</td><td>" + s.n + "</td><td>" + pc(s.win) + ' <span class="hint">(' + x[4].win + "%)</span></td><td>" + pc(s.sl) +
          '</td><td class="' + rCls(s.avg) + '">' + fmtR(s.avg) + "</td><td>" + fmtR(x[4].avg) + '</td><td class="' + rCls(s.tot) + '">' + (s.n ? fmtR(s.tot) : "—") + "</td><td>" + (s.n ? s.dd.toFixed(2) + "R" : "—") + "</td><td>" + s.streak + "</td><td>" + pc(s.rules) + "</td></tr>"; }).join("") +
        "</tbody></table></div>" +
        (sk.n ? '<div class="hint field-gap">Skipped while already in a trade: ' + sk.n + " · would have made " + fmtR(sk.tot) + "</div>" : "") +
        '<div class="hint field-gap">In the test each box had a bias on roughly 1 day in 5–7. Judge a system after about 50 trades, not 10.</div>';
    }

    function renderList(){
      var set = {}; days().forEach(function(d){ set[d.date] = 1; }); log().forEach(function(e){ set[e.date] = 1; });
      var dates = Object.keys(set).sort().reverse();
      $("sy-list").innerHTML = dates.length ? dates.slice(0, 200).map(function(d){
        var r = days().filter(function(x){ return x.date === d; })[0];
        var bits = SY_SYSTEMS.map(function(sys){
          var c = r ? r.checks[sys.key] : { bias: "", off: [], outcome: "" }, t = tradesOn(d, sys.name), tot = 0, any = false;
          t.forEach(function(e){ var v = syR(e); if(v !== null && !e.skipped){ tot += v; any = true; } });
          if(!c.bias && !t.length) return null;
          var s = SHORT[sys.key] + ": " + (c.bias === "No bias" ? "no bias" + (c.off.length ? " (" + c.off.join(", ") + ")" : "") : (c.bias || (t[0] && t[0].bias) || "?") + (c.outcome ? ", " + c.outcome.toLowerCase() : (t.length ? ", traded" : "")));
          if(t.length) s += " — " + t.length + " trade" + (t.length > 1 ? "s" : "") + (any ? " " + fmtR(tot) : "");
          return s;
        }).filter(Boolean);
        return '<button type="button" class="rv-li' + (d === date ? " on" : "") + '" data-day="' + escapeHtml(d) + '"><span>' + escapeHtml(d + (r ? " · " + r.mode : "")) + "</span><span>" + escapeHtml(bits.join(" · ") || "nothing filled in") + "</span></button>";
      }).join("") : '<div class="hint">No days logged yet.</div>';
    }

    // One Systems trade -> 5 Trade Log trades (one per position) under source "Systems", grouped as one idea.
    // Sending again updates the same 5 (by id), so nothing is doubled.
    function sendToTradeLog(e){
      syFill(e);
      var dir = syDir(e), s = dir === "Buy" ? 1 : -1, now = Date.now(), g = syGroup(e);
      var pair = (settings.pairs || []).map(function(p){ return p.pair; }).filter(function(p){ return /XAU/i.test(p); })[0] || "XAUUSD";
      var time = "";
      if(e.candle){ var m = +e.candle.slice(0, 2) * 60 + +e.candle.slice(3) + 5; time = syHm(m); }   // entry = the trigger candle's close
      var ids = [];
      e.positions.forEach(function(p, i){
        var id = e.logIds[i], old = id ? trades.filter(function(t){ return t.id === id; })[0] : null;
        var x = g ? syExitOf(e, g, i) : null, closed = !!x && p.how !== "" && p.lots > 0, pe = syEntryOf(e, p);
        var rec = normalizeTrade(Object.assign({}, old || {}, {
          id: old ? old.id : makeId(), createdAt: old ? old.createdAt : now + i, updatedAt: now,
          date: e.date, time: time, session: sessionForEntry(e.date, time) || (old ? old.session : ""), pair: pair, direction: dir,
          source: "Own Trade", system: e.system, account: e.account,
          entry: pe, stopLoss: g ? g.sl : syPx(pe - s * 10),
          confirmation: e.system + " · " + (g ? "TP" + (g.rank[i] + 1) + " " + g.tp[i].toFixed(2) : "part " + (i + 1)) + " · group SL " + (g ? g.sl.toFixed(2) : "") + (g && g.rank[i] > 0 ? " · basket BE " + g.be.toFixed(2) : ""),
          closes: closed ? [{ type: p.how, price: x.px, lots: p.lots }] : [],
          status: closed ? "Closed" : "Open", newIdea: i === 0,
          lesson: old ? old.lesson : (i === 0 ? e.notes : "")
        }));
        if(old) trades[trades.indexOf(old)] = rec; else trades.push(rec);
        ids.push(rec.id);
      });
      saveTrades();
      return ids;
    }

    function renderAll(){ renderCards(); renderRows(); renderStats(); renderList(); }
    syApi = { send: sendToTradeLog, refresh: function(){ try { renderAll(); } catch(err){} } };
    function setDate(d){ date = d; ed = null; tdraft = null; armed = ""; var di = $("sy-day-date"); if(di.value !== d) di.value = d; renderCards(); renderRows(); renderList(); }

    view.addEventListener("click", function(ev){
      var b = ev.target.closest("button"); if(!b || !view.contains(b)) return;
      var d = b.dataset;
      if(d.nav){ setDate(nextWeekday(date, +d.nav)); return; }
      if(d.day){ setDate(d.day); $("sy-day").scrollIntoView({ behavior: "smooth", block: "start" }); return; }
      if(d.m !== undefined){ statMode = d.m; renderStats(); return; }
      if(d.hscope){ health().scope = d.hscope; saveSettings(); renderHealth(); return; }
      if(d.act === "hcheck"){
        var hs0 = health(), h0 = syHealth(log().filter(function(e){ return hs0.scope === "all" || e.mode === "Live" || e.mode === "Forward test"; }), todayStr());
        var nt = $("sy-hc-note"); hs0.checked = hs0.checked.filter(function(c){ return c.date !== todayStr(); }).concat([{ date: todayStr(), verdict: h0.verdict, note: nt ? nt.value.trim().slice(0, 500) : "" }]);
        saveSettings(); renderHealth(); return;
      }
      if(d.mode){ var r0 = recOrNew(); r0.mode = d.mode; putRec(r0); renderRows(); renderStats(); renderList(); return; }
      if(d.bias || d.off || d.out){
        var r = recOrNew(), c = r.checks[d.sys], sys = sysByKey(d.sys);
        if(d.bias){ c.bias = c.bias === d.bias ? "" : d.bias; if(c.bias === "No bias"){ c.outcome = "No bias"; } else { c.off = []; if(c.outcome === "No bias") c.outcome = ""; } syncOutcome(r, sys); }
        if(d.off){ var i = c.off.indexOf(d.off); if(i >= 0) c.off.splice(i, 1); else c.off.push(d.off); }
        if(d.out){ c.outcome = c.outcome === d.out ? "" : d.out; }
        putRec(r); renderRows(); renderStats(); renderList(); return;
      }
      if(d.add){
        var s = sysByKey(d.add), rc = recOrNew();
        ed = { sys: d.add, id: "new" }; armed = "";
        // 2nd / 3rd entry from the same box: the box is the same, so its high and low come over from the earlier trade
        var same = tradesOn(date, s.name).filter(function(x){ return x.orbHigh !== null || x.orbLow !== null; })[0];
        tdraft = normalizeSysEntry({ date: date, system: s.name, mode: rc.mode, bias: rc.checks[d.add].bias, aligned: true,
          orbHigh: same ? same.orbHigh : null, orbLow: same ? same.orbLow : null, account: same ? same.account : "" });
        renderRows(); return;
      }
      if(d.edit){
        var hit = log().filter(function(x){ return x.id === d.edit; })[0]; if(!hit) return;
        ed = { sys: d.sys, id: hit.id }; armed = ""; tdraft = normalizeSysEntry(JSON.parse(JSON.stringify(hit))); renderRows(); return;
      }
      if(d.act === "phow" && tdraft){ var ph = tdraft.positions[+d.pi]; if(ph){ ph.how = ph.how === d.v ? "" : d.v; } renderRows(); return; }
      if(d.act === "fill5" && tdraft){
        syFill(tdraft); var first = tdraft.positions.filter(function(p){ return p.entry !== null; })[0];
        var v5 = first ? first.entry : tdraft.entry; tdraft.positions.forEach(function(p){ p.entry = v5; }); renderRows(); return;
      }
      if(d.res){ tdraft.result = tdraft.result === d.res ? "" : d.res; armed = ""; if(recOrNew().mode === "Live"){ syFill(tdraft); var hw = syPlanHows(tdraft); if(hw) tdraft.positions.forEach(function(p, i){ p.how = hw[i]; });
          else if(tdraft.result === "Still running") tdraft.positions.forEach(function(p){ if(!p.how) p.how = "Running"; }); } renderRows(); return; }
      if(d.act === "tcancel"){ ed = null; tdraft = null; armed = ""; renderRows(); return; }
      if(d.act === "tsave" || d.act === "tsend"){
        var rcd = recOrNew(), sy = sysByKey(ed.sys);
        tdraft.date = date; tdraft.mode = rcd.mode; tdraft.system = sy.name; tdraft.bias = rcd.checks[ed.sys].bias || tdraft.bias; tdraft.aligned = true; tdraft.updatedAt = Date.now();
        if(d.act === "tsend"){
          if(!syDir(tdraft) || tdraft.entry === null){ alert("Pick the bias and type the entry first."); return; }
          if(!tdraft.account) tdraft.account = defaultAccount();
          tdraft.logIds = sendToTradeLog(tdraft);
        }
        var saved = normalizeSysEntry(tdraft);
        settings.sysLog = ed.id === "new" ? log().concat([saved]) : log().map(function(x){ return x.id === ed.id ? saved : x; });
        syncOutcome(rcd, sy); putRec(rcd);
        if(d.act === "tsend") $("sy-day-saved").textContent = "✓ Saved " + date + " and sent 5 positions to the Trade Log";
        ed = null; tdraft = null; renderRows(); renderStats(); renderList(); return;
      }
      if(d.act === "tdel"){
        if(armed !== "tdel"){ armed = "tdel"; renderRows(); return; }
        var rd = recOrNew(), sd = sysByKey(ed.sys);
        settings.sysLog = log().filter(function(x){ return x.id !== ed.id; });
        syncOutcome(rd, sd); putRec(rd); ed = null; tdraft = null; armed = ""; renderRows(); renderStats(); renderList(); return;
      }
    });
    var NUMS = { orbHigh: 1, orbLow: 1, entry: 1, earlyR: 1 };
    view.addEventListener("input", function(ev){
      var tg = ev.target;
      if(tg.id === "sy-day-date"){ if(/^\d{4}-\d{2}-\d{2}$/.test(tg.value)) setDate(tg.value); return; }
      if(tg.id === "sy-day-notes"){ var r = recOrNew(); r.notes = tg.value; putRec(r); renderList(); return; }
      if(tg.dataset.pk && tdraft){
        var pi = +tg.dataset.pi, pos = tdraft.positions[pi]; if(!pos) return;
        var v = num(tg.value.replace(",", "."));
        if(tg.dataset.pk === "lots") pos.lots = v;
        else if(tg.dataset.pk === "entry") pos.entry = v;
        else if(tg.dataset.pk === "exit") pos.exit = v;
        else { pos.how = tg.value; pos.auto = false; }
        refreshPos();
        return;
      }
      var k = tg.dataset.k; if(!k || !tdraft) return;
      if(tg.type === "checkbox") tdraft[k] = tg.checked;
      else if(NUMS[k]) tdraft[k] = num(tg.value.replace(",", "."));
      else if(k === "candle"){ var m = /^(\d{1,2}):?(\d{2})$/.exec(tg.value.trim()); tdraft.candle = m && +m[1] < 24 && +m[2] < 60 ? (m[1].length < 2 ? "0" : "") + m[1] + ":" + m[2] : ""; }
      else tdraft[k] = tg.value;
      // typing keeps the cursor: refresh only the levels, checks and R
      var box = view.querySelector('#sy-ed [data-calc="1"]'); if(box) box.textContent = levels(tdraft);
      var wl = view.querySelector("#sy-ed .warn-list"); if(wl) wl.innerHTML = syChecks(tdraft).map(function(w){ return '<div class="warn">' + escapeHtml(w) + "</div>"; }).join("");
      // a new trade entry moves the entries and exits not typed over with it
      if(k === "entry") refreshPos();
      var rEl = view.querySelector("#sy-ed .sy-r"); if(rEl){ var rr = syR(tdraft); rEl.className = "sy-r " + rCls(rr); rEl.textContent = rr === null ? "" : fmtR(rr); }
    });
    view.addEventListener("change", function(ev){
      var tg = ev.target; if(tg.tagName !== "SELECT" || !tdraft) return;
      if(tg.dataset.k === "account"){ tdraft.account = tg.value; return; }
      if(tg.dataset.pk === "how"){ var pos = tdraft.positions[+tg.dataset.pi]; if(pos){ pos.how = tg.value; pos.auto = false; } }
    });
    $("sy-csv").addEventListener("click", function(){
      var out = [["Date", "Type", "Box", "Bias", "Out of line", "What happened", "Trigger candle", "Direction", "Entry", "SL", "Result", "R", "Followed rules", "Skipped (in a trade)", "Notes"]];
      var set = {}; days().forEach(function(d){ set[d.date] = 1; }); log().forEach(function(e){ set[e.date] = 1; });
      Object.keys(set).sort().forEach(function(d){
        var r = days().filter(function(x){ return x.date === d; })[0];
        SY_SYSTEMS.forEach(function(sys){
          var c = r ? r.checks[sys.key] : { bias: "", off: [], outcome: "" }, t = tradesOn(d, sys.name);
          if(!t.length){ if(c.bias) out.push([d, r ? r.mode : "", sys.name, c.bias, c.off.join(" "), c.outcome, "", "", "", "", "", "", "", "", r ? r.notes : ""]); return; }
          t.forEach(function(e){ var dir = syDir(e);
            out.push([d, e.mode, sys.name, c.bias || e.bias, c.off.join(" "), c.outcome, e.candle, dir, e.entry, e.entry !== null && dir ? Math.round((e.entry + (dir === "Buy" ? -10 : 10)) * 100) / 100 : "", e.result, syR(e), e.rulesOk ? "Yes" : "No", e.skipped ? "Yes" : "No", e.notes]); });
        });
      });
      var csv = out.map(function(r){ return r.map(function(v){ v = v === null || v === undefined ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(","); }).join("\n");
      var url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      var a = document.createElement("a"); a.href = url; a.download = "systems-" + todayStr() + ".csv";
      document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url);
    });
    renderers.systems = function(){
      if(!date){
        var last = days().slice().sort(function(a, b){ return (b.updatedAt || 0) - (a.updatedAt || 0); })[0];
        var lt = log().slice().sort(function(a, b){ return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0); })[0];
        date = last ? last.date : lt ? lt.date : todayStr();
        $("sy-day-date").value = date;
      }
      renderAll();
    };
  })();

  btnWkPrev.addEventListener("click", function(){ weekOffset--; renderWeekly(); });
  btnWkNext.addEventListener("click", function(){ if(weekOffset < 0){ weekOffset++; renderWeekly(); } });

  // ---------- weekly summary: PDF / Excel ----------
  // The libraries are only downloaded the first time you export.
  var LIB_URLS = {
    xlsx: ["https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js"],
    pdf: [
      "https://cdn.jsdelivr.net/npm/jspdf@4.2.1/dist/jspdf.umd.min.js",
      "https://cdn.jsdelivr.net/npm/jspdf-autotable@5.0.8/dist/jspdf.plugin.autotable.min.js"
    ]
  };
  var scriptLoads = {};
  function loadScript(src){
    if(!scriptLoads[src]){
      scriptLoads[src] = new Promise(function(resolve, reject){
        var s = document.createElement("script");
        s.src = src;
        s.onload = resolve;
        s.onerror = function(){
          delete scriptLoads[src];
          reject(new Error("Couldn't download the export library. Check your connection and try again."));
        };
        document.head.appendChild(s);
      });
    }
    return scriptLoads[src];
  }
  function loadLibs(list){
    return list.reduce(function(p, src){ return p.then(function(){ return loadScript(src); }); }, Promise.resolve());
  }

  var BIAS_SHORT = { Bullish: "Bull", Bearish: "Bear", Ranging: "Rng" };

  // Everything both exports need, as plain values.
  function weekReport(){
    var range = shownWeekRange();
    var derived = deriveView();
    var w = weeklyStats(derived, range);
    var rows = derived.rows.filter(function(r){ var d = plDateOf(r.trade); return d >= range.start && d <= range.end; });
    var before = derived.rows.filter(function(r){ return plDateOf(r.trade) < range.start && r.calc.pl !== null; });
    var flowsBefore = sum(sortedFlows(viewS()).filter(function(f){ return f.date < range.start; }).map(flowAmount));
    var startBalance = round2(derived.account.base + flowsBefore + sum(before.map(function(r){ return r.calc.pl; })));
    var closed = rows.filter(function(r){ return r.calc.pl !== null; });
    var pls = closed.map(function(r){ return r.calc.pl; });

    return {
      range: range,
      who: (elUser.textContent || "").replace(/^ · /, "") + (multiAccount() ? " · " + (validActive() ? accountName(validActive()) : "All accounts") : ""),
      generated: todayStr(),
      summary: [
        ["Trades", w.trades],
        ["Ideas", w.ideas],
        ["Wins", closed.filter(function(r){ return resultOf(r.calc, r.trade) === "Win"; }).length],
        ["Losses", closed.filter(function(r){ return resultOf(r.calc, r.trade) === "Loss"; }).length],
        ["Breakeven", closed.filter(function(r){ return resultOf(r.calc, r.trade) === "BE"; }).length],
        [WEEK_WIN_RATE_LABEL, w.winRate === null ? null : pct1(w.winRate)],
        ["Net P/L ($)", w.closed ? w.net : null],
        ["Best trade ($)", pls.length ? Math.max.apply(null, pls) : null],
        ["Worst trade ($)", pls.length ? Math.min.apply(null, pls) : null],
        ["Balance at start ($)", startBalance],
        ["Balance at end ($)", round2(startBalance + (w.closed ? w.net : 0))]
      ],
      trades: rows.map(function(r){
        var t = r.trade, c = r.calc, b = t.bias;
        return {
          n: r.n, date: t.date, session: t.session, pair: t.pair, direction: t.direction, source: t.source,
          bias: [b.daily, b.h4, b.h1, b.m15].map(function(v){ return BIAS_SHORT[v] || "-"; }).join(" / "),
          entry: t.entry, stop: t.stopLoss, priceDp: c.spec.priceDp, slPips: c.slPips, lots: c.isOpen ? null : c.lots, pl: c.pl,
          idea: r.idea, result: resultOf(c, t),
          confirmation: t.confirmation, lesson: t.lesson,
          closes: c.closes
        };
      })
    };
  }

  function fileSlug(){ return APP_NAME.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trade-journal"; }
  function weekFileName(rep, ext){ return fileSlug() + "-week-" + rep.range.start + "." + ext; }

  function exportFailed(err){
    console.error("Weekly export failed", err);
    window.alert(errText(err));
  }

  function withBusy(btn, label, job){
    var old = btn.textContent;
    btn.disabled = true;
    btn.textContent = label;
    return job().catch(exportFailed).then(function(){
      btn.textContent = old;
      btn.disabled = false;
    });
  }

  // ---- Excel: Summary, Trades and Closes sheets ----
  function exportWeekXlsx(){
    var rep = weekReport();
    return loadLibs(LIB_URLS.xlsx).then(function(){
      var X = window.XLSX;
      var wb = X.utils.book_new();

      var summary = [
        [APP_NAME + " — weekly summary"],
        ["Week", rep.range.start + " to " + rep.range.end],
        ["Account", rep.who],
        ["Generated", rep.generated],
        []
      ].concat(rep.summary);
      var ws1 = X.utils.aoa_to_sheet(summary);
      // The win-rate label has no "(%)", so store it as a real percentage
      // (0.5 shown as 50.0%) rather than a bare 50.
      summary.forEach(function(row, r){
        if(row[0] !== WEEK_WIN_RATE_LABEL || row[1] === null) return;
        ws1[X.utils.encode_cell({ r: r, c: 1 })] = { t: "n", v: round2(row[1] * 10) / 1000, z: "0.0%" };
      });
      ws1["!cols"] = [{ wch: 36 }, { wch: 24 }];
      X.utils.book_append_sheet(wb, ws1, "Summary");

      var head = ["#", "Date", "Session", "Pair", "Direction", "Source", "Bias D/4H/1H/15M", "Entry", "Stop",
        "SL pips", "Lots", "P/L ($)", "Idea", "Result", "Confirmation", "Mistake / Lesson"];
      var body = rep.trades.map(function(t){
        return [t.n, t.date, t.session, t.pair, t.direction, t.source, t.bias, t.entry, t.stop,
          t.slPips, t.lots, t.pl, t.idea, t.result, t.confirmation, t.lesson];
      });
      var ws2 = X.utils.aoa_to_sheet([head].concat(body));
      ws2["!cols"] = [5, 11, 10, 9, 9, 13, 22, 9, 9, 8, 6, 9, 5, 7, 40, 40].map(function(w){ return { wch: w }; });
      X.utils.book_append_sheet(wb, ws2, "Trades");

      var closes = [["Trade #", "Date", "Type", "Price", "Lots", "Pips", "P/L ($)"]];
      rep.trades.forEach(function(t){
        t.closes.forEach(function(c){ closes.push([t.n, t.date, c.type, c.price, c.lots, c.pips, c.pl]); });
      });
      var ws3 = X.utils.aoa_to_sheet(closes);
      ws3["!cols"] = [8, 11, 11, 10, 7, 8, 9].map(function(w){ return { wch: w }; });
      X.utils.book_append_sheet(wb, ws3, "Closes");

      X.writeFile(wb, weekFileName(rep, "xlsx"));
    });
  }

  // ---- PDF: week stats, trades, closes, notes ----
  // The PDF's built-in font only covers basic Latin, so swap the few
  // symbols that would otherwise print as junk.
  function pdfText(v){
    if(v === null || v === undefined || v === "") return "-";
    return String(v)
      .replace(/[−–—]/g, "-").replace(/≤/g, "<=").replace(/≥/g, ">=")
      .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/…/g, "...")
      .replace(/[^\x09\x0A\x0D\x20-\xFF]/g, "?");
  }
  function pdfNum(v, dp){ return v === null || v === undefined ? "-" : Number(v).toFixed(dp); }
  function pdfUsd(v){ return v === null || v === undefined ? "-" : fmtUsd(v); }

  function exportWeekPdf(){
    var rep = weekReport();
    return loadLibs(LIB_URLS.pdf).then(function(){
      var doc = new window.jspdf.jsPDF({ orientation: "landscape", unit: "pt", format: "a4" });
      var GOLD = [20, 20, 24], INK = [255, 255, 255], GREEN = [22, 140, 80], RED = [200, 40, 55];
      var M = 36;
      var headStyles = { fillColor: GOLD, textColor: INK, fontStyle: "bold" };
      function plColor(data, col){
        if(data.section !== "body" || data.column.index !== col) return;
        var raw = data.row.raw[col];
        if(/^-\$/.test(raw)) data.cell.styles.textColor = RED;
        else if(/^\$/.test(raw) && raw !== "$0.00") data.cell.styles.textColor = GREEN;
      }

      doc.setFontSize(16);
      doc.text(pdfText(APP_NAME + " - Weekly Summary"), M, 40);
      doc.setFontSize(10);
      doc.setTextColor(90);
      doc.text(pdfText("Week " + rep.range.start + " to " + rep.range.end +
        (rep.who ? "   |   " + rep.who : "") + "   |   generated " + rep.generated), M, 56);
      doc.setTextColor(0);

      var summaryBody = rep.summary.map(function(s){
        var label = s[0], v = s[1];
        if(v === null) v = "-";
        else if(/\(\$\)/.test(label)) v = fmtUsd(v);
        else if(label === WEEK_WIN_RATE_LABEL) v = Number(v).toFixed(1) + "%";
        return [label.replace(/ \((\$|%)\)$/, ""), pdfText(v)];
      });
      doc.autoTable({
        startY: 70, margin: { left: M }, tableWidth: 300, theme: "grid",
        head: [["Week stats", ""]], body: summaryBody, headStyles: headStyles,
        styles: { fontSize: 9, cellPadding: 3 },
        didParseCell: function(data){ plColor(data, 1); }
      });
      var y = doc.lastAutoTable.finalY + 22;

      doc.autoTable({
        startY: y, margin: { left: M, right: M }, theme: "striped",
        head: [["#", "Date", "Session", "Pair", "Dir", "Source", "Bias D/4H/1H/15M", "Entry", "Stop",
          "SL pips", "Lots", "P/L", "Idea", "Result"]],
        body: rep.trades.map(function(t){
          return [t.n, t.date, pdfText(t.session), pdfText(t.pair), t.direction, pdfText(t.source), t.bias,
            pdfNum(t.entry, t.priceDp), pdfNum(t.stop, t.priceDp), pdfNum(t.slPips, 1), pdfNum(t.lots, 2), pdfUsd(t.pl),
            t.idea, t.result];
        }),
        headStyles: headStyles, styles: { fontSize: 8, cellPadding: 3 },
        didParseCell: function(data){ plColor(data, 11); }
      });

      var closeRows = [];
      rep.trades.forEach(function(t){
        t.closes.forEach(function(c){
          closeRows.push([t.n, t.date, pdfText(c.type), pdfNum(c.price, t.priceDp), pdfNum(c.lots, 2), pdfNum(c.pips, 1), pdfUsd(c.pl)]);
        });
      });
      if(closeRows.length){
        doc.autoTable({
          startY: doc.lastAutoTable.finalY + 20, margin: { left: M }, tableWidth: 480, theme: "striped",
          head: [["Trade #", "Date", "Close", "Price", "Lots", "Pips", "P/L"]], body: closeRows,
          headStyles: headStyles, styles: { fontSize: 8, cellPadding: 3 },
          didParseCell: function(data){ plColor(data, 6); }
        });
      }

      var notes = rep.trades.filter(function(t){ return t.confirmation.trim() || t.lesson.trim(); });
      if(notes.length){
        doc.autoTable({
          startY: doc.lastAutoTable.finalY + 20, margin: { left: M, right: M }, theme: "grid",
          head: [["#", "Confirmation", "Mistake / Lesson"]],
          body: notes.map(function(t){ return [t.n, pdfText(t.confirmation.trim()), pdfText(t.lesson.trim())]; }),
          headStyles: headStyles, styles: { fontSize: 8.5, cellPadding: 4, valign: "top" },
          columnStyles: { 0: { cellWidth: 30 } }
        });
      }

      doc.save(weekFileName(rep, "pdf"));
    });
  }

  btnWkPdf.addEventListener("click", function(){ withBusy(btnWkPdf, "Preparing…", exportWeekPdf); });
  btnWkXlsx.addEventListener("click", function(){ withBusy(btnWkXlsx, "Preparing…", exportWeekXlsx); });

  // ---------- export / import ----------
  // Backup files keep this id from when the app was called Callisto Journal,
  // so every backup made before the rename still imports.
  var EXPORT_APP = "callisto-journal";
  var EXPORT_VERSION = 3;

  document.getElementById("btn-export").addEventListener("click", function(){
    var payload = {
      app: EXPORT_APP,
      version: EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      settings: settings,
      trades: trades
    };
    var blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = fileSlug() + "-backup-" + todayStr() + ".json";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });

  // Returns an error message, or "" if the file is a version 3 backup.
  function importProblem(data){
    var isObject = data && typeof data === "object" && !Array.isArray(data);
    if(isObject && data.version === 2 && data.app === undefined){
      return "This backup is from the old version 2 of this journal. This version uses a different trade model and can only import its own version " + EXPORT_VERSION + " backups.";
    }
    var ok = isObject &&
      data.app === EXPORT_APP &&
      data.version === EXPORT_VERSION &&
      data.settings && typeof data.settings === "object" && !Array.isArray(data.settings) &&
      Array.isArray(data.trades) &&
      data.trades.every(function(t){ return t && typeof t === "object" && !Array.isArray(t); });
    return ok ? "" : "That file doesn't look like a journal backup (Johnson Journal or this journal, version " + EXPORT_VERSION + ").";
  }

  function importText(text){
    var data;
    try{
      data = JSON.parse(text);
    }catch(e){
      window.alert("That file isn't valid JSON. Import cancelled — nothing was changed.");
      return;
    }
    var problem = importProblem(data);
    if(problem){
      window.alert(problem + " Import cancelled — nothing was changed.");
      return;
    }
    var ok = window.confirm(
      "Importing will REPLACE all " + trades.length + " trade(s) and your settings with the " +
      data.trades.length + " trade(s) and settings from this file. This cannot be undone. Continue?"
    );
    if(!ok) return;

    trades = data.trades.map(normalizeTrade);
    settings = normalizeSettings(data.settings);
    saveTrades();
    saveSettings();
    expandedIds.clear();
    resetForm();
    showView("list");
    window.alert("Import complete: " + trades.length + " trade(s) loaded.");
  }

  var importFileInput = document.getElementById("import-file");
  document.getElementById("btn-import").addEventListener("click", function(){
    importFileInput.value = "";
    importFileInput.click();
  });
  importFileInput.addEventListener("change", function(){
    var file = importFileInput.files && importFileInput.files[0];
    if(!file) return;
    var reader = new FileReader();
    reader.onload = function(){ importText(String(reader.result)); };
    reader.readAsText(file);
  });

  // ---------- sign-in ----------
  var authScreen = document.getElementById("auth-screen");
  var authForm = document.getElementById("auth-form");
  var authLoading = document.getElementById("auth-loading");
  var authEmail = document.getElementById("auth-email");
  var authPassword = document.getElementById("auth-password");
  var authError = document.getElementById("auth-error");
  var authSubmit = document.getElementById("auth-submit");
  var btnSignOut = document.getElementById("btn-signout");
  var elUser = document.getElementById("user-email");

  // mode: "login" (form) or "loading" (spinner text). msg shows under the form.
  function showAuth(mode, msg){
    authScreen.hidden = false;
    authForm.hidden = mode !== "login";
    authLoading.hidden = mode !== "loading";
    authError.textContent = msg || "";
    authError.hidden = !msg;
    if(mode === "login") setTimeout(function(){ (authEmail.value ? authPassword : authEmail).focus(); }, 0);
  }
  function hideAuth(){ authScreen.hidden = true; }

  function clearJournal(){
    loaded = false;
    clearTimeout(settingsTimer);
    trades = [];
    settings = defaultSettings();
    cloudTrades = {};
    tradeSaving = tradeAgain = settingsSaving = settingsDirty = false;
    tradeError = settingsError = "";
    expandedIds.clear();
    resetForm();
    showView("list");
    refreshSync();
  }

  function loadJournal(){
    showAuth("loading");
    Promise.all([
      fetchAllTrades(),
      sb.from("settings").select("data").eq("user_id", userId).maybeSingle().then(check)
    ]).then(function(res){
      trades = res[0].map(function(r){
        return normalizeTrade(Object.assign({}, r.data, { id: r.id }));
      });
      cloudTrades = {};
      trades.forEach(function(t){ cloudTrades[t.id] = JSON.stringify(t); });
      var hadComFix = !!(res[1].data && res[1].data.data && res[1].data.data.fixMtComm);
      settings = normalizeSettings(res[1].data ? res[1].data.data : null);
      loaded = true;
      // One-time (22 Dec 2026): trades saved without an account (older Johnson Journal history) are stamped with
      // the account they've always counted on (the first one, AvaTrade), so they can never move to another account.
      var firstAcc = settings.accounts[0] ? settings.accounts[0].id : "", ids = settings.accounts.map(function(a){ return a.id; }), stamped = 0;
      if(firstAcc) trades.forEach(function(t){ if(ids.indexOf(t.account) === -1){ t.account = firstAcc; stamped++; } });
      if(stamped) saveTrades();
      if(!hadComFix) saveSettings();
      // One-time (24 Dec 2026): Gold ORB System backtest days 12 Aug – 11 Dec 2026 from the coded backtest (OANDA 1M data).
      // Only days not logged yet are added, so anything typed by hand stays as it is.
      if(settings.btFill < 1){
        fetch("bt-fill-1.json", { cache: "no-store" }).then(function(r){ return r.ok ? r.json() : null; }).then(function(data){
          if(!data || settings.btFill >= 1) return;
          var have = {}; (settings.sysDays || []).forEach(function(x){ have[x.date] = 1; });
          var add = (data.days || []).filter(function(x){ return !have[x.date]; }), addSet = {}, now = Date.now();
          add.forEach(function(x){ addSet[x.date] = 1; });
          settings.sysDays = (settings.sysDays || []).concat(add.map(function(x){
            return normalizeSysDay({ date: x.date, mode: "Backtest", checks: x.checks, notes: "Filled from the coded backtest (OANDA 1-minute data)", updatedAt: now }); }));
          settings.sysLog = (settings.sysLog || []).concat((data.log || []).filter(function(e){ return addSet[e.date]; }).map(function(e, k){
            return normalizeSysEntry(Object.assign({}, e, { mode: "Backtest", aligned: true, rulesOk: true, notes: "From the coded backtest", createdAt: now + k })); }));
          settings.btFill = 1;
          saveSettings();
          var cur = document.querySelector("nav.tabs button.active"); if(cur && renderers[cur.dataset.view]) renderers[cur.dataset.view]();
        }).catch(function(err){ console.warn("Backtest fill not loaded (will try again next time)", err); });
      }
      expandedIds.clear();
      resetForm();
      showView("list");
      hideAuth();
      refreshSync();
    }, function(err){
      console.error("Loading the journal failed", err);
      showAuth("login", "Signed in, but your journal couldn't be loaded: " + errText(err) + ". Check your connection and sign in again.");
      sb.auth.signOut();
    });
  }

  authForm.addEventListener("submit", function(ev){
    ev.preventDefault();
    authSubmit.disabled = true;
    authError.hidden = true;
    sb.auth.signInWithPassword({ email: authEmail.value.trim(), password: authPassword.value })
      .then(function(res){
        if(res.error){
          var bad = /invalid login credentials/i.test(res.error.message || "");
          showAuth("login", bad ? "Wrong email or password." : errText(res.error));
        }else{
          authPassword.value = "";
        }
      }, function(err){ showAuth("login", errText(err)); })
      .then(function(){ authSubmit.disabled = false; });
  });

  btnSignOut.addEventListener("click", function(){
    if(hasUnsaved() && !window.confirm("Some changes haven't reached the cloud yet. Sign out anyway and lose them?")) return;
    sb.auth.signOut();
  });

  // Not connected to Supabase yet: say so on the sign-in box and stop here.
  if(!sb){
    authScreen.hidden = false;
    authForm.hidden = true;
    authLoading.hidden = false;
    authLoading.innerHTML = CONFIGURED ?
      "Couldn't load the database library. Check your connection and reload the page." :
      "<strong>Almost there.</strong> Open <code>config.js</code> and paste in your Supabase project URL and publishable key, then reload.";
    return;
  }

  // Fires once on page load (INITIAL_SESSION) and on every sign-in/out.
  // Supabase calls must not run inside this callback, hence setTimeout.
  sb.auth.onAuthStateChange(function(event, session){
    var id = session && session.user ? session.user.id : null;
    setTimeout(function(){
      if(id && id !== userId){
        userId = id;
        elUser.textContent = session.user.email ? " · " + session.user.email : "";
        btnSignOut.hidden = false;
        loadJournal();
      }else if(!id && (userId !== null || event === "INITIAL_SESSION")){
        userId = null;
        elUser.textContent = "";
        btnSignOut.hidden = true;
        clearJournal();
        showAuth("login");
      }
    }, 0);
  });

  // ---------- All Systems: every system on one page (weekly scan, monthly health check, live / demo / off) ----------
  // Benchmarks = the coded backtests, 2020 - 11 Dec 2026, after the costs of the account each one trades on.
  // Gold ORB comes from its own tab's log; the bots' trades come in from their weekly CSV files.
  var HUB_SYSTEMS = [
    { key: "gold", name: "Gold ORB System", market: "XAUUSD · MTrading", unit: "R", file: "logged in the Gold ORB System tab", start: "Live",
      why: "Gold NY-open boxes, only when the EMAs line up on 4H/1H/30M/15M",
      bench: { avg: 0.178, sd: 0.895, win: 73.4, perYear: 140, maxDD: 8.4, streak: 3, worst50: -0.111, worst100: 0.032 } },
    { key: "jpy", name: "USDJPY Asia Box", market: "USDJPY · MTrading", unit: "R", file: "JpyAsia_trades.csv", start: "Live",
      why: "Tokyo range (19:00-00:00 NY) breakout, carried into London and New York",
      bench: { avg: 0.108, sd: 1.313, win: 46.2, perYear: 255, maxDD: 16.0, streak: 10, worst50: -0.281, worst100: -0.100 } },
    { key: "gotobi", name: "Gotobi USDJPY", market: "USDJPY · MTrading", unit: "R", file: "Gotobi_trades.csv", start: "Live",
      why: "Japanese importers buy dollars into the 9:55 Tokyo fix on the 5th/10th/.../30th; sold at 09:55, out at 10:30 Tokyo",
      bench: { avg: 0.264, sd: 1.221, win: 56.0, perYear: 50, maxDD: 8.6, streak: 7, worst50: 0.001, worst100: 0.088 } },
    { key: "nqvwap", name: "NQ VWAP Pullback", market: "MNQ · AvaFutures", unit: "R", file: "NQVwap_trades.csv", start: "Demo",
      why: "Confirmed break of the 1st VWAP band, bought on the pullback; health reads the #1 trades (max 1 a day)",
      bench: { avg: 0.074, sd: 0.782, win: 73.7, perYear: 193, maxDD: 11.2, streak: 5, worst50: -0.205, worst100: -0.052 } },
    { key: "nqnoise", name: "NQ Noise Area", market: "MNQ · AvaFutures", unit: "day moves", file: "NQNoise_trades.csv", start: "Demo",
      why: "Moves beyond the normal distance from the open run into the close (Zarattini 2024)",
      bench: { avg: 0.060, sd: 0.725, win: 41.4, perYear: 227, maxDD: 13.6, streak: 10, worst50: -0.175, worst100: -0.120 } }
  ];
  var HUB_STATUS = ["Live", "Demo", "Off"];
  var HUB_NQ_COST = 0.73;        // futures cost per trade (points) used when a noise CSV has no after-cost column
  function hubSys(k){ return HUB_SYSTEMS.filter(function(s){ return s.key === k; })[0] || null; }
  function hubStatus(k){
    var st = (settings.sysStatus || {})[k], sys = hubSys(k);
    return st && HUB_STATUS.indexOf(st.status) >= 0 ? st : { status: sys ? sys.start : "Demo", since: "", history: [] };
  }
  // Trades of one system, oldest first: [{date, r, no, mode}]
  function hubTrades(k){
    if(k === "gold"){
      return syTrades((settings.sysLog || []).filter(function(e){ return e.mode !== "Backtest"; }))
        .map(function(e){ return { date: e.date, r: syR(e), no: 1, mode: "Live", t: e.candle || "" }; })
        .filter(function(x){ return x.r !== null && !isNaN(x.r); })
        .sort(function(a, b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.t < b.t ? -1 : 1); });
    }
    return (settings.botTrades || []).filter(function(x){ return x.sys === k; })
      .sort(function(a, b){ return a.date < b.date ? -1 : a.date > b.date ? 1 : (a.time < b.time ? -1 : a.time > b.time ? 1 : a.no - b.no); });
  }
  // The trades a system is judged on: its live record while Live, its demo record while on Demo/Off;
  // for NQ VWAP only the #1 trades (the max-1 version).
  function hubEvalSet(k){
    var st = hubStatus(k), mode = st.status === "Live" ? "Live" : "Demo";
    return hubTrades(k).filter(function(x){ return x.mode === mode && (k !== "nqvwap" || x.no === 1); });
  }
  function hubStats(list){
    var r = list.map(function(x){ return x.r; }), n = r.length, sum = 0, peak = 0, eq = 0, maxDD = 0, run = 0, worstRun = 0, wins = 0;
    r.forEach(function(v){ sum += v; eq += v; if(eq > peak) peak = eq; if(peak - eq > maxDD) maxDD = peak - eq;
      if(v < -0.02){ run++; if(run > worstRun) worstRun = run; } else if(v > 0.02) run = 0; if(v > 0) wins++; });
    function lastAvg(m){ if(n < m) return null; var s = 0; for(var i = n - m; i < n; i++) s += r[i]; return s / m; }
    return { n: n, avg: n ? sum / n : null, tot: sum, win: n ? wins / n * 100 : null, maxDD: maxDD, curDD: peak - eq, run: run, worstRun: worstRun,
             last50: lastAvg(50), last100: lastAvg(100), lastDate: n ? list[n - 1].date : "" };
  }
  // The rules, fixed in advance from each system's own backtest. Never a size change on a hunch.
  function hubVerdict(k){
    var sys = hubSys(k), b = sys.bench, st = hubStatus(k), list = hubEvalSet(k), s = hubStats(list), why = [];
    var u = sys.unit === "R" ? "R" : " day moves", f = function(v){ return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + u; };
    var streakCut = Math.ceil(1.5 * b.streak);
    if(st.status === "Off") return { code: "off", label: "Off", s: s, why: ["Switched off" + (st.since ? " on " + st.since : "") + "."] };
    if(st.status === "Live"){
      var demo = false;
      if(s.curDD > 1.5 * b.maxDD) why.push("drawdown " + f(-s.curDD) + " is past 1.5× the backtest's worst (" + f(-1.5 * b.maxDD) + ")"), demo = true;
      if(s.last100 !== null && s.last100 < b.worst100) why.push("last 100 trades average " + f(s.last100) + ", worse than any 100 in the backtest (" + f(b.worst100) + ")"), demo = true;
      if(s.run > streakCut) why.push(s.run + " losses in a row, past 1.5× the backtest's longest run (" + b.streak + ")"), demo = true;
      if(demo) return { code: "bad", label: "Move to demo", s: s, why: why };
      if(s.curDD > b.maxDD) why.push("drawdown " + f(-s.curDD) + " is past the backtest's worst (" + f(-b.maxDD) + ")");
      if(s.last50 !== null && s.last50 < b.worst50) why.push("last 50 trades average " + f(s.last50) + ", below the backtest's worst 50 (" + f(b.worst50) + ")");
      if(b.streak && s.run >= b.streak) why.push(s.run + " losses in a row, as long as the backtest's longest run");
      if(s.n >= 50 && s.win < b.win - 10) why.push("win rate " + s.win.toFixed(0) + "%, more than 10 points under the backtest's " + b.win.toFixed(0) + "%");
      if(s.n >= 30 && s.avg < b.avg - 2 * b.sd / Math.sqrt(s.n)) why.push("average " + f(s.avg) + " is below the backtest's expected range");
      if(why.length) return { code: "warn", label: "Watch", s: s, why: why };
      if(s.n < 20) return { code: "wait", label: "Not enough yet", s: s, why: [s.n + " live trades so far; the checks get meaningful from about 20-30."] };
      return { code: "ok", label: "Healthy", s: s, why: ["Within every limit the backtest sets."] };
    }
    // Demo: when is it ready for real money? 100 trades for a new system, 50 since it was taken off live.
    var wasLive = (st.history || []).some(function(h){ return h.from === "Live"; });
    var since = st.since || "", set = wasLive && since ? list.filter(function(x){ return x.date >= since; }) : list, d = hubStats(set);
    var need = wasLive ? 50 : 100;
    if(d.n < need) return { code: "wait", label: "Keep on demo", s: s, why: [d.n + " of " + need + " demo trades" + (wasLive ? " since it came off live" : "") + "."] };
    if(d.avg < b.avg / 2) why.push("demo average " + f(d.avg) + " is under half the backtest's (" + f(b.avg / 2) + ")");
    if(d.curDD > b.maxDD) why.push("demo drawdown " + f(-d.curDD) + " is past the backtest's worst");
    if(why.length) return { code: "warn", label: "Keep on demo", s: s, why: why };
    return { code: "ok", label: "Ready for live", s: s, why: [d.n + " demo trades averaging " + f(d.avg) + " (at least half the backtest's), drawdown within limits." + (k.indexOf("nq") === 0 ? " Check the live fills and costs are at or under the tested cost first." : "")] };
  }
  var HUB_CODE_CLS = { ok: "hc-ok", warn: "hc-warn", bad: "hc-bad", wait: "hc-wait", off: "hc-wait" };

  // ---- bot CSV import ----
  function hubSplitCsv(text){
    return String(text || "").replace(/\r/g, "").split("\n").filter(function(l){ return l.trim(); }).map(function(line){
      var out = [], cur = "", q = false;
      for(var i = 0; i < line.length; i++){ var ch = line[i];
        if(q){ if(ch === '"' && line[i + 1] === '"'){ cur += '"'; i++; } else if(ch === '"') q = false; else cur += ch; }
        else if(ch === '"') q = true; else if(ch === "," || ch === ";" || ch === "\t"){ out.push(cur.trim()); cur = ""; } else cur += ch; }
      out.push(cur.trim()); return out; });
  }
  // Returns { sys, rows:[trade], skipped } or { error }
  function hubParseCsv(text, mode){
    var rows = hubSplitCsv(text); if(rows.length < 2) return { error: "No trades in that file." };
    var h = rows[0].map(function(x){ return x.toLowerCase(); }), col = function(name){ return h.indexOf(name); };
    var sys = col("box pips") >= 0 ? "jpy" : col("reached (best r)") >= 0 ? "nqvwap" : col("typical day move (pts)") >= 0 ? "nqnoise" : col("date tokyo") >= 0 ? "gotobi" : null;
    if(!sys) return { error: "Not a bot file (expected JpyAsia_trades.csv, Gotobi_trades.csv, NQVwap_trades.csv or NQNoise_trades.csv)." };
    var num = function(v){ var x = parseFloat(v); return isNaN(x) ? null : x; }, out = [], skipped = 0;
    if(sys === "gotobi"){   // one line per Gotobi day; only "traded" lines are trades (skips: spread, record only)
      rows.slice(1).forEach(function(c){
        var date = String(c[col("date tokyo")] || "").replace(/\./g, "-").slice(0, 10), act = String(c[col("action")] || "").toLowerCase();
        if(!/^\d{4}-\d{2}-\d{2}$/.test(date) || act.indexOf("traded") !== 0){ skipped++; return; }
        var t = { sys: sys, date: date, dir: "SELL", mode: mode, no: 1, time: "09:55", r: num(c[col("r")]), rGross: null, net: num(c[col("net $")]),
          log: { entry: num(c[col("entry")]), exit: num(c[col("exit")]), pips: num(c[col("pips")]), lots: num(c[col("lots")]), why: act } };
        if(t.r === null){ skipped++; return; }
        t.key = "gotobi|" + date; out.push(t);
      });
      return { sys: sys, rows: out, skipped: skipped };
    }
    rows.slice(1).forEach(function(c){
      var date = (c[col("date ny")] || "").slice(0, 10); if(!/^\d{4}-\d{2}-\d{2}$/.test(date)){ skipped++; return; }
      var dir = (c[col("direction")] || "").toUpperCase(); if(dir !== "BUY" && dir !== "SELL"){ skipped++; return; }   // "none" = no breakout that day
      var t = { sys: sys, date: date, dir: dir, mode: mode, no: 1, time: "", r: null, rGross: null, net: num(c[col("net $")]) };
      if(sys === "jpy"){ t.r = num(c[col("r after costs")]); t.time = c[col("entry")] || "";
        t.log = { lo: num(c[col("box low")]), hi: num(c[col("box high")]), entry: num(c[col("entry")]), exit: num(c[col("exit")]), pips: num(c[col("pips")]),
          lots: num(c[col("lots")]), why: c[col("exit reason")] || "" }; }
      if(sys === "nqvwap"){ t.no = num(c[col("trade no")]) || 1; t.time = c[col("entry time (server)")] || ""; t.r = num(c[col("r after costs")]); t.rGross = num(c[col("r before costs")]); }
      if(sys === "nqnoise"){ t.no = num(c[col("trade no")]) || 1; t.time = c[col("entry time (server)")] || "";
        var unit = num(c[col("typical day move (pts)")]), pts = num(c[col("points (before costs)")]), ac = col("result after costs (day moves)");
        t.rGross = num(c[col("result in day moves")]);
        t.r = ac >= 0 && num(c[ac]) !== null ? num(c[ac]) : (unit ? (pts - HUB_NQ_COST) / unit : null); }
      if(t.r === null){ skipped++; return; }
      t.key = sys + "|" + date + "|" + t.no + "|" + t.time + "|" + dir; out.push(t);
    });
    return { sys: sys, rows: out, skipped: skipped };
  }
  // Live USDJPY Asia Box days -> Trade Log, one trade per day: Own Trade tagged with the system, on the MTrading account,
  // with the bot's own net $ (commission and swap included) so the journal balance matches MT5. Skips days already there.
  var syApi;   // (no initial value: the Gold ORB System tab sets it earlier in the file) set by the Gold ORB System tab: { send(entry) -> Trade Log ids, refresh() }
  function hubMtAccount(){ return (settings.accounts || []).filter(function(a){ return /mtrading/i.test(a.name || ""); })[0] || (settings.accounts || [])[0] || null; }
  // "2026.12.30 02:52" (PC = SA time, UTC+2) -> the MTrading server's day (UTC+0), which MT5's history uses
  var MT_SERVER_BEHIND_SA_H = 2;
  function hubServerDay(s){
    var m = /^(\d{4})[.-](\d{2})[.-](\d{2})[ T](\d{2}):(\d{2})/.exec(String(s || "").trim()); if(!m) return "";
    var d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - MT_SERVER_BEHIND_SA_H * 3600e3);
    return d.toISOString().slice(0, 10);
  }
  function hubGoldKind(text){
    var h = (hubSplitCsv(String(text || "").split("\n")[0])[0] || []).map(function(x){ return x.toLowerCase(); });
    return h.indexOf("trade id") >= 0 && h.indexOf("tp level") >= 0 ? "trades" : h.indexOf("box start (pc time)") >= 0 ? "boxes" : "";
  }
  // GoldSystems_boxes.csv: one line per box per day -> the day log's bias and outcome for each box (Live).
  // Returns the box high/low per "date|system" for the trades file.
  function hubGoldBoxes(text, out){
    var rows = hubSplitCsv(text), h = (rows[0] || []).map(function(x){ return x.toLowerCase(); }), col = function(n){ return h.indexOf(n); };
    var levels = {}, days = settings.sysDays || (settings.sysDays = []), touched = {};
    rows.slice(1).forEach(function(c){
      var date = (c[col("date (ny)")] || "").slice(0, 10), sys = SY_SYSTEMS.filter(function(x){ return x.name === c[col("system")]; })[0];
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date) || !sys) return;
      var hi = parseFloat(c[col("box high")]), lo = parseFloat(c[col("box low")]);
      if(!isNaN(hi) && !isNaN(lo)) levels[date + "|" + sys.name] = { hi: hi, lo: lo };
      var word = String(c[col("bias")] || "").toUpperCase(), trig = String(c[h.map(function(x){ return x.indexOf("triggers") === 0; }).indexOf(true)] || "").toLowerCase();   // its header has commas in it, so find it by its start
      if(word === "MISSED") return;                       // bot wasn't running at the box start: leave the day as it is
      var rec = days.filter(function(x){ return x.date === date; })[0];
      if(!rec){ rec = normalizeSysDay({ date: date, mode: "Live" }); days.push(rec); }
      rec.mode = "Live";
      var ch = rec.checks[sys.key];
      ch.bias = word === "UP" ? "Up" : word === "DOWN" ? "Down" : "No bias";
      ch.outcome = ch.bias === "No bias" ? "No bias" : /traded/.test(trig) ? "Traded" : /still at risk/.test(trig) ? "Skipped (in a trade)" : "No trigger";
      rec.updatedAt = Date.now(); touched[date] = 1;
    });
    settings.sysDays = normalizeSysDays(days);
    out.days = Object.keys(touched).length;
    return levels;
  }
  // GoldSystems_trades.csv: one line per part -> one Gold ORB System entry per trade (5 positions with MT5's fills,
  // exits and how each closed) and its 5 Trade Log parts with MT5's own net $. Re-importing updates the same ones.
  function hubGoldTrades(text, levels, out){
    var rows = hubSplitCsv(text), h = (rows[0] || []).map(function(x){ return x.toLowerCase(); }), col = function(n){ return h.indexOf(n); };
    var groups = {}, order = [];
    rows.slice(1).forEach(function(c){
      var id = c[col("trade id")]; if(!id) return;
      var num = function(n){ var x = parseFloat(c[col(n)]); return isNaN(x) ? null : x; };
      if(!groups[id]){ groups[id] = { id: id, date: (c[col("date ny")] || "").slice(0, 10), system: c[col("system")], dir: String(c[col("direction")]).toUpperCase() === "SELL" ? "Sell" : "Buy",
        candle: c[col("trigger candle (pc time)")] || "", parts: [] }; order.push(id); }
      groups[id].parts.push({ part: num("part") || groups[id].parts.length + 1, entry: num("entry"), lots: num("lots"), exit: num("exit"),
        open: String(c[col("status")]).toLowerCase() !== "closed", how: c[col("how")] || "", net: num("net $"), closeDay: hubServerDay(c[col("exit time (pc)")]) });
    });
    var log = settings.sysLog || (settings.sysLog = []), acc = hubMtAccount(), added = 0, updated = 0;
    order.forEach(function(id){
      var g = groups[id], sys = SY_SYSTEMS.filter(function(x){ return x.name === g.system; })[0];
      if(!sys || !/^\d{4}-\d{2}-\d{2}$/.test(g.date)) return;
      g.parts.sort(function(a, b){ return a.part - b.part; });
      var mins = function(t){ var m = /^(\d{2}):(\d{2})$/.exec(t || ""); return m ? +m[1] * 60 + +m[2] : 9999; };
      var e = log.filter(function(x){ return x.botGid === id; })[0];
      var hand = e ? [] : log.filter(function(x){ return !x.botGid && x.mode === "Live" && x.date === g.date && x.system === g.system && (!syDir(x) || syDir(x) === g.dir); })
        .sort(function(a, b){ return Math.abs(mins(a.candle) - mins(g.candle)) - Math.abs(mins(b.candle) - mins(g.candle)); });
      if(!e && hand.length){ e = hand[0]; out.adopted = (out.adopted || 0) + 1; }   // logged by hand earlier: this one gets MT5's numbers
      var isNew = !e, lv = levels[g.date + "|" + g.system];
      if(isNew){ e = normalizeSysEntry({ date: g.date, system: g.system, mode: "Live", createdAt: Date.now() }); log.push(e); }
      e.botGid = id; e.mode = "Live"; e.bias = g.dir === "Buy" ? "Up" : "Down"; e.aligned = true; e.rulesOk = true;
      if(/^\d{2}:\d{2}$/.test(g.candle)) e.candle = g.candle;
      if(lv){ e.orbHigh = lv.hi; e.orbLow = lv.lo; }
      e.entry = g.parts[0].entry; if(acc) e.account = acc.id;
      e.positions = g.parts.slice(0, 5).map(function(p){
        var how = p.open ? "Running" : (SY_HOW.indexOf(p.how) >= 0 ? p.how : "Force Close");
        return { entry: p.entry, entryAuto: false, lots: p.lots, exit: p.open ? null : p.exit, how: how, auto: false }; });
      // the day log's result label (R itself comes from the real fills and exits)
      if(e.positions.some(function(p){ return p.how === "Running"; })) e.result = "";
      else {
        var top = 0, sgn = g.dir === "Buy" ? 1 : -1;
        e.positions.forEach(function(p){ var m = /^TP([1-5])$/.exec(p.how); if(m) top = Math.max(top, +m[1]); });
        if(top === 5) e.result = "TP5 (+500)";
        else if(top === 4){
          var run = e.positions.filter(function(p){ return p.how === "Trail SL" && p.exit !== null && p.entry !== null; })[0];
          var rp = run ? (run.exit - run.entry) * sgn / 0.1 : 100;
          e.result = "TP4, runner out at +" + [100, 150, 200].reduce(function(b, x){ return Math.abs(x - rp) < Math.abs(b - rp) ? x : b; }, 100);
        }
        else if(top >= 1) e.result = "TP" + top + " then BE";
        else e.result = e.positions.some(function(p){ return p.how === "SL"; }) ? "Straight SL" : "Closed early";
      }
      e.updatedAt = Date.now();
      if(syApi){
        e.logIds = syApi.send(e);
        g.parts.slice(0, 5).forEach(function(p, i){
          var t = trades.filter(function(x){ return x.id === e.logIds[i]; })[0]; if(!t) return;
          if(!p.open && p.net !== null) t.netUsd = p.net; else delete t.netUsd;
          if(!p.open && p.closeDay && p.closeDay > t.date) t.closeDate = p.closeDay; else delete t.closeDate;
        });
      }
      if(isNew) added++; else updated++;
    });
    settings.sysLog = normalizeSysLog(log);
    if(syApi && order.length) saveTrades();
    out.added = added; out.updated = updated;
  }
  var JPY_SYSTEM = "USDJPY Asia Box", GOTOBI_SYSTEM = "Gotobi USDJPY";
  // Live Gotobi days -> Trade Log: one Own Trade a day (Sell USDJPY at 02:55 SAST = 09:55 Tokyo), MT5's own net $.
  // A Gotobi trade typed by hand that day (USDJPY sell between 02:30 and 03:30) is taken over instead of doubled.
  function hubGotobiToTradeLog(rows){
    var have = {}, now = Date.now(), n = 0, acc = hubMtAccount();
    hubGotobiToTradeLog.adopted = 0;
    trades.forEach(function(t){ if(t.botKey) have[t.botKey] = 1; });
    if(!(settings.pairs || []).some(function(p){ return p.pair === "USDJPY"; })) settings.pairs.push({ pair: "USDJPY", pipSize: 0.01, usdPerPip: 6.4 });
    rows.forEach(function(r){
      var L = r.log; if(!L || have[r.key] || L.entry === null || L.exit === null || !L.lots) return;
      var type = /stop/.test(L.why) || (L.pips !== null && L.pips <= -9.5) ? "SL" : "Force Close";
      var rec = { updatedAt: now + n, source: "Own Trade", system: GOTOBI_SYSTEM, account: acc ? acc.id : "", pair: "USDJPY", direction: "Sell",
        date: r.date, time: "02:55", session: sessionForEntry(r.date, "02:55"), entry: L.entry, stopLoss: Math.round((L.entry + 0.10) * 1000) / 1000,
        closes: [{ type: type, price: L.exit, lots: L.lots }], status: "Closed", netUsd: r.net, botKey: r.key };
      var hand = trades.filter(function(t){ return !t.botKey && t.pair === "USDJPY" && t.date === r.date && t.direction === "Sell" && (t.time || "") >= "02:30" && (t.time || "") <= "03:30"; })[0];
      if(hand){ var i0 = trades.indexOf(hand); trades[i0] = normalizeTrade(Object.assign({}, hand, rec)); hubGotobiToTradeLog.adopted++; }
      else trades.push(normalizeTrade(Object.assign({ id: makeId(), createdAt: now + n, confirmation: GOTOBI_SYSTEM + " · 09:55 Tokyo fix sell", newIdea: true, lesson: "" }, rec)));
      have[r.key] = 1; n++;
    });
    if(n) saveTrades();
    return n;
  }
  function hubJpyToTradeLog(rows){
    var have = {}, now = Date.now(), n = 0;
    hubJpyToTradeLog.adopted = 0;
    trades.forEach(function(t){ if(t.botKey) have[t.botKey] = 1; });
    if(!(settings.pairs || []).some(function(p){ return p.pair === "USDJPY"; })) settings.pairs.push({ pair: "USDJPY", pipSize: 0.01, usdPerPip: 6.4 });
    var acc = (settings.accounts || []).filter(function(a){ return /mtrading/i.test(a.name || ""); })[0] || (settings.accounts || [])[0];
    rows.forEach(function(r){
      var L = r.log; if(!L || have[r.key] || L.entry === null || L.exit === null || !L.lots) return;
      var buy = r.dir === "BUY", why = String(L.why).toLowerCase();
      var type = /13:30|close/.test(why) && !/stop/.test(why) ? "Force Close" : (L.pips !== null && L.pips > 0 ? "Trail SL" : "SL");
      var hand = trades.filter(function(t){ return !t.botKey && t.pair === "USDJPY" && t.date === r.date && t.direction === (buy ? "Buy" : "Sell") && t.system !== GOTOBI_SYSTEM && !((t.time || "") >= "02:30" && (t.time || "") <= "03:30"); })[0];
      if(hand){   // logged by hand earlier: keep it (and its notes), give it MT5's numbers
        var i0 = trades.indexOf(hand);
        trades[i0] = normalizeTrade(Object.assign({}, hand, { updatedAt: now + n, source: "Own Trade", system: JPY_SYSTEM, account: acc ? acc.id : hand.account,
          entry: L.entry, stopLoss: buy ? L.lo : L.hi, closes: [{ type: type, price: L.exit, lots: L.lots }], status: "Closed", netUsd: r.net, botKey: r.key }));
        have[r.key] = 1; n++; hubJpyToTradeLog.adopted++;
        return;
      }
      trades.push(normalizeTrade({
        id: makeId(), createdAt: now + n, updatedAt: now + n, date: r.date, time: "", session: "",
        pair: "USDJPY", direction: buy ? "Buy" : "Sell", source: "Own Trade", system: JPY_SYSTEM, account: acc ? acc.id : "",
        entry: L.entry, stopLoss: buy ? L.lo : L.hi,
        confirmation: JPY_SYSTEM + " · box " + L.lo + " – " + L.hi + " · " + (L.why || "closed"),
        closes: [{ type: type, price: L.exit, lots: L.lots }], status: "Closed", newIdea: true,
        netUsd: r.net, botKey: r.key, lesson: ""
      }));
      have[r.key] = 1; n++;
    });
    if(n) saveTrades();
    return n;
  }
  function normalizeBotTrades(v){
    return (Array.isArray(v) ? v : []).filter(function(t){ return t && hubSys(t.sys) && /^\d{4}-\d{2}-\d{2}$/.test(t.date || "") && typeof t.r === "number" && isFinite(t.r); })
      .map(function(t){ return { sys: t.sys, date: t.date, dir: t.dir === "SELL" ? "SELL" : "BUY", mode: t.mode === "Live" ? "Live" : "Demo", no: Number(t.no) || 1,
        time: String(t.time || "").slice(0, 20), r: Math.round(t.r * 1000) / 1000, rGross: typeof t.rGross === "number" ? Math.round(t.rGross * 1000) / 1000 : null,
        net: typeof t.net === "number" ? Math.round(t.net * 100) / 100 : null, key: String(t.key || "").slice(0, 80) }; }).slice(-20000);
  }
  function normalizeSysStatus(v){
    var o = {}; v = v && typeof v === "object" ? v : {};
    HUB_SYSTEMS.forEach(function(sys){ var s = v[sys.key]; if(!s || HUB_STATUS.indexOf(s.status) < 0) return;
      o[sys.key] = { status: s.status, since: /^\d{4}-\d{2}-\d{2}$/.test(s.since || "") ? s.since : "",
        history: (Array.isArray(s.history) ? s.history : []).filter(function(h){ return h && HUB_STATUS.indexOf(h.to) >= 0; }).slice(-50)
          .map(function(h){ return { date: String(h.date || "").slice(0, 10), from: HUB_STATUS.indexOf(h.from) >= 0 ? h.from : "", to: h.to, reason: String(h.reason || "").slice(0, 300) }; }) }; });
    return o;
  }

  (function(){
    function $(id){ return document.getElementById(id); }
    var win = 7;
    function fmt(v, unit){ if(v === null || v === undefined || isNaN(v)) return "—"; return (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(2) + (unit === "R" ? "R" : " dm"); }
    function cls(v){ return v > 0 ? "pos" : v < 0 ? "neg" : ""; }
    function addDays(date, n){ var d = parseLocalDate(date); d.setDate(d.getDate() + n); return fmtDateLocal(d); }
    function render(){
      var today = todayStr(), from = addDays(today, -(win - 1)), from28 = addDays(today, -27);
      $("hub-win").innerHTML = [[7, "Last 7 days"], [28, "Last 28 days"]].map(function(w){ return '<button type="button" class="bt-chip' + (win === w[0] ? " on" : "") + '" data-hubwin="' + w[0] + '">' + w[1] + "</button>"; }).join("");
      $("hub-scan").innerHTML = '<div class="table-wrap"><table class="bt-table hub-table"><thead><tr><th>System</th><th>Status</th><th>Trades</th><th>Result</th><th>Last 28 days</th><th>Total</th><th>Drawdown now · limit</th><th>Losses in a row · longest tested</th><th>Health</th></tr></thead><tbody>' +
        HUB_SYSTEMS.map(function(sys){
          var st = hubStatus(sys.key), v = hubVerdict(sys.key), set = hubEvalSet(sys.key), s = v.s;
          var wk = set.filter(function(x){ return x.date >= from && x.date <= today; }), m4 = set.filter(function(x){ return x.date >= from28 && x.date <= today; });
          var sum = function(a){ return a.reduce(function(t, x){ return t + x.r; }, 0); };
          return "<tr><td><b>" + escapeHtml(sys.name) + '</b><div class="hint">' + escapeHtml(sys.market) + '</div></td><td><span class="hub-st hub-st-' + st.status.toLowerCase() + '">' + st.status + "</span></td><td>" + wk.length +
            '</td><td class="' + cls(sum(wk)) + '">' + (wk.length ? fmt(sum(wk), sys.unit) : "—") + '</td><td class="' + cls(sum(m4)) + '">' + (m4.length ? fmt(sum(m4), sys.unit) : "—") +
            '</td><td class="' + cls(s.tot) + '">' + (s.n ? fmt(s.tot, sys.unit) + ' <span class="hint">(' + s.n + ")</span>" : "—") + "</td><td>" + (s.n ? fmt(-s.curDD, sys.unit) : "—") + " · " + fmt(-1.5 * sys.bench.maxDD, sys.unit) +
            "</td><td>" + s.run + " · " + sys.bench.streak + '</td><td><span class="hc-pill ' + HUB_CODE_CLS[v.code] + '">' + v.label + "</span></td></tr>"; }).join("") + "</tbody></table></div>" +
        '<div class="hint">Each system is read on its live trades while Live, on its demo trades while on Demo. "dm" = typical day moves (the noise-area system\'s unit). The limit is 1.5× the worst backtest drawdown.</div>';
      $("hub-cards").innerHTML = HUB_SYSTEMS.map(function(sys){
        var b = sys.bench, st = hubStatus(sys.key), v = hubVerdict(sys.key), s = v.s, n = s.n;
        var lo = n ? b.avg - 2 * b.sd / Math.sqrt(n) : null, hi = n ? b.avg + 2 * b.sd / Math.sqrt(n) : null;
        var row = function(label, live, tested, note){ return "<tr><td>" + label + "</td><td>" + live + "</td><td>" + tested + '</td><td class="hint">' + (note || "") + "</td></tr>"; };
        var extra = "";
        if(sys.key === "nqvwap"){
          var two = hubTrades("nqvwap").filter(function(x){ return x.no === 2 && x.mode === (st.status === "Live" ? "Live" : "Demo"); }), t2 = hubStats(two);
          extra = row("#2 trades of the day", t2.n ? fmt(t2.avg, "R") + " (" + t2.n + ")" : "—", "+0.06 then −0.03R", "if these stay flat or negative, max 1 a day is the version to keep");
        }
        var hist = (st.history || []).slice(-6).reverse().map(function(h){ return "<li>" + escapeHtml(h.date + ": " + (h.from || "—") + " → " + h.to + (h.reason ? " (" + h.reason + ")" : "")) + "</li>"; }).join("");
        return '<div class="hub-card"><div class="hub-card-head"><div><b>' + escapeHtml(sys.name) + '</b> <span class="hub-st hub-st-' + st.status.toLowerCase() + '">' + st.status + '</span><div class="hint">' + escapeHtml(sys.market + " · " + sys.why) + "</div></div>" +
          '<span class="hc-pill ' + HUB_CODE_CLS[v.code] + '">' + v.label + "</span></div>" +
          '<ul class="hub-why">' + v.why.map(function(w){ return "<li>" + escapeHtml(w.charAt(0).toUpperCase() + w.slice(1)) + "</li>"; }).join("") + "</ul>" +
          '<div class="table-wrap"><table class="mini-table hub-cmp"><thead><tr><th></th><th>' + (st.status === "Live" ? "Live" : "Demo") + '</th><th>Backtest</th><th></th></tr></thead><tbody>' +
          row("Trades", n, Math.round(b.perYear / 12) + " a month", s.lastDate ? "last on " + s.lastDate : "") +
          row("Average per trade", fmt(s.avg, sys.unit), fmt(b.avg, sys.unit), n >= 10 ? "normal range for " + n + " trades: " + fmt(lo, sys.unit) + " to " + fmt(hi, sys.unit) : "") +
          row("Win rate", s.win === null ? "—" : s.win.toFixed(0) + "%", b.win.toFixed(0) + "%", "") +
          row("Last 50 trades", fmt(s.last50, sys.unit), "worst seen " + fmt(b.worst50, sys.unit), "") +
          row("Last 100 trades", fmt(s.last100, sys.unit), "worst seen " + fmt(b.worst100, sys.unit), "") +
          row("Drawdown now · worst", n ? fmt(-s.curDD, sys.unit) + " · " + fmt(-s.maxDD, sys.unit) : "—", fmt(-b.maxDD, sys.unit), "move to demo past " + fmt(-1.5 * b.maxDD, sys.unit)) +
          row("Losses in a row now · worst", s.run + " · " + s.worstRun, String(b.streak), "move to demo past " + Math.ceil(1.5 * b.streak)) + extra +
          "</tbody></table></div>" +
          '<div class="hub-status-ctl"><span class="hint">Set status:</span>' + HUB_STATUS.map(function(x){ return '<button type="button" class="bt-chip small' + (st.status === x ? " on" : "") + '" data-hubset="' + x + '" data-sys="' + sys.key + '">' + x + "</button>"; }).join("") +
          '<input type="text" class="hub-reason" id="hub-reason-' + sys.key + '" placeholder="Reason (e.g. monthly check: drawdown past the limit)"></div>' +
          (hist ? '<ul class="hub-hist hint">' + hist + "</ul>" : "") + '<div class="hint">Results come from: ' + escapeHtml(sys.file) + "</div></div>";
      }).join("");
    }
    $("hub-win").addEventListener("click", function(ev){ var b = ev.target.closest("[data-hubwin]"); if(!b) return; win = +b.dataset.hubwin; render(); });
    $("hub-cards").addEventListener("click", function(ev){
      var b = ev.target.closest("[data-hubset]"); if(!b) return;
      var k = b.dataset.sys, to = b.dataset.hubset, cur = hubStatus(k); if(cur.status === to) return;
      var reason = ($("hub-reason-" + k).value || "").trim();
      var all = settings.sysStatus || (settings.sysStatus = {});
      all[k] = { status: to, since: todayStr(), history: (cur.history || []).concat([{ date: todayStr(), from: cur.status, to: to, reason: reason }]).slice(-50) };
      saveSettings(); render();
    });
    $("hub-file").addEventListener("change", function(ev){
      var files = Array.prototype.slice.call(ev.target.files || []), msgs = [];
      if(!files.length) return;
      Promise.all(files.map(function(file){ return new Promise(function(res){ var rd = new FileReader(); rd.onload = function(){ res({ name: file.name, text: String(rd.result || "") }); }; rd.onerror = function(){ res({ name: file.name, text: "" }); }; rd.readAsText(file); }); }))
        .then(function(list){
          var boxes = list.filter(function(f){ return hubGoldKind(f.text) === "boxes"; }), golds = list.filter(function(f){ return hubGoldKind(f.text) === "trades"; });
          var levels = {}, gotGold = false;
          boxes.forEach(function(f){ var o = {}; var lv = hubGoldBoxes(f.text, o); Object.keys(lv).forEach(function(k){ levels[k] = lv[k]; }); msgs.push("Gold boxes: " + o.days + " day" + (o.days === 1 ? "" : "s") + " of biases filled in"); gotGold = true; });
          golds.forEach(function(f){ var o = {}; hubGoldTrades(f.text, levels, o); msgs.push("Gold trades: " + o.added + " new, " + o.updated + " updated" + (o.adopted ? " (" + o.adopted + " of them you'd logged by hand, now with MT5's fills and $)" : "") + " — Gold ORB System tab + Trade Log"); gotGold = true; });
          if(gotGold && syApi) syApi.refresh();
          list.filter(function(f){ return !hubGoldKind(f.text) && !/goldsystems_log/i.test(f.name); }).forEach(function(f){ hubImportOther(f); });
          list.filter(function(f){ return /goldsystems_log/i.test(f.name); }).forEach(function(f){ msgs.push(f.name + ": not needed (the bot's text log), skipped"); });
          saveSettings(); $("hub-import-msg").textContent = msgs.join(" · "); ev.target.value = ""; render();
        });
      function hubImportOther(file){
        var rd = { result: file.text };
        (function(){
          var pick = $("hub-mode").value, guess = hubParseCsv(rd.result, "Demo");
          if(guess.error){ msgs.push(file.name + ": " + guess.error); }
          else {
            var mode = pick === "auto" ? (hubStatus(guess.sys).status === "Live" ? "Live" : "Demo") : pick;
            var res = hubParseCsv(rd.result, mode), have = {};
            (settings.botTrades || []).forEach(function(t){ have[t.key] = 1; });
            var add = res.rows.filter(function(t){ return !have[t.key]; });
            settings.botTrades = normalizeBotTrades((settings.botTrades || []).concat(add));
            var logged = res.sys === "jpy" && mode === "Live" ? hubJpyToTradeLog(res.rows) : res.sys === "gotobi" && mode === "Live" ? hubGotobiToTradeLog(res.rows) : 0;
            msgs.push(hubSys(res.sys).name + ": " + add.length + " new trade" + (add.length === 1 ? "" : "s") + " added as " + mode + (res.rows.length - add.length ? ", " + (res.rows.length - add.length) + " already in" : "") + (res.skipped ? ", " + res.skipped + " days without a trade" : "") +
              (res.sys === "jpy" && mode === "Live" ? " · " + logged + " in the Trade Log" + (hubJpyToTradeLog.adopted ? " (" + hubJpyToTradeLog.adopted + " you'd logged by hand, now with MT5's $)" : "") : "") +
              (res.sys === "gotobi" && mode === "Live" ? " · " + logged + " in the Trade Log" + (hubGotobiToTradeLog.adopted ? " (" + hubGotobiToTradeLog.adopted + " you'd logged by hand, now with MT5's $)" : "") : ""));
          }
        })();
      }
    });
    renderers.hub = render;
  })();

  // ---- Milestones: compounding & sizing plan (balance milestones, risk per system at each) ----
  var MS_PLAN_STEPS = [1000, 2500, 5000, 10000, 25000, 50000, 100000];
  function msGoldRisk(bal){ return bal < 2500 ? { pct: 50 / bal * 100, txt: "0.01 × 5 (≈ $50 a full stop)" } : bal < 10000 ? { pct: 2, txt: "2% a trade" } : { pct: 1, txt: "1% a trade" }; }
  function msPlanHtml(bal, growth){
    var g = growth / 100, rows = MS_PLAN_STEPS.map(function(t, i){
      var gr = msGoldRisk(t), state = bal === null ? "" : bal >= t ? "reached" : (i === 0 || bal >= MS_PLAN_STEPS[i - 1]) ? "next" : "";
      var months = bal !== null && bal < t && g > 0 ? Math.log(t / bal) / Math.log(1 + g) * 12 : null;
      var what = t === 2500 ? "Gold bot moves from 0.01 × 5 to 2% a trade" : t === 10000 ? "Gold bot moves to 1% a trade" : t === 1000 ? "Gold bot still at 0.01 × 5 (about 5% a full stop)" : t === 5000 ? "USDJPY trades above 0.01 lot on most days" : "Same rules; let it compound";
      return '<tr class="' + (state === "reached" ? "ms-plan-done" : state === "next" ? "ms-plan-next" : "") + '"><td>' + fmtUsd(t) + "</td><td>" + gr.txt + " · " + gr.pct.toFixed(1) + "%</td><td>1% (0.01 lot up to a 2% cap)</td><td>" + what + "</td><td>" +
        (state === "reached" ? "✓ reached" : months === null ? "—" : (state === "next" ? "next · " : "") + (months < 1 ? "under a month" : months < 24 ? "~" + Math.round(months) + " months" : "~" + (months / 12).toFixed(1) + " years")) + "</td></tr>";
    }).join("");
    return '<div class="table-wrap"><table class="bt-table ms-plan"><thead><tr><th>Balance</th><th>Gold ORB risk per trade</th><th>USDJPY risk per trade</th><th>What changes</th><th>Time to reach (at ' + growth + '% a year)</th></tr></thead><tbody>' + rows + "</tbody></table></div>";
  }

  // ---------- Prop Firms: the plan, every account bought, fees, passes, fails and payouts ----------
  var PROP_STATUS = ["Challenge", "Verification", "Passed – waiting for funded", "Funded", "Failed", "Refunded"];
  var PROP_DONE = { "Funded": "passed", "Passed – waiting for funded": "passed", "Failed": "failed", "Refunded": "closed" };
  var PROP_PLAN = [
    { group: "Gold + USDJPY · CFD prop that runs MT5 bots (FTMO-style)", steps: [
      { id: "g1", text: "Live results on MTrading look like the backtest for 1–2 months (All Systems tab: both Healthy)." },
      { id: "g2", text: "Run GoldSystems + JpyAsia on the firm's free trial for 2–3 weeks; compare spreads and fills with MTrading at the bots' entry times." },
      { id: "g3", text: "Set the budget for attempts below, then buy one challenge: Gold + USDJPY together at 1% risk each." },
      { id: "g4", text: "Pass the Challenge (10%), then the Verification (5%). Backtest: ~97% passed, typically ~3.5 months." },
      { id: "g5", text: "Funded: first payout, and send part of it to the MTrading live account so it compounds." } ] },
    { group: "NQ VWAP + NQ Noise · futures prop (Topstep-style)", steps: [
      { id: "n1", text: "Both NQ demos match their backtests for 2–3 months (All Systems tab: Ready for live)." },
      { id: "n2", text: "Check the firm's bot, platform and VPS rules; port the bots off MT5 if the firm doesn't run it." },
      { id: "n3", text: "Run the ported bots on the firm's practice account and check the fills." },
      { id: "n4", text: "Buy a $50K challenge for NQ Noise at 1 MNQ (backtest ~77% passed, ~6.5 months); VWAP at 5 MNQ in a second account (~60%, ~4 months)." },
      { id: "n5", text: "Funded: first payout." } ] }
  ];
  function propId(){ return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function normalizePropAccounts(v){
    return (Array.isArray(v) ? v : []).filter(function(a){ return a && a.id; }).slice(-500).map(function(a){
      return { id: String(a.id).slice(0, 20), firm: String(a.firm || "").slice(0, 60), size: Math.max(0, Number(a.size) || 0),
        systems: String(a.systems || "").slice(0, 120), bought: /^\d{4}-\d{2}-\d{2}$/.test(a.bought || "") ? a.bought : "",
        paid: Math.max(0, Math.round((Number(a.paid) || 0) * 100) / 100), status: PROP_STATUS.indexOf(a.status) >= 0 ? a.status : "Challenge",
        ended: /^\d{4}-\d{2}-\d{2}$/.test(a.ended || "") ? a.ended : "", notes: String(a.notes || "").slice(0, 300) }; });
  }
  function normalizePropPayouts(v){
    return (Array.isArray(v) ? v : []).filter(function(p){ return p && p.id && /^\d{4}-\d{2}-\d{2}$/.test(p.date || ""); }).slice(-1000).map(function(p){
      return { id: String(p.id).slice(0, 20), date: p.date, account: String(p.account || "").slice(0, 20), amount: Math.round((Number(p.amount) || 0) * 100) / 100, note: String(p.note || "").slice(0, 200) }; });
  }
  function normalizePropPlan(v){ var o = {}; v = v && typeof v === "object" ? v : {}; PROP_PLAN.forEach(function(g){ g.steps.forEach(function(s){ if(/^\d{4}-\d{2}-\d{2}$/.test(v[s.id] || "")) o[s.id] = v[s.id]; }); }); return o; }

  (function(){
    function $(id){ return document.getElementById(id); }
    function accName(a){ return a ? (a.firm || "Account") + (a.size ? " $" + Math.round(a.size / 1000) + "K" : "") + (a.bought ? " · " + a.bought : "") : "—"; }
    function render(){
      var acc = settings.propAccounts || [], pay = settings.propPayouts || [], plan = settings.propPlan || {};
      var spent = acc.reduce(function(t, a){ return t + a.paid; }, 0), paid = pay.reduce(function(t, p){ return t + p.amount; }, 0);
      var passed = acc.filter(function(a){ return PROP_DONE[a.status] === "passed"; }).length, failed = acc.filter(function(a){ return a.status === "Failed"; }).length;
      var active = acc.filter(function(a){ return !PROP_DONE[a.status]; }).length, funded = acc.filter(function(a){ return a.status === "Funded"; }).length;
      var budget = Number(settings.propBudget) || 0, net = paid - spent;
      $("prop-stats").innerHTML =
        statCard("pa", "Accounts bought", String(acc.length), active + " in progress · " + funded + " funded") +
        statCard("pp", "Passed / failed", passed + " / " + failed, passed + failed ? "pass rate " + Math.round(passed / (passed + failed) * 100) + "%" : "none finished yet") +
        statCard("ps", "Spent on fees", escapeHtml(fmtUsd(spent)), budget ? "budget " + fmtUsd(budget) + " · " + fmtUsd(Math.max(0, budget - spent)) + " left" : "set a budget below") +
        statCard("py", "Payouts received", escapeHtml(fmtUsd(paid)), pay.length + " payout" + (pay.length === 1 ? "" : "s")) +
        statCard("pn", "Net (payouts − fees)", '<span class="' + (net > 0 ? "pos" : net < 0 ? "neg" : "") + '">' + escapeHtml((net < 0 ? "−" : "") + fmtUsd(Math.abs(net))) + "</span>", spent ? "return on fees " + Math.round(net / spent * 100) + "%" : "");
      var bEl = $("prop-budget"); if(bEl && document.activeElement !== bEl) bEl.value = budget || "";
      if(budget && spent >= budget) $("prop-budget-warn").textContent = "Budget reached: no new challenge until the plan says so. A fail is not a reason to change the system or raise the risk.";
      else $("prop-budget-warn").textContent = "";
      $("prop-plan").innerHTML = PROP_PLAN.map(function(g){
        return '<div class="prop-plan-group"><b>' + escapeHtml(g.group) + '</b><ol class="prop-steps">' + g.steps.map(function(s){
          var d = plan[s.id];
          return '<li class="' + (d ? "done" : "") + '"><label><input type="checkbox" data-step="' + s.id + '"' + (d ? " checked" : "") + "> " + escapeHtml(s.text) + (d ? ' <span class="hint">✓ ' + d + "</span>" : "") + "</label></li>"; }).join("") + "</ol></div>";
      }).join("");
      var sel = $("pp-account"), keep = sel.value;
      sel.innerHTML = '<option value="">—</option>' + acc.map(function(a){ return '<option value="' + a.id + '">' + escapeHtml(accName(a)) + "</option>"; }).join("");
      sel.value = keep;
      $("prop-accounts").innerHTML = acc.length ? '<div class="table-wrap"><table class="bt-table prop-table"><thead><tr><th>Firm · size</th><th>Systems</th><th>Bought</th><th>Paid</th><th>Status</th><th>Ended</th><th>Payouts</th><th>Notes</th><th></th></tr></thead><tbody>' +
        acc.slice().reverse().map(function(a){
          var got = pay.filter(function(p){ return p.account === a.id; }).reduce(function(t, p){ return t + p.amount; }, 0);
          var cls = a.status === "Failed" ? "hc-bad" : PROP_DONE[a.status] === "passed" ? "hc-ok" : a.status === "Refunded" ? "hc-wait" : "hc-warn";
          return "<tr><td><b>" + escapeHtml(a.firm || "—") + "</b>" + (a.size ? " $" + Math.round(a.size / 1000) + "K" : "") + "</td><td>" + escapeHtml(a.systems) + "</td><td>" + escapeHtml(a.bought) +
            '</td><td><input type="number" class="prop-paid" data-acc="' + a.id + '" min="0" step="1" value="' + a.paid + '" title="Total paid for this account: fee, resets, monthly fees"></td>' +
            '<td><span class="hc-pill ' + cls + '">' + escapeHtml(a.status) + '</span><br><select class="prop-status" data-acc="' + a.id + '">' + PROP_STATUS.map(function(s){ return "<option" + (s === a.status ? " selected" : "") + ">" + s + "</option>"; }).join("") + "</select></td>" +
            "<td>" + escapeHtml(a.ended || "—") + '</td><td class="' + (got > 0 ? "pos" : "") + '">' + (got ? escapeHtml(fmtUsd(got)) : "—") + '</td><td class="hint">' + escapeHtml(a.notes) +
            '</td><td><button type="button" class="ghost small danger" data-delacc="' + a.id + '">Delete</button></td></tr>';
        }).join("") + "</tbody></table></div>" : '<div class="hint">No accounts yet. Add each challenge when you buy it.</div>';
      $("prop-payouts").innerHTML = pay.length ? '<div class="table-wrap"><table class="bt-table"><thead><tr><th>Date</th><th>Account</th><th>Received</th><th>Note</th><th></th></tr></thead><tbody>' +
        pay.slice().sort(function(x, y){ return x.date < y.date ? 1 : -1; }).map(function(p){
          var a = acc.filter(function(x){ return x.id === p.account; })[0];
          return "<tr><td>" + p.date + "</td><td>" + escapeHtml(accName(a)) + '</td><td class="pos">' + escapeHtml(fmtUsd(p.amount)) + '</td><td class="hint">' + escapeHtml(p.note) + '</td><td><button type="button" class="ghost small danger" data-delpay="' + p.id + '">Delete</button></td></tr>';
        }).join("") + "</tbody></table></div>" : '<div class="hint">No payouts yet.</div>';
    }
    $("pa-bought").value = todayStr(); $("pp-date").value = todayStr();
    $("prop-budget").addEventListener("change", function(ev){ settings.propBudget = Math.max(0, Number(ev.target.value) || 0); saveSettings(); render(); });
    $("prop-plan").addEventListener("change", function(ev){
      var c = ev.target.closest("[data-step]"); if(!c) return;
      var p = settings.propPlan || (settings.propPlan = {});
      if(c.checked) p[c.dataset.step] = todayStr(); else delete p[c.dataset.step];
      saveSettings(); render();
    });
    $("pa-add").addEventListener("click", function(){
      var firm = $("pa-firm").value.trim(); if(!firm){ $("pa-firm").focus(); return; }
      (settings.propAccounts || (settings.propAccounts = [])).push({ id: propId(), firm: firm, size: Number($("pa-size").value) || 0, systems: $("pa-systems").value.trim(),
        bought: $("pa-bought").value || todayStr(), paid: Number($("pa-paid").value) || 0, status: $("pa-status").value, ended: "", notes: $("pa-notes").value.trim() });
      settings.propAccounts = normalizePropAccounts(settings.propAccounts);
      ["pa-firm", "pa-size", "pa-systems", "pa-paid", "pa-notes"].forEach(function(i){ $(i).value = ""; });
      saveSettings(); render();
    });
    $("prop-accounts").addEventListener("change", function(ev){
      var t = ev.target, a = (settings.propAccounts || []).filter(function(x){ return x.id === t.dataset.acc; })[0]; if(!a) return;
      if(t.classList.contains("prop-status")){ a.status = t.value; a.ended = PROP_DONE[t.value] ? (a.ended || todayStr()) : ""; }
      if(t.classList.contains("prop-paid")) a.paid = Math.max(0, Number(t.value) || 0);
      saveSettings(); render();
    });
    $("prop-accounts").addEventListener("click", function(ev){
      var b = ev.target.closest("[data-delacc]"); if(!b) return;
      if(!confirm("Delete this account and its payouts from the tracker?")) return;
      settings.propAccounts = (settings.propAccounts || []).filter(function(a){ return a.id !== b.dataset.delacc; });
      settings.propPayouts = (settings.propPayouts || []).filter(function(p){ return p.account !== b.dataset.delacc; });
      saveSettings(); render();
    });
    $("pp-add").addEventListener("click", function(){
      var amt = Number($("pp-amount").value); if(!(amt > 0)){ $("pp-amount").focus(); return; }
      (settings.propPayouts || (settings.propPayouts = [])).push({ id: propId(), date: $("pp-date").value || todayStr(), account: $("pp-account").value, amount: amt, note: $("pp-note").value.trim() });
      settings.propPayouts = normalizePropPayouts(settings.propPayouts);
      $("pp-amount").value = ""; $("pp-note").value = "";
      saveSettings(); render();
    });
    $("prop-payouts").addEventListener("click", function(ev){
      var b = ev.target.closest("[data-delpay]"); if(!b) return;
      settings.propPayouts = (settings.propPayouts || []).filter(function(p){ return p.id !== b.dataset.delpay; });
      saveSettings(); render();
    });
    renderers.prop = render;
  })();

  // ---------- init ----------
  resetForm();
  showView("list");
  refreshSync();
  showAuth("loading");
})();
