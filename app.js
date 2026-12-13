(function () {
  "use strict";

  const CFG_KEY = "as_fsrs_cfg_v1";
  const PROFILES_KEY = "as_fsrs_profiles_v1";
  const ACTIVE_USER_KEY = "as_fsrs_active_user_v1";
  const DATA_CACHE_KEY = "as_fsrs_data_cache_v1";
  const STATE_PREFIX = "as_fsrs_user_state_v1::";
  const QUEUE_PREFIX = "as_fsrs_sync_queue_v1::";
  const USER_CFG_PREFIX = "as_fsrs_user_cfg_v1::";

  const DEFAULT_USER_CFG = {
    desiredRetention: 0.92,
    examDate: "",
    newPerDay: 30,
    strictLearning: true,
    activeRecall: false,
    shuffleOptions: true
  };

  let cfg = loadJson(CFG_KEY, {
    apiUrl: "",
    token: "",
    dark: false
  });

  let activeUser = localStorage.getItem(ACTIVE_USER_KEY) || "";
  let userCfg = { ...DEFAULT_USER_CFG };

  let QUESTIONS = [];
  let REVIEW_NEEDED = [];
  let cardsMap = {}; // question_id -> FSRS card + bookmarked + updated_at
  let syncQueue = { states: {}, logs: [] };
  let syncTimer = null;
  let isSyncing = false;
  let lastBootstrapOk = false;

  // Study runtime
  let studyQueue = [];
  let currentItem = null; // { q, card, displayOptions, answered, isCorrect, revealed, startedAt }
  let cramMode = false;
  let leechOnly = false;
  let extraNewUnlocked = 0;

  // Exam runtime
  let examItems = [];
  let examAnswers = {};
  let examIdx = 0;
  let examStartTs = 0;
  let examTimerId = null;
  let examWrongOnly = false;

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  }
  function saveJson(key, val) {
    localStorage.setItem(key, JSON.stringify(val));
  }

  function userSlug(name) {
    return String(name || "guest").trim().toLowerCase();
  }

  function getProfiles() {
    const list = loadJson(PROFILES_KEY, []);
    return Array.isArray(list) ? list : [];
  }

  function ensureProfile(name) {
    const clean = String(name || "").trim();
    if (!clean) return "";
    const profiles = getProfiles();
    const slug = userSlug(clean);
    const existing = profiles.find(p => userSlug(p) === slug);
    if (existing) return existing;
    profiles.push(clean);
    saveJson(PROFILES_KEY, profiles);
    return clean;
  }

  function decodeBase64Url(b64u) {
    try {
      const b64 = b64u.replace(/-/g, "+").replace(/\//g, "/") + "===".slice((b64u.length + 3) % 4);
      return decodeURIComponent(escape(atob(b64)));
    } catch { return ""; }
  }
  function encodeBase64Url(str) {
    const b64 = btoa(unescape(encodeURIComponent(str)));
    return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function parseUrlParams() {
    let urlUser = "";
    const searchParams = new URLSearchParams(window.location.search || "");
    if (searchParams.get("user")) {
      urlUser = searchParams.get("user").trim();
    }

    const hash = window.location.hash || "";
    if (hash && hash.length >= 2) {
      const params = new URLSearchParams(hash.slice(1));
      let changed = false;
      const apiB64 = params.get("api");
      if (apiB64) {
        const decoded = decodeBase64Url(apiB64);
        if (decoded.startsWith("http")) {
          cfg.apiUrl = decoded;
          changed = true;
        }
      }
      const tok = params.get("token");
      if (tok) {
        cfg.token = tok.trim();
        changed = true;
      }
      if (params.get("user")) {
        urlUser = params.get("user").trim();
      }
      if (changed) {
        saveJson(CFG_KEY, cfg);
        try {
          history.replaceState(null, "", window.location.pathname + window.location.search);
        } catch {}
      }
    }

    if (urlUser) {
      activeUser = ensureProfile(urlUser);
      localStorage.setItem(ACTIVE_USER_KEY, activeUser);
    } else if (activeUser) {
      activeUser = ensureProfile(activeUser);
    }
  }

  function stateStorageKey(name = activeUser) {
    return STATE_PREFIX + userSlug(name);
  }
  function queueStorageKey(name = activeUser) {
    return QUEUE_PREFIX + userSlug(name);
  }
  function userCfgStorageKey(name = activeUser) {
    return USER_CFG_PREFIX + userSlug(name);
  }

  function loadLocalUserState() {
    if (!activeUser) {
      cardsMap = {};
      syncQueue = { states: {}, logs: [] };
      userCfg = { ...DEFAULT_USER_CFG };
      return;
    }
    cardsMap = loadJson(stateStorageKey(), {});
    syncQueue = loadJson(queueStorageKey(), { states: {}, logs: [] });
    userCfg = { ...DEFAULT_USER_CFG, ...loadJson(userCfgStorageKey(), {}) };
  }

  function saveLocalUserState() {
    if (!activeUser) return;
    saveJson(stateStorageKey(), cardsMap);
    saveJson(queueStorageKey(), syncQueue);
  }

  function saveUserCfg() {
    if (!activeUser) return;
    saveJson(userCfgStorageKey(), userCfg);
  }

  function updateUserUI() {
    document.getElementById("userBadge").textContent = activeUser ? `👤 ${activeUser} ▾` : "👤 Chọn tên ▾";
    document.getElementById("activeRecallBtn").textContent = `🙈 Che đáp án: ${userCfg.activeRecall ? "BẬT" : "TẮT"}`;
    document.getElementById("shuffleOptBtn").textContent = `🔀 Trộn A/B/C/D: ${userCfg.shuffleOptions ? "BẬT" : "TẮT"}`;
    document.getElementById("resetUserBtn").textContent = activeUser ? `🗑️ Xóa tiến độ của ${activeUser}` : "🗑️ Xóa tiến độ";
  }

  function switchUser(name) {
    const resolved = ensureProfile(name);
    if (!resolved) return;
    saveLocalUserState();
    saveUserCfg();

    activeUser = resolved;
    localStorage.setItem(ACTIVE_USER_KEY, activeUser);
    loadLocalUserState();

    // Reset transient study UI state so zero data leaks between profiles
    currentItem = null;
    cramMode = false;
    leechOnly = false;
    extraNewUnlocked = 0;
    document.getElementById("cramBtn").classList.remove("primary");
    document.getElementById("leechToggleBtn").classList.remove("primary");

    updateUserUI();
    updateDashboardStats();
    loadNextStudyCard();
    if (!document.getElementById("tab-analytics").classList.contains("hidden")) {
      renderAnalytics();
    }
  }

  function setSyncBadge(mode, text) {
    const el = document.getElementById("syncBadge");
    el.className = "badge " + (mode === "ok" ? "green" : mode === "busy" ? "amber" : mode === "err" ? "red" : "");
    el.textContent = text;
  }

  async function bootstrapFromServer() {
    if (Array.isArray(window.BUNDLED_QUIZ_DATA) && window.BUNDLED_QUIZ_DATA.length) {
      QUESTIONS = window.BUNDLED_QUIZ_DATA;
    }
    if (Array.isArray(window.BUNDLED_REVIEW_DATA)) {
      REVIEW_NEEDED = window.BUNDLED_REVIEW_DATA;
    }

    const cached = loadJson(DATA_CACHE_KEY, null);
    if (!QUESTIONS.length && cached && Array.isArray(cached.questions)) {
      QUESTIONS = cached.questions;
      REVIEW_NEEDED = cached.review_needed || [];
    }

    if (!cfg.apiUrl || !cfg.token || !activeUser) {
      lastBootstrapOk = false;
      setSyncBadge("ok", `💾 Lưu riêng trên máy (${QUESTIONS.length} câu)`);
      return;
    }

    setSyncBadge("busy", "🟡 Đang kết nối Sheet...");
    try {
      const url = `${cfg.apiUrl}?action=bootstrap&token=${encodeURIComponent(cfg.token)}&user=${encodeURIComponent(activeUser)}`;
      const res = await fetch(url, { redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const txt = await res.text();
      const data = JSON.parse(txt);
      if (!data.ok) throw new Error(data.error || "API error");

      lastBootstrapOk = true;
      if (Array.isArray(data.questions) && data.questions.length) QUESTIONS = data.questions;
      if (Array.isArray(data.review_needed)) REVIEW_NEEDED = data.review_needed;
      saveJson(DATA_CACHE_KEY, { questions: QUESTIONS, review_needed: REVIEW_NEEDED, ts: Date.now() });

      for (const s of data.states || []) {
        const local = cardsMap[s.question_id];
        if (!local || (s.updated_at || 0) > (local.updated_at || 0)) {
          cardsMap[s.question_id] = s;
        }
      }
      saveLocalUserState();
      const pendingCount = Object.keys(syncQueue.states).length + syncQueue.logs.length;
      setSyncBadge(pendingCount ? "busy" : "ok", pendingCount ? `🟡 Chờ đồng bộ (${pendingCount})` : "🟢 Đã đồng bộ Sheet");
    } catch (err) {
      console.warn("Bootstrap fallback to local:", err);
      lastBootstrapOk = false;
      setSyncBadge("ok", `💾 Lưu riêng trên máy (${QUESTIONS.length} câu)`);
    }
  }

  async function flushSync() {
    if (!cfg.apiUrl || !cfg.token || !activeUser || isSyncing) return;
    const stateList = Object.values(syncQueue.states);
    const logList = [...syncQueue.logs];
    if (!stateList.length && !logList.length) {
      if (!lastBootstrapOk) return;
      setSyncBadge("ok", "🟢 Đã đồng bộ Sheet");
      return;
    }

    isSyncing = true;
    setSyncBadge("busy", `🟡 Đang đồng bộ (${stateList.length})...`);
    try {
      const res = await fetch(cfg.apiUrl, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
          action: "sync",
          token: cfg.token,
          user_id: activeUser,
          states: stateList,
          logs: logList
        }),
        redirect: "follow"
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.error || "Sync failed");

      for (const s of stateList) {
        const cur = syncQueue.states[s.question_id];
        if (cur && cur.updated_at <= s.updated_at) {
          delete syncQueue.states[s.question_id];
        }
      }
      syncQueue.logs.splice(0, logList.length);
      saveLocalUserState();
      setSyncBadge("ok", "🟢 Đã đồng bộ Sheet");
    } catch (err) {
      console.warn("Sync fallback to local:", err);
      setSyncBadge("ok", `💾 Lưu riêng trên máy (${QUESTIONS.length} câu)`);
    } finally {
      isSyncing = false;
    }
  }

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(flushSync, 2200);
  }

  function getCard(qid) {
    return cardsMap[qid] || { ...FSRS.createEmptyCard(Date.now()), question_id: qid, bookmarked: false, updated_at: 0 };
  }

  function todayReviewedNewCount() {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const ts0 = startOfDay.getTime();
    let count = 0;
    for (const c of Object.values(cardsMap)) {
      if (c.reps === 1 && c.last_review >= ts0) count++;
    }
    return count;
  }

  function populateCategories() {
    const cats = Array.from(new Set(QUESTIONS.map(q => q.category || "Aircraft & Cabin Safety"))).sort();
    for (const selId of ["studyCategory", "examCategory"]) {
      const sel = document.getElementById(selId);
      const prev = sel.value;
      sel.innerHTML = '<option value="all">Tất cả chuyên đề</option>';
      for (const c of cats) {
        const opt = document.createElement("option");
        opt.value = c;
        opt.textContent = c;
        sel.appendChild(opt);
      }
      if (cats.includes(prev)) sel.value = prev;
    }
  }

  function updateDashboardStats() {
    const now = Date.now();
    let due = 0, newTotal = 0, mature = 0, leech = 0;
    const allCards = [];
    for (const q of QUESTIONS) {
      const c = getCard(q.id);
      allCards.push(c);
      if (c.state === FSRS.STATE.NEW) newTotal++;
      else {
        if (c.due <= now) due++;
        if (c.stability >= 7) mature++;
        if (FSRS.isLeech(c)) leech++;
      }
    }
    const newLimit = (userCfg.newPerDay || 30) + extraNewUnlocked;
    const newLeft = Math.min(newTotal, Math.max(0, newLimit - todayReviewedNewCount()));
    document.getElementById("stDue").textContent = due;
    document.getElementById("stNewLeft").textContent = newLeft;
    document.getElementById("stMature").textContent = `${mature}/${QUESTIONS.length}`;
    document.getElementById("stLeech").textContent = leech;

    const targetDate = userCfg.examDate || (now + 7 * 86400000);
    document.getElementById("stReadiness").textContent = FSRS.predictExamReadiness(allCards, targetDate, now) + "%";
  }

  function buildStudyQueue() {
    const now = Date.now();
    const cat = document.getElementById("studyCategory").value;
    const filtered = QUESTIONS.filter(q => cat === "all" || q.category === cat);

    if (cramMode) {
      studyQueue = shuffle(filtered).slice(0, 40);
      return;
    }

    if (leechOnly) {
      studyQueue = filtered.filter(q => FSRS.isLeech(getCard(q.id)));
      return;
    }

    const learningDue = [];
    const reviewDue = [];
    const newCards = [];

    for (const q of filtered) {
      const c = getCard(q.id);
      if (c.state === FSRS.STATE.NEW) {
        newCards.push(q);
      } else if (c.due <= now) {
        if (c.state === FSRS.STATE.LEARNING || c.state === FSRS.STATE.RELEARNING) {
          learningDue.push({ q, due: c.due });
        } else {
          reviewDue.push({ q, r: FSRS.retrievability(c, now) });
        }
      }
    }

    learningDue.sort((a, b) => a.due - b.due);
    reviewDue.sort((a, b) => a.r - b.r);

    const newLimit = (userCfg.newPerDay || 30) + extraNewUnlocked;
    const newAllowance = Math.max(0, newLimit - todayReviewedNewCount());

    studyQueue = [
      ...learningDue.map(x => x.q),
      ...reviewDue.map(x => x.q),
      ...newCards.slice(0, newAllowance)
    ];
  }

  function shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function loadNextStudyCard() {
    buildStudyQueue();
    updateDashboardStats();

    const doneBox = document.getElementById("queueDoneBox");
    const meta = document.getElementById("studyMeta");
    const rightMeta = document.getElementById("studyRightMeta");
    const qEl = document.getElementById("studyQuestion");
    const optsEl = document.getElementById("studyOptions");
    const fb = document.getElementById("studyFeedback");
    const fsrsPanel = document.getElementById("fsrsPanel");
    const cover = document.getElementById("recallCover");

    fb.className = "feedback hidden";
    fsrsPanel.classList.add("hidden");

    if (!QUESTIONS.length) {
      qEl.textContent = "Đang chờ dữ liệu câu hỏi...";
      optsEl.innerHTML = "";
      doneBox.classList.add("hidden");
      cover.classList.add("hidden");
      return;
    }

    if (!studyQueue.length) {
      currentItem = null;
      meta.innerHTML = "";
      rightMeta.innerHTML = "";
      qEl.textContent = "";
      optsEl.innerHTML = "";
      cover.classList.add("hidden");
      doneBox.classList.remove("hidden");
      return;
    }

    doneBox.classList.add("hidden");
    const q = studyQueue[0];
    const card = getCard(q.id);
    const displayOptions = userCfg.shuffleOptions ? shuffle(q.options) : [...q.options];

    currentItem = {
      q,
      card,
      displayOptions,
      answered: false,
      isCorrect: false,
      revealed: !userCfg.activeRecall,
      startedAt: Date.now()
    };

    const rPct = card.state === FSRS.STATE.NEW ? "Mới" : `R: ${Math.round(FSRS.retrievability(card, Date.now()) * 100)}%`;
    meta.innerHTML = `
      <span class="badge blue">${q.id}</span>
      <span class="badge purple">${escapeHtml(q.category || "General")}</span>
      <span class="badge">${rPct} · S:${card.stability || 0}d · D:${card.difficulty || 0}</span>
      ${FSRS.isLeech(card) ? '<span class="badge red">🩸 Leech</span>' : ""}
      ${cramMode ? '<span class="badge amber">⚡ Cram</span>' : ""}
    `;
    rightMeta.innerHTML = `<span class="badge">Còn ${studyQueue.length} câu</span> <span class="badge">📷 ${(q.source_file || "").replace("images/", "")}</span>`;

    qEl.textContent = q.question;
    renderStudyOptions();
  }

  function renderStudyOptions() {
    const optsEl = document.getElementById("studyOptions");
    const cover = document.getElementById("recallCover");
    optsEl.innerHTML = "";
    if (!currentItem) return;

    if (!currentItem.revealed) {
      cover.classList.remove("hidden");
      return;
    }
    cover.classList.add("hidden");

    const keys = ["A", "B", "C", "D", "E", "F"];
    currentItem.displayOptions.forEach((opt, i) => {
      const btn = document.createElement("button");
      btn.className = "opt-btn";
      btn.innerHTML = `<span class="opt-key">${keys[i] || i + 1}</span><span></span>`;
      btn.querySelector("span:last-child").textContent = opt;
      btn.onclick = () => selectStudyOption(i);
      optsEl.appendChild(btn);
    });
  }

  function selectStudyOption(idx) {
    if (!currentItem || currentItem.answered) return;
    currentItem.answered = true;
    const { q, card, displayOptions } = currentItem;
    const chosen = displayOptions[idx];
    const isCorrect = chosen === q.correct_answer;
    currentItem.isCorrect = isCorrect;

    document.querySelectorAll("#studyOptions .opt-btn").forEach((b, i) => {
      b.disabled = true;
      if (displayOptions[i] === q.correct_answer) b.classList.add("correct");
      else if (i === idx && !isCorrect) b.classList.add("wrong");
    });

    const fb = document.getElementById("studyFeedback");
    fb.className = "feedback " + (isCorrect ? "ok" : "bad");
    fb.innerHTML = isCorrect
      ? `<b>✅ Chính xác!</b>${q.note ? `<div class="hint" style="margin-top:4px;">${escapeHtml(q.note)}</div>` : ""}`
      : `<b>❌ Sai rồi!</b> Đáp án đúng: <b>${escapeHtml(q.correct_answer)}</b>`;

    renderFsrsRatingButtons(card, isCorrect);
  }

  function renderFsrsRatingButtons(card, isCorrect) {
    const panel = document.getElementById("fsrsPanel");
    const grid = document.getElementById("fsrsButtons");
    panel.classList.remove("hidden");
    grid.innerHTML = "";

    const previews = FSRS.previewIntervals(card, Date.now(), {
      desiredRetention: userCfg.desiredRetention,
      examDate: userCfg.examDate,
      strictLearning: userCfg.strictLearning
    });

    const meta = [
      { rating: FSRS.RATING.AGAIN, title: "1 · Quên (Again)", cls: "rate-1" },
      { rating: FSRS.RATING.HARD, title: "2 · Khó (Hard)", cls: "rate-2" },
      { rating: FSRS.RATING.GOOD, title: "3 · Nhớ (Good)", cls: "rate-3" },
      { rating: FSRS.RATING.EASY, title: "4 · Rất dễ (Easy)", cls: "rate-4" }
    ];

    meta.forEach(m => {
      const b = document.createElement("button");
      b.className = `rate-btn ${m.cls}`;
      b.innerHTML = `<span>${m.title}</span><small>${previews[m.rating].label}</small>`;
      if (!isCorrect && m.rating !== FSRS.RATING.AGAIN) {
        b.disabled = true;
        b.title = "Trả lời sai phải chọn Quên (Again) để FSRS ôn lại kỹ";
      }
      b.onclick = () => submitFsrsRating(m.rating);
      grid.appendChild(b);
    });
  }

  function submitFsrsRating(rating) {
    if (!currentItem || !currentItem.answered) return;
    if (!activeUser) {
      openWelcomeModal();
      return;
    }
    const now = Date.now();
    const { q, card, isCorrect, startedAt } = currentItem;
    const next = FSRS.scheduleCard(card, rating, now, {
      desiredRetention: userCfg.desiredRetention,
      examDate: userCfg.examDate,
      strictLearning: userCfg.strictLearning
    });
    const updated = {
      ...next,
      user_id: activeUser,
      question_id: q.id,
      bookmarked: Boolean(card.bookmarked),
      updated_at: now
    };
    cardsMap[q.id] = updated;
    syncQueue.states[q.id] = updated;
    syncQueue.logs.push({
      timestamp: new Date(now).toISOString(),
      user_id: activeUser,
      question_id: q.id,
      rating,
      is_correct: isCorrect,
      response_ms: Math.max(0, now - startedAt),
      state_before: card.state,
      stability_after: updated.stability,
      difficulty_after: updated.difficulty,
      scheduled_days: updated.scheduled_days,
      mode: cramMode ? "cram" : "fsrs"
    });
    saveLocalUserState();
    scheduleSync();
    loadNextStudyCard();
  }

  // EXAM MODE
  function startExam() {
    const cat = document.getElementById("examCategory").value;
    let pool = QUESTIONS.filter(q => cat === "all" || q.category === cat);
    if (!pool.length) return;
    if (document.getElementById("examShuffleQ").checked) pool = shuffle(pool);
    const val = document.getElementById("examCount").value;
    const count = val === "all" ? pool.length : Math.min(pool.length, parseInt(val, 10));
    const shufOpt = document.getElementById("examShuffleOpt").checked;

    examItems = pool.slice(0, count).map(q => ({
      ...q,
      displayOptions: shufOpt ? shuffle(q.options) : [...q.options]
    }));
    examAnswers = {};
    examIdx = 0;
    examStartTs = Date.now();
    clearInterval(examTimerId);
    examTimerId = setInterval(() => {
      const sec = Math.floor((Date.now() - examStartTs) / 1000);
      document.getElementById("examTimer").textContent =
        `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
    }, 1000);

    document.getElementById("examSetup").classList.add("hidden");
    document.getElementById("examResult").classList.add("hidden");
    document.getElementById("examActive").classList.remove("hidden");
    renderExamQ();
  }

  function renderExamQ() {
    const q = examItems[examIdx];
    document.getElementById("examProgress").textContent = `Câu ${examIdx + 1}/${examItems.length}`;
    document.getElementById("examMeta").innerHTML = `<span class="badge blue">${q.id}</span> <span class="badge purple">${escapeHtml(q.category)}</span>`;
    document.getElementById("examQuestion").textContent = q.question;

    const optsEl = document.getElementById("examOptions");
    optsEl.innerHTML = "";
    const keys = ["A", "B", "C", "D", "E", "F"];
    q.displayOptions.forEach((opt, i) => {
      const b = document.createElement("button");
      b.className = "opt-btn" + (examAnswers[q.id] === opt ? " selected" : "");
      b.innerHTML = `<span class="opt-key">${keys[i] || i + 1}</span><span></span>`;
      b.querySelector("span:last-child").textContent = opt;
      b.onclick = () => { examAnswers[q.id] = opt; renderExamQ(); };
      optsEl.appendChild(b);
    });

    const grid = document.getElementById("examNavGrid");
    grid.innerHTML = "";
    examItems.forEach((it, i) => {
      const cell = document.createElement("button");
      cell.className = "nav-cell" + (i === examIdx ? " current" : "") + (examAnswers[it.id] ? " answered" : "");
      cell.textContent = i + 1;
      cell.onclick = () => { examIdx = i; renderExamQ(); };
      grid.appendChild(cell);
    });
  }

  function submitExam() {
    clearInterval(examTimerId);
    let correct = 0;
    const wrongList = [];
    examItems.forEach(q => {
      if (examAnswers[q.id] === q.correct_answer) correct++;
      else wrongList.push(q);
    });
    const pct = Math.round((correct / examItems.length) * 100);
    document.getElementById("examScoreTitle").textContent = `Kết quả: ${correct}/${examItems.length} (${pct}%)`;
    document.getElementById("examScoreSub").textContent = `Thời gian: ${document.getElementById("examTimer").textContent} — ${pct >= 80 ? "🎉 Đạt chuẩn (≥80%)" : "⚠️ Cần ôn lại các câu sai"}`;
    document.getElementById("pushExamToFsrsBtn").onclick = () => {
      const now = Date.now();
      wrongList.forEach(q => {
        const prev = getCard(q.id);
        const next = FSRS.scheduleCard(prev, FSRS.RATING.AGAIN, now, {
          desiredRetention: userCfg.desiredRetention,
          examDate: userCfg.examDate,
          strictLearning: userCfg.strictLearning
        });
        const upd = { ...next, user_id: activeUser, question_id: q.id, bookmarked: Boolean(prev.bookmarked), updated_at: now };
        cardsMap[q.id] = upd;
        syncQueue.states[q.id] = upd;
      });
      saveLocalUserState();
      scheduleSync();
      switchTab("study");
      loadNextStudyCard();
    };
    examWrongOnly = false;
    renderExamReview();
    document.getElementById("examActive").classList.add("hidden");
    document.getElementById("examResult").classList.remove("hidden");
  }

  function renderExamReview() {
    const box = document.getElementById("examReviewList");
    box.innerHTML = "";
    examItems.forEach((q, idx) => {
      const chosen = examAnswers[q.id] || "(Bỏ trống)";
      const ok = chosen === q.correct_answer;
      if (examWrongOnly && ok) return;
      const div = document.createElement("div");
      div.className = "review-item";
      div.innerHTML = `
        <span class="badge ${ok ? "green" : "red"}">Câu ${idx + 1} (${q.id}) — ${ok ? "Đúng" : "Sai"}</span>
        <div style="font-weight:600; margin:6px 0;">${escapeHtml(q.question)}</div>
        <div style="font-size:0.9rem;">Bạn chọn: <b style="color:${ok ? "var(--green)" : "var(--red)"}">${escapeHtml(chosen)}</b></div>
        ${!ok ? `<div style="font-size:0.9rem;">Đáp án đúng: <b style="color:var(--green)">${escapeHtml(q.correct_answer)}</b></div>` : ""}
      `;
      box.appendChild(div);
    });
  }

  // ANALYTICS
  function renderAnalytics() {
    const now = Date.now();
    const DAY = 86400000;
    const buckets = [0, 0, 0, 0, 0, 0, 0];
    const catMap = {};

    for (const q of QUESTIONS) {
      const cat = q.category || "Aircraft & Cabin Safety";
      if (!catMap[cat]) catMap[cat] = { total: 0, learned: 0, rSum: 0, leech: 0 };
      catMap[cat].total++;
      const c = getCard(q.id);
      if (c.state !== FSRS.STATE.NEW) {
        catMap[cat].learned++;
        catMap[cat].rSum += FSRS.retrievability(c, now);
        if (FSRS.isLeech(c)) catMap[cat].leech++;
        const dIdx = Math.max(0, Math.floor((c.due - now) / DAY));
        if (dIdx < 7) buckets[dIdx]++;
      }
    }

    const maxB = Math.max(1, ...buckets);
    const chartEl = document.getElementById("forecastChart");
    chartEl.innerHTML = `
      <div style="display:flex; align-items:flex-end; gap:10px; height:120px; padding-top:14px;">
        ${buckets.map((cnt, i) => {
          const h = Math.round((cnt / maxB) * 85);
          return `<div style="flex:1; text-align:center;">
            <div style="font-size:0.78rem; font-weight:700;">${cnt}</div>
            <div style="height:${Math.max(4, h)}px; background:var(--primary); border-radius:6px 6px 0 0; margin:4px auto 0; max-width:38px;"></div>
            <div class="hint">${i === 0 ? "Hôm nay" : "+" + i + "d"}</div>
          </div>`;
        }).join("")}
      </div>
    `;

    const tbody = document.getElementById("catTableBody");
    tbody.innerHTML = "";
    Object.entries(catMap).sort((a, b) => a[0].localeCompare(b[0])).forEach(([cat, st]) => {
      const avgR = st.learned ? Math.round((st.rSum / st.learned) * 100) : 0;
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><b>${escapeHtml(cat)}</b></td>
        <td>${st.total}</td>
        <td>${st.learned}</td>
        <td><div class="bar-track"><div class="bar-fill" style="width:${avgR}%"></div></div><small>${avgR}%</small></td>
        <td>${st.leech ? `<span class="badge red">${st.leech}</span>` : "0"}</td>
        <td><button class="small">Luyện ngay</button></td>
      `;
      tr.querySelector("button").onclick = () => {
        document.getElementById("studyCategory").value = cat;
        switchTab("study");
        loadNextStudyCard();
      };
      tbody.appendChild(tr);
    });
  }

  // LOOKUP
  function renderLookup() {
    const kw = document.getElementById("lookupSearch").value.trim().toLowerCase();
    const type = document.getElementById("lookupType").value;
    const box = document.getElementById("lookupList");
    box.innerHTML = "";

    const list = type === "questions" ? QUESTIONS : REVIEW_NEEDED;
    const matches = list.filter(it => {
      if (!kw) return true;
      return JSON.stringify(it).toLowerCase().includes(kw);
    }).slice(0, 60);

    if (!matches.length) {
      box.innerHTML = '<div class="card">Không tìm thấy kết quả phù hợp.</div>';
      return;
    }

    matches.forEach(it => {
      const div = document.createElement("div");
      div.className = "review-item";
      if (type === "questions") {
        div.innerHTML = `
          <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
            <span class="badge blue">${it.id}</span>
            <span class="badge purple">${escapeHtml(it.category || "")}</span>
            <span class="badge">📷 ${(it.source_files || []).map(x => x.replace("images/", "")).join(", ")}</span>
          </div>
          <div style="font-weight:600; margin-bottom:4px;">${escapeHtml(it.question)}</div>
          <div style="font-size:0.9rem; color:var(--green);">Đáp án: <b>${escapeHtml(it.correct_answer)}</b></div>
        `;
      } else {
        div.innerHTML = `
          <span class="badge amber">${escapeHtml(it.reason)} · ${escapeHtml(it.quiz_id || "")}</span>
          <div style="font-weight:600; margin:6px 0;">${escapeHtml(it.question)}</div>
          <div style="font-size:0.9rem;">Hiện tại: <b>${escapeHtml(it.chosen_or_current || "(Trống)")}</b></div>
          <div class="hint">${escapeHtml(it.details || "")}</div>
        `;
      }
      box.appendChild(div);
    });
  }

  // WELCOME & SETUP MODALS
  function openWelcomeModal() {
    const box = document.getElementById("welcomeQuickProfiles");
    box.innerHTML = "";
    getProfiles().forEach(p => {
      const b = document.createElement("button");
      b.className = "small";
      const st = loadJson(stateStorageKey(p), {});
      const doneCount = Object.keys(st).length;
      b.textContent = `👤 ${p} (${doneCount}/${QUESTIONS.length})`;
      b.onclick = () => {
        switchUser(p);
        document.getElementById("welcomeModal").classList.remove("open");
      };
      box.appendChild(b);
    });
    document.getElementById("welcomeModal").classList.add("open");
    setTimeout(() => document.getElementById("welcomeNameInput").focus(), 50);
  }

  function renderProfileChips() {
    const box = document.getElementById("profileChips");
    box.innerHTML = "";
    const profiles = getProfiles();
    if (!profiles.length) {
      box.innerHTML = '<span class="hint">Chưa có hồ sơ nào trên máy.</span>';
      return;
    }
    profiles.forEach(p => {
      const isAct = userSlug(p) === userSlug(activeUser);
      const st = loadJson(stateStorageKey(p), {});
      const doneCount = Object.keys(st).length;
      const b = document.createElement("button");
      b.className = "small" + (isAct ? " primary" : "");
      b.textContent = `${isAct ? "✓ " : ""}${p} (${doneCount}/${QUESTIONS.length})`;
      b.onclick = () => {
        switchUser(p);
        renderProfileChips();
        fillUserCfgFields();
      };
      box.appendChild(b);
    });
  }

  function fillUserCfgFields() {
    document.getElementById("cfgRetention").value = String(userCfg.desiredRetention || 0.92);
    document.getElementById("cfgExamDate").value = userCfg.examDate || "";
    document.getElementById("cfgNewPerDay").value = userCfg.newPerDay || 30;
    document.getElementById("cfgStrict").checked = userCfg.strictLearning !== false;
  }

  function openSetupModal() {
    renderProfileChips();
    fillUserCfgFields();
    document.getElementById("cfgApiUrl").value = cfg.apiUrl || "";
    document.getElementById("cfgToken").value = cfg.token || "";
    updateShareLinkBox();
    document.getElementById("setupModal").classList.add("open");
  }

  function updateShareLinkBox() {
    const api = document.getElementById("cfgApiUrl").value.trim() || cfg.apiUrl;
    const tok = document.getElementById("cfgToken").value.trim() || cfg.token;
    const base = window.location.origin + window.location.pathname;
    document.getElementById("shareLinkBox").value = (api && tok)
      ? `${base}#api=${encodeBase64Url(api)}&token=${encodeURIComponent(tok)}`
      : base;
  }

  function switchTab(name) {
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === name));
    ["study", "exam", "analytics", "lookup"].forEach(t => document.getElementById("tab-" + t).classList.toggle("hidden", t !== name));
    if (name === "analytics") renderAnalytics();
    if (name === "lookup") renderLookup();
  }

  async function boot() {
    parseUrlParams();
    if (cfg.dark) document.body.classList.add("dark");
    loadLocalUserState();
    updateUserUI();

    if (Array.isArray(window.BUNDLED_QUIZ_DATA) && window.BUNDLED_QUIZ_DATA.length) {
      QUESTIONS = window.BUNDLED_QUIZ_DATA;
    }
    if (Array.isArray(window.BUNDLED_REVIEW_DATA)) {
      REVIEW_NEEDED = window.BUNDLED_REVIEW_DATA;
    }
    populateCategories();
    updateDashboardStats();
    loadNextStudyCard();

    if (!activeUser) {
      openWelcomeModal();
    }

    await bootstrapFromServer();
    populateCategories();
    updateDashboardStats();
    loadNextStudyCard();

    if (lastBootstrapOk && (Object.keys(syncQueue.states).length || syncQueue.logs.length)) {
      flushSync();
    }
  }

  // EVENT BINDINGS
  document.querySelectorAll(".tab-btn").forEach(b => b.onclick = () => switchTab(b.dataset.tab));
  document.getElementById("userBadge").onclick = openSetupModal;
  document.getElementById("settingsBtn").onclick = openSetupModal;
  document.getElementById("closeModalBtn").onclick = () => document.getElementById("setupModal").classList.remove("open");
  document.getElementById("cfgApiUrl").oninput = updateShareLinkBox;
  document.getElementById("cfgToken").oninput = updateShareLinkBox;

  document.getElementById("welcomeStartBtn").onclick = () => {
    const val = document.getElementById("welcomeNameInput").value.trim();
    if (!val) return alert("Vui lòng nhập tên của bạn để lưu tiến độ riêng!");
    switchUser(val);
    document.getElementById("welcomeModal").classList.remove("open");
  };
  document.getElementById("welcomeNameInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") document.getElementById("welcomeStartBtn").click();
  });

  document.getElementById("addProfileBtn").onclick = () => {
    const val = document.getElementById("newProfileInput").value.trim();
    if (!val) return;
    switchUser(val);
    document.getElementById("newProfileInput").value = "";
    renderProfileChips();
    fillUserCfgFields();
  };

  document.getElementById("resetUserBtn").onclick = () => {
    if (!activeUser) return;
    if (!confirm(`Xóa toàn bộ tiến độ FSRS của riêng "${activeUser}"? Các người học khác không bị ảnh hưởng.`)) return;
    localStorage.removeItem(stateStorageKey());
    localStorage.removeItem(queueStorageKey());
    loadLocalUserState();
    renderProfileChips();
    updateDashboardStats();
    loadNextStudyCard();
  };

  document.getElementById("saveSetupBtn").onclick = async () => {
    cfg.apiUrl = document.getElementById("cfgApiUrl").value.trim();
    cfg.token = document.getElementById("cfgToken").value.trim();
    saveJson(CFG_KEY, cfg);

    userCfg.desiredRetention = parseFloat(document.getElementById("cfgRetention").value);
    userCfg.examDate = document.getElementById("cfgExamDate").value;
    userCfg.newPerDay = Math.max(5, parseInt(document.getElementById("cfgNewPerDay").value || "30", 10));
    userCfg.strictLearning = document.getElementById("cfgStrict").checked;
    saveUserCfg();

    document.getElementById("setupModal").classList.remove("open");
    await bootstrapFromServer();
    populateCategories();
    loadNextStudyCard();
  };

  document.getElementById("copyShareBtn").onclick = () => {
    const box = document.getElementById("shareLinkBox");
    box.select();
    navigator.clipboard?.writeText(box.value);
    document.getElementById("copyShareBtn").textContent = "✅ Đã copy";
    setTimeout(() => { document.getElementById("copyShareBtn").textContent = "📋 Copy"; }, 1500);
  };

  document.getElementById("syncNowBtn").onclick = flushSync;
  document.getElementById("themeBtn").onclick = () => {
    document.body.classList.toggle("dark");
    cfg.dark = document.body.classList.contains("dark");
    saveJson(CFG_KEY, cfg);
  };

  document.getElementById("studyCategory").onchange = loadNextStudyCard;
  document.getElementById("leechToggleBtn").onclick = (e) => {
    leechOnly = !leechOnly;
    cramMode = false;
    e.target.classList.toggle("primary", leechOnly);
    loadNextStudyCard();
  };
  document.getElementById("activeRecallBtn").onclick = (e) => {
    userCfg.activeRecall = !userCfg.activeRecall;
    saveUserCfg();
    updateUserUI();
    loadNextStudyCard();
  };
  document.getElementById("shuffleOptBtn").onclick = (e) => {
    userCfg.shuffleOptions = !userCfg.shuffleOptions;
    saveUserCfg();
    updateUserUI();
    loadNextStudyCard();
  };
  document.getElementById("cramBtn").onclick = (e) => {
    cramMode = !cramMode;
    leechOnly = false;
    e.target.classList.toggle("primary", cramMode);
    loadNextStudyCard();
  };
  document.getElementById("revealOptionsBtn").onclick = () => {
    if (currentItem) { currentItem.revealed = true; renderStudyOptions(); }
  };
  document.getElementById("addMoreNewBtn").onclick = () => { extraNewUnlocked += 10; loadNextStudyCard(); };
  document.getElementById("unlimitedNewBtn").onclick = () => { extraNewUnlocked += 500; loadNextStudyCard(); };
  document.getElementById("cramDoneBtn").onclick = () => { cramMode = true; document.getElementById("cramBtn").classList.add("primary"); loadNextStudyCard(); };

  document.getElementById("startExamBtn").onclick = startExam;
  document.getElementById("examPrevBtn").onclick = () => { if (examIdx > 0) { examIdx--; renderExamQ(); } };
  document.getElementById("examNextBtn").onclick = () => { if (examIdx < examItems.length - 1) { examIdx++; renderExamQ(); } };
  document.getElementById("examCancelBtn").onclick = () => {
    clearInterval(examTimerId);
    document.getElementById("examActive").classList.add("hidden");
    document.getElementById("examSetup").classList.remove("hidden");
  };
  document.getElementById("examSubmitBtn").onclick = submitExam;
  document.getElementById("examWrongOnlyBtn").onclick = (e) => {
    examWrongOnly = !examWrongOnly;
    e.target.textContent = examWrongOnly ? "Hiện tất cả" : "Chỉ hiện câu sai";
    renderExamReview();
  };
  document.getElementById("examNewBtn").onclick = () => {
    document.getElementById("examResult").classList.add("hidden");
    document.getElementById("examSetup").classList.remove("hidden");
  };

  document.getElementById("lookupSearch").oninput = renderLookup;
  document.getElementById("lookupType").onchange = renderLookup;

  document.getElementById("exportBackupBtn").onclick = () => {
    const blob = new Blob([JSON.stringify({ userId: activeUser, userCfg, cardsMap }, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `fsrs_backup_${activeUser || "user"}.json`;
    a.click();
  };
  document.getElementById("importBackupBtn").onclick = () => document.getElementById("importBackupFile").click();
  document.getElementById("importBackupFile").onchange = (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => {
      try {
        const d = JSON.parse(r.result);
        if (d.cardsMap) cardsMap = d.cardsMap;
        if (d.userCfg) { userCfg = { ...DEFAULT_USER_CFG, ...d.userCfg }; saveUserCfg(); }
        saveLocalUserState();
        updateUserUI();
        loadNextStudyCard();
        alert(`Đã nhập bản sao lưu cho ${activeUser || "học viên"}!`);
      } catch { alert("File JSON không hợp lệ."); }
    };
    r.readAsText(f);
  };

  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    if (document.getElementById("setupModal").classList.contains("open")) return;
    if (document.getElementById("welcomeModal").classList.contains("open")) return;
    if (document.getElementById("tab-study").classList.contains("hidden") || !currentItem) return;

    if (!currentItem.revealed && e.key === " ") {
      e.preventDefault();
      currentItem.revealed = true;
      renderStudyOptions();
      return;
    }

    if (!currentItem.answered && currentItem.revealed) {
      const optMap = { "1": 0, "2": 1, "3": 2, "4": 3, "a": 0, "b": 1, "c": 2, "d": 3 };
      const k = e.key.toLowerCase();
      if (k in optMap && currentItem.displayOptions[optMap[k]] !== undefined) {
        selectStudyOption(optMap[k]);
      }
      return;
    }

    if (currentItem.answered) {
      if (e.key === "1") submitFsrsRating(FSRS.RATING.AGAIN);
      else if (e.key === "2" && currentItem.isCorrect) submitFsrsRating(FSRS.RATING.HARD);
      else if ((e.key === "3" || e.key === "Enter" || e.key === " ") && currentItem.isCorrect) {
        e.preventDefault();
        submitFsrsRating(FSRS.RATING.GOOD);
      } else if (e.key === "4" && currentItem.isCorrect) submitFsrsRating(FSRS.RATING.EASY);
      else if ((e.key === "Enter" || e.key === " ") && !currentItem.isCorrect) {
        e.preventDefault();
        submitFsrsRating(FSRS.RATING.AGAIN);
      }
    }
  });

  window.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushSync();
  });

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  boot();
})();
