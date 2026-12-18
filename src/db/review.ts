// 复习排期层：FSRS 引擎负责「下次什么时候复习」，本文件只做卡片换算、落库和会话编排。
// 旧的固定六档（10分钟/1天/3天/7天/14天/永不）整张删掉了——间隔现在由引擎按记忆状态算。
// 掌握状态在 db/mastery.ts，本文件只在评分完通知它一次，不读写任何掌握字段。
import { db, getOrCreateDailyStat, todayStr, type ReviewState } from './index';
import {
  DAY, HOUR, MINUTE, Rating, State, createEmptyCard, dayAlignDelay, engine, isFsrsGrade,
  ratingOf, resolveDue, type AlignedDelay, type Card, type FsrsGrade,
} from './fsrs';
import { FSRS_REVIEW_VERSION } from './migrate';
import { applyReviewOutcome, type MasteryStatus } from './mastery';

export { DAY, HOUR, MINUTE, Rating, State } from './fsrs';
export type { FsrsGrade };
export type ReviewGrade = FsrsGrade;

export async function getReviewState(wordId: number): Promise<ReviewState | undefined> {
  return await db.reviewStates.get(wordId);
}

export async function getAllReviewStates(): Promise<ReviewState[]> {
  return await db.reviewStates.toArray();
}

export async function getDueReviewStates(): Promise<ReviewState[]> {
  const now = Date.now();
  return await db.reviewStates.where('nextReview').belowOrEqual(now).toArray();
}

// 新词的先后是产品语义：主键升序 = 入库顺序，所以昨天导入的词永远排在今天之前。
// 刻意不用 toArray 的默认遍历顺序，也不在这里打乱，顺序由调用方（复习页）原样保留。
export async function getNewWordsWithoutReview(count?: number): Promise<number[]> {
  const allStates = await db.reviewStates.toArray();
  const reviewedIds = new Set(allStates.map(s => s.wordId));

  const keys = await db.words.orderBy('id').primaryKeys();
  const newWordIds = keys.filter((k): k is number => typeof k === 'number' && !reviewedIds.has(k));

  if (count !== undefined) {
    return newWordIds.slice(0, count);
  }
  return newWordIds;
}

export async function getTodayNewWordCount(): Promise<number> {
  const stat = await getOrCreateDailyStat();
  return stat.newWords;
}

export async function getTodayReviewCount(): Promise<number> {
  const stat = await getOrCreateDailyStat();
  return stat.reviewsDone;
}

// 单轮上限：一口气导入几千词时，「开始复习」不该把整库排成一场。
// 到期词取最先到期的前 50 张，新词取入库最早的前 20 张；截断只发生在读取端，
// 不写库、不改排期，剩下的下一轮从头续上。
export const SESSION_DUE_LIMIT = 50;
export const SESSION_NEW_LIMIT = 20;

// 四档评分的文案真源：复习页按钮和提示都读这里，间隔由引擎现算，不在这张表里写死。
export interface GradeSpec {
  grade: ReviewGrade;
  label: string;
  /** 按钮 title 与折叠说明里的那句判定标准 */
  hint: string;
}

export const REVIEW_GRADES: readonly GradeSpec[] = [
  { grade: Rating.Again as ReviewGrade, label: '忘记', hint: '完全想不起来，或回忆错了' },
  { grade: Rating.Hard as ReviewGrade, label: '困难', hint: '回忆正确，但明显费力' },
  { grade: Rating.Good as ReviewGrade, label: '良好', hint: '正常回忆，比较顺利' },
  { grade: Rating.Easy as ReviewGrade, label: '优秀', hint: '几乎不费力，立刻想起' },
];

export function isReviewGrade(value: unknown): value is ReviewGrade {
  return isFsrsGrade(value);
}

/** 按钮上的 data-grade 是字符串，越界的档位必须报错，不能静默降级成 Good。 */
export function parseReviewGrade(value: string | number | null | undefined): ReviewGrade {
  const grade = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  if (!isReviewGrade(grade)) throw new Error(`未知的复习评分档：${value}`);
  return grade;
}

/**
 * 按钮上那行小字。入参是 dayAlignDelay 摊平后的时长：跨了本地零点的短步已经在
 * crossDay 里标出来，这里只负责把它念成「明天」，不再让时长读数盖掉真实日期。
 */
export function formatDueLabel(aligned: AlignedDelay): string {
  const { labelMs, crossDay } = aligned;
  if (crossDay && labelMs < DAY) return '明天';
  if (labelMs < HOUR) return `${Math.max(1, Math.round(labelMs / MINUTE))}分钟`;
  if (labelMs < DAY) return `${Math.max(1, Math.round(labelMs / HOUR))}小时`;
  const days = Math.max(1, Math.round(labelMs / DAY));
  if (days < 31) return `${days}天`;
  if (days < 365) return `${Math.round(days / 30)}个月`;
  return `${(days / 365).toFixed(days < 730 ? 1 : 0)}年`;
}

function rowToCard(row: ReviewState): Card {
  return {
    due: new Date(row.nextReview),
    stability: row.stability ?? 0,
    difficulty: row.difficulty ?? 0,
    elapsed_days: row.elapsedDays ?? 0,
    scheduled_days: row.scheduledDays ?? 0,
    reps: row.reps ?? 0,
    lapses: row.lapses ?? 0,
    state: (row.state ?? State.New) as State,
    last_review: row.lastReview ? new Date(row.lastReview) : undefined,
  };
}

// nextReview 由调用方给出（可能已被重学兜底推迟过），lastReview 记的是评分这一刻，
// 不取引擎的 last_review：FSRS 只在进入复习态时才写它，会漏掉当天的重学步骤。
// relearnDate/relearnCount 是短间隔重学的当日配额，跟卡片字段同行落库，不参与任何索引。
function cardToRow(
  wordId: number,
  card: Card,
  nextReview: number,
  gradedAt: number,
  relearn: { date: string; count: number },
): ReviewState {
  return {
    wordId,
    difficulty: card.difficulty,
    stability: card.stability,
    reps: card.reps,
    lapses: card.lapses,
    lastReview: gradedAt,
    nextReview,
    state: card.state,
    elapsedDays: card.elapsed_days,
    scheduledDays: card.scheduled_days,
    fsrsVer: FSRS_REVIEW_VERSION,
    relearnDate: relearn.date,
    relearnCount: relearn.count,
  };
}

/**
 * 这张卡今天已经用掉几次 10 分钟重学。计数写在排期行上，所以刷新、关应用、重装都跟着数据走，
 * 没有任何进程内缓存。日期不是今天即为 0——跨自然日重置靠读的时候比日期完成，不写库、不清理。
 */
export function shortRelearnUsed(row: ReviewState | undefined, now = Date.now()): number {
  if (!row || row.relearnDate !== todayStr(now)) return 0;
  const count = row.relearnCount;
  return typeof count === 'number' && Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
}

export function cardOfReviewState(row: ReviewState | undefined, now: number): Card {
  return row ? rowToCard(row) : createEmptyCard(now);
}

export interface GradeOutcome {
  nextReview: number;
  /** 相对评分时刻的延后，给提示文案用 */
  delayMs: number;
  intervalLabel: string;
  /** FSRS 卡片状态：0 新词 1 学习中 2 复习 3 重学 */
  state: number;
  mastery: MasteryStatus;
}

export async function gradeReview(wordId: number, grade: ReviewGrade): Promise<GradeOutcome> {
  const now = Date.now();
  const existing = await getReviewState(wordId);
  const card = cardOfReviewState(existing, now);
  const usedToday = shortRelearnUsed(existing, now);
  const scheduled = engine.next({ ...card }, now, ratingOf(grade)).card;
  const { dueMs: nextReview, shortRelearn } = resolveDue(grade, scheduled, now, usedToday);

  await db.reviewStates.put(cardToRow(wordId, scheduled, nextReview, now, {
    date: todayStr(now),
    count: shortRelearn ? usedToday + 1 : usedToday,
  }));

  // 掌握状态只在这里被通知一次：忘记把已掌握降级，Hard/Good/Easy 算回忆成功把它升回来。
  const mastery = await applyReviewOutcome(wordId, grade, now);

  // 这里只累加复习数。「今日新词」是入库口径，记在 db/vocabulary.ts 的 addWord 里，
  // 抽中、评分、退出都不影响它。
  const stat = await getOrCreateDailyStat();
  stat.reviewsDone++;
  await db.dailyStats.put(stat);

  return {
    nextReview,
    delayMs: nextReview - now,
    intervalLabel: formatDueLabel(dayAlignDelay(now, nextReview)),
    state: scheduled.state,
    mastery,
  };
}

export interface GradePreview extends GradeSpec {
  dueMs: number;
  delayMs: number;
  intervalLabel: string;
}

/**
 * 四个按钮各排多久：拿当前卡片对四档各试算一次，和真正评分走同一条路径（含短间隔配额），
 * 所以按钮写「4天」就一定会排到 4 天后。读数一律由真实到期时刻按自然日摊出来，
 * 到期跨了本地零点就写「明天」——临近午夜时不会出现「按钮写 10 分钟、卡片明天才回来」。
 */
export async function reviewPreviews(wordId: number, now = Date.now()): Promise<GradePreview[]> {
  const row = await getReviewState(wordId);
  return previewGrades(cardOfReviewState(row, now), now, shortRelearnUsed(row, now));
}

export function previewGrades(card: Card, now = Date.now(), relearnsToday = 0): GradePreview[] {
  return REVIEW_GRADES.map(spec => {
    const scheduled = engine.next({ ...card }, now, ratingOf(spec.grade)).card;
    const dueMs = resolveDue(spec.grade, scheduled, now, relearnsToday).dueMs;
    const aligned = dayAlignDelay(now, dueMs);
    return { ...spec, dueMs, delayMs: aligned.delayMs, intervalLabel: formatDueLabel(aligned) };
  });
}

// 新词被抽进本轮复习时才落第一行排期；重复调用是空操作，不会把已排期的词打回炉。
// 它不记「今日新词」——那个口径在 addWord 里按入库计。
export async function initNewWordReview(wordId: number): Promise<void> {
  const existing = await getReviewState(wordId);
  if (existing) return;

  const now = Date.now();
  await db.reviewStates.put({
    wordId,
    difficulty: 0,
    stability: 0,
    reps: 0,
    lapses: 0,
    lastReview: 0,
    nextReview: now,
    state: State.New,
    elapsedDays: 0,
    scheduledDays: 0,
    fsrsVer: FSRS_REVIEW_VERSION,
  });
}

export async function getDueCount(): Promise<number> {
  const due = await getDueReviewStates();
  return due.length;
}

export async function getNewWordCount(): Promise<number> {
  const newWords = await getNewWordsWithoutReview();
  return newWords.length;
}

export interface SessionPlan {
  /** 本轮要考的到期词，按 nextReview 升序，最多 SESSION_DUE_LIMIT 条 */
  due: ReviewState[];
  /** 本轮要激活的新词 id，按入库顺序，最多 SESSION_NEW_LIMIT 个 */
  newIds: number[];
  /** 本轮装不下的数量，只给文案用；库里它们的到期状态一模一样 */
  dueOmitted: number;
  newOmitted: number;
}

// 只读编排：不写库。抽中新词的排期行由调用方 initNewWordReview 落笔，
// 这样「本轮实际考了什么」在页面上是可观察的一步，而不是查询的副作用。
export async function planReviewSession(): Promise<SessionPlan> {
  const dueStates = (await getDueReviewStates()).sort((a, b) => a.nextReview - b.nextReview);
  const newIds = await getNewWordsWithoutReview();
  return {
    due: dueStates.slice(0, SESSION_DUE_LIMIT),
    newIds: newIds.slice(0, SESSION_NEW_LIMIT),
    dueOmitted: Math.max(0, dueStates.length - SESSION_DUE_LIMIT),
    newOmitted: Math.max(0, newIds.length - SESSION_NEW_LIMIT),
  };
}

// 首页和复习页都要报「本轮几张」，这道算术只写一处，别各算各的。
export function planSessionCounts(dueCount: number, newCount: number): {
  planned: number; dueOmitted: number; newOmitted: number;
} {
  const dueTake = Math.min(dueCount, SESSION_DUE_LIMIT);
  const newTake = Math.min(newCount, SESSION_NEW_LIMIT);
  return {
    planned: dueTake + newTake,
    dueOmitted: dueCount - dueTake,
    newOmitted: newCount - newTake,
  };
}
