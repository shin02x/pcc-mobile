"use strict";
// スマホ用ページ（GitHub Pages）専用。PCが置いた暗号化データ（data.enc.json）を取得し、
// このブラウザの中だけで復号して app.js に渡す。パスフレーズ・復号した中身はどこにも送らない。
// 復号の手順は pcc/mobile_crypto.py の暗号化と対になっている。
(() => {
  // ほかのサイトの枠（iframe）の中では表示しない（GitHub Pages では frame-ancestors を指定できないため）
  if (window.top !== window.self) {
    document.documentElement.style.display = "none";
    throw new Error("このページは枠の中では表示しません");
  }
  const AAD = new TextEncoder().encode("pcc-mobile-v1");
  const DB_NAME = "pcc-mobile", STORE = "keys", BLOB_CACHE = "pcc-mobile-blob", SEEN_ENV = "pcc-mobile-seen";
  const STALE_HOURS = 24;
  const $ = (id) => document.getElementById(id);
  const normalize = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[\s-]/g, "");
  const b64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

  // ---------- 鍵の保存（IndexedDB。取り出し不可の鍵として保存し、パスフレーズ自体は保存しない） ----------
  function idb(mode, fn) {
    return new Promise((resolve, reject) => {
      let req;
      try { req = indexedDB.open(DB_NAME, 1); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(STORE, mode);
          const r = fn(tx.objectStore(STORE));
          tx.oncomplete = () => { db.close(); resolve(r && r.result); };
          tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
        } catch (e) { db.close(); reject(e); }
      };
    });
  }
  const savedKey = (id) => idb("readonly", (s) => s.get(id)).catch(() => null);
  const saveKey = (id, key) => idb("readwrite", (s) => { s.clear(); return s.put(key, id); }).catch(() => null);
  const forgetKeys = () => idb("readwrite", (s) => s.clear()).catch(() => null);

  // ---------- データの取得 ----------
  // 想定と違うデータ（壊れた・書き換えられたもの）で端末に重い処理をさせないよう、形と大きさを厳しく確かめる
  const ITERATIONS = 600000, MAX_RESPONSE_CHARS = 4 * 1024 * 1024, MAX_CT_CHARS = 3 * 1024 * 1024;
  const OLD_BROWSER = "このブラウザでは開けません。新しいブラウザ（iPhoneは最新のiOSのSafari）で開いてください";
  const b64len = (s) => { try { return atob(s).length; } catch (e) { return -1; } };
  function validEnvelope(env) {
    return !!env && env.format === "pcc-mobile" && env.v === 1 && env.kdf === "PBKDF2-SHA256" && env.iter === ITERATIONS
      && typeof env.salt === "string" && b64len(env.salt) === 16
      && typeof env.iv === "string" && b64len(env.iv) === 12
      && typeof env.ct === "string" && env.ct.length <= MAX_CT_CHARS && b64len(env.ct) > 16;
  }
  async function fetchOnline() {
    const res = await fetch("data.enc.json?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const declared = Number(res.headers.get("Content-Length") || 0);
    if (declared > MAX_RESPONSE_CHARS) throw new Error("データが大きすぎます");
    // v21（外部レビューMEDIUM-06）: Content-Lengthが無い・正しくない場合に備え、読みながら量を数え、
    // 上限を超えたらその場で読むのをやめる（全部を読み込んでから確かめない）
    // v108（外部レビュー2回目 R2-MEDIUM-02）: 読みながら数えられないブラウザでは、全部を読み込んでからしか大きさを
    // 確かめられないため、読み込まない（以前は res.text() で全部を読んでいた）
    if (!(res.body && res.body.getReader && window.TextDecoder)) {
      try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) { /* noop */ }
      throw new Error(OLD_BROWSER);
    }
    const reader = res.body.getReader(), dec = new TextDecoder("utf-8", { fatal: true });
    let size = 0, parts = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_CHARS) {
        try { await reader.cancel(); } catch (e) { /* noop */ }
        throw new Error("データが大きすぎます");
      }
      parts.push(dec.decode(value, { stream: true }));
    }
    parts.push(dec.decode());
    const text = parts.join("");
    if (text.length > MAX_RESPONSE_CHARS) throw new Error("データが大きすぎます");
    const env = JSON.parse(text);
    if (!validEnvelope(env)) throw new Error("データの形式が違います");
    return env;
  }
  // 前回の暗号文は「この端末で次から入力を省く」を選んだときだけ保存する（オフラインでも見られるようにするため）
  function cachedEnvelope() {
    try {
      const env = JSON.parse(localStorage.getItem(BLOB_CACHE) || "null");
      return validEnvelope(env) ? env : null;
    } catch (e) { return null; }
  }
  function cacheEnvelope(env) {
    try { localStorage.setItem(BLOB_CACHE, JSON.stringify(env)); } catch (e) { /* 保存できなくても表示はできる */ }
  }
  function dropCache() {
    try { localStorage.removeItem(BLOB_CACHE); } catch (e) { /* noop */ }
  }

  async function deriveKey(passphrase, env) {
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(normalize(passphrase)), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: b64(env.salt), iterations: env.iter },
      base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  }
  async function decrypt(key, env) {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(env.iv), additionalData: AAD }, key, b64(env.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  }
  const keyId = (env) => env.salt + ":" + env.iter;

  // ---------- パスフレーズ入力画面 ----------
  let pending = null;
  function ask(env, message) {
    if (pending) return pending;
    const lock = $("lock"), form = $("lock-form"), input = $("lock-pass"), err = $("lock-error"), btn = $("lock-submit");
    lock.hidden = false;
    document.body.classList.add("locked");
    err.textContent = message || "";
    input.value = "";
    setTimeout(() => input.focus(), 50);
    pending = new Promise((resolve) => {
      form.onsubmit = async (e) => {
        e.preventDefault();
        if (!normalize(input.value)) { err.textContent = "パスフレーズを入力してください"; return; }
        btn.disabled = true; err.textContent = "確認しています…";
        try {
          const key = await deriveKey(input.value, env);
          const data = await decrypt(key, env);
          if ($("lock-remember").checked) {
            await saveKey(keyId(env), key);
            cacheEnvelope(env);
          } else {
            await forgetKeys();
            dropCache();
          }
          memo = { id: keyId(env), key };
          input.value = "";
          lock.hidden = true;
          document.body.classList.remove("locked");
          pending = null;
          resolve(data);
        } catch (e2) {
          err.textContent = "パスフレーズが違います（PCの setup_mobile で表示されたものを入力してください）";
        } finally {
          btn.disabled = false;
        }
      };
    });
    return pending;
  }

  // ---------- 前回見たときの内容（v62・第3回レビューHIGH-PCC-01） ----------
  // 端末に置くのは暗号文だけ（GitHub Pages に置いてあるものと同じ形）。比べるときだけ、鍵で復号する。
  let shownEnv = null;
  function seenSave() {
    if (!shownEnv) return;
    try { localStorage.setItem(SEEN_ENV, JSON.stringify(shownEnv)); } catch (e) { /* 容量が足りないときは比べない */ }
  }
  async function seenLoad() {
    let env = null;
    try { env = JSON.parse(localStorage.getItem(SEEN_ENV) || "null"); } catch (e) { return null; }
    if (!validEnvelope(env) || !memo || memo.id !== keyId(env)) return null;
    try { const d = await decrypt(memo.key, env); delete d.inbox; return d; } catch (e) { return null; }
  }
  const dropSeen = () => { try { localStorage.removeItem(SEEN_ENV); } catch (e) { /* noop */ } };

  // ---------- v124: スマホからの入力（非公開の受け取り箱に、暗号文だけを置く。pcc/inbox.py と対） ----------
  // 受け取り箱の場所・トークン・鍵は、復号した中身にだけ入っている。端末には保存しない
  let box = null, sentLocal = [];
  const unsure = new Map();   // 届いたか分からない送信。内容の指紋 → {id, at}（v135・R9-HIGH-54: 1つだけだと、別の入力を挟んだあとの送り直しが別の番号になった）
  // v137（R11-HIGH-152）: 画面を開き直しても、送れたか分からない番号を覚えておく（同じ食事を送り直すと、別の番号になって2食になった）。
  // 端末に置くのは、受け取り箱の鍵で暗号にしたものだけ。1時間で捨てる
  const UNSURE = "pcc-inbox-unsure", unsureAad = new TextEncoder().encode("pcc-inbox-unsure-v1");
  async function saveUnsure() {
    try {
      if (!unsure.size) { localStorage.removeItem(UNSURE); return; }
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: unsureAad }, await boxKey(), new TextEncoder().encode(JSON.stringify([...unsure])));
      localStorage.setItem(UNSURE, JSON.stringify({ iv: toB64(iv), ct: toB64(new Uint8Array(ct)) }));
    } catch (e) { /* 覚えられなくても送れる */ }
  }
  async function loadUnsure() {
    try {
      const env = JSON.parse(localStorage.getItem(UNSURE) || "null");
      if (!env) return;
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(env.iv), additionalData: unsureAad }, await boxKey(), b64(env.ct));
      for (const [k, v] of JSON.parse(new TextDecoder().decode(pt)))
        if (typeof k === "string" && v && ID_RE.test(v.id + ".json") && Date.now() - v.at < 36e5 && !unsure.has(k)) unsure.set(k, { id: v.id, at: v.at });
    } catch (e) { try { localStorage.removeItem(UNSURE); } catch (e2) { /* noop */ } }
  }
  const GH = "https://api.github.com", ID_RE = /^(\d{8}T\d{9}Z-[0-9a-f]{16})\.json$/;
  const toB64 = (u8) => { let s = ""; for (const b of u8) s += String.fromCharCode(b); return btoa(s); };
  const boxAad = (id) => new TextEncoder().encode("pcc-inbox-v1:" + id);
  function readBox(v) {
    return v && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v.repo) && typeof v.token === "string" && v.token
      && typeof v.key === "string" && b64len(v.key) === 32 ? { repo: v.repo, token: v.token, key: v.key, opened: {} } : null;
  }
  const boxKey = () => crypto.subtle.importKey("raw", b64(box.key), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  async function gh(method, path, body) {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), body && body.content && body.content.length > 200000 ? 60000 : 15000);
    try {
      return await fetch(`${GH}/repos/${box.repo}${path}`, { method, cache: "no-store", signal: ac.signal, referrerPolicy: "no-referrer",
        headers: { Authorization: "Bearer " + box.token, Accept: "application/vnd.github+json", ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}) });
    } catch (e) { throw new Error("通信できませんでした"); } finally { clearTimeout(t); }
  }
  // v130（R6-HIGH-21）: 受け取り箱が公開に変わっていたら、読み書きしない（PCの pcc/inbox.py と同じ確かめ方）
  // v132（R7-MEDIUM-13）: 結果を覚えない。開いたままの画面で、あとから公開に変えた場合にも送らないように、置く・消す直前に毎回確かめる
  async function ensurePrivate() {
    const res = await gh("GET", "");      // v139: 返事が来ないときに待ち続けないように、ほかの通信と同じ時間切れを付ける
    const j = res.ok ? await res.json().catch(() => null) : null;
    if (!j || j.private !== true) throw new Error(res.ok ? "受け取り箱のリポジトリが非公開ではないため、送りません（GitHubで非公開に戻してください）"
      : "受け取り箱を確かめられません（GitHubのエラー " + res.status + "）");
  }
  const ghError = (s) => new Error(s === 401 ? "受け取り箱のトークンが無効です（PCで setup_inbox をやり直してください）"
    : s === 403 || s === 404 ? "受け取り箱に置けませんでした（トークンの権限を確かめてください）" : "GitHubのエラーです（" + s + "）");
  async function waiting(doneIds) {
    await ensurePrivate();
    const res = await gh("GET", "/contents/in");
    if (res.status !== 404 && !res.ok) throw ghError(res.status);
    const list = res.status === 404 ? [] : await res.json();
    if (!Array.isArray(list)) throw new Error("一覧の形が想定と違います");   // v133（R8-HIGH-37）: 空とみなさない
    // v135（R9-MEDIUM-25）: 設定のときに置く目印が無ければ、「0件」ではなく箱がおかしい（PCの pcc/inbox.py と同じ確かめ方）
    if (!list.some((f) => f && f.name === ".keep")) throw new Error("受け取り箱の in フォルダを確かめられません（PCで setup_inbox をやり直すと直ります）");
    const files = list.map((f) => ({ id: (ID_RE.exec(f.name) || [])[1], sha: f.sha, size: f.size })).filter((f) => f.id && !doneIds.has(f.id));
    const key = await boxKey(), out = [];
    let unread = 0, tried = 0, omitted = 0;
    for (const f of files) {
      // v126: 大きいものは食事の写真だけ。表示のために読み直さない（通信量を増やさない）
      if (!box.opened[f.id] && f.size > 131072) {
        const t = f.id.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(\d{3})Z.*$/, "$1-$2-$3T$4:$5:$6.$7Z");
        box.opened[f.id] = { type: "meal", created_at: t };
      }
      if (!box.opened[f.id]) {
        if (tried >= 50) { omitted += 1; continue; }
        tried += 1;
        try {
          const r = await gh("GET", "/contents/in/" + f.id + ".json");
          if (r.status === 404) continue;   // ちょうどPCが受け取った
          if (!r.ok) throw ghError(r.status);
          const env = JSON.parse(new TextDecoder().decode(b64((await r.json()).content.replace(/\s/g, ""))));
          const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64(env.iv), additionalData: boxAad(f.id) }, key, b64(env.ct));
          box.opened[f.id] = JSON.parse(new TextDecoder().decode(pt));
          delete box.opened[f.id].images;
        } catch (e) { unread += 1; continue; }
      }
      out.push({ id: f.id, sha: f.sha, message: box.opened[f.id] });
    }
    // 送った直後は、一覧にまだ出ないことがある
    sentLocal = sentLocal.filter((s) => Date.now() - s.at < 120000 && !doneIds.has(s.id));
    for (const s of sentLocal) if (!out.some((o) => o.id === s.id)) out.push({ id: s.id, sha: s.sha, message: s.message });
    return { items: out.sort((a, b) => (a.id < b.id ? -1 : 1)), unread, omitted };
  }
  // app.js に渡すのは、置いてあるもの・反映の結果・質問だけ（トークンと鍵は渡さない）
  async function attachPhone(data) {
    const v = data.inbox, prev = box;
    delete data.inbox;
    box = readBox(v);
    if (!box) return data;
    if (prev && prev.key === box.key) box.opened = prev.opened; else await loadUnsure();
    const results = Array.isArray(v.results) ? v.results : [];
    const phone = { results, form: v.form || null, waiting: [], error: null };
    if (!lastOffline) {
      try {
        const w = await waiting(new Set(results.map((r) => r.id)));
        phone.waiting = w.items; phone.unread = w.unread; phone.omitted = w.omitted;
      } catch (e) { phone.error = e.message; }
    } else phone.error = "通信できないため、送れません";
    data.phone = phone;
    return data;
  }
  async function send(message) {
    if (!box) throw new Error("スマホからの入力は、まだ設定していません");
    // v128（R4-MEDIUM-08）: 届いた直後に回線が切れて「送れませんでした」と出たあと、同じ内容を送り直したら、同じ番号で送る
    // （番号が同じなら、PCは1回しか反映しない）。番号と内容の指紋だけを、この画面の中に覚えておく
    const print = toB64(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(message)))));
    for (const [k, v] of unsure) if (Date.now() - v.at >= 36e5) unsure.delete(k);
    const again = unsure.get(print) || null;
    const now = again ? new Date(again.at) : new Date(), rnd = crypto.getRandomValues(new Uint8Array(8));
    const id = again ? again.id : now.toISOString().replace(/[-:.]/g, "") + "-" + [...rnd].map((x) => x.toString(16).padStart(2, "0")).join("");
    const full = { ...message, created_at: now.toISOString() }, iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: boxAad(id) }, await boxKey(), new TextEncoder().encode(JSON.stringify(full)));
    const text = JSON.stringify({ format: "pcc-inbox", v: 1, iv: toB64(iv), ct: toB64(new Uint8Array(ct)) });
    if (text.length > (message.images ? 880000 : 120000)) throw new Error(message.images ? "写真が大きすぎます" : "入力が長すぎます");
    const body = { message: "add", content: btoa(text) };
    for (let i = 0; ; i++) {
      await ensurePrivate();
      unsure.set(print, { id, at: now.getTime() });
      await saveUnsure();      // 送る前に残す（返事の前に画面が閉じられても分かるように）
      const res = await gh("PUT", "/contents/in/" + id + ".json", body);
      if (again && res.status === 422) {
        // 同じ名前がもうある（前の送信が届いていた）ときの返事。ただし422はほかの理由でも返るので、あるかどうかを確かめる（v129・R5-CRITICAL-07）
        const there = await gh("GET", "/contents/in/" + id + ".json");
        if (there.ok) { unsure.delete(print); await saveUnsure(); return { id }; }
        throw new Error("届いたか確かめられません。書いた内容は残してあるので、画面を更新して「PC待ち」に出ていなければ、もう一度送ってください");
      }
      // 返事が来たので、届いたかどうかは分かった。ただし5xxは、受け取ったあとの失敗かもしれないので、番号を覚えておく（v133・R8-HIGH-37）
      // v136（R10-HIGH-64）: 前の送信が届いたか分からない番号は、送れたか「もうある」と分かるまで覚えておく（2回目の403で忘れて、
      // 3回目を別の番号で送り、同じ食事が2食になり得た）
      if (res.ok || (!again && res.status < 500 && (res.status !== 409 || i >= 2))) { unsure.delete(print); await saveUnsure(); }
      if (res.ok) {
        const j = await res.json().catch(() => ({}));
        sentLocal.push({ id, at: Date.now(), message: { ...full, images: undefined }, sha: j.content && j.content.sha });
        return { id };
      }
      if (res.status !== 409 || i >= 2) throw ghError(res.status);   // 409: PCの受け取りと重なった。少し待ってもう一度
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  async function cancel(item) {
    if (!box || !item.sha) throw new Error("少し待ってから、画面を更新してください");
    // v130（R6-HIGH-20）: 消すだけでは、PCが読んだあとだと反映されてしまう。取り消しの依頼も送り、PCが確定する（結果はこの画面に出る）
    await send({ type: "cancel", target: item.id, target_type: item.message && item.message.type });
    await ensurePrivate();
    const res = await gh("DELETE", "/contents/in/" + item.id + ".json", { message: "cancel", sha: item.sha });
    if (!res.ok && res.status !== 404) throw ghError(res.status);
    sentLocal = sentLocal.filter((s) => s.id !== item.id);
    return { requested: true };
  }

  // ---------- app.js から呼ばれる ----------
  let memo = null, lastOffline = false;
  async function load() {
    const r = await loadEnv();
    shownEnv = r.env;
    return attachPhone(r.data);
  }
  async function loadEnv() {
    if (!window.crypto || !crypto.subtle) throw new Error("このブラウザでは暗号化データを開けません（https で開いてください）");
    if (typeof ReadableStream !== "function" || !window.TextDecoder) throw new Error(OLD_BROWSER);
    let env = null, offline = false, fetchError = null;
    try { env = await fetchOnline(); } catch (e) { fetchError = e; }
    if (!env) {
      // 通信できないときだけ、前回保存した暗号文を使う（鍵も保存してあるときだけ開ける）
      env = cachedEnvelope();
      if (!env) {
        const why = fetchError && /^HTTP|形式|大きすぎ|ブラウザ/.test(fetchError.message) ? fetchError.message : "通信できません";
        throw new Error(why + "（オフラインで見られるのは、この端末に鍵を保存しているときの前回の内容だけです）");
      }
      offline = true;
    }
    lastOffline = offline;
    const id = keyId(env);
    let key = memo && memo.id === id ? memo.key : null;
    if (!key) {
      key = await savedKey(id);
      if (key) memo = { id, key };
    }
    if (!key && !offline) {
      // PCでパスフレーズが作り直された（鍵の材料が変わった）: 古い鍵と古い暗号文はすぐに消す
      memo = null;
      await forgetKeys();
      dropCache();
      // 前回の暗号文は残す（鍵を保存しない使い方でも、パスフレーズを入れたあとで比べられる。鍵が変われば読めないだけ）
    }
    if (key) {
      try {
        const data = await decrypt(key, env);
        if (!offline && (await savedKey(id))) cacheEnvelope(env);
        return { data, env };
      } catch (e) {
        memo = null;
        await forgetKeys();
        dropCache();
        if (offline) throw new Error("保存していた内容を開けませんでした。通信できる場所で開き直してください");
        dropSeen();
        return { data: await ask(env, "パスフレーズが変わったようです。新しいパスフレーズを入力してください"), env };
      }
    }
    if (offline) throw new Error("通信できません（この端末には鍵を保存していないため、オフラインでは開けません）");
    return { data: await ask(env, ""), env };
  }

  function afterRender(d) {
    const at = new Date(d.generated_at);
    const hours = (Date.now() - at.getTime()) / 36e5;
    const when = at.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });   // v77: 端末のタイムゾーンに関係なく日本時間
    $("updated").textContent = "PCで作成 " + when + (lastOffline ? "（オフライン）" : "");
    // スマホでは右上の更新時刻が隠れるので、日付の横に「いつの内容か」を出す
    $("date").textContent = when + " 時点" + (lastOffline ? "（オフライン）" : "");
    const banner = $("mobile-banner");
    const msgs = [];
    if (hours >= STALE_HOURS) {
      const ago = hours < 48 ? Math.round(hours) + "時間" : Math.round(hours / 24) + "日";
      msgs.push(`この内容は${ago}前にPCで作られたものです。PCを起動すると自動で新しくなります。`);
    }
    if (lastOffline) msgs.push("通信できないため、前回読み込んだ内容を表示しています。");
    banner.textContent = msgs.join(" ");
    banner.hidden = msgs.length === 0;
    if (msgs.length) document.body.classList.add("has-banner");
  }

  // ---------- 鍵を消す（この端末で見られないようにする） ----------
  function setupLockButton() {
    const b = $("forget");
    if (!b) return;
    b.addEventListener("click", async () => {
      if (!window.confirm("この端末に保存したパスフレーズを消します。次に開くときは入力が必要です。よろしいですか？")) return;
      // v137（R11-MEDIUM-108）: 消せなかったのに読み込み直すと、消したつもりの鍵で次も開ける
      try { await idb("readwrite", (s) => s.clear()); } catch (e) {
        window.alert("この端末の鍵を消せませんでした。もう一度押すか、ブラウザの設定でこのサイトのデータを消してください");
        return;
      }
      memo = null;
      dropCache();
      dropSeen();
      try { localStorage.removeItem(UNSURE); } catch (e) { /* noop */ }
      location.reload();
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", setupLockButton);
  else setupLockButton();

  // スマホでは右上の表示が隠れるので、失敗したことを画面の上のお知らせに出す
  function onError(e) {
    const banner = $("mobile-banner");
    banner.textContent = "読み込めませんでした：" + (e && e.message ? e.message : "不明なエラー");
    banner.hidden = false;
    document.body.classList.add("has-banner");
  }

  window.PCCSource = { load, afterRender, onError, seenLoad, seenSave, send, cancel };
})();
