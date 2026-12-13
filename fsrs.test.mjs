import test from "node:test";
import assert from "node:assert/strict";
import FSRS from "./fsrs.js";

const DAY = 86400000;

test("NEW card scheduling with strict 2-step learning", () => {
  const now = 1_700_000_000_000;
  const card = FSRS.createEmptyCard(now);

  const again = FSRS.scheduleCard(card, FSRS.RATING.AGAIN, now, { strictLearning: true });
  assert.equal(again.state, FSRS.STATE.LEARNING);
  assert.equal(again.due - now, 2 * 60000);

  const good1 = FSRS.scheduleCard(card, FSRS.RATING.GOOD, now, { strictLearning: true });
  assert.equal(good1.state, FSRS.STATE.LEARNING);
  assert.equal(good1.due - now, 10 * 60000);

  // Second GOOD graduates from LEARNING to REVIEW
  const good2 = FSRS.scheduleCard(good1, FSRS.RATING.GOOD, now + 10 * 60000, { strictLearning: true });
  assert.equal(good2.state, FSRS.STATE.REVIEW);
  assert.ok(good2.scheduled_days >= 1);

  // EASY graduates immediately
  const easy = FSRS.scheduleCard(card, FSRS.RATING.EASY, now, { strictLearning: true });
  assert.equal(easy.state, FSRS.STATE.REVIEW);
  assert.ok(easy.scheduled_days > good2.scheduled_days);
});

test("Retrievability curve: R=1 at t=0 and R~0.9 at t=S", () => {
  const now = 1_700_000_000_000;
  const card = {
    state: FSRS.STATE.REVIEW,
    last_review: now,
    stability: 10,
    difficulty: 5,
    reps: 2,
    lapses: 0
  };
  assert.equal(FSRS.retrievability(card, now), 1);
  const rAtS = FSRS.retrievability(card, now + 10 * DAY);
  assert.ok(Math.abs(rAtS - 0.9) < 0.005, `expected ~0.9, got ${rAtS}`);
});

test("REVIEW recall vs lapse behavior", () => {
  const now = 1_700_000_000_000;
  const card = {
    state: FSRS.STATE.REVIEW,
    last_review: now - 10 * DAY,
    due: now,
    stability: 10,
    difficulty: 5,
    reps: 3,
    lapses: 0
  };
  const hard = FSRS.scheduleCard(card, FSRS.RATING.HARD, now);
  const good = FSRS.scheduleCard(card, FSRS.RATING.GOOD, now);
  const easy = FSRS.scheduleCard(card, FSRS.RATING.EASY, now);
  const again = FSRS.scheduleCard(card, FSRS.RATING.AGAIN, now);

  assert.ok(hard.stability < good.stability && good.stability < easy.stability);
  assert.ok(hard.scheduled_days <= good.scheduled_days && good.scheduled_days <= easy.scheduled_days);
  assert.equal(again.state, FSRS.STATE.RELEARNING);
  assert.equal(again.lapses, 1);
  assert.ok(again.stability < card.stability);
  assert.ok(again.difficulty > card.difficulty);
});

test("Higher desired retention produces shorter intervals", () => {
  const i90 = FSRS.nextInterval(20, 0.90, 365);
  const i95 = FSRS.nextInterval(20, 0.95, 365);
  assert.ok(i95 < i90, `expected i95 (${i95}) < i90 (${i90})`);
});

test("Exam date compression & readiness prediction", () => {
  const now = 1_700_000_000_000;
  const examDate = now + 7 * DAY;
  const card = {
    state: FSRS.STATE.REVIEW,
    last_review: now - 20 * DAY,
    due: now,
    stability: 40,
    difficulty: 4,
    reps: 4,
    lapses: 0
  };
  const next = FSRS.scheduleCard(card, FSRS.RATING.EASY, now, { examDate });
  assert.ok(next.scheduled_days <= 6, `expected <= 6 days before exam, got ${next.scheduled_days}`);

  const readiness = FSRS.predictExamReadiness([next, FSRS.createEmptyCard(now)], examDate, now);
  assert.ok(readiness > 0 && readiness < 100);
});
