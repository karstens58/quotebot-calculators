/*!
 * quotebot-capture.js — lead capture and attribution for the Quote Bot tools.
 *
 * Drop into any calculator page with one tag, before your own script:
 *
 *   <script src="/js/quotebot-capture.js"
 *           data-endpoint="https://api.quote-bot.com/lead/"
 *           data-tool="dime"></script>
 *
 * Then, at the point where the tool currently unlocks results behind the
 * email/phone gate, call:
 *
 *   QuoteBot.capture({
 *     email, phone, firstName, lastName,
 *     productLine: 'TERM_LIFE',
 *     inputs: getInputs(),            // whatever the tool already computed
 *     consentText: document.getElementById('tcpa-disclosure').textContent
 *   });
 *
 * It is fire-and-forget: it never blocks the UI, never throws into your code,
 * and queues to localStorage if the network fails so a blip does not lose the
 * lead. No dependencies, no build step, ~4 KB.
 */
(function (window, document) {
  'use strict';

  var SCRIPT = document.currentScript;
  var QUEUE_KEY = 'qb.capture.queue';
  var FIRST_KEY = 'qb.attr.first';
  var LAST_KEY = 'qb.attr.last';
  var SESSION_KEY = 'qb.session';
  var SENT_KEY = 'qb.sent';
  var CLICKED_KEY = 'qb.clicked';
  /*
   * How long a first touch keeps earning. Scott, 21 October: 365 was "far
   * too generous" and 30 "may be too short" -- 90 covers a real life
   * insurance consideration cycle without still paying on a click from last
   * year. The cookie below is given the same life, so the credit and the
   * record expire together rather than one outliving the other.
   */
  var FIRST_TOUCH_DAYS = 90;
  /* Long enough to swallow a double-click, short enough that a visitor who
     changes a number and recalculates is never silently dropped. */
  var DEDUPE_MS = 60 * 1000;

  /* ---------- the SMS opt-in ----------------------------------------------
   *
   * ONE WORDING, DEFINED ONCE, FOR EVERY CALCULATOR.
   *
   * Not because consistency is tidy, but because the record we write stores a
   * version stamp so that a year from now it can say this person saw these
   * words. Thirteen calculators with thirteen sentences means a version per
   * calculator per revision and the stamp means nothing. There are already
   * ten distinct disclosure texts across these pages, one of which grabs the
   * wrong paragraph entirely, so this is the current state rather than a
   * hypothetical.
   *
   * It also has to keep passing the server's checks, which refuse an opt-in
   * whose wording omits "not a condition of purchase" or how to stop. A
   * refusal is silent by design -- the server logs and records nothing -- so
   * a hand-edited variant would look like a working form that collects no
   * consent. tests/sms-disclosure-mirror.test.mjs holds this string to the
   * backend's copy.
   *
   * IT ALWAYS NAMES QUOTE BOT, including on affiliate-branded pages. The TCPA
   * wants the person to know who is texting them, and the texts come from
   * Quote Bot; affiliates never text. Co-branding changes the logo on the
   * page, not who is asking for permission.
   */
  var SMS_DISCLOSURE_VERSION = '2026-09-a';

  /*
   * Short beside the box, the required wording underneath it.
   *
   * The label can be four words. The disclosure cannot: express written
   * consent has to state that agreeing is not a condition of purchase and
   * how to stop, and a label that omits them is not consent however briefly
   * it is phrased. So the affirmative act sits beside the box and the fine
   * print sits under it, both on screen, both captured.
   *
   * The label says "offers" rather than "updates" deliberately. It has to be
   * honest that this is marketing, because the fine print says so and a
   * label that reads transactional while the small text says marketing is
   * the kind of mismatch that voids the consent it collects.
   *
   * Mind the contraction. "Consent isn't required to buy" reads better and
   * fails the server's check, which looks for "not required to buy" -- so an
   * innocent copy edit would leave a form that collects nothing and says
   * nothing about it.
   */
  var SMS_OPTIN_LABEL = 'Text me quotes and offers';
  var SMS_FINE_PRINT =
    'I agree to receive automated marketing text messages from Quote Bot about '
    + 'my insurance quote and related offers. Message frequency varies. Message '
    + 'and data rates may apply. Reply STOP to opt out or HELP for help. '
    + 'Consent is not required to make a purchase.';
  /* What the record stores: everything the visitor had in front of them. */
  var SMS_DISCLOSURE = SMS_OPTIN_LABEL + ' ' + SMS_FINE_PRINT;

  var config = {
    endpoint: (SCRIPT && SCRIPT.getAttribute('data-endpoint')) || '',
    toolKey: (SCRIPT && SCRIPT.getAttribute('data-tool')) || 'unknown',
    debug: !!(SCRIPT && SCRIPT.getAttribute('data-debug'))
  };

  /*
   * A stable string for an inputs object, for dedupe keys only.
   *
   * JSON.stringify alone will not do: these tools rebuild their inputs object
   * on every calculate, and V8 preserves insertion order, so two identical
   * submissions can serialise to different strings and defeat the dedupe
   * entirely. Sorting the keys is what makes "the same numbers" compare equal.
   *
   * Depth is capped because one bad tool passing a circular or enormous object
   * must not throw inside capture() or fill localStorage.
   */
  function stableKey(value, depth) {
    depth = depth || 0;
    if (value === null || value === undefined) return '';
    if (depth > 4) return '~';
    if (typeof value !== 'object') return String(value);
    if (Object.prototype.toString.call(value) === '[object Array]') {
      return '[' + value.map(function (v) { return stableKey(v, depth + 1); }).join(',') + ']';
    }
    var keys = Object.keys(value).sort();
    var parts = [];
    for (var i = 0; i < keys.length && i < 40; i++) {
      parts.push(keys[i] + ':' + stableKey(value[keys[i]], depth + 1));
    }
    return '{' + parts.join(',') + '}';
  }

  function log() {
    if (config.debug && window.console) {
      console.log.apply(console, ['[QuoteBot]'].concat([].slice.call(arguments)));
    }
  }

  /* ---------- storage helpers (never throw; private mode, ITP, etc.) ------ */

  function read(key) {
    if (isAttrKey(key)) {
      var shared = cookieGet(key);
      if (shared) return shared;
      /*
       * READ-THROUGH FOR WHAT IS ALREADY OUT THERE. Every consumer carrying
       * a first touch today has it in this origin's localStorage, and
       * deploying a cookie would silently reset all of them -- every
       * in-flight attribution lost on the day we improved attribution.
       * Promoted to the cookie on the next write.
       */
      try {
        var legacy = window.localStorage.getItem(key);
        return legacy ? JSON.parse(legacy) : null;
      } catch (e) { return null; }
    }
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }

  function write(key, value) {
    if (isAttrKey(key)) { cookieSet(key, value, FIRST_TOUCH_DAYS); return; }
    try { window.localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }

  function remove(key) {
    if (isAttrKey(key)) {
      cookieClear(key);
      /* The legacy copy too, or the read-through above would resurrect a
         first touch that has just aged out. */
      try { window.localStorage.removeItem(key); } catch (e) {}
      return;
    }
    try { window.localStorage.removeItem(key); } catch (e) {}
  }

  /* ---------- attribution storage: a COOKIE, and why ----------------------
   *
   * localStorage is scoped to ONE ORIGIN, and this business runs on four:
   *
   *   quote-bot.com            the main site
   *   partners.quote-bot.com   a partner's own page
   *   tools.quote-bot.com      these calculators
   *   book.quote-bot.com       booking
   *
   * So a consumer who met us on a partner's page and then went to the main
   * site arrived as a stranger -- their first touch WAS recorded, in a box
   * the next host could not open, and the affiliate lost the credit. That is
   * the whole of QBP-257.
   *
   * All four are subdomains of one registrable domain, so a cookie set on
   * `.quote-bot.com` is sent to every one of them. It also closes the case
   * that looked unsolvable: somebody who later TYPES quote-bot.com still
   * carries their first touch, because no referrer or link parameter is
   * involved.
   *
   * ONLY THE TWO ATTRIBUTION KEYS MOVE. The send queue, the session id and
   * the sent/clicked markers are per-origin by nature -- a queued POST
   * belongs to the page that made it -- and sharing them would be wrong
   * rather than merely unnecessary.
   *
   * SAFARI CAPS A SCRIPT-SET COOKIE AT SEVEN DAYS, whatever expiry is asked
   * for. Nothing here can change that: a Set-Cookie header would need a
   * server, and these are static sites. The window below is honoured
   * everywhere else, and seven days is still far better than the nothing a
   * cross-origin localStorage gave.
   */

  var ATTR_DOMAIN = '.quote-bot.com';

  /** Attribution lives on the shared domain; everything else stays local. */
  function isAttrKey(key) { return key === FIRST_KEY || key === LAST_KEY; }

  function cookieGet(key) {
    try {
      var all = String(document.cookie || '').split(';');
      for (var i = 0; i < all.length; i++) {
        var row = all[i];
        var eq = row.indexOf('=');
        if (eq < 0) continue;
        if (row.slice(0, eq).trim() !== key) continue;
        return JSON.parse(decodeURIComponent(row.slice(eq + 1).trim()));
      }
    } catch (e) {}
    return null;
  }

  function cookieSet(key, value, days) {
    try {
      var until = new Date(Date.now() + days * 864e5).toUTCString();
      /*
       * Lax, not None. The cookie has to survive a top-level click from a
       * partner page to the main site, which Lax allows; it has no business
       * travelling on a third party's embedded request, which None would
       * permit. Secure because every host here is https.
       */
      document.cookie = key + '=' + encodeURIComponent(JSON.stringify(value))
        + ';expires=' + until
        + ';path=/;domain=' + ATTR_DOMAIN + ';SameSite=Lax;Secure';
    } catch (e) {}
  }

  function cookieClear(key) {
    try {
      document.cookie = key + '=;expires=Thu, 01 Jan 1970 00:00:00 GMT'
        + ';path=/;domain=' + ATTR_DOMAIN + ';SameSite=Lax;Secure';
    } catch (e) {}
  }

  function uuid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  /* ---------- attribution ------------------------------------------------- */

  /**
   * THE PARAMS ATTRIBUTION IS BUILT FROM, as a list.
   *
   * A page that tidies its own address bar — the quote tool and the DIME
   * calculator both do, to keep a date of birth out of a URL somebody
   * might copy — has to keep these and may drop everything else.
   *
   * The list is here rather than in those pages because it is the same
   * list currentParams() reads below, and two copies of it in three files
   * is how the affiliate code got thrown away in the first place.
   * tidy-query-keeps-the-code.test.mjs reads currentParams and checks it
   * asks for nothing this list does not name.
   */
  var ATTRIBUTION_PARAMS = [
    'qb', 'ref', 'aff',
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'gclid', 'fbclid'
  ];

  function currentParams() {
    var p;
    try { p = new URLSearchParams(window.location.search); } catch (e) { return {}; }
    var get = function (k) { return p.get(k) || undefined; };
    return {
      // The agent or affiliate tracking code. `qb` is the canonical param;
      // `ref` and `aff` are accepted so existing links keep working.
      trackingCode: get('qb') || get('ref') || get('aff'),
      source: get('utm_source'),
      medium: get('utm_medium'),
      campaign: get('utm_campaign'),
      term: get('utm_term'),
      content: get('utm_content'),
      gclid: get('gclid'),
      fbclid: get('fbclid'),
      landingPage: window.location.pathname + window.location.search,
      referrer: document.referrer || undefined,
      capturedAt: new Date().toISOString()
    };
  }

  function hasSignal(a) {
    return !!(a.trackingCode || a.source || a.campaign || a.gclid || a.fbclid);
  }

  function sessionId() {
    var s = read(SESSION_KEY);
    var now = Date.now();
    // 30-minute rolling session, the usual analytics convention.
    if (s && s.id && now - s.at < 30 * 60 * 1000) {
      write(SESSION_KEY, { id: s.id, at: now });
      return s.id;
    }
    var id = uuid();
    write(SESSION_KEY, { id: id, at: now });
    return id;
  }

  /**
   * First touch is what earns an affiliate credit; last touch is what explains
   * the conversion. Both are sent, and the server decides which one pays.
   */
  function resolveAttribution() {
    var now = currentParams();
    var first = read(FIRST_KEY);

    if (hasSignal(now)) {
      write(LAST_KEY, now);
      if (!first) { write(FIRST_KEY, now); first = now; }
    }

    if (first && first.capturedAt) {
      var age = Date.now() - new Date(first.capturedAt).getTime();
      if (age > FIRST_TOUCH_DAYS * 864e5) { remove(FIRST_KEY); first = null; }
    }

    return {
      first: first || null,
      last: read(LAST_KEY) || (hasSignal(now) ? now : null),
      current: now,
      sessionId: sessionId()
    };
  }

  /**
   * Take a page's own answers out of the address bar and leave attribution.
   *
   * WHY THIS IS A FUNCTION AND NOT A LINE IN EACH PAGE. It was a line in
   * each page:
   *
   *     history.replaceState(null, '', location.pathname);
   *
   * which removed the ENTIRE query string, the affiliate's tracking code
   * with it. Every visitor who reached the quote tool or the DIME
   * calculator from an affiliate's public page arrived with ?qb=THEIR-CODE
   * and was recorded as having arrived from nowhere. It did not look
   * broken: the calculator worked, the lead was captured, and the only
   * thing missing was whose lead it was.
   *
   * Dropping the answers is still right — a date of birth has no business
   * in a URL somebody might copy, bookmark, hand on, or leak as a
   * referrer. Dropping the code with them never was.
   */
  function tidyQuery() {
    try {
      var url = new URL(window.location.href);
      var keep = new URLSearchParams();
      for (var i = 0; i < ATTRIBUTION_PARAMS.length; i += 1) {
        var k = ATTRIBUTION_PARAMS[i];
        var v = url.searchParams.get(k);
        if (v !== null) keep.set(k, v);
      }
      var q = keep.toString();
      history.replaceState(null, '', url.pathname + (q ? '?' + q : ''));
    } catch (e) { /* An old browser keeps its query string. Harmless. */ }
  }

  /* ---------- carrying the code across the site --------------------------- */

  /*
   * A visitor who lands on tools.quote-bot.com/?qb=AT-TOOLS and clicks through to
   * a calculator used to arrive at a bare URL. Attribution survived in
   * localStorage, but the address bar did not, so a bookmarked, copied or
   * shared link lost the affiliate entirely — and any visitor whose storage is
   * partitioned or cleared (ITP, private mode) lost the credit outright.
   *
   * So the code rides the links. Same-origin anchors get ?qb= appended before
   * the visitor clicks, which keeps the URL honest all the way through.
   *
   * The code stamped on a link is the one on the CURRENT page, falling back to
   * the last touch only inside the session window. A month-old code must never
   * reappear in the address bar of someone who came back on their own.
   */
  var PROPAGATE_MS = 30 * 60 * 1000;

  function propagationCode() {
    var here = currentParams();
    if (here.trackingCode) return here.trackingCode;
    var last = read(LAST_KEY);
    if (last && last.trackingCode && last.capturedAt) {
      var age = Date.now() - new Date(last.capturedAt).getTime();
      if (age >= 0 && age < PROPAGATE_MS) return last.trackingCode;
    }
    return null;
  }

  /*
   * Deliberately NOT rewritten: other hosts (the code is ours, not theirs),
   * mailto/tel/javascript, in-page anchors, downloads, and anything that
   * already carries a code — including a hand-built link on the page that
   * names a different affiliate, which must win over the ambient one.
   */
  function decorate(anchor, code) {
    try {
      if (!anchor || anchor.hasAttribute('data-qb-skip')) return false;
      var raw = anchor.getAttribute('href');
      if (!raw || /^\s*(#|mailto:|tel:|sms:|javascript:|data:|blob:)/i.test(raw)) return false;

      var url = new URL(anchor.href, window.location.href);
      if (url.origin !== window.location.origin) return false;
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
      if (url.searchParams.get('qb') || url.searchParams.get('ref') || url.searchParams.get('aff')) {
        return false;
      }

      url.searchParams.set('qb', code);
      anchor.setAttribute('href', url.pathname + url.search + url.hash);
      return true;
    } catch (e) { return false; }
  }

  /*
   * Render the opt-in into any [data-qb-sms-optin] on the page.
   *
   * Built here rather than copied into each calculator's markup, so the
   * wording has one home. A page opts in to having it by placing one empty
   * element; everything else -- the box, the label, the id, the unticked
   * state -- comes from this file.
   *
   * UNTICKED, AND NOT REQUIRED. A pre-ticked box is not express written
   * consent, it is the single most common way this is done wrong, and making
   * it a condition of seeing the quote would void the consent it collects.
   */
  function mountSmsOptIn() {
    var slots = document.querySelectorAll('[data-qb-sms-optin]');
    if (!slots.length) return 0;
    injectSmsStyles();
    var n = 0;
    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i];
      if (slot.getAttribute('data-qb-mounted') === '1') continue;

      var id = 'qb-sms-optin' + (i ? '-' + i : '');

      /* One wrapper marked as the disclosure, holding BOTH the label and the
         fine print, because that is what the visitor read. Capturing only one
         half would store either an affirmative act with no disclosure or a
         disclosure nobody agreed to. */
      var wrap = document.createElement('div');
      wrap.className = 'qb-sms';
      wrap.setAttribute('data-qb-sms-text', '1');

      var label = document.createElement('label');
      label.className = 'qb-sms-label';
      label.setAttribute('for', id);

      var box = document.createElement('input');
      box.type = 'checkbox';
      box.id = id;
      box.checked = false;
      box.setAttribute('data-qb-sms-box', '1');

      var lead = document.createElement('span');
      lead.setAttribute('data-qb-sms-lead', '1');
      /* textContent, never innerHTML: this is read back out of the DOM and
         stored as evidence, and markup in it would be stored too. */
      lead.textContent = SMS_OPTIN_LABEL;

      label.appendChild(box);
      label.appendChild(lead);

      var fine = document.createElement('p');
      fine.className = 'qb-sms-fine';
      fine.setAttribute('data-qb-sms-fine', '1');
      fine.textContent = SMS_FINE_PRINT;

      wrap.appendChild(label);
      wrap.appendChild(fine);
      slot.appendChild(wrap);

      /*
       * A grid parent places this slot as a CELL, not as a line under the
       * phone field.
       *
       * careltc's .contact-grid is two columns, so the marker landed in the
       * right-hand column level with the phone LABEL -- reading as a separate
       * offer floating beside the form, with the fine print clipped by the
       * column width. It looked correct in the markup and correct on the two
       * single-column pages this was first checked against.
       *
       * Spanning every column puts it back on its own row directly beneath
       * the field. Done here rather than in each page's CSS because the next
       * calculator built on a grid would otherwise hit this the same way, and
       * the symptom does not look like a placement bug -- it looks like a
       * design decision somebody made.
       */
      var parent = slot.parentNode;
      if (parent && parent.nodeType === 1 && window.getComputedStyle) {
        var pd = window.getComputedStyle(parent).display;
        if (pd === 'grid' || pd === 'inline-grid') {
          slot.style.gridColumn = '1 / -1';
        }
      }

      slot.setAttribute('data-qb-mounted', '1');
      n++;
    }
    log('mounted ' + n + ' SMS opt-in(s)');
    return n;
  }

  /*
   * Enough styling that it sits under a phone field without each calculator
   * restyling it, and little enough that it inherits the page's type.
   */
  function injectSmsStyles() {
    if (document.getElementById('qb-sms-styles')) return;
    var css = document.createElement('style');
    css.id = 'qb-sms-styles';
    css.textContent =
      /*
       * text-transform and letter-spacing are reset explicitly. quotetool's
       * own label styling uppercases its field labels, and the opt-in landed
       * inside that scope and came out shouting "TEXT ME QUOTES AND OFFERS".
       * The stored evidence was unaffected -- textContent ignores
       * text-transform -- but a disclosure that shouts reads as a banner ad,
       * which is the opposite of what it is for.
       */
      /* More room below than above, deliberately. Proximity is what tells
         a reader which field this belongs to, and with 8px above and 0
         below the block sat closer to the NEXT field than to the phone
         number it is asking about -- on careltc it read as attached to
         Date of Birth. */
      '.qb-sms{margin:8px 0 20px;text-align:left;background:var(--white,#ffffff);border:1px solid var(--border,#d8e2f0);border-radius:10px;padding:10px 12px}'
      + '.qb-sms .qb-sms-label{display:flex;align-items:center;gap:8px;'
      + 'font-size:14px;line-height:1.3;cursor:pointer;font-weight:500;'
      /* !important, on the typography resets only.
         quotetool has `.field label { text-transform: uppercase }`, which is
         (0,1,1) and beats a single class. This script is injected into pages
         whose stylesheets it cannot know, so raising specificity is a race
         it can always lose -- the next page will have `.form .field label`.
         Layout below stays unforced; only the properties that decide whether
         the disclosure is legible are held down. */
      + 'text-transform:none!important;letter-spacing:normal!important;'
      /* Colour is held down for the same reason as the typography above.
         myga styles `.field label` with --gray-mid (#8a9ab5), about 2.8:1
         on its background -- below AA -- and the opt-in label inherited it.
         That label IS the affirmative act, so it has to be readable.

         var(--text) rather than a literal, so a page's own palette still
         wins. That pinning is right and stays.

         WHAT IT COULD NOT DO ALONE IS SUPPLY A GROUND. --text is a PAGE
         token; legibility depends on the LOCAL surface. On the FIA income
         rider page the opt-in sits inside a dark navy unlock panel on an
         otherwise light page, so --text resolved to #1c2a3a and rendered
         near-black on navy -- and !important meant the page could not
         correct it either.

         So the block now paints var(--white) beneath itself: the page's own
         surface token, paired with the page's own text token, which is the
         pairing those two were designed for. A disclosure should not depend
         on what it happens to be embedded in, and the next dark panel
         somebody builds will not quietly swallow it. */
      + 'color:var(--text,#1c2a3a)!important}'
      + '.qb-sms-label input{width:16px;height:16px;margin:0;flex:none;cursor:pointer}'
      + '.qb-sms .qb-sms-fine{margin:4px 0 0 24px;font-size:11px;line-height:1.45;'
      + 'color:var(--text,#1c2a3a)!important;opacity:.75;text-transform:none!important;letter-spacing:normal!important;'
      + 'font-weight:400!important}'
      /*
       * The page's OWN consent line, not ours -- and pinned for the same
       * reason, because the script's whole claim about #qb-consent is that
       * it is the disclosure being recorded.
       *
       * Eight of the twelve failed WCAG AA on it. Seven sat at 2.85:1 on
       * --gray-mid. fiaincomerider was at 1.00:1 -- .consent-note is
       * rgba(255,255,255,0.42), white text left over from a dark panel,
       * rendering on a white one. That line was INVISIBLE while the page
       * stored it as the disclosure the visitor had read. A disclosure
       * nobody can see is not a disclosure, and recording one as read is
       * the manufactured-evidence problem this whole area exists to avoid.
       *
       * var(--text) so a page's own palette still decides; every page
       * defines it as #1c2a3a today. A calculator that puts this line on a
       * dark ground needs to define --text to match, as it would for any
       * other body copy.
       */
      + '#qb-consent{color:var(--text,#1c2a3a)!important}'
      /*
       * And its links, which were worse than the sentence around them.
       *
       * --accent (#4a90d9) is about 3.2:1 on white -- under AA -- and ten
       * pages used it for the Privacy Policy and Terms links. I propagated
       * it onto two more myself, copying the pattern from
       * sequenceofreturns without measuring it. On fiaincomerider the
       * links were white on white at 1.00:1, so the sentence read '...you
       * also agree to our    &' with two gaps where the links should be.
       *
       * --primary-mid (#1e4d85) is ~8:1 and still reads as a link beside
       * body copy. Every calculator defines it.
       */
      + '#qb-consent a{color:var(--primary-mid,#1e4d85)!important}';
    document.head.appendChild(css);
  }

  /*
   * What the visitor actually did, read back off the page.
   *
   * The TEXT is read from the DOM rather than from the constant above, on
   * purpose. The record is supposed to say what was on the screen; if a page
   * overrode the wording, the evidence should carry the override rather than
   * our copy of what we believe we showed them.
   */
  function readSmsOptIn() {
    /*
     * The box the visitor could actually see.
     *
     * A page can mount more than one -- sequenceofreturns has two gates, and
     * both are the same markup. Taking the first would read an empty box
     * while the one they ticked sat further down the page, throwing away the
     * consent they just gave. So: the first TICKED box if there is one, and
     * otherwise the first box at all, which reports an honest false.
     */
    var boxes = document.querySelectorAll('[data-qb-sms-box]');
    if (!boxes.length) return null;
    var box = boxes[0];
    for (var b = 0; b < boxes.length; b++) {
      if (boxes[b].checked) { box = boxes[b]; break; }
    }
    /*
     * The two halves, joined by a space.
     *
     * textContent on the wrapper concatenates them with nothing between,
     * which stored "...quotes and offersRecurring automated marketing...".
     * They are separate blocks on screen with a line between them, so a
     * space is the faithful reading -- and this is the text somebody reads
     * aloud one day to say what the person agreed to.
     */
    var group = box.closest ? box.closest('[data-qb-sms-text]') : null;
    var parts = [];
    var nodes = (group || document)
      .querySelectorAll('[data-qb-sms-lead],[data-qb-sms-fine]');
    for (var j = 0; j < nodes.length; j++) {
      var t = nodes[j].textContent.replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    }
    return {
      agreed: box.checked === true,
      disclosureText: parts.join(' '),
      disclosureVersion: SMS_DISCLOSURE_VERSION,
      sourceUrl: window.location.href,
      userAgent: navigator.userAgent,
      grantedAt: new Date().toISOString()
    };
  }

  function decorateAll() {
    var code = propagationCode();
    if (!code) return 0;
    var links = document.getElementsByTagName('a');
    var n = 0;
    for (var i = 0; i < links.length; i++) { if (decorate(links[i], code)) n++; }
    log('carried ' + code + ' onto ' + n + ' link(s)');
    return n;
  }

  /*
   * The pass above catches the links present at load. This catches the rest:
   * links a tool renders later, and links whose href its own script rewrote.
   * Capture phase, so it runs before any handler that might navigate.
   */
  function onClickAnywhere(e) {
    var code = propagationCode();
    if (!code) return;
    var el = e.target;
    while (el && el !== document && el.nodeName !== 'A') { el = el.parentNode; }
    if (el && el.nodeName === 'A') decorate(el, code);
  }

  /* ---------- transport --------------------------------------------------- */

  /**
   * The endpoint must be an absolute http(s) URL. Anything else — an empty
   * attribute, or a deploy where the placeholder was never substituted —
   * would otherwise resolve as a RELATIVE path and quietly POST leads at the
   * marketing site, where they 404 and nobody notices. Fail loudly instead.
   */
  function endpointOk() {
    return /^https?:\/\//i.test(config.endpoint || '');
  }

  function post(path, body, useBeacon) {
    if (!endpointOk()) {
      if (window.console && window.console.error) {
        console.error('[QuoteBot] data-endpoint is not an absolute URL ("' +
          (config.endpoint || '') + '"). Lead NOT sent; queued locally.');
      }
      return Promise.reject(new Error('bad endpoint'));
    }
    var url = config.endpoint.replace(/\/$/, '') + path;
    var payload = JSON.stringify(body);

    // On unload, sendBeacon is the only thing that reliably survives.
    if (useBeacon && navigator.sendBeacon) {
      try {
        var ok = navigator.sendBeacon(url, new Blob([payload], { type: 'application/json' }));
        if (ok) return Promise.resolve(true);
      } catch (e) {}
    }

    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true,
      mode: 'cors'
    }).then(function (r) {
      /* THE BODY, not a bare `true`.
       *
       * A 200 used to mean "sent" and nothing more, so a caller could not
       * tell "we recorded it" from "we took it and did nothing with it" --
       * which is how the Apply modal came to thank people whose application
       * had not started. Callers that ignore the value are unaffected. */
      if (r.ok) return r.json().catch(function () { return null; });
      /* The server's own sentence, where it sent one.
       *
       * "HTTP 400" is unusable to the person in front of the screen. These
       * endpoints answer a refusal with { error: "..." } written to be read
       * — beneficiary shares that do not total 100, a missing ZIP — and
       * throwing the status threw that away. The status is carried too, so a
       * caller can tell a refusal it should show from an outage it should
       * queue through. */
      return r.json().catch(function () { return null; }).then(function (body) {
        var err = new Error((body && body.error) || ('HTTP ' + r.status));
        err.status = r.status;
        err.refused = r.status >= 400 && r.status < 500;
        throw err;
      });
    });
  }

  /*
   * In-session retry for the queue.
   *
   * A queued lead used to wait for the visitor's NEXT page load, because boot()
   * was the only thing that ever called drainQueue(). On a single-page visit —
   * which is most of them, since people run one calculator and leave — that
   * meant a lead lost to one flaky request, one Lambda cold start or one
   * momentary offline was not late, it was gone. From the console it looked
   * exactly like capture being slow or unreliable.
   *
   * So a failed send now retries a few times within the session, backing off,
   * and the queue still survives to the next page load as the last resort.
   * Retries are capped: a genuinely broken endpoint must not spin.
   */
  var retryTimer = null;
  var retryDelay = 5000;
  var RETRY_MAX = 60000;

  function scheduleRetry() {
    if (retryTimer) return;
    if (retryDelay > RETRY_MAX) return;
    retryTimer = setTimeout(function () {
      retryTimer = null;
      var before = (read(QUEUE_KEY) || []).length;
      if (!before) { retryDelay = 5000; return; }
      drainQueue();
      retryDelay *= 2;
      scheduleRetry();
    }, retryDelay);
  }

  function enqueue(path, body) {
    var q = read(QUEUE_KEY) || [];
    q.push({ path: path, body: body, at: Date.now() });
    // Bound the queue — a permanently broken endpoint must not fill storage.
    write(QUEUE_KEY, q.slice(-20));
  }

  function drainQueue() {
    var q = read(QUEUE_KEY);
    if (!q || !q.length) return;
    remove(QUEUE_KEY);
    q.forEach(function (item) {
      // Drop anything older than 7 days; a stale lead is worse than none.
      if (Date.now() - item.at > 7 * 864e5) return;
      post(item.path, item.body).catch(function () {
        enqueue(item.path, item.body);
        scheduleRetry();
      });
    });
  }

  /* ---------- co-branding ------------------------------------------------- */

  /*
   * The affiliate's name, on the page their link produced.
   *
   * The calculators are static files; the name lives in DynamoDB. So the page
   * asks, once, who the code belongs to, and draws a thin strip above the
   * content if the answer is anybody.
   *
   * Three things this deliberately does not do:
   *
   *  - It does not block rendering. The lookup is fired after load and the
   *    strip is inserted when it answers. A slow or dead endpoint costs the
   *    visitor nothing; they see the calculator either way.
   *  - It does not use innerHTML for the name. That string is free text typed
   *    into the admin console and served from a public endpoint; textContent
   *    is the only reason a company name cannot become a script tag.
   *  - It does not ask again on every page. The answer for a code is the same
   *    all day, and a visitor moving through five calculators should not cost
   *    five Lambda invocations.
   */
  var BRAND_KEY = 'qb.brand';
  /*
   * TWO WINDOWS, NOT ONE -- Scott, 20 November: the colours did change on
   * a ?qb= page "but had a significant delay".
   *
   * This was one six-hour TTL, which conflated two different jobs:
   *
   *   DO NOT ASK AGAIN DURING THIS VISIT. Somebody moving through five
   *     calculators should not cost five Lambda invocations. A visit is
   *     minutes, so ten of them covers it with room to spare.
   *   DO NOT REPAINT IN FRONT OF SOMEBODY. A cached palette is what stops
   *     a visitor watching Quote Bot blue turn into their agency's
   *     colours on every page after the first. That wants a LONG memory,
   *     because the flash is just as ugly tomorrow as today.
   *
   * One number could not serve both, and six hours was the answer to the
   * second question being used for the first -- so a palette approved at
   * nine was still not on a calculator at two.
   *
   * Now: paint from cache instantly whenever there is one, and if that
   * cache is older than FRESH, refresh it in the background. The visitor
   * sees no flash and no wait, and the NEXT page view has the new
   * colours. A change reaches a returning visitor in one page view rather
   * than in six hours.
   */
  var BRAND_TTL = 6 * 3600 * 1000;
  var BRAND_FRESH = 10 * 60 * 1000;

  function cachedBrand(code) {
    var all = read(BRAND_KEY);
    var hit = all && all[code];
    if (!hit || Date.now() - hit.at > BRAND_TTL) return null;
    return hit;
  }

  /** Worth painting from, but old enough to be worth checking. */
  function brandIsStale(hit) {
    return !hit || Date.now() - hit.at > BRAND_FRESH;
  }

  /*
   * THE WHOLE ANSWER, NOT JUST THE NAME -- QBP-602.
   *
   * This cached one field while the endpoint returned one field. Now it
   * also returns a palette, a mark and the partnership wording, and those
   * are the half that MUST come out of the cache: a visitor moving from a
   * partner's portal page to a quote page should not watch Quote Bot blue
   * repaint into their colours. Storing the name alone would have made
   * every page after the first flash exactly the way the first one does.
   *
   * Still bounded, and still only what the endpoint gave us.
   */
  function cacheBrand(code, brand) {
    var all = read(BRAND_KEY) || {};
    var now = Date.now();
    // Bound it. A visitor should not accumulate every affiliate they ever saw.
    Object.keys(all).forEach(function (k) { if (now - all[k].at > BRAND_TTL) delete all[k]; });
    all[code] = {
      name: (brand && brand.name) || null,
      logoUrl: (brand && brand.logoUrl) || null,
      /* Cached with the rest -- QBP-615. Left out, the mark links
         correctly on the page that fetched the brand and links nowhere
         on every page painted from the cache after it. */
      site: (brand && brand.site) || null,
      paint: (brand && brand.paint) || null,
      partnership: (brand && brand.partnership) || null,
      at: now,
    };
    write(BRAND_KEY, all);
  }

  /*
   * THE FIVE TOKENS A PARTNER'S BRAND OWNS, AND THE SIX IT DOES NOT.
   *
   * These thirteen pages are built on the same token names as the portal,
   * so re-skinning is a substitution at the root rather than a second
   * stylesheet. But only the BRAND half is substituted: --primary, the
   * accent, and the ink that goes on the dark bands.
   *
   * THE NEUTRAL SCALE STAYS OURS, deliberately, and that is not timidity.
   * `color: var(--white)` appears on these pages as a TEXT colour on dark
   * fills, alongside eight or nine hardcoded #fff per page. Swapping the
   * ground out from under those would be invisible on a cream palette and
   * unreadable on a dark one -- and a calculator is the surface somebody
   * reads a premium off. The portal page can take the whole palette
   * because every colour on it comes from a token; these cannot, yet.
   *
   * --band-ink is the one that is not a brand colour but has to move with
   * one: the top bar and the footer are painted in --primary-dark and
   * carry words, and white is not always what reads on a partner's
   * primary. The server works out which -- see PagePaint.primaryInk.
   */
  function paintPage(paint) {
    try {
      if (!paint) return;
      var root = document.documentElement;
      if (!root || !root.style || !root.style.setProperty) return;
      var tokens = {
        '--primary': paint.primary,
        '--primary-dark': paint.primary,
        '--primary-mid': paint.primary,
        '--accent': paint.accent,
        '--accent-light': paint.tint,
        '--band-ink': paint.primaryInk,
      };
      Object.keys(tokens).forEach(function (k) {
        /* Anything that is not a hex colour is dropped rather than
           written. These values come from a public endpoint, and
           setProperty with a junk value is how a stylesheet acquires a
           declaration nobody wrote. */
        if (/^#[0-9a-fA-F]{6}$/.test(String(tokens[k] || ''))) {
          root.style.setProperty(k, tokens[k]);
        }
      });
    } catch (e) { log('paint failed', e); }
  }

  /*
   * THEIR MARK IN THE HEADER, OURS IN THE FOOTER.
   *
   * Not an oversight: the footer is where the fulfilment notice and the
   * licence numbers are, and that block is Quote Bot's statement carried
   * on their page. The header is the one that says whose link this is.
   *
   * src only -- never srcset, never a background -- so there is exactly
   * one place a URL from a public endpoint lands, and it is an <img> that
   * was already an <img>.
   */
  function swapLogo(url, name, site) {
    try {
      if (!url || String(url).slice(0, 5) !== 'data:') return;
      var img = document.querySelector('.brand-header .brand-logo-img');
      if (!img) return;
      img.src = url;
      /* Theirs is in the box: nothing is hiding it any more. Set here as
         well as in showLogo so the mark appears in the same frame as the
         swap rather than one call later. */
      if (img.setAttribute) img.setAttribute('data-qb-swapped', '1');
      /*
       * AND WHERE THE MARK NOW GOES -- QBP-615.
       *
       * Scott, 20 November: "when co-branding occurs, clicking their
       * logo should bring the consumer to the partners website, not to
       * quote-bot's site."
       *
       * NO DESTINATION BEATS THE WRONG ONE. Where the server sends no
       * site, the href is REMOVED rather than left pointing at us --
       * a mark that is theirs, linking to our homepage, is the thing
       * this is correcting, and leaving it is worse than a logo that
       * does not click.
       *
       * The server decides what a site is: https, origin only, and
       * only on a co-branded page. Nothing here parses a URL, because
       * this is the one place where getting that wrong puts a stranger's
       * string into an href on a consumer page.
       */
      var a = img.closest ? img.closest('a') : null;
      if (a) {
        if (site) {
          a.href = site;
          a.rel = 'noopener noreferrer';
        } else {
          a.removeAttribute('href');
          a.removeAttribute('rel');
        }
      }
      /* The alt said Quote-Bot, and this is now their mark. NOT an empty
         alt: on these pages the header logo is the only thing naming
         whose page a reader is on, so decorative is the wrong answer. */
      img.alt = String(name || '');
      /* The intrinsic size was ours. Theirs is a different picture, and a
         width and height describing a logo that is no longer there is how
         a header ends up stretching one. */
      img.removeAttribute('width');
      img.removeAttribute('height');
    } catch (e) { log('logo swap failed', e); }
  }

  /*
   * ONE BOX, TWO DRAWINGS -- QBP-648.
   *
   * The reserved line and the real strip have to occupy exactly the same
   * space or reserving it buys nothing. Everything that decides the
   * height lives here; only the colours differ between the two.
   */
  var STRIP_BOX = [
    'font:500 13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
    'padding:8px 16px', 'text-align:center', 'letter-spacing:.01em',
  ].join(';');

  var LOGO_HOLD = 'qb-logo-hold';

  /*
   * OUR MARK, HELD BACK WHERE WE KNOW THEIRS IS COMING -- QBP-648.
   *
   * Only where we KNOW: a cached answer that carries a logoUrl. Then the
   * swap is certain and the only question is whether the visitor watches
   * it happen. Held invisible rather than removed, so the header keeps
   * its height and nothing reflows when their mark lands in the box.
   *
   * Never speculatively. A plain affiliate link -- most of them -- keeps
   * our mark for ever, and hiding it on the chance that a lookup might
   * replace it would put a blank box on pages that were never going to
   * change at all.
   */
  function holdLogo() {
    try {
      if (!document.getElementById || document.getElementById(LOGO_HOLD)) return;
      var style = document.createElement('style');
      style.id = LOGO_HOLD;
      style.textContent = '.brand-header .brand-logo-img{visibility:hidden}';
      var head = document.head || document.documentElement;
      if (head && head.appendChild) head.appendChild(style);
    } catch (e) { log('logo hold failed', e); }
  }

  /*
   * ALWAYS CALLED, on every path out of the lookup.
   *
   * A partner whose answer carries no mark, a lookup that failed, a code
   * nobody claims: in each of those our mark is the right one and it has
   * to come back. A hold released on the happy path only is a header with
   * a permanent blank in it for everybody else.
   */
  function showLogo() {
    try {
      var style = document.getElementById && document.getElementById(LOGO_HOLD);
      if (style && style.parentNode) style.parentNode.removeChild(style);
      /*
       * AND THE SERVER'S HOLD, which is a rule rather than an element --
       * `:not([data-qb-swapped])` in the stylesheet linked before the
       * first paint. One attribute releases both, so there is one answer
       * to "may our mark be seen" and not two that can disagree.
       */
      markSettled();
    } catch (e) { log('logo release failed', e); }
  }

  /** The mark is whatever it is going to be. Stop hiding it. */
  function markSettled() {
    try {
      var img = document.querySelector
        && document.querySelector('.brand-header .brand-logo-img');
      if (img && img.setAttribute) img.setAttribute('data-qb-swapped', '1');
    } catch (e) { log('mark release failed', e); }
  }

  /*
   * Inserted at the top of <body> in normal flow, not fixed or floating: these
   * thirteen pages were laid out without it, and a bar that overlays the top
   * of the document would cover a heading on one and a nav on another. Pushing
   * the page down is the one behaviour that is correct everywhere.
   */
  function drawStrip(brand) {
    try {
      var name = brand && brand.name;
      var partnership = brand && brand.partnership;
      if (!name) return;
      var body = document.body;
      if (!body) return;

      /*
       * THE SHELL IS UPGRADED, NOT REPLACED -- QBP-648.
       *
       * reserveStrip has already put a line of exactly this height at the
       * top of the page, so the words arriving move nothing. Removing it
       * and inserting a fresh bar would be the push-down it is there to
       * prevent, performed twice.
       *
       * Anything else already carrying this id is a strip that has been
       * drawn, and a second one is how a disclosure reads as a mistake.
       */
      var existing = document.getElementById('qb-cobrand');
      if (existing && !(existing.getAttribute
        && existing.getAttribute('data-qb-shell'))) return;

      /* The strip takes the partner's quiet surface where there is one,
         and Quote Bot's where there is not. Both pairs are ground-and-ink
         decided on the server, so neither can come out unreadable. */
      var paint = brand && brand.paint;
      var bar = existing || document.createElement('div');
      bar.id = 'qb-cobrand';
      bar.setAttribute('role', 'note');
      if (existing) {
        bar.removeAttribute('data-qb-shell');
        bar.removeAttribute('aria-hidden');
        while (bar.firstChild) bar.removeChild(bar.firstChild);
      }
      bar.style.cssText = STRIP_BOX + ';'
        + 'color:' + ((paint && paint.ink) || '#2c3e58') + ';'
        + 'background:' + ((paint && paint.tint) || '#eef1f6') + ';'
        + 'border-bottom:1px solid ' + ((paint && paint.line) || '#d8e2f0');

      /*
       * TWO SENTENCES, AND THEY ARE NOT THE SAME KIND OF THING.
       *
       * "Presented by <them>" names whose link this is, on a page that is
       * otherwise entirely ours. On a co-branded page the whole page is
       * theirs, so the strip is the one place that says we are involved --
       * which makes it a disclosure rather than a credit, and the wording
       * comes from the server so that thirteen static files cannot drift.
       */
      if (partnership) {
        var line = document.createElement('span');
        line.style.cssText = 'font-weight:600';
        line.textContent = partnership;   // never innerHTML
        bar.appendChild(line);
      } else {
        var lead = document.createElement('span');
        lead.style.cssText = 'color:#8a9ab5;margin-right:6px';
        lead.textContent = 'Presented by';

        var who = document.createElement('strong');
        who.style.cssText = 'font-weight:600';
        who.textContent = name;          // never innerHTML — see the note above

        bar.appendChild(lead);
        bar.appendChild(who);
      }
      if (!existing) body.insertBefore(bar, body.firstChild);
    } catch (e) { log('co-brand strip failed', e); }
  }

  /*
   * THE STRIP'S LINE, HELD OPEN BEFORE THERE ARE WORDS FOR IT -- QBP-648.
   *
   * The strip is inserted at the top of the body in normal flow, which is
   * the right behaviour on thirteen pages laid out without it -- and it
   * means that on a slow lookup the whole page visibly drops by a line the
   * moment the answer lands. Reserving the line first makes the arrival a
   * change of words rather than a change of layout.
   *
   * SAME BOX, SHARED CONSTANT. A shell whose padding or line-height had
   * drifted from the real strip's would reserve the wrong height, which
   * is a smaller version of the same jump and much harder to notice.
   *
   * Only on the path that waits: a cached partner draws the real strip in
   * the same frame as everything else, so there is nothing to hold open.
   */
  function reserveStrip() {
    try {
      var body = document.body;
      if (!body || !body.insertBefore) return;
      if (document.getElementById && document.getElementById('qb-cobrand')) return;
      var bar = document.createElement('div');
      bar.id = 'qb-cobrand';
      bar.setAttribute('data-qb-shell', '1');
      /* Nothing to read yet, and a screen reader should not be told there
         is. The words arrive with the role when drawStrip upgrades it. */
      bar.setAttribute('aria-hidden', 'true');
      bar.style.cssText = STRIP_BOX
        + ';color:transparent'
        + ';background:var(--gray-light,#eef1f6)'
        + ';border-bottom:1px solid var(--border,#d8e2f0)';
      /* A non-breaking space, so the line has a line's height. */
      bar.textContent = '\u00a0';
      body.insertBefore(bar, body.firstChild);
    } catch (e) { log('strip reserve failed', e); }
  }

  /*
   * AND THE PALETTE COMES OFF WITH IT -- QBP-650.
   *
   * The stylesheet is cached at the edge for an hour and servable stale
   * for a day, which is what stops a first visit waiting on a cold
   * Lambda. That window is only safe because of this: the moment the
   * JSON says there is no partner behind this code -- deactivated, link
   * retired, co-branding switched off -- the sheet is taken off the
   * page, whatever the edge still holds.
   *
   * Without it the longest-cached answer in the system would be the one
   * deciding how long a former partner's colours stay on a consumer
   * page, and nothing on the page would correct it: paintPage is never
   * called when there is no brand, so the stale colours would simply
   * stay, under Quote Bot's name, with no strip and no mark.
   */
  function dropBrandCss() {
    try {
      var link = document.getElementById && document.getElementById(BRAND_CSS);
      if (link && link.parentNode) link.parentNode.removeChild(link);
    } catch (e) { log('brand stylesheet release failed', e); }
  }

  /** Nothing to say after all: take the reserved line back. */
  function dropShell() {
    try {
      var bar = document.getElementById && document.getElementById('qb-cobrand');
      if (bar && bar.getAttribute && bar.getAttribute('data-qb-shell')
        && bar.parentNode) bar.parentNode.removeChild(bar);
    } catch (e) { log('strip release failed', e); }
  }

  /*
   * THE PARTNER'S HALF OF THE FULFILMENT NOTICE -- QBP-602.
   *
   * The footer already carries the fixed sentence in the page source:
   * QB Insurance LLC offers and fulfils the insurance, with our NPN and
   * licence. That is the disclosure, it is in the first response, and it
   * never waits on a lookup.
   *
   * What a co-branded page adds is the second sentence the portal page
   * carries -- "<their agency> is an independent partner." Same words,
   * from fulfilmentNotice() in the backend's shared/portalpage.ts, so a
   * consumer following a partner's link from their portal page to a
   * calculator reads the same thing in both places.
   *
   * KEYED TO THE NAME, NOT TO THE LOGO, and the difference matters. The
   * thing that needs this sentence is a page that SAYS it is theirs, and
   * that is the name: the strip prints it whether or not a logo swapped
   * in. Hanging it off the logo would leave a page that names them in the
   * strip and never says what they are.
   *
   * CALLED BESIDE drawStrip ON BOTH PATHS, cached and fetched alike, so
   * the name and the notice land in the same frame. A page that named a
   * partner for even a moment without saying they are independent is the
   * misattribution this whole feature exists to avoid.
   *
   * textContent, for the reason everything else here uses it: that string
   * is free text typed into the admin console and served from a public
   * endpoint.
   */
  function nameThePartner(name) {
    try {
      var who = String(name || '').trim();
      if (!who) return;
      var p = document.querySelector('[data-qb-fulfilment]');
      /* Already said. Both paths can reach here, and a second sentence
         is how a disclosure starts reading like a mistake. */
      if (!p || p.getAttribute('data-qb-partner-named')) return;
      p.textContent = p.textContent.replace(/\s+$/, '') + ' ' + who
        + ' is an independent partner.';
      p.setAttribute('data-qb-partner-named', '1');
    } catch (e) { log('partner notice failed', e); }
  }

  /*
   * THE CODE THIS PAGE WAS ASKED FOR BY NAME -- QBP-626.
   *
   * NOT propagationCode(), and that distinction is a whole bug. That one
   * is the ATTRIBUTION resolver: the code in the URL, and failing that
   * the last one touched, for half an hour. Attribution is a memory of
   * who referred you and it has to survive a bare URL -- that is the
   * entire point of the window.
   *
   * Branding is a different claim. It says whose page this IS, and a page
   * arrived at with no code in its address is nobody's but ours. Asking
   * the attribution resolver meant that after any partner link, every
   * page on this site for the next thirty minutes -- the hub at /
   * included, typed straight into the address bar -- wore that partner's
   * colours, carried their strip and named them in our footer.
   *
   * Scott, 23 November: "it should only reskin per each affiliate code
   * page, not the raw page."
   *
   * THIS COSTS NOTHING IN A PARTNER'S JOURNEY, because decorate() stamps
   * ?qb= onto every same-origin link before the visitor clicks. A code
   * that arrived in the address bar stays in the address bar, so the
   * colours follow the whole way through. What changes is only the page
   * nobody pointed at a partner: typed, bookmarked, or found by search.
   */
  function brandCode() {
    return currentParams().trackingCode || null;
  }

  function loadBrand() {
    var code = brandCode();
    if (!code || !endpointOk()) { showLogo(); return; }

    /* PAINT BEFORE THE STRIP, on both paths. The strip sits inside the
       colours; drawing it first would show it in ours and then repaint. */
    var hit = cachedBrand(code);
    if (hit) {
      /*
       * THE COLOURS ARE ALREADY ON -- beginBrand put them there while the
       * head was still parsing, so a returning visitor's first paint is
       * their partner's. Painting again here costs nothing and is not
       * redundant: this function is also the public QuoteBot.brand(),
       * which a page may call after rendering its own markup.
       */
      paintPage(hit.paint);
      swapLogo(hit.logoUrl, hit.name, hit.site);
      drawStrip(hit);
      nameThePartner(hit.name);
      showLogo();
      /*
       * AND THEN GO AND CHECK, WITHOUT TOUCHING THIS PAGE.
       *
       * The fetch updates the cache and nothing else: no paint, no logo
       * swap, no strip. Applying a newer answer here is exactly the
       * repaint the cache exists to prevent -- somebody would watch the
       * page change colour under them a second after it loaded, which
       * is worse than seeing yesterday's colours for one more view.
       */
      if (brandIsStale(hit)) refreshBrand(code);
      return;
    }

    /*
     * NOTHING CACHED, so this visitor is waiting on a round trip -- and
     * it is already in flight: beginBrand started it at parse time rather
     * than here. What is left for DOMContentLoaded is the half of the
     * answer that needs somewhere to put it.
     *
     * brandWanted is absent only when this was called by hand after the
     * page loaded, which QuoteBot.brand() allows.
     */
    var wanted = brandWanted || fetchBrand(code);
    reserveStrip();
    wanted.then(function (brand) {
      if (!brand || !brand.name) {
        /* A code nobody claims, or a lookup that failed. The page is ours
           and was always going to be: take the line back, take their
           colours off, and show our mark. */
        dropShell();
        dropBrandCss();
        showLogo();
        return;
      }
      paintPage(brand.paint);
      swapLogo(brand.logoUrl, brand.name, brand.site);
      drawStrip(brand);
      nameThePartner(brand.name);
      showLogo();
    });
  }

  /* ======================================================================
   * THE LOOKUP STARTS WHILE THE HEAD IS STILL PARSING -- QBP-648.
   *
   * Scott, 25 November, relaying Redbird Advisors and Protectmyspouse:
   * "the tool links show the Quote Bot colors then flip to their
   * branding."
   *
   * These pages are static files carrying our palette in their own :root
   * and our mark in their markup, and nothing knew the page was somebody
   * else's until this script read ?qb= and asked the endpoint -- an ask
   * that did not START until DOMContentLoaded. So a visitor watched the
   * finished Quote Bot page for a whole round trip.
   *
   * NOBODY HERE SEES IT, which is why it took a partner to report it: the
   * answer is cached for six hours, so only the first page of a visit
   * flashes. Every one of a partner's customers is a first page.
   *
   * TWO THINGS MOVE EARLIER, and neither costs anybody anything:
   *
   *   A CACHED PARTNER IS PAINTED BEFORE THE FIRST PAINT. paintPage only
   *   touches documentElement, which exists while the head is parsing --
   *   so their colours are on the page before the body is read, and the
   *   flash is gone entirely for the second page of any visit and for
   *   anybody returning within six hours.
   *
   *   A NEW PARTNER'S LOOKUP IS IN FLIGHT EARLIER, by however long the
   *   rest of the head and the whole body take to parse. It does not
   *   remove that visitor's flash -- only painting before the first paint
   *   can, and on a first visit there is nothing to paint from -- but it
   *   is the cheapest part of the gap to close.
   *
   * Nothing here is held back or neutralised: a page that cannot yet know
   * whose it is stays ours, which is what it is until told otherwise.
   * ================================================================== */

  /** The lookup started at parse time, for loadBrand to attach to. */
  var brandWanted = null;

  /*
   * ONE ROUND TRIP'S WORTH OF HANDSHAKE, DONE IN ADVANCE.
   *
   * The origin comes from the configured endpoint rather than being
   * typed, so a staging build does not quietly warm production. Worth
   * doing on every page and not only a co-branded one: the capture POST
   * goes to the same host on every lead.
   */
  /**
   * The host the endpoint is on, or '' if it is not a URL.
   *
   * The brand reads sit at the root of it rather than under /lead --
   * their own cached behaviour at the edge, which the writes must not
   * share. See the block on '/brand*' in the backend's backend.ts.
   */
  function apiOrigin() {
    try { return new window.URL(config.endpoint).origin; } catch (e) { return ''; }
  }

  function preconnect() {
    try {
      var origin = apiOrigin();
      if (!origin) return;
      var link = document.createElement('link');
      link.rel = 'preconnect';
      link.href = origin;
      /* The brand GET is a CORS request, and a preconnect without this
         warms a different connection from the one it will use. */
      link.crossOrigin = '';
      var head = document.head || document.documentElement;
      if (head && head.appendChild) head.appendChild(link);
    } catch (e) { log('preconnect failed', e); }
  }

  var BRAND_CSS = 'qb-brand-css';

  /*
   * HOW LONG THE FIRST PAINT MAY WAIT ON IT.
   *
   * A stylesheet in the head blocks painting -- which is the entire point
   * of linking one, and also the entire risk. Without this the page's
   * first paint depends on api.quote-bot.com being up, which it never did
   * before: a slow host would turn a flash into a white screen, and that
   * is a worse failure than the one being fixed.
   *
   * Past this, the link is moved to a media it does not match, which
   * takes it out of the render-blocking set and lets the page draw in
   * ours. If it then arrives, onload puts it back and the colours change
   * -- a flash, in the one case where the alternative was a blank page.
   */
  var BRAND_CSS_MS = 1200;

  /*
   * THEIR PALETTE AS A STYLESHEET, BEFORE THE FIRST PAINT -- QBP-649.
   *
   * The JSON answer cannot arrive before the page has painted, however
   * early it is asked for: these pages carry Quote Bot's palette in their
   * own :root and a script cannot beat the parser to it. So a first-time
   * visitor on a partner's link always watched our colours become theirs
   * -- and a first-time visitor is every one of a partner's customers.
   *
   * A <link> is the one thing that CAN beat it, because the browser will
   * not paint with a stylesheet outstanding. The server answers the same
   * palette it puts in the JSON, as six declarations on :root.
   *
   * ONLY WHERE NOTHING IS CACHED. A returning visitor is painted inline
   * from their own store before this would have been asked for, and
   * inline beats a stylesheet anyway -- so the request would buy nothing
   * and cost a round trip.
   *
   * A CODE WITH NO CO-BRANDING GETS AN EMPTY STYLESHEET, which is most of
   * them, and the cost to those pages is one cached request from the same
   * host they were about to ask anyway. Not a flash: nothing changes.
   */
  /*
   * PUT IN FRONT OF THE PARSER, NOT HANDED TO THE DOM -- QBP-650.
   *
   * blocking="render" made this hold the paint in Chromium and nowhere
   * else. Scott, on a Mac and an iPhone: "it does show blue first. it is
   * quick, but still does flash." Safari has not shipped the attribute,
   * so there the link was an ordinary late stylesheet and a first visit
   * flashed exactly as it always had.
   *
   * A stylesheet the PARSER finds is render-blocking in every browser,
   * and has been since long before that attribute existed. document.write
   * during parsing puts one into the token stream, so the browser
   * discovers it the same way it discovers the ones written into the
   * page -- no attribute, no feature detection, no per-browser branch.
   *
   * THE FOOTGUN IS REAL AND IS GUARDED. document.write after parsing has
   * finished replaces the whole document, and an async script can be
   * executing while readyState is still 'loading'. So this runs only when
   * the parser is still going AND this script is the ordinary blocking
   * one it is written as. Add defer or async to the tag on any of the
   * thirteen pages and this quietly stops writing and goes back to
   * appending, which is a slower page rather than a blank one.
   */
  function parserWrite(href) {
    var canWrite = document.readyState === 'loading'
      && typeof document.write === 'function'
      && SCRIPT && !SCRIPT.async && !SCRIPT.defer;
    if (!canWrite) return null;
    /* The origin comes from a URL object and the code through
       encodeURIComponent, so neither can carry a quote. Escaped anyway:
       this is the one line here that builds markup. */
    document.write('<link id="' + BRAND_CSS + '" rel="stylesheet" '
      + 'blocking="render" href="' + href.replace(/"/g, '%22') + '">');
    return document.getElementById(BRAND_CSS);
  }

  function linkBrandCss(code) {
    try {
      if (!document.getElementById || document.getElementById(BRAND_CSS)) return;
      var origin = apiOrigin();
      if (!origin) return;
      var href = origin + '/brand.css?qb=' + encodeURIComponent(code);

      /*
       * blocking="render" IS WHAT MAKES AN APPENDED ONE WORK AT ALL, and
       * leaving it out is why the first measurement on the live page
       * showed the stylesheet finishing 900ms AFTER first paint while the
       * page had painted perfectly happily without it. Chromium stopped
       * treating script-added stylesheets as render-blocking, and this
       * attribute is the platform's answer to exactly that.
       *
       * It is on the written tag too, where it is redundant -- a
       * parser-discovered sheet blocks anyway -- and harmless, and one
       * less difference between the two paths for a reader to hold in
       * their head.
       */
      var link = parserWrite(href);
      if (!link) {
        link = document.createElement('link');
        link.id = BRAND_CSS;
        link.rel = 'stylesheet';
        link.href = href;
        if (link.setAttribute) link.setAttribute('blocking', 'render');
        var head = document.head || document.documentElement;
        if (head && head.appendChild) head.appendChild(link);
      }

      /*
       * ALREADY IN. A sheet the browser had cached can be applied before
       * the next line runs, and then onload never fires -- so the
       * stand-down below would come along and take a stylesheet that had
       * already painted back off the page.
       */
      if (link.sheet) {
        if (link.removeAttribute) link.removeAttribute('blocking');
        return;
      }

      var late = false;
      var timer = window.setTimeout(function () {
        late = true;
        /*
         * BOTH, because they are two separate holds. The attribute is
         * what blocks rendering; the medium is what decides whether the
         * rules apply. Dropping one and not the other leaves the page
         * either still waiting or painted in colours it should not have
         * had yet.
         */
        if (link.removeAttribute) link.removeAttribute('blocking');
        link.media = 'print';
      }, BRAND_CSS_MS);

      link.onload = function () {
        window.clearTimeout(timer);
        /* Only when it was stood down. Touching media on the normal path
           is a write for the sake of symmetry on the critical path. */
        if (late) link.media = 'all';
        /* Nothing is waiting on it any more either way. Left set, it is
           a render-blocking attribute on a sheet that has already
           arrived -- harmless today and a trap for the next reader. */
        if (link.removeAttribute) link.removeAttribute('blocking');
      };
      link.onerror = function () {
        window.clearTimeout(timer);
        /* Nothing to apply and nothing to wait for. Taken out so the
           page does not carry a dead link for a reader to puzzle over. */
        if (link.parentNode) link.parentNode.removeChild(link);
      };
    } catch (e) { log('brand stylesheet failed', e); }
  }

  function beginBrand() {
    try {
      var code = brandCode();
      if (!code || !endpointOk()) return;
      preconnect();

      var hit = cachedBrand(code);
      if (hit) {
        /* Their colours, before anything has been drawn in ours. The mark
           and the strip still want a body, so they wait for boot -- and
           the mark is held back until it can arrive with them. */
        paintPage(hit.paint);
        if (hit.logoUrl) holdLogo();
        return;
      }
      /* The stylesheet first: it is the one the first paint waits on. */
      linkBrandCss(code);
      brandWanted = fetchBrand(code);
    } catch (e) { log('brand start failed', e); }
  }

  function fetchBrand(code) {
    var url = config.endpoint.replace(/\/$/, '') + '/brand?qb=' + encodeURIComponent(code);
    return fetch(url, { method: 'GET', mode: 'cors' })
      .then(function (r) { return r.ok ? r.json() : {}; })
      .then(function (brand) {
        cacheBrand(code, brand);
        return brand;
      })
      .catch(function (e) { log('brand lookup failed', e); return null; });
  }

  /**
   * Update the stored answer for next time, and draw nothing.
   *
   * A failure here is silent and harmless by construction: the page is
   * already painted from the cache, and the cache keeps whatever it had.
   */
  function refreshBrand(code) {
    try { fetchBrand(code); } catch (e) { log('brand refresh failed', e); }
  }

  /* ---------- public API -------------------------------------------------- */

  var api = {
    config: config,

    /** Current attribution, if a page wants to display or forward it. */
    attribution: resolveAttribution,

    /**
     * This visitor's session id -- QBP-534.
     *
     * EXPOSED SO A PRICING CALL CAN CARRY IT. A calculator prices and
     * then captures, both on one button press, about a second apart; at
     * the moment of pricing the contact does not exist yet. Sending this
     * with the price lets the engine file the quote against the session,
     * and lead-capture claim it a moment later instead of writing a
     * second, empty one.
     *
     * The same value this script already sends on every capture, so the
     * two halves of one submission agree by construction rather than by
     * two places computing it the same way.
     */
    sessionId: sessionId,

    /**
     * Re-run the link pass. Call this after rendering links into the page;
     * the click handler is a safety net, not a substitute.
     * @returns {number} how many links were rewritten
     */
    decorateLinks: decorateAll,

    /** Re-run the co-brand lookup and strip. */
    brand: loadBrand,

    /**
     * The same-site URL with the tracking code attached, for code that builds
     * a destination rather than an anchor. Returns the input unchanged when
     * there is no code to carry.
     * @param {string} href
     * @returns {string}
     */
    link: function (href) {
      var code = propagationCode();
      if (!code || !href) return href;
      try {
        var url = new URL(href, window.location.href);
        if (url.origin !== window.location.origin) return href;
        if (url.searchParams.get('qb') || url.searchParams.get('ref') || url.searchParams.get('aff')) {
          return href;
        }
        url.searchParams.set('qb', code);
        return url.pathname + url.search + url.hash;
      } catch (e) { return href; }
    },

    /**
     * Record the landing. Called automatically on load when a tracking code is
     * present; safe to call again.
     */
    trackClick: function (options) {
      var attr = resolveAttribution();
      var code = attr.current.trackingCode || (attr.last && attr.last.trackingCode);
      if (!code) return Promise.resolve(false);

      /*
       * One click per link per session.
       *
       * The code now rides the links from page to page, so every calculator a
       * visitor opens carries ?qb= and would otherwise report its own click.
       * A single visitor browsing five tools would show as five clicks on one
       * affiliate link, and the dashboard would be counting page views under
       * the name "clicks". The server stores sessionId on every LinkClick, so
       * it can tighten this further; this keeps the obvious inflation off the
       * wire in the first place.
       */
      if (!(options && options.force)) {
        var seen = read(CLICKED_KEY) || {};
        var now = Date.now();
        Object.keys(seen).forEach(function (k) { if (now - seen[k] > 864e5) delete seen[k]; });
        var key = attr.sessionId + '|' + code;
        if (seen[key]) { log('click already reported this session', key); return Promise.resolve(false); }
        seen[key] = now;
        write(CLICKED_KEY, seen);
      }

      var body = {
        trackingCode: code,
        sessionId: attr.sessionId,
        landingPage: attr.current.landingPage,
        referrer: attr.current.referrer,
        userAgent: navigator.userAgent,
        occurredAt: new Date().toISOString(),
        toolKey: config.toolKey
      };
      return post('/click', body).catch(function () { enqueue('/click', body); return false; });
    },

    /**
     * The visitor pressed Apply.
     *
     * Separate from capture() on purpose. capture() says "somebody was
     * quoted"; this says "somebody wants to buy", which is a different and
     * much rarer event, and the two must not be confused in the funnel.
     *
     * The email and sessionId are what let the server find the quote this
     * belongs to - it refuses anything it cannot tie to a real recent quote
     * by the same visitor. So call it only after capture() has run.
     *
     * Not deduped the way capture() is: pressing Apply twice is a person
     * being unsure, and the server is idempotent about the status anyway.
     *
     * @param {object} intent
     * @param {string} intent.email       the address they were quoted under
     * @param {object} [intent.selection] what they had selected
     * @param {object} [intent.details]   what they confirmed: address, parties,
     *                                    beneficiaries. Optional — a tool with
     *                                    no confirmation step sends none and
     *                                    behaves exactly as it always has.
     * @returns {Promise<{ok:boolean, error:(string|null), queued:boolean}>}
     *   Resolves rather than rejecting, always.
     *
     *   An OBJECT rather than the boolean this used to return, because a
     *   confirmation step has to tell three outcomes apart: it was recorded,
     *   it was refused and the person needs to fix something, or the network
     *   failed and it is queued. A boolean said "no" to all three.
     */
    apply: function (intent) {
      try {
        if (!intent || !intent.email) {
          log('apply called without an email');
          return Promise.resolve({ ok: false, error: null, queued: false, recorded: false, message: null });
        }
        var attr = resolveAttribution();
        var body = {
          toolKey: config.toolKey,
          email: String(intent.email).trim().toLowerCase(),
          sessionId: attr.sessionId,
          selection: intent.selection || null,
          intent: intent.details || null,
          pressedAt: new Date().toISOString(),
          sourceUrl: window.location.href
        };
        /* Queued on failure like everything else here: the visitor sees their
           confirmation either way, and an application intent is the last thing
           we want to drop because a network blipped. */
        return post('/apply', body)
          .then(function (res) {
            /* `recorded` is the server saying it did something with this, as
               opposed to merely receiving it. A miss answers 200 on purpose --
               a public endpoint must not confirm whose email is in the system
               -- so the 200 is not the thing to read. An older deployment
               sends no `recorded` at all; that is treated as recorded, which
               is what it meant before the field existed. */
            var recorded = !(res && res.recorded === false);
            if (recorded) { log('apply recorded'); }
            else { log('apply not matched'); }
            return {
              ok: recorded,
              error: null,
              queued: false,
              recorded: recorded,
              message: (res && res.message) || null
            };
          })
          .catch(function (err) {
            /* A REFUSAL IS NOT QUEUED. Retrying a 400 retries it forever: the
               address is still incomplete tomorrow. It goes back to the
               person, who is the only one who can fix it. */
            if (err && err.refused) {
              log('apply refused', err.message);
              return { ok: false, error: err.message, queued: false, recorded: false, message: null };
            }
            log('apply failed, queued', err);
            enqueue('/apply', body);
            return { ok: false, error: null, queued: true, recorded: false, message: null };
          });
      } catch (e) {
        log('apply threw', e);
        return Promise.resolve({ ok: false, error: null, queued: false, recorded: false, message: null });
      }
    },

    /**
     * Open the application itself and get the address of the questions.
     *
     * NOT `apply` ABOVE, AND THE DIFFERENCE IS WHO PICKS IT UP. `apply`
     * records that somebody wants to proceed and moves the lead to
     * APPLICATION_STARTED for an AGENT. This one opens the Application,
     * mints the applicant's own link and hands it back: the visitor goes
     * straight to the questions and nobody is waiting for them. Two
     * endpoints because they are two different things, and merging them
     * would make one that sometimes opens a carrier case.
     *
     * CAPTURE MUST HAVE HAPPENED, for the same reason apply must: the
     * server will only open an application against a contact whose own
     * QuoteRequest matches this session. A button reachable before the
     * email gate answers 200 and starts nothing -- deliberately, so this
     * cannot be used to find out whose address is in the system.
     *
     * NEVER QUEUED, unlike every other call in this file. The whole value
     * of the answer is a link to follow NOW; a `next` retrieved from a
     * queue tomorrow arrives with nobody in front of the screen and, worse,
     * mints a credential nobody asked for at a moment nobody chose.
     *
     * @param {object} intent
     * @param {string} intent.email  the address they were quoted under
     * @returns {Promise<{ok:boolean,next:string|null,error:string|null}>}
     *   Resolves rather than rejecting, always. `next` is set only when
     *   there is somewhere to go.
     */
    start: function (intent) {
      try {
        if (!intent || !intent.email) {
          log('start called without an email');
          return Promise.resolve({ ok: false, next: null, error: null });
        }
        var attr = resolveAttribution();
        return post('/start', {
          email: String(intent.email).trim().toLowerCase(),
          sessionId: attr.sessionId
        }).then(function (res) {
          var next = (res && typeof res.next === 'string') ? res.next : null;
          if (next) { log('application opened'); }
          else { log('start not matched'); }
          return { ok: Boolean(next), next: next, error: null };
        }).catch(function (err) {
          /* A refusal is the server's sentence and belongs in front of the
             person. An outage is not, and gets the generic line the caller
             supplies -- there is nothing they can do about either, but one
             of them tells them what to fix. */
          log('start failed', err);
          return {
            ok: false, next: null,
            error: (err && err.refused && err.message) || null
          };
        });
      } catch (e) {
        log('start threw', e);
        return Promise.resolve({ ok: false, next: null, error: null });
      }
    },

    /**
     * The lead. Call this where the tool currently unlocks results.
     *
     * @param {object} lead
     * @param {string} lead.email
     * @param {string} [lead.phone]
     * @param {string} [lead.firstName]
     * @param {string} [lead.lastName]
     * @param {string} [lead.productLine]  a ProductLine enum value
     * @param {object} [lead.inputs]       whatever the tool computed
     * @param {object} [lead.results]      what it showed the user
     * @param {boolean} [lead.premiumsAreEstimates] whether the premiums it
     *   showed were modelled rather than carrier-filed. Omit on a tool that
     *   shows no premiums; the server then falls back to what it knows about
     *   the tool, which defaults to "estimates".
     * @param {string} [lead.consentText]  the disclosure exactly as rendered
     * @returns {Promise<boolean>} resolves false rather than rejecting
     */
    capture: function (lead) {
      try {
        if (!lead || !lead.email) { log('capture called without an email'); return Promise.resolve(false); }
        var attr = resolveAttribution();

        /*
         * Tell anything else on the page that this visitor has just handed
         * over their details.
         *
         * quotebot-chat.js listens for this and stops offering to chat: a
         * person who has converted is the one moment an invitation is purely
         * an interruption. Fired here rather than after the network call
         * because the visitor has done their part either way — whether our
         * POST succeeds is our problem, not a reason to nag them.
         *
         * Dispatched in its own try/catch, like everything else in this file:
         * a listener that throws must not stop a lead being sent.
         */
        try {
          window.dispatchEvent(new CustomEvent('quotebot:captured', {
            detail: { toolKey: config.toolKey }
          }));
          document.dispatchEvent(new CustomEvent('quotebot:captured', {
            detail: { toolKey: config.toolKey }
          }));
        } catch (evtErr) { log('captured event not dispatched', evtErr); }

        var body = {
          toolKey: config.toolKey,
          submittedAt: new Date().toISOString(),
          sessionId: attr.sessionId,
          applicant: {
            email: String(lead.email).trim().toLowerCase(),
            phone: lead.phone,
            firstName: lead.firstName,
            lastName: lead.lastName
          },
          productLine: lead.productLine,
          inputs: lead.inputs || null,
          results: lead.results || null,
          /*
           * Whether the premiums in `results` were modelled or came from a
           * carrier's filed rates.
           *
           * Reported by the page because only the page knows: the quote
           * engine answers it per response, so a tool that normally gets
           * filed rates is honestly marked when a Compulife outage put
           * fixtures on the screen instead. Null from a tool that shows no
           * premiums, or one not yet taught to send it, and the server then
           * decides from the tool key.
           */
          premiumsAreEstimates: typeof lead.premiumsAreEstimates === 'boolean'
            ? lead.premiumsAreEstimates : null,
          attribution: {
            first: attr.first,
            last: attr.last,
            landingPage: attr.current.landingPage,
            referrer: attr.current.referrer
          },
          /*
           * The separate, explicit opt-in. Null when the page has no box.
           *
           * Sent even when unticked: the server refuses it, which is the
           * correct outcome and is worth being explicit about rather than
           * silently omitting the field.
           */
          smsOptIn: readSmsOptIn(),
          /*
           * The browser's cookie-consent id, when it has one.
           *
           * This is what lets a choice made before we knew who they were be
           * tied to the contact this lead creates — the backend links every
           * CookieConsent row for the id. Read through the helper rather than
           * out of storage here so there is one definition of where it lives,
           * and undefined when the consent script is not on the page, which
           * the server treats as "no link to make".
           */
          consentId: (typeof window.qbConsentId === 'function'
            ? window.qbConsentId() : null) || undefined,
          // TCPA evidence. The server adds the hashed IP and its own timestamp;
          // the client cannot be trusted for either.
          consent: {
            disclosureText: lead.consentText || null,
            userAgent: navigator.userAgent,
            sourceUrl: window.location.href,
            grantedAt: new Date().toISOString()
          }
        };

        /*
         * Dedupe: identical submission, twice, within a minute.
         *
         * This used to key on tool + email for THIRTY MINUTES, which is a far
         * bigger net than the problem. What it was written for is a visitor
         * double-clicking "Calculate" — tens of milliseconds apart, same
         * numbers. What it actually suppressed was anyone who ran the tool,
         * looked at the answer, changed their coverage amount or term and ran
         * it again: a different quote, silently never sent, for half an hour.
         * Testing the form repeatedly with your own address looked exactly
         * like the endpoint being broken or lagging, because nothing left the
         * browser and nothing said so.
         *
         * So the key now covers the inputs, and the window is 60 seconds. A
         * changed figure is a new quote request and goes; an unchanged one
         * inside a minute is the double-click. Dedupe happens AFTER the body
         * is built precisely so the inputs can be part of the key.
         */
        var dedupeKey = config.toolKey + '|'
          + body.applicant.email + '|'
          + stableKey(body.inputs);
        var sent = read(SENT_KEY) || {};
        var now = Date.now();
        Object.keys(sent).forEach(function (k) { if (now - sent[k] > DEDUPE_MS) delete sent[k]; });
        if (sent[dedupeKey]) { log('duplicate submission suppressed', dedupeKey); return Promise.resolve(false); }
        sent[dedupeKey] = now;
        write(SENT_KEY, sent);

        return post('/lead', body)
          .then(function () { log('captured', body.applicant.email); return true; })
          .catch(function (err) {
            log('capture failed, queued', err);
            enqueue('/lead', body);
            scheduleRetry();
            return false;
          });
      } catch (e) {
        log('capture threw', e);
        return Promise.resolve(false);
      }
    }
  };

  /* ---------- boot -------------------------------------------------------- */

  /* Exposed so a tool that renders its form late can mount the box itself,
     and so the wording can be asserted against the backend's copy. */
  api.mountSmsOptIn = mountSmsOptIn;
  /* Exposed so what the payload carries can be read back and checked, rather
     than a test re-deriving it from the DOM and agreeing with itself. */
  api.readSmsOptIn = readSmsOptIn;
  api.SMS_DISCLOSURE = SMS_DISCLOSURE;
  api.SMS_DISCLOSURE_VERSION = SMS_DISCLOSURE_VERSION;

  /* Exposed so the two pages that tidy their own address bar use the same
     keep-list the capture uses, rather than a second copy of it. */
  api.tidyQuery = tidyQuery;
  api.ATTRIBUTION_PARAMS = ATTRIBUTION_PARAMS;

  window.QuoteBot = window.QuoteBot || api;

  /**
   * READ THE ADDRESS BAR NOW, not at DOMContentLoaded.
   *
   * This used to happen inside boot(), which runs on DOMContentLoaded —
   * after every inline script in the body has run. Two of those scripts
   * rewrote the URL on their way past, so by the time attribution was
   * read there was nothing left to read: a visitor arriving from an
   * affiliate's page with ?qb=THEIR-CODE was stored with no code at all.
   *
   * Nothing here needs the DOM. Reading at parse time means no later code
   * on any page can take the code away before it is recorded — which is
   * the class of bug, not just the two pages that had it.
   */
  var attrAtLoad = resolveAttribution();

  /* For the same reason, one line up: this needs no DOM either, and every
     millisecond it waits is a millisecond of somebody else's page wearing
     our colours. See the block on beginBrand. */
  beginBrand();

  function boot() {
    drainQueue();
    if (attrAtLoad.current.trackingCode) api.trackClick();
    decorateAll();
    mountSmsOptIn();
    loadBrand();
  }

  // Registered outside boot so a link clicked before DOMContentLoaded fires
  // still carries the code. auxclick covers middle-click "open in new tab".
  document.addEventListener('click', onClickAnywhere, true);
  document.addEventListener('auxclick', onClickAnywhere, true);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})(window, document);
