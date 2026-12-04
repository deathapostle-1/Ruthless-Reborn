// ==UserScript==
// @name         RR Crimes
// @namespace    txm.private.rr-crimes
// @version      1.2.0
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
// @grant        unsafeWindow
// @connect      rr-script-auth.deathapostle1.workers.dev
// @connect      balaclava.app
// ==/UserScript==

(function() {
	"use strict";
	// The real page window, from the script manager's sandbox or in TornPDA (which has no unsafeWindow).
	const PAGE = typeof unsafeWindow !== "undefined" && unsafeWindow ? unsafeWindow : window;
	if (PAGE.__rrCrimes) return; // one copy per page (TornPDA can inject a script twice)
	PAGE.__rrCrimes = true;

	const VERSION = "1.2.0";
	const AUTH_API = "https://rr-script-auth.deathapostle1.workers.dev";
	const RECIPES_URL = "https://balaclava.app/arsonists-ledger/scenarios.json";
	const MATERIALS_URL = AUTH_API + "/v1/crimes/arson/materials";
	const DATA_RETRY_MS = 60 * 1000; // recipes or prices that failed to load are tried again a minute later (the server's Retry-After)
	const MATERIALS_REFRESH_MS = 60 * 60 * 1000; // the server re-reads Torn's prices hourly
	const MATERIALS_KEEP_MS = 2 * 60 * 60 * 1000; // a failed refresh keeps the last good prices this long after they were read
	const PROFIT_FLOOR = 5000; // project lead's rule: only targets worth at least $5k profit per nerve are worked
	// Session timings follow the RR Script Auth server: a session ends five minutes after the
	// membership check, and the server reuses that check for four minutes, so renewing sooner
	// would only return a session with the same end time.
	const AUTH_MAX_TTL_MS = 5 * 60 * 1000;
	const AUTH_REFRESH_MS = 4 * 60 * 1000;
	const AUTH_EXPIRY_SKEW_MS = 15 * 1000;
	const GATE_RETRY_MS = 60 * 1000; // server's failure cooldown and Retry-After
	const API_KEY_STORAGE = "rr_crimes_api_key_v1";
	const PROGRESS_STORAGE = "rr_crimes_progress_v1";
	const ORDER_STORAGE = "rr_crimes_order_v1";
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
		try { if (typeof GM_setValue === "function") GM_setValue(k, v); } catch (e) {}
		try { localStorage.setItem(k, v); } catch (e) {}
	}

	function storeDelete(k) {
		try { if (typeof GM_deleteValue === "function") GM_deleteValue(k); } catch (e) {}
		try { localStorage.removeItem(k); } catch (e) {}
	}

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
	let dataWanted = false;
	function wantData() {
		if (dataWanted) return;
		dataWanted = true;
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

	// The Arson request a page request is: the list (typeID in its form body) or an attempt (ids in the URL). Anything
	// else, other steps and other crimes, is null.
	function arsonRequest(input, init) {
		const p = new URL(typeof input === "string" ? input : input?.url || String(input), location.href).searchParams;
		if (p.get("sid") !== "crimesData") return null;
		const step = p.get("step");
		if (step === "crimesList") {
			const body = init?.body;
			const typeID = typeof body?.get === "function" ? body.get("typeID") : typeof body === "string" ? new URLSearchParams(body).get("typeID") : null;
			return typeID === ARSON_TYPE ? { step } : null;
		}
		if (step !== "attempt" || p.get("typeID") !== ARSON_TYPE) return null;
		const crimeID = Number(p.get("crimeID")), subID = Number(p.get("value1")), item = p.get("value2") || "";
		if (!Number.isSafeInteger(crimeID) || !Number.isSafeInteger(subID) || crimeID < 1 || subID < 1) return null;
		return { step, crimeID, subID, itemID: /^\d+$/.test(item) ? Number(item) : null };
	}

	// A target as the script keeps it, from Torn's entry for it.
	function tornTarget(t) {
		const flames = Array.isArray(t.flamesPrefetch) ? t.flamesPrefetch : [];
		return {
			subID: Number(t.subID), building: t.title, scenario: t.story, type: t.type,
			actions: (t.availableActions || []).map((a) => ({ crimeID: a.crimeID, nerve: a.nerve, title: a.title })),
			damage: t.damage ?? 0, failReason: t.failReason || null, investigation: t.investigation ?? null,
			icons: t.icons || [], suitable: t.suitable || [], itemsNeeded: t.itemsNeeded || [], sort: t.sort,
			// The fire as Torn draws it now: its latest timed reading at or before Torn's clock, the first while none is due.
			get snapshot() {
				const now = (Date.now() - TornData.offset) / 1000, f = flames.filter((x) => x.time <= now).pop() || flames[0];
				return f ? { areas: f.areas, averageIntensity: f.averageIntensity, onScene: !!f.firefightersInProgress, incoming: !!f.firefightersIncoming } : null;
			},
		};
	}

	const TornData = {
		targets: new Map(), items: [], offset: 0, listeners: {},
		on(event, fn) { (this.listeners[event] = this.listeners[event] || []).push(fn); },
		emit(event, arg) { for (const fn of this.listeners[event] || []) safe("torn-data " + event, () => fn(arg)); },
		// Listens to the page's own fetch and XHR. It reads a copy of each reply and swallows its own errors, so the page
		// gets the same reply, at the same time, whatever happens here; if listening cannot be set up, the page is left as it was.
		install() {
			// shortcut: Firefox's script sandbox (exportFunction present) is not listened to, as its page cannot call plain
			// wrappers and would lose its own requests; wrap with exportFunction if members play on Firefox.
			if (typeof exportFunction === "function") return;
			try {
				const page = PAGE, pageFetch = page.fetch;
				if (typeof pageFetch === "function") {
					page.fetch = function (input, init) {
						const reply = pageFetch.apply(this, arguments);
						safe("torn-data", () => {
							const req = arsonRequest(input, init);
							// A request that fails is the page's to see; this copy only drops it.
							if (req) reply.then((r) => r.clone().text()).then((text) => safe("torn-data", () => TornData.take(req, text)), () => {});
						});
						return reply;
					};
				}
				const xhr = page.XMLHttpRequest?.prototype;
				if (xhr) {
					const open = xhr.open, send = xhr.send, urls = new WeakMap();
					xhr.open = function (method, url) {
						safe("torn-data", () => urls.set(this, url));
						return open.apply(this, arguments);
					};
					xhr.send = function (body) {
						safe("torn-data", () => {
							const req = arsonRequest(urls.get(this), { body });
							if (req) this.addEventListener("load", () => safe("torn-data", () => TornData.take(req, this.responseText)));
						});
						return send.apply(this, arguments);
					};
				}
			} catch (e) { log("torn-data install", e); }
		},
		// One reply. A list replaces the targets; an attempt updates its target and goes in the action log.
		take(req, text) {
			let DB;
			try { DB = JSON.parse(text).DB; } catch (e) { return; }
			const list = DB?.crimesByType?.targets;
			if (!Array.isArray(list) || DB.uiError) return;
			// A list with no targets is ignored (what Torn sends in jail or hospital is not known): every target stays tracked until collected.
			if (req.step === "crimesList" && !list.length) return;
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
			// outcome.ID names Torn's story text, not the action, so the reply's second keeps two alike presses apart.
			const entry = ActionLog.add(req.subID, `${req.crimeID}:${outcome.ID}:${DB.time}`,
				{ crimeID: req.crimeID, itemID: req.itemID, at: Date.now(), result: outcome.result, damage: raw ? raw.damage ?? 0 : null });
			if (entry) this.emit("attempt", { subID: req.subID, entry, target: this.targets.get(req.subID) || null });
		},
	};

	// ---- action-log ----
	// Each target's actions, from Torn's attempt replies (presses by hand too), kept in this browser only and shared by its
	// tabs through the script manager's store. A target's log is deleted when it leaves Torn's list; nothing is sent anywhere.
	// Each target's log has its own key, so a tab writing one target never writes back another tab's older copy of a
	// different target (the store reaches other tabs late). The index key lists the targets with a log: a race on it
	// can only leave a subID out (its log is still deleted once its target leaves a tab's list) or keep a dropped one
	// (dropped again at the next list); it never loses an action.
	const ACTIONS_STORAGE = "rr_crimes_actions_v1";
	const readList = (k) => { try { const v = JSON.parse(storeGet(k)); return Array.isArray(v) ? v : []; } catch (e) { return []; } };
	const ActionLog = {
		key: (subID) => ACTIONS_STORAGE + ":" + subID,
		get(subID) { return readList(this.key(subID)); },
		// False until this browser saw the target's Inquire: a target started elsewhere is "Started outside RR Crimes".
		ready(subID) { return this.get(subID).some((e) => e.crimeID === ACTION.inquire); },
		subIDs() { return readList(ACTIONS_STORAGE).filter(Number.isSafeInteger); },
		// Adds a reply's entry unless that reply is already in (seen twice, here or in another tab). Returns the entry or null.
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
			const ids = this.subIDs();
			if (ids.includes(subID)) storeSet(ACTIONS_STORAGE, JSON.stringify(ids.filter((x) => x !== subID)));
		},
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
	// shortcut: evidence's real button title is unconfirmed; check it in the first live test run and adjust.
	const STEP_TITLE = { evidence: "Place", place: "Place", ignite: "Ignite", stoke: "Stoke", dampen: "Dampen" };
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

		readTargets(root) { return qa(root, ".crime-option-sections").map((card) => Arson.read(card)); },
		read(card) {
			const scenarioEl = q(card, sel("scenario"));
			const commit = q(card, ".commit-button");
			const label = commit?.getAttribute("aria-label") || "";
			const scenario = text(scenarioEl), building = text(scenarioEl?.previousElementSibling);
			return {
				key: building + "|" + scenario, el: card, row: card.closest(".virtual-item") || card,
				building, scenario, title: text(commit && q(commit, sel("title"))), label,
				disabled: commit?.getAttribute("aria-disabled") === "true",
				selected: slotItem(card),
			};
		},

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

		// The Ledger's profit per nerve (average payout, the server's market prices, tools free, optional items left out),
		// plus any nerve the Ledger does not count (Breach).
		profitPerNerve(recipe, extraNerve = 0) {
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
			return ((recipe.payoutMin + recipe.payoutMax) / 2 - cost) / (10 + items * 5 + extraNerve);
		},

		// 1.2.0. Pure: Torn's targets (TornData.targets, in Torn's list order), each target's action log and Torn's item
		// stock (TornData.items) in, the next game action per target out. data says whether recipes and prices are in. Each
		// action is one press of Torn's own. Every listed target not yet collected lands in exactly one of queue, parked,
		// burning (a lit fire, nothing to press now), left (for the member) or waiting (no fire, nothing to press now).
		plan({ targets, log, recipes, materials, items, order }) {
			const data = Recipes.state !== "ok" ? "no-recipes" : Materials.state !== "ok" ? "no-prices" : "ok";
			const burning = [], left = [], waiting = [], rows = [];
			// Inquire answers "INQUIRED"; every other action "success" (or "failure", "critical failure", "error").
			const won = (e) => e.result === "success" || e.result === "INQUIRED";
			// How many of an item the member can use: none when Torn lists none or marks it locked.
			const stock = (tornId) => { const i = items.find((x) => x.itemID === tornId); return i && !i.locked ? i.total : 0; };
			targets.forEach((t) => {
				const subID = t.subID, entries = log.get(subID), last = entries[entries.length - 1], fire = t.snapshot;
				const offered = (crimeID) => t.actions.find((x) => x.crimeID === crimeID);
				const skip = (why) => void left.push({ subID, why });
				const later = () => void (fire ? burning : waiting).push({ subID });
				const recipe = recipes.get(String(t.scenario).toLowerCase());
				const breach = offered(ACTION.breach), inquire = offered(ACTION.inquire), plant = offered(ACTION.plant), collect = offered(ACTION.collect);
				const ppn = recipe && data === "ok" ? Arson.profitPerNerve(recipe, breach ? breach.nerve : 0) : 0;
				// A try that failed is pressed again, marked as a retry.
				const act = (rank, kind, crimeID, nerve, verb, more) => {
					const retry = !!last && last.crimeID === crimeID && !won(last);
					rows.push({ rank, ppn, action: { subID, kind, crimeID, itemID: null, item: null, verb: (retry ? "Retry: " : "") + verb, sub: "", nerve, retry, ...more } });
				};
				// Collected: finished, though Torn's list can show Collect a while longer (or, after the last target, until the next one).
				if (entries.some((e) => e.crimeID === ACTION.collect && won(e))) return;
				if (fire?.onScene) return later(); // nothing, not even a dismiss, while responders are on scene
				// Failed (not enough or too much damage) and over: Torn's own dismiss clears it, spending nothing.
				if (t.failReason && !t.actions.length) return act(0, "dismiss", ACTION.prepare, 0, "Dismiss", { sub: t.failReason });
				if (collect) return act(0, "collect", collect.crimeID, collect.nerve, "Collect");
				if (t.failReason) return later(); // no item goes into a failed job
				// Past Inquire with no Inquire seen in this browser: its steps so far are unknown.
				if (!inquire && !log.ready(subID)) return skip("Started outside RR Crimes — finish by hand");
				if (data !== "ok") return later(); // held, never pressed, until recipes and prices are both in
				if (!recipe) return skip("No recipe in the Ledger.");
				if (recipe.needsVerification) return skip("Ledger recipe not verified yet.");
				const steps = Arson.recipeSteps(recipe);
				if (steps.some((s) => s.item === null)) return skip("Unknown item in the recipe.");
				// Price and stock decide only whether to start: before Inquire and again before the first action that costs nerve
				// (with Breach's nerve once Torn offers it). A started target is finished whatever prices say now.
				if (!entries.some((e) => e.crimeID !== ACTION.inquire && won(e))) {
					const unpriced = steps.find((s) => !materials.get(s.resourceId).priced);
					if (unpriced) return skip("No market price for " + unpriced.item);
					if (ppn <= 0) return skip("Ledger says this loses money.");
					if (ppn < PROFIT_FLOOR) return skip(`Under $5k per nerve (${usdK(ppn)})`);
					// No nerve goes into a target the member cannot finish: every item the recipe uses up, and one of each tool.
					const short = steps.find((s) => {
						const m = materials.get(s.resourceId);
						return stock(m.tornId) < (m.isTool ? 1 : steps.filter((x) => x.resourceId === s.resourceId).length);
					});
					if (short) return skip("Out of " + short.item);
				}
				if (inquire) return act(2, "inquire", inquire.crimeID, inquire.nerve, "Inquire");
				if (breach) return act(1, "breach", breach.crimeID, breach.nerve, "Breach");
				if (plant) return act(1, "plant", plant.crimeID, plant.nerve, "Plant evidence"); // Torn supplies the evidence item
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
				if (s && stock(itemID) < 1) return skip("Out of " + s.item);
				// Torn's own limits: no Stoke at 100% damage, no Dampen once the fire is out.
				const usable = a && !(s.kind === "stoke" && t.damage >= 100) && !(s.kind === "dampen" && fire && fire.areas.every((x) => !x.current));
				if (!usable) return later(); // nothing to press now: Torn does not offer the step (or every step is done)
				act(s.park ? 3 : 1, s.kind, a.crimeID, a.nerve, STEP_VERB[s.kind] + " " + s.item,
					{ itemID, item: s.item, sub: s.of > 1 ? `${s.n} of ${s.of}` : "" });
			});
			const live = rows.filter((r) => r.rank !== 3);
			// Array sort is stable, so ties keep Torn's list order.
			if (order === "stage") live.sort((a, b) => a.rank - b.rank);
			else if (order === "profit") live.sort((a, b) => b.ppn - a.ppn);
			return { queue: live.map((r) => r.action), parked: rows.filter((r) => r.rank === 3).map((r) => r.action), burning, left, waiting, data };
		},

		// 1.1.0, until the runner reads Torn's data. Pure: targets and saved state in, what to click next out.
		planRows(targets, state, order) {
			const data = Recipes.state !== "ok" ? "no-recipes" : Materials.state !== "ok" ? "no-prices" : "ok";
			const burning = [], left = [], rows = [];
			targets.forEach((t, index) => {
				const skip = (why) => left.push({ target: t, why });
				const act = (rank, ppn, a) => rows.push({ rank, ppn, index, action: { target: t, resourceId: null, item: null, sub: "", step: null, retry: false, ...a } });
				if (/too much damage/i.test(t.label)) return skip("Failed: too much damage. Abandon it yourself.");
				if (state.stuck[t.key]) return skip(state.stuck[t.key].why);
				const recipe = Recipes.byName.get(t.scenario.toLowerCase());
				const ppn = recipe && data === "ok" ? Arson.profitPerNerve(recipe) : 0;
				// Collecting spends no items, so it needs no recipe, prices or floor; they only set its place in profit order.
				if (t.title === "Collect" && !t.disabled) return act(0, ppn, { kind: "collect", verb: "Collect", title: "Collect", nerve: 2 });
				if (t.title === "Collect") return void burning.push(t); // fire out, Torn not ready to pay: wait
				// A lit fire with no count was lit outside this script: it is only watched, whatever its recipe or price says
				// and whether or not they are in.
				if ((t.title === "Stoke" || t.title === "Dampen") && state.progress[t.key] === undefined) return void burning.push(t);
				if (data !== "ok") return; // held, never pressed, until recipes and prices are both in
				if (!recipe) return skip("No recipe in the Ledger.");
				if (recipe.needsVerification) return skip("Ledger recipe not verified yet.");
				const steps = Arson.recipeSteps(recipe);
				if (steps.some((s) => s.item === null)) return skip("Unknown item in the recipe.");
				// Price decides only whether to start a target. One with items already in it (a count, its fuel placed with
				// Ignite live, or a lit fire with a count) is finished whatever prices say now, or those items are wasted.
				const n = state.progress[t.key];
				const started = t.title !== "Inquire" && (n > 0 || (t.title === "Ignite" && !t.disabled) || ((t.title === "Stoke" || t.title === "Dampen") && n !== undefined));
				const unpriced = !started && steps.find((s) => !Materials.byId.get(s.resourceId).priced);
				if (unpriced) return skip("No market price for " + unpriced.item);
				if (!started && ppn <= 0) return skip("Ledger says this loses money.");
				if (!started && ppn < PROFIT_FLOOR) return skip(`Under $5k per nerve (${usdK(ppn)})`);
				if (t.title === "Inquire") return act(2, ppn, { kind: "inquire", verb: "Inquire", title: "Inquire", nerve: 0 });
				// Out of an item holds back only the recipe step; the target can still be collected.
				if (state.outOf[t.key]) return skip("Out of " + state.outOf[t.key]);
				let done = state.progress[t.key] ?? 0;
				// The page beats the count: Ignite live means at least the ignite step; a lit fire (Stoke/Dampen) means ignition happened, never more.
				const ignite = steps.findIndex((s) => s.kind === "ignite");
				if (!t.disabled && t.title === "Ignite") done = Math.max(done, ignite);
				else if (!t.disabled && (t.title === "Stoke" || t.title === "Dampen")) done = Math.max(done, ignite + 1);
				const s = steps[done];
				if (!s) return void burning.push(t);
				const retry = state.failed[t.key] === done;
				act(s.park ? 3 : 1, ppn, {
					kind: s.kind, resourceId: s.resourceId, item: s.item, title: STEP_TITLE[s.kind], nerve: 5, step: done, retry,
					verb: (retry ? "Retry: " : "") + STEP_VERB[s.kind] + " " + s.item, sub: s.of > 1 ? `${s.n} of ${s.of}` : "",
				});
			});
			const live = rows.filter((r) => r.rank !== 3);
			// Array sort is stable, so ties keep row order.
			if (order === "stage") live.sort((a, b) => a.rank - b.rank);
			else if (order === "profit") live.sort((a, b) => b.ppn - a.ppn);
			return { queue: live.map((r) => r.action), parked: rows.filter((r) => r.rank === 3).map((r) => r.action), burning, left, data };
		},
	};
	// The crimes this script can drive; the panel uses the first whose detect() returns its page root.
	const CRIMES = [Arson];

	// ---- runner ----
	// Saved per target: progress = recipe steps done, failed = the step whose last try failed (it is retried).
	// The rest lives only in this page, so a reload starts them afresh: outOf (a member who restocks gets the target
	// back), stuck (left for the member after the page twice did not match, until its row shows something else), misses
	// (mismatches in a row per key and step), late (a timed-out press's snapshot, per key and step, looked at for a
	// minute), dirty (keys whose last write did not stick) and adopted (keys whose count came from another tab and that
	// this page has not written since: never deleted by the Inquire cleanup, as this page's row may be out of date).
	const outOf = {}, stuck = {}, misses = {}, late = {}, dirty = new Set(), adopted = new Set();
	const LATE_WATCH_MS = 60 * 1000; // a press Torn did not answer in time is still watched this long for its answer
	function readCounts() {
		let saved = null;
		try { saved = JSON.parse(storeGet(PROGRESS_STORAGE)); } catch (e) {}
		return { progress: { ...saved?.progress }, failed: { ...saved?.failed } };
	}
	// This page's copy is the one that counts: it changes before storage is written, so a write that
	// fails cannot make the next click repeat a step.
	let counts = null;
	function loadState() {
		counts = counts || readCounts();
		return { progress: counts.progress, failed: counts.failed, outOf, stuck };
	}
	// Writes this key's counts (and those of any key whose last write did not stick) on top of what is stored now, so
	// another tab's targets are kept, then reads it back to learn whether the write stuck.
	function saveCounts(key) {
		const stored = readCounts(), keys = new Set([key, ...dirty]);
		for (const k of keys) {
			for (const part of ["progress", "failed"]) {
				if (k in counts[part]) stored[part][k] = counts[part][k]; else delete stored[part][k];
			}
		}
		const json = JSON.stringify(stored);
		adopted.delete(key); // this page's own count from now on
		storeSet(PROGRESS_STORAGE, json);
		const kept = storeGet(PROGRESS_STORAGE) === json;
		for (const k of keys) { if (kept) dirty.delete(k); else dirty.add(k); }
	}
	// Takes the stored counts of one key (or all) into this page, since another tab may have moved a target on.
	// A dirty key keeps this page's counts: they are newer than storage. Returns whether anything changed.
	function adoptCounts(only) {
		const stored = readCounts(), st = loadState();
		let changed = false;
		for (const part of ["progress", "failed"]) {
			for (const k of new Set([...Object.keys(stored[part]), ...Object.keys(st[part])])) {
				if ((only !== undefined && k !== only) || dirty.has(k) || stored[part][k] === st[part][k]) continue;
				changed = true;
				adopted.add(k);
				delete late[k]; // a timed-out press's answer no longer fits the adopted count
				if (k in stored[part]) st[part][k] = stored[part][k]; else delete st[part][k];
			}
		}
		return changed;
	}
	// Counts Torn's answer to a: a success moves the target on, a fail marks the step for a retry (project lead's rule: always retried).
	function settle(a, result) {
		const st = loadState(), key = a.target.key;
		if (result === "success") {
			delete st.failed[key];
			delete stuck[key];
			// A collected key starts fresh, so a later target with the same building and scenario does too.
			if (a.kind === "collect") delete st.progress[key];
			else if (a.kind === "inquire") st.progress[key] = 0;
			else st.progress[key] = a.step + 1;
		} else st.failed[key] = a.step;
		saveCounts(key);
	}
	// Drops a target's counts and this page's notes on it (a late answer, out of an item, stuck, mismatches): it starts afresh.
	function forget(key) {
		const st = loadState();
		for (const notes of [st.progress, st.failed, late, outOf, stuck, misses]) delete notes[key];
		saveCounts(key);
	}
	// A target at Inquire has nothing in it. A count under its key was left by an earlier target that ended outside this
	// script (collected or abandoned by hand, failed, expired) and would make this one look started, past the $5k floor.
	function forgetInquired(targets) {
		if (Runner.busy) return; // a press still waiting writes its own count, as with Reset
		const st = loadState();
		for (const t of targets) {
			// Adopted from another tab: kept (the script's own Inquire writes 0 over a leftover anyway).
			if (t.title !== "Inquire" || t.disabled || !(t.key in st.progress || t.key in st.failed) || adopted.has(t.key)) continue;
			// A twin row (same building and scenario) past Inquire may own the count.
			if (targets.some((o) => o.key === t.key && o.title !== "Inquire")) continue;
			// Only a count unchanged since this page loaded or wrote it: one another tab wrote since is newer than
			// this page, whose row may be out of date. A dirty key's count is this page's own and newer than storage.
			const stored = readCounts();
			if (!dirty.has(t.key) && (stored.progress[t.key] !== st.progress[t.key] || stored.failed[t.key] !== st.failed[t.key])) continue;
			forget(t.key);
		}
	}
	// A stuck target comes back once its row shows something other than what it showed when it got stuck.
	function unstick(targets) {
		for (const key of Object.keys(stuck)) {
			const rows = targets.filter((t) => t.key === key);
			if (rows.length && !rows.some((t) => t.title + "|" + t.label === stuck[key].sig)) { delete stuck[key]; delete misses[key]; }
		}
	}
	function readLog() {
		try { const list = JSON.parse(storeGet(LOG_STORAGE)); return Array.isArray(list) ? list : []; } catch (e) { return []; }
	}
	// What Copy log copies: one JSON line per click record, after a line with how many Ledger entries this page dropped
	// (the count only, never the entries).
	const logText = () => [...(Recipes.dropped ? [{ recipesDropped: Recipes.dropped }] : []), ...readLog()].map((x) => JSON.stringify(x)).join("\n");

	// Checks fn every 50 ms until it returns something truthy or ms pass. It only waits; it never presses.
	function waitFor(fn, ms) {
		const end = monoNow() + ms;
		return new Promise((resolve) => {
			const tick = () => {
				const v = safe("wait", fn, null);
				if (v || monoNow() >= end) resolve(v || null); else setTimeout(tick, 50);
			};
			tick();
		});
	}

	// The crime whose page this is: the first in CRIMES whose detect() finds its root.
	const activeCrime = () => CRIMES.find((c) => c.detect()) || null;
	// The row that now carries this target, found by key each time, since Torn may rebuild rows.
	const findRow = (key) => activeCrime()?.readTargets(document).find((x) => x.key === key)?.row || null;
	// The row of the card the bar aimed at while it is still in the page with the same key (twin rows share a key),
	// else the first row with the key.
	const rowOf = (t) => { const now = t.el?.isConnected ? activeCrime()?.read(t.el) : null; return now?.key === t.key ? now.row : findRow(t.key); };
	const outcomes = (row) => qa(row, `${sel("outcomeWrapper")} .outcome-content`);
	const sig = (o) => (o ? o.className + "|" + o.textContent : "");
	const WIN = "crimes-outcome-success";
	// What a row shows before the press. Torn keeps only the last two outcomes, so a count alone can stay flat.
	const snapshot = (row) => {
		const list = outcomes(row), last = list[list.length - 1];
		return { row, nodes: new Set(list), count: list.length, last, newest: sig(last), label: q(row, ".commit-button")?.getAttribute("aria-label"), at: monoNow() };
	};
	// The result class (crimes-outcome-*) of the outcome Torn added after `before` was taken, or "" while there is none.
	// The same row that still holds one of its old outcome elements: its newest is the answer if it is an element the row
	// did not have, or its own newest changing in place; an older outcome redrawn is not. A new row, or one whose old
	// elements were all redrawn, re-draws old outcomes as new elements, so there only more outcomes, or a changed newest
	// with none dropped, counts. A removed newest is no answer.
	function answerIn(row, before) {
		const list = outcomes(row), newest = list[list.length - 1], changed = !!newest && sig(newest) !== before.newest;
		const same = row === before.row && (!before.count || list.some((o) => before.nodes.has(o)));
		const fresh = same ? (!before.nodes.has(newest) || (changed && newest === before.last)) && newest :
			(list.length > before.count || (changed && list.length >= before.count)) && newest;
		// Torn may draw an outcome before giving it its result class: until then there is no answer yet.
		return (fresh && [...fresh.classList].find((c) => c.startsWith("crimes-outcome-"))) || "";
	}
	// The whole body, not only .arson-root, so a root Torn swaps out mid-wait is still seen; class too, for a result class
	// given after the outcome is drawn.
	const WATCH = { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-label", "aria-disabled", "class"] };

	// Torn's answer to the press noted in late[key], if its row shows it now (the press's own wait had ended): "late" when
	// counted, "moved" when another tab moved the target on meanwhile (its count stands, this answer is dropped), else "".
	// It presses nothing, and drops the note either way, so an answer counts at most once.
	function takeLate(key, info) {
		const note = late[key], row = note && rowOf(note.a.target), outcome = row ? answerIn(row, note.before) : "";
		if (!outcome) return "";
		delete late[key];
		if (adoptCounts(key)) { info.ended = "late-moved"; return "moved"; }
		Object.assign(info, { ended: "late", outcome, ms: Math.round(monoNow() - note.before.at) });
		settle(note.a, outcome === WIN ? "success" : "fail");
		return "late";
	}
	// After a press Torn did not answer within the wait, its answer is looked for in the background, with no click.
	function watchLate(key) {
		const note = late[key];
		const stop = () => { watch.disconnect(); clearTimeout(limit); };
		const check = () => {
			if (late[key] !== note) return stop(); // a later press, Reset, the Inquire cleanup or another tab's count
			if (Runner.key === key) return; // a click on this target is under way: it takes the answer itself before pressing
			const info = {}, took = takeLate(key, info);
			if (!took) return;
			stop();
			Runner.record(note.a, took, info); // "late", or "moved" (ended "late-moved"): one record either way
		};
		const watch = new MutationObserver(() => safe("late", check));
		watch.observe(document.body, WATCH);
		const limit = setTimeout(stop, LATE_WATCH_MS);
	}

	// Torn's answer to a press: success, fail or noanswer, read from whichever row carries the target's key.
	// Re-checked after every change on the page; the timers only end the wait. Notes how it ended in info for the log.
	function awaitAnswer(a, before, info) {
		return new Promise((resolve) => {
			let done = false, grace = null;
			const finish = (v, ended, outcome) => {
				if (done) return;
				done = true;
				watch.disconnect(); clearTimeout(limit); clearTimeout(grace);
				Object.assign(info, { ended, outcome, ms: Math.round(monoNow() - before.at) });
				resolve(v);
			};
			const check = () => {
				const row = rowOf(a.target);
				// A collected target leaves the list; any other may only be re-rendering, so keep waiting.
				if (!row) { if (a.kind === "collect") finish("success", "row-gone"); return; }
				const outcome = answerIn(row, before);
				if (outcome) return finish(outcome === WIN ? "success" : "fail", "outcome", outcome);
				// Inquire and Collect may answer with only a new button: 1.5 s more for an outcome, then they count as
				// done. A recipe step waits for its outcome up to the limit, so a slow answer is still counted.
				if (!grace && (a.kind === "inquire" || a.kind === "collect") && q(row, ".commit-button")?.getAttribute("aria-label") !== before.label) {
					grace = setTimeout(() => finish("success", "label"), 1500);
				}
			};
			const watch = new MutationObserver(() => safe("answer", check));
			watch.observe(document.body, WATCH);
			const limit = setTimeout(() => finish("noanswer", "timeout"), 10000);
			safe("answer", check);
		});
	}
	// After counts from another tab are taken in: the same target's action now, if it still presses what the button
	// promised (same kind and item); otherwise null and nothing is pressed.
	function replan(a) {
		const crime = activeCrime(), p = crime && crime.planRows(crime.readTargets(document), loadState(), order());
		const all = p ? [...p.queue, ...p.parked] : [];
		const same = (x) => x.target.key === a.target.key;
		const now = all.find((x) => same(x) && x.target.el === a.target.el) || all.find(same); // the aimed card first (twin rows share a key)
		return now && now.kind === a.kind && now.item === a.item ? now : null;
	}

	// What the last-result line says after each result, and its colour (ok, warn, bad).
	const SAID = {
		success: ["ok", (a) => `Done: ${a.verb} · ${a.target.building}`],
		fail: ["warn", (a) => `Failed: ${a.verb} · ${a.target.building}. Click to retry`],
		busy: ["warn", () => "Still waiting for Torn's answer"],
		mismatch: ["warn", (a, i) => `Page changed — Torn shows '${i.label}'. Click again`],
		out: ["warn", (a) => `Out of ${a.item}: left for you`],
		noanswer: ["warn", () => "No answer from Torn, click again"],
		late: ["ok", (a, i) => i.outcome === WIN ? "Torn answered late — counted, no press" : "Torn answered late — failed, no press. Click to retry"],
		moved: ["warn", () => "Another tab moved this target on. Click again"],
		"other-tab": ["warn", () => "Another tab is pressing — click again"],
		skipped: ["warn", () => "Target gone, click again"],
		error: ["bad", () => "Something went wrong — see Copy log"],
	};

	// One press at a time across the member's tabs (Web Locks): a lock another tab holds is not waited for, the click
	// ends as "other-tab". TornPDA has no Web Locks and goes on without.
	const pressLock = (fn) => navigator.locks?.request ? navigator.locks.request("rr-crimes-press", { ifAvailable: true }, (lock) => (lock ? fn() : "other-tab")) : fn();

	const Runner = {
		busy: false, key: null,
		// One member click in, at most one game action out: the commit button is pressed once, and only
		// after the row shows exactly the verb and item the panel promised.
		async click(a) {
			if (this.busy) return this.record(a, "busy");
			this.busy = true;
			this.key = a.target.key;
			Panel.say("Working…");
			const info = {};
			let result;
			try {
				result = await pressLock(() => {
					// Another tab may have moved this target on: take its counts, and go ahead only if the press is still the promised one.
					const now = adoptCounts(a.target.key) ? replan(a) : a;
					if (!now) return "moved";
					a = now;
					return this.run(a, info);
				});
			} catch (e) { console.warn("[RR Crimes] click:", e); info.error = String(e?.message || e); result = "error"; }
			finally { this.busy = false; this.key = null; }
			return this.record(a, result, info);
		},
		record(a, result, info = {}) {
			// Only these fields reach the log (and Copy log): never the key or the session token.
			const list = readLog(), { error, seen, picker, outcome, ended, ms } = info;
			list.push({ at: new Date().toISOString(), key: a.target.key, verb: a.verb, result, error, seen, picker, outcome, ended, ms });
			storeSet(LOG_STORAGE, JSON.stringify(list.slice(-50)));
			const [tone, said] = SAID[result];
			Panel.say(said(a, info), result === "late" && outcome !== WIN ? "warn" : tone);
			return result === "success" || result === "fail" ? "pressed" : result;
		},
		async run(a, info) {
			const t = a.target, live = () => rowOf(t);
			if (!Gate.pass() || !live()) return "skipped";
			// A press that timed out on this step may have been answered since: count that answer and press nothing.
			// If another tab moved the target on meanwhile, nothing is pressed either: the planned action is out of date.
			if (late[t.key]?.step !== a.step) delete late[t.key];
			let took = takeLate(t.key, info);
			if (took) return took;
			// Notes what Torn shows; the second mismatch in a row on this key and step leaves the target to the member,
			// until its row shows something else (unstick).
			const miss = () => {
				const r = live(), b = r && q(r, ".commit-button"), title = text(b && q(b, sel("title"))), label = b?.getAttribute("aria-label") || "";
				info.label = label || "nothing";
				info.seen = `${title} / ${info.label}`;
				const m = misses[t.key];
				misses[t.key] = { step: a.step, n: m && m.step === a.step ? m.n + 1 : 1 };
				if (misses[t.key].n >= 2) stuck[t.key] = { why: `Page didn't match (Torn shows '${info.seen}')`, sig: title + "|" + label };
				return "mismatch";
			};
			// The pinned bar covers the top of the page: the row is brought into view clear of it.
			live().style.scrollMarginTop = (Panel.box?.offsetHeight || 0) + 8 + "px";
			live().scrollIntoView({ block: "center" });
			if (a.item && slotItem(live()) !== a.item) {
				q(live(), sel("itemButton"))?.click();
				const pick = await waitFor(() => qa(document, `${sel("itemCellWrap")} button`).find((b) => {
					const label = b.getAttribute("aria-label") || "";
					return label === a.item || label.startsWith(a.item + " ");
				}), 1500);
				info.picker = pick ? pick.getAttribute("aria-label") : "none";
				if (!pick) return miss();
				if (/\b0 owned/.test(info.picker)) { outOf[t.key] = a.item; return "out"; }
				if (pick.getAttribute("aria-disabled") === "true") return miss();
				pick.click(); // choosing an item is on-screen only, not a game action
			}
			const ready = (r) => {
				const b = r && q(r, ".commit-button");
				return !!b && text(q(b, sel("title"))) === a.title && b.getAttribute("aria-disabled") !== "true" && (!a.item || slotItem(r) === a.item);
			};
			const row = await waitFor(() => { const r = live(); return ready(r) && r; }, 1500);
			// Checked again with no wait before the press, so the press goes to exactly what was checked.
			if (!row || live() !== row || !ready(row)) return miss();
			// The late answer may have come while the item was being chosen: still no press.
			if ((took = takeLate(t.key, info))) return took;
			const before = snapshot(row);
			// This press replaces any earlier one on the key: its late answer and mismatch run are no longer looked for.
			delete late[t.key];
			delete misses[t.key];
			q(row, ".commit-button").click(); // the click's one game action
			const result = await awaitAnswer(a, before, info);
			if (result === "noanswer") {
				// Torn may still answer: watched in the background, and the next click on this step looks too (recipe steps only).
				if (a.step !== null) { late[t.key] = { step: a.step, before, a }; watchLate(t.key); }
				return result;
			}
			settle(a, result);
			return result;
		},
	};

	// ---- panel ----
	let booted = false; // set by Boot; until then (and in the node suite) the bar stays out of the page
	const CREST_FONT_URL = "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&display=swap";
	const ORDERS = [["stage", "Collect first"], ["profit", "Most profit first"], ["list", "Top to bottom"]];
	const order = () => { const o = storeGet(ORDER_STORAGE); return ORDERS.some(([v]) => v === o) ? o : "stage"; };
	const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
	// Crest display, as Attack Advisor draws it: the faction skull (64px webp) and the stroke icons the bar and sheet use.
	const SKULL = 'data:image/webp;base64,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';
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
		flame: '<path d="M12 3c.8 3 4.5 4.6 4.5 9a4.5 4.5 0 0 1-9 0c0-2.2 1.1-3.4 2.2-4.4 0 1.6 1 2.6 2.1 2.6 0-2.7-1-4.6.2-7.2z"/>',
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
		.rrc .rrc-eyebrow { font-size: 10.5px; font-weight: 600; letter-spacing: .02em; color: var(--rrc-accent-fg); }
		.rrc .rrc-name { font-size: 15px; font-weight: 800; color: var(--rrc-text); }

		.rrc .rrc-readouts { grid-area: readouts; align-self: stretch; display: flex; min-width: 0; margin: 0; padding: 0; border-right: 1px solid var(--rrc-line); }
		.rrc .rrc-cell { display: flex; flex-direction: column; justify-content: center; min-width: 0; padding: 0 12px; border-left: 1px solid var(--rrc-line); }
		.rrc .rrc-label { margin: 0; font-size: 10.5px; font-weight: 400; line-height: 1.3; color: var(--rrc-muted); white-space: nowrap; }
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
		.rrc .rrc-trigger__over { font-size: 10.5px; color: var(--rrc-muted); white-space: nowrap; }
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
		.rrc .rrc-pop__sub { font-size: 10.5px; line-height: 1.25; color: var(--rrc-muted); white-space: nowrap; }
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
		.rrc .rrc-age { font-size: 10.5px; white-space: nowrap; }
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
		[data-txm-warn]::after, [data-txm-disarm]::before { position: absolute; right: 5px; bottom: 26px; z-index: 6; pointer-events: none; display: block; margin: 0; padding: 2px 6px; border: 1px solid currentColor; border-radius: 3px; background: var(--rrc-surface); box-shadow: 0 1px 2px rgba(0, 0, 0, .25); font-family: var(--rrc-font); font-size: 10.5px; font-style: normal; font-weight: 700; line-height: 14px; letter-spacing: normal; text-transform: none; white-space: nowrap; }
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
		.rrc .rrc-panel__eyebrow { font-size: 10.5px; font-weight: 600; letter-spacing: .02em; color: var(--rrc-accent-fg); }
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
		.rrc .rrc-switch[aria-checked="true"] { background: var(--rrc-primary); }
		.rrc .rrc-switch[aria-checked="true"] > span { transform: translateX(14px); background: #ffffff; }
		.rrc .rrc-panel__version { display: flex; align-items: center; justify-content: space-between; gap: 12px; font-size: 12px; font-weight: 600; color: var(--rrc-muted); }
		.rrc .rrc-chip { flex: none; padding: 0 4px; border: 1px solid color-mix(in srgb, var(--rrc-accent) 55%, transparent); border-radius: 3px; color: var(--rrc-accent-fg); font-size: 10.5px; font-weight: 600; line-height: 18px; font-variant-numeric: tabular-nums; white-space: nowrap; }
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
	// RR Crimes' own parts, on the same tokens: the sticky host, the Order picker (a native select dressed as Crest's
	// trigger), the main button, the band's lists and the aim outline on Torn's card.
	const BAR_CSS = `
		.rrc-host { position: sticky; top: 0; z-index: 60; margin: 0 0 8px; }
		.rrc .rrc-target { max-width: 280px; }
		.rrc .rrc-target .rrc-sub { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
		.rrc .rrc-order { min-width: 0; margin: 0 -18px 0 0; padding: 0 18px 0 0; border: 0; background: transparent; color: inherit; font: inherit; font-size: 12.5px; font-weight: 700; line-height: 1.25; appearance: none; cursor: pointer; }
		.rrc .rrc-pick .rrc-trigger__text { flex: 1 1 auto; }
		.rrc .rrc-pick .rrc-trigger__chev { pointer-events: none; }
		.rrc .rrc-go { flex: 0 1 auto; justify-content: flex-start; gap: 10px; height: 44px; min-width: 260px; padding: 0 16px; font-size: 15px; font-weight: 800; }
		.rrc .rrc-go > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; line-height: 1.3; }
		.rrc .rrc-go__verb { flex: 0 1 auto; }
		.rrc .rrc-go__meta { flex: 0 3 auto; margin-left: auto; font-size: 11px; font-weight: 600; opacity: .85; }
		.rrc .rrc-mini { height: 22px; padding: 0 8px; font-size: 11px; }
		.rrc .rrc-btn--ghost:disabled { opacity: .5; }
		.rrc .rrc-leftfor { display: grid; gap: 2px; max-height: 30vh; overflow-y: auto; font-size: 11.5px; color: var(--rrc-muted); }
		.rrc .rrc-leftfor li { display: flex; align-items: center; gap: 8px; }
		.rrc .rrc-leftfor b { font-weight: 700; color: var(--rrc-text); }
		.rrc .rrc-last { min-height: 1.35em; font-size: 12px; font-weight: 700; color: var(--rrc-text); } /* room kept while empty: the first click does not move the list */
		.rrc .rrc-last.rrc-ok { color: var(--rrc-ok); }
		.rrc .rrc-last.rrc-warn { color: var(--rrc-close); }
		.rrc .rrc-last.rrc-bad { color: var(--rrc-below); }
		.rrc .rrc-logtext { display: block; width: 100%; min-height: 120px; margin: 0; padding: 8px; border: 1px solid var(--rrc-line); border-radius: 4px; background: var(--rrc-sunken); color: var(--rrc-text); font: 11px/1.4 ui-monospace, Consolas, monospace; resize: vertical; -webkit-user-select: text; user-select: text; }
		/* Phone: the main button gets the whole first control row; Order and the gear share the second. */
		@container rrc (max-width: 640px) {
			.rrc .rrc-target { display: none; }
			.rrc .rrc-controls { grid-template-columns: minmax(0, 1fr) auto; }
			.rrc .rrc-go { grid-column: 1 / -1; order: -1; min-width: 0; }
		}
		.rrc-aim { outline: 3px solid #C9A95C !important; outline-offset: -3px; }
	`;
	const BRAND = `<div class="rrc-brand">${skull(30)}<span class="rrc-title"><span class="rrc-eyebrow">Ruthless Reborn</span><span class="rrc-name">Crimes · Arson</span></span></div>`;
	const GEAR = `<button type="button" class="rrc-btn rrc-btn--icon rrc-settings rrc-gear" aria-label="Open settings">${icon("settings", 16)}</button>`;
	const GATE_ICON = { nokey: "key", denied: "lock", verifying: "timer", unavailable: "warn" };

	const Panel = {
		box: null, sheet: null, plan: null, aim: null, html: "", last: "", tone: "", note: "", open: false,
		refresh() { if (booted) safe("panel", () => this.draw()); },
		draw() {
			let crime = null, root = null;
			for (const c of CRIMES) if ((root = c.detect())) { crime = c; break; }
			if (crime) wantData();
			const pass = !!crime && Gate.pass();
			const targets = crime ? crime.readTargets(root) : [];
			// Kept tidy whenever the crime page is up, signed in or not.
			if (crime) { forgetInquired(targets); unstick(targets); }
			const plan = pass ? crime.planRows(targets, loadState(), order()) : null;
			const a = plan?.queue[0] || null;
			if (!crime) {
				this.box?.remove();
				Object.assign(this, { plan: null, box: null, html: "" });
			} else {
				const box = this.mount(root);
				const html = pass ? this.body(a, plan) : this.gated();
				// Taken only with the HTML built from it, so a throw while building leaves the button and what it presses as they were.
				this.plan = plan;
				if (html !== this.html) { // unchanged: leave the DOM alone
					const focused = document.activeElement?.matches?.("#rrc-bar .rrc-go");
					box.innerHTML = this.html = html;
					if (focused) q(box, ".rrc-go")?.focus(); // keyboard users keep their place on the button they press over and over
				}
			}
			this.setAim(a?.target.el || null); // on the card: the row's own children would paint over its outline
			this.drawSheet(a);
		},
		setAim(card) {
			if (card === this.aim && (!card || card.classList.contains("rrc-aim"))) return;
			this.aim?.classList.remove("rrc-aim");
			card?.classList.add("rrc-aim");
			this.aim = card;
		},
		say(text, tone = "") { Object.assign(this, { last: text, tone }); this.refresh(); },
		mount(root) {
			if (!document.getElementById("rrc-style")) {
				const style = el("style");
				style.id = "rrc-style";
				style.textContent = CREST_CSS + BAR_CSS;
				document.head.appendChild(style);
				const font = el("link");
				Object.assign(font, { id: "rrc-font", rel: "stylesheet", href: CREST_FONT_URL });
				document.head.appendChild(font);
			}
			if (!this.box?.isConnected) {
				const box = el("div", "rrc-host rrc");
				box.id = "rrc-bar";
				box.addEventListener("click", (e) => this.onClick(e));
				// Some TornPDA webviews drop the click: the gear opens on mousedown too (a second open only focuses the key field).
				box.addEventListener("mousedown", (e) => { if (e.target.closest?.(".rrc-gear")) { e.preventDefault(); safe("settings", () => this.openSettings()); } });
				box.addEventListener("change", (e) => {
					if (!e.target.matches(".rrc-order")) return;
					storeSet(ORDER_STORAGE, e.target.value);
					this.refresh();
				});
				box.addEventListener("keydown", (e) => {
					if (e.repeat && e.target.matches(".rrc-go, .rrc-park")) e.preventDefault(); // a held key repeats clicks: never more than one action per press
				});
				Object.assign(this, { box, html: "" });
			}
			if (this.box.nextElementSibling !== root) root.before(this.box); // right above the list, also after Torn redraws it
			return this.box;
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
		// Signed out: brand, gear and one line; no main button.
		gated() {
			const [state, text] = this.access();
			return `<section class="rrc-bar rrc-bar--gated" aria-label="RR Crimes" data-access="${state}">${BRAND}<div class="rrc-controls">${GEAR}</div>` +
				`<div class="rrc-band"><p class="rrc-gate" role="status"><span class="rrc-gate__icon">${icon(GATE_ICON[state], 16)}</span><span>${esc(text)}</span></p></div></section>`;
		},
		// Signed in (layout A): brand, readouts (Target, Step, Profit, Ready), controls (Order, the main button, the gear)
		// and the band (Next, Burning, parked steps, Left for you, the last result). Reads state only, so the node suite calls it.
		body(a, p = this.plan) {
			const st = loadState(), o = order();
			const recipe = a && Recipes.byName.get(a.target.scenario.toLowerCase());
			const all = recipe && p.data === "ok" ? Arson.recipeSteps(recipe) : [];
			const steps = all.some((s) => s.item === null) ? [] : all; // an item the server's list lacks: no half-named steps
			const total = steps.length + 1; // the recipe's steps, then Collect
			const at = !a ? 0 : a.kind === "collect" ? total : a.kind === "inquire" ? 0 : a.step + 1;
			const ppn = recipe && p.data === "ok" ? Arson.profitPerNerve(recipe) : null;
			const cell = (label, value, sub = "", cls = "", title = "") => `<div class="rrc-cell${cls}"${title ? ` title="${esc(title)}"` : ""}><dt class="rrc-label">${label}</dt>` +
				`<dd class="rrc-value"><b>${esc(value)}</b><span class="rrc-sub">${esc(sub)}</span></dd></div>`;
			const readouts = `<dl class="rrc-readouts">${
				cell("Target", a ? a.target.building : "—", a ? a.target.scenario : "", " rrc-target", a ? `${a.target.building} · ${a.target.scenario}` : "")}${
				cell("Step", a && steps.length ? `${at} of ${total}` : "—", a ? a.kind : "")}${
				cell("Profit", ppn === null ? "—" : usdK(ppn), ppn === null ? "" : "per nerve")}${
				cell("Ready", String(p.queue.length), p.queue.length === 1 ? "target" : "targets")}</dl>`;
			const picker = `<label class="rrc-pick rrc-trigger"><span class="rrc-trigger__text"><span class="rrc-trigger__over">Order</span><select class="rrc-order">${
				ORDERS.map(([v, label]) => `<option value="${v}"${v === o ? " selected" : ""}>${label}</option>`).join("")}</select></span>${icon("chevron", 14, "rrc-trigger__chev")}</label>`;
			const go = a ? `<button type="button" class="rrc-btn rrc-btn--primary rrc-go">${icon("flame", 16)}<span class="rrc-go__verb">${esc(a.verb)}</span>` +
				`<span class="rrc-go__meta">${esc([a.target.building, a.sub, a.nerve + " nerve"].filter(Boolean).join(" · "))}</span></button>` :
				`<button type="button" class="rrc-btn rrc-btn--primary rrc-go" disabled>${icon("timer", 16)}<span class="rrc-go__verb">Waiting</span><span class="rrc-go__meta">Nothing to click right now</span></button>`;
			const reset = (t, more = "") => `<button type="button" class="rrc-btn rrc-btn--ghost rrc-mini rrc-reset" data-key="${esc(t.key)}" data-name="${esc(t.building)}"${more} aria-label="Reset ${esc(t.building)}">Reset</button>`;
			const resetIfCounted = (t) => (t.key in st.progress || t.key in st.failed ? reset(t) : "");
			const li = (name, html, cls = "") => `<li class="rrc-adv${cls}">${icon(name, 12, "rrc-adv__icon")}${html}</li>`;
			const items = [];
			// Recipes or prices not in: nothing is queued but Collect, and the band says which is missing.
			if (p.data !== "ok") {
				const [what, state] = p.data === "no-recipes" ? ["Recipes", Recipes.state] : ["Prices", Materials.state];
				items.push(state === "loading" ? li("timer", `<span>Loading ${what.toLowerCase()}…</span>`) : `<li class="rrc-notice">${icon("warn", 12)}<span>${what} unavailable — retrying</span></li>`);
			}
			const next = p.queue[1];
			if (next) items.push(li("check", `<span>Next: ${esc(next.verb)} · ${esc(next.target.building)}</span>`));
			if (p.burning.length) items.push(li("timer", `<span>Burning:</span>${p.burning.map((t) => `<span>${esc(t.building)}</span>${resetIfCounted(t)}`).join("<span>·</span>")}`, " rrc-burning"));
			p.parked.forEach((x, i) => {
				const when = x.kind === "dampen" ? "Dampen when you choose" : "Stoke " + (Recipes.byName.get(x.target.scenario.toLowerCase())?.actions.stokeTime || "later");
				items.push(li("flame", `<span>${esc(when)}: ${esc(x.target.building)} · ${esc(x.item)}${x.sub ? ` (${esc(x.sub)})` : ""}</span>` +
					`<button type="button" class="rrc-btn rrc-btn--ghost rrc-mini rrc-park" data-i="${i}">${x.kind === "dampen" ? "Dampen now" : "Stoke now"}</button>${resetIfCounted(x.target)}`));
			});
			if (p.left.length) items.push(li("info", `<span>Left for you: ${p.left.length}</span><button type="button" class="rrc-btn rrc-btn--ghost rrc-mini rrc-toggle" aria-expanded="${this.open}">${this.open ? "Hide" : "Show"}</button>`));
			const left = `<ul class="rrc-leftfor"${this.open ? "" : " hidden"}>${p.left.map((x) => `<li><span><b>${esc(x.target.building)}</b> · ${esc(x.target.scenario)}: ${esc(x.why)}</span>${
				x.target.key in stuck ? reset(x.target, ' data-stuck="1"') : ""}</li>`).join("")}</ul>`;
			return `<section class="rrc-bar" aria-label="RR Crimes" data-readouts="some">${BRAND}${readouts}<div class="rrc-controls">${picker}${go}${GEAR}</div>` +
				`<div class="rrc-band"><div class="rrc-row"><ul class="rrc-advice-list"${items.length ? "" : " hidden"}>${items.join("")}</ul></div>${left}` +
				`<p class="rrc-last${this.tone ? " rrc-" + this.tone : ""}" role="status">${esc(this.last)}</p></div></section>`;
		},
		// The gear's sheet (Attack Advisor's settings panel): the key and Save, the sign-in status, Copy log, Reset aimed
		// target and the version. Opening it again only puts the cursor back in the key field.
		openSettings() {
			if (this.sheet?.isConnected) return q(this.sheet, ".rrc-key__input").focus();
			const sheet = el("div", "rrc rrc-overlay", `<section class="rrc-panel" role="dialog" aria-modal="true" aria-labelledby="rrc-settings-title">` +
				`<header class="rrc-panel__head"><div class="rrc-panel__crest">${skull(32)}<span class="rrc-panel__titles"><span class="rrc-panel__eyebrow">Ruthless Reborn</span>` +
				`<h2 class="rrc-panel__title" id="rrc-settings-title">RR Crimes settings</h2></span></div><button type="button" class="rrc-btn rrc-btn--icon rrc-close" aria-label="Close settings">${icon("close", 16)}</button></header>` +
				`<div class="rrc-panel__body"><section class="rrc-panel__section"><h3 class="rrc-panel__heading">Access</h3><div class="rrc-key">` +
				`<p class="rrc-key__status" id="rrc-key-status" role="status"></p><label class="rrc-key__label" for="rrc-key">Torn API key</label>` +
				`<input type="password" class="rrc-key__input" id="rrc-key" placeholder="Public Access key" autocomplete="off" spellcheck="false" aria-describedby="rrc-key-status">` +
				`<div class="rrc-key__actions"><button type="button" class="rrc-btn rrc-btn--primary rrc-save">${icon("check", 14)}Save key</button></div></div></section>` +
				`<section class="rrc-panel__section"><h3 class="rrc-panel__heading">This page</h3><div class="rrc-key__actions">` +
				`<button type="button" class="rrc-btn rrc-btn--ghost rrc-copy">Copy log</button><button type="button" class="rrc-btn rrc-btn--ghost rrc-reset">Reset aimed target</button></div>` +
				`<p class="rrc-last" role="status"></p><textarea class="rrc-logtext" readonly hidden aria-label="RR Crimes log" spellcheck="false"></textarea></section>` +
				`<p class="rrc-panel__section rrc-panel__version"><span>RR Crimes</span><span class="rrc-chip">v${VERSION}</span></p></div></section>`);
			sheet.id = "rrc-settings";
			// Closes only when the click began on the backdrop: a text-selection drag out of the key field must not close it.
			let down = false;
			sheet.addEventListener("mousedown", (e) => { down = e.target === sheet; });
			sheet.addEventListener("click", (e) => { if (e.target === sheet) { if (down) this.closeSettings(); } else this.onClick(e); });
			sheet.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches(".rrc-key__input")) void this.save(); });
			document.addEventListener("keydown", this.onEsc);
			document.body.appendChild(sheet);
			this.sheet = sheet;
			this.drawSheet(this.plan?.queue[0] || null);
			q(sheet, ".rrc-key__input").focus();
		},
		onEsc: (e) => { if (e.key === "Escape") Panel.closeSettings(); },
		closeSettings() {
			this.sheet?.remove();
			this.sheet = null;
			document.removeEventListener("keydown", this.onEsc);
			if (this.box) q(this.box, ".rrc-gear")?.focus();
		},
		// Keeps an open sheet's status, its Reset (the aimed target while it is on a recipe step) and its copy of the last
		// result (the sheet covers the bar's on a phone) up to date.
		drawSheet(a) {
			if (!this.sheet?.isConnected) return;
			const [state, text] = this.access(), status = q(this.sheet, ".rrc-key__status"), reset = q(this.sheet, ".rrc-reset");
			const last = q(this.sheet, ".rrc-last"), tone = "rrc-last" + (this.tone ? " rrc-" + this.tone : "");
			if (last.textContent !== this.last) last.textContent = this.last;
			if (last.className !== tone) last.className = tone;
			const say = this.note || (state === "nokey" ? "No API key set. Ruthless Reborn members only: paste your Torn API key (Public Access)." : text);
			if (status.textContent !== say) status.textContent = say;
			status.dataset.state = this.note ? (/^(Could not|Keys are)/.test(this.note) ? "bad" : "wait") : { ok: "ok", denied: "bad", unavailable: "bad", verifying: "wait" }[state] || "";
			const t = a && a.kind !== "collect" && a.kind !== "inquire" ? a.target : null;
			Object.assign(reset.dataset, { key: t?.key || "", name: t?.building || "" });
			reset.disabled = !t;
			reset.title = t ? `${t.building} starts its recipe again` : "Nothing aimed at a recipe step";
		},
		async save() {
			const value = (this.sheet && q(this.sheet, ".rrc-key__input"))?.value.trim() || "";
			if (!validApiKey(value)) { this.note = "Keys are 16 or 50 letters and numbers."; return this.refresh(); }
			this.note = "Saving…";
			this.refresh();
			try { await applyApiKey(value); this.note = ""; } catch (e) {
				const m = String(e?.message);
				this.note = "Could not save the key: " + (/^Invalid/.test(m) ? "it is not a valid Torn API key." : /in progress/.test(m) ? "a key change is already in progress." :
					/verified/.test(m) ? "the save could not be verified." : "protected storage unavailable.");
			}
			this.refresh();
		},
		onClick(e) {
			const b = e.target.closest?.("button");
			if (!b || !e.isTrusted) return; // only a member's own click acts; no other script can drive the bar
			const p = this.plan;
			// Left for you closes first: the click's own redraw shrinks the bar before the runner brings the row into view under it.
			if (b.matches(".rrc-go")) { if (p?.queue[0]) { this.open = false; void Runner.click(p.queue[0]); } }
			else if (b.matches(".rrc-park")) { const a = p?.parked[Number(b.dataset.i)]; if (a) { this.open = false; void Runner.click(a); } }
			else if (b.matches(".rrc-reset")) {
				const key = b.dataset.key;
				if (!key || Runner.busy) return; // a press still waiting would write its own count over the reset
				// A stuck target retries its current step: only the mismatch notes go, its count stays.
				if (b.dataset.stuck) { delete stuck[key]; delete misses[key]; return this.say(`Reset: ${b.dataset.name} tries its step again`); }
				forget(key); // an old press's answer must not count for the restarted recipe
				this.say(`Reset: ${b.dataset.name} starts its recipe again`);
			} else if (b.matches(".rrc-copy")) {
				const lines = logText(), shown = q(this.sheet, ".rrc-logtext");
				Promise.resolve().then(() => navigator.clipboard.writeText(lines)).then(() => this.say("Log copied", "ok"), () => {
					// No clipboard (some TornPDA webviews): the log is shown in the sheet, selected, to copy by hand.
					if (shown.isConnected) { Object.assign(shown, { value: lines, hidden: false }); shown.focus(); shown.select(); }
					this.say("Copy failed — select and copy the log below", "warn");
				});
			} else if (b.matches(".rrc-save")) void this.save();
			else if (b.matches(".rrc-toggle")) { this.open = !this.open; this.refresh(); }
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
			let timer = null;
			const later = () => { if (!timer) timer = setTimeout(() => { timer = null; Panel.refresh(); }, 150); };
			// Torn re-renders the list as it answers and the bar follows; the bar's and its settings sheet's own changes
			// are ignored so it never feeds itself. The timer only redraws the bar.
			new MutationObserver((records) => { if (records.some((r) => !Panel.box?.contains(r.target) && !Panel.sheet?.contains(r.target))) later(); })
				.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-label", "aria-disabled"] });
			// Back on this tab: another tab may have moved targets on meanwhile.
			document.addEventListener("visibilitychange", () => safe("visible", () => { if (document.visibilityState === "visible") { adoptCounts(); Panel.refresh(); } }));
			Panel.refresh();
			void loadApiKey().catch(() => {}).then(() => { apiKeyLoaded = true; Panel.refresh(); return Gate.refresh(); });
		};
		// The script runs at document-start, before the page has a <body>: the bar starts once the page is parsed.
		if (document.readyState !== "loading") start();
		else document.addEventListener("DOMContentLoaded", () => safe("boot", start), { once: true });
	});
})();
