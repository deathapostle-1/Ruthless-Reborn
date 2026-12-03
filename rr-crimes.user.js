// ==UserScript==
// @name         RR Crimes
// @namespace    txm.private.rr-crimes
// @version      1.0.0
// @author       TXM [1712536]
// @description  One-button crime helper for Ruthless Reborn: Arson first
// @updateURL    https://raw.githubusercontent.com/deathapostle-1/Ruthless-Reborn/main/rr-crimes.user.js
// @downloadURL  https://raw.githubusercontent.com/deathapostle-1/Ruthless-Reborn/main/rr-crimes.user.js
// @match        https://www.torn.com/page.php?sid=crimes*
// @noframes
// @run-at       document-idle
// @grant        GM.xmlHttpRequest
// @grant        GM_xmlhttpRequest
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @connect      rr-script-auth.deathapostle1.workers.dev
// @connect      balaclava.app
// ==/UserScript==

(function() {
	"use strict";

	const VERSION = "1.0.0";
	const AUTH_API = "https://rr-script-auth.deathapostle1.workers.dev";
	const RECIPES_URL = "https://balaclava.app/arsonists-ledger/scenarios.json";
	const RECIPES_MAX_AGE_MS = 24 * 60 * 60 * 1000; // recipes are fetched at most once a day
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
	const RECIPES_STORAGE = "rr_crimes_recipes_v1";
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

	// The panel follows the gate: sign-in prompt, button off until the session is OK.
	function onGateChange() { Panel.refresh(); }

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

	// ---- recipes ----
	// Recipe data from Torn Arsonist's Ledger by Yukio [906148], MIT licence.
	// Copied from Ledger 1.2.19 (scenarios version d447cbe1eb87); refreshed daily from the Ledger's public file.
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
	const SCENARIOS_VERSION = "d447cbe1eb87";
  var RESOURCE = {
    // Liquids
    GASOLINE: "gasoline",
    DIESEL: "diesel",
    KEROSENE: "kerosene",
    // Solids
    MAGNESIUM: "magnesium",
    THERMITE: "thermite",
    POTASSIUM_NITRATE: "potassium_nitrate",
    // Gases
    OXYGEN: "oxygen",
    METHANE: "methane",
    HYDROGEN: "hydrogen",
    // Igniters
    LIGHTER: "lighter",
    MOLOTOV: "molotov",
    FLAMETHROWER: "flamethrower",
    // Dampeners
    BLANKET: "blanket",
    SAND: "sand",
    FIRE_EXTINGUISHER: "fire_extinguisher",
    // Evidence
    AMMONIA: "ammonia",
    CANNABIS: "cannabis",
    COMPASS: "compass",
    DIAMOND_RING: "diamond_ring",
    ELEPHANT_STATUE: "elephant_statue",
    FAMILY_PHOTO: "family_photo",
    GLITTER_BOMB: "glitter_bomb",
    GOLD_TOOTH: "gold_tooth",
    GRENADE: "grenade",
    HARD_DRIVE: "hard_drive",
    JADE_BUDDHA: "jade_buddha",
    KABUKI_MASK: "kabuki_mask",
    LIPSTICK: "lipstick",
    MAYAN_STATUE: "mayan_statue",
    OPIUM: "opium",
    PCP: "pcp",
    PELE_CHARM: "pele_charm",
    RAW_IVORY: "raw_ivory",
    STAPLER: "stapler",
    STICK_GRENADE: "stick_grenade",
    SUMO_DOLL: "sumo_doll",
    SYRINGE: "syringe",
    TOOTHBRUSH: "toothbrush"
  };
  var CATALOG = {
    // Liquids
    [RESOURCE.GASOLINE]: { id: RESOURCE.GASOLINE, name: "Gasoline", kind: "fuel", category: "liquid", isTool: false, defaultPrice: 492, tornId: 172 },
    [RESOURCE.DIESEL]: { id: RESOURCE.DIESEL, name: "Diesel", kind: "fuel", category: "liquid", isTool: false, defaultPrice: 4951, tornId: 1458 },
    [RESOURCE.KEROSENE]: { id: RESOURCE.KEROSENE, name: "Kerosene", kind: "fuel", category: "liquid", isTool: false, defaultPrice: 21598, tornId: 1457 },
    // Solids
    [RESOURCE.MAGNESIUM]: { id: RESOURCE.MAGNESIUM, name: "Magnesium Shavings", kind: "fuel", category: "solid", isTool: false, defaultPrice: 64401, tornId: 1462 },
    [RESOURCE.THERMITE]: { id: RESOURCE.THERMITE, name: "Thermite", kind: "fuel", category: "solid", isTool: false, defaultPrice: 104139, tornId: 1461 },
    [RESOURCE.POTASSIUM_NITRATE]: { id: RESOURCE.POTASSIUM_NITRATE, name: "Potassium Nitrate", kind: "fuel", category: "solid", isTool: false, defaultPrice: 53308, tornId: 1264 },
    // Gases
    [RESOURCE.OXYGEN]: { id: RESOURCE.OXYGEN, name: "Oxygen Tank", kind: "fuel", category: "gaseous", isTool: false, defaultPrice: 30111, tornId: 1219 },
    [RESOURCE.METHANE]: { id: RESOURCE.METHANE, name: "Methane Tank", kind: "fuel", category: "gaseous", isTool: false, defaultPrice: 22100, tornId: 1460 },
    [RESOURCE.HYDROGEN]: { id: RESOURCE.HYDROGEN, name: "Hydrogen Tank", kind: "fuel", category: "gaseous", isTool: false, defaultPrice: 22088, tornId: 1459 },
    // Igniters
    [RESOURCE.LIGHTER]: { id: RESOURCE.LIGHTER, name: "Windproof Lighter", kind: "tool", category: "igniter", isTool: true, defaultPrice: 2634, tornId: 544 },
    [RESOURCE.MOLOTOV]: { id: RESOURCE.MOLOTOV, name: "Molotov Cocktail", kind: "tool", category: "igniter", isTool: false, defaultPrice: 77824, tornId: 742 },
    [RESOURCE.FLAMETHROWER]: { id: RESOURCE.FLAMETHROWER, name: "Flamethrower", kind: "tool", category: "igniter", isTool: true, defaultPrice: 2530546, tornId: 255 },
    // Dampeners
    [RESOURCE.BLANKET]: { id: RESOURCE.BLANKET, name: "Blanket", kind: "tool", category: "dampener", isTool: true, defaultPrice: 6675, tornId: 1235 },
    [RESOURCE.SAND]: { id: RESOURCE.SAND, name: "Sand", kind: "tool", category: "dampener", isTool: false, defaultPrice: 24374, tornId: 833 },
    [RESOURCE.FIRE_EXTINGUISHER]: { id: RESOURCE.FIRE_EXTINGUISHER, name: "Fire Extinguisher", kind: "tool", category: "dampener", isTool: false, defaultPrice: 90897, tornId: 1463 },
    // Evidence
    [RESOURCE.AMMONIA]: { id: RESOURCE.AMMONIA, name: "Ammonia", kind: "evidence", category: "misc", isTool: false, defaultPrice: 2329, tornId: 1248 },
    [RESOURCE.CANNABIS]: { id: RESOURCE.CANNABIS, name: "Cannabis", kind: "evidence", category: "misc", isTool: false, defaultPrice: 6214, tornId: 196 },
    [RESOURCE.COMPASS]: { id: RESOURCE.COMPASS, name: "Compass", kind: "evidence", category: "misc", isTool: false, defaultPrice: 14007, tornId: 407 },
    [RESOURCE.DIAMOND_RING]: { id: RESOURCE.DIAMOND_RING, name: "Diamond Ring", kind: "evidence", category: "misc", isTool: false, defaultPrice: 2648, tornId: 54 },
    [RESOURCE.ELEPHANT_STATUE]: { id: RESOURCE.ELEPHANT_STATUE, name: "Elephant Statue", kind: "evidence", category: "misc", isTool: false, defaultPrice: 3998, tornId: 280 },
    [RESOURCE.FAMILY_PHOTO]: { id: RESOURCE.FAMILY_PHOTO, name: "Family Photo", kind: "evidence", category: "misc", isTool: false, defaultPrice: 579, tornId: 1089 },
    [RESOURCE.GLITTER_BOMB]: { id: RESOURCE.GLITTER_BOMB, name: "Glitter Bomb", kind: "evidence", category: "misc", isTool: false, defaultPrice: 463935, tornId: 1294 },
    [RESOURCE.GOLD_TOOTH]: { id: RESOURCE.GOLD_TOOTH, name: "Gold Tooth", kind: "evidence", category: "misc", isTool: false, defaultPrice: 13721, tornId: 1282 },
    [RESOURCE.GRENADE]: { id: RESOURCE.GRENADE, name: "Grenade", kind: "evidence", category: "misc", isTool: false, defaultPrice: 6977, tornId: 220 },
    [RESOURCE.HARD_DRIVE]: { id: RESOURCE.HARD_DRIVE, name: "Hard Drive", kind: "evidence", category: "misc", isTool: false, defaultPrice: 307, tornId: 45 },
    [RESOURCE.JADE_BUDDHA]: { id: RESOURCE.JADE_BUDDHA, name: "Jade Buddha", kind: "evidence", category: "misc", isTool: false, defaultPrice: 10970, tornId: 275 },
    [RESOURCE.KABUKI_MASK]: { id: RESOURCE.KABUKI_MASK, name: "Kabuki Mask", kind: "evidence", category: "misc", isTool: false, defaultPrice: 30747, tornId: 278 },
    [RESOURCE.LIPSTICK]: { id: RESOURCE.LIPSTICK, name: "Lipstick", kind: "evidence", category: "misc", isTool: false, defaultPrice: 205, tornId: 1085 },
    [RESOURCE.MAYAN_STATUE]: { id: RESOURCE.MAYAN_STATUE, name: "Mayan Statue", kind: "evidence", category: "misc", isTool: false, defaultPrice: 2767, tornId: 259 },
    [RESOURCE.OPIUM]: { id: RESOURCE.OPIUM, name: "Opium", kind: "evidence", category: "misc", isTool: false, defaultPrice: 24362, tornId: 200 },
    [RESOURCE.PCP]: { id: RESOURCE.PCP, name: "PCP", kind: "evidence", category: "misc", isTool: false, defaultPrice: 2804, tornId: 201 },
    [RESOURCE.PELE_CHARM]: { id: RESOURCE.PELE_CHARM, name: "Pele Charm", kind: "evidence", category: "misc", isTool: false, defaultPrice: 2970, tornId: 265 },
    [RESOURCE.RAW_IVORY]: { id: RESOURCE.RAW_IVORY, name: "Raw Ivory", kind: "evidence", category: "misc", isTool: false, defaultPrice: 70217, tornId: 358 },
    [RESOURCE.STAPLER]: { id: RESOURCE.STAPLER, name: "Stapler", kind: "evidence", category: "misc", isTool: false, defaultPrice: 7082, tornId: 1286 },
    [RESOURCE.STICK_GRENADE]: { id: RESOURCE.STICK_GRENADE, name: "Stick Grenade", kind: "evidence", category: "misc", isTool: false, defaultPrice: 14024, tornId: 221 },
    [RESOURCE.SUMO_DOLL]: { id: RESOURCE.SUMO_DOLL, name: "Sumo Doll", kind: "evidence", category: "misc", isTool: false, defaultPrice: 10071, tornId: 427 },
    [RESOURCE.SYRINGE]: { id: RESOURCE.SYRINGE, name: "Syringe", kind: "evidence", category: "misc", isTool: false, defaultPrice: 469, tornId: 1094 },
    [RESOURCE.TOOTHBRUSH]: { id: RESOURCE.TOOTHBRUSH, name: "Toothbrush", kind: "evidence", category: "misc", isTool: false, defaultPrice: 3366, tornId: 1272 }
  };

  // src/data/scenarios.ts
  var SCENARIOS = [
    {
      scenarioName: "A Black Mark",
      payoutMin: 21e4,
      payoutMax: 22e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1, optional: true }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "A Thong of Lice and Fire",
      payoutMin: 22e4,
      payoutMax: 22e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Burning Ambition",
      payoutMin: 46e3,
      payoutMax: 13e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Burning Calories",
      payoutMin: 1e5,
      payoutMax: 1e5,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Child's Play",
      payoutMin: 23e3,
      payoutMax: 43e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Cooked and Burned",
      payoutMin: 73e3,
      payoutMax: 79e3,
      actions: {
        evidence: [{ resourceId: RESOURCE.AMMONIA, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Final Cut",
      payoutMin: 14e4,
      payoutMax: 18e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1, optional: true }],
        stokeTime: "98%"
      }
    },
    {
      scenarioName: "From the Ashes",
      payoutMin: 12e4,
      payoutMax: 17e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Going Viral",
      payoutMin: 16e4,
      payoutMax: 19e4,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Green With Envy",
      payoutMin: 12e4,
      payoutMax: 13e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Hot Pursuit",
      payoutMin: 14e3,
      payoutMax: 5e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Kindling Spirits",
      payoutMin: 92500,
      payoutMax: 92500,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Needles to Say",
      payoutMin: 39e3,
      payoutMax: 45e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Off the Market",
      payoutMin: 155e3,
      payoutMax: 21e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Old School",
      payoutMin: 62500,
      payoutMax: 77e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "One Rotten Apple",
      payoutMin: 18e4,
      payoutMax: 19e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Party Pooper",
      payoutMin: 62e3,
      payoutMax: 62e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Raze the Steaks",
      payoutMin: 25e4,
      payoutMax: 26e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 5 }]
      }
    },
    {
      scenarioName: "Burn the Deck",
      payoutMin: 96e3,
      payoutMax: 13e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Boom Industry",
      payoutMin: 1e5,
      payoutMax: 13e4,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }]
      }
    },
    {
      scenarioName: "Igniting Curiosity",
      payoutMin: 25e4,
      payoutMax: 28e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.SUMO_DOLL, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Burn Rubber",
      payoutMin: 67e3,
      payoutMax: 82e3,
      actions: {
        evidence: [{ resourceId: RESOURCE.MAYAN_STATUE, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Hot out of the Gate",
      payoutMin: 91e3,
      payoutMax: 96e3,
      actions: {
        evidence: [{ resourceId: RESOURCE.GOLD_TOOTH, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Bald Faced Destruction",
      payoutMin: 245e3,
      payoutMax: 27e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.RAW_IVORY, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Blaze of Glory",
      payoutMin: 18e4,
      payoutMax: 2e5,
      actions: {
        evidence: [{ resourceId: RESOURCE.TOOTHBRUSH, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 2 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "A Treat for the Tricked",
      payoutMin: 71e3,
      payoutMax: 11e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.KABUKI_MASK, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Muscling In",
      payoutMin: 90500,
      payoutMax: 2e5,
      actions: {
        evidence: [{ resourceId: RESOURCE.SYRINGE, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 2 },
          { resourceId: RESOURCE.MAGNESIUM, qty: 1 }
        ]
      }
    },
    {
      scenarioName: "Banking on It",
      payoutMin: 18e4,
      payoutMax: 22e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.STAPLER, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Planted",
      payoutMin: 12e4,
      payoutMax: 13e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.PELE_CHARM, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Flame and Fortune",
      payoutMin: 58e4,
      payoutMax: 7e5,
      actions: {
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 3 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Cache and Burn",
      payoutMin: 49e4,
      payoutMax: 51e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 4 }]
      }
    },
    {
      scenarioName: "Lock, Stock, and Barrel",
      payoutMin: 22e4,
      payoutMax: 24e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Letter of the Law",
      payoutMin: 36e4,
      payoutMax: 41e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Gentrifried",
      payoutMin: 23e4,
      payoutMax: 23e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.POTASSIUM_NITRATE, qty: 2 }]
      }
    },
    {
      scenarioName: "A Burnt Child Dreads the Fire",
      payoutMin: 2e5,
      payoutMax: 29e4,
      actions: {
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "A Dirty Job",
      payoutMin: 32e3,
      payoutMax: 43e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "A Fungus Among Us",
      payoutMin: 34e3,
      payoutMax: 46e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "A Hot Lead",
      payoutMin: 22e3,
      payoutMax: 44e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 6 }]
      }
    },
    {
      scenarioName: "A Mug's Game",
      payoutMin: 55e3,
      payoutMax: 55e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "A Problem Shared",
      payoutMin: 18e4,
      payoutMax: 18e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "A Rash Decision",
      payoutMin: 11e3,
      payoutMax: 17e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "All Mouth and Trousers",
      payoutMin: 56e3,
      payoutMax: 78e3,
      actions: {
        evidence: [{ resourceId: RESOURCE.DIAMOND_RING, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Always Read the Label",
      payoutMin: 17e4,
      payoutMax: 17e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 5 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Anon Starter",
      payoutMin: 31e3,
      payoutMax: 33e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Apart of the Problem",
      payoutMin: 24e4,
      payoutMax: 3e5,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Ash or Credit?",
      payoutMin: 18e4,
      payoutMax: 23e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Ashes to Ancestors",
      payoutMin: 9e4,
      payoutMax: 9e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 5 }]
      }
    },
    {
      scenarioName: "Back, Sack, and Crack",
      payoutMin: 3e5,
      payoutMax: 32e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }]
      }
    },
    {
      scenarioName: "Baewatch",
      payoutMin: 13e3,
      payoutMax: 16e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Bagged and Tagged",
      payoutMin: 1600,
      payoutMax: 19e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Bang For Your Buck",
      payoutMin: 44e3,
      payoutMax: 5e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.GRENADE, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Beach Bum",
      payoutMin: 18e3,
      payoutMax: 2e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Beat the Odds",
      payoutMin: 33e4,
      payoutMax: 35e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Beggars Can't be Choosers",
      payoutMin: 48e4,
      payoutMax: 57e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 5 },
          { resourceId: RESOURCE.THERMITE, qty: 1 },
          { resourceId: RESOURCE.MAGNESIUM, qty: 1 }
        ]
      }
    },
    {
      scenarioName: "Beyond Repair",
      payoutMin: 93500,
      payoutMax: 93500,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      },
      needsVerification: true
    },
    {
      scenarioName: "Body of Evidence",
      payoutMin: 105e3,
      payoutMax: 105e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }],
        stoke: [{ resourceId: RESOURCE.POTASSIUM_NITRATE, qty: 1 }]
      }
    },
    {
      scenarioName: "Bone of Contention",
      payoutMin: 13e3,
      payoutMax: 43e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        dampen: [{ resourceId: RESOURCE.BLANKET, qty: 1 }]
      }
    },
    {
      scenarioName: "Boxing Clever",
      payoutMin: 3e5,
      payoutMax: 36e4,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Bright Spark",
      payoutMin: 275e3,
      payoutMax: 275e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Burn After Screening",
      payoutMin: 1e5,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Burn Notice",
      payoutMin: 175e3,
      payoutMax: 18e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 2 },
          { resourceId: RESOURCE.THERMITE, qty: 1 }
        ]
      }
    },
    {
      scenarioName: "Burned by Stupidity",
      payoutMin: 25e3,
      payoutMax: 33e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 1 }]
      }
    },
    {
      scenarioName: "Burned Cookies",
      payoutMin: 81e3,
      payoutMax: 31e4,
      actions: {
        place: [{ resourceId: RESOURCE.DIESEL, qty: 8 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.OXYGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Burning Liability",
      payoutMin: 16e4,
      payoutMax: 16e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Burning Memory",
      payoutMin: 32e3,
      payoutMax: 4e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Burning Through Cash",
      payoutMin: 105e3,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Burnt Ends",
      payoutMin: 17e4,
      payoutMax: 19e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }],
        stoke: [{ resourceId: RESOURCE.LIGHTER, qty: 1, optional: true }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Burn up the Dancefloor",
      payoutMin: 175e3,
      payoutMax: 19e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Camera Tricks",
      payoutMin: 115e3,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Carrying a Torch",
      payoutMin: 44500,
      payoutMax: 9e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Chance of Redemption",
      payoutMin: 59e3,
      payoutMax: 82e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Charcoal Sketch",
      payoutMin: 39e3,
      payoutMax: 68e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Chasing Targets",
      payoutMin: 24e3,
      payoutMax: 37e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Checking Out",
      payoutMin: 23e4,
      payoutMax: 36e4,
      actions: {
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Claim to Flame",
      payoutMin: 33500,
      payoutMax: 43e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Clean Sweep",
      payoutMin: 15e4,
      payoutMax: 15e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 2 },
          { resourceId: RESOURCE.POTASSIUM_NITRATE, qty: 1 }
        ],
        stoke: [
          { resourceId: RESOURCE.DIESEL, qty: 1 },
          { resourceId: RESOURCE.DIESEL, qty: 2, optional: true }
        ],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Cleansed Through Fire",
      payoutMin: 46e3,
      payoutMax: 23e4,
      actions: {
        place: [{ resourceId: RESOURCE.DIESEL, qty: 1 }, { resourceId: RESOURCE.KEROSENE, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Clinical Exposure",
      payoutMin: 165e3,
      payoutMax: 18e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.OPIUM, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Cold Brew Reality",
      payoutMin: 14e4,
      payoutMax: 17e4,
      actions: {
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 2 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Cold Feet",
      payoutMin: 12e4,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 2 },
          { resourceId: RESOURCE.POTASSIUM_NITRATE, qty: 1 }
        ],
        stoke: [{ resourceId: RESOURCE.DIESEL, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Cook it Rare",
      payoutMin: 33e4,
      payoutMax: 38e4,
      actions: {
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 3 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 2 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Cooking the Books",
      payoutMin: 25e3,
      payoutMax: 38e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Cop Some Heat",
      payoutMin: 19e3,
      payoutMax: 63e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Crafty Devil",
      payoutMin: 1e5,
      payoutMax: 106e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Crisp Bills",
      payoutMin: 39e3,
      payoutMax: 52e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Curtain Call",
      payoutMin: 57e3,
      payoutMax: 79e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Cut Corners",
      payoutMin: 2e5,
      payoutMax: 23e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Daddy's Girl",
      payoutMin: 33e4,
      payoutMax: 33e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 1 }],
        stoke: [
          { resourceId: RESOURCE.METHANE, qty: 1 },
          { resourceId: RESOURCE.HYDROGEN, qty: 1 }
        ],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Damned If You Don't",
      payoutMin: 74e3,
      payoutMax: 15e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Dead Giveaway",
      payoutMin: 29e3,
      payoutMax: 29e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 1 }]
      }
    },
    {
      scenarioName: "The Devil's in the Details",
      payoutMin: 13e4,
      payoutMax: 13e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.DIESEL, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.POTASSIUM_NITRATE, qty: 1 }]
      }
    },
    {
      scenarioName: "Dine and Dash",
      payoutMin: 95e3,
      payoutMax: 95e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Dirty Money",
      payoutMin: 36e4,
      payoutMax: 42e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 3 }]
      }
    },
    {
      scenarioName: "Disco Inferno",
      payoutMin: 48e3,
      payoutMax: 14e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 1 },
          { resourceId: RESOURCE.HYDROGEN, qty: 1 },
          { resourceId: RESOURCE.METHANE, qty: 1 }
        ]
      }
    },
    {
      scenarioName: "Don't Hate the Player",
      payoutMin: 32e3,
      payoutMax: 37e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Eight Lives",
      payoutMin: 6e3,
      payoutMax: 9e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Emotional Wreck",
      payoutMin: 14e4,
      payoutMax: 16e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 3 },
          { resourceId: RESOURCE.MAGNESIUM, qty: 1 }
        ]
      }
    },
    {
      scenarioName: "End of the Line",
      payoutMin: 78e3,
      payoutMax: 15e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Faction Fiction",
      payoutMin: 64500,
      payoutMax: 84e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Family Feud",
      payoutMin: 2e4,
      payoutMax: 22e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Fan the Flames",
      payoutMin: 33e3,
      payoutMax: 96e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 1 },
          { resourceId: RESOURCE.METHANE, qty: 1 }
        ],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Fight Fire With Fire",
      payoutMin: 37e3,
      payoutMax: 81e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Final Markdown",
      payoutMin: 49e3,
      payoutMax: 1e5,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Fire and Brimstone",
      payoutMin: 125e3,
      payoutMax: 14e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Fire Burn and Cauldron Bubble",
      payoutMin: 17e4,
      payoutMax: 18e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Fire in the Belly",
      payoutMin: 17e3,
      payoutMax: 4e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Fire Kills 99.9% of Bacteria",
      payoutMin: 305e3,
      payoutMax: 33e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Fire Sale",
      payoutMin: 1e4,
      payoutMax: 12e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Follow the Leader",
      payoutMin: 69e3,
      payoutMax: 13e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "For Closure",
      payoutMin: 16e3,
      payoutMax: 42e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Foul Play",
      payoutMin: 12e4,
      payoutMax: 14e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Gay Frogs",
      payoutMin: 23e3,
      payoutMax: 34e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Get Wrecked",
      payoutMin: 84e3,
      payoutMax: 96e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Gym'll Fix It",
      payoutMin: 52e3,
      payoutMax: 52e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Hair Today...",
      payoutMin: 93e3,
      payoutMax: 93e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Heat the Rich",
      payoutMin: 4e4,
      payoutMax: 69e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Hide and Seek",
      payoutMin: 33e3,
      payoutMax: 33e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "High Time",
      payoutMin: 1e4,
      payoutMax: 11e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Hire and Fire",
      payoutMin: 57e3,
      payoutMax: 73e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Hold Fire",
      payoutMin: 11e4,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Holy Smokes",
      payoutMin: 56500,
      payoutMax: 73e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Home and Dry",
      payoutMin: 49e3,
      payoutMax: 89e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Hostile Takeover",
      payoutMin: 3e5,
      payoutMax: 32e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Hot Dinners",
      payoutMin: 55e3,
      payoutMax: 55e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.DIESEL, qty: 1 }]
      }
    },
    {
      scenarioName: "Hot Dog",
      payoutMin: 30500,
      payoutMax: 34e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Hot Gossip",
      payoutMin: 62e3,
      payoutMax: 104e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Hot Off the Press",
      payoutMin: 18e3,
      payoutMax: 3e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Hot on the Trail",
      payoutMin: 39e4,
      payoutMax: 46e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Hot Profit",
      payoutMin: 57500,
      payoutMax: 1e5,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Hot Trend",
      payoutMin: 57e3,
      payoutMax: 21e4,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 2 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "House Edge",
      payoutMin: 135e3,
      payoutMax: 22e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "House of Cards",
      payoutMin: 61e4,
      payoutMax: 63e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "In Your Debt",
      payoutMin: 33e3,
      payoutMax: 46e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Insert Coin to Continue",
      payoutMin: 12e4,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "It Cuts Both Ways",
      payoutMin: 20500,
      payoutMax: 29e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "It's a Write Off",
      payoutMin: 21e4,
      payoutMax: 25e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1, optional: true }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "It's Not All White",
      payoutMin: 14e4,
      payoutMax: 18e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Landmark Decision",
      payoutMin: 28e4,
      payoutMax: 29e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 5 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1, optional: true }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Last Lyft Home",
      payoutMin: 52e3,
      payoutMax: 97e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Light Fingered",
      payoutMin: 165e3,
      payoutMax: 19e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Like for Like",
      payoutMin: 95e3,
      payoutMax: 11e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Liquor on the Back Row",
      payoutMin: 5e4,
      payoutMax: 5e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Local Concerns",
      payoutMin: 10500,
      payoutMax: 44e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Long Pig",
      payoutMin: 13e4,
      payoutMax: 15e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }],
        dampen: [{ resourceId: RESOURCE.BLANKET, qty: 2 }]
      }
    },
    {
      scenarioName: "Loud and Clear",
      payoutMin: 195e3,
      payoutMax: 21e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Lover's Quarrel",
      payoutMin: 2e4,
      payoutMax: 39e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Low Rent",
      payoutMin: 41e3,
      payoutMax: 21e4,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 2 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Make a Killing",
      payoutMin: 34e4,
      payoutMax: 48e4,
      actions: {
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 3 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }]
      }
    },
    {
      scenarioName: "Mallrats",
      payoutMin: 41e4,
      payoutMax: 44e4,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Marked for Salvation",
      payoutMin: 8e4,
      payoutMax: 11e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 1 },
          { resourceId: RESOURCE.METHANE, qty: 1 }
        ],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Marx & Sparks",
      payoutMin: 125e3,
      payoutMax: 125e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Medium Rare",
      payoutMin: 33e4,
      payoutMax: 33e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.DIESEL, qty: 4 }]
      }
    },
    {
      scenarioName: "Mental Block",
      payoutMin: 58e4,
      payoutMax: 58e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 5 },
          { resourceId: RESOURCE.THERMITE, qty: 1 }
        ]
      },
      needsVerification: true
    },
    {
      scenarioName: "Milk Milk, Lemonade",
      payoutMin: 155e3,
      payoutMax: 18e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Naked Aggression",
      payoutMin: 31500,
      payoutMax: 31500,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Not a Leg to Stand on",
      payoutMin: 125e3,
      payoutMax: 22e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Oh God, Yes",
      payoutMin: 17500,
      payoutMax: 41e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "On Fire at the Box Office",
      payoutMin: 1e4,
      payoutMax: 33e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Open House",
      payoutMin: 5e4,
      payoutMax: 64e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Out in the Wash",
      payoutMin: 235e3,
      payoutMax: 26e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Out with a Bang",
      payoutMin: 35e3,
      payoutMax: 42e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        dampen: [{ resourceId: RESOURCE.BLANKET, qty: 1 }]
      }
    },
    {
      scenarioName: "Pest Control",
      payoutMin: 16e3,
      payoutMax: 19e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Piggy in the Middle",
      payoutMin: 104e3,
      payoutMax: 11e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Playing With Fire",
      payoutMin: 21e4,
      payoutMax: 24e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Point of No Return",
      payoutMin: 9e4,
      payoutMax: 16e4,
      actions: {
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 3 },
          { resourceId: RESOURCE.THERMITE, qty: 1 }
        ],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }]
      }
    },
    {
      scenarioName: "Political Firestorm",
      payoutMin: 11e3,
      payoutMax: 4e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Pyro for Pornos",
      payoutMin: 65e3,
      payoutMax: 102e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Raising Hell",
      payoutMin: 17e4,
      payoutMax: 17e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Raze the Roof",
      payoutMin: 54e3,
      payoutMax: 55e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Read the Room",
      payoutMin: 125e3,
      payoutMax: 15e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Remote Possibility",
      payoutMin: 93e3,
      payoutMax: 102500,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Rest in Peace",
      payoutMin: 20500,
      payoutMax: 3e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Ring of Fire",
      payoutMin: 11e4,
      payoutMax: 16e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Risky Business",
      payoutMin: 35e3,
      payoutMax: 5e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Rock the Boat",
      payoutMin: 325e3,
      payoutMax: 35e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.DIESEL, qty: 1 }]
      }
    },
    {
      scenarioName: "Searing Irony",
      payoutMin: 25e4,
      payoutMax: 28e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Second Hand Smoke",
      payoutMin: 12e4,
      payoutMax: 22e4,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 2 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "See No Evil",
      payoutMin: 71e3,
      payoutMax: 8e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 5 }]
      }
    },
    {
      scenarioName: "Set 'Em Straight",
      payoutMin: 31e4,
      payoutMax: 35e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Shaky Investment",
      payoutMin: 8e4,
      payoutMax: 11e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.HYDROGEN, qty: 1 },
          { resourceId: RESOURCE.KEROSENE, qty: 1 }
        ]
      }
    },
    {
      scenarioName: "Shielded from the Truth",
      payoutMin: 16e3,
      payoutMax: 24e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Short Shelf Life",
      payoutMin: 395e3,
      payoutMax: 44e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Smoke on the Water",
      payoutMin: 8600,
      payoutMax: 1e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Smoke Out",
      payoutMin: 21e3,
      payoutMax: 23e3,
      actions: {
        evidence: [{ resourceId: RESOURCE.CANNABIS, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Smoke Signals",
      payoutMin: 11e4,
      payoutMax: 12e4,
      actions: {
        place: [{ resourceId: RESOURCE.DIESEL, qty: 3 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Smoke Screen",
      payoutMin: 535e3,
      payoutMax: 55e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1, optional: true }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Smoke Without Fire",
      payoutMin: 2e5,
      payoutMax: 22e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Smoldering Resentment",
      payoutMin: 1e4,
      payoutMax: 17e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Sofa King Cheap",
      payoutMin: 12e4,
      payoutMax: 14e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Specter of Destruction",
      payoutMin: 62e3,
      payoutMax: 76e3,
      actions: {
        evidence: [{ resourceId: RESOURCE.ELEPHANT_STATUE, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      },
      needsVerification: true
    },
    {
      scenarioName: "Spirit Level",
      payoutMin: 28e4,
      payoutMax: 33e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Stick to the Script",
      payoutMin: 16e4,
      payoutMax: 17e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }]
      }
    },
    {
      scenarioName: "Stink to High Heaven",
      payoutMin: 41e3,
      payoutMax: 74e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 1 }]
      }
    },
    {
      scenarioName: "Strike While it's Hot",
      payoutMin: 265e3,
      payoutMax: 3e5,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Stroke of Fortune",
      payoutMin: 12e4,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Supermarket Sweep",
      payoutMin: 29e4,
      payoutMax: 29e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 5 }]
      }
    },
    {
      scenarioName: "Swansong",
      payoutMin: 27e3,
      payoutMax: 51e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "Taking out the Trash",
      payoutMin: 11e4,
      payoutMax: 15e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.HARD_DRIVE, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 2 },
          { resourceId: RESOURCE.KEROSENE, qty: 2 }
        ]
      }
    },
    {
      scenarioName: "That Place Is History",
      payoutMin: 12e4,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "The Ashes of Empire",
      payoutMin: 175e3,
      payoutMax: 2e5,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "The Bad Samaritan",
      payoutMin: 22e3,
      payoutMax: 22e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "The Declaration of Inebrience",
      payoutMin: 115e3,
      payoutMax: 14e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "The Empyre Strikes Back",
      payoutMin: 49e3,
      payoutMax: 5e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "The Fat is in the Fire",
      payoutMin: 3e5,
      payoutMax: 34e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 6 }],
        stoke: [
          { resourceId: RESOURCE.FLAMETHROWER, qty: 3 },
          { resourceId: RESOURCE.OXYGEN, qty: 1 }
        ],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "The Fire Chief",
      payoutMin: 14e4,
      payoutMax: 15e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "The Fried Piper",
      payoutMin: 27e4,
      payoutMax: 32e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }]
      }
    },
    {
      scenarioName: "The Grass Ain't Greener",
      payoutMin: 6e4,
      payoutMax: 91e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "The Male Gaze",
      payoutMin: 11e4,
      payoutMax: 12e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "The Midnight Oil",
      payoutMin: 75e3,
      payoutMax: 104e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "The Plane Truth",
      payoutMin: 25e3,
      payoutMax: 52e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "The Savage Beast",
      payoutMin: 17e4,
      payoutMax: 19e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "The Smoking Gun",
      payoutMin: 43e4,
      payoutMax: 49e4,
      actions: {
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 5 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }]
      }
    },
    {
      scenarioName: "The Waiting Game",
      payoutMin: 1e5,
      payoutMax: 13e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Third-Degree Burn",
      payoutMin: 29e3,
      payoutMax: 58e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "To the Manor Scorned",
      payoutMin: 75500,
      payoutMax: 1e5,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }],
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }]
      }
    },
    {
      scenarioName: "Totally Armless",
      payoutMin: 35e3,
      payoutMax: 86e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Turn up the Heat",
      payoutMin: 76e3,
      payoutMax: 76e3,
      actions: {
        evidence: [{ resourceId: RESOURCE.COMPASS, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Twisted Firestarter",
      payoutMin: 23e3,
      payoutMax: 33e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Uber Heats",
      payoutMin: 4e4,
      payoutMax: 54e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Under the Table",
      payoutMin: 4e5,
      payoutMax: 43e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        stokeTime: "24s"
      }
    },
    {
      scenarioName: "Unpopular Mechanics",
      payoutMin: 8600,
      payoutMax: 1e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 1 }]
      }
    },
    {
      scenarioName: "Unspilled Beans",
      payoutMin: 22e4,
      payoutMax: 22e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.HYDROGEN, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.HYDROGEN, qty: 2 }],
        stokeTime: "early"
      }
    },
    {
      scenarioName: "Visions of the Savory",
      payoutMin: 11e4,
      payoutMax: 12e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.FAMILY_PHOTO, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      }
    },
    {
      scenarioName: "Waist Not, Want Not",
      payoutMin: 21e4,
      payoutMax: 26e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 5 }]
      }
    },
    {
      scenarioName: "Wedded to the Lie",
      payoutMin: 69e3,
      payoutMax: 102e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Wet Behind the Ears",
      payoutMin: 2e5,
      payoutMax: 25e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 1 }]
      }
    },
    {
      scenarioName: "Where There's a Will",
      payoutMin: 52e3,
      payoutMax: 11e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 5 }]
      }
    },
    {
      scenarioName: "Whiskey Business",
      payoutMin: 9e4,
      payoutMax: 1e5,
      actions: {
        ignite: [{ resourceId: RESOURCE.LIGHTER, qty: 1 }],
        place: [{ resourceId: RESOURCE.METHANE, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Wired for War",
      payoutMin: 48e4,
      payoutMax: 49e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 8 }]
      }
    },
    {
      scenarioName: "Womb With a View",
      payoutMin: 78500,
      payoutMax: 9e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "Workplace Burnout",
      payoutMin: 73e3,
      payoutMax: 82e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }]
      }
    },
    {
      scenarioName: "You're Fired!",
      payoutMin: 15e4,
      payoutMax: 17e4,
      actions: {
        evidence: [{ resourceId: RESOURCE.LIPSTICK, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 4 }]
      },
      needsVerification: true
    },
    {
      scenarioName: "A Bitter Taste",
      payoutMin: 4e4,
      payoutMax: 55e3,
      actions: {
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Blown to High Heaven",
      payoutMin: 16e3,
      payoutMax: 94e3,
      actions: {
        place: [{ resourceId: RESOURCE.OXYGEN, qty: 1 }],
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }]
      }
    },
    {
      scenarioName: "Bugging Me",
      payoutMin: 0,
      payoutMax: 0,
      actions: { place: [{ resourceId: RESOURCE.OXYGEN, qty: 2 }] },
      needsVerification: true
    },
    {
      scenarioName: "Hell Fire",
      payoutMin: 0,
      payoutMax: 0,
      actions: { place: [{ resourceId: RESOURCE.GASOLINE, qty: 3 }] },
      needsVerification: true
    },
    {
      scenarioName: "Bummed Out",
      payoutMin: 0,
      payoutMax: 0,
      actions: { place: [{ resourceId: RESOURCE.KEROSENE, qty: 3 }] },
      needsVerification: true
    },
    {
      scenarioName: "Finish Line",
      payoutMin: 0,
      payoutMax: 0,
      actions: {
        place: [{ resourceId: RESOURCE.KEROSENE, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 1 }]
      },
      needsVerification: true
    },
    {
      scenarioName: "Cut to the Chase",
      payoutMin: 0,
      payoutMax: 0,
      actions: { place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }] },
      needsVerification: true
    },
    {
      scenarioName: "Hot Under the Collar",
      payoutMin: 0,
      payoutMax: 0,
      actions: { place: [{ resourceId: RESOURCE.THERMITE, qty: 1 }] },
      needsVerification: true
    },
    {
      scenarioName: "Improving the Odds",
      payoutMin: 0,
      payoutMax: 0,
      actions: {
        place: [{ resourceId: RESOURCE.DIESEL, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.DIESEL, qty: 1 }]
      },
      needsVerification: true
    },
    {
      scenarioName: "Cooking Time",
      payoutMin: 0,
      payoutMax: 0,
      actions: {
        place: [{ resourceId: RESOURCE.DIESEL, qty: 1 }],
        stoke: [{ resourceId: RESOURCE.DIESEL, qty: 1 }]
      },
      needsVerification: true
    },
    {
      scenarioName: "Roast Beef",
      payoutMin: 14e4,
      payoutMax: 14e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.DIESEL, qty: 2 }],
        stoke: [{ resourceId: RESOURCE.DIESEL, qty: 5 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Stop, Drop, and Lol",
      payoutMin: 32e4,
      payoutMax: 32e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.KEROSENE, qty: 2 },
          { resourceId: RESOURCE.THERMITE, qty: 2 }
        ],
        stoke: [{ resourceId: RESOURCE.POTASSIUM_NITRATE, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Shit Happens",
      payoutMin: 23e3,
      payoutMax: 23e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.GASOLINE, qty: 2 }]
      }
    },
    {
      scenarioName: "Doxing Clever",
      payoutMin: 14e4,
      payoutMax: 19e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 3 },
          { resourceId: RESOURCE.THERMITE, qty: 1 },
          { resourceId: RESOURCE.GASOLINE, qty: 2 }
        ]
      }
    },
    {
      scenarioName: "Plane and Simple",
      payoutMin: 18e4,
      payoutMax: 18e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.METHANE, qty: 1 },
          { resourceId: RESOURCE.POTASSIUM_NITRATE, qty: 2 }
        ],
        stoke: [{ resourceId: RESOURCE.METHANE, qty: 2 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "The Bolted Horse",
      payoutMin: 9e4,
      payoutMax: 9e4,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [{ resourceId: RESOURCE.OXYGEN, qty: 3 }],
        stoke: [{ resourceId: RESOURCE.OXYGEN, qty: 1 }],
        stokeTime: "late"
      }
    },
    {
      scenarioName: "Sky High Prices",
      payoutMin: 59e3,
      payoutMax: 59e3,
      actions: {
        ignite: [{ resourceId: RESOURCE.FLAMETHROWER, qty: 1 }],
        place: [
          { resourceId: RESOURCE.GASOLINE, qty: 4 },
          { resourceId: RESOURCE.POTASSIUM_NITRATE, qty: 1 }
        ]
      }
    }
  ];

	const STEP_KINDS = ["evidence", "place", "ignite", "stoke", "dampen"];
	// A malformed remote entry would otherwise throw inside plan() or look profitable, so shape is checked here.
	const validItems = (v) => v === undefined || (Array.isArray(v) && v.every((i) => i && typeof i === "object" && typeof i.resourceId === "string" && Number.isInteger(i.qty) && i.qty > 0));
	const validRecipe = (r) => !!r && typeof r.scenarioName === "string" && !!r.actions && typeof r.actions === "object" &&
		Number.isFinite(r.payoutMin) && Number.isFinite(r.payoutMax) &&
		STEP_KINDS.every((k) => validItems(r.actions[k])) && (r.actions.stokeTime === undefined || typeof r.actions.stokeTime === "string");

	const Recipes = {
		byName: new Map(),
		// Takes a list only if every entry looks like a recipe, so a bad download cannot empty the bundled one.
		accept(list) {
			if (!Array.isArray(list) || !list.length) return false;
			if (!list.every(validRecipe)) return false;
			this.byName = new Map(list.map((r) => [r.scenarioName.toLowerCase(), r]));
			return true;
		},
		// At most one fetch a day, counted from the last attempt even if it failed; the bundled list stays in use when anything fails.
		async load() {
			try {
				let cached = null;
				try { cached = JSON.parse(storeGet(RECIPES_STORAGE)); } catch (e) {}
				const fresh = cached && Number.isFinite(cached.at) && nowMs() - fromStored(cached.at) < RECIPES_MAX_AGE_MS;
				if (fresh) { this.accept(cached.list); return; }
				const at = toStored(nowMs());
				let list = cached?.list;
				try {
					const got = await requestJson({ url: RECIPES_URL });
					if (this.accept(got)) list = got;
					else if (list) this.accept(list);
				} catch (e) { log("recipes", e); if (list) this.accept(list); }
				storeSet(RECIPES_STORAGE, JSON.stringify({ at, list }));
			} catch (e) { log("recipes", e); }
		},
	};
	Recipes.accept(SCENARIOS);

	// ---- arson ----
	const STEP_VERB = { evidence: "Plant", place: "Place", ignite: "Ignite with", stoke: "Stoke with", dampen: "Dampen with" };
	// shortcut: evidence's real button title is unconfirmed; check it in Tom's run and adjust.
	const STEP_TITLE = { evidence: "Place", place: "Place", ignite: "Ignite", stoke: "Stoke", dampen: "Dampen" };
	const text = (e) => (e && e.textContent || "").trim();
	// The item a target's slot holds ("Gasoline selected" → "Gasoline"), or null.
	const slotItem = (root) => {
		const label = q(root, sel("itemButton"))?.getAttribute("aria-label") || "";
		return !label || label === "Select item" ? null : label.replace(/ selected$/, "");
	};

	const Arson = {
		detect() { return document.querySelector(".arson-root"); },

		readTargets(root) {
			return qa(root, ".crime-option-sections").map((card) => {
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
			});
		},

		recipeSteps(recipe) {
			const a = recipe.actions, out = [];
			for (const kind of STEP_KINDS) {
				let items = (a[kind] || []).filter((i) => !i.optional);
				if (kind === "ignite" && !items.length) items = [{ resourceId: RESOURCE.LIGHTER, qty: 1 }];
				const park = kind === "dampen" || (kind === "stoke" && !!a.stokeTime && a.stokeTime !== "early");
				for (const i of items) {
					for (let n = 1; n <= i.qty; n++) out.push({ kind, resourceId: i.resourceId, item: CATALOG[i.resourceId]?.name ?? null, n, of: i.qty, park });
				}
			}
			return out;
		},

		// The Ledger's profit per nerve (average payout, default prices, tools free, optional items left out).
		profitPerNerve(recipe) {
			const a = recipe.actions;
			const used = (kind) => (a[kind] || []).filter((i) => !i.optional);
			let items = 0, cost = 0;
			for (const kind of STEP_KINDS) {
				for (const i of used(kind)) {
					if (kind !== "ignite") items += i.qty;
					if (!CATALOG[i.resourceId]?.isTool) cost += i.qty * (CATALOG[i.resourceId]?.defaultPrice ?? 0);
				}
			}
			return ((recipe.payoutMin + recipe.payoutMax) / 2 - cost) / (10 + items * 5);
		},

		// Pure: targets and saved state in, what to click next out.
		plan(targets, state, order) {
			const burning = [], left = [], rows = [];
			targets.forEach((t, index) => {
				const skip = (why) => left.push({ target: t, why });
				const act = (rank, ppn, a) => rows.push({ rank, ppn, index, action: { target: t, resourceId: null, item: null, sub: "", step: null, retry: false, ...a } });
				if (/too much damage/i.test(t.label)) return skip("Failed: too much damage. Abandon it yourself.");
				if (state.stuck[t.key]) return skip(state.stuck[t.key]);
				const recipe = Recipes.byName.get(t.scenario.toLowerCase());
				if (!recipe) return skip("No recipe in the Ledger.");
				if (recipe.needsVerification) return skip("Ledger recipe not verified yet.");
				const ppn = Arson.profitPerNerve(recipe);
				if (ppn <= 0) return skip("Ledger says this loses money.");
				const steps = Arson.recipeSteps(recipe);
				if (steps.some((s) => s.item === null)) return skip("Unknown item in the recipe.");
				if (t.title === "Collect" && !t.disabled) return act(0, ppn, { kind: "collect", verb: "Collect", title: "Collect", nerve: 2 });
				if (t.title === "Collect") return void burning.push(t); // fire out, Torn not ready to pay: wait
				if (t.title === "Inquire") return act(2, ppn, { kind: "inquire", verb: "Inquire", title: "Inquire", nerve: 0 });
				if ((t.title === "Stoke" || t.title === "Dampen") && state.progress[t.key] === undefined) return void burning.push(t);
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
			return { queue: live.map((r) => r.action), parked: rows.filter((r) => r.rank === 3).map((r) => r.action), burning, left };
		},
	};
	// The crimes this script can drive; the panel uses the first whose detect() returns its page root.
	const CRIMES = [Arson];

	// ---- runner ----
	// Saved per target: progress = recipe steps done, failed = the step whose last try failed (it is retried).
	// The rest lives only in this page, so a reload starts them afresh: outOf (a member who restocks gets the target
	// back), stuck (left for the member after the page twice did not match), misses (mismatches in a row per key and
	// step), late (a timed-out press's snapshot, per key and step) and dirty (keys whose last write did not stick).
	const outOf = {}, stuck = {}, misses = {}, late = {}, dirty = new Set();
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
				delete late[k]; // a timed-out press's answer no longer fits the adopted count
				if (k in stored[part]) st[part][k] = stored[part][k]; else delete st[part][k];
			}
		}
		return changed;
	}
	// Counts Torn's answer to a: a success moves the target on, a fail marks the step for a retry (Tom: always retried).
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
	function readLog() {
		try { const list = JSON.parse(storeGet(LOG_STORAGE)); return Array.isArray(list) ? list : []; } catch (e) { return []; }
	}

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
	const outcomes = (row) => qa(row, `${sel("outcomeWrapper")} .outcome-content`);
	const sig = (o) => (o ? o.className + "|" + o.textContent : "");
	const WIN = "crimes-outcome-success";
	// What a row shows before the press. Torn keeps only the last two outcomes, so a count alone can stay flat.
	const snapshot = (row) => {
		const list = outcomes(row), last = list[list.length - 1];
		return { row, nodes: new Set(list), count: list.length, last, newest: sig(last), label: q(row, ".commit-button")?.getAttribute("aria-label"), at: monoNow() };
	};
	// The result class (crimes-outcome-*) of the outcome Torn added after `before` was taken, or "" while there is none.
	// The same row that still holds one of its old outcome elements: an element it did not have is the answer, or its
	// own newest changing in place. A new row, or one whose old elements were all redrawn, re-draws old outcomes as new
	// elements, so there only more outcomes, or a changed newest with none dropped, counts. A removed newest is no answer.
	function answerIn(row, before) {
		const list = outcomes(row), newest = list[list.length - 1], changed = !!newest && sig(newest) !== before.newest;
		const same = row === before.row && (!before.count || list.some((o) => before.nodes.has(o)));
		const fresh = same ? list.filter((o) => !before.nodes.has(o)).pop() || (changed && newest === before.last && newest) :
			(list.length > before.count || (changed && list.length >= before.count)) && newest;
		// Torn may draw an outcome before giving it its result class: until then there is no answer yet.
		return (fresh && [...fresh.classList].find((c) => c.startsWith("crimes-outcome-"))) || "";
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
				const row = findRow(a.target.key);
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
			// The whole body, not only .arson-root, so a root Torn swaps out mid-wait is still seen; class too, for a
			// result class given after the outcome is drawn.
			const watch = new MutationObserver(() => safe("answer", check));
			watch.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-label", "aria-disabled", "class"] });
			const limit = setTimeout(() => finish("noanswer", "timeout"), 10000);
			safe("answer", check);
		});
	}
	// After counts from another tab are taken in: the same target's action now, if it still presses what the button
	// promised (same kind and item); otherwise null and nothing is pressed.
	function replan(a) {
		const crime = activeCrime(), p = crime && crime.plan(crime.readTargets(document), loadState(), order());
		const now = p && [...p.queue, ...p.parked].find((x) => x.target.key === a.target.key);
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
		skipped: ["warn", () => "Target gone, click again"],
		error: ["bad", () => "Something went wrong — see Copy log"],
	};

	const Runner = {
		busy: false,
		// One member click in, at most one game action out: the commit button is pressed once, and only
		// after the row shows exactly the verb and item the panel promised.
		async click(a) {
			if (this.busy) return this.record(a, "busy");
			this.busy = true;
			Panel.say("Working…");
			const info = {};
			let result;
			try {
				// Another tab may have moved this target on: take its counts, and go ahead only if the press is still the promised one.
				const now = adoptCounts(a.target.key) ? replan(a) : a;
				if (now) { a = now; result = await this.run(a, info); } else result = "moved";
			} catch (e) { console.warn("[RR Crimes] click:", e); info.error = String(e?.message || e); result = "error"; }
			finally { this.busy = false; }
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
			const t = a.target, live = () => findRow(t.key);
			if (!Gate.pass() || !live()) return "skipped";
			// A press that timed out on this step may have been answered since: count that answer and press nothing.
			const prior = late[t.key];
			if (prior && prior.step !== a.step) delete late[t.key];
			else if (prior) {
				const outcome = answerIn(live(), prior.before);
				if (outcome) {
					delete late[t.key];
					Object.assign(info, { ended: "late", outcome, ms: Math.round(monoNow() - prior.before.at) });
					settle(a, outcome === WIN ? "success" : "fail");
					return "late";
				}
			}
			// Notes what Torn shows; the second mismatch in a row on this key and step leaves the target to the member.
			const miss = () => {
				const r = live(), b = r && q(r, ".commit-button");
				info.label = b?.getAttribute("aria-label") || "nothing";
				info.seen = `${text(b && q(b, sel("title")))} / ${info.label}`;
				const m = misses[t.key];
				misses[t.key] = { step: a.step, n: m && m.step === a.step ? m.n + 1 : 1 };
				if (misses[t.key].n >= 2) stuck[t.key] = `Page didn't match (Torn shows '${info.seen}')`;
				return "mismatch";
			};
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
			const before = snapshot(row);
			// This press replaces any earlier one on the key: its late answer and mismatch run are no longer looked for.
			delete late[t.key];
			delete misses[t.key];
			q(row, ".commit-button").click(); // the click's one game action
			const result = await awaitAnswer(a, before, info);
			if (result === "noanswer") {
				// Kept so the next click on this step can count an answer that came after the limit (recipe steps only).
				if (a.step !== null) late[t.key] = { step: a.step, before };
				return result;
			}
			settle(a, result);
			return result;
		},
	};

	// ---- panel ----
	let booted = false; // set by Boot; until then (and in the node suite) the panel stays out of the page
	const CREST_FONT_URL = "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..800&display=swap";
	const SIDE_ROOM_PX = 360; // the side panel is 320 px plus margins; with less room beside the list it would cover it
	const ORDERS = [["stage", "Collect → carry on → new"], ["profit", "Most profitable first"], ["list", "Top to bottom"]];
	const order = () => { const o = storeGet(ORDER_STORAGE); return ORDERS.some(([v]) => v === o) ? o : "stage"; };
	const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
	const where = (a) => `${a.target.building} · ${a.target.scenario}${a.sub ? " · " + a.sub : ""}`;
	const P = "#rrc-panel";
	const STYLE = `
	${P}{position:fixed;z-index:99999;right:24px;top:96px;width:320px;max-height:calc(100vh - 120px);overflow:auto;box-sizing:border-box;font:12px/1.35 'Bricolage Grotesque', system-ui, -apple-system, 'Segoe UI', sans-serif;color:#e8e6e1;background:#17191c;border:1px solid #33363a;border-radius:8px;box-shadow:0 8px 30px #0009;text-align:left}
	${P} *{box-sizing:border-box}
	${P} button,${P} select,${P} input{font:inherit;letter-spacing:normal;text-transform:none;line-height:1.35}
	${P} .rrc-hd{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid #33363a;background:#1d2023}
	${P} .rrc-hd b{color:#d4b56c;letter-spacing:.04em}
	${P} .rrc-order{max-width:190px;padding:2px 4px;background:#24272b;color:#e8e6e1;border:1px solid #3a3d42;border-radius:4px}
	${P} .rrc-go{display:block;width:calc(100% - 20px);margin:10px;padding:12px;border:2px solid #C9A95C;border-radius:8px;background:#2a2417;color:#fff;text-align:left;cursor:pointer}
	${P} .rrc-go:hover{background:#3a321e}${P} .rrc-go:active{transform:translateY(1px)}
	${P} .rrc-go:focus-visible,${P} .rrc-park:focus-visible{outline:2px solid #fff;outline-offset:2px}
	${P} .rrc-go.rrc-idle{border-color:#63666c;background:#202326;cursor:default}
	${P} .rrc-v{display:block;font-size:17px;font-weight:800}
	${P} .rrc-w{display:block;margin-top:2px;color:#d4b56c}
	${P} .rrc-n{float:right;margin-left:8px;font-size:11px;font-weight:700;color:#a8a59d}
	${P} .rrc-bar{display:flex;align-items:center;gap:8px;margin:0 10px 8px}
	${P} .rrc-last{flex:1;min-height:16px;font-weight:700;color:#e8e6e1}${P} .rrc-last.rrc-ok{color:#4cc38a}${P} .rrc-last.rrc-warn{color:#f0913e}${P} .rrc-last.rrc-bad{color:#f06a5f}
	${P} .rrc-toggle,${P} .rrc-link{padding:4px 0;background:none;border:0;color:#d4b56c;text-decoration:underline;cursor:pointer}
	${P} h4{margin:8px 10px 4px;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#a8a59d}
	${P} ol,${P} ul{margin:0 10px 8px;padding:0;list-style:none}
	${P} li{display:flex;align-items:center;gap:6px;margin:0;padding:3px 0;border-bottom:1px dashed #2a2d31}
	${P} .rrc-k{width:14px;flex:none;text-align:center}
	${P} li.rrc-done{color:#8d8a83}${P} li.rrc-done .rrc-k{color:#4cc38a}
	${P} li.rrc-now{color:#fff;font-weight:700}${P} li.rrc-now .rrc-k{color:#d4b56c}
	${P} .rrc-tag{margin-left:4px;padding:0 4px;border-radius:3px;font-size:10px;font-weight:400;background:#3a2a12;color:#f0913e}
	${P} .rrc-fire{color:#f0913e}${P} .rrc-grow{flex:1}
	${P} .rrc-park{flex:none;padding:3px 8px;border:1px solid #C9A95C;border-radius:4px;background:#2a2417;color:#fff;cursor:pointer}
	${P} .rrc-left li{color:#a8a59d}${P} .rrc-left b{color:#e8e6e1}
	${P} .rrc-foot{display:flex;gap:14px;margin:4px 10px 10px}
	${P} .rrc-signin{padding:10px}
	${P} .rrc-lbl{display:block;margin-bottom:6px;color:#d4b56c;font-weight:700}
	${P} .rrc-keyrow{display:flex;gap:6px}
	${P} .rrc-key{flex:1;min-width:0;padding:6px 8px;background:#24272b;color:#e8e6e1;border:1px solid #3a3d42;border-radius:4px}
	${P} .rrc-save{padding:6px 12px;border:1px solid #C9A95C;border-radius:4px;background:#2a2417;color:#fff;cursor:pointer}
	${P} .rrc-status{margin:6px 0 0;color:#a8a59d}
	${P}:not(.rrc-compact) .rrc-toggle{display:none}
	${P}.rrc-compact{top:auto;bottom:64px;right:8px;width:min(440px,calc(100vw - 16px));max-height:calc(100vh - 80px)}
	${P}.rrc-compact:not(.rrc-open) .rrc-hd,${P}.rrc-compact:not(.rrc-open) .rrc-more{display:none}
	${P}.rrc-compact .rrc-go{margin:8px 10px}
	.rrc-aim{outline:3px solid #C9A95C !important;outline-offset:-3px}
	`;

	const Panel = {
		box: null, plan: null, aim: null, html: "", last: "", tone: "", note: "", open: false,
		refresh() { if (booted) safe("panel", () => this.draw()); },
		draw() {
			let crime = null, root = null;
			for (const c of CRIMES) if ((root = c.detect())) { crime = c; break; }
			const pass = !!crime && Gate.pass();
			this.plan = pass ? crime.plan(crime.readTargets(root), loadState(), order()) : null;
			const a = this.plan?.queue[0] || null;
			this.setAim(a?.target.el || null); // on the card: the row's own children would paint over its outline
			if (!crime) { this.box?.remove(); Object.assign(this, { box: null, html: "" }); return; }
			const box = this.mount();
			box.classList.toggle("rrc-compact", innerWidth - root.getBoundingClientRect().right < SIDE_ROOM_PX);
			box.classList.toggle("rrc-open", this.open);
			const html = this.header() + (pass ? this.body(a) : this.signin());
			if (html === this.html) return; // unchanged: leave the DOM (and a half-typed key) alone
			const typed = q(box, ".rrc-key")?.value, focused = document.activeElement?.matches?.(`${P} .rrc-go`);
			box.innerHTML = this.html = html;
			if (typed && q(box, ".rrc-key")) q(box, ".rrc-key").value = typed;
			if (focused) q(box, ".rrc-go")?.focus(); // keyboard users keep their place on the button they press over and over
		},
		setAim(card) {
			if (card === this.aim && (!card || card.classList.contains("rrc-aim"))) return;
			this.aim?.classList.remove("rrc-aim");
			card?.classList.add("rrc-aim");
			this.aim = card;
		},
		say(text, tone = "") { Object.assign(this, { last: text, tone }); this.refresh(); },
		mount() {
			if (!document.getElementById("rrc-style")) {
				const style = el("style", "", STYLE);
				style.id = "rrc-style";
				document.head.appendChild(style);
				const font = el("link");
				Object.assign(font, { id: "rrc-font", rel: "stylesheet", href: CREST_FONT_URL });
				document.head.appendChild(font);
			}
			if (!this.box?.isConnected) {
				const box = el("div");
				box.id = "rrc-panel";
				box.addEventListener("click", (e) => this.onClick(e));
				box.addEventListener("change", (e) => {
					if (!e.target.matches(".rrc-order")) return;
					storeSet(ORDER_STORAGE, e.target.value);
					this.refresh();
				});
				box.addEventListener("keydown", (e) => {
					if (e.repeat && e.target.matches(".rrc-go, .rrc-park")) return e.preventDefault(); // a held key repeats clicks: never more than one action per press
					if (e.key === "Enter" && e.target.matches(".rrc-key")) void this.save();
				});
				document.body.appendChild(box);
				Object.assign(this, { box, html: "" });
			}
			return this.box;
		},
		header() {
			const o = order();
			return `<div class="rrc-hd"><b>RR CRIMES</b><select class="rrc-order" aria-label="Order">${ORDERS.map(([v, label]) =>
				`<option value="${v}"${v === o ? " selected" : ""}>${label}</option>`).join("")}</select></div>`;
		},
		body(a) {
			const p = this.plan, li = (cls, mark, html) => `<li class="${cls}"><span class="rrc-k">${mark}</span>${html}</li>`, st = loadState();
			const reset = (t, label = "Reset") => `<button type="button" class="rrc-link rrc-reset" data-key="${esc(t.key)}" data-name="${esc(t.building)}" aria-label="Reset ${esc(t.building)}">${esc(label)}</button>`;
			const resetIfCounted = (t) => (t.key in st.progress || t.key in st.failed ? reset(t) : "");
			let h = a ? `<button type="button" class="rrc-go"><span class="rrc-n">${a.nerve} nerve</span><span class="rrc-v">${esc(a.verb)}</span><span class="rrc-w">${esc(where(a))}</span></button>` :
				`<button type="button" class="rrc-go rrc-idle"><span class="rrc-v">Waiting</span><span class="rrc-w">Nothing to click right now</span></button>`;
			h += `<div class="rrc-bar"><span class="rrc-last${this.tone ? " rrc-" + this.tone : ""}" role="status">${esc(this.last)}</span><button type="button" class="rrc-toggle" aria-expanded="${this.open}">${this.open ? "Hide details" : "Details"}</button></div><div class="rrc-more">`;
			if (a) {
				const recipe = Recipes.byName.get(a.target.scenario.toLowerCase());
				const steps = recipe ? Arson.recipeSteps(recipe) : [];
				const at = a.kind === "collect" ? steps.length : a.kind === "inquire" ? -1 : a.step;
				h += `<h4>Recipe · ${esc(a.target.scenario)}</h4><ol class="rrc-recipe">`;
				if (a.kind === "inquire") h += li("rrc-now", "▸", "<span>Inquire</span>");
				steps.forEach((s, i) => {
					const cls = i < at ? "rrc-done" : i === at ? "rrc-now" : "";
					const tag = !s.park ? "" : `<span class="rrc-tag">${esc(s.kind === "stoke" ? "stoke " + recipe.actions.stokeTime : "you pick when")}</span>`;
					h += li(cls, cls === "rrc-done" ? "✓" : cls ? "▸" : "·", `<span>${esc(`${STEP_VERB[s.kind]} ${s.item}${s.of > 1 ? ` (${s.n}/${s.of})` : ""}`)}${tag}</span>`);
				});
				h += li(a.kind === "collect" ? "rrc-now" : "", a.kind === "collect" ? "▸" : "·", "<span>Wait for the fire to go out, then Collect</span>") + "</ol>";
			}
			h += `<h4>Up next</h4><ol>${p.queue.slice(1, 5).map((x) => li("", "·", `<span>${esc(x.verb)} · ${esc(x.target.building)}</span>`)).join("") || li("", "·", "<span>Nothing</span>")}</ol>`;
			if (p.parked.length || p.burning.length) {
				h += `<h4>Burning</h4><ul class="rrc-burning">${p.parked.map((x, i) => li("", '<span class="rrc-fire">•</span>',
					`<span class="rrc-grow"><b>${esc(x.target.building)}</b> · ${esc(x.verb)}${x.sub ? ` (${esc(x.sub)})` : ""}</span><button type="button" class="rrc-park" data-i="${i}">${x.kind === "dampen" ? "Dampen now" : "Stoke now"}</button>${resetIfCounted(x.target)}`)).join("")}${
					p.burning.map((t) => li("", '<span class="rrc-fire">•</span>', `<span class="rrc-grow">${esc(t.building)} · ${esc(t.scenario)}</span>${resetIfCounted(t)}`)).join("")}</ul>`;
			}
			h += `<h4>Left for you (${p.left.length})</h4><ul class="rrc-left">${p.left.map((x) => li("", "–", `<span><b>${esc(x.target.building)}</b> · ${esc(x.target.scenario)}: ${esc(x.why)}</span>`)).join("")}</ul>`;
			h += `<div class="rrc-foot">${a && a.kind !== "collect" && a.kind !== "inquire" ? reset(a.target, "Reset " + a.target.building) : ""}<button type="button" class="rrc-link rrc-copy">Copy log</button></div></div>`;
			return h;
		},
		signin() {
			const status = this.note || (!apiKeyLoaded ? "Loading…" :
				!apiKey() ? "Ruthless Reborn members only. Paste your Torn API key (Public access) to sign in." :
				Gate.state === "denied" ? "Access refused: this key is not a Ruthless Reborn member's." :
				Gate.nextTryAt > nowMs() ? "Sign-in server unavailable. Trying again in a minute." : "Checking membership…");
			return `<div class="rrc-signin"><label class="rrc-lbl" for="rrc-key">RR Crimes · Torn API key</label><div class="rrc-keyrow"><input type="password" id="rrc-key" class="rrc-key" autocomplete="off" spellcheck="false" placeholder="Public access key"><button type="button" class="rrc-save">Save</button></div><p class="rrc-status" role="status">${esc(status)}</p></div>`;
		},
		async save() {
			const value = q(this.box, ".rrc-key")?.value.trim() || "";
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
			if (!b || !e.isTrusted) return; // only a member's own click acts; no other script can drive the panel
			const p = this.plan;
			if (b.matches(".rrc-go")) { if (p?.queue[0]) void Runner.click(p.queue[0]); }
			else if (b.matches(".rrc-park")) { const a = p?.parked[Number(b.dataset.i)]; if (a) void Runner.click(a); }
			else if (b.matches(".rrc-reset")) {
				const key = b.dataset.key;
				if (!key || Runner.busy) return; // a press still waiting would write its own count over the reset
				const st = loadState();
				delete st.progress[key];
				delete st.failed[key];
				delete late[key]; // an old press's answer must not count for the restarted recipe
				saveCounts(key);
				this.say(`Reset: ${b.dataset.name} starts its recipe again`);
			} else if (b.matches(".rrc-copy")) {
				Promise.resolve().then(() => navigator.clipboard.writeText(readLog().map((x) => JSON.stringify(x)).join("\n")))
					.then(() => this.say("Log copied", "ok"), () => this.say("Could not copy the log", "warn"));
			} else if (b.matches(".rrc-save")) void this.save();
			else if (b.matches(".rrc-toggle")) { this.open = !this.open; this.refresh(); }
		},
	};

	// ---- boot ----
	safe("boot", () => {
		if (window.__rrCrimes) return; // one copy per page (TornPDA can inject a script twice)
		window.__rrCrimes = true;
		const start = () => {
			booted = true;
			let timer = null;
			const later = () => { if (!timer) timer = setTimeout(() => { timer = null; Panel.refresh(); }, 150); };
			// Torn re-renders the list as it answers and the panel follows; the panel's own changes are
			// ignored so it never feeds itself. The timer only redraws the panel.
			new MutationObserver((records) => { if (records.some((r) => !Panel.box?.contains(r.target))) later(); })
				.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-label", "aria-disabled"] });
			window.addEventListener("resize", later);
			// Back on this tab: another tab may have moved targets on meanwhile.
			document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { adoptCounts(); Panel.refresh(); } });
			Panel.refresh();
			void loadApiKey().catch(() => {}).then(() => { apiKeyLoaded = true; Panel.refresh(); return Gate.refresh(); });
			void Recipes.load().then(() => Panel.refresh());
		};
		// Some script managers run scripts before the page has a <body>: start once it has one.
		if (document.body && document.head) start();
		else document.addEventListener("DOMContentLoaded", () => safe("boot", start), { once: true });
	});
})();
