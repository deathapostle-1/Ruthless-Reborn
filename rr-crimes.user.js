// ==UserScript==
// @name         RR Crimes
// @namespace    txm.private.rr-crimes
// @version      1.3.0
// @author       TXM [1712536]
// @description  One-button crime helper for Ruthless Reborn: Arson first
// @updateURL    https://raw.githubusercontent.com/deathapostle-1/Ruthless-Reborn/feat/rr-crimes/rr-crimes.user.js
// @downloadURL  https://raw.githubusercontent.com/deathapostle-1/Ruthless-Reborn/feat/rr-crimes/rr-crimes.user.js
// @match        https://www.torn.com/page.php?sid=crimes*
// @noframes
// @run-at       document-start
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_addElement
// @grant        unsafeWindow
// @connect      rr-script-auth.deathapostle1.workers.dev
// @connect      balaclava.app
// ==/UserScript==

(function() {
	"use strict";
	// The page's window in TornPDA (which has no unsafeWindow) and in script managers that run scripts in the page's world.
	const PAGE = typeof unsafeWindow !== "undefined" && unsafeWindow ? unsafeWindow : window;
	// One copy per page (TornPDA can inject a script twice): the mark is on the page itself, which every world shares, and
	// on the window too while the page has no <html> element yet.
	const root = document.documentElement;
	if (root?.dataset.rrCrimes || PAGE.__rrCrimes) return;
	PAGE.__rrCrimes = true;
	if (root) root.dataset.rrCrimes = "1";

	const VERSION = "1.3.0";
	const AUTH_API = "https://rr-script-auth.deathapostle1.workers.dev";
	const RECIPES_URL = "https://balaclava.app/arsonists-ledger/scenarios.json";
	const MATERIALS_URL = AUTH_API + "/v1/crimes/arson/materials";
	const DATA_RETRY_MS = 60 * 1000; // recipes or prices that failed to load are tried again a minute later (the server's Retry-After)
	const MATERIALS_REFRESH_MS = 60 * 60 * 1000; // the server re-reads Torn's prices hourly
	const MATERIALS_KEEP_MS = 2 * 60 * 60 * 1000; // a failed refresh keeps the last good prices this long after they were read
	const LIST_WAIT_MS = 15 * 1000; // Torn sends its target list on open and every 5 s: none by then means this browser cannot read it
	const PROFIT_FLOOR = 5000; // Min PPN until the member sets it (profit per nerve to start a job), and the Ledger's "$" band top
	// Session timings follow the RR Script Auth server: a session ends five minutes after the
	// membership check, and the server reuses that check for four minutes, so renewing sooner
	// would only return a session with the same end time.
	const AUTH_MAX_TTL_MS = 5 * 60 * 1000;
	const AUTH_REFRESH_MS = 4 * 60 * 1000;
	const AUTH_EXPIRY_SKEW_MS = 15 * 1000;
	const GATE_RETRY_MS = 60 * 1000; // server's failure cooldown and Retry-After
	const API_KEY_STORAGE = "rr_crimes_api_key_v1";
	const ORDER_STORAGE = "rr_crimes_order_v1";
	const GOAL_STORAGE = "rr_crimes_goal_v1";
	const MIN_PPN_STORAGE = "rr_crimes_min_ppn_v1";
	const LOG_STORAGE = "rr_crimes_log_v1";
	const STORAGE_TIMEOUT_MS = 10 * 1000; // protected storage that does not answer counts as failed
	const LOCK_TIMEOUT_MS = 3 * 1000; // another tab's login is not waited for longer than this

	// ---- platform ----
	const sel = (prefix) => `[class*="${prefix}___"]`;
	const q = (root, s) => root.querySelector(s);
	const qa = (root, s) => Array.from(root.querySelectorAll(s));
	const el = (tag, cls, html) => {
		const e = document.createElement(tag);
		if (cls) e.className = cls;
		if (html != null) e.innerHTML = html;
		return e;
	};
	const safe = (label, fn, fallback = undefined) => {
		try { return fn(); } catch (e) { console.warn(`[RR Crimes] ${label}:`, e); return fallback; }
	};
	// Settles as p does, or fails after ms, so a store or lock that never answers cannot hold a flag.
	function withTimeout(p, ms, what) {
		let timer;
		const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + " timeout")), ms); });
		return Promise.race([p, late]).finally(() => clearTimeout(timer));
	}

	// Debug logger, opt-in via localStorage `rr_crimes_debug` = "1" (useful for mobile bug reports)
	let DEBUG = false;
	try { DEBUG = localStorage.getItem("rr_crimes_debug") === "1"; } catch (e) {}
	const log = (...a) => { if (DEBUG) console.log("[RR Crimes]", ...a); };

	// The PC clock is used only as a stopwatch, so it does not matter how wrong it is. Times from
	// other computers are read against the server's clock (ServerTime), never against the PC's.

	// Server time, learned from the RR server's replies. Each reply is stamped to the second and
	// was made between sending and receiving, which bounds server time minus nowMs() to [lo, hi];
	// later replies narrow that. Until it is known, callers use safe defaults.
	const ServerTime = {
		lo: 0, hi: 0, known: false, confirmed: false,
		observe(stampMs, sentAt, receivedAt) {
			if (!Number.isFinite(stampMs) || !(receivedAt >= sentAt)) return;
			const lo = stampMs - receivedAt, hi = stampMs + 999 - sentAt;
			if (this.known && this.confirmed && lo <= this.hi && hi >= this.lo) {
				this.lo = Math.max(this.lo, lo);
				this.hi = Math.min(this.hi, hi);
			} else Object.assign(this, { lo, hi, known: true });
			this.confirmed = true;
		},
		usable() { nowMs(); return this.known && this.confirmed; },
		estimate() { return this.usable() ? nowMs() + (this.lo + this.hi) / 2 : null; },
	};

	// Milliseconds on the PC clock, kept running forward if the clock is set back mid-page.
	const monoNow = typeof performance === "object" && performance && typeof performance.now === "function" ?
		() => performance.now() : () => Date.now();
	let wallSeen = Date.now(), monoSeen = monoNow(), wallCorrection = 0;
	function nowMs() {
		const wall = Date.now(), mono = monoNow(), expected = wallSeen + (mono - monoSeen);
		if (wall < expected - 1000) {
			wallCorrection += expected - wall;
			setTimeout(afterClockSetBack, 0);
		} else if (wall > expected + 1000) {
			// Set forward, or the PC slept: re-check server time, and the session straight away.
			ServerTime.confirmed = false;
			setTimeout(afterClockSetForward, 0);
		}
		wallSeen = wall;
		monoSeen = mono;
		return wall + wallCorrection;
	}
	// Stored times use the plain PC clock so other tabs and later pages read them the same way.
	const toStored = (t) => t - wallCorrection;
	const fromStored = (t) => t + wallCorrection;

	function headerValue(headers, name) {
		if (typeof headers === "string") return headers.match(new RegExp(`^${name}:[ \\t]*(.+?)[ \\t]*$`, "im"))?.[1] || null;
		if (!headers || typeof headers !== "object") return null;
		const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
		return key && headers[key] != null ? String(headers[key]) : null;
	}
	// A reply's own clock reading, from its Date header.
	const replyTime = (headers) => Date.parse(headerValue(headers, "date") || "");

	// Small settings are written to the script manager's store and localStorage, so it survives either one failing or
	// being cleared; the manager's copy is read first.
	function storeGet(k) {
		try { if (typeof GM_getValue === "function") { const v = GM_getValue(k, null); if (v != null) return v; } } catch (e) {}
		try { return localStorage.getItem(k); } catch (e) { return null; }
	}

	function storeSet(k, v) {
		memo?.delete(k);
		try { if (typeof GM_setValue === "function") GM_setValue(k, v); } catch (e) {}
		try { localStorage.setItem(k, v); } catch (e) {}
	}

	function storeDelete(k) {
		memo?.delete(k);
		try { if (typeof GM_deleteValue === "function") GM_deleteValue(k); } catch (e) {}
		try { localStorage.removeItem(k); } catch (e) {}
	}

	// One drawing or planning pass (inPass) reads and parses each stored key once; this tab's writes drop that copy. Nothing
	// is kept between passes, so the next pass always sees another tab's writes, and a press's checks outside a pass read fresh.
	let memo = null;
	const inPass = (fn) => { if (memo) return fn(); memo = new Map(); try { return fn(); } finally { memo = null; } };
	const stored = (k, parse) => {
		if (!memo) return parse(storeGet(k));
		if (!memo.has(k)) memo.set(k, parse(storeGet(k)));
		return memo.get(k);
	};
	const parseJson = (s) => { try { return JSON.parse(s); } catch (e) { return null; } };

	// Protected storage: TornPDA's own store, else the script manager's (GM_* or GM.*). A store that
	// does not answer within STORAGE_TIMEOUT_MS counts as failed.
	function protectedStore() {
		if (typeof window.flutter_inappwebview !== "undefined") {
			if (typeof PDA_storage === "undefined") throw new Error("TornPDA 3.15 or newer is required");
			return { get: k => PDA_storage.get(k, null), set: (k, v) => PDA_storage.set(k, v), del: k => PDA_storage.delete(k) };
		}
		if (typeof GM_getValue === "function") {
			return { get: k => GM_getValue(k, null), set: (k, v) => GM_setValue(k, v), del: k => typeof GM_deleteValue === "function" && GM_deleteValue(k) };
		}
		if (typeof GM !== "undefined" && GM && typeof GM.getValue === "function") {
			return { get: k => GM.getValue(k, null), set: (k, v) => GM.setValue(k, v), del: k => GM.deleteValue(k) };
		}
		return null;
	}
	const timedStore = (op) => withTimeout(Promise.resolve().then(op), STORAGE_TIMEOUT_MS, "storage");

	async function secureGet(k) { const store = protectedStore(); return store ? timedStore(() => store.get(k)) : null; }

	async function secureSet(k, v) {
		const store = protectedStore();
		if (!store) throw new Error("Protected userscript storage unavailable");
		await timedStore(() => store.set(k, v));
	}

	async function secureDelete(k) {
		let store = null;
		try { store = protectedStore(); } catch (e) { return; }
		if (store) await timedStore(() => store.del(k));
	}

	const validApiKey = (value) =>
		typeof value === "string" && /^(?:[A-Za-z0-9]{16}|[A-Za-z0-9]{50})$/.test(value);

	let authApiKey = "";
	let apiKeyLoaded = false;
	let apiKeyChanging = false;

	// Only read here, never rewritten, so one failed storage write cannot lose a saved key.
	async function loadApiKey() {
		const candidate = await secureGet(API_KEY_STORAGE);
		authApiKey = validApiKey(candidate) ? candidate : "";
	}

	async function saveApiKey(value) {
		if (value && !validApiKey(value)) throw new Error("Invalid Torn API key");
		if (value) {
			await secureSet(API_KEY_STORAGE, value);
			if ((await secureGet(API_KEY_STORAGE)) !== value) { throw new Error("API key save could not be verified"); }
		} else { await secureDelete(API_KEY_STORAGE); }
		authApiKey = value;
	}

	function apiKey() { return authApiKey; }

	function requestRaw({ method = "GET", url, body, headers }) {
		const hdrs = Object.assign(body ? { "Content-Type": "application/json" } : {}, headers || {});
		const data = body ? JSON.stringify(body) : null;
		const fromServer = new URL(url).origin === AUTH_API;
		const timeoutMs = fromServer ? 25000 : 15000;
		const sentAt = nowMs();
		const reply = (r) => {
			const response = {
				ok: r.status >= 200 && r.status < 300,
				status: r.status,
				text: r.responseText || "",
				headers: r.responseHeaders || r.headers || "",
				sentAt,
				receivedAt: nowMs(),
			};
			if (fromServer) ServerTime.observe(replyTime(response.headers), sentAt, response.receivedAt);
			return response;
		};

		if (
			typeof window.flutter_inappwebview !== "undefined" &&
			window.flutter_inappwebview &&
			typeof window.flutter_inappwebview.callHandler === "function"
		) {
			const handler = method === "POST" ? "PDA_httpPost" : "PDA_httpGet";
			const call = method === "POST" ?
				window.flutter_inappwebview.callHandler(handler, url, hdrs, data) :
				window.flutter_inappwebview.callHandler(handler, url, hdrs);
			let timeoutId;
			const timeout = new Promise((_, reject) => {
				timeoutId = setTimeout(() => reject(new Error("timeout")), timeoutMs);
			});
			return Promise.race([Promise.resolve(call), timeout]).finally(() => clearTimeout(timeoutId)).then(reply);
		}

		const gmx =
			(typeof GM_xmlhttpRequest === "function" && GM_xmlhttpRequest) ||
			(typeof GM !== "undefined" && GM && typeof GM.xmlHttpRequest === "function" &&
				GM.xmlHttpRequest.bind(GM)) ||
			null;
		if (!gmx) return Promise.reject(new Error("GM_xmlhttpRequest unavailable"));
		return new Promise((resolve, reject) => {
			gmx({
				method,
				url,
				headers: hdrs,
				data,
				timeout: timeoutMs,
				// Lets Tampermonkey send requests side by side (its issue #2215); none of these services redirects.
				redirect: "manual",
				onload: (r) => resolve(reply(r)),
				onerror: reject,
				ontimeout: () => reject(new Error("timeout")),
			});
		});
	}

	async function requestJson(options) {
		const response = await requestRaw(options);
		let data;
		try { data = JSON.parse(response.text); } catch (e) { if (response.ok) throw new Error("Invalid JSON response"); }
		if (!response.ok) {
			const error = new Error("HTTP " + response.status);
			error.status = response.status;
			error.body = data;
			error.retryAfter = retryAfterMs(response.headers);
			throw error;
		}
		return data;
	}

	const SESSION_STORAGE = "rr_crimes_session_v1";
	// Saved as JSON text, which every store keeps (TornPDA's included); a record saved as an object by 2.2.2 or older still reads.
	function parseSession(v) {
		if (typeof v === "string") { try { v = JSON.parse(v); } catch (e) { return null; } }
		return v && typeof v === "object" ? v : null;
	}
	function retryAfterMs(headers) {
		const raw = headerValue(headers, "retry-after");
		if (!raw) return 0;
		const seconds = Number(raw);
		if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
		// A date is measured against the same reply's clock, never this PC's.
		const stamp = replyTime(headers), from = Number.isFinite(stamp) ? stamp : ServerTime.estimate();
		return from == null ? 0 : Math.max(0, Date.parse(raw) - from) || 0;
	}
	async function keyFingerprint(key) {
		const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
		return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
	}
	const Gate = {
		state: "unknown", token: null, expiresAt: 0, renewedAt: 0, playerId: null, factionId: null,
		nextTryAt: 0, busy: false, gen: 0, refreshTimer: null, expiryTimer: null,
		pass() { return this.state === "ok" && !!this.token && nowMs() < this.expiresAt; },
		reset() {
			this.gen++;
			if (this.refreshTimer) clearTimeout(this.refreshTimer);
			if (this.expiryTimer) clearTimeout(this.expiryTimer);
			this.expiryTimer = null;
			Object.assign(this, { refreshTimer: null, busy: false, state: "unknown", token: null, expiresAt: 0, renewedAt: 0, playerId: null, factionId: null, nextTryAt: 0 });
		},
		scheduleRefresh() {
			if (this.refreshTimer) clearTimeout(this.refreshTimer);
			const delay = Math.max(1000, Math.min(this.renewedAt + AUTH_REFRESH_MS, this.expiresAt - AUTH_EXPIRY_SKEW_MS) - nowMs());
			this.refreshTimer = setTimeout(() => void this.refresh(true), delay);
		},
		deferRetry(delay = GATE_RETRY_MS) {
			this.state = this.token && nowMs() < this.expiresAt ? "ok" : "unknown";
			// While the current session still works, try a failed renewal once more before it
			// runs out; waiting the full cooldown would clear the page first.
			const renewBy = this.state === "ok" ? this.expiresAt - AUTH_EXPIRY_SKEW_MS - nowMs() : 0;
			const wait = Math.max(GATE_RETRY_MS, delay);
			this.nextTryAt = nowMs() + (renewBy > 0 ? Math.min(wait, Math.max(5000, renewBy)) : wait);
			if (this.refreshTimer) clearTimeout(this.refreshTimer);
			this.refreshTimer = setTimeout(() => void this.refresh(true), this.nextTryAt - nowMs());
			onGateChange();
		},
		accept(saved) {
			const now = nowMs();
			if (!saved || typeof saved.token !== "string" || !saved.token.length || saved.token.length > 4096 ||
				!Number.isFinite(saved.expiresAt) || saved.expiresAt <= now + AUTH_EXPIRY_SKEW_MS || saved.expiresAt > now + AUTH_MAX_TTL_MS ||
				!Number.isFinite(saved.renewedAt) || saved.renewedAt > now || saved.renewedAt < now - AUTH_MAX_TTL_MS ||
				!Number.isSafeInteger(saved.playerId) || saved.playerId < 1 || !Number.isSafeInteger(saved.factionId) || saved.factionId < 1) return false;
			Object.assign(this, { token: saved.token, expiresAt: saved.expiresAt, renewedAt: saved.renewedAt, playerId: saved.playerId, factionId: saved.factionId, state: "ok", nextTryAt: 0 });
			if (this.expiryTimer) clearTimeout(this.expiryTimer);
			this.expiryTimer = setTimeout(() => {
				if (nowMs() >= this.expiresAt) { this.token = null; this.state = "unknown"; onGateChange(); }
			}, this.expiresAt - nowMs() + 10);
			this.scheduleRefresh();
			onGateChange();
			return true;
		},
		async refresh(force = false) {
			if (apiKeyChanging) return;
			const key = apiKey();
			if (!key) { if (this.state !== "denied") { this.reset(); this.state = "denied"; onGateChange(); } return; }
			if ((!force && this.pass() && nowMs() < this.expiresAt - AUTH_EXPIRY_SKEW_MS) || this.busy || nowMs() < this.nextTryAt) return;
			const gen = this.gen;
			this.busy = true;
			try {
				const fingerprint = await keyFingerprint(key);
				const renew = async () => {
					if (gen !== this.gen || key !== apiKey()) return;
					// A key saved or removed in another tab replaces this tab's.
					const current = await secureGet(API_KEY_STORAGE);
					if (gen !== this.gen || key !== apiKey()) return;
					if (current !== key) { adoptKey(current); return; }
					const saved = parseSession(await secureGet(SESSION_STORAGE));
					if (gen !== this.gen || key !== apiKey()) return;
					const stored = saved ? { ...saved, expiresAt: fromStored(saved.expiresAt), renewedAt: fromStored(saved.renewedAt) } : null;
					if (stored?.keyFingerprint === fingerprint && (!force || stored.renewedAt + AUTH_REFRESH_MS > nowMs()) && this.accept(stored)) return;
					const sentAt = nowMs();
					const response = await requestRaw({ method: "POST", url: AUTH_API + "/v1/session", body: { apiKey: key, app: "crimes", clientVersion: VERSION } });
					if (gen !== this.gen || key !== apiKey() || await secureGet(API_KEY_STORAGE) !== key) return;
					if (response.status === 200) {
						const data = JSON.parse(response.text);
						// The server's current second is expiresAt - expiresIn.
						if (Number.isFinite(data.expiresAt) && Number.isFinite(data.expiresIn)) ServerTime.observe((data.expiresAt - data.expiresIn) * 1000, response.sentAt, response.receivedAt);
						// Time the session by the seconds the server says remain, counted from the request.
						// Comparing the server's end time with this PC's clock rejected every fresh session
						// whenever the clock ran even slightly slow.
						const serverNow = ServerTime.estimate();
						const lifetime = Number.isFinite(data.expiresIn) ? data.expiresIn * 1000 : serverNow == null ? NaN : Number(data.expiresAt) * 1000 - serverNow;
						const session = { token: data.token, expiresAt: sentAt + Math.min(lifetime, AUTH_MAX_TTL_MS), renewedAt: nowMs(), playerId: data.playerId, factionId: data.factionId, keyFingerprint: fingerprint };
						if (!this.accept(session)) throw new Error("Invalid authorization response");
						// Shared with other tabs and later pages; a store that refuses the write only costs them a login.
						await secureSet(SESSION_STORAGE, JSON.stringify({ ...session, expiresAt: toStored(session.expiresAt), renewedAt: toStored(session.renewedAt) })).catch(() => {});
					} else if (response.status === 401 || response.status === 403) {
						await secureDelete(SESSION_STORAGE);
						if (gen !== this.gen) return;
						this.token = null; this.expiresAt = 0; this.state = "denied"; this.nextTryAt = nowMs() + GATE_RETRY_MS; onGateChange();
					} else this.deferRetry(retryAfterMs(response.headers));
				};
				// Web Locks keep tabs from logging in at once; a lock not granted in time is not waited for.
				if (navigator.locks?.request) {
					const wait = new AbortController(), timer = setTimeout(() => wait.abort(), LOCK_TIMEOUT_MS);
					try { await navigator.locks.request("rr-crimes-session", { signal: wait.signal }, () => { clearTimeout(timer); return renew(); }); }
					catch (e) { if (e?.name !== "AbortError") throw e; await renew(); }
					finally { clearTimeout(timer); }
				} else await renew();
			} catch (e) { if (gen === this.gen) this.deferRetry(); }
			finally { if (gen === this.gen) this.busy = false; }
		},
	};

	// A session stored before the PC clock was set back carries times from the old setting.
	function afterClockSetBack() { secureDelete(SESSION_STORAGE).catch(() => {}); }

	// After the clock jumps forward the session may look spent: renew now rather than at the next timer.
	function afterClockSetForward() { if (apiKeyLoaded) void Gate.refresh(); }

	// Another tab saved or removed the key: this tab follows it.
	function adoptKey(value) {
		authApiKey = validApiKey(value) ? value : "";
		Gate.reset();
		onGateChange();
	}

	// The panel follows the gate: sign-in prompt, button off until the session is OK. Prices are read once signed in.
	function onGateChange() { if (dataWanted) Materials.wake(); Panel.refresh(); }
	// Recipes and prices are read only once a page this script drives (the Arson page) shows, not on every crimes page.
	// From then Torn's list is due within LIST_WAIT_MS.
	let dataWanted = false, listDue = 0;
	function wantData() {
		if (dataWanted) return;
		dataWanted = true;
		listDue = nowMs() + LIST_WAIT_MS;
		setTimeout(() => Panel.refresh(), LIST_WAIT_MS);
		void Recipes.load().then(() => Panel.refresh());
		Materials.wake();
	}

	async function applyApiKey(value) {
		if (apiKeyChanging) throw new Error("API key change already in progress");
		apiKeyChanging = true;
		try {
			Gate.reset();
			onGateChange();
			await secureDelete(SESSION_STORAGE);
			await saveApiKey(value);
		} finally { apiKeyChanging = false; }
		onGateChange();
		void Gate.refresh();
	}

	// ---- torn-data ----
	// Torn's own Arson data, read from the crimesData replies the page already asks for: the target list (step crimesList,
	// on open, every 5 s and on focus) and the answer to each action (step attempt), presses by hand included. The script
	// never asks Torn for anything itself, and the page receives every reply exactly as Torn sent it.
	const ARSON_TYPE = "13";
	// Torn's action ids (crimeID); 327 dismisses or abandons a target.
	const ACTION = { prepare: 327, inquire: 328, breach: 329, plant: 330, place: 331, ignite: 332, stoke: 333, dampen: 334, collect: 335 };

	// The Arson request a crimesData request is, from the plain values listenTo() reads off it: the list, an attempt or a
	// dismiss (step prepare, 327; ids in the URL). Anything else, other steps and other crimes, is null; so is an abandon,
	// whose ids are in its body.
	function arsonRequest(r) {
		if (!r || r.typeID !== ARSON_TYPE) return null;
		if (r.step === "crimesList") return { step: r.step };
		if (r.step !== "attempt" && r.step !== "prepare") return null;
		const crimeID = Number(r.crimeID), subID = Number(r.subID), item = r.itemID || "";
		if (!Number.isSafeInteger(crimeID) || !Number.isSafeInteger(subID) || crimeID < 1 || subID < 1) return null;
		if (r.step === "prepare" && crimeID !== ACTION.prepare) return null;
		return { step: r.step, crimeID, subID, itemID: /^\d+$/.test(item) ? Number(item) : null };
	}

	// Listens to a window's own fetch and XHR and hands each crimesData reply to deliver(request, text): the request as
	// plain values (a form body cannot be passed between worlds) and the reply's text when it is of crime type `type`, null
	// for other crimes. The fetch wrapper carries `mark` (as __rrc), so the page's world can tell it is there. It reads a
	// copy of each reply and swallows its own errors, so the page gets the same reply, at the same time, whatever happens
	// here. It also runs in the page's own world, from its text: it uses nothing outside itself.
	function listenTo(page, type, deliver, mark) {
		const quiet = (fn) => { try { fn(); } catch (e) {} };
		// What a request asked crimesData for, or null: the list sends its typeID in its form body, an action in its URL.
		const asked = (input, body) => {
			const p = new URL(typeof input === "string" ? input : input?.url || String(input), location.href).searchParams;
			if (p.get("sid") !== "crimesData") return null;
			const step = p.get("step");
			const typeID = step !== "crimesList" ? p.get("typeID") : typeof body?.get === "function" ? body.get("typeID") :
				typeof body === "string" ? new URLSearchParams(body).get("typeID") : null;
			return { step, typeID, crimeID: p.get("crimeID"), subID: p.get("value1"), itemID: p.get("value2") };
		};
		// Each reply object is read once, even if the page is handed the same one twice.
		const seen = new WeakSet(), first = (o) => !seen.has(o) && !!seen.add(o);
		quiet(() => {
			const pageFetch = page.fetch;
			if (typeof pageFetch === "function") {
				page.fetch = Object.defineProperty(function (input, init) {
					const reply = pageFetch.apply(this, arguments);
					quiet(() => {
						const req = asked(input, init?.body);
						// A request that fails is the page's to see; this copy only drops it.
						if (req) reply.then((r) => { if (first(r)) return req.typeID === type ? r.clone().text().then((text) => deliver(req, text)) : deliver(req, null); }).catch(() => {});
					});
					return reply;
				}, "__rrc", { value: mark });
			}
			const xhr = page.XMLHttpRequest?.prototype;
			if (!xhr) return;
			const open = xhr.open, send = xhr.send, urls = new WeakMap(), reqs = new WeakMap();
			xhr.open = function (method, url) {
				quiet(() => urls.set(this, url));
				return open.apply(this, arguments);
			};
			// One listener per XHR; each send's reply is read once, with that send's request (an XHR can be used again).
			xhr.send = function (body) {
				quiet(() => {
					const req = asked(urls.get(this), body);
					reqs.set(this, req);
					if (req && first(this)) this.addEventListener("load", () => quiet(() => {
						const sent = reqs.get(this);
						reqs.delete(this);
						if (sent) deliver(sent, sent.typeID === type ? this.responseText : null);
					}));
				});
				return send.apply(this, arguments);
			};
		});
	}

	// A target as the script keeps it, from Torn's entry for it.
	function tornTarget(t) {
		const flames = Array.isArray(t.flamesPrefetch) ? t.flamesPrefetch : [];
		return {
			subID: Number(t.subID), building: t.title, scenario: t.story, type: t.type,
			actions: (t.availableActions || []).map((a) => ({ crimeID: a.crimeID, nerve: a.nerve, title: a.title })),
			damage: t.damage ?? 0, failReason: t.failReason || null, investigation: t.investigation ?? null,
			icons: t.icons || [], suitable: t.suitable || [], itemsNeeded: t.itemsNeeded || [], sort: t.sort,
			// Unique outcomes held (Torn's star pips), the building's areas, and Torn's fire readings (up to 3, 5 s apart).
			secrets: Number(t.secretsAvailable) || 0, areas: t.areasAmount, flames,
			// The fire as Torn draws it now: its latest timed reading at or before Torn's clock, the first while none is due.
			get snapshot() {
				const now = (Date.now() - TornData.offset) / 1000, f = flames.filter((x) => x.time <= now).pop() || flames[0];
				return f ? { areas: f.areas, averageIntensity: f.averageIntensity, onScene: !!f.firefightersInProgress, incoming: !!f.firefightersIncoming } : null;
			},
		};
	}

	// The member's nerve from Torn's sidebar ("Nerve:" then "120/145"), or null when this page can't read it (another
	// layout, a Torn change): the planner then does not limit by nerve. Found by the label's text and the value's shape,
	// as Torn's class names carry build hashes; the bar's own nerve class is the second way in (the rows' nerve costs
	// share that class, so only the sidebar is searched while it is there).
	const NERVE_VALUE = /^(\d+)\s*\/\s*(\d+)$/;
	function readNerve() {
		try {
			const root = document.getElementById?.("sidebarroot") || document;
			const value = (els) => { for (const e of els) { const m = NERVE_VALUE.exec(text(e)); if (m) return { current: Number(m[1]), max: Number(m[2]) }; } return null; };
			for (const name of qa(root, sel("bar-name"))) if (/^nerve\b/i.test(text(name))) { const v = value(name.parentElement?.children || []); if (v) return v; }
			for (const bar of qa(root, sel("nerve"))) { const v = value(qa(bar, "p, span")); if (v) return v; }
		} catch (e) {}
		return null;
	}

	// Torn's refusal of an action, as its page reads one: DB.uiError, or an error at the reply's top level (its shape is in
	// a part of Torn's page code not read here: text, or an object with a message). "" when there is none.
	const tornError = (json) => {
		const e = json?.DB?.uiError || json?.error;
		return !e ? "" : typeof e === "string" ? e : String(e.message || e.error || "Torn refused it");
	};

	const TornData = {
		targets: new Map(), items: [], offset: 0, empty: false, listeners: {},
		// Each reply this page reads is its own log entry: a random id for the page and a count. (Torn's outcome.ID names its
		// story text and DB.time is whole seconds, so two alike presses in one second look the same.) No other tab sees this
		// page's replies.
		tab: Math.random().toString(36).slice(2, 10), replies: 0,
		// How this page listens, for the bar and Copy log: the way (direct, bridge, sandbox or none); what the page-world
		// checker did ("missing": no GM_addElement, "not added": the manager added nothing, "no answer": added but it never
		// reported, as when the page blocks it, else what it reported: "direct" or "bridge"); the posts refused; the
		// crimesData replies seen (any step or crime) and the Arson lists taken. Counts only, no personal data.
		listen: { mode: "none", checker: "missing", rejected: 0, seen: 0, lists: 0 },
		on(event, fn) { (this.listeners[event] = this.listeners[event] || []).push(fn); },
		emit(event, arg) { for (const fn of this.listeners[event] || []) safe("torn-data " + event, () => fn(arg)); },
		// Listens to the page's own fetch and XHR, one way only (both would log each reply twice).
		// 1. Direct, as 1.2.0: this script wraps the fetch and XHR of its page window. That is the page's own where the
		//    script runs in the page's world (TornPDA, and Tampermonkey when it puts scripts there).
		// 2. Where the manager has GM_addElement, one script added to the page checks, in the page's own world, whether the
		//    page's fetch is the direct wrapper. If it is, it reports "direct" and does nothing more. If not (Tampermonkey MV3
		//    keeps scripts with saved settings in a world of their own, walled off from the page's fetch), it reports
		//    "bridge", wraps the page's fetch and XHR there and posts each reply here. From then the direct wrap's replies
		//    are ignored. If the checker is blocked or missing, the direct wrap carries on as in 1.2.0.
		install() {
			const token = "rrc-" + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
			const deliver = (raw, text) => {
				this.listen.seen++;
				const req = arsonRequest(raw);
				if (req && typeof text === "string") this.take(req, text);
			};
			try {
				// shortcut: a Firefox script sandbox is not wrapped directly: its page cannot call the sandbox's wrappers and
				// would lose its own requests; there only the checker's bridge (GM_addElement) can listen.
				if (typeof exportFunction === "function") this.listen.mode = "sandbox";
				else {
					listenTo(PAGE, ARSON_TYPE, (raw, text) => safe("torn-data", () => this.listen.mode === "direct" && deliver(raw, text)), token);
					this.listen.mode = "direct";
				}
				if (typeof GM_addElement !== "function") return;
				this.listen.checker = "no answer";
				// Only this page's posts to itself, with this page's token, each newer than the last (a replayed post would be
				// logged twice). The manager's window can be a stand-in for the real one, so the sender is compared with the
				// window the message came to. Any other post carrying the key is refused and counted, and so is a reply when
				// the checker did not report "bridge".
				let last = 0;
				window.addEventListener("message", (e) => safe("torn-data", () => {
					const d = e.data;
					if (d?.rrc === undefined) return;
					if (e.source !== e.currentTarget || d.rrc !== token || !(d.n > last)) return void this.listen.rejected++;
					last = d.n;
					if (d.mode === "direct" || d.mode === "bridge") Object.assign(this.listen, { checker: d.mode, mode: d.mode === "bridge" ? "bridge" : this.listen.mode });
					else if (this.listen.mode === "bridge" && d.req) deliver(d.req, d.text);
					else this.listen.rejected++;
				}));
				const mark = JSON.stringify(token);
				const checker = `{ const post = ((n) => (m) => window.postMessage({ rrc: ${mark}, n: ++n, ...m }, location.origin))(0);
					if (window.fetch && window.fetch.__rrc === ${mark}) post({ mode: "direct" });
					else { post({ mode: "bridge" }); (${listenTo})(window, ${JSON.stringify(ARSON_TYPE)}, (req, text) => post({ req, text }), ${mark}); } }`;
				// At document-start the page has no <head> or <body> yet, where GM_addElement adds by default: the parent is named.
				if (!GM_addElement(document.head || document.documentElement, "script", { textContent: checker })) this.listen.checker = "not added";
			} catch (e) { log("torn-data install", e); }
		},
		// One reply. A list replaces the targets; an attempt updates its target and goes in the action log; so does a
		// dismiss, whose reply is the job's final result with no list.
		take(req, text) {
			let json;
			try { json = JSON.parse(text); } catch (e) { return; }
			const DB = json?.DB, refused = req.step !== "crimesList" && tornError(json);
			// Torn refused the action (its page shows the error and no outcome): nothing happened to the target.
			if (refused) {
				Pending.clear(req.subID, req.crimeID);
				return this.emit("refused", { subID: req.subID, crimeID: req.crimeID, message: refused });
			}
			if (req.step === "prepare") return void (DB?.outcome && this.answer(req, DB, null));
			const list = DB?.crimesByType?.targets;
			if (!Array.isArray(list) || DB.uiError) return;
			// A list with no targets is ignored (what Torn sends in jail or hospital is not known): every target stays tracked until
			// collected. It still says that Torn's list came, with nothing in it ("empty"), until a list with targets comes.
			if (req.step === "crimesList") {
				this.listen.lists++;
				this.empty = !list.length;
				if (this.empty) return this.emit("empty");
			}
			if (Number.isFinite(DB.time)) this.offset = Date.now() - DB.time * 1000; // as Torn times its fires
			if (Array.isArray(DB.crimesByType.availableItems)) this.items = DB.crimesByType.availableItems;
			if (req.step === "crimesList") {
				const before = new Set([...this.targets.keys(), ...ActionLog.subIDs()]);
				this.targets = new Map(list.map((t) => [Number(t.subID), tornTarget(t)]));
				// A target no longer listed (collected, dismissed, expired) is gone: listeners still read its log, then it is deleted.
				for (const subID of before) {
					if (this.targets.has(subID)) continue;
					this.emit("gone", subID);
					ActionLog.drop(subID);
				}
				return this.emit("list", this.targets);
			}
			// Torn shows no outcome when the reply answers another action than the one pressed; neither does this.
			const outcome = DB.outcome;
			if (!outcome || Number(DB.lastSubCrimeIDByType) !== req.crimeID) return;
			const raw = list.find((t) => Number(t.subID) === req.subID);
			if (raw) this.targets.set(req.subID, tornTarget(raw));
			this.answer(req, DB, raw);
		},
		// Torn's answer to one action, in the target's log, and "attempt" for it.
		answer(req, DB, raw) {
			const entry = ActionLog.add(req.subID, this.tab + ":" + ++this.replies,
				{ crimeID: req.crimeID, itemID: req.itemID, at: Date.now(), result: DB.outcome.result, damage: raw ? raw.damage ?? 0 : null });
			Pending.clear(req.subID, req.crimeID);
			// An item that worked in a Place, Ignite, Stoke or Dampen is used, for Arsonal (kept once, for good).
			const used = usedItems();
			if (entry && won(entry) && req.itemID && [ACTION.place, ACTION.ignite, ACTION.stoke, ACTION.dampen].includes(req.crimeID) && !used.includes(req.itemID)) {
				storeSet(USED_STORAGE, JSON.stringify(used.concat(req.itemID)));
			}
			if (entry) this.emit("attempt", { subID: req.subID, entry, target: this.targets.get(req.subID) || null });
		},
	};

	// ---- action-log ----
	// Each target's actions, from Torn's attempt and dismiss replies (presses by hand too), and three notes planNow adds
	// (fresh: seen here with nothing placed; off: off recipe for good; lost: Torn's answer to a press never came, for good),
	// kept in this browser only and shared by its tabs through the script manager's store. A target's log is deleted when
	// it leaves Torn's list; nothing is sent anywhere.
	// Each target's log has its own key, so a tab writing one target never writes back another tab's older copy of a
	// different target (the store reaches other tabs late). The index key lists the targets with a log: a race on it
	// can only leave a subID out (its log is still deleted once its target leaves a tab's list) or keep a dropped one
	// (dropped again at the next list). Two tabs writing the same target's log at once (a reply in one, a note in the
	// other) can lose one entry: a lost step then shows as Off recipe and the target is left to the member, the safe side.
	const ACTIONS_STORAGE = "rr_crimes_actions_v1";
	const readList = (k) => stored(k, (s) => { const v = parseJson(s); return Array.isArray(v) ? v : []; });
	const ActionLog = {
		key: (subID) => ACTIONS_STORAGE + ":" + subID,
		get(subID) { return readList(this.key(subID)); },
		// False until this browser saw the target's Inquire, or saw it past Inquire with nothing placed yet (the "fresh" note
		// planNow adds): until then Torn's data decides whether it was started elsewhere (Arson.plan).
		ready(subID) { return this.get(subID).some((e) => e.crimeID === ACTION.inquire || e.result === "fresh"); },
		subIDs() { return readList(ACTIONS_STORAGE).filter(Number.isSafeInteger); },
		// Adds a reply's entry unless an entry with its id is already in. Returns the entry or null.
		add(subID, id, fields) {
			const list = this.get(subID);
			if (list.some((e) => e.id === id)) return null;
			const ignite = list.filter((e) => e.crimeID === ACTION.ignite && e.result === "success").pop();
			const entry = { ...fields, secondsAfterIgnite: ignite ? Math.round((fields.at - ignite.at) / 1000) : null, id };
			storeSet(this.key(subID), JSON.stringify(list.concat(entry)));
			const ids = this.subIDs();
			if (!ids.includes(subID)) storeSet(ACTIONS_STORAGE, JSON.stringify(ids.concat(subID)));
			return entry;
		},
		drop(subID) {
			storeDelete(this.key(subID));
			storeDelete(Pending.key(subID));
			const ids = this.subIDs();
			if (ids.includes(subID)) storeSet(ACTIONS_STORAGE, JSON.stringify(ids.filter((x) => x !== subID)));
		},
	};
	// The arson items this browser has seen used (presses by hand too), as Torn item ids, kept for good: Merits' Arsonal
	// checklist. Nothing is sent anywhere.
	const USED_STORAGE = "rr_crimes_used_v1";
	const usedItems = () => readList(USED_STORAGE).filter(Number.isSafeInteger);
	// A commit this browser made whose reply has not come yet, one per target and shared by the tabs: until it comes the
	// button presses nothing more on that target, and if it has not come a minute after the press (whichever page made it)
	// the target is left to the member for good (planNow swaps the note for the log's "lost" note). Cleared by that
	// target's reply for that action, or Torn's refusal; deleted with the target's log when it leaves Torn's list.
	// shortcut: a note whose target leaves Torn's list while no page is open stays in storage (a few bytes, never read again).
	const PENDING_STORAGE = "rr_crimes_pending_v1";
	const Pending = {
		key: (subID) => PENDING_STORAGE + ":" + subID,
		get(subID) { return stored(this.key(subID), (s) => { const v = parseJson(s); return v && typeof v === "object" ? v : null; }); },
		set(a) { storeSet(this.key(a.subID), JSON.stringify({ subID: a.subID, crimeID: a.crimeID, logLength: ActionLog.get(a.subID).length, at: Date.now() })); },
		clear(subID, crimeID) { if (this.get(subID)?.crimeID === crimeID) storeDelete(this.key(subID)); },
	};

	// Now, at document-start, before Torn's own scripts ask for anything. Everything that touches the page waits for Boot.
	TornData.install();

	// ---- recipes ----
	// Recipes: Torn Arsonist's Ledger by Yukio [906148] (balaclava.app), read live.
	// Prices, names and tools: RR Script Auth's arson materials (Torn market prices), members only.
	const STEP_KINDS = ["evidence", "place", "ignite", "stoke", "dampen"];
	// A malformed remote entry would otherwise throw inside plan() or look profitable, so shape is checked here.
	const validItems = (v) => v === undefined || (Array.isArray(v) && v.every((i) => i && typeof i === "object" && typeof i.resourceId === "string" && Number.isInteger(i.qty) && i.qty > 0));
	const validRecipe = (r) => !!r && typeof r.scenarioName === "string" && !!r.actions && typeof r.actions === "object" &&
		Number.isFinite(r.payoutMin) && Number.isFinite(r.payoutMax) &&
		STEP_KINDS.every((k) => validItems(r.actions[k])) && (r.actions.stokeTime === undefined || typeof r.actions.stokeTime === "string");
	const validMaterial = (m) => !!m && typeof m.id === "string" && typeof m.name === "string" && !!m.name &&
		Number.isSafeInteger(m.tornId) && typeof m.isTool === "boolean" && Number.isFinite(m.price) && m.price >= 0;

	const Recipes = {
		byName: new Map(), state: "loading", dropped: 0,
		// Keeps the entries that look like recipes and drops the rest (their targets are left as "No recipe in the
		// Ledger."). Only a clearly broken list counts as a failed read: not a list, under 200 or under 90% valid.
		accept(list) {
			if (!Array.isArray(list)) return false;
			const good = list.filter(validRecipe);
			if (good.length < 200 || good.length < list.length * 0.9) return false;
			Object.assign(this, { byName: new Map(good.map((r) => [r.scenarioName.toLowerCase(), r])), dropped: list.length - good.length, state: "ok" });
			return true;
		},
		// Read on every Arson page load and kept nowhere; until a read works it is tried again every minute.
		async load() {
			try {
				if (!this.accept(await requestJson({ url: RECIPES_URL }))) throw new Error("Invalid recipe list");
			} catch (e) {
				log("recipes", e);
				if (this.state === "ok") return;
				this.state = "unavailable";
				setTimeout(() => void this.load().then(() => Panel.refresh()), DATA_RETRY_MS);
			}
		},
	};

	const Materials = {
		byId: new Map(), state: "loading", fetchedAt: 0, goodAt: -Infinity, busy: false, due: 0, timer: null,
		accept(data) {
			const list = data?.materials;
			if (!Array.isArray(list) || !list.length || !list.every(validMaterial) || !Number.isFinite(data.fetchedAt)) return false;
			// Price 0 is the server's "Torn gave none". The item is kept (named, so a started target can finish) but marked
			// unpriced: plan() starts no target that would use one up, as it would look free. A tool's price is never used.
			const byId = new Map(list.map((m) => [m.id, { ...m, priced: m.isTool || m.price > 0 }]));
			Object.assign(this, { byId, fetchedAt: data.fetchedAt, goodAt: nowMs(), state: "ok" });
			return true;
		},
		// Members only: read while signed in, again every hour, and a minute after a failure. A failed read keeps the
		// last good prices for up to 2 hours after they were read, so started targets go on; after that all pricing stops
		// until a read works, so nothing is worked on prices this page could not refresh.
		async load() {
			if (this.busy || !Gate.pass()) return;
			this.busy = true;
			let wait = MATERIALS_REFRESH_MS;
			try {
				if (!this.accept(await requestJson({ url: MATERIALS_URL, headers: { Authorization: "Bearer " + Gate.token } }))) throw new Error("Invalid materials list");
			} catch (e) {
				log("materials", e);
				if (!(nowMs() - this.goodAt < MATERIALS_KEEP_MS)) this.state = "unavailable";
				wait = Math.max(DATA_RETRY_MS, e?.retryAfter || 0);
			} finally { this.busy = false; }
			this.due = nowMs() + wait;
			// Replaces the pending read, so a sign-in or a wake after sleep never starts a second hourly chain.
			if (this.timer) clearTimeout(this.timer);
			this.timer = setTimeout(() => this.refresh(), wait);
		},
		refresh() { void this.load().then(() => Panel.refresh()); },
		// A read that came due while signed out happens at the next sign-in.
		wake() { if (Gate.pass() && nowMs() >= this.due) this.refresh(); },
	};

	// ---- arson ----
	const STEP_VERB = { evidence: "Plant", place: "Place", ignite: "Ignite with", stoke: "Stoke with", dampen: "Dampen with" };
	const NEVER = "Torn's answer never came — finish this target by hand";
	// Torn's nerve for each action (its availableActions): Inquire 0, Breach 3, Plant, Place, Ignite, Stoke and Dampen 5, Collect 2.
	const NERVE = { [ACTION.inquire]: 0, [ACTION.breach]: 3, [ACTION.plant]: 5, [ACTION.place]: 5, [ACTION.ignite]: 5, [ACTION.stoke]: 5, [ACTION.dampen]: 5, [ACTION.collect]: 2 };
	// Min PPN as a reason names it, never rounded: $5k, $5.2k, $999, $5,050.
	const minK = (n) => (n % 100 === 0 ? "$" + n / 1000 + "k" : "$" + n.toLocaleString("en-US"));
	// Fire advice: a dampen aims this many points under the limit, pressed once damage is this many seconds from it (two of
	// Torn's readings, so the next list still finds it in time).
	const FIRE_MARGIN = 3, FIRE_AHEAD_S = 10;
	// Arsonal (an honor: use all fifteen): the Ledger's igniters, accelerants and dampeners, in Torn's picker order.
	const ARSONAL = ["lighter", "flamethrower", "molotov", "gasoline", "diesel", "kerosene", "potassium_nitrate", "magnesium", "thermite",
		"oxygen", "methane", "hydrogen", "blanket", "sand", "fire_extinguisher"];
	const inRecipes = new WeakMap(); // a recipe list → the items its recipes use (optional ones left out)
	const cmp = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
	// The project lead's "Not worth it" is the profit reasons a target is left for; every other reason needs the member's
	// hand ("Finish by hand").
	const worthless = (why) => /^(Under \$[\d.,]+k? PPN|Ledger says this loses money|No recipe in the Ledger|Ledger recipe not verified)/.test(why);
	const whyLabel = (why) => (worthless(why) ? "Not worth it" : "Finish by hand");
	// Inquire answers "INQUIRED"; every other action "success" (or "failure", "critical failure", "error").
	const won = (e) => e.result === "success" || e.result === "INQUIRED";
	const text = (e) => (e && e.textContent || "").trim();
	// Profit per nerve as the Ledger shows it: rounded down to $100, in thousands, with any minus sign before the dollar sign.
	const usdK = (n) => { const k = Math.floor(n / 100) / 10; return (k < 0 ? "-$" : "$") + Math.abs(k).toFixed(1) + "k"; };
	// The item a target's slot holds ("Gasoline selected" → "Gasoline"), or null.
	const slotItem = (root) => {
		const label = q(root, sel("itemButton"))?.getAttribute("aria-label") || "";
		return !label || label === "Select item" ? null : label.replace(/ selected$/, "");
	};

	const Arson = {
		detect() { return document.querySelector(".arson-root"); },

		recipeSteps(recipe) {
			const a = recipe.actions, out = [];
			for (const kind of STEP_KINDS) {
				let items = (a[kind] || []).filter((i) => !i.optional);
				if (kind === "ignite" && !items.length) items = [{ resourceId: "lighter", qty: 1 }];
				const park = kind === "dampen" || (kind === "stoke" && !!a.stokeTime && a.stokeTime !== "early");
				for (const i of items) {
					// null when the server's list lacks the material: plan() then leaves the target to the member.
					for (let n = 1; n <= i.qty; n++) out.push({ kind, resourceId: i.resourceId, item: Materials.byId.get(i.resourceId)?.name ?? null, n, of: i.qty, park });
				}
			}
			return out;
		},

		// The Ledger's figures for a recipe at Torn's real nerve: its material cost (the server's market prices, tools free,
		// optional items left out), its nerve (Ignite 5, Collect 2, 5 per item placed, planted, stoked or dampened, and
		// Breach's 3 when the job has one: then it is the Ledger's own 10 + 5 per item) and its profit per nerve on the
		// average payout.
		sums(recipe, breach = NERVE[ACTION.breach]) {
			const a = recipe.actions;
			const used = (kind) => (a[kind] || []).filter((i) => !i.optional);
			let items = 0, cost = 0;
			for (const kind of STEP_KINDS) {
				for (const i of used(kind)) {
					const m = Materials.byId.get(i.resourceId);
					if (kind !== "ignite") items += i.qty;
					if (!m?.isTool) cost += i.qty * (m?.price ?? 0);
				}
			}
			const nerve = NERVE[ACTION.ignite] + NERVE[ACTION.collect] + items * NERVE[ACTION.place] + breach;
			return { cost, nerve, ppn: ((recipe.payoutMin + recipe.payoutMax) / 2 - cost) / nerve };
		},
		profitPerNerve(recipe) { return Arson.sums(recipe).ppn; },
		// A target's whole job, as the planner, the row's pill and the pop-up all count it: Breach's 3 unless this browser
		// saw its Inquire and Torn then offered no Breach (Torn offers one right after the Inquire, if at all). Before the
		// Inquire, or for a target inquired elsewhere, the Breach is assumed (the Ledger's own figure). So the figure only
		// rises after Inquire, and a job that passed Min PPN at Inquire still passes at Breach.
		sumsFor(t, recipe, entries = ActionLog.get(t.subID)) {
			const offered = (crimeID) => !!t.actions?.some((x) => x.crimeID === crimeID), done = (crimeID) => entries.some((e) => e.crimeID === crimeID && won(e));
			const none = done(ACTION.inquire) && !offered(ACTION.inquire) && !offered(ACTION.breach) && !done(ACTION.breach);
			return Arson.sums(recipe, none ? 0 : NERVE[ACTION.breach]);
		},
		// A job's damage requirement from Torn's icons: C2 total destruction, C3 "Less than X%" and C4 "More than X%" (X its
		// value), C5 "Between X% and Y%" (no value: read from its title). {} for none (C1, insurance, pays by the damage).
		requirement(icons) {
			const c = (icons || []).find((i) => /^C[2-5]$/.test(i?.type)), v = Number(c?.value);
			if (!c) return {};
			if (c.type === "C2") return { min: 100 };
			if (c.type !== "C5") return Number.isFinite(v) ? (c.type === "C3" ? { max: v } : { min: v }) : {};
			const m = /(\d+(?:\.\d+)?)%\D+(\d+(?:\.\d+)?)%/.exec(c.title || "");
			return m ? { min: Number(m[1]), max: Number(m[2]) } : {};
		},
		// Advice on a parked Stoke or Dampen, for the member to press (the button never does), or null with no fire reading.
		// From Torn's readings (flamesPrefetch: up to 3, 5 s apart, in Torn's seconds; now is Torn's clock; cur is the reading
		// for now, the later ones Torn's forecast): damage rises at the readings' rate until it meets the areas' average
		// intensity, which falls 0.2 a second, so the fire is heading for `predicted` (Emforus' rules, checked against one
		// recorded fire: advice only). Wait while responders are on scene or at level 3 of 5 (arrest), or the fire is red
		// (a critical failure), now or at the next reading. A dampen when the prediction reaches the limit less FIRE_MARGIN,
		// pressed once damage is FIRE_AHEAD_S from it. A stoke once the momentum has settled now: under the minimum, or on a
		// job that pays by its damage (insurance, or no requirement); never towards a limit.
		fireAdvice(t, kind, now) {
			const r = t.flames || [];
			if (!r.length) return null;
			const first = r[0], last = r[r.length - 1], cur = r.filter((x) => x.time <= now).pop() || first;
			if (cur.stopped) return { advice: "Not needed", why: "The fire is out", predicted: cur.damage };
			const near = [cur, ...r.filter((x) => x.time > cur.time && x.time <= now + 5)];
			if (near.some((x) => x.firefightersInProgress || x.enrouteLevel >= 3)) return { advice: "Wait (responders)", why: "Responders are close: a press risks arrest", predicted: null };
			if (near.some((x) => x.averageIntensity === "red")) return { advice: "Wait (red fire)", why: "The fire is red: a press risks a critical failure", predicted: null };
			const rate = last.time > first.time ? Math.max(0, (last.damage - first.damage) / (last.time - first.time)) : 0;
			const heat = last.areas.reduce((n, a) => n + (a.i || 0), 0) / (last.areas.length || 1);
			const predicted = Math.min(100, last.damage + (heat > last.damage && rate > 0 ? rate * (heat - last.damage) / (rate + 0.2) : 0));
			const { min, max } = Arson.requirement(t.icons), heading = `Heading for about ${Math.round(predicted)}%`;
			const say = (advice, why) => ({ advice, why, predicted: Math.round(predicted * 10) / 10 });
			if (kind === "dampen") {
				if (max === undefined) return say("Not needed", "No damage limit");
				const top = max - FIRE_MARGIN, soon = Math.min(predicted, cur.damage + rate * (now - cur.time + FIRE_AHEAD_S));
				if (predicted < top) return say("Not needed", `${heading}, under ${max}%`);
				return soon >= top ? say("Dampen now", `${heading}, over ${top}%`) : say("Not needed", `Not yet: dampen at about ${top}%`);
			}
			if (min === undefined && max !== undefined) return say("Not needed", `A stoke risks passing ${max}%`);
			if (cur.areas.some((a) => a.momentum > 0)) return say("Not needed", "Still growing: check again when it settles");
			if (max !== undefined && predicted >= max - FIRE_MARGIN) return say("Not needed", `${heading}: a stoke risks passing ${max}%`);
			if (min === undefined) return predicted < 100 ? say("Stoke now", `${heading}; it pays by its damage`) : say("Not needed", "Full damage");
			return predicted < Math.min(100, min + FIRE_MARGIN) ? say("Stoke now", `${heading}, needs over ${min}%`) : say("Not needed", `${heading}, over ${min}%`);
		},
		// The Arsonal checklist: each of the 15 items, whether this browser has seen it used (seen: Torn item ids), and
		// whether it is for the member to use by hand (no recipe uses it: the Molotov Cocktail, Sand, the Fire Extinguisher).
		arsonal(recipes, materials, seen) {
			if (!inRecipes.has(recipes)) inRecipes.set(recipes, new Set([...recipes.values()].flatMap((r) => STEP_KINDS.flatMap((k) => (r.actions[k] || []).filter((i) => !i.optional).map((i) => i.resourceId)))));
			const inUse = inRecipes.get(recipes);
			return ARSONAL.map((id) => { const m = materials.get(id); return { id, name: m?.name ?? id, used: !!m && seen.has(m.tornId), byHand: !inUse.has(id) }; });
		},

		// 1.3.0. Pure but for the clock: Torn's targets (TornData.targets, in Torn's list order), each target's action log,
		// Torn's item stock (TornData.items) and the member's settings in, the next game action per target out. Each action is
		// one press of Torn's own.
		// In: order ("stage" Collect first, "profit" Most profit, "list" Top down); goal ("profit" | "merits"); minPpn (Profit
		// starts no job under it); nerve ({ current, max } from Torn's sidebar, or null: unknown, no limit); drawn (subIDs of
		// rows Torn has drawn: they win a tie); used (Torn item ids seen used here); now (ms on this PC's clock).
		// Out, every listed target not yet collected or dismissed in exactly one of queue, parked, burning, left, waiting:
		//   queue: [action] in press order; parked: [action], the member's to time (a timed Stoke, every Dampen);
		//   action: { subID, kind, crimeID, itemID, item, verb, sub, nerve, retry };
		//   burning: [{ subID }] a lit fire, nothing to press now; left: [{ subID, why }] for the member (worthless(why):
		//   "Not worth it", else "Finish by hand"); waiting: [{ subID, needs? }] nothing to press now, or (needs: its whole
		//   nerve) not started for want of nerve;
		//   fresh: [subID] past Inquire, not seen inquired here, nothing placed (for planNow to note);
		//   data: "ok" | "no-recipes" | "no-prices"; goal: "profit" | "merits";
		//   nerve: { known, current, max, owed }: owed is what the started jobs still need, their Collect included;
		//   fire: [{ subID, kind, advice, why, predicted }] for each parked step with readings (Arson.fireAdvice; advice
		//   "Stoke now" | "Dampen now" | "Not needed" | "Wait (responders)" | "Wait (red fire)");
		//   merits: { arsonal: [{ id, name, used, byHand }] (Arson.arsonal), cooking: [{ subID }] (Cooking With Gas: a 5-area
		//   target not started while the member holds Thermite; a note only, never queued) }.
		// Starting a job (its first nerve, or the Inquire before it) needs Min PPN (Profit), the items it uses up after what
		// started jobs still need, and nerve: what is owed plus its whole job. The jobs that fit are filled best first
		// (Profit: profit per nerve; Merits: its order below), and one that does not fit never holds back the next. Started
		// jobs always finish, and owe their nerve and items even when they are left to the member.
		// Press order: started jobs first, a stoke or dampen whose responders come soonest first; then (Merits, for jobs not
		// started) unique outcomes, then an item not yet seen used (Arsonal), then the least nerve (Hotshot); then the order
		// setting; then a row already drawn; then Torn's order.
		plan({ targets, log, recipes, materials, items, order, goal = "profit", minPpn = PROFIT_FLOOR, nerve = null, drawn = new Set(), used = usedItems(), now = Date.now() }) {
			const data = Recipes.state !== "ok" ? "no-recipes" : Materials.state !== "ok" ? "no-prices" : "ok";
			const burning = [], left = [], waiting = [], rows = [], fresh = [], fires = [], cooking = [];
			const merits = goal === "merits", seen = new Set(used), tornNow = (now - TornData.offset) / 1000;
			const remain = new Map(); // a started job's nerve still to spend, by subID
			const kept = new Map(); // Torn item id → how many started jobs (and jobs let start) still use up
			let index = 0;
			// How many of an item the member can use: none when Torn lists none, marks it locked, or marks it out of fuel
			// (hasAmmo false: a Flamethrower with no fuel, its picker cell disabled).
			const stock = (tornId) => { const i = items.find((x) => x.itemID === tornId); return i && !i.locked && i.hasAmmo !== false ? i.total : 0; };
			// Why a step's item is short; "fuel" when the member has the item but Torn marks it out of fuel.
			const out = (s) => {
				const i = items.find((x) => x.itemID === materials.get(s.resourceId).tornId);
				return "Out of " + s.item + (i && !i.locked && i.total > 0 && i.hasAmmo === false ? " fuel" : "");
			};
			const thermite = stock(materials.get("thermite")?.tornId);
			targets.forEach((t) => {
				const subID = t.subID, at = index++, entries = log.get(subID), last = entries[entries.length - 1], fire = t.snapshot;
				const offered = (crimeID) => t.actions.find((x) => x.crimeID === crimeID);
				const skip = (why) => void left.push({ subID, why });
				const later = () => void (fire ? burning : waiting).push({ subID });
				const recipe = recipes.get(String(t.scenario).toLowerCase());
				const breach = offered(ACTION.breach), inquire = offered(ACTION.inquire), plant = offered(ACTION.plant), collect = offered(ACTION.collect);
				// Started: a nerve-costing action worked here. Its whole job's figures, as the pill and the pop-up show them.
				const started = entries.some((e) => e.crimeID !== ACTION.inquire && won(e));
				const sums = recipe && data === "ok" ? Arson.sumsFor(t, recipe, entries) : null, ppn = sums ? sums.ppn : 0;
				let unseenItem = false, uses = []; // (Merits) an Arsonal item not yet seen used; the steps that use up an item
				// A try that failed is pressed again, marked as a retry. A stoke or dampen meets its responders when its building's
				// response time has run from the Ignite (the Ledger's times; the longest when unknown).
				const act = (rank, kind, crimeID, nerve, verb, more) => {
					const retry = !!last && last.crimeID === crimeID && !won(last);
					const lit = (kind === "stoke" || kind === "dampen") && entries.filter((e) => e.crimeID === ACTION.ignite && won(e)).pop();
					rows.push({ rank, ppn, at, started: started || rank === 0, need: sums ? sums.nerve : 0, uses, unique: t.secrets > 0, newItem: unseenItem,
						burn: lit ? lit.at + (BUILDINGS[t.building]?.[0] > 0 ? BUILDINGS[t.building][0] : 480) * 1000 : Infinity,
						action: { subID, kind, crimeID, itemID: null, item: null, verb: (retry ? "Retry: " : "") + verb, sub: "", nerve, retry, ...more } });
				};
				// Collected or dismissed: finished, though Torn's list can show it a while longer (or, after the last target, until the next one).
				if (entries.some((e) => (e.crimeID === ACTION.collect && won(e)) || e.crimeID === ACTION.prepare)) return;
				if (t.areas === 5 && !started && !t.failReason && thermite > 0) cooking.push({ subID });
				// Nothing, not even a dismiss, while responders are on scene; a started job may still need its Collect.
				if (fire?.onScene) { if (started) remain.set(subID, NERVE[ACTION.collect]); return later(); }
				// Failed (not enough or too much damage) and over: Torn's own dismiss clears it, spending nothing.
				if (t.failReason && !t.actions.length) return act(0, "dismiss", ACTION.prepare, 0, "Dismiss", { sub: t.failReason });
				if (collect) { remain.set(subID, collect.nerve); return act(0, "collect", collect.crimeID, collect.nerve, "Collect"); }
				if (t.failReason) return later(); // no item goes into a failed job
				// A job Torn shows as started (a success logged here, a fire, or Ignite offered) owes at least its Collect, and its
				// Ignite while that is still to press, even when it is left to the member below (they may finish it by hand).
				if (started || fire || offered(ACTION.ignite)) remain.set(subID, NERVE[ACTION.collect] + (!fire && offered(ACTION.ignite) ? NERVE[ACTION.ignite] : 0));
				// Once off recipe, always (planNow's note): a later Place here would make Torn's data look whole again, with the
				// count wrong.
				if (entries.some((e) => e.result === "off")) return skip("Off recipe — finish by hand");
				// Torn's answer to a press never came (planNow's note): what Torn did is unknown, for good. A later reply with the
				// same action id (a Place by hand) is never taken for that answer.
				if (entries.some((e) => e.result === "lost")) return skip(NEVER);
				// Past Inquire with no Inquire seen in this browser. Torn offers Ignite only after a Place and draws a fire only after
				// an Ignite: with neither, nothing was placed, so it is worked as if its Inquire was seen here (Breach and Plant first,
				// the floor and the stock check as it is not started). With either, items were placed and how many is unknown.
				if (!inquire && !log.ready(subID)) {
					if (offered(ACTION.ignite) || fire) return skip("Started outside RR Crimes — finish by hand");
					fresh.push(subID);
				}
				// A step Torn has that the log has not (its reply lost): Torn offers Ignite with no Place logged, or a fire burns
				// with no Ignite logged. The button never repairs a recipe.
				const logged = (crimeID) => entries.some((e) => e.crimeID === crimeID && won(e));
				if ((offered(ACTION.ignite) && !logged(ACTION.place)) || (fire && !logged(ACTION.ignite))) return skip("Off recipe — finish by hand");
				if (data !== "ok") return later(); // held, never pressed, until recipes and prices are both in
				if (!recipe) return skip("No recipe in the Ledger.");
				if (recipe.needsVerification) return skip("Ledger recipe not verified yet.");
				const steps = Arson.recipeSteps(recipe);
				if (steps.some((s) => s.item === null)) return skip("Unknown item in the recipe.");
				unseenItem = steps.some((s) => ARSONAL.includes(s.resourceId) && !seen.has(materials.get(s.resourceId).tornId));
				// A started job owes its whole job less the nerve its log shows spent, at least its Collect, and keeps the items its
				// steps still to press use up (its evidence while Torn may still ask for the Plant).
				if (started) {
					remain.set(subID, Math.max(NERVE[ACTION.collect], sums.nerve - entries.reduce((n, e) => n + (won(e) && NERVE[e.crimeID] || 0), 0)));
					const stepsDone = entries.filter((e) => won(e) && STEP_KINDS.some((k) => ACTION[k] === e.crimeID)).length;
					for (const x of [...steps.filter((y) => y.kind !== "evidence").slice(stepsDone), ...(breach || plant ? steps.filter((y) => y.kind === "evidence") : [])]) {
						const m = materials.get(x.resourceId);
						if (!m.isTool) kept.set(m.tornId, (kept.get(m.tornId) || 0) + 1);
					}
				}
				// Price, Min PPN (Profit; Merits goes by nerve instead, never at a loss) and stock decide only whether to start:
				// before Inquire and again before the first action that costs nerve. A started target is finished whatever they say now.
				if (!started) {
					const unpriced = steps.find((s) => !materials.get(s.resourceId).priced);
					if (unpriced) return skip("No market price for " + unpriced.item);
					if (ppn <= 0) return skip("Ledger says this loses money.");
					if (!merits && ppn < minPpn) return skip(`Under ${minK(minPpn)} PPN (${usdK(ppn)})`);
					// No nerve goes into a target the member cannot finish: every item the recipe uses up, and one of each tool. The
					// evidence only while Torn may still ask for its Plant (Inquire, Breach or Plant offered): past that it is planted.
					const short = steps.find((s) => {
						if (s.kind === "evidence" && !inquire && !breach && !plant) return false;
						const m = materials.get(s.resourceId);
						return stock(m.tornId) < (m.isTool ? 1 : steps.filter((x) => x.resourceId === s.resourceId).length);
					});
					if (short) return skip(out(short));
					uses = steps.filter((x) => !(x.kind === "evidence" && !inquire && !breach && !plant) && !materials.get(x.resourceId).isTool);
				}
				if (inquire) return act(2, "inquire", inquire.crimeID, inquire.nerve, "Inquire");
				if (breach) return act(1, "breach", breach.crimeID, breach.nerve, "Breach");
				if (plant) {
					// The member's own evidence item is planted (Torn chooses which: the one it asks for), so it is checked like any step's.
					const evidence = steps.find((s) => s.kind === "evidence");
					if (evidence && stock(materials.get(evidence.resourceId).tornId) < 1) return skip(out(evidence));
					return act(1, "plant", plant.crimeID, plant.nerve, "Plant " + (evidence?.item || "evidence"));
				}
				// The log against the recipe: each successful Place, Ignite, Stoke or Dampen must be the next step, with its
				// item. The Ledger's evidence step is Torn's Plant, above.
				const todo = steps.filter((s) => s.kind !== "evidence");
				let done = 0;
				for (const e of entries) {
					const kind = STEP_KINDS.find((k) => ACTION[k] === e.crimeID);
					if (!kind || !won(e)) continue;
					const s = todo[done];
					if (!s || s.kind !== kind || materials.get(s.resourceId).tornId !== e.itemID) return skip("Off recipe — finish by hand");
					done++;
				}
				const s = todo[done], a = s && offered(ACTION[s.kind]), itemID = s ? materials.get(s.resourceId).tornId : null;
				if (s && stock(itemID) < 1) return skip(out(s));
				// Torn's own limits: no Stoke at 100% damage, no Dampen once the fire is out.
				const usable = a && !(s.kind === "stoke" && t.damage >= 100) && !(s.kind === "dampen" && fire && fire.areas.every((x) => !x.current));
				if (!usable) return later(); // nothing to press now: Torn does not offer the step (or every step is done)
				act(s.park ? 3 : 1, s.kind, a.crimeID, a.nerve, STEP_VERB[s.kind] + " " + s.item,
					{ itemID, item: s.item, sub: s.of > 1 ? `${s.n} of ${s.of}` : "" });
				// A parked step's fire advice (the member presses it).
				const advice = s.park && Arson.fireAdvice(t, s.kind, tornNow);
				if (advice) fires.push({ subID, kind: s.kind, ...advice });
			});
			// What the started jobs still need, those left to the member included.
			const owed = [...remain.values()].reduce((n, r) => n + r, 0);
			const byOrder = (a, b) => order === "stage" ? cmp(a.rank, b.rank) : order === "profit" ? cmp(b.ppn, a.ppn) : order === "list" ? cmp(a.at, b.at) : 0;
			const byMerit = (a, b) => cmp(b.unique, a.unique) || cmp(b.newItem, a.newItem) || cmp(a.need, b.need);
			const tie = (a, b) => cmp(drawn.has(b.action.subID), drawn.has(a.action.subID)) || cmp(a.at, b.at);
			// Starting: jobs not started, best first. Each needs the items it uses up beyond what other jobs keep (else it is
			// left, out of that item), then its whole job's nerve within what is left (else it waits); a job let start keeps both.
			let free = nerve && Number.isFinite(nerve.current) ? nerve.current - owed : Infinity;
			const short = new Set(), idOf = (x) => materials.get(x.resourceId).tornId;
			for (const r of rows.filter((x) => !x.started).sort((a, b) => (merits ? byMerit(a, b) : cmp(b.ppn, a.ppn)) || tie(a, b))) {
				const count = new Map();
				for (const x of r.uses) count.set(idOf(x), (count.get(idOf(x)) || 0) + 1);
				const lack = r.uses.find((x) => stock(idOf(x)) - (kept.get(idOf(x)) || 0) < count.get(idOf(x)));
				if (lack) { short.add(r); left.push({ subID: r.action.subID, why: out(lack) + " — kept for another job" }); }
				else if (r.need > free) { short.add(r); waiting.push({ subID: r.action.subID, needs: r.need }); }
				else { free -= r.need; for (const [id, n] of count) kept.set(id, (kept.get(id) || 0) + n); }
			}
			const live = rows.filter((r) => r.rank !== 3 && !short.has(r))
				.sort((a, b) => cmp(b.started, a.started) || cmp(a.burn, b.burn) || (merits && !a.started && byMerit(a, b)) || byOrder(a, b) || tie(a, b));
			const known = free !== Infinity;
			return { queue: live.map((r) => r.action), parked: rows.filter((r) => r.rank === 3).map((r) => r.action), burning, left, waiting, fresh, data,
				goal: merits ? "merits" : "profit", nerve: { known, current: known ? nerve.current : null, max: known ? nerve.max : null, owed }, fire: fires,
				merits: { arsonal: Arson.arsonal(recipes, materials, seen), cooking } };
		},
	};
	// The crimes this script can drive; the panel uses the first whose detect() returns its page root.
	const CRIMES = [Arson];

	// ---- runner ----
	// What the button presses comes from Torn's data only: its list (TornData.targets, in Torn's order) and each target's
	// action log, which Torn's replies fill (presses by hand and other tabs' too); the runner adds only planNow's two notes
	// (fresh, off), never a step. Each press of the button makes at most one click on Torn's page (project lead's rule).
	// Kept only in this page: stuck (left for the member after the page twice did not match, until Torn's data plans
	// something else for it), misses (mismatches in a row per target) and late (a press Torn did not answer in time,
	// watched a minute).
	const stuck = new Map(), misses = new Map(), late = new Map();
	const ROW_PX = 51; // Torn draws each target as a 51 px row of its virtual list
	const TWIN_GAP = 5; // twins (alike targets) nearer than this many rows in Torn's list are told apart only when all are drawn
	const ANSWER_MS = 10 * 1000; // a press Torn has not answered by then is "no answer"
	const LATE_WATCH_MS = 60 * 1000; // a press's answer is watched for until this long after the press, then counts as lost
	// Torn's commit button title for each action.
	const TITLE = { inquire: "Inquire", breach: "Breach", plant: "Plant", place: "Place", ignite: "Ignite", stoke: "Stoke", dampen: "Dampen", collect: "Collect" };
	let listSeen = false; // Torn's list has come: until then nothing is planned or pressed
	function readLog() {
		try { const list = JSON.parse(storeGet(LOG_STORAGE)); return Array.isArray(list) ? list : []; } catch (e) { return []; }
	}
	// What Copy log copies: one JSON line per click record, after a line with how this page listens to Torn and one with
	// how many Ledger entries this page dropped (counts only, never the entries).
	const logText = () => {
		const l = TornData.listen;
		return [{ listen: l.mode, checker: l.checker, rejected: l.rejected, repliesSeen: l.seen, listsTaken: l.lists },
			...(Recipes.dropped ? [{ recipesDropped: Recipes.dropped }] : []), ...readLog()].map((x) => JSON.stringify(x)).join("\n");
	};
	// The bar's note when Torn's list never came: which part failed, e.g. "listening directly, checker blocked by the page,
	// 0 Torn replies seen" (a checker not added: the script manager refused it; added but silent: the page blocked it).
	const listenNote = () => {
		const l = TornData.listen;
		const how = { direct: "listening directly", bridge: "listening from inside the page", sandbox: "not listening from this script sandbox", none: "not listening" }[l.mode];
		const checker = l.rejected ? `, messages refused: ${l.rejected}` : l.checker === "not added" ? ", checker not added" : l.checker === "no answer" ? ", checker blocked by the page" : "";
		return `${how}${checker}, ${l.seen} Torn replies seen`;
	};
	// The whole note, as the settings sheet (and the bar, on hover) shows it.
	const listLost = () => `Can't read Torn's list in this browser — reload the page (${listenNote()})`;
	// The same, short enough to show whole on a phone's bar ("checker blocked"); the full note is in the settings sheet.
	const listenWhy = () => {
		const l = TornData.listen;
		return l.mode === "none" || l.mode === "sandbox" ? "not listening" : l.rejected ? "messages refused" : l.checker === "not added" ? "checker not added" :
			l.checker === "no answer" ? "checker blocked" : "no replies seen";
	};

	// Checks fn now and then once per frame until it returns something truthy, or once more when ms pass (a hidden tab draws
	// no frames). It only waits; it never presses.
	function waitFor(fn, ms) {
		return new Promise((resolve) => {
			let frame = 0;
			const check = () => safe("wait", fn, null);
			const done = (v) => { clearTimeout(timer); cancelAnimationFrame(frame); resolve(v || null); };
			const timer = setTimeout(() => done(check()), ms);
			const tick = () => { const v = check(); if (v) done(v); else frame = requestAnimationFrame(tick); };
			tick();
		});
	}

	// A planned action as it stands: its kind, its item and how many entries its target's log holds (Torn's replies and
	// planNow's notes alike).
	const sig = (a) => `${a.kind}:${a.itemID}:${ActionLog.get(a.subID).length}`;
	// The plan for now, from Torn's data: empty until Torn's first list, and while Torn's latest list has no targets. A
	// stuck target is in Finish by hand instead, until Torn's data plans something else for it. A target whose commit Torn
	// has not answered waits for that answer, pressed no more, whichever page or tab made the press (a reload mid-step, or
	// another tab's press: its reply is logged by whichever tab gets it). Only a minute after the press with no reply does
	// the answer count as lost, and the target is left to the member for good (Dismiss and Collect still work on it).
	// A commit's pending note whose reply is not in the log yet (logged by any tab), or null.
	const awaiting = (subID) => {
		const note = Pending.get(subID);
		return note && !ActionLog.get(subID).slice(note.logLength).some((e) => e.crimeID === note.crimeID) ? note : null;
	};
	const markedLost = (subID) => ActionLog.get(subID).some((e) => e.id === "lost");
	// The bar is redrawn when a waiting note goes stale, with no list or reply needed: one timer, for the earliest.
	let wakeAt = 0, wakeTimer = 0;
	const wakeIn = (ms) => {
		if (wakeTimer && monoNow() + ms >= wakeAt) return;
		clearTimeout(wakeTimer);
		wakeAt = monoNow() + ms;
		wakeTimer = setTimeout(() => { wakeTimer = 0; Panel.refresh(); }, ms);
	};
	// The member's nerve for planning. Torn's replies carry no nerve and its sidebar catches up on its own time, so a
	// running count of nerve the bar does not show yet is taken off its value (never added): each reply this page logs
	// adds its nerve, each drop of the bar's value takes as much off, oldest first, and each counts NERVE_LAG_MS at most.
	// A drop with no reply to take off waits for one as long (the bar can show a press before its reply comes).
	const NERVE_LAG_MS = 3000;
	let barSeen = null, unshown = []; // the bar's last value; [{ n, at }]: n > 0 a reply's nerve, n < 0 a drop with no reply yet
	const expireNerve = (now = monoNow()) => { unshown = unshown.filter((x) => now - x.at >= 0 && now - x.at < NERVE_LAG_MS); };
	const settleNerve = (n) => {
		expireNerve();
		for (const x of unshown) {
			if (!n) break;
			if (Math.sign(x.n) === Math.sign(n)) continue;
			const take = Math.sign(n) * Math.min(Math.abs(n), Math.abs(x.n));
			x.n += take;
			n -= take;
		}
		unshown = unshown.filter((x) => x.n);
		if (n) unshown.push({ n, at: monoNow() });
	};
	TornData.on("attempt", ({ entry }) => { if (NERVE[entry.crimeID]) settleNerve(NERVE[entry.crimeID]); });
	function nerveNow() {
		const read = readNerve(), now = monoNow();
		if (!read) { barSeen = null; return null; }
		if (barSeen === null) unshown = []; // replies before the bar could be read are in its first value
		expireNerve(now);
		if (barSeen !== null && read.current < barSeen) settleNerve(read.current - barSeen);
		barSeen = read.current;
		return { current: Math.max(0, read.current - unshown.reduce((s, x) => s + Math.max(0, x.n), 0)), max: read.max };
	}
	function planNow() {
		const none = (data) => ({ queue: [], parked: [], burning: [], left: [], waiting: [], fresh: [], data, goal: goal(),
			nerve: { known: false, current: null, max: null, owed: 0 }, fire: [], merits: { arsonal: [], cooking: [] } });
		if (!listSeen) return none("no-list");
		if (TornData.empty) return none("no-targets");
		const p = Arson.plan({ targets: TornData.targets, log: ActionLog, recipes: Recipes.byName, materials: Materials.byId, items: TornData.items,
			order: order(), goal: goal(), minPpn: minPpn(), nerve: nerveNow(), drawn: new Set(drawnRows().keys()), now: Date.now() });
		// The target whose item list the last press opened stays first while that list is open: Torn keeps each row's list
		// open until a pick (or a click outside it, which RR's presses keep from Torn), and with another target's opened
		// beside it neither could be chosen from.
		const opened = Runner.opened && rowOf(Runner.opened.subID), keep = opened && expanded(opened) ? p.queue.findIndex((x) => x.subID === Runner.opened.subID) : -1;
		if (keep > 0) p.queue.unshift(...p.queue.splice(keep, 1));
		// Seen here with nothing placed: noted once in its log, as its Inquire would be, so its own Places from now on are
		// counted (Torn then offers Ignite) and not taken for ones made elsewhere. Never a reply: a pending note still waits.
		for (const subID of p.fresh) ActionLog.add(subID, "fresh", { crimeID: null, itemID: null, at: Date.now(), result: "fresh", damage: null });
		for (const [subID, s] of stuck) {
			const list = [p.queue, p.parked].find((l) => l.some((x) => x.subID === subID)), i = list ? list.findIndex((x) => x.subID === subID) : -1;
			if (!list || sig(list[i]) !== s.sig) { stuck.delete(subID); misses.delete(subID); continue; }
			list.splice(i, 1);
			p.left.push({ subID, why: s.why, stuck: true });
		}
		for (const subID of TornData.targets.keys()) {
			const note = awaiting(subID), lists = [p.queue, p.parked, p.burning, p.waiting, p.left];
			if (!note) continue; // no note, or its reply is in the log already (logged by any tab)
			const list = lists.find((l) => l.some((x) => x.subID === subID));
			if (!list) continue; // finished
			list.splice(list.findIndex((x) => x.subID === subID), 1);
			// Stale by age alone (a note dated ahead of this PC's clock, as after the clock was set back, counts as stale).
			const age = Date.now() - note.at;
			if (age >= 0 && age < LATE_WATCH_MS) { p.waiting.push({ subID }); wakeIn(LATE_WATCH_MS - age + 50); continue; }
			p.left.push({ subID, why: NEVER });
			// Noted in the log for good (Arson.plan reads it), so a later reply with the same action id (a Place by hand) is never
			// taken for this answer. The pending note goes only once the log holds that, so the target is never offered meanwhile.
			ActionLog.add(subID, "lost", { crimeID: null, itemID: null, at: Date.now(), result: "lost", damage: null });
			if (ActionLog.get(subID).some((e) => e.id === "lost")) storeDelete(Pending.key(subID));
		}
		// Off recipe sticks (Arson.plan reads the note): written after the notes above, so a press still waiting for Torn's
		// answer is never marked by its own reply's delay.
		for (const l of p.left) if (l.why === "Off recipe — finish by hand") ActionLog.add(l.subID, "off", { crimeID: null, itemID: null, at: Date.now(), result: "off", damage: null });
		return p;
	}

	// A target's row, or null while Torn has not drawn it (Torn draws only the rows near the screen). Rows are matched by
	// building and scenario; twins (alike in both) by Torn's list order when all are drawn. A dismissed or collected row
	// leaves Torn's page before its next list, so the rows below can sit higher than that list says: only a twin well
	// clear of the others is matched by its own place (index x 51 px); a nearer one waits until they are all drawn.
	const rowKey = (r) => { const s = q(r, sel("scenario")); return text(s?.previousElementSibling) + "|" + text(s); };
	const rowTop = (r) => Number(/translateY\((-?[\d.]+)px\)/.exec(r.style.transform)?.[1]);
	// Every drawn row's target in one pass over the rows (subID → row), by the rules above; kept for the rest of a drawing pass.
	const ROWS = Symbol("rows");
	function drawnRows() {
		if (memo?.has(ROWS)) return memo.get(ROWS);
		const byKey = new Map(), out = new Map();
		[...TornData.targets.values()].forEach((t, index) => {
			const key = t.building + "|" + t.scenario;
			if (!byKey.has(key)) byKey.set(key, { twins: [], rows: [] });
			byKey.get(key).twins.push({ subID: t.subID, index });
		});
		for (const r of qa(document, ".arson-root .virtual-item")) byKey.get(rowKey(r))?.rows.push(r);
		for (const { twins, rows } of byKey.values()) {
			if (!rows.length) continue;
			rows.sort((x, y) => rowTop(x) - rowTop(y));
			if (twins.length === 1) { if (rows.length === 1) out.set(twins[0].subID, rows[0]); continue; }
			if (rows.length === twins.length) { twins.forEach((t, i) => out.set(t.subID, rows[i])); continue; }
			for (const t of twins) {
				if (twins.some((x) => x !== t && Math.abs(x.index - t.index) < TWIN_GAP)) continue;
				const row = rows.find((r) => rowTop(r) === t.index * ROW_PX);
				if (row) out.set(t.subID, row);
			}
		}
		memo?.set(ROWS, out);
		return out;
	}
	function rowOf(subID) { return drawnRows().get(subID) || null; }
	// Brings a target's row into the page and into view below the pinned bar. A row Torn has not drawn is scrolled to
	// first, at its place down Torn's list. Scrolling is neither a click nor a game action. Every scroll is instant and
	// never takes the page above the bar's docked place (Panel.dock), so the bar and its button stay where they are.
	async function bringRow(subID) {
		if (!rowOf(subID)) {
			const list = q(document, `.arson-root ${sel("virtualList")}`), index = [...TornData.targets.keys()].indexOf(subID);
			if (!list || index < 0) return null;
			window.scrollTo({ top: list.getBoundingClientRect().top + window.scrollY + index * ROW_PX - window.innerHeight / 2, behavior: "instant" });
			Panel.dock(false);
			if (!(await waitFor(() => rowOf(subID), 1500))) return null;
		}
		const row = rowOf(subID);
		row.style.scrollMarginTop = (Panel.box?.offsetHeight || 0) + 8 + "px";
		// Scrolled only when not fully in view below the pinned bar: every scroll makes Torn draw its list again.
		const r = row.getBoundingClientRect();
		if (r.top < (Panel.box?.getBoundingClientRect().bottom || 0) + 8 || r.bottom > window.innerHeight) {
			row.scrollIntoView({ block: "center", behavior: "instant" });
			Panel.dock(false);
		}
		return rowOf(subID);
	}
	// A row's item slot, and whether Torn's item picker is open for it (Torn draws the picker itself outside the row).
	const slotOf = (row) => q(row, sel("itemButton"));
	const expanded = (row) => slotOf(row)?.getAttribute("aria-expanded") === "true";
	const openSlots = () => qa(document, `.arson-root ${sel("itemButton")}[aria-expanded="true"]`).length;
	// What the next press on an action does, from the page as it is: open the row's item picker, choose the recipe's item
	// in it, or press Torn's button (the only game action). A row Torn has not drawn is taken to start at its picker.
	function stepOf(a, row = a.item ? rowOf(a.subID) : null) {
		if (!a.item || (row && slotItem(row) === a.item)) return "press";
		return row && expanded(row) ? "choose" : "open";
	}

	// Torn's late answer to a timed-out press, for the log.
	const lateInfo = (note, entry) => ({ ended: "late", outcome: entry.result, ok: note.a.kind === "dismiss" || won(entry), ms: Math.round(monoNow() - note.at), building: note.building });
	// Torn's late answer to this target's timed-out press, if it came while a press on the target was under way: that
	// press counts it and clicks nothing. Returns "late", or "" while there is none.
	function takeLate(subID, info) {
		const note = late.get(subID);
		if (!note?.entry) return "";
		late.delete(subID);
		if (markedLost(subID)) return ""; // already left for good as "never came": not counted now
		Object.assign(info, lateInfo(note, note.entry));
		return "late";
	}
	// Torn's replies: the answer to the press under way, or the late answer to one that timed out (counted at once,
	// unless a press on that target is under way). Every list (an empty one too) and reply redraws the bar; the answer to
	// the press under way does when the press records it, right after.
	TornData.on("list", () => { listSeen = true; Panel.refresh(); });
	TornData.on("empty", () => { listSeen = true; Panel.refresh(); });
	TornData.on("attempt", ({ subID, entry }) => {
		const wait = Runner.wait, note = late.get(subID);
		if (wait && wait.subID === subID && wait.crimeID === entry.crimeID) return wait.done(entry);
		if (note && note.a.crimeID === entry.crimeID) {
			// A target already left for good as "never came" stays so: its late answer is not counted.
			if (markedLost(subID)) late.delete(subID);
			else if (Runner.subID === subID) note.entry = entry;
			else { late.delete(subID); Runner.record(note.a, "late", lateInfo(note, entry)); }
		}
		Panel.refresh();
	});
	// Torn refused the action under way: its wait ends at once, with Torn's message.
	TornData.on("refused", ({ subID, crimeID, message }) => {
		const wait = Runner.wait;
		if (wait && wait.subID === subID && wait.crimeID === crimeID) wait.done({ refused: message });
		Panel.refresh();
	});
	TornData.on("gone", (subID) => { stuck.delete(subID); misses.delete(subID); late.delete(subID); });

	// What each result says (in the sheet; a warn or bad one also in the bar's band a while), and its colour.
	const SAID = {
		opened: ["ok", (a, i) => `Opened items · ${i.building}`],
		chosen: ["ok", (a, i) => `Chose ${a.item} · ${i.building}`],
		success: ["ok", (a, i) => `Done: ${a.verb} · ${i.building}`],
		fail: ["warn", (a, i) => `Failed: ${a.verb} · ${i.building}. Click to retry`],
		busy: ["warn", () => "Still waiting for Torn's answer"],
		mismatch: ["warn", (a, i) => `Page changed — Torn shows '${i.label}'. Click again`],
		blocked: ["warn", (a, i) => `Torn won't allow it now: ${i.label}`],
		refused: ["warn", (a, i) => `Torn did not act: ${i.seen}`],
		unseen: ["warn", () => "Can't bring this target into view"],
		noanswer: ["warn", () => "No answer from Torn yet — this target waits for it"],
		late: ["ok", (a, i) => i.ok ? "Torn answered late — counted, no press" : "Torn answered late — failed, no press. Click to retry"],
		closed: ["ok", () => "Closed another target's item list"],
		unclosed: ["warn", () => "Close the item list by hand"],
		moved: ["warn", () => "This target moved on — click again"],
		docked: ["ok", () => "Bar back at the top — nothing pressed, click again"],
		"other-tab": ["warn", () => "Another tab is pressing — click again"],
		skipped: ["warn", () => "Target gone, click again"],
		error: ["bad", () => "Something went wrong — see Copy log"],
	};

	// One game action at a time across the member's tabs (Web Locks): a lock another tab holds is not waited for, the
	// press ends as "other-tab". TornPDA has no Web Locks and goes on without.
	const pressLock = (fn) => navigator.locks?.request ? navigator.locks.request("rr-crimes-press", { ifAvailable: true }, (lock) => (lock ? fn() : "other-tab")) : fn();

	const Runner = {
		// opened: { subID, sig }, the action (target and log state) whose picker the last press opened, while no other press
		// came since; shut: the rows whose item lists were open when the last press closed one, while presses found them so.
		busy: false, subID: null, wait: null, opened: null, shut: null,
		// One member press in, at most one click on Torn's page out (and so at most one game action), and only on exactly
		// the target and crime action the panel promised (the main button names that action, so a press makes whichever of
		// its clicks the page needs now: open the items, choose, or Torn's button). shown: a parked step's button names its
		// click, so its press makes only that one.
		async click(a, shown = null) {
			if (this.busy) return this.record(a, "busy");
			this.busy = true;
			this.subID = a.subID;
			const info = { building: TornData.targets.get(a.subID)?.building || "" };
			let result;
			try {
				const go = () => {
					// Torn's late answer to this target's last press may have come meanwhile: counted, nothing clicked.
					const took = takeLate(a.subID, info);
					if (took) return took;
					// The plan may have moved on since the bar was drawn (a reply, another tab, a press by hand): only the promised action goes ahead.
					const p = inPass(planNow), now = [...p.queue, ...p.parked].find((x) => x.subID === a.subID);
					if (!now || now.kind !== a.kind || now.itemID !== a.itemID) return "moved";
					a = now;
					return this.run(a, info, sig(a), shown);
				};
				// One press at a time across the member's tabs (which click it makes is known only once its row is drawn).
				result = await pressLock(go);
			} catch (e) { console.warn("[RR Crimes] click:", e); info.error = String(e?.message || e); result = "error"; }
			finally { this.busy = false; this.subID = null; }
			// Closing another list keeps it only while the target's own list is still open (at Choose); at "Open items" its own
			// is already shut (Torn closed it as the member opened another), so the next "Open items" is no miss.
			const own = result === "closed" && this.opened?.subID === a.subID && rowOf(a.subID);
			this.opened = result === "opened" ? { subID: a.subID, sig: sig(a) } : own && expanded(own) ? this.opened : null;
			if (result !== "closed" && result !== "unclosed") this.shut = null;
			return this.record(a, result, info);
		},
		record(a, result, info = {}) {
			const [tone, said] = SAID[result];
			// A press refused while another is under way ("busy", while spamming) clicked nothing: only the sheet's line says
			// so, nothing shows over the bar, and it is not logged.
			if (result === "busy") { Panel.line(said(a, info), tone); return result; }
			Panel.say(said(a, info), result === "late" && !info.ok ? "warn" : tone);
			// Only these fields reach the log (and Copy log): never the key or the session token. Written once the bar shows the result.
			const list = readLog(), { error, seen, picker, outcome, ended, ms } = info;
			list.push({ at: new Date().toISOString(), subID: a.subID, verb: a.verb, result, error, seen, picker, outcome, ended, ms });
			storeSet(LOG_STORAGE, JSON.stringify(list.slice(-50)));
			return result === "success" || result === "fail" ? "pressed" : result;
		},
		// Torn's reply to this press, the attempt (or dismiss) reply for its target and action ({ refused } when Torn refused
		// it), or null after 10 s.
		answer(a) {
			return new Promise((resolve) => {
				const timer = setTimeout(() => { this.wait = null; resolve(null); }, ANSWER_MS);
				this.wait = { subID: a.subID, crimeID: a.crimeID, done: (entry) => { clearTimeout(timer); this.wait = null; resolve(entry); } };
			});
		},
		// One press: one click on Torn's page, the one the page needs next (stepOf) and its button showed (shown). planned is
		// the shared log's state the action was planned on.
		async run(a, info, planned, shown) {
			if (!Gate.pass()) return "skipped";
			const live = () => rowOf(a.subID);
			// Torn's control for the action: its Dismiss beside a failed target's disabled button, else the commit button.
			const button = (r) => r && q(r, a.kind === "dismiss" ? 'button[aria-label="Dismiss"]' : ".commit-button");
			// A press that found the page other than planned clicks nothing; the second in a row on the same planned action
			// leaves the target to the member, until Torn's data plans something else for it.
			const miss = (result, why) => {
				const s = sig(a), m = misses.get(a.subID), n = m && m.sig === s ? m.n + 1 : 1;
				misses.set(a.subID, { sig: s, n });
				if (n >= 2) stuck.set(a.subID, { why, sig: s });
				return result;
			};
			// Notes what Torn shows. A target Torn took away meanwhile is no mismatch: nothing is clicked and nothing is noted.
			const mismatch = (shows) => {
				if (!live()) return "skipped";
				const b = button(live()), title = text(b && q(b, sel("title"))), label = b?.getAttribute("aria-label") || "";
				info.label = shows || label || "nothing";
				info.seen = shows || `${title} / ${info.label}`;
				return miss("mismatch", `Page didn't match (Torn shows '${info.seen}')`);
			};
			const row = await bringRow(a.subID);
			// Still in Torn's list but not drawn, even once scrolled to: noted like a mismatch.
			if (!row) return TornData.targets.has(a.subID) ? miss("unseen", "Can't bring this target into view") : "skipped";
			const step = stepOf(a, row);
			// The picker this action's last press opened is closed again: noted as a miss, so a picker that keeps closing
			// leaves the target to the member rather than asking for "Open items" for ever.
			if (step === "open" && this.opened?.subID === a.subID && this.opened.sig === planned) miss("opened", "Torn's item picker keeps closing — finish by hand");
			// A parked step's page needs another click than its button showed (its row drawn again with the item still chosen,
			// a picker closed, a slot cleared): nothing is clicked, and its button then shows the right one.
			if (shown && step !== shown) return "moved";
			// Another row's item list is open (Torn keeps each row's list open until a pick or a click outside it, and RR keeps
			// its presses' mouse-ups from Torn): a parked step's button, the member's own click, or a target that left the queue
			// can leave one, and with two open nothing could be chosen. This press's one click is that list's own close button
			// (Torn's "Close item selector", for screen readers); the next press goes on. No miss: the page is as Torn left it.
			// Opening, the first list in the page. Choosing, the newest: the button opens a list only with none open, so the
			// target's own is the older one, and Torn draws each list after those already open.
			if (step === "open" ? openSlots() > 0 : step === "choose" && openSlots() > 1) {
				const closeOf = (list) => qa(list, "button").find((b) => text(b) === "Close item selector");
				// (Torn can draw a list a moment after its slot opens.)
				const list = await waitFor(() => { const all = qa(document, sel("itemSelector")).filter(closeOf); return step === "choose" ? all[all.length - 1] : all[0]; }, 1500);
				const close = list && closeOf(list);
				if (!close?.isConnected) return mismatch("another target's items");
				// The same rows' lists still open as when the last press closed one (however Torn redrew them): that close did
				// nothing (Torn's markup changed, say). Nothing is clicked and the member is asked to close it. No miss: the list is
				// never this target's own (opening, its row's is closed; choosing, its own is the older).
				const open = [...drawnRows()].filter(([, r]) => expanded(r)).map(([id]) => id).sort().join();
				if (this.shut === open) return "unclosed";
				this.shut = open;
				close.click(); // closes Torn's item list: this press's one click, not a game action
				return "closed";
			}
			if (step === "open") {
				// Checked with no wait before the click: the same row, with its slot.
				if (live() !== row || !slotOf(row)) return mismatch();
				slotOf(row).click(); // opens Torn's item picker for this row: this press's one click, not a game action
				return "opened";
			}
			if (step === "choose") {
				// Torn draws its picker outside the row, so it is this row's only while no other row's slot is open too.
				const picker = () => live() === row && expanded(row) && openSlots() === 1;
				if (!picker()) return mismatch("another target's items");
				const cell = await waitFor(() => qa(document, `${sel("itemCellWrap")} button`).find((b) => {
					const label = b.getAttribute("aria-label") || "";
					return label === a.item || label.startsWith(a.item + " ");
				}), 1500);
				info.picker = cell ? cell.getAttribute("aria-label") : "none";
				// Checked again with no wait before the click; an item Torn shows as unusable (none owned) is not clicked.
				if (!cell?.isConnected || cell.getAttribute("aria-disabled") === "true") return mismatch();
				if (!picker()) return mismatch("another target's items");
				cell.click(); // chooses the item in this row's picker: this press's one click, not a game action
				return "chosen";
			}
			// Torn's button for this action, with its item; ready when Torn has not disabled it.
			const shows = (r) => { const b = button(r); return !!b && (a.kind === "dismiss" || text(q(b, sel("title"))) === TITLE[a.kind]) && (!a.item || slotItem(r) === a.item); };
			const ready = (r) => shows(r) && button(r).getAttribute("aria-disabled") !== "true" && !button(r).disabled;
			// Torn's button, ready; Torn's late answer to this target's last press stops the wait.
			const found = await waitFor(() => { if (late.get(a.subID)?.entry) return true; const r = live(); return ready(r) && r; }, 1500);
			const took = takeLate(a.subID, info);
			if (took) return took;
			// The right button, disabled by Torn (no nerve, in jail or hospital…, its reason in the aria-label): nothing is
			// clicked and no miss is counted; the same step is pressed once Torn allows it.
			if (!found && shows(live())) {
				info.label = info.seen = button(live()).getAttribute("aria-label") || "disabled";
				return "blocked";
			}
			// Checked again with no wait before the click: the same row and button, the shared log as when the press was
			// planned (a press by hand or in another tab since would make this one a step too many), and no other tab's commit
			// on it still waiting for Torn's answer (TornPDA has no Web Locks). This press's own note is written after.
			if (!found || live() !== found || !ready(found)) return mismatch();
			if (sig(a) !== planned || awaiting(a.subID)) return "moved";
			// This press replaces any earlier one on the target: its late answer and mismatch run are no longer looked for.
			late.delete(a.subID);
			misses.delete(a.subID);
			const at = monoNow(), reply = this.answer(a);
			Pending.set(a); // nothing more is pressed on this target until Torn answers this commit
			button(found).click(); // the press's one click, and its one game action
			const entry = await reply;
			if (entry?.refused) {
				// Torn refused it and did nothing (its note is cleared): no miss; the same step stays.
				Object.assign(info, { ended: "refused", seen: entry.refused, ms: Math.round(monoNow() - at) });
				return "refused";
			}
			if (!entry) {
				// Torn may still answer: watched until a minute after the press, when its pending note goes stale (the target waits
				// for it meanwhile, see planNow).
				const note = { a, at, building: info.building };
				late.set(a.subID, note);
				setTimeout(() => { if (late.get(a.subID) === note) late.delete(a.subID); }, LATE_WATCH_MS - ANSWER_MS);
				Object.assign(info, { ended: "timeout", ms: Math.round(monoNow() - at) });
				return "noanswer";
			}
			Object.assign(info, { ended: "reply", outcome: entry.result, ms: Math.round(monoNow() - at) });
			// A step this browser could not keep in its log would be offered again: the target is left for the member.
			if (!ActionLog.get(a.subID).some((e) => e.id === entry.id)) stuck.set(a.subID, { why: "This browser did not save the step — finish by hand", sig: sig(a) });
			// Torn's dismiss reply is the job's final result, not whether the dismiss worked.
			return a.kind === "dismiss" || won(entry) ? "success" : "fail";
		},
	};

	// ---- ledger ----
	// The Arsonist's Ledger's display features, which RR Crimes draws itself so a member needs one script: a value pill in the
	// band's colour on each target's row (the only place the profit colour shows, since 1.2.2), a recipe pop-up, building stats
	// and material stats in Torn's item picker, each with the Ledger's display toggle. A pill's band is the planner's own figure
	// (Arson.sumsFor) and its row is found by subID (rowOf), never from row text alone. Only RR's own elements are added, and
	// none of them clicks Torn's page or takes a click from its controls.
	// The Ledger's building and material data, its bands and colours and its pill and pop-up are copied from it under
	// this licence:
	/*
	MIT License

	Copyright (c) Yukio [906148] — Torn Arsonist's Ledger (https://greasyfork.org/en/scripts/580005)

	Permission is hereby granted, free of charge, to any person obtaining a copy
	of this software and associated documentation files (the "Software"), to deal
	in the Software without restriction, including without limitation the rights
	to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
	copies of the Software, and to permit persons to whom the Software is
	furnished to do so, subject to the following conditions:

	The above copyright notice and this permission notice shall be included in all
	copies or substantial portions of the Software.

	THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
	IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
	FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
	AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
	LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
	OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
	SOFTWARE.
	*/
	// The Ledger's buildings: [response time in seconds, flammability 1-5, rurality 1-5, urgency 1-6]; 0, -1 or null where it has none.
	const BUILDINGS = {
		"Bazaar": [60, 4, 2, 4], "Beach Hut": [120, 5, 3, 1], "Firework Store": [60, -1, 2, null], "Fishing Hut": [480, 5, 5, 1],
		"Forgery Workshop": [480, 3, 5, 1], "Hunting Lodge": [480, 4, 5, 1], "Lifeguard Hut": [120, 4, 3, 2],
		"Mobile Home": [120, 4, 3, 2], "Restroom": [120, 1, 3, 6], "Self Storage Container": [240, 3, 4, 1], "Shack": [240, 5, 4, 1],
		"Tool Shed": [120, 5, 3, 1], "Yurt": [120, 5, 3, 1], "Adult Store": [60, 3, 2, 5], "Apartment": [30, 3, 1, 5],
		"Arcade": [60, 4, 2, 4], "Barbershop": [60, 2, 2, 6], "Bookies": [30, 4, 1, 5], "Bordello": [120, 4, 3, 2],
		"Bungalow": [120, 3, 3, 2], "Cafe": [120, 4, 3, 2], "Candle Shop": [60, 5, 2, 3], "Chiropractors Office": [60, 2, 2, 6],
		"Cleaning Agency": [120, 3, 3, 2], "Clock Tower": [30, 4, 1, 5], "Clothing Store": [30, 4, 1, 5],
		"Community Center": [30, 4, 1, 5], "Cottage": [240, 4, 4, 1], "Cyber Cafe": [30, 2, 1, 6], "Dental Surgery": [60, -1, 2, null],
		"Detective Agency": [60, 3, 2, 5], "Diner": [240, 3, 4, 1], "Drugs Lab": [120, 4, 3, 2], "Flower Shop": [60, 3, 2, 5],
		"Funeral Parlor": [120, 4, 3, 2], "Game Shop": [60, 2, 2, 6], "Gas Station": [60, 5, 2, 3], "Hair Salon": [60, 2, 2, 6],
		"Hardware Store": [120, 4, 3, 2], "Homeless Camp": [60, 4, 2, 4], "Jewelry Store": [60, 3, 2, 5], "Lingerie Store": [60, 3, 2, 5],
		"Liquor Store": [60, 4, 2, 4], "Loanshark Office": [60, 3, 2, 5], "Mechanic Shop": [120, 4, 3, 2], "Music Store": [60, 3, 2, 5],
		"Pharmacy": [60, 3, 2, 5], "Police Safehouse": [60, 3, 2, 5], "Printing Store": [60, 5, 2, 3], "Suburban Home": [120, 3, 3, 2],
		"Tattoo Parlor": [60, 4, 2, 4], "Toy Shop": [60, 4, 2, 4], "Travel Agent": [30, 3, 1, 5], "Art Gallery": [60, 4, 2, 4],
		"Bank": [30, 2, 1, 6], "Barn": [0, -1, -1, null], "Bowling Alley": [30, 4, 1, 5], "Car Showroom": [60, 4, 2, 4],
		"Car Wash": [120, 2, 3, 4], "Cinema": [30, 5, 1, 5], "Distillery": [240, 5, 4, 1], "Farmhouse": [480, 4, 5, 1],
		"Fire Station": [60, 1, 2, 6], "Furniture Store": [120, 5, 3, 1], "Grocery Store": [60, 3, 2, 5], "Gym": [30, 2, 1, 6],
		"Laboratory": [480, 3, 5, 1], "Lakehouse": [240, 3, 4, 1], "Law Firm": [60, 3, 2, 5], "Library": [120, 5, 3, 1],
		"Medical Center": [60, 3, 2, 5], "Motorcycle Club": [240, 4, 4, 1], "Newspaper Office": [30, 4, 1, 5], "Nightclub": [30, 4, 1, 5],
		"Office Block": [30, 3, 1, 5], "Penthouse": [30, 3, 1, 5], "Pest Control Hub": [60, 4, 2, 4], "Police Station": [30, 3, 1, 5],
		"Private Security": [60, 2, 2, 6], "Pub": [60, 4, 2, 4], "Recording Studio": [240, 4, 4, 1], "Restaurant": [30, 4, 1, 5],
		"Strip Club": [30, 3, 1, 5], "Subway": [60, 3, 2, 5], "Townhouse": [60, 3, 2, 5], "Ad Agency": [30, 3, 1, 5],
		"Arms Warehouse": [240, 5, 4, 1], "Bus Terminal": [30, 2, 1, 6], "Chemical Plant": [480, 5, 5, 1], "Church": [120, 4, 3, 2],
		"College": [60, 3, 2, 5], "Fertilizer Plant": [480, 5, 5, 1], "Hotel": [60, 4, 2, 4], "Luxury Villa": [240, 3, 4, 1],
		"Manor House": [240, 3, 4, 1], "Paper Mill": [240, 5, 4, 1], "Post Office": [60, 4, 2, 4], "Raceway": [60, 5, 2, 3],
		"Ranch": [480, 4, 5, 1], "Recycling Facility": [240, 5, 4, 1], "Slaughterhouse": [240, 2, 4, 1], "Supermarket": [60, 4, 2, 4],
		"Theater": [60, 5, 2, 3], "Warehouse": [240, 4, 4, 1], "Aircraft Hangar": [480, 5, 5, 1], "Casino": [30, 4, 1, 5],
		"Castle": [480, 2, 5, 1], "Cruise Line": [30, 4, 1, 5], "Data Center": [480, 1, 5, 1], "Electrical Substation": [240, 1, 4, 4],
		"Factory": [240, 4, 4, 1], "Foundry": [240, 2, 4, 1], "Hospital": [30, 3, 1, 5], "Palace": [480, 3, 5, 1],
		"Shopping Mall": [30, 4, 1, 5], "Sports Arena": [30, 4, 1, 5], "TV Studio": [60, 3, 2, 5], "Waste Facility": [480, 5, 5, 1]
	};
	// The Ledger's building stats: [display setting, title, description, short label, place in BUILDINGS, top of its scale (0: a time)].
	const BUILDING_STATS = [
		["responseTime", "Response time", "How long firefighters take to arrive once dispatched.", "RES", 0, 0],
		["flammability", "Flammability", "How fast the fire's intensity scales, and its max destruction speed.", "FLM", 1, 5],
		["rurality", "Rurality", "How isolated the location is — drives dispatch delay and response time.", "RUR", 2, 5],
		["urgency", "Urgency", "How fast the danger alert escalates through response tiers.", "URG", 3, 6],
	];
	// The Ledger's arson information, 0 to 10: accelerants' intensity, momentum, suspicion and ignition and stoking risk;
	// igniters' suspicion. Dampeners have advice only, so the picker shows nothing for them.
	const MATERIAL_INFO = {
		gasoline: { intensity: 1.5, momentum: 6, suspicion: 9, ignitionRisk: 1, stokingRisk: 7,
			advice: "Cheap but risky when stoking. High suspicion and high stoking risk." },
		diesel: { intensity: 2, momentum: 5, suspicion: 7, ignitionRisk: 0, stokingRisk: 1,
			advice: "Lowers crit-rate on ignition, increases visibility. Best combined with solids." },
		kerosene: { intensity: 2, momentum: 10, suspicion: 3, ignitionRisk: 1, stokingRisk: 3,
			advice: "Great as starter, insurance jobs, and small fires. Increases momentum in single area." },
		potassium_nitrate: { intensity: 10, momentum: 6, suspicion: 3, ignitionRisk: 3, stokingRisk: 1,
			advice: "Best for stoking, excellent for <3 zone targets. Increases intensity by 25% of current intensity in single area." },
		magnesium: { intensity: 8, momentum: 6, suspicion: 10, ignitionRisk: 3, stokingRisk: 4,
			advice: "Best as starter, useful when low rurality. Halves dampening effectiveness and intensity decay from firefighters. Increases visibility." },
		thermite: { intensity: 7, momentum: 4, suspicion: 7, ignitionRisk: 3, stokingRisk: 7,
			advice: "Best as starter for total destruction. Multiplies damage rate for each use." },
		oxygen: { intensity: 6, momentum: 2, suspicion: 1, ignitionRisk: 2, stokingRisk: 1,
			advice: "Terrible starter, excellent for stoking 4-5 zone targets. Increases intensity by 25% of current in all areas." },
		methane: { intensity: 4, momentum: 1, suspicion: -3, ignitionRisk: 2, stokingRisk: 3,
			advice: "Excellent spread for large targets. Lowers accumulated suspicion." },
		hydrogen: { intensity: 4, momentum: 1, suspicion: 1, ignitionRisk: 2, stokingRisk: 3,
			advice: "Best used for 3-5 zone targets, and when paired with one solid & one liquid. Averages intensity and momentum across all areas." },
		lighter: { suspicion: 1, advice: "Great for fine-tuning and low suspicion jobs. Provides very small increase in intensity (+2.5%) and momentum. Crit rate depends on accelerants used." },
		molotov: { suspicion: 6, advice: "Great for spreading fires. Moderately high intensity (+17.5%) and momentum to area with lowest intensity based on the main zone momentum. Fixed crit rate." },
		flamethrower: { suspicion: 8, advice: "High intensity/momentum randomly across areas with high visibility." },
	};
	// The Ledger's material stats: [display setting and key, label, title, good when high, description].
	const MATERIAL_STATS = [
		["intensity", "INT", "Intensity", true, "How fiercely the fire burns in the main area. Drives the destruction rate, but pushes dispatch speed and crit-failure risk up when stoking or dampening a hot fire."],
		["momentum", "MOM", "Momentum", true, "Unburned fuel pooling on the property. Feeds future intensity gain, but stoking while momentum is already high risks a severe accident."],
		["suspicion", "SUS", "Suspicion", false, "How obvious this arson material is. Most accelerants raise it, only Methane actively lowers it. Matters most for insurance claim and accidental cause jobs."],
		["ignitionRisk", "IGN", "Ignition risk", false, "Likelihood of a critical failure when this material is used to start the fire."],
		["stokingRisk", "STK", "Stoking risk", false, "Likelihood of a critical failure or accident when this material is used to stoke an already-burning fire."],
	];
	const BAND_COLOR = { negative: "#f66", low: "#fa0", good: "#3c9", excellent: "#c9f", unknown: "#666" };
	const PILL = { negative: "-", low: "$", good: "$$", excellent: "$$$", unknown: "?" };
	const MATERIAL_COLOR = { gasoline: "#d4694b", diesel: "#d7ce45", kerosene: "#5fa1e5", potassium_nitrate: "#aa9988", magnesium: "#c9c9c9",
		thermite: "#aba872", oxygen: "#799f71", methane: "#6095c5", hydrogen: "#a49707" };
	// The Ledger's bands, the same for every member: a loss, up to $5k, up to $10k and over $10k per nerve.
	const bandOf = (ppn) => ppn <= 0 ? "negative" : ppn <= PROFIT_FLOOR ? "low" : ppn <= 10000 ? "good" : "excellent";
	// The Ledger's formats: an item's cost, a payout, a response time.
	const cost$ = (n) => n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}k` : `$${n}`;
	const payout$ = (n) => `$${(n / 1e3).toFixed(0)}k`;
	const time = (s) => s < 60 ? s + "s" : +(s / 60).toFixed(1) + "m";

	// The Ledger's Visuals toggles with its defaults, each group a section of the gear's sheet: display only, kept in this
	// browser. [section title, what it is about, [setting, label, on at first, the setting it sits under]].
	const DISPLAY_STORAGE = "rr_crimes_display_v1";
	const DISPLAY = [
		["Recipe pop-up", "Each target's $ pill shows its profit per nerve in the Ledger's colours. Hover or tap it for the recipe; this is what that shows.", [["scenarioName", "Scenario name", true], ["optionalBadges", "\"optional\" badges", true],
			["stack", "Each item on its own line", true], ["prices", "Item prices", true], ["icons", "Item pictures", false], ["colours", "Coloured fuel names", false]]],
		["Building stats", "The Ledger's figures for each building, on the row's picture (not on phones).", [["building", "Show building stats", false],
			["responseTime", "Response time (RES)", true, "building"], ["flammability", "Flammability (FLM)", true, "building"], ["rurality", "Rurality (RUR)", true, "building"],
			["urgency", "Urgency (URG)", true, "building"]]],
		["Material stats", "The Ledger's 0–10 ratings beside each item in Torn's item picker.", [["materials", "Show material stats", false],
			["intensity", "Intensity (INT)", true, "materials"], ["momentum", "Momentum (MOM)", true, "materials"], ["suspicion", "Suspicion (SUS)", true, "materials"],
			["ignitionRisk", "Ignition risk (IGN)", true, "materials"], ["stokingRisk", "Stoking risk (STK)", true, "materials"]]],
	];
	function display() {
		const saved = stored(DISPLAY_STORAGE, parseJson);
		return Object.fromEntries(DISPLAY.flatMap(([, , rows]) => rows).map(([k, , on]) => [k, typeof saved?.[k] === "boolean" ? saved[k] : on]));
	}

	// A building's stats the member shows: [stat, value].
	const buildingStats = (name, d) => !d.building || !BUILDINGS[name] ? [] :
		BUILDING_STATS.filter((s) => d[s[0]] && BUILDINGS[name][s[4]] > 0).map((s) => [s, BUILDINGS[name][s[4]]]);
	const chip = ([[, , , label, , top], v]) => `<span class="rrc-bchip"><b>${label}</b> ${top ? v : time(v)}</span>`;
	// One material stat as the Ledger draws it: its label, ten segments filled to its value, and the value.
	const meter = ([, label, title, good, about], v) => {
		const n = Math.round(Math.min(10, Math.max(0, v)));
		return `<span class="rrc-matstat" data-good="${good ? 1 : 0}" title="${esc(`${title} ${v}: ${about}`)}"><b>${label}</b>` +
			`<span class="rrc-seg">${'<i class="on"></i>'.repeat(n)}${"<i></i>".repeat(10 - n)}</span><em>${v}</em></span>`;
	};
	// One recipe item as the Ledger lists it: picture, quantity and name (coloured for a fuel), cost, "optional".
	const recipeItem = (i, d) => {
		const m = Materials.byId.get(i.resourceId), cost = m && !m.isTool ? i.qty * m.price : 0, colour = d.colours && MATERIAL_COLOR[i.resourceId];
		return `<span>${d.icons && m ? `<img class="rrc-tip__img" src="/images/items/${m.tornId}/medium.png" srcset="/images/items/${m.tornId}/medium.png 1x, /images/items/${m.tornId}/medium@2x.png 2x" alt="">` : ""}` +
			`<span${i.optional ? ' class="rrc-tip__opt"' : ""}${colour ? ` style="color: ${colour}"` : ""}>${i.qty}× ${esc(m?.name ?? i.resourceId)}</span>` +
			`${d.prices && cost > 0 ? `<span class="rrc-tip__cost"> (${cost$(cost)})</span>` : ""}${i.optional && d.optionalBadges ? '<span class="rrc-tip__badge">optional</span>' : ""}</span>`;
	};
	// The pop-up for a target: why the button leaves it (if it does), the Ledger's recipe card with the button's figures,
	// the building's stats and where it all comes from.
	function recipeCard(t, { why, recipe, sums }, d) {
		const out = why ? [`<p class="rrc-tip__why">${icon("warn", 12)}<span>${whyLabel(why)}: ${esc(why)}</span></p>`] : [];
		if (!recipe) out.push(`<p class="rrc-tip__name">This scenario isn't covered by Arsonist's Ledger yet — no scenario data available.</p>`);
		else {
			const a = recipe.actions, pay = recipe.payoutMax > recipe.payoutMin ? `${payout$(recipe.payoutMin)}–${payout$(recipe.payoutMax)}` : payout$(recipe.payoutMin);
			if (d.scenarioName) out.push(`<p class="rrc-tip__name">${esc(recipe.scenarioName)}</p>`);
			out.push(`<p class="rrc-tip__head">PPN <b${sums ? ` data-band="${bandOf(sums.ppn)}"` : ""}>${sums ? usdK(sums.ppn) : "—"}</b>${recipe.needsVerification ? '<span class="rrc-tip__badge">unconfirmed</span>' : ""}</p>`,
				`<dl class="rrc-tip__stats">${[["Payout", pay], ["Cost", sums ? `~$${(sums.cost / 1e3).toFixed(1)}k` : "—"], ["Nerve", sums ? sums.nerve : "—"]]
					.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`,
				`<dl class="rrc-tip__steps">${[["Evidence", a.evidence], ["Place", a.place], ["Ignite", a.ignite?.length ? a.ignite : [{ resourceId: "lighter", qty: 1 }]],
					["Stoke", a.stoke, a.stokeTime], ["Dampen", a.dampen, a.dampenTime]].filter(([, items]) => items?.length).map(([label, items, when]) =>
					`<div><dt>${label}${typeof when === "string" ? `<span class="rrc-tip__badge">${esc(when)}</span>` : ""}</dt><dd>${items.map((i) => recipeItem(i, d)).join(d.stack ? "<br>" : ", ")}</dd></div>`).join("")}</dl>`);
			if (typeof recipe.notes === "string") out.push(`<p class="rrc-tip__notes">${esc(recipe.notes)}</p>`);
		}
		const stats = buildingStats(t.building, d);
		if (stats.length) out.push(`<dl class="rrc-tip__building">${stats.map(([[, title, about, , , top], v]) =>
			`<div><dt>${title}</dt><dd>${top ? `${v} of ${top}` : time(v)}</dd><dd class="rrc-tip__about">${esc(about)}</dd></div>`).join("")}</dl>`);
		out.push(`<p class="rrc-tip__src">Recipe and data: Torn Arsonist's Ledger by Yukio [906148]</p>`);
		return out.join("");
	}
	// RR's element of class cls directly in a Torn element, with these data attributes and this content. Written only when they
	// change, so a pass that changes nothing writes nothing; no data takes it away.
	function own(parent, cls, data, html = "", style = "") {
		const old = parent && q(parent, `:scope > .${cls}`), sig = data && JSON.stringify(data) + html + style;
		if (!parent || !data) return void old?.remove();
		if (old?.dataset.sig === sig) return;
		let e = old;
		if (!e) { e = parent.appendChild(el("span", "rrc " + cls)); e.setAttribute("aria-hidden", "true"); }
		Object.assign(e.dataset, data, { sig });
		e.style.cssText = style;
		e.innerHTML = html;
	}

	const Ledger = {
		tip: null, at: null, pinned: false,
		// What a target's row shows: its recipe's band by the planner's own profit per nerve, as the Ledger colours every
		// scenario, also for a target the button leaves (its pop-up says why). Unknown with no recipe, or an item the server's
		// list lacks or has no market price for (the figure would look free).
		look(t, plan) {
			const why = plan.left.find((x) => x.subID === t.subID)?.why || null, recipe = Recipes.byName.get(String(t.scenario).toLowerCase()) || null;
			const sums = recipe && Arson.recipeSteps(recipe).every((s) => s.item !== null && Materials.byId.get(s.resourceId).priced) ? Arson.sumsFor(t, recipe) : null;
			return { why, recipe, sums, band: sums ? bandOf(sums.ppn) : "unknown" };
		},
		// Each drawn row's pill and building stats for the bar's plan, and the material stats in Torn's item picker; none until
		// the plan is in. A row whose target is not certain (rowOf: an alike twin) gets none rather than another's.
		decorate(plan) {
			const d = display(), ok = plan?.data === "ok", rows = new Map();
			if (ok) for (const [subID, row] of drawnRows()) rows.set(row, TornData.targets.get(subID));
			const cards = [];
			for (const row of qa(document, ".arson-root .virtual-item")) {
				const card = q(row, ".crime-option-sections"), t = rows.get(row), look = t && this.look(t, plan);
				if (!card) continue;
				// The Ledger's building stats sit over the row's picture on the desktop layout; the phone's rows have no room. They
				// are the card's, not the picture's (Torn fades its picture and all in it), on the picture's own box, read for
				// every row before anything is written (one layout, not one per row).
				const picture = q(card, ".crime-image"), stats = look && picture && !q(card, sel("buildingAndResponderIcons")) ? buildingStats(t.building, d) : [];
				const box = stats.length ? [picture.offsetLeft, picture.offsetTop, picture.offsetWidth, picture.offsetHeight] : null;
				cards.push({ card, t, look, picture, stats: box?.[2] > 0 ? stats : [], box });
			}
			for (const { card, t, look, picture, stats, box } of cards) {
				own(q(card, sel("fireMeter")) || picture, "rrc-pill", look && { sub: t.subID, band: look.band }, look && PILL[look.band]);
				own(card, "rrc-bstats", stats.length > 0 && { sub: t.subID }, stats.map(chip).join(""), stats.length ? `left: ${box[0]}px; top: ${box[1]}px; width: ${box[2]}px; ` +
					`height: ${box[3]}px; grid-template-columns: repeat(${box[2] >= 90 ? 2 : 1}, max-content);` : "");
			}
			this.pickers(ok && d.materials ? MATERIAL_STATS.filter(([k]) => d[k]) : []);
			if (this.at && !this.at.isConnected) this.hide();
		},
		// The material stats beside each item in Torn's picker (its picture names the item): RR's own strip after Torn's cell,
		// never over it, so every click and mouse-up on a cell stays Torn's.
		pickers(shown) {
			const byTorn = new Map([...Materials.byId.values()].map((m) => [m.tornId, m.id]));
			for (const cell of qa(document, `${sel("itemSelector")} ${sel("itemCellWrap")}`)) {
				const img = q(cell, "img"), id = /\/images\/items\/(\d+)\//.exec(`${img?.getAttribute("src")} ${img?.getAttribute("srcset")}`)?.[1];
				const info = MATERIAL_INFO[byTorn.get(Number(id))], html = info ? shown.filter(([k]) => k in info).map((s) => meter(s, info[s[0]])).join("") : "";
				const old = cell.nextElementSibling?.classList.contains("rrc-matstats") ? cell.nextElementSibling : null;
				if (!html) { old?.remove(); continue; }
				if (old?.dataset.sig === html) continue;
				const strip = old || el("div", "rrc rrc-matstats");
				if (!old) cell.after(strip);
				Object.assign(strip, { title: info.advice, innerHTML: html });
				strip.dataset.sig = html;
			}
		},
		// The pop-up: on hover of RR's own pill, or a tap on it (phone). A tap is RR's alone: Torn's page never sees it.
		listen() {
			const mark = (e) => e.target.closest?.(".rrc-pill");
			document.addEventListener("mouseover", (e) => { const m = mark(e); if (m && m !== this.at) safe("tip", () => this.show(m)); });
			document.addEventListener("mouseout", (e) => { const m = mark(e); if (m && m === this.at && !this.pinned && !m.contains(e.relatedTarget)) this.hide(); });
			document.addEventListener("click", (e) => {
				const m = mark(e);
				if (!m) { if (this.pinned && !this.tip?.contains(e.target)) this.hide(); return; }
				e.stopPropagation();
				if (this.pinned && this.at === m) this.hide();
				else safe("tip", () => { this.show(m); this.pinned = this.at === m; });
			}, true);
			// A tap's mouse-up reaches Torn, which closes an open item picker on one (and may redraw the row, so the click can
			// be lost): from its mouse-down, that closing is the member's doing, not a miss.
			document.addEventListener("mousedown", (e) => { if (mark(e)) Runner.opened = null; }, true);
			addEventListener("scroll", () => this.at && this.place(), { capture: true, passive: true });
		},
		show(m) {
			const t = TornData.targets.get(Number(m.dataset.sub)), plan = Panel.plan;
			if (!t || plan?.data !== "ok") return;
			if (!this.tip) {
				this.tip = Object.assign(el("div", "rrc rrc-tip"), { id: "rrc-tip", hidden: true });
				this.tip.setAttribute("role", "tooltip");
				document.body.appendChild(this.tip);
			}
			this.tip.innerHTML = recipeCard(t, this.look(t, plan), display());
			Object.assign(this, { at: m, pinned: false });
			this.tip.hidden = false;
			this.place();
		},
		// Above its pill (below when there is no room), kept on screen, on whole pixels (text between pixels blurs).
		place() {
			if (!this.at?.isConnected) return this.hide();
			const r = this.at.getBoundingClientRect(), w = this.tip.offsetWidth, h = this.tip.offsetHeight;
			this.tip.style.left = Math.round(Math.max(8, Math.min(innerWidth - w - 8, r.left + r.width / 2 - w / 2))) + "px";
			this.tip.style.top = Math.round(r.top - h - 6 >= 8 ? r.top - h - 6 : Math.max(8, Math.min(innerHeight - h - 8, r.bottom + 6))) + "px";
		},
		hide() {
			if (this.tip) this.tip.hidden = true;
			Object.assign(this, { at: null, pinned: false });
		},
	};

	// The Ledger's look on Crest's tokens. Torn's row, fire meter and picture become positioning boxes, as the Ledger makes them.
	const LEDGER_CSS = `
		.arson-root .crime-option-sections { position: relative; }
		.arson-root [class*="fireMeter___"], .arson-root .crime-image { position: relative !important; }
		${Object.entries(BAND_COLOR).map(([band, c]) => `.rrc[data-band="${band}"], .rrc [data-band="${band}"] { --rrc-band: ${c}; }`).join("\n\t\t")}
		/* The row the button presses next (Torn's own row element, which carries its colour): Torn's own hover shade for its
		   kind of row (plain, ready to collect, failed), from Torn's own colours, as if the pointer were on it, its building
		   picture's mask with it. Torn's colours of 2026-12 stand in where the page has none. A colour only: nothing moves. */
		.arson-root { --rrc-aim-row: var(--crimes-crimeOption-hover-bgColor, #fff); --rrc-aim-collect: var(--arson-pending-collect-color-hover, #dceac8); --rrc-aim-failed: var(--arson-failed-target-color-hover, #f4d2d2); }
		body.dark-mode .arson-root { --rrc-aim-row: var(--crimes-crimeOption-hover-bgColor, #2a2a2a); --rrc-aim-collect: var(--arson-pending-collect-color-hover, #43512f); --rrc-aim-failed: var(--arson-failed-target-color-hover, #5b3939); }
		.arson-root .crime-option[data-rrc-aim] { --rrc-aim: var(--rrc-aim-row); }
		.arson-root .pending-collect .crime-option[data-rrc-aim] { --rrc-aim: var(--rrc-aim-collect); }
		.arson-root .failed-target .crime-option[data-rrc-aim] { --rrc-aim: var(--rrc-aim-failed); }
		.arson-root .crime-option[data-rrc-aim], .arson-root .crime-option[data-rrc-aim]:hover { background-color: var(--rrc-aim) !important; }
		.arson-root .crime-option[data-rrc-aim] :is([class*="buildingMask___"], [class*="damageShape___"]) { fill: var(--rrc-aim) !important; }
		/* The value pill: the only place the profit colour shows, as the band's edge and a light wash of it. */
		.rrc.rrc-pill { position: absolute; top: 3px; right: 3px; z-index: 10; min-width: 16px; padding: 2px 3px; border: 1px solid var(--rrc-band, var(--rrc-line)); border-radius: 3px; background: var(--rrc-surface); background: color-mix(in srgb, var(--rrc-band) 18%, var(--rrc-surface)); color: var(--rrc-text); font-size: 11px; font-weight: 700; line-height: 1; letter-spacing: 0; text-align: center; white-space: nowrap; cursor: help; user-select: none; }
		/* Building stats: on the card over Torn's picture (its box is set from the picture's; outside it, as Torn fades the
		   picture and all in it), under the pill. */
		.rrc.rrc-bstats { position: absolute; z-index: 3; display: grid; align-content: center; gap: 2px; padding: 4px 5px; overflow: hidden; pointer-events: none; }
		.rrc .rrc-bchip { padding: 1px 3px; border: 1px solid var(--rrc-line); border-radius: 3px; background: var(--rrc-surface); font-size: 11px; font-weight: 700; line-height: 1.15; white-space: nowrap; }
		.rrc .rrc-bchip b { font-weight: 600; color: var(--rrc-muted); }
		/* Material stats: one grid for the strip, so every label, meter and number lines up; whole-pixel 5 x 6 segments. */
		.rrc.rrc-matstats { display: grid; grid-template-columns: auto auto auto; justify-content: center; align-items: center; gap: 1px 4px; align-self: stretch; padding: 0 6px; font: 600 11px/1.2 var(--rrc-font); color: var(--rrc-muted); }
		.rrc .rrc-matstat { display: contents; }
		.rrc .rrc-matstat b { font-weight: 600; }
		.rrc .rrc-matstat[data-good="1"] { --rrc-band: ${BAND_COLOR.good}; }
		.rrc .rrc-matstat[data-good="0"] { --rrc-band: ${BAND_COLOR.negative}; }
		.rrc .rrc-seg { display: flex; gap: 1px; }
		.rrc .rrc-seg i { width: 5px; height: 6px; background: var(--rrc-line); }
		.rrc .rrc-seg i.on { background: var(--rrc-band); }
		.rrc .rrc-matstat em { font-style: normal; font-weight: 700; color: var(--rrc-band); text-align: right; }
		@media (max-width: 780px) { .rrc.rrc-matstats { grid-template-columns: auto auto; } .rrc .rrc-seg { display: none; } }
		/* The pop-up's shadow is drawn by a layer behind it: a shadow on the pop-up itself turns its text's ClearType off. */
		.rrc.rrc-tip { position: fixed; z-index: 999998; width: max-content; max-width: min(300px, calc(100vw - 16px)); padding: 8px 10px; border: 1px solid var(--rrc-line); border-radius: 6px; background: var(--rrc-surface); box-shadow: none; }
		.rrc.rrc-tip::before { content: ""; position: absolute; top: -1px; right: -1px; bottom: -1px; left: -1px; z-index: -1; border-radius: inherit; box-shadow: var(--rrc-shadow); pointer-events: none; }
		.rrc .rrc-tip__why { display: flex; gap: 4px; margin-bottom: 6px; font-weight: 700; color: var(--rrc-close); }
		.rrc .rrc-tip__why .rrc-icon { flex: none; margin-top: 2px; }
		.rrc .rrc-tip__name { margin-bottom: 2px; color: var(--rrc-muted); }
		.rrc .rrc-tip__head { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; font-size: 14px; }
		.rrc .rrc-tip__head b { color: var(--rrc-band, var(--rrc-text)); }
		.rrc .rrc-tip__stats { display: flex; gap: 10px; margin-bottom: 4px; padding-bottom: 6px; border-bottom: 1px solid var(--rrc-line); }
		.rrc .rrc-tip__stats dt { font-size: 11px; letter-spacing: 0; text-transform: uppercase; color: var(--rrc-muted); }
		.rrc .rrc-tip__steps > div { display: flex; gap: 6px; margin: 2px 0; }
		.rrc .rrc-tip__steps dt { min-width: 56px; color: var(--rrc-muted); }
		.rrc .rrc-tip__badge { margin-left: 4px; padding: 0 3px; border-radius: 2px; background: var(--rrc-text); color: var(--rrc-surface); font-size: 11px; }
		.rrc .rrc-tip__opt { text-decoration: underline wavy var(--rrc-muted); text-underline-offset: 1px; text-decoration-thickness: 1px; }
		.rrc .rrc-tip__cost { font-size: 11px; color: var(--rrc-muted); }
		/* Torn's 60 x 30 item picture at half size, whole (its 120 x 60 one on a sharper screen). */
		.rrc .rrc-tip__img { display: inline-block; width: 30px; height: 15px; margin-right: 4px; vertical-align: -3px; object-fit: contain; }
		.rrc .rrc-tip__notes { margin-top: 5px; font-style: italic; color: var(--rrc-muted); }
		.rrc .rrc-tip__building { display: grid; gap: 4px; margin-top: 6px; padding-top: 6px; border-top: 1px solid var(--rrc-line); }
		.rrc .rrc-tip__building > div { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 8px; }
		.rrc .rrc-tip__building dd { font-weight: 700; }
		.rrc .rrc-tip__building .rrc-tip__about { grid-column: 1 / -1; font-size: 11px; font-weight: 400; color: var(--rrc-muted); }
		.rrc .rrc-tip__src { margin-top: 6px; font-size: 11px; color: var(--rrc-muted); }
	`;

	// ---- panel ----
	let booted = false; // set by Boot; until then (and in the node suite) the bar stays out of the page
	const CREST_FONT_URL = "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&display=swap";
	// [setting, its name in the settings sheet].
	const ORDERS = [["stage", "Collect first"], ["profit", "Most PPN first"], ["list", "Top to bottom"]];
	// The bar's Goal menu: [setting, its name, what it does].
	const GOALS = [["profit", "Profit", "Highest PPN, from Min PPN"], ["merits", "Merits", "Unique outcomes, Arsonal, least nerve"]];
	const FLASH_MS = 4000; // a press's problem shows in the band this long
	const STRAY_MS = 1000; // a press landing where the main button was is the bar's this long after it moved or was pressed
	const order = () => { const o = storeGet(ORDER_STORAGE); return ORDERS.some(([v]) => v === o) ? o : "stage"; };
	// The goal (Profit until set) and Min PPN (profit per nerve to start a job in Profit: $5,000 until set to a number of 0 or more).
	const goal = () => (storeGet(GOAL_STORAGE) === "merits" ? "merits" : "profit");
	const minPpn = () => { const s = storeGet(MIN_PPN_STORAGE), v = s === null || s === "" ? NaN : Number(s); return Number.isFinite(v) && v >= 0 ? v : PROFIT_FLOOR; };
	const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
	// Crest display, as Attack Advisor draws it: the faction skull (64px webp) and the stroke icons the bar and sheet use.
	const SKULL = 'data:image/webp;base64,UklGRuwPAABXRUJQVlA4WAoAAAAwAAAAPwAAPwAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZBTFBIHAUAAA3wRdu2adu2taVcW9fwXF7btm3btm3btm3btrFs2/aweq8lPzT1vvQcERPAlVelzmCPXWZ6aP2SCxa3c1y6lDqDez78TmvLW0NianZ+6V9/OG6Uw5ee6fs+8s6jnHOEEd3BtR70sKm9fvePkS8d2nHPN61vjzJgLIShuObdH3Gt9+y1EpNLc098xOooZzsEyFSnIl3vrbPf/dPGhNS9/mvXR5EtI9NSafpWz73g82fFJFQ86ck5spEpW40QTD/tIR88JHt882+ZG4VxMpVyM5C7N3n7N/45HFea/fRajgAZq9TeIu35kT/8YjietPDRzRwGGeTxyEizbzr8l8NxaPazwxzGiAkawZ5v/sXeeQzFG7YjjJOZqIw0+/6PnelWesTVcwCyPDYLBbKK673y7Ytt0nVeMAoDRkzSkmUX99j1t8M2z9iMYNIyMljy9Gt/eHKzdI2H5MAC2RpbrYx8lUd/bdSo95JRmEqZequdkwGs4n6HndfoKrfKtiosCyMLuZUFYISudZtfu0Fxi40wyICwJSzT3pIBYeg+/zsbrus8PodFtaUQ47REiLJMuubOhzS4yg3CcoWFzNgtq4Shc8f9ou5O6wFYYIFJoXHITuAK4XSLIxrcZliqlAUhozZGyNRa4von1XWukgNkcDKAAFuNnDANnYyuek5dby4MliVjUS1bFUbINLRk0E552VWdbmDJCoFCVaAQ4IRprhBAd9dza1IKZCfLgIxRCRmQaS2XmFuh2ghLxqJSGCwjJpqiZrQ9TaVcValIuMJqZQFeSTVbi7tJpbYyVkluJWNtnaea0bE3KeQxTNQizhhQ/8d7TzNmeVwycWivwfFHPjqNx2KC+e9Fg+0vPnm3YhxOHpflOPsgNfBx7/jotdXOAsvCaiXHPl+l8eiwP75uupUl53c87a8vnpJbwdnvKpoRx1233wo5Tvn73td86i6M86cDmqtzz/VoB/lXxQm9/R/ZzuL+h1zsJuo89ao5wKqxTDKreyWGn3tpX2A1kbnpEz666Qb9x9wyhwGrCmTwGYvgi6ZmAAWqMojuE677hUXXvebaOQyWDBhhyQwP7gNbf39wAchYperBi274qlGdp8KAMGVZGDjnSwD5h08pBCiSS7IMKja7rvv9A3tYAJZJtgBir14p/j9zm0RjGSD/qaD+tMVbklySkZFLm79SyfGpV/RLclWlVw5Rg7W3vvaaqAQyteecSaUPvOrVsGi5+TXRMI7+2vtnUUVD/66HZl7xpUWWL7q25BajvY6l8fAf/3nrbCOLOMNdFc+dWfreaGufu3XAauB85PfUjNH3zn3lICEswMl4r6vvun3be+QH3ehzG/+9RR9kq8rbp34k0Xb7s3/8+O0MMjgZdPNv/fjBmxG3fsBT33bKZgBOxghW3nKwaO/D3/qy+xV5mPpJIaGbv2EtRyDt/p7VXFJs5aJbxMbXumKcefmVo4WLz+3e7el/fPYOkO6dwwCaIgz5fwsfObN7tz3in33GHMv/vQi2/verm70kA8iUjcCy//nxxNZ/zkliwsPV+a4NOIUAYZCVHvJdwMHkOw/IYQHINNW1L142l8rigWEZi3oj0GDXMy8tu4VFrUV95ypncCld7RUkVSlUEXZEupSsPeH6d7zJDWcXdwi8PC/Ip1/r9AtO/6a4tC79cv/jFh+49fyrdHvDd7+zO4ylr8feRa/gUusc+fxfFV8aLezo7PrT4cXDYe80cWmPYO28C8+HA4LLdVZQOCDaCAAAsCYAnQEqQABAAD4tEIVCoaEN/vwMAWJbAC44cDRnnh908xOqf0n7w/knyipR+zH8r+VXYO+5X3AP0i/sv209wDzAfrR+tPtC/sB7uPQH/pH+A9Xv/b+xv6AH69elr+2HwP/2n/X/tb8BX7Cf9TOAP47+EHex/c/A3xAehfZr0zsEfSZ/QdxD8n5G94PAC9Tf4bw59ivXb0AvYP6p/wuNHvR/0D/a+kHemUAP5b/Uv9/7L38p/7P8x5svoD/sf5H4A/5b/Uv+D/f/at9ev7i+xx+wDb0gsdXOqZcJxy15lZ/0DavQTp/Y8wohT5nPRe/l/rQPIvDgrVl9Uj8vV7yZTwp7WqhKtg8raMENL3S+khMLZmBCGl0sr67xMmSMbZr6vEMG19nTGTkgckLqNZyXKbtb12I3mBF7X/zUP50AAP79yHfoBJ7c15BwlkZ4Qv/7/AIqI540/ZSCf8EIPnnpw73FurN4kw0H6V3l0sV/lesO/9fNE1zxj1tnGiJ4XqfTqPZLqQuYz35iP0ovmbNOpQRziV+nIB5eQtDYbr9XNw6vzVbZYj0hj3f8LhrX8PGK16drmd06ZiURaLbabMigZcLPeDWo3p8x09ev9k54uzKwJ3fMg/d5H0dIZjpTLXuWXa8RnN6p2RY2PdmgNGfvYzL9nj69dmZXQpy7NEMpSLrwWKArrf0k8X7St00JvutPfywdQ6GE/NMjoBa1WG/wEKhD2r3PpVQekflfz4zdiSFAPnJF/55nSwqOFoKi0spTNzlrrZOz4JfnUXBSBQ/u5YMV56OyGQhxEhG1TXYS5siZ4KlXi/CCUQKQieVTUB+8aT6HIyzUkrf9QwsZmu8bL9flanDj71KeHfV0Yom8owl+5PRkb9ZcNRO9hmeNB4gowA4R+pw+zu9/H0pRlquB+Djg/IHJUd5WyM4ytSyIPgIErV33gYTfdyE1jWbD++dbBhzv23VXrF4dzfsOZGI+rfMbhnbfoikAXevBs73E/5u+s/6eATOdsnWF7Dlf3/g1Kd6QhSuvTjCzOrOKYkF/8l2ihI1N39XDNay8mDvG2AvEwv9jg4GPAjOjxVTxDdX+boDkCAyut/9z21uL35YKMG7UzYrFT7Ir923N07tfa30xQvCnr853z28ZEDjkdR9ZweCzKU0Kpt99PfK/qI08ktjjeAnGFh9W2LCAgcVVjKU7hG1ZiVtduPrOgMewhLSaqdisbVIQe+DSb7HwUM4gEk1WQPw1OGxzXb/r0siZ7ECBeqIchGDGY71AVN/gnzumV+BHeSFQeWaXr7E2jE4lBq/2vCqXpfQfPAfIbX/UX2pk8OkcLAU/riHM4BtSAHVIxm8cY3pwqc1dhRWnS4uf6S3ui79bFY/v1T7XxiKy+FmcWGl/BGh1l7afHfva6WqSntOz1zJEuIAVqxDl9ZP0gXKo7YvIhQjizRTdvmXmsSfkUZQfyuvPefE+XPMg6rmJyZBIRbxfXeTaZgFYcRSJuekE8WaP+aPi2PElsTyjyZn+5HVfdxVp+zbeIHQ4ct8+ddppy1u89iUOVAbThASM8PpGZ8Fj/MAw5M/z/lLJ/0yfPiVCa7tN+PTvfVe/iz/NWJxSi9B/s4nTiWMiVMOXSbrTJ1wdiPWl8F9A1uJMAJLbwo4xaLbdoyzMKr+K/tzaqd5bNRoQnILw+Tl1cuR+ItQWDWxIIcy2kqbWCOriDDQGwDefqSYH5iTySCEtPUsqlfvuCey8qvy7n6flo+4Qd1q11SfgT7L66aINj1+We/v7pQd5/T6z4GkMVs+L0FXF6ITrr+mw6vGHIFquTWp9k1YnT7GB6Nxq95Piub6pmFGDEaeAt+YdDLUyv+cW8g7ex7qRW87b26tSNv2xFXLvLc3Mm4bBZk6SwOdY/u5l0JHfkMtgmI7wVidpBXAC2hsO+0alb+xsvXOVsBGfEflak4anOvS0VsvNmhr4FHOMf8r422eMuAGb/0ghnkvbqXtApWJvyqV29EdTNa39MnOG18OcWOlS5s4LhzxZkH28UpxCCZeJQHG/NZnnVS+UO1oQ7yphFziEOczMwMiCGjYagOR97xavxQOVDJYqhacgclkMn+RLB4lfUf8xNCcQCeePYsvnSGXC9jEfhOsPn7/BlcEoQFXZ08Jg4PC3b19i1X8w3ZG69o87DXu5OmnRssytQZCFEgvZiG2BD5m2ev/tnw+v+7K0X4dSQ22q2IvGD1TH4K+Xov2Aj9Kb+GMEpUssPkpfxfjFQrd25WqCe41tLYXuf4EG44yn2mY2OldYlshpURpXmMGmhtn+tjZD8R+hz1X4gazw14JAzUNcI4QmNCKNPd4wmBiVL4l87LTy7sQSZjHMVtv7NSvP7guBp2nNDPJAz9fG65WBnObiXdDa5/3MP2BMDesjFdFvcmAoMCWNen/AnehnClZkx24W2SZuDd28nmdUKnwlcmWgtHHdSbiwvY4gpO8in2FZ33d5k8qLxjy/6dP7t4oFR3KNqUgs+iSQHCTyXJn9FUVWjJXIFkf/kR3bViujthw2R/87iEmgc/AkITIK1pNSOQbhSuPrYnsVm4nLFZ6AWTTc9ihOiFtn6rUKfZZUaGKZ7euX1mImprznfrT2Wcq9xkOg1B7SWDRad0HNtQCafw5LEn/r038W0jh9aDn8Wm7e1/ktaCMQPUgN1P7uJcyqwoYw04VD8mh7RwPD3fJdn3PCuq9jLJaN4/i0e/lrMo2ohbOBBPPzj4gulIgnDnEyUSpu+lngMihDxz5sNEPj8FplDeT91sXJez42mOXrxHyYvd8168SDjYmdZi8sAL3DlKsz+BZj6+y4Ndo8yH4ecehaMBdOlFzzkjeIsxgH8plPVkDQ3CkjhmYs0pRJt0jrPHi88BOhsRlwqEvrsVMiVjai9C/VLgHnJEOqJHC+emOlpR1X7c2s2r5Xfmk5enNmiso0BDuam7XAiUrDCtz8sWZYrpQjcULhA8UTMp9OaRUNOoveoPAClL2DJjEEUZH8KBbG9qW1i6LRwWPjfogAAA==';
	const ICONS = {
		timer: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l3 2"/><path d="M9 2h6"/>',
		settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
		close: '<path d="M6 6l12 12M18 6L6 18"/>',
		chevron: '<path d="M6 9l6 6 6-6"/>',
		check: '<path d="M5 12l5 5 9-10"/>',
		lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
		key: '<circle cx="8" cy="15" r="4"/><path d="M11 12l8-8M16 7l2 2"/>',
		info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
		warn: '<path d="M12 3l10 18H2z"/><path d="M12 10v5M12 18v.5"/>',
		pin: '<path d="M12 21s-6-5.6-6-11a6 6 0 0 1 12 0c0 5.4-6 11-6 11z"/><circle cx="12" cy="10" r="2"/>',
		siren: '<path d="M7 18v-6a5 5 0 0 1 10 0v6"/><path d="M5 18h14v3H5z"/><path d="M12 2v2M4 6l1.5 1.5M20 6l-1.5 1.5"/>',
		goal: '<path d="M5 21V4"/><path d="M5 4h12l-2.5 4L17 12H5"/>',
		star: '<path d="M12 3l2.7 5.6 6.1.8-4.5 4.2 1.1 6.1L12 16.8l-5.4 2.9 1.1-6.1-4.5-4.2 6.1-.8z"/>',
		fire: '<path d="M12 21c-3.9 0-6.5-2.7-6.5-6.2 0-4 3.4-6.1 4-10.3 2.5 1.6 4.3 4 4.4 6.6.9-.7 1.4-1.8 1.5-3 1.9 1.8 3.1 4.2 3.1 6.7 0 3.5-2.6 6.2-6.5 6.2z"/>',
	};
	const icon = (name, size = 14, cls = "") => `<svg class="rrc-icon${cls ? " " + cls : ""}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
	const skull = (size) => `<img class="rrc-skull" src="${SKULL}" width="${size}" height="${size}" alt="" draggable="false">`;

	// Attack Advisor's CREST_CSS (rr-attack-advisor.user.js), copied with rra → rrc and txm-fa-bar → rrc-host, so the bar
	// has its tokens, sizes and light/dark rules (Torn's body.dark-mode). Rules for Attack Advisor's own parts stay unused.
	const CREST_CSS = `
		.rrc, [data-txm-warn], [data-txm-disarm] { --rrc-font: 'Bricolage Grotesque', system-ui, -apple-system, 'Segoe UI', sans-serif; --rrc-primary: #029E7A; --rrc-accent: #C9A95C; }
		body.dark-mode :is(.rrc, [data-txm-warn], [data-txm-disarm]) { --rrc-surface: #1b1c1e; --rrc-surface-2: #232427; --rrc-sunken: #141516; --rrc-line: #33363a; --rrc-text: #eceae4; --rrc-muted: #a8a59d; --rrc-primary-fg: #2fc29d; --rrc-on-primary: #04211a; --rrc-accent-fg: #d4b56c; --rrc-ok: #4cc38a; --rrc-close: #f0913e; --rrc-below: #f06a5f; --rrc-none: #9a9ca1; --rrc-shadow: 0 12px 32px rgba(0, 0, 0, .5); }
		body:not(.dark-mode) :is(.rrc, [data-txm-warn], [data-txm-disarm]) { --rrc-surface: #ffffff; --rrc-surface-2: #f6f4ef; --rrc-sunken: #eeebe4; --rrc-line: #dcd8ce; --rrc-text: #1c1d1f; --rrc-muted: #5e5b54; --rrc-primary-fg: #026e56; --rrc-on-primary: #04211a; --rrc-accent-fg: #7f6427; --rrc-ok: #11704f; --rrc-close: #a14a07; --rrc-below: #b42318; --rrc-none: #63666c; --rrc-shadow: 0 12px 32px rgba(20, 20, 20, .16); }
		body.dark-mode .rrc { color-scheme: dark; }
		body:not(.dark-mode) .rrc { color-scheme: light; }

		.rrc { box-sizing: border-box; font-family: var(--rrc-font); font-size: 12px; line-height: 1.35; color: var(--rrc-text); text-align: left; letter-spacing: normal; text-transform: none; font-weight: 400; -webkit-font-smoothing: antialiased; }
		.rrc *, .rrc *::before, .rrc *::after { box-sizing: border-box; }
		.rrc :is(button, input) { font: inherit; color: inherit; margin: 0; letter-spacing: inherit; }
		.rrc button { cursor: pointer; }
		.rrc button:disabled { cursor: default; }
		.rrc :is(p, h2, h3, ul, dl, dt, dd) { margin: 0; padding: 0; }
		.rrc ul { list-style: none; }
		.rrc img { display: block; max-width: none; }
		.rrc [hidden] { display: none !important; }
		.rrc :focus-visible { outline: 2px solid var(--rrc-accent); outline-offset: 2px; }
		.rrc .rrc-vh { position: absolute !important; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }

		/* The bar host is a size container, so the phone layout follows the bar's own width; it gets a layer to keep its pop-ups above the fight. */
		.rrc-host { position: relative; z-index: 50; margin: 8px 0; container: rrc / inline-size; }
		.rrc-host[data-pop-open] { z-index: 1001; }
		.rrc-host[data-txm-mode="auth"] { display: flex; flex-direction: column; }
		.rrc .rrc-bar { position: relative; display: grid; grid-template-columns: auto auto minmax(0, 1fr) auto; grid-template-areas: "brand readouts . controls" "band band band band"; grid-template-rows: minmax(52px, auto) auto; column-gap: 12px; align-items: center; margin: 0; padding: 0 12px; border: 1px solid var(--rrc-line); border-radius: 6px; background: var(--rrc-surface); box-shadow: inset 0 2px 0 #029E7A; color: var(--rrc-text); font-family: var(--rrc-font); font-size: 12px; font-weight: 400; line-height: 1.35; text-align: left; }
		.rrc .rrc-bar--gated { flex: 1 1 auto; grid-template-rows: minmax(52px, auto) 1fr; }

		.rrc .rrc-brand { grid-area: brand; display: flex; align-items: center; gap: 8px; min-width: 0; }
		.rrc .rrc-brand .rrc-skull { flex: none; width: 30px; height: 30px; }
		.rrc .rrc-title { display: flex; flex-direction: column; line-height: 1.15; white-space: nowrap; }
		.rrc .rrc-eyebrow { font-size: 11px; font-weight: 600; letter-spacing: .02em; color: var(--rrc-accent-fg); }
		.rrc .rrc-name { font-size: 15px; font-weight: 800; color: var(--rrc-text); }

		.rrc .rrc-readouts { grid-area: readouts; align-self: stretch; display: flex; min-width: 0; margin: 0; padding: 0; border-right: 1px solid var(--rrc-line); }
		.rrc .rrc-cell { display: flex; flex-direction: column; justify-content: center; min-width: 0; padding: 0 12px; border-left: 1px solid var(--rrc-line); }
		.rrc .rrc-label { margin: 0; font-size: 11px; font-weight: 400; line-height: 1.3; color: var(--rrc-muted); white-space: nowrap; }
		.rrc .rrc-value { display: flex; align-items: baseline; gap: 4px; margin: 0; font-size: 14px; font-weight: 700; line-height: 1.25; color: var(--rrc-text); font-variant-numeric: tabular-nums; white-space: nowrap; }
		.rrc .rrc-value b { font-weight: inherit; }
		.rrc .rrc-sub { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 500; color: var(--rrc-muted); }
		.rrc .rrc-sub:empty { display: none; }
		.rrc .rrc-cell[data-low="1"] .rrc-sub { font-weight: 700; color: var(--rrc-close); }
		.rrc .rrc-cell:not([data-low="1"]) .rrc-low { display: none; }
		.rrc .rrc-status { display: inline-flex; flex: none; align-self: flex-start; align-items: center; gap: 4px; min-height: 24px; margin: 0; padding: 0 8px; border: 1px solid color-mix(in srgb, var(--rrc-primary) 55%, transparent); border-radius: 3px; font-size: 11px; font-weight: 700; color: var(--rrc-primary-fg); white-space: nowrap; }

		.rrc .rrc-nav { display: flex; flex: none; min-width: 0; padding-right: 16px; border-right: 1px solid var(--rrc-line); }
		.rrc .rrc-back { display: inline-flex; align-items: center; gap: 4px; min-width: 0; min-height: 20px; border-radius: 4px; font-size: 11px; font-weight: 500; color: var(--rrc-muted); text-decoration: none; }
		.rrc .rrc-back .rrc-icon { flex: none; }
		.rrc .rrc-back span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
		.rrc .rrc-back:hover { color: var(--rrc-text); }
		.rrc .rrc-back:hover span { text-decoration: underline; text-underline-offset: 2px; }

		.rrc .rrc-controls { grid-area: controls; display: flex; align-items: center; justify-content: flex-end; gap: 8px; min-width: 0; }
		.rrc .rrc-btn { display: inline-flex; flex: none; align-items: center; justify-content: center; gap: 8px; height: 32px; margin: 0; padding: 0 12px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--rrc-text); font-family: inherit; font-size: 12px; font-weight: 700; line-height: 1; white-space: nowrap; appearance: none; }
		.rrc .rrc-btn .rrc-icon { flex: none; }
		.rrc .rrc-btn--primary { border-color: var(--rrc-primary); background: var(--rrc-primary); color: var(--rrc-on-primary); }
		.rrc .rrc-btn--primary:not(:disabled):hover { filter: brightness(1.08); }
		.rrc .rrc-btn--primary:disabled { border-color: var(--rrc-line); background: var(--rrc-surface-2); color: var(--rrc-muted); filter: none; }
		.rrc .rrc-btn--ghost { border-color: var(--rrc-line); }
		.rrc .rrc-btn--ghost:hover { border-color: var(--rrc-accent); }
		.rrc .rrc-btn--icon { width: 32px; padding: 0; border-color: color-mix(in srgb, var(--rrc-accent) 55%, transparent); color: var(--rrc-accent-fg); }
		.rrc .rrc-btn--icon:hover { background: color-mix(in srgb, var(--rrc-accent) 12%, transparent); }

		.rrc .rrc-pick { position: relative; min-width: 0; }
		.rrc .rrc-trigger { display: flex; align-items: center; gap: 4px; height: 32px; margin: 0; padding: 0 8px; border: 1px solid var(--rrc-line); border-radius: 4px; background: var(--rrc-surface-2); color: var(--rrc-text); font-family: inherit; font-size: 12px; font-weight: 400; line-height: 1.15; text-align: left; appearance: none; }
		.rrc .rrc-trigger:hover { border-color: color-mix(in srgb, var(--rrc-accent) 55%, transparent); }
		.rrc .rrc-trigger[aria-expanded="true"] { border-color: var(--rrc-accent); }
		.rrc .rrc-trigger__lead { display: flex; flex: none; margin-right: 4px; color: var(--rrc-muted); }
		.rrc .rrc-trigger__text { display: flex; flex-direction: column; min-width: 0; }
		.rrc .rrc-trigger__over { font-size: 11px; color: var(--rrc-muted); white-space: nowrap; }
		.rrc .rrc-trigger__value { max-width: 112px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 700; }
		.rrc .rrc-trigger__chev { flex: none; color: var(--rrc-muted); transition: transform .15s ease; }
		.rrc .rrc-trigger[aria-expanded="true"] .rrc-trigger__chev { transform: rotate(180deg); }
		.rrc .rrc-slot[data-empty="1"] .rrc-trigger__value { color: var(--rrc-muted); }
		.rrc .rrc-show { display: none; }
		.rrc .rrc-slot[data-cur="1"] .rrc-show--1, .rrc .rrc-slot[data-cur="2"] .rrc-show--2, .rrc .rrc-slot[data-cur="3"] .rrc-show--3, .rrc .rrc-slot[data-cur="4"] .rrc-show--4 { display: block; }

		.rrc .rrc-pop { position: absolute; top: calc(100% + 4px); left: 0; z-index: 30; display: flex; flex-direction: column; width: max-content; min-width: 220px; max-width: min(320px, calc(100cqw - 16px)); margin: 0; padding: 4px; border: 1px solid var(--rrc-line); border-radius: 6px; background: var(--rrc-surface); box-shadow: inset 0 1px 0 color-mix(in srgb, var(--rrc-accent) 35%, transparent), var(--rrc-shadow); }
		.rrc .rrc-pop__row { position: relative; display: grid; grid-template-columns: 16px minmax(0, 1fr) 14px; align-items: center; gap: 8px; min-height: 40px; margin: 0; padding: 4px 8px; border-radius: 4px; color: var(--rrc-text); font-weight: 400; cursor: pointer; }
		.rrc .rrc-pop__row:hover { background: var(--rrc-surface-2); }
		.rrc .rrc-pop__row input { position: absolute; top: 0; right: 0; bottom: 0; left: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
		.rrc .rrc-pop__row:has(input:focus-visible) { outline: 2px solid var(--rrc-accent); outline-offset: -2px; }
		.rrc .rrc-pop__icon { color: var(--rrc-muted); }
		.rrc .rrc-pop__text { display: flex; flex-direction: column; min-width: 0; }
		.rrc .rrc-pop__name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 700; line-height: 1.25; }
		.rrc .rrc-pop__sub { font-size: 11px; line-height: 1.25; color: var(--rrc-muted); white-space: nowrap; }
		.rrc .rrc-pop__check { color: var(--rrc-primary-fg); visibility: hidden; }
		.rrc .rrc-pop__row input:checked ~ .rrc-pop__check { visibility: visible; }
		.rrc .rrc-pop__row[data-empty="1"] .rrc-pop__name { font-weight: 600; color: var(--rrc-muted); }

		/* Row 2, the sunken band: back link, advice, notices and war limits; a banner while Start Fight is paused, blocked or unchecked. */
		.rrc .rrc-band { grid-area: band; display: flex; flex-direction: column; justify-content: center; gap: 8px; min-width: 0; min-height: 36px; margin: 0 -12px; padding: 8px 12px; border-top: 1px solid var(--rrc-line); border-radius: 0 0 5px 5px; background: var(--rrc-sunken); }
		.rrc .rrc-bar--gated .rrc-band { align-self: stretch; }
		.rrc .rrc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; min-width: 0; }
		.rrc .rrc-row:not(:has(> :not([hidden]))) { display: none; }
		.rrc .rrc-advice-list { display: flex; flex: 1 1 320px; flex-wrap: wrap; align-items: center; gap: 4px 16px; min-width: 0; margin: 0; padding: 0; list-style: none; font-size: 12px; }
		.rrc .rrc-band[data-alert] .rrc-advice-list { flex-basis: 240px; font-size: 11px; }
		.rrc .rrc-adv { display: flex; align-items: center; gap: 4px; min-width: 0; margin: 0; padding: 0; color: var(--rrc-text); }
		.rrc .rrc-adv[title] { cursor: help; }
		.rrc .rrc-adv--none { font-size: 11px; color: var(--rrc-muted); }
		.rrc .rrc-adv[data-level="avoid"] { --rrc-level: var(--rrc-below); }
		.rrc .rrc-adv[data-level="caution"] { --rrc-level: var(--rrc-close); }
		.rrc .rrc-adv[data-level="ok"] { --rrc-level: var(--rrc-ok); }
		.rrc .rrc-adv[data-level="unknown"] { --rrc-level: var(--rrc-none); }
		.rrc .rrc-diamond { flex: none; width: 7px; height: 7px; margin-right: 4px; background: var(--rrc-level, var(--rrc-muted)); transform: rotate(45deg); }
		.rrc .rrc-adv[data-level="unknown"] .rrc-diamond { background: transparent; box-shadow: inset 0 0 0 1.5px var(--rrc-level); }
		.rrc .rrc-adv__icon { flex: none; color: var(--rrc-level, var(--rrc-muted)); }
		.rrc .rrc-adv__text { min-width: 0; }
		.rrc .rrc-notice { display: flex; align-items: center; gap: 4px; min-width: 0; margin: 0; font-size: 11px; font-weight: 700; color: var(--rrc-below); }
		.rrc .rrc-notice .rrc-icon { flex: none; }

		.rrc .rrc-limits { display: flex; flex: 0 1 auto; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 4px 12px; margin: 0 0 0 auto; font-size: 11px; line-height: 1.35; color: var(--rrc-muted); font-variant-numeric: tabular-nums; }
		.rrc .rrc-lim { white-space: nowrap; }
		.rrc .rrc-limits b { font-weight: 700; color: var(--rrc-text); }
		.rrc .rrc-limits b[data-ok="0"] { color: var(--rrc-below); }
		.rrc .rrc-age { font-size: 11px; white-space: nowrap; }
		.rrc .rrc-age[data-stale="1"] { color: var(--rrc-close); }
		.rrc .rrc-left { display: inline-flex; align-items: center; gap: 4px; font-size: 12.5px; font-weight: 600; color: var(--rrc-primary-fg); white-space: nowrap; }
		.rrc .rrc-limits .rrc-left b { font-weight: 800; color: inherit; }
		.rrc .rrc-left .rrc-icon { flex: none; }
		.rrc .rrc-left--none { color: var(--rrc-below); }
		.rrc .rrc-left--quiet { color: var(--rrc-text); }

		.rrc .rrc-banner { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-height: 36px; margin: 0; padding: 8px 12px; border: 1px solid var(--rrc-accent); border-radius: 6px; background: color-mix(in srgb, var(--rrc-accent) 10%, var(--rrc-surface)); }
		.rrc .rrc-banner[data-kind="blocked"] { --rrc-banner: var(--rrc-below); border-color: var(--rrc-below); background: color-mix(in srgb, var(--rrc-below) 14%, var(--rrc-surface)); }
		.rrc .rrc-banner[data-kind="warn"] { --rrc-banner: var(--rrc-close); border-color: var(--rrc-close); background: color-mix(in srgb, var(--rrc-close) 14%, var(--rrc-surface)); }
		.rrc .rrc-banner__icon { display: flex; flex: none; color: var(--rrc-banner, var(--rrc-accent-fg)); }
		.rrc .rrc-banner__msg { flex: 1 1 240px; min-width: 0; margin: 0; font-size: 12.5px; font-weight: 700; line-height: 1.3; color: var(--rrc-text); }
		.rrc .rrc-banner .rrc-limits { margin-left: auto; }

		.rrc .rrc-gate { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 12.5px; font-weight: 600; line-height: 1.3; color: var(--rrc-text); }
		.rrc .rrc-gate__icon { display: flex; flex: none; color: var(--rrc-accent-fg); }
		.rrc .rrc-bar[data-access="denied"] .rrc-gate__icon { color: var(--rrc-below); }

		/* Desktop and tablet: the Outcome list shows inline as a segmented control. */
		@container rrc (min-width: 641px) {
		    .rrc .rrc-outcome__trigger { display: none; }
		    .rrc .rrc-bar .rrc-outcome__list[hidden] { display: grid !important; }
		    .rrc .rrc-outcome__list { position: static; display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; width: auto; min-width: 0; max-width: none; padding: 0; overflow: hidden; border-radius: 4px; background: var(--rrc-surface-2); box-shadow: none; }
		    .rrc .rrc-outcome__opt { display: flex; justify-content: center; gap: 4px; min-height: 30px; padding: 0 8px; border-radius: 0; }
		    .rrc .rrc-outcome__opt + .rrc-outcome__opt { border-left: 1px solid var(--rrc-line); }
		    .rrc .rrc-outcome__opt:hover { background: color-mix(in srgb, var(--rrc-accent) 10%, var(--rrc-surface-2)); }
		    .rrc .rrc-outcome__opt .rrc-pop__name { font-size: 12px; font-weight: 500; }
		    .rrc .rrc-outcome__opt .rrc-pop__check { display: none; }
		    .rrc .rrc-outcome__full { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
		    .rrc .rrc-outcome__opt:has(input:checked) { background: var(--rrc-primary); color: var(--rrc-on-primary); }
		    .rrc .rrc-outcome__opt:has(input:checked) .rrc-pop__icon { color: var(--rrc-on-primary); }
		    .rrc .rrc-outcome__opt:has(input:checked) .rrc-pop__name { font-weight: 700; }
		}
		/* Narrow desktop and tablet: the controls take their own row. */
		@container rrc (min-width: 641px) and (max-width: 919px) {
		    .rrc .rrc-bar { grid-template-columns: auto auto minmax(0, 1fr); grid-template-areas: "brand readouts ." "controls controls controls" "band band band"; grid-template-rows: minmax(52px, auto) auto auto; }
		    .rrc .rrc-controls { justify-self: end; padding-bottom: 8px; }
		    .rrc .rrc-bar--gated .rrc-controls { padding-bottom: 0; }
		}
		/* Desktop and tablet: Torn's header still shows under the gated bar, so it is one compact row (the message in
		   a ruled cell) that holdBarSpace pads to the full bar's height less that header. */
		@container rrc (min-width: 641px) {
		    .rrc .rrc-bar.rrc-bar--gated { grid-template-columns: auto minmax(0, 1fr) auto; grid-template-areas: "brand band controls"; grid-template-rows: minmax(42px, 1fr); }
		    .rrc .rrc-bar--gated .rrc-band { min-height: 0; margin: 0; padding: 0 12px; border-top: 0; border-left: 1px solid var(--rrc-line); border-radius: 0; background: none; }
		}
		/* Phone: compact readouts beside the skull, then 44px pickers, Escape and settings, then the band. */
		@container rrc (max-width: 640px) {
		    .rrc .rrc-bar { grid-template-columns: auto minmax(0, 1fr); grid-template-areas: "brand readouts" "controls controls" "band band"; grid-template-rows: minmax(48px, auto) auto auto; column-gap: 8px; padding: 0 8px; }
		    .rrc .rrc-bar--gated { grid-template-areas: "brand controls" "band band"; grid-template-rows: minmax(48px, auto) 1fr; }
		    .rrc .rrc-bar[data-readouts="some"] .rrc-title { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
		    .rrc .rrc-readouts { border-right: 0; }
		    .rrc .rrc-cell { flex: 1 1 auto; padding: 0 8px; }
		    .rrc .rrc-value { font-size: 13px; }
		    .rrc .rrc-controls { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto; padding-bottom: 8px; }
		    .rrc .rrc-bar--gated .rrc-controls { display: flex; padding-bottom: 0; }
		    .rrc .rrc-pick { position: static; }
		    .rrc .rrc-trigger { height: 44px; }
		    .rrc .rrc-slot__trigger { width: 100%; }
		    .rrc .rrc-slot__trigger .rrc-trigger__text { flex: 1 1 auto; }
		    .rrc .rrc-trigger__value { max-width: none; }
		    .rrc .rrc-escape { gap: 4px; height: 44px; padding: 0 8px; }
		    .rrc .rrc-settings { width: 44px; height: 44px; }
		    .rrc .rrc-pop { top: calc(100% - 4px); right: 0; width: auto; min-width: 0; max-width: none; }
		    .rrc .rrc-pop__row { min-height: 44px; }
		    .rrc .rrc-outcome__short { display: none; }
		    .rrc .rrc-nav { flex: 1 1 100%; padding-right: 0; border-right: 0; }
		    .rrc .rrc-back { min-height: 32px; font-size: 12px; }
		    .rrc .rrc-band { margin: 0 -8px; padding: 4px 8px 8px; }
		    .rrc .rrc-row { gap: 4px 12px; }
		    .rrc .rrc-advice-list { flex: 1 1 100%; gap: 4px 12px; }
		    .rrc .rrc-limits { flex: 1 1 100%; justify-content: flex-start; margin-left: 0; }
		    .rrc .rrc-banner .rrc-limits { margin-left: 0; padding-left: 24px; }
		    .rrc .rrc-bar--gated .rrc-band { align-items: center; padding: 8px; }
		    .rrc .rrc-bar--gated .rrc-gate { flex-direction: column; text-align: center; }
		}
		@container rrc (max-width: 359px) {
		    .rrc .rrc-slot__trigger .rrc-trigger__lead { display: none; }
		    .rrc .rrc-escape .rrc-icon { display: none; }
		}

		/* Weapon tags sit on Torn's tiles as pseudo-elements, so nothing is added inside React's markup. */
		[data-txm-warn], [data-txm-disarm] { position: relative; }
		[data-txm-warn]::after, [data-txm-disarm]::before { position: absolute; right: 5px; bottom: 26px; z-index: 6; pointer-events: none; display: block; margin: 0; padding: 2px 6px; border: 1px solid currentColor; border-radius: 3px; background: var(--rrc-surface); box-shadow: 0 1px 2px rgba(0, 0, 0, .25); font-family: var(--rrc-font); font-size: 11px; font-style: normal; font-weight: 700; line-height: 14px; letter-spacing: normal; text-transform: none; white-space: nowrap; }
		[data-txm-warn]::after { content: "\\25C6\\2002" attr(data-txm-label); color: var(--rrc-muted); }
		[data-txm-warn="avoid"]::after { color: var(--rrc-below); }
		[data-txm-warn="caution"]::after { color: var(--rrc-close); }
		[data-txm-disarm]::before { content: "\\25C6\\2002" attr(data-txm-disarm-label); color: var(--rrc-close); }
		[data-txm-warn][data-txm-disarm]::before { bottom: 49px; }
		[data-txm-sel] { outline: 2px solid #029E7A; outline-offset: -2px; }

		/* Settings: the right-side panel over a dimmed page. */
		.rrc-overlay { position: fixed; top: 0; right: 0; bottom: 0; left: 0; z-index: 999999; background: rgba(0, 0, 0, .5); }
		.rrc .rrc-panel { position: absolute; top: 64px; bottom: 64px; right: 0; display: flex; flex-direction: column; width: min(380px, 100%); overflow: hidden; background: var(--rrc-surface); border: 1px solid var(--rrc-line); border-right: 0; box-shadow: inset 0 1px 0 color-mix(in srgb, var(--rrc-accent) 35%, transparent), var(--rrc-shadow); color: var(--rrc-text); }
		.rrc .rrc-panel :where(h2, h3, p, dl, dt, dd) { margin: 0; padding: 0; font-family: inherit; letter-spacing: normal; text-transform: none; }
		.rrc .rrc-panel__head { flex: none; display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 16px; border-bottom: 1px solid var(--rrc-line); }
		.rrc .rrc-panel__crest { display: flex; align-items: center; gap: 8px; min-width: 0; }
		.rrc .rrc-panel__crest .rrc-skull { flex: none; width: 32px; height: 32px; }
		.rrc .rrc-panel__titles { display: flex; flex-direction: column; min-width: 0; line-height: 1.15; }
		.rrc .rrc-panel__eyebrow { font-size: 11px; font-weight: 600; letter-spacing: .02em; color: var(--rrc-accent-fg); }
		.rrc .rrc-panel__title { font-size: 15px; font-weight: 800; line-height: 1.2; color: var(--rrc-text); }
		.rrc .rrc-panel__body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 16px 16px; }
		.rrc .rrc-panel__section { display: grid; gap: 12px; padding: 16px 0; border-top: 1px solid var(--rrc-line); }
		.rrc .rrc-panel__section:first-child { border-top: 0; }
		.rrc .rrc-panel__heading { font-size: 13px; font-weight: 700; line-height: 1.3; color: var(--rrc-text); }
		.rrc .rrc-key { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--rrc-line); border-radius: 6px; background: var(--rrc-surface-2); }
		.rrc .rrc-key__status { --rrc-dot: var(--rrc-none); display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: var(--rrc-text); }
		.rrc .rrc-key__status::before { content: ''; flex: none; width: 8px; height: 8px; border-radius: 999px; background: var(--rrc-dot); box-shadow: 0 0 0 3px color-mix(in srgb, var(--rrc-dot) 22%, transparent); }
		.rrc .rrc-key__status[data-state="ok"] { --rrc-dot: var(--rrc-ok); }
		.rrc .rrc-key__status[data-state="bad"] { --rrc-dot: var(--rrc-below); }
		.rrc .rrc-key__status[data-state="wait"] { --rrc-dot: var(--rrc-accent); }
		.rrc .rrc-key__label { margin-top: 4px; font-size: 11px; font-weight: 600; color: var(--rrc-muted); }
		.rrc .rrc-key__input { display: block; width: 100%; min-width: 0; height: 32px; padding: 0 12px; border: 1px solid var(--rrc-line); border-radius: 4px; background: var(--rrc-surface); color: var(--rrc-text); font-size: 12px; font-variant-numeric: tabular-nums; box-shadow: none; }
		.rrc .rrc-key__input::placeholder { color: var(--rrc-muted); opacity: 1; }
		.rrc .rrc-key__input:hover { border-color: color-mix(in srgb, var(--rrc-accent) 55%, transparent); }
		.rrc .rrc-key__input:focus-visible { border-color: var(--rrc-accent); }
		.rrc .rrc-key__input[data-bad="1"] { border-color: var(--rrc-below); }
		.rrc .rrc-key__actions { display: flex; flex-wrap: wrap; gap: 8px; }
		@media (pointer: coarse) { .rrc .rrc-key__input { font-size: 16px; } }
		.rrc .rrc-setting { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 0; border-top: 1px solid var(--rrc-line); }
		.rrc .rrc-setting:first-child { padding-top: 0; border-top: 0; }
		.rrc .rrc-setting:last-child { padding-bottom: 0; }
		.rrc .rrc-setting__name { min-width: 0; font-size: 12.5px; font-weight: 600; color: var(--rrc-text); cursor: pointer; }
		.rrc .rrc-switch { position: relative; flex: none; width: 34px; height: 20px; padding: 0; border: 0; border-radius: 999px; background: var(--rrc-line); }
		.rrc .rrc-switch::after { content: ''; position: absolute; top: -6px; right: -6px; bottom: -6px; left: -6px; }
		.rrc .rrc-switch > span { position: absolute; top: 3px; left: 3px; width: 14px; height: 14px; border-radius: 50%; background: var(--rrc-muted); transition: transform .15s ease; }
		.rrc .rrc-switch[aria-checked="true"] { background-color: var(--rrc-primary); } /* (not the shorthand: it would reset the phone's background-clip) */
		.rrc .rrc-switch[aria-checked="true"] > span { transform: translateX(14px); background: #ffffff; }
		.rrc .rrc-panel__version { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 12px; font-weight: 600; color: var(--rrc-muted); }
		.rrc .rrc-chip { flex: none; padding: 0 4px; border: 1px solid color-mix(in srgb, var(--rrc-accent) 55%, transparent); border-radius: 3px; color: var(--rrc-accent-fg); font-size: 11px; font-weight: 600; line-height: 18px; font-variant-numeric: tabular-nums; white-space: nowrap; }
		.rrc .rrc-keyuse { display: block; padding: 8px 0; }
		.rrc .rrc-keyuse__summary { display: flex; align-items: center; gap: 8px; min-height: 40px; border-radius: 4px; list-style: none; cursor: pointer; font-size: 13px; font-weight: 700; color: var(--rrc-text); }
		.rrc .rrc-keyuse__summary::-webkit-details-marker { display: none; }
		.rrc .rrc-keyuse__summary .rrc-icon { flex: none; color: var(--rrc-muted); }
		.rrc .rrc-keyuse__summary:hover .rrc-keyuse__chevron { color: var(--rrc-accent-fg); }
		.rrc .rrc-keyuse__chevron { margin-left: auto; transition: transform .15s ease; }
		.rrc .rrc-keyuse[open] .rrc-keyuse__chevron { transform: rotate(180deg); }
		.rrc .rrc-keyuse__notes { display: grid; gap: 8px; margin-top: 8px; padding: 12px; border-radius: 6px; background: var(--rrc-sunken); }
		.rrc .rrc-keyuse__note { display: grid; grid-template-columns: 84px minmax(0, 1fr); gap: 4px 12px; }
		.rrc .rrc-keyuse__term { font-size: 12px; font-weight: 600; color: var(--rrc-text); }
		.rrc .rrc-keyuse__text { font-size: 11px; line-height: 1.45; color: var(--rrc-muted); }
		@media (prefers-reduced-motion: reduce) { .rrc *, .rrc *::before, .rrc *::after { transition: none !important; } }
	`;
	// RR Crimes' own parts, on the same tokens: the sticky host, the one-line bar (brand, status pill, the Goal menu in Crest's
	// trigger and radio pop-up, the main button, the gear), the band under it (the three lists and their pop-overs, advice,
	// problems), and the gear's sheet. A finger's sizes (a phone's layout, or a touch screen): every control in the bar is 40
	// px tall or more.
	const TOUCH_CSS = `
		.rrc .rrc-toggle { min-height: 40px; }
		.rrc :is(.rrc-leftfor, .rrc-handlist, .rrc-parklist) li { min-height: 40px; }
		.rrc .rrc-more__pop .rrc-mini { height: 40px; }
		.rrc .rrc-bar :is(.rrc-goal__trigger, .rrc-gear) { min-width: 40px; height: 40px; }
		.rrc .rrc-bar--live .rrc-pop__row { min-height: 44px; }
	`;
	const BAR_CSS = `
		.rrc-host { position: sticky; top: 0; z-index: 60; margin: 0 0 8px; }
		/* While the bar is on the page the browser does not scroll it to keep Torn's rows still (scroll anchoring): when the band
		   shrinks that would take the page above the docked place and move the main button under the member's mouse. Torn's
		   list moves with the band instead. On the body too: Chrome also anchors there once the page holds an absolutely placed
		   element with no placed parent (Torn's item list has one: its screen-reader-only close button). */
		html:has(#rrc-bar), html:has(#rrc-bar) body { overflow-anchor: none; }
		/* Signed in, one line as wide as Torn's list (784 px on a desktop): the brand, the status pill, then the Goal menu, the
		   main button and the gear. Under it the band, only while it has something to show. */
		.rrc .rrc-bar--live { grid-template-columns: auto minmax(0, 1fr) auto; grid-template-areas: "brand status controls" "band band band"; grid-template-rows: 52px auto; column-gap: 12px; padding: 0 8px; }
		/* The status pill (Attack Advisor's): where things stand in a few words, cut short (whole on hover) before it could push anything. */
		.rrc .rrc-bar > .rrc-status { grid-area: status; justify-self: start; align-self: center; min-width: 0; max-width: 100%; overflow: hidden; }
		.rrc .rrc-status .rrc-icon { flex: none; }
		.rrc .rrc-status > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
		.rrc .rrc-status[data-tone="warn"] { border-color: color-mix(in srgb, var(--rrc-close) 60%, transparent); color: var(--rrc-close); }
		.rrc .rrc-status[data-tone="wait"] { border-color: var(--rrc-line); color: var(--rrc-muted); }
		/* The band (Attack Advisor's advice band): a lasting problem, a press's problem, the lists, then the advice, wrapping. */
		.rrc .rrc-bar--live .rrc-band { min-height: 0; margin: 0 -8px; padding: 6px 8px; }
		.rrc .rrc-bar--live .rrc-row { gap: 6px 12px; }
		.rrc :is(.rrc-state, .rrc-flash) { display: flex; align-items: center; gap: 6px; min-width: 0; margin: 0; font-size: 12px; font-weight: 700; line-height: 1.3; color: var(--rrc-text); }
		.rrc :is(.rrc-state, .rrc-flash) .rrc-icon { flex: none; color: var(--rrc-muted); }
		.rrc .rrc-state[data-tone="warn"] .rrc-icon, .rrc .rrc-flash .rrc-icon { color: var(--rrc-close); }
		.rrc .rrc-state__why { font-weight: 800; }
		.rrc .rrc-flash { padding: 3px 8px; border: 1px solid var(--rrc-close); border-radius: 3px; background: color-mix(in srgb, var(--rrc-close) 14%, var(--rrc-sunken)); }
		.rrc .rrc-flash[data-tone="bad"] { border-color: var(--rrc-below); background: color-mix(in srgb, var(--rrc-below) 14%, var(--rrc-sunken)); }
		.rrc .rrc-flash[data-tone="bad"] .rrc-icon { color: var(--rrc-below); }
		/* Your call, Finish by hand and Not worth it: small pills, each opening its own list (only while it holds something). */
		.rrc .rrc-more { position: relative; display: flex; flex-wrap: wrap; gap: 6px; min-width: 0; }
		.rrc .rrc-toggle { display: inline-flex; align-items: center; gap: 6px; min-height: 26px; margin: 0; padding: 0 8px; border: 1px solid var(--rrc-line); border-radius: 3px; background: var(--rrc-surface); color: inherit; font: inherit; text-align: left; appearance: none; }
		.rrc .rrc-toggle .rrc-value { font-size: 12px; line-height: 1.2; }
		.rrc .rrc-toggle:hover { border-color: color-mix(in srgb, var(--rrc-accent) 55%, transparent); }
		.rrc .rrc-toggle[aria-expanded="true"] { border-color: var(--rrc-accent); background: var(--rrc-surface-2); }
		.rrc .rrc-toggle--park { border-color: color-mix(in srgb, var(--rrc-accent) 55%, transparent); }
		.rrc .rrc-toggle--park .rrc-value { color: var(--rrc-accent-fg); }
		.rrc .rrc-toggle--hand { border-color: color-mix(in srgb, var(--rrc-close) 55%, transparent); }
		.rrc .rrc-toggle--hand :is(.rrc-label, .rrc-value) { color: var(--rrc-close); }
		.rrc .rrc-more__pop { gap: 6px; min-width: 260px; max-width: min(380px, calc(100cqw - 16px)); max-height: 60vh; overflow-y: auto; padding: 8px 10px; }
		.rrc .rrc-more__pop:focus:not(:focus-visible) { outline: none; } /* opened by mouse: no ring; by keyboard, Crest's ring */
		.rrc .rrc-more__head { font-size: 11px; font-weight: 700; letter-spacing: .02em; color: var(--rrc-accent-fg); }
		.rrc :is(.rrc-leftfor, .rrc-handlist, .rrc-parklist) { display: grid; gap: 4px; font-size: 12px; line-height: 1.35; color: var(--rrc-muted); }
		.rrc :is(.rrc-leftfor, .rrc-handlist, .rrc-parklist) li { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 26px; }
		.rrc :is(.rrc-leftfor, .rrc-handlist, .rrc-parklist) b { font-weight: 700; color: var(--rrc-text); }
		.rrc #rrc-pop-hand .rrc-more__head { color: var(--rrc-close); }
		.rrc .rrc-mini { height: 26px; padding: 0 8px; font-size: 11px; }
		.rrc .rrc-btn--ghost:disabled { opacity: .5; }
		/* Advice: fire advice for the member's own steps ("Stoke now" and "Dampen now" as alerts), the Merits notes, nerve. */
		.rrc .rrc-bar--live .rrc-advice-list { flex: 0 1 auto; gap: 4px 12px; }
		.rrc .rrc-adv[data-level="merit"] { --rrc-level: var(--rrc-accent-fg); }
		.rrc .rrc-adv[data-level="alert"] { --rrc-level: var(--rrc-below); padding: 2px 8px; border: 1px solid var(--rrc-below); border-radius: 3px; background: color-mix(in srgb, var(--rrc-below) 18%, var(--rrc-sunken)); font-weight: 800; }
		.rrc .rrc-adv[data-level="unknown"] { color: var(--rrc-muted); }
		.rrc .rrc-adv b { font-weight: 700; }
		/* The Merits notes: inline on a wide bar; on a narrow one a "Merits" pill opening them (the narrow layout below). */
		@container rrc (min-width: 720px) {
			.rrc .rrc-toggle--merits { display: none; }
			.rrc .rrc-merits, .rrc .rrc-bar .rrc-merits__pop, .rrc .rrc-bar .rrc-merits__pop[hidden] { display: contents !important; }
		}
		.rrc .rrc-merits__pop .rrc-advice-list { flex-direction: column; align-items: stretch; gap: 0; }
		.rrc .rrc-merits__pop .rrc-adv { min-height: 40px; }
		.rrc .rrc-merits__pop:focus:not(:focus-visible) { outline: none; }
		.rrc .rrc-bar--live .rrc-controls { gap: 6px; padding-bottom: 0; } /* Crest's narrow-desktop layout pads it for a row of its own */
		.rrc .rrc-pick .rrc-trigger__text { flex: 1 1 auto; }
		.rrc .rrc-goal .rrc-trigger__value { max-width: none; }
		.rrc .rrc-goal .rrc-pop { left: auto; right: 0; }
		.rrc .rrc-goal .rrc-pop__row { grid-template-columns: minmax(0, 1fr) 14px; }
		.rrc .rrc-goal__icon { display: none; }
		/* The main button: a fixed width, so it never moves or resizes between presses (its longest everyday label, "Ignite
		   with Windproof Lighter", fits); the crime action, then the press dots and where, beneath. */
		.rrc .rrc-go { width: 218px; height: 44px; justify-content: flex-start; padding: 0 10px; font-size: 13px; font-weight: 800; }
		.rrc .rrc-go__text { display: flex; flex-direction: column; min-width: 0; line-height: 1.25; text-align: left; }
		.rrc :is(.rrc-go__verb, .rrc-go__meta) { overflow: hidden; text-overflow: ellipsis; }
		.rrc .rrc-go__meta { font-size: 11px; font-weight: 600; opacity: .85; }
		/* An item step's three presses (open the items, choose, Torn's button) as three dots under the label, one filled per press. */
		.rrc .rrc-dots { display: inline-flex; gap: 3px; margin-right: 6px; vertical-align: 1px; }
		.rrc .rrc-dot { width: 6px; height: 6px; border: 1px solid currentColor; border-radius: 50%; }
		.rrc .rrc-dot--on { background: currentColor; }
		/* A press's problem shows in the band a few seconds; the button keeps a warn edge meanwhile, and nothing in it moves. */
		.rrc .rrc-go[data-tone] { box-shadow: inset 0 0 0 2px var(--rrc-close); }
		.rrc .rrc-go[data-tone="bad"] { box-shadow: inset 0 0 0 2px var(--rrc-below); }
		/* Signed out: the brand, its pill, the message and the gear (on a phone the message on a line of its own). */
		@container rrc (min-width: 641px) { .rrc .rrc-bar.rrc-bar--gated { grid-template-columns: auto auto minmax(0, 1fr) auto; grid-template-areas: "brand status band controls"; } }
		@container rrc (max-width: 640px) { .rrc .rrc-bar.rrc-bar--gated { grid-template-columns: auto minmax(0, 1fr) auto; grid-template-areas: "brand status controls" "band band band"; } }
		/* A touch screen at any width: a finger's sizes. */
		@media (pointer: coarse) {
			${TOUCH_CSS}
		}
		/* Narrow (a phone, TornPDA): the skull (its name for screen readers, as Attack Advisor does), the pill, Goal (as its icon:
		   its menu shows the choice) and the gear, then the main button the bar's full width, then the band. Pop-overs hang under
		   the whole bar, its full width. A finger's sizes throughout. */
		@container rrc (max-width: 719px) {
			${TOUCH_CSS}
			.rrc .rrc-bar--live { grid-template-columns: auto minmax(0, 1fr) auto auto; grid-template-rows: 48px auto auto; column-gap: 6px; padding: 0 8px;
				grid-template-areas: "brand status goal gear" "go go go go" "band band band band"; }
			.rrc .rrc-bar--live .rrc-title { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
			.rrc .rrc-bar--live .rrc-controls { display: contents; }
			.rrc .rrc-bar--live .rrc-goal { grid-area: goal; position: static; }
			.rrc .rrc-bar--live .rrc-gear { grid-area: gear; }
			.rrc .rrc-bar--live .rrc-go { grid-area: go; width: auto; margin-bottom: 8px; }
			.rrc .rrc-bar--live .rrc-more { position: static; }
			.rrc .rrc-bar--live .rrc-pop { top: calc(100% - 4px); left: 0; right: 0; width: auto; min-width: 0; max-width: none; }
			/* The band's pills and advice on one line that scrolls sideways (alerts first), so the pinned bar stays short; a
			   problem keeps a line of its own above it, whole. */
			.rrc .rrc-bar--live .rrc-row { flex-wrap: nowrap; overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: none; }
			.rrc .rrc-bar--live .rrc-row::-webkit-scrollbar { display: none; }
			.rrc .rrc-bar--live :is(.rrc-more, .rrc-merits, .rrc-row > .rrc-advice-list) { display: contents; }
			.rrc .rrc-bar--live .rrc-row > *, .rrc .rrc-bar--live .rrc-row > .rrc-advice-list > .rrc-adv { flex: none; white-space: nowrap; }
			.rrc .rrc-bar--live .rrc-row > .rrc-advice-list > .rrc-adv:is([data-level="alert"], [data-level="unknown"]) { order: -1; } /* never the part cut off */
			.rrc .rrc-merits__pop { padding: 4px 10px; }
			/* The pop-overs sit in that line's wrappers: their own text wraps, and their buttons stay on screen. */
			.rrc .rrc-bar--live .rrc-pop { white-space: normal; }
			.rrc .rrc-goal__trigger { width: 40px; padding: 0; justify-content: center; }
			.rrc .rrc-goal__trigger :is(.rrc-trigger__text, .rrc-trigger__chev) { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
			.rrc .rrc-goal__icon { display: flex; color: var(--rrc-muted); }
		}
		/* The sheet's sections, as OC Autopilot's: a title and a line on what it does, then its settings in one framed list. */
		.rrc .rrc-panel__section { padding: 18px 0; }
		.rrc .rrc-panel__intro { display: grid; gap: 4px; }
		.rrc .rrc-panel__about { font-size: 12px; line-height: 1.4; color: var(--rrc-muted); }
		.rrc .rrc-panel .rrc-last:empty { display: none; }
		.rrc .rrc-list { display: grid; padding: 0 12px; border: 1px solid var(--rrc-line); border-radius: 6px; background: var(--rrc-surface-2); }
		.rrc .rrc-list > .rrc-setting:nth-child(n) { padding: 10px 0; border-top: 1px solid var(--rrc-line); }
		.rrc .rrc-list > .rrc-setting:first-child { border-top: 0; }
		.rrc .rrc-list > .rrc-setting--sub:nth-child(n) { padding-left: 16px; }
		.rrc .rrc-setting--sub .rrc-setting__name { font-weight: 400; }
		.rrc .rrc-choices { display: grid; padding: 4px; border: 1px solid var(--rrc-line); border-radius: 6px; background: var(--rrc-surface-2); }
		.rrc .rrc-choice { position: relative; display: grid; grid-template-columns: minmax(0, 1fr) 16px; align-items: center; gap: 8px; min-height: 40px; padding: 4px 8px; border-radius: 4px; cursor: pointer; }
		.rrc .rrc-choice:hover { background: var(--rrc-surface); }
		.rrc .rrc-choice input { position: absolute; width: 1px; height: 1px; margin: 0; opacity: 0; pointer-events: none; }
		.rrc .rrc-choice:focus-within { outline: 2px solid var(--rrc-accent); outline-offset: -2px; }
		.rrc .rrc-choice__name { font-size: 12.5px; font-weight: 700; }
		.rrc .rrc-choice__check { color: var(--rrc-primary-fg); visibility: hidden; }
		.rrc .rrc-choice input:checked ~ .rrc-choice__check { visibility: visible; }
		.rrc .rrc-money { display: flex; align-items: center; gap: 8px; }
		.rrc .rrc-money__sign { font-size: 14px; font-weight: 700; color: var(--rrc-muted); }
		.rrc .rrc-ppn { display: block; width: 100%; max-width: 160px; height: 32px; padding: 0 12px; border: 1px solid var(--rrc-line); border-radius: 4px; background: var(--rrc-surface); color: var(--rrc-text); font-size: 13px; font-weight: 700; font-variant-numeric: tabular-nums; box-shadow: none; }
		.rrc .rrc-ppn:hover { border-color: color-mix(in srgb, var(--rrc-accent) 55%, transparent); }
		.rrc .rrc-ppn:focus-visible { border-color: var(--rrc-accent); }
		.rrc .rrc-ppn[aria-invalid="true"] { border-color: var(--rrc-below); }
		.rrc .rrc-ppn__msg { font-size: 12px; font-weight: 600; color: var(--rrc-below); }
		.rrc .rrc-ppn__msg:empty { display: none; }
		@media (pointer: coarse) { .rrc .rrc-ppn { height: 40px; font-size: 16px; } }
		.rrc .rrc-listen { font-size: 12px; font-weight: 600; line-height: 1.4; color: var(--rrc-close); }
		/* The sheet's copy of the latest result (Copy log's too). */
		.rrc .rrc-last { font-size: 12px; font-weight: 700; color: var(--rrc-text); }
		.rrc .rrc-last.rrc-ok { color: var(--rrc-ok); }
		.rrc .rrc-last.rrc-warn { color: var(--rrc-close); }
		.rrc .rrc-last.rrc-bad { color: var(--rrc-below); }
		.rrc .rrc-logtext { display: block; width: 100%; min-height: 120px; margin: 0; padding: 8px; border: 1px solid var(--rrc-line); border-radius: 4px; background: var(--rrc-sunken); color: var(--rrc-text); font: 11px/1.4 ui-monospace, Consolas, monospace; resize: vertical; -webkit-user-select: text; user-select: text; }
		/* The settings sheet on a phone or touch screen: a finger's sizes (the switches keep their look, in a taller target). */
		@media (pointer: coarse), (max-width: 719px) {
			.rrc .rrc-panel .rrc-btn { height: 40px; }
			.rrc .rrc-panel .rrc-btn--icon { width: 40px; }
			.rrc .rrc-panel .rrc-key__input { height: 40px; }
			.rrc .rrc-switch { width: 44px; height: 40px; padding: 10px 5px; background-clip: content-box; }
			.rrc .rrc-switch > span { top: 13px; left: 8px; }
		}
	`;
	const STYLE = CREST_CSS + BAR_CSS + LEDGER_CSS; // everything the bar mounts, in its one style element
	const BRAND = `<div class="rrc-brand">${skull(30)}<span class="rrc-title"><span class="rrc-eyebrow">Ruthless Reborn</span><span class="rrc-name">Crimes · Arson</span></span></div>`;
	const GEAR = `<button type="button" class="rrc-btn rrc-btn--icon rrc-settings rrc-gear" aria-label="Open settings">${icon("settings", 16)}</button>`;
	const GATE_ICON = { nokey: "key", denied: "lock", verifying: "timer", unavailable: "warn" };

	const Panel = {
		// open: which list's pop-over is open ("park", "hand" or "left"), or false. flash: a press's problem shown in the main
		// band ({ text, tone }) until FLASH_MS after it, or null. docked: the bar was docked once Torn drew its
		// list on this page; barTop: the bar's top as the member's last press (or that dock) left it. stray: where the main
		// button was ({ rect, until }) while a press landing there is the bar's.
		box: null, sheet: null, plan: null, aim: null, html: "", last: "", tone: "", note: "", open: false, goalOpen: false, frame: 0, clickOwed: false,
		flash: null, flashTimer: 0, docked: false, barTop: null, stray: null, anchors: null,
		// Torn's changes and replies redraw the bar once per frame, however many come in it (a hidden tab draws when shown).
		refresh() { if (booted && !this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; safe("panel", () => this.draw()); }); },
		// At once: the member's own actions and each press's result, so the bar already shows the next step.
		drawNow() {
			if (!booted) return;
			cancelAnimationFrame(this.frame);
			this.frame = 0;
			safe("panel", () => this.draw());
		},
		draw() { inPass(() => {
			let crime = null, root = null;
			for (const c of CRIMES) if ((root = c.detect())) { crime = c; break; }
			if (crime) wantData();
			const pass = !!crime && Gate.pass();
			const plan = pass ? planNow() : null;
			const a = plan?.queue[0] || null;
			// A list's pop-over closes once that list is empty (its pill is gone): it never comes back by itself.
			if (this.open && !(plan && this.lists(plan)[this.open]?.length)) this.open = false;
			if (!crime) {
				this.box?.remove();
				this.anchor(false);
				Object.assign(this, { plan: null, box: null, html: "", docked: false, barTop: null, stray: null });
			} else {
				const box = this.mount(root);
				const html = pass ? this.body(a, plan) : this.gated();
				// Taken only with the HTML built from it, so a throw while building leaves the button and what it presses as they were.
				this.plan = plan;
				if (html !== this.html) { // unchanged: leave the DOM alone
					// Keyboard users keep their place: on the button they press over and over, in the Goal menu or in the pop-over.
					const f = box.contains(document.activeElement) ? document.activeElement : null;
					const keep = f && (f.matches(".rrc-goal input") ? `.rrc-goal input[value="${f.value}"]` : f.matches(".rrc-park") ? `.rrc-park[data-i="${f.dataset.i}"]` :
						f.matches(".rrc-more__pop, .rrc-merits__pop") ? "#" + f.id : [".rrc-go", ".rrc-goal__trigger", ".rrc-toggle--park", ".rrc-toggle--hand", ".rrc-toggle--left", ".rrc-toggle--merits"].find((s) => f.matches(s)));
					const go = q(box, ".rrc-go");
					box.innerHTML = this.html = html;
					// The main button stays the same element across redraws: the new one's text and step move onto it.
					const fresh = q(box, ".rrc-go");
					if (go && fresh) {
						if (go.innerHTML !== fresh.innerHTML) go.innerHTML = fresh.innerHTML;
						go.disabled = fresh.disabled;
						for (const k of ["data-step", "data-tone", "title"]) if (fresh.hasAttribute(k)) go.setAttribute(k, fresh.getAttribute(k)); else go.removeAttribute(k);
						fresh.replaceWith(go);
					}
					if (keep) q(box, keep)?.focus();
				}
				box.toggleAttribute("data-pop-open", this.goalOpen || !!this.open); // an open menu over Torn's list
				// Once Torn draws its list, the page scrolls once so the bar sits at its sticky top: from then on only Torn's list
				// moves under it, and the button stays under the member's mouse.
				if (pass && !this.docked && q(root, ".virtual-item")) { this.docked = true; this.dock(); this.barTop = box.getBoundingClientRect().top; }
			}
			// On Torn's own row element (its colour is on it), while Torn draws the row.
			const row = a && rowOf(a.subID);
			this.setAim(row ? q(row, ".crime-option") : null);
			this.line();
			this.drawSheet();
			safe("ledger", () => Ledger.decorate(this.plan));
		}); },
		// A data attribute, not a class: React rewrites the row's class list (pulse, locked…) but leaves an attribute it
		// does not know alone.
		setAim(option) {
			if (option === this.aim && (!option || option.hasAttribute("data-rrc-aim"))) return;
			this.aim?.removeAttribute("data-rrc-aim");
			option?.setAttribute("data-rrc-aim", "");
			this.aim = option;
		},
		// A result: kept for the sheet's line; a problem (warn or bad) also shows in the band for
		// FLASH_MS, and any other result ends one shown.
		say(text, tone = "") {
			const problem = tone === "warn" || tone === "bad";
			clearTimeout(this.flashTimer);
			Object.assign(this, { last: text, tone, flash: problem ? { text, tone } : null });
			if (problem) this.flashTimer = setTimeout(() => { this.flash = null; this.refresh(); }, FLASH_MS);
			this.drawNow();
		},
		// How far the page must scroll for the bar to sit at its sticky top: 0 when it does, or when the page goes no further
		// down (a list too short to scroll it there).
		dockBy() {
			const top = this.box?.isConnected ? this.box.getBoundingClientRect().top : 0, s = document.scrollingElement || document.documentElement;
			return Math.abs(top) < 1 || (top > 0 && s.scrollTop >= s.scrollHeight - s.clientHeight - 1) ? 0 : top;
		},
		// Puts the bar at its sticky top, at once; true if it had to move. Moved for a press (mark), a press landing where the
		// main button was is the bar's a while. The runner's own scrolls only put it back in the same moment (no mark).
		dock(mark = true) {
			const dy = this.dockBy();
			if (!dy) return false;
			if (mark) this.strayAt(q(this.box, ".rrc-go"));
			window.scrollBy({ top: dy, behavior: "instant" });
			return true;
		},
		// Where the main button is now: a press landing there in the next STRAY_MS, once the button has moved, is the bar's.
		strayAt(go) { if (go) this.stray = { rect: go.getBoundingClientRect(), until: monoNow() + STRAY_MS }; },
		// Presses landing where the main button was just before the bar moved (the member's mouse held still as the bar went to
		// its sticky top), in the STRAY_MS after it moved or was last pressed: stopped in the capture phase before Torn's page
		// sees them (pointer down and up, mouse down and up, click, and a double, middle or right click's events), and the
		// mouse-down is a press of the main button. Each one keeps the spot the bar's a while longer. A press on the main button
		// itself, an open pop-over (not the Merits notes shown inline), the settings sheet, the recipe pop-up, a row's $ pill or the picker's material stats is never one;
		// the rest of the bar is (after a short re-dock its band sits where the button was: a spam press there is the button's).
		catchStrays() {
			let caught = false, pointer = false;
			const at = (e) => {
				const z = this.stray, r = z?.rect;
				return !!r && monoNow() < z.until && !e.target?.closest?.(".rrc-go, .rrc-pop:not([hidden]), .rrc-overlay, .rrc-tip, .rrc-pill, .rrc-matstats") &&
					e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
			};
			for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "auxclick", "dblclick", "contextmenu"]) window.addEventListener(type, (e) => {
				if (!e.isTrusted) return;
				if (type === "pointerdown") { pointer = true; caught = at(e); }
				else if (type === "mousedown" && !pointer) caught = at(e); // where there are no pointer events
				// A release or click landing there is the bar's too: the press that moved the bar ends where its button was.
				if (!caught && (type.endsWith("down") || !at(e))) return;
				e.stopImmediatePropagation();
				if (type === "click" || type === "auxclick") caught = false;
				if (type === "pointerdown") return; // not cancelled, so its mouse-down still comes
				e.preventDefault();
				if (type !== "mousedown" || e.button !== 0) return;
				if (this.stray) this.stray.until = monoNow() + STRAY_MS; // (a redraw may have dropped it since the pointer went down)
				const go = this.box && q(this.box, ".rrc-go");
				if (go && !go.disabled) safe("press", () => this.press(go));
			}, true);
		},
		// The result line in an open sheet, written directly (a busy press changes nothing else).
		line(text = this.last, tone = this.tone) {
			Object.assign(this, { last: text, tone });
			const last = this.sheet?.isConnected && q(this.sheet, ".rrc-last"), cls = "rrc-last" + (tone ? " rrc-" + tone : "");
			if (!last) return;
			if (last.textContent !== text) last.textContent = text;
			if (last.className !== cls) last.className = cls;
		},
		mount(root) {
			let style = document.getElementById("rrc-style");
			if (!style) {
				style = el("style");
				style.id = "rrc-style";
				document.head.appendChild(style);
				const font = el("link");
				Object.assign(font, { id: "rrc-font", rel: "stylesheet", href: CREST_FONT_URL });
				document.head.appendChild(font);
			}
			// Always this version's: a style an older RR Crimes left on the page (another copy, an older version) is replaced.
			if (style.textContent !== STYLE) style.textContent = STYLE;
			if (!this.box?.isConnected) {
				this.anchor(true);
				const box = el("div", "rrc-host rrc");
				box.id = "rrc-bar";
				box.addEventListener("click", (e) => this.onClick(e));
				box.addEventListener("mousedown", (e) => {
					// A press on the main button or a parked step's acts as the left button goes down (a real mouse, or a tap): no
					// hold time is added, and nothing the bar redraws before the button comes up can lose it. Its mouse-up stays
					// the bar's, so Torn's click-outside rule cannot close a picker the press has just opened (a scroll can put the
					// page under the pointer). A click with no mouse (a key) presses in onClick.
					const b = e.target.closest?.(".rrc-go, .rrc-park");
					if (b && e.isTrusted && e.button === 0 && !b.disabled) {
						e.preventDefault();
						if (b.matches(".rrc-go")) this.strayAt(b); // where the member's mouse is, should the bar move
						// Only this press's own mouse-up, and its own click (onClick), are the bar's: the member's next pointer press
						// anywhere ends both, as a mouse-up or click that never reaches the page (released over a disabled button or
						// outside the window, or the button redrawn under it) would otherwise wait for the next one.
						const stop = (u) => u.stopPropagation();
						const end = () => {
							for (const [type, fn] of [["mouseup", stop], ["pointerdown", end], ["mousedown", end]]) window.removeEventListener(type, fn, true);
							this.clickOwed = false;
						};
						window.addEventListener("mouseup", stop, { capture: true, once: true });
						window.addEventListener("pointerdown", end, true);
						window.addEventListener("mousedown", end, true); // where there are no pointer events
						this.clickOwed = true;
						return safe("press", () => this.press(b));
					}
					// Some TornPDA webviews drop the click: the gear opens on mousedown too (a second open only focuses its title).
					if (!e.target.closest?.(".rrc-gear")) return;
					e.preventDefault();
					Runner.opened = null; // as onClick does for every button but the presses
					safe("settings", () => this.openSettings());
				});
				box.addEventListener("keydown", (e) => {
					if (e.repeat && e.target.matches(".rrc-go, .rrc-park")) e.preventDefault(); // a held key repeats clicks: never more than one action per press
					// In the Goal menu the arrows move between options without choosing one; Enter (or Space, natively) chooses.
					if (!e.target.matches(".rrc-goal input")) return;
					const all = qa(box, ".rrc-goal input"), step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
					if (step) { e.preventDefault(); all[(all.indexOf(e.target) + step + all.length) % all.length].focus(); }
					else if (e.key === "Enter") { e.preventDefault(); this.pickGoal(e.target.value); }
				});
				Object.assign(this, { box, html: "" });
			}
			if (this.box.nextElementSibling !== root) root.before(this.box); // right above the list, also after Torn redraws it
			return this.box;
		},
		// BAR_CSS turns scroll anchoring off while the bar is on the page, through :has(); this does it where :has() is missing,
		// keeping the page's own values to put back when the bar goes.
		anchor(off) {
			if (off && !this.anchors) this.anchors = [document.documentElement, document.body].map((e) => [e, e.style.overflowAnchor]);
			for (const [e, was] of this.anchors || []) e.style.overflowAnchor = off ? "none" : was;
			if (!off) this.anchors = null;
		},
		// Where sign-in stands, and what the gated bar says about it.
		access() {
			if (!apiKeyLoaded) return ["verifying", "Loading…"];
			if (!apiKey()) return ["nokey", "Sign in: open settings and paste your Torn API key"];
			if (Gate.pass()) return ["ok", "Signed in"];
			if (Gate.state === "denied") return ["denied", "Access refused: this key is not a Ruthless Reborn member's."];
			if (Gate.nextTryAt > nowMs()) return ["unavailable", "Sign-in server unavailable. Trying again in a minute."];
			return ["verifying", "Checking membership…"];
		},
		// Attack Advisor's status pill: [tone ("ok", "warn" or "wait"), icon, a few words, the whole of it on hover].
		pill([tone, i, text, title = text]) { return `<p class="rrc-status" data-tone="${tone}" title="${esc(title)}">${icon(i, 12)}<span>${esc(text)}</span></p>`; },
		// Signed out: brand, its pill, the gear and one line; no main button.
		gated() {
			const [state, text] = this.access();
			const pill = { nokey: ["warn", "key", "Signed out"], denied: ["warn", "lock", "Access refused"], verifying: ["wait", "timer", "Checking…"], unavailable: ["warn", "warn", "Server unavailable"] }[state];
			return `<section class="rrc-bar rrc-bar--gated" aria-label="RR Crimes" data-access="${state}">${BRAND}${this.pill([...pill, text])}<div class="rrc-controls">${GEAR}</div>` +
				`<div class="rrc-band"><p class="rrc-gate" role="status"><span class="rrc-gate__icon">${icon(GATE_ICON[state], 16)}</span><span>${esc(text)}</span></p></div></section>`;
		},
		// The member's three lists, from a plan: Your call (parked steps, the member's to time), Finish by hand and Not worth it
		// (the targets the button leaves, split by why); and the Arsonal checklist behind the Merits pill on a narrow bar.
		lists(p) {
			return { park: p.parked, hand: p.left.filter((x) => !worthless(x.why)), left: p.left.filter((x) => worthless(x.why)), merits: goal() === "merits" && p.data === "ok" ? p.merits.arsonal : [] };
		},
		// Signed in, on one line: the brand, the status pill, the Goal menu, the main button and the gear. Under it the band,
		// while it has something to show: a lasting problem, a press's problem (a while: flash), the lists (each a pill that
		// opens its own list), fire advice for the member's own steps, the Merits notes and a nerve note. Reads state only, so
		// the node suite calls it.
		body(a, p = this.plan) {
			const g = goal(), named = (subID) => TornData.targets.get(subID) || { building: "", scenario: "" }, t = a && named(a.subID);
			// No list from Torn yet: nothing is planned. Recipes or prices not in: nothing is queued but dismiss and Collect. Until
			// it is over, the band says which, whole: [icon, its words (HTML), the whole of it, the pill's few words]. Torn's list
			// unread: why, in a few words (the whole note is on hover and in the settings sheet).
			const [what, loading] = p.data === "no-recipes" ? ["Recipes", Recipes.state === "loading"] : ["Prices", Materials.state === "loading"];
			const said = (i, text, short) => [i, esc(text), text, short];
			const state = p.data === "ok" ? null : p.data === "no-list" ? (nowMs() < listDue ? said("timer", "Waiting for Torn's list…", "Waiting on Torn") :
				["warn", `Can't read Torn's list — <b class="rrc-state__why">${esc(listenWhy())}</b> (reload)`, listLost(), "Can't read Torn's list"]) :
				p.data === "no-targets" ? said("info", "No arson targets right now", "No targets") : loading ? said("timer", `Loading ${what.toLowerCase()}…`, "Loading…") :
				said("warn", `${what} unavailable — retrying`, `${what} unavailable`);
			// The pill: the problem in a few words, else how many presses are ready, else what the button waits for.
			const count = p.queue.length, nerve = p.nerve, short = p.waiting.filter((w) => w.needs);
			const pill = state ? [state[0] === "warn" ? "warn" : "wait", state[0], state[3], state[2]] : count ? ["ok", "check", `${count} ready`, `${count} ready for the button`] :
				short.length && nerve.known ? ["warn", "timer", `Nerve ${nerve.current}/${nerve.max} — waiting`, "Waiting for nerve to start the next job"] :
				p.burning.length || p.waiting.length ? ["wait", "timer", "Waiting on Torn"] : p.parked.length ? ["wait", "info", "Your call"] : ["wait", "info", "Nothing to press"];
			if (p.data === "ok" && !nerve.known) pill[3] = (pill[3] || pill[2]) + " · Nerve unknown — jobs start without a nerve check";
			// The lists: Your call's parked steps each with its own button; a left target with why (a stuck one's Reset tries its
			// step again). A pill for each list holding something opens it.
			const L = this.lists(p);
			const rows = {
				park: L.park.map((x) => {
					const n = named(x.subID), when = x.kind === "dampen" ? "Dampen when you choose" : "Stoke " + (Recipes.byName.get(String(n.scenario).toLowerCase())?.actions.stokeTime || "later");
					const next = stepOf(x), press = { open: "Open items", choose: "Choose " + x.item }[next] || (x.kind === "dampen" ? "Dampen now" : "Stoke now");
					return `<li><span>${esc(when)}: <b>${esc(n.building)}</b> · ${esc(x.item)}${x.sub ? ` (${esc(x.sub)})` : ""}</span>` +
						`<button type="button" class="rrc-btn rrc-btn--ghost rrc-mini rrc-park" data-i="${p.parked.indexOf(x)}" data-step="${next}">${esc(press)}</button></li>`;
				}),
				...Object.fromEntries(["hand", "left"].map((k) => [k, L[k].map((x) => {
					const n = named(x.subID);
					return `<li><span><b>${esc(n.building)}</b> · ${esc(n.scenario)}: ${esc(x.why)}</span>${x.stuck ?
						`<button type="button" class="rrc-btn rrc-btn--ghost rrc-mini rrc-reset" data-sub="${x.subID}" data-name="${esc(n.building)}" aria-label="Reset ${esc(n.building)}">Reset</button>` : ""}</li>`;
				})])),
			};
			const shown = [["park", "Your call", "rrc-parklist"], ["hand", "Finish by hand", "rrc-handlist"], ["left", "Not worth it", "rrc-leftfor"]].filter(([k]) => L[k].length);
			const more = shown.length ? `<div class="rrc-more">${shown.map(([k, label]) =>
				`<button type="button" class="rrc-toggle rrc-toggle--${k}" aria-controls="rrc-pop-${k}" aria-expanded="${this.open === k}">` +
				`<span class="rrc-label">${label}</span><span class="rrc-value"><b>${L[k].length}</b></span></button>`).join("")}${shown.map(([k, label, cls]) =>
				`<div class="rrc-pop rrc-more__pop" id="rrc-pop-${k}" role="dialog" aria-label="${label}" tabindex="-1"${this.open === k ? "" : " hidden"}>` +
				`<p class="rrc-more__head">${label}</p><ul class="${cls}">${rows[k].join("")}</ul></div>`).join("")}</div>` : "";
			// Advice, each [level, icon, its words (HTML), why on hover]. Fire advice for a parked step (the member presses its own
			// button, in Your call): "Stoke now" and "Dampen now" are alerts, first; several fires needing nothing share a line.
			const adv = ([level, i, html, why]) => `<li class="rrc-adv" data-level="${level}"${why ? ` title="${esc(why)}"` : ""}>${icon(i, 14, "rrc-adv__icon")}<span class="rrc-adv__text">${html}</span></li>`;
			const fire = (x) => (x.kind === "dampen" ? "Dampen" : "Stoke") + " · " + named(x.subID).building;
			const calm = p.fire.filter((x) => x.advice === "Not needed"), level = (x) => (/ now$/.test(x.advice) ? 0 : /^Wait/.test(x.advice) ? 1 : 2);
			const advice = p.fire.filter((x) => calm.length < 2 || !calm.includes(x)).sort((x, y) => level(x) - level(y)).map((x) => {
				const now = !level(x), words = x.advice === "Not needed" ? (x.kind === "dampen" ? "Dampen" : "Stoke") + " not needed" : x.advice;
				return [now ? "alert" : level(x) === 1 ? "caution" : "ok", now ? "siren" : "fire", `${esc(words)} · <b>${esc(named(x.subID).building)}</b>`,
					x.why + (now ? " — press it in Your call" : "")];
			});
			if (calm.length > 1) advice.push(["ok", "fire", `${calm.length} fires: nothing needed`, calm.map((x) => `${fire(x)}: ${x.why}`).join("; ")]);
			// Merits: the Arsonal checklist (items seen used in this browser), the items no recipe uses, Cooking With Gas. Inline on
			// a wide bar; on a narrow one behind a "Merits" pill (its pop-over, as the lists'), so the pinned bar stays short.
			const ar = L.merits, seen = ar.filter((i) => i.used).length, notes = [];
			if (ar.length) {
				const hand = ar.filter((i) => i.byHand && !i.used).map((i) => i.name), cooking = p.merits.cooking.map((c) => named(c.subID).building);
				notes.push(["merit", "star", `Arsonal ${seen}/${ar.length} seen`, "Arsonal: use every arson item. Not seen used here yet: " + (ar.filter((i) => !i.used).map((i) => i.name).join(", ") || "none")]);
				if (hand.length) notes.push(["merit", "star", `Use by hand: ${esc(hand.join(" · "))}`, "No recipe uses these: use each one yourself for Arsonal"]);
				if (cooking.length) notes.push(["merit", "fire", `Cooking With Gas: ${esc(cooking.join(" · "))}`, "Destroy a 5-area building in under 30 seconds (Thermite helps): yours to do by hand"]);
			}
			const merits = notes.length ? `<div class="rrc-merits"><button type="button" class="rrc-toggle rrc-toggle--merits" aria-controls="rrc-pop-merits" aria-expanded="${this.open === "merits"}">` +
				`<span class="rrc-label">Merits</span><span class="rrc-value"><b>${seen}/${ar.length}</b></span></button><div class="rrc-pop rrc-merits__pop" id="rrc-pop-merits" role="group" ` +
				`aria-label="Merits" tabindex="-1"${this.open === "merits" ? "" : " hidden"}><ul class="rrc-advice-list">${notes.map(adv).join("")}</ul></div></div>` : "";
			// Nerve: not read (no limit), or what the next start needs (what started jobs owe, plus its whole job).
			if (p.data === "ok" && !nerve.known) advice.push(["unknown", "info", "Nerve unknown — jobs start without a nerve check", "Torn's nerve bar could not be read on this page"]);
			else if (short.length) advice.push(["caution", "timer", `Nerve ${nerve.current}/${nerve.max} · next start needs ${nerve.owed + Math.min(...short.map((w) => w.needs))}`,
				`Started jobs still need ${nerve.owed} nerve; ${short.length} not started wait for more`]);
			const f = this.flash, tone = f ? ` data-tone="${f.tone}"` : "";
			// A problem has a line of its own, whole; the pills and advice share the next (on a narrow bar one line, sideways).
			const row = more + merits + (advice.length ? `<ul class="rrc-advice-list" aria-label="Advice">${advice.map(adv).join("")}</ul>` : "");
			const items = (state ? `<p class="rrc-state" role="status" data-tone="${state[0] === "warn" ? "warn" : ""}" title="${esc(state[2])}">${icon(state[0], 14)}<span>${state[1]}</span></p>` : "") +
				(f ? `<p class="rrc-flash" data-tone="${f.tone}">${icon("warn", 14)}<span>${esc(f.text)}</span></p>` : "") + (row ? `<div class="rrc-row">${row}</div>` : "");
			// Goal: Attack Advisor's trigger and radio pop-up, open while goalOpen (so a redraw keeps it as it was).
			const picker = `<div class="rrc-pick rrc-goal"><span class="rrc-vh" id="rrc-goal-label">Goal</span>` +
				`<button type="button" class="rrc-trigger rrc-goal__trigger" aria-controls="rrc-goal-pop" aria-expanded="${this.goalOpen}" aria-labelledby="rrc-goal-label rrc-goal-value">` +
				`<span class="rrc-goal__icon">${icon("goal", 18)}</span><span class="rrc-trigger__text"><span class="rrc-trigger__over" aria-hidden="true">Goal</span><span class="rrc-trigger__value" id="rrc-goal-value">${
					GOALS.find(([v]) => v === g)[1]}</span></span>${icon("chevron", 14, "rrc-trigger__chev")}</button>` +
				`<div class="rrc-pop" id="rrc-goal-pop" role="radiogroup" aria-labelledby="rrc-goal-label"${this.goalOpen ? "" : " hidden"}>${GOALS.map(([v, label, about]) =>
					`<label class="rrc-pop__row"><input type="radio" name="rrc-goal" value="${v}"${v === g ? " checked" : ""}><span class="rrc-pop__text">` +
					`<span class="rrc-pop__name">${label}</span><span class="rrc-pop__sub">${about}</span></span>${icon("check", 14, "rrc-pop__check")}</label>`).join("")}</div></div>`;
			// The main button names the crime action ("Place Kerosene"), the same for each press it takes: an item step is
			// three (open the items, choose, Torn's button: the only one that costs nerve), with three dots under the label that
			// fill one per press (data-step: which click the next press makes on the page as it is). Where, beneath. A label too
			// long for the button's fixed width is whole on hover.
			const step = a && stepOf(a), verb = a ? a.verb : "", pressed = { open: 0, choose: 1, press: 2 }[step];
			const meta = a ? [t.building, a.sub, a.nerve + " nerve"].filter(Boolean).join(" · ") : "";
			const dots = a?.item ? `<span class="rrc-dots" role="img" aria-label="Press ${pressed + 1} of 3">${[0, 1, 2].map((i) =>
				`<span class="rrc-dot${i < pressed ? " rrc-dot--on" : ""}"></span>`).join("")}</span>` : "";
			const go = a ? `<button type="button" class="rrc-btn rrc-btn--primary rrc-go" data-step="${step}" title="${esc([verb, meta].filter(Boolean).join(" · "))}"${tone}>` +
				`<span class="rrc-go__text"><span class="rrc-go__verb">${esc(verb)}</span><span class="rrc-go__meta">${dots}${esc(meta)}</span></span></button>` :
				`<button type="button" class="rrc-btn rrc-btn--primary rrc-go" disabled${tone}><span class="rrc-go__text"><span class="rrc-go__verb">Waiting</span><span class="rrc-go__meta">Nothing to click right now</span></span></button>`;
			return `<section class="rrc-bar rrc-bar--live" aria-label="RR Crimes">${BRAND}${this.pill(pill)}<div class="rrc-controls">${picker}${go}${GEAR}</div>` +
				(items ? `<div class="rrc-band">${items}</div>` : "") + `<p class="rrc-vh" role="status">${f ? esc(f.text) : ""}</p></section>`;
		},
		// The gear's sheet (OC Autopilot's settings panel): one titled section per subject, each with a line on what it does,
		// then the version. Opening it again only puts the focus back on its title.
		openSettings() {
			if (this.sheet?.isConnected) return q(this.sheet, "#rrc-settings-title").focus();
			const section = (id, title, about, html) => `<section class="rrc-panel__section" aria-labelledby="rrc-set-${id}"><div class="rrc-panel__intro">` +
				`<h3 class="rrc-panel__heading" id="rrc-set-${id}">${title}</h3><p class="rrc-panel__about">${esc(about)}</p></div>${html}</section>`;
			const sheet = el("div", "rrc rrc-overlay", `<section class="rrc-panel" role="dialog" aria-modal="true" aria-labelledby="rrc-settings-title">` +
				`<header class="rrc-panel__head"><div class="rrc-panel__crest">${skull(32)}<span class="rrc-panel__titles"><span class="rrc-panel__eyebrow">Ruthless Reborn</span>` +
				`<h2 class="rrc-panel__title" id="rrc-settings-title" tabindex="-1">RR Crimes settings</h2></span></div><button type="button" class="rrc-btn rrc-btn--icon rrc-close" aria-label="Close settings">${icon("close", 16)}</button></header>` +
				`<div class="rrc-panel__body">${section("ppn", "Min PPN", "The least profit per nerve (PPN) a job must make for the button to start it, with the goal on Profit. Merits ignores it. $5,000 until you set it.",
					`<div class="rrc-money"><span class="rrc-money__sign" aria-hidden="true">$</span><input type="number" class="rrc-ppn" id="rrc-min-ppn" min="0" step="100" inputmode="numeric" value="${minPpn()}" aria-labelledby="rrc-set-ppn" aria-describedby="rrc-ppn-msg" aria-invalid="false"></div><p class="rrc-ppn__msg" id="rrc-ppn-msg" role="status"></p>`)}` +
				section("order", "Order", "Which target the main button works first, after the jobs already started.",
					`<div class="rrc-choices" role="radiogroup" aria-labelledby="rrc-set-order">${ORDERS.map(([v, label]) => `<label class="rrc-choice">` +
						`<input type="radio" name="rrc-order-set" value="${v}"><span class="rrc-choice__name">${label}</span>${icon("check", 16, "rrc-choice__check")}</label>`).join("")}</div>`) +
				section("account", "Account", "Sign in with your Torn API key: Ruthless Reborn members only. Copy log copies what the button did, for a bug report.",
					`<div class="rrc-key"><p class="rrc-key__status" id="rrc-key-status" role="status"></p><label class="rrc-key__label" for="rrc-key">Torn API key</label>` +
					`<input type="password" class="rrc-key__input" id="rrc-key" placeholder="Public Access key" autocomplete="off" spellcheck="false" aria-describedby="rrc-key-status">` +
					`<div class="rrc-key__actions"><button type="button" class="rrc-btn rrc-btn--primary rrc-save">${icon("check", 14)}Save key</button></div></div>` +
					`<div class="rrc-key__actions"><button type="button" class="rrc-btn rrc-btn--ghost rrc-copy">Copy log</button></div>` +
					`<p class="rrc-listen" role="status" hidden></p>` +
					`<p class="rrc-last" role="status"></p><textarea class="rrc-logtext" readonly hidden aria-label="RR Crimes log" spellcheck="false"></textarea>`) +
				// The Ledger's display toggles, a section per group; a setting under another shows while that one is on.
				DISPLAY.map(([title, about, rows], i) => section("d" + i, title, about, `<div class="rrc-list">${rows.map(([k, label, , under]) =>
					`<div class="rrc-setting${under ? " rrc-setting--sub" : ""}"${under ? ` data-under="${under}"` : ""}><span class="rrc-setting__name" id="rrc-d-${k}">${esc(label)}</span>` +
					`<button type="button" class="rrc-switch" role="switch" aria-checked="false" aria-labelledby="rrc-d-${k}" data-display="${k}"><span></span></button></div>`).join("")}</div>`)).join("") +
				`<p class="rrc-panel__section rrc-panel__version"><span>RR Crimes</span><span class="rrc-chip">v${VERSION}</span></p></div></section>`);
			sheet.id = "rrc-settings";
			// Closes only when the click began on the backdrop: a text-selection drag out of the key field must not close it.
			let down = false;
			sheet.addEventListener("mousedown", (e) => { down = e.target === sheet; });
			sheet.addEventListener("click", (e) => { if (e.target === sheet) { if (down) this.closeSettings(); } else this.onClick(e); });
			sheet.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches(".rrc-ppn")) this.pickMinPpn(e.target); else if (e.key === "Enter" && e.target.matches(".rrc-key__input")) void this.save(); });
			// An Order choice, by mouse or the arrow keys (a radio group's own keys).
			sheet.addEventListener("change", (e) => { if (e.isTrusted && e.target.name === "rrc-order-set") this.pickOrder(e.target.value); else if (e.isTrusted && e.target.matches(".rrc-ppn")) this.pickMinPpn(e.target); });
			document.addEventListener("keydown", this.onEsc);
			document.body.appendChild(sheet);
			this.sheet = sheet;
			this.drawSheet();
			this.line();
			q(sheet, "#rrc-settings-title").focus(); // its title, not a field: no phone keyboard pops up
		},
		onEsc: (e) => { if (e.key === "Escape") Panel.closeSettings(); },
		closeSettings() {
			this.sheet?.remove();
			this.sheet = null;
			document.removeEventListener("keydown", this.onEsc);
			if (this.box) q(this.box, ".rrc-gear")?.focus();
		},
		// Keeps an open sheet's status and its copy of the last result (the sheet covers the bar's on a phone) up to date.
		drawSheet() {
			if (!this.sheet?.isConnected) return;
			const [state, text] = this.access(), status = q(this.sheet, ".rrc-key__status");
			const say = this.note || (state === "nokey" ? "No API key set. Ruthless Reborn members only: paste your Torn API key (Public Access)." : text);
			if (status.textContent !== say) status.textContent = say;
			status.dataset.state = this.note ? (/^(Could not|Keys are)/.test(this.note) ? "bad" : "wait") : { ok: "ok", denied: "bad", unavailable: "bad", verifying: "wait" }[state] || "";
			const d = display();
			for (const b of qa(this.sheet, "[data-display]")) b.setAttribute("aria-checked", String(d[b.dataset.display]));
			for (const r of qa(this.sheet, "[data-under]")) r.hidden = !d[r.dataset.under];
			const o = order(), ppn = q(this.sheet, ".rrc-ppn");
			for (const i of qa(this.sheet, '[name="rrc-order-set"]')) i.checked = i.value === o;
			if (ppn !== document.activeElement && ppn.getAttribute("aria-invalid") !== "true" && ppn.value !== String(minPpn())) ppn.value = String(minPpn());
			// Torn's list unread: the whole note (how it listens, which part failed), which the bar shortens.
			const listen = q(this.sheet, ".rrc-listen"), lost = this.plan?.data === "no-list" && nowMs() >= listDue ? listLost() : "";
			if (listen.textContent !== lost) listen.textContent = lost;
			listen.hidden = !lost;
		},
		// The Goal menu opens on its chosen option and closes back to its trigger. A choice ends the picker run the last
		// press opened, as every bar button but the presses does.
		setGoalOpen(open) {
			this.goalOpen = open;
			this.drawNow();
			q(this.box, open ? ".rrc-goal input:checked" : ".rrc-goal__trigger")?.focus();
		},
		pickGoal(value) {
			storeSet(GOAL_STORAGE, value);
			Runner.opened = null;
			this.setGoalOpen(false);
		},
		// A list's pop-over opens with the focus on the pop-over itself, never on a button in it: a key pressed right after
		// opening must not click Torn's page (its buttons are one Tab away). It closes back to the pill that opened it.
		setMoreOpen(open) {
			const was = this.open;
			this.open = open;
			this.drawNow();
			(open ? q(this.box, `#rrc-pop-${open}`) : q(this.box, `.rrc-toggle--${was}:not(:disabled)`) || q(this.box, ".rrc-toggle--left"))?.focus();
		},
		// Order, from the sheet: the focus stays on the choice.
		pickOrder(value) {
			storeSet(ORDER_STORAGE, value);
			Runner.opened = null;
			this.drawNow();
		},
		// Min PPN, from the sheet's field: a number of 0 or more is kept (and the button plans by it at once); anything else is
		// marked and not kept.
		pickMinPpn(input) {
			const v = input.value.trim() === "" ? NaN : Number(input.value);
			const ok = Number.isFinite(v) && v >= 0;
			input.setAttribute("aria-invalid", String(!ok));
			q(this.sheet, ".rrc-ppn__msg").textContent = ok ? "" : "Enter a dollar amount of 0 or more.";
			if (!ok || String(v) === storeGet(MIN_PPN_STORAGE)) return;
			storeSet(MIN_PPN_STORAGE, String(v));
			Runner.opened = null;
			this.drawNow();
		},
		async save() {
			const value = (this.sheet && q(this.sheet, ".rrc-key__input"))?.value.trim() || "";
			if (!validApiKey(value)) { this.note = "Keys are 16 or 50 letters and numbers."; return this.drawNow(); }
			this.note = "Saving…";
			this.drawNow();
			try { await applyApiKey(value); this.note = ""; } catch (e) {
				const m = String(e?.message);
				this.note = "Could not save the key: " + (/^Invalid/.test(m) ? "it is not a valid Torn API key." : /in progress/.test(m) ? "a key change is already in progress." :
					/verified/.test(m) ? "the save could not be verified." : "protected storage unavailable.");
			}
			this.drawNow();
		},
		// One member press on the main button or a parked step's (b): at most one click on Torn's page.
		press(b, key = false) {
			const a = this.actionOf(b); // as drawn when pressed
			if (!a) return;
			// The Goal menu closes first, and the main button's press closes an open list's pop-over (it hangs over
			// Torn's list); a parked step's press keeps it open for that step's next press.
			const go = b.matches(".rrc-go");
			if (this.goalOpen || (go && this.open)) { Object.assign(this, { goalOpen: false, open: go ? false : this.open }); this.drawNow(); }
			// The bar moved since the member's last press (they scrolled up) and is away from its sticky top: this press only
			// puts it back, with no click on Torn. (A page that only grew, its bar where it was, is pressed as it is.)
			const top = this.box.getBoundingClientRect().top, docks = (this.barTop === null || Math.abs(top - this.barTop) >= 1) && this.dock();
			this.barTop = this.box.getBoundingClientRect().top;
			if (docks) return void Runner.record(a, "docked");
			// Pressed with a key, "Open items" lets Torn focus its first item once its picker is drawn, and two frames after
			// "Choose" (or closing another target's list) Torn focuses that row's item slot: either way the member's next key
			// would work Torn's page by hand. The focus comes back to this button after Torn has moved it.
			const back = key && "#rrc-bar " + (go ? ".rrc-go" : `.rrc-park[data-i="${b.dataset.i}"]`);
			const moved = { opened: sel("itemSelector"), chosen: sel("itemButton"), closed: sel("itemButton") };
			void Runner.click(a, go ? null : b.dataset.step).then((r) => back && moved[r] &&
				waitFor(() => document.activeElement?.closest?.(moved[r]), 1500).then(() => q(document, back)?.focus()));
		},
		// The action a bar button presses: the main button the queue's first, a parked step's button its own.
		actionOf(b) {
			if (b?.matches(".rrc-go")) return this.plan?.queue[0] || null;
			return b?.matches(".rrc-park") ? this.plan?.parked[Number(b.dataset.i)] || null : null;
		},
		onClick(e) {
			if (!e.isTrusted) return; // only a member's own click acts; no other script can drive the bar
			if (e.target.matches?.(".rrc-goal input")) return this.pickGoal(e.target.value); // a Goal option, clicked or Space
			const b = e.target.closest?.("button");
			if (!b) return;
			// Any other button ends the picker run the last press opened: Torn closing that picker meanwhile (its click-outside
			// rule) is the member's doing, not a miss.
			if (!b.matches(".rrc-go, .rrc-park")) Runner.opened = null;
			// A mouse or a tap pressed it as it went down (mount), and that press's own click does nothing. A click with no
			// mouse (detail 0: Enter or Space), or with no mousedown before it (a page script cancelled the pointerdown), presses.
			if (b.matches(".rrc-go, .rrc-park")) {
				if (e.detail > 0 && this.clickOwed) this.clickOwed = false;
				else this.press(b, e.detail === 0);
			}
			else if (b.matches(".rrc-goal__trigger")) this.setGoalOpen(!this.goalOpen);
			else if (b.matches("[data-display]")) {
				const d = display();
				d[b.dataset.display] = !d[b.dataset.display];
				storeSet(DISPLAY_STORAGE, JSON.stringify(d));
				this.drawNow();
			}
			else if (b.matches(".rrc-reset")) {
				// A stuck target tries its step again: only this page's mismatch notes go.
				const subID = Number(b.dataset.sub);
				stuck.delete(subID);
				misses.delete(subID);
				this.say(`Reset: ${b.dataset.name} tries its step again`);
			} else if (b.matches(".rrc-copy")) {
				const lines = logText(), shown = q(this.sheet, ".rrc-logtext");
				Promise.resolve().then(() => navigator.clipboard.writeText(lines)).then(() => this.say("Log copied", "ok"), () => {
					// No clipboard (some TornPDA webviews): the log is shown in the sheet, selected, to copy by hand.
					if (shown.isConnected) { Object.assign(shown, { value: lines, hidden: false }); shown.focus(); shown.select(); }
					this.say("Copy failed — select and copy the log below", "warn");
				});
			} else if (b.matches(".rrc-save")) void this.save();
			else if (b.matches(".rrc-toggle")) { const kind = /rrc-toggle--(\w+)/.exec(b.className)[1]; this.setMoreOpen(this.open === kind ? false : kind); }
			else if (b.matches(".rrc-gear")) this.openSettings();
			else if (b.matches(".rrc-close")) this.closeSettings();
		},
	};

	// ---- boot ----
	safe("boot", () => {
		const start = () => {
			booted = true;
			// 1.0.0 kept the recipes and their last fetch time under this key; 1.1.0 reads them live and never reads it.
			storeDelete("rr_crimes_recipes_v1");
			// 1.1.0 kept its recipe step counts under this key; 1.2.0 follows Torn's replies and never reads it.
			storeDelete("rr_crimes_progress_v1");
			// Torn re-renders the list as it answers, and the bar and the Ledger's parts follow in the next frame, before it is
			// painted (one redraw per frame however many changes; a pass that changes nothing writes nothing). Only changes in
			// Torn's list of Arson targets and its item picker count, and the arrival or removal of the page, the list, the picker
			// or the bar (the page's banner and timers around the list change nothing RR draws); RR's own parts never feed it,
			// and nor does text changing inside a row already decorated, outside its names (timers, the fire meter).
			const LIVE = `.arson-root ${sel("virtualList")}, ${sel("itemSelector")}`, PARTS = `.arson-root, ${sel("virtualList")}, ${sel("itemSelector")}`;
			const watched = (n) => n.nodeType === 1 && (n.id === "rrc-bar" || n.matches(PARTS) || !!n.querySelector(PARTS));
			const counts = (r) => {
				const e = r.target.nodeType === 1 ? r.target : r.target.parentElement, nodes = [...r.addedNodes, ...r.removedNodes];
				if (!e || e.closest(".rrc")) return false;
				if (!e.closest(LIVE)) return nodes.some(watched);
				if (r.type === "attributes") return true;
				if (nodes.length && nodes.every((n) => n.classList?.contains("rrc"))) return false;
				const textOnly = r.type === "characterData" || nodes.every((n) => n.nodeType === 3);
				return !textOnly || !e.closest(".virtual-item")?.querySelector(".rrc-pill") || !!e.closest(sel("titleAndScenario"));
			};
			new MutationObserver((records) => {
				if (records.some(counts)) Panel.refresh();
			}).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-label", "aria-disabled", "aria-expanded"] });
			Ledger.listen();
			// The Goal menu and a list's pop-over close on a click outside them (a click inside may have
			// redrawn the bar: its old menu is still an ancestor), and on Escape, back to their trigger. The pop-over stays
			// open through a parked step's own clicks on Torn's page (not the member's), for that step's next press.
			document.addEventListener("click", (e) => {
				if (Panel.goalOpen && !e.target.closest?.(".rrc-goal")) { Panel.goalOpen = false; Panel.refresh(); }
				if (Panel.open && e.isTrusted && !e.target.closest?.(".rrc-more, .rrc-merits")) { Panel.open = false; Panel.refresh(); }
			});
			document.addEventListener("keydown", (e) => {
				if (e.key !== "Escape") return;
				if (Panel.goalOpen) Panel.setGoalOpen(false);
				else if (Panel.open) Panel.setMoreOpen(false);
			});
			// Back on this tab: another tab may have moved targets on meanwhile (the action log is shared).
			document.addEventListener("visibilitychange", () => safe("visible", () => { if (document.visibilityState === "visible") Panel.drawNow(); }));
			addEventListener("resize", () => Panel.refresh(), { passive: true }); // Torn's row pictures change size with the page
			Panel.catchStrays();
			Panel.refresh();
			void loadApiKey().catch(() => {}).then(() => { apiKeyLoaded = true; Panel.refresh(); return Gate.refresh(); });
		};
		// The script runs at document-start, before the page has a <body>: the bar starts once the page is parsed.
		if (document.readyState !== "loading") start();
		else document.addEventListener("DOMContentLoaded", () => safe("boot", start), { once: true });
	});
})();
