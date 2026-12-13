(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.FSRS = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const STATE = { NEW: 0, LEARNING: 1, REVIEW: 2, RELEARNING: 3 };
  const RATING = { AGAIN: 1, HARD: 2, GOOD: 3, EASY: 4 };

  // Official FSRS-5 default 19 parameters
  const DEFAULT_W = [
    0.40255, 1.18385, 3.173, 15.69105,
    7.1949, 0.5345, 1.4604, 0.0046,
    1.54575, 0.1192, 1.01925,
    1.9395, 0.11, 0.29605, 2.2698,
    0.2315, 2.9898,
    0.51655, 0.6621
  ];

  const DECAY = -0.5;
  const FACTOR = 19 / 81;
  const DAY_MS = 86400000;
  const MIN_MS = 60000;

  function clamp(val, min, max) {
    return Math.min(max, Math.max(min, val));
  }

  function createEmptyCard(now = Date.now()) {
    return {
      state: STATE.NEW,
      due: now,
      stability: 0,
      difficulty: 0,
      elapsed_days: 0,
      scheduled_days: 0,
      reps: 0,
      lapses: 0,
      last_review: 0
    };
  }

  function initStability(rating, w = DEFAULT_W) {
    return Math.max(0.1, w[rating - 1]);
  }

  function initDifficulty(rating, w = DEFAULT_W) {
    return clamp(w[4] - Math.exp(w[5] * (rating - 1)) + 1, 1, 10);
  }

  function nextDifficulty(d, rating, w = DEFAULT_W) {
    const nextD = d - w[6] * (rating - 3);
    return clamp(w[7] * initDifficulty(RATING.EASY, w) + (1 - w[7]) * nextD, 1, 10);
  }

  function retrievability(card, now = Date.now()) {
    if (!card || card.state === STATE.NEW || !card.last_review || card.stability <= 0) {
      return 0;
    }
    const elapsedDays = Math.max(0, (now - card.last_review) / DAY_MS);
    return Math.pow(1 + FACTOR * (elapsedDays / card.stability), DECAY);
  }

  function nextInterval(stability, desiredRetention = 0.92, maxInterval = 365) {
    const r = clamp(desiredRetention, 0.7, 0.99);
    const raw = (stability / FACTOR) * (Math.pow(r, 1 / DECAY) - 1);
    return clamp(Math.round(raw), 1, Math.max(1, maxInterval));
  }

  function sameDayStability(s, rating, w = DEFAULT_W) {
    return Math.max(0.1, s * Math.exp(w[17] * (rating - 3 + w[18])));
  }

  function recallStability(d, s, r, rating, w = DEFAULT_W) {
    const hardPenalty = rating === RATING.HARD ? w[15] : 1;
    const easyBonus = rating === RATING.EASY ? w[16] : 1;
    const factor = Math.exp(w[8]) * (11 - d) * Math.pow(s, -w[9]) * (Math.exp(w[10] * (1 - r)) - 1) * hardPenalty * easyBonus;
    return Math.max(0.1, s * (1 + factor));
  }

  function forgetStability(d, s, r, w = DEFAULT_W) {
    const sNew = w[11] * Math.pow(d, -w[12]) * (Math.pow(s + 1, w[13]) - 1) * Math.exp(w[14] * (1 - r));
    return Math.max(0.1, Math.min(s, sNew));
  }

  function resolveMaxInterval(now, maxInterval, examDate) {
    if (!examDate) return maxInterval;
    const examMs = typeof examDate === "number" ? examDate : Date.parse(examDate);
    if (!Number.isFinite(examMs) || examMs <= now) return maxInterval;
    const daysToExam = Math.max(1, Math.floor((examMs - now) / DAY_MS) - 1);
    return Math.min(maxInterval, daysToExam);
  }

  function scheduleCard(card, rating, now = Date.now(), options = {}) {
    const w = options.w || DEFAULT_W;
    const desiredRetention = options.desiredRetention ?? 0.92;
    const strictLearning = options.strictLearning !== undefined ? options.strictLearning : true;
    const effectiveMax = resolveMaxInterval(now, options.maxInterval ?? 365, options.examDate);

    const prev = card ? { ...card } : createEmptyCard(now);
    const elapsedDays = prev.last_review ? Math.max(0, (now - prev.last_review) / DAY_MS) : 0;

    let stability = prev.stability;
    let difficulty = prev.difficulty;
    let state = prev.state;
    let reps = (prev.reps || 0) + 1;
    let lapses = prev.lapses || 0;
    let scheduledDays = 0;
    let due = now;

    if (prev.state === STATE.NEW) {
      stability = initStability(rating, w);
      difficulty = initDifficulty(rating, w);

      if (rating === RATING.AGAIN) {
        state = STATE.LEARNING;
        due = now + 2 * MIN_MS;
      } else if (rating === RATING.HARD) {
        state = STATE.LEARNING;
        due = now + 5 * MIN_MS;
      } else if (rating === RATING.GOOD) {
        if (strictLearning) {
          state = STATE.LEARNING;
          due = now + 10 * MIN_MS;
        } else {
          state = STATE.REVIEW;
          scheduledDays = nextInterval(stability, desiredRetention, effectiveMax);
          due = now + scheduledDays * DAY_MS;
        }
      } else {
        state = STATE.REVIEW;
        scheduledDays = nextInterval(stability, desiredRetention, effectiveMax);
        due = now + scheduledDays * DAY_MS;
      }
    } else if (prev.state === STATE.LEARNING || prev.state === STATE.RELEARNING) {
      if (elapsedDays < 1) {
        stability = sameDayStability(prev.stability, rating, w);
        difficulty = nextDifficulty(prev.difficulty, rating, w);
      } else {
        const r = retrievability(prev, now);
        difficulty = nextDifficulty(prev.difficulty, rating, w);
        stability = rating === RATING.AGAIN
          ? forgetStability(prev.difficulty, prev.stability, r, w)
          : recallStability(prev.difficulty, prev.stability, r, rating, w);
      }

      if (rating === RATING.AGAIN) {
        state = prev.state;
        due = now + 2 * MIN_MS;
      } else if (rating === RATING.HARD) {
        state = prev.state;
        due = now + 6 * MIN_MS;
      } else {
        state = STATE.REVIEW;
        scheduledDays = nextInterval(stability, desiredRetention, effectiveMax);
        due = now + scheduledDays * DAY_MS;
      }
    } else {
      // REVIEW
      const r = retrievability(prev, now);
      difficulty = nextDifficulty(prev.difficulty, rating, w);
      if (elapsedDays < 1) {
        stability = sameDayStability(prev.stability, rating, w);
      } else if (rating === RATING.AGAIN) {
        stability = forgetStability(prev.difficulty, prev.stability, r, w);
      } else {
        stability = recallStability(prev.difficulty, prev.stability, r, rating, w);
      }

      if (rating === RATING.AGAIN) {
        lapses += 1;
        state = STATE.RELEARNING;
        due = now + 2 * MIN_MS;
      } else {
        state = STATE.REVIEW;
        scheduledDays = nextInterval(stability, desiredRetention, effectiveMax);
        due = now + scheduledDays * DAY_MS;
      }
    }

    return {
      state,
      due,
      stability: Number(stability.toFixed(4)),
      difficulty: Number(difficulty.toFixed(4)),
      elapsed_days: Number(elapsedDays.toFixed(4)),
      scheduled_days: scheduledDays,
      reps,
      lapses,
      last_review: now
    };
  }

  function formatDuration(ms) {
    const mins = Math.max(1, Math.round(ms / MIN_MS));
    if (mins < 60) return `${mins} phút`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours} giờ`;
    const days = Math.round(ms / DAY_MS);
    if (days < 30) return `${days} ngày`;
    const months = (days / 30).toFixed(1).replace(/\.0$/, "");
    return `${months} tháng`;
  }

  function previewIntervals(card, now = Date.now(), options = {}) {
    const out = {};
    for (const key of ["AGAIN", "HARD", "GOOD", "EASY"]) {
      const rating = RATING[key];
      const next = scheduleCard(card, rating, now, options);
      out[rating] = {
        card: next,
        label: formatDuration(Math.max(MIN_MS, next.due - now))
      };
    }
    return out;
  }

  function isLeech(card) {
    return Boolean(card && (card.lapses >= 3 || card.difficulty >= 8.5));
  }

  function predictExamReadiness(cards, examDate, now = Date.now()) {
    if (!cards || !cards.length) return 0;
    const examMs = typeof examDate === "number" ? examDate : (examDate ? Date.parse(examDate) : now);
    const targetMs = Number.isFinite(examMs) && examMs > now ? examMs : now;
    let sum = 0;
    for (const c of cards) {
      sum += retrievability(c, targetMs);
    }
    return Math.round((sum / cards.length) * 100);
  }

  return {
    STATE,
    RATING,
    DEFAULT_W,
    createEmptyCard,
    retrievability,
    nextInterval,
    scheduleCard,
    previewIntervals,
    formatDuration,
    isLeech,
    predictExamReadiness
  };
});
