// 旧「固定六档」排期 → FSRS 卡片的迁移换算。
// 这里是纯函数：只吃行数据和「此刻」，不碰 Dexie，所以 v5 升级和 JSON 备份恢复能共用同一份规则，
// 测试也能直接对着返回值断言。
import { Rating, State, daysToStability, initialDifficulty } from './fsrs';
import type { ReviewState } from './index';

// 每写一行排期都带上版本标记，用来区分「已按 FSRS 口径存好」和「六档时代的历史行」。
// 之所以要标记：六档把最近一次评分档（1~6）写在 state 上，和 FSRS 的卡片状态（0~3）数字重叠，
// 只凭 state 无法判断该按哪种口径解释。
export const FSRS_REVIEW_VERSION = 2;

// 毕业词重新进复习流程的起点：它们被手动判过「永不复习」，升级当天一股脑倒回队列等于惩罚用户。
export const GRADUATED_START_DAYS = 21;

// 旧版用 Number.MAX_SAFE_INTEGER 当「永不复习」哨兵（约公元 28 万年）。
// 手改过的备份也可能填了别的天文数字，所以按「远到不可能自然到期」判定，不认死值。
const LEGACY_GRADUATED_MIN_DUE = Date.UTC(2100, 0, 1);

export function isLegacyGraduated(nextReview: number): boolean {
  return Number.isFinite(nextReview) && nextReview >= LEGACY_GRADUATED_MIN_DUE;
}

export interface MigratedReviewRow {
  row: ReviewState;
  /** 这一行原本是旧版「已牢记」，恢复侧据此补出掌握档案 */
  graduated: boolean;
}

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const count = (value: unknown): number => Math.max(0, Math.floor(num(value, 0)));

const cardState = (value: unknown): number => {
  const s = num(value, State.Review);
  return Number.isInteger(s) && s >= State.New && s <= State.Relearning ? s : State.Review;
};

const stability = (value: unknown): number => Math.max(0, num(value, 0));

// 短间隔重学的当日配额：日期必须是应用那套 YYYY-MM-DD，次数得是非负整数。
// 两个字段只到其中一个就整对丢掉——宁可今天从 0 次重新开始，也不拿半截数据当已用额度。
const relearnDate = (value: unknown): string | undefined =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined;

const relearnCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;

/** 已经是 FSRS 口径的行：字段原样保留，只把坏值扶正，绝不重新推导。 */
function normalizedFsrsRow(wordId: number, raw: Partial<ReviewState>): ReviewState {
  const day = relearnDate(raw.relearnDate);
  const used = relearnCount(raw.relearnCount);
  return {
    wordId,
    difficulty: Math.min(10, Math.max(1, num(raw.difficulty, initialDifficulty(Rating.Good)))),
    stability: stability(raw.stability),
    reps: count(raw.reps),
    lapses: count(raw.lapses),
    lastReview: Math.max(0, num(raw.lastReview, 0)),
    nextReview: num(raw.nextReview, Date.now()),
    state: cardState(raw.state),
    elapsedDays: count(raw.elapsedDays),
    scheduledDays: count(raw.scheduledDays),
    fsrsVer: FSRS_REVIEW_VERSION,
    ...(day !== undefined && used !== undefined ? { relearnDate: day, relearnCount: used } : {}),
  };
}

/**
 * 把任意历史形态的排期行换算成 FSRS 卡片行。
 *
 * 关键取舍：六档时代没有逐次评分流水，difficulty/stability 也早就不再计算，
 * 所以过去的记忆状态无法还原，只能「不伪造、不丢弃」：
 * - 到期时刻一律原样保留（用户看到的排期不因升级而变）；
 * - 观察到的间隔天数反推稳定度，让下一次评分从合理起点继续长，而不是当新词从零开始；
 * - 旧 difficulty/stability 一个字都不当有效参数用，初始难度取引擎自己的 D0(Good)。
 */
export function migrateReviewRow(
  raw: (Partial<ReviewState> & Record<string, unknown>) | null | undefined,
  now: number,
): MigratedReviewRow | null {
  const wordId = num(raw?.wordId, NaN);
  if (!Number.isInteger(wordId) || wordId <= 0) return null;
  const source = (raw ?? {}) as Partial<ReviewState>;

  if (source.fsrsVer === FSRS_REVIEW_VERSION) {
    return { row: normalizedFsrsRow(wordId, source), graduated: false };
  }

  const reps = count(source.reps);
  const lapses = count(source.lapses);
  const lastReview = Math.max(0, num(source.lastReview, 0));
  const nextReview = num(source.nextReview, now);

  // 旧版「已牢记」：排期是哨兵，记忆状态无从推断。给一张保守的复习卡，
  // 21 天后回来，同时把「用户主动判过它」这件事记进掌握档案。
  if (isLegacyGraduated(nextReview)) {
    return {
      row: {
        wordId,
        difficulty: initialDifficulty(Rating.Good),
        stability: daysToStability(GRADUATED_START_DAYS),
        reps: Math.max(reps, 1),
        lapses,
        lastReview: lastReview || now,
        nextReview: now + GRADUATED_START_DAYS * 86_400_000,
        state: State.Review,
        elapsedDays: GRADUATED_START_DAYS,
        scheduledDays: GRADUATED_START_DAYS,
        fsrsVer: FSRS_REVIEW_VERSION,
      },
      graduated: true,
    };
  }

  // 从没评过分的新词（抽中才建行的那批）：保持 New，到期时刻原样。
  if (reps === 0 && lastReview === 0) {
    return {
      row: {
        wordId,
        difficulty: 0,
        stability: 0,
        reps: 0,
        lapses,
        lastReview: 0,
        nextReview: Number.isFinite(nextReview) ? nextReview : now,
        state: State.New,
        elapsedDays: 0,
        scheduledDays: 0,
        fsrsVer: FSRS_REVIEW_VERSION,
      },
      graduated: false,
    };
  }

  // 有复习历史：间隔来自六档，保留到期时刻，用间隔长度反推稳定度。
  const observedDays = Math.max(1, Math.round((nextReview - (lastReview || now)) / 86_400_000));
  return {
    row: {
      wordId,
      difficulty: initialDifficulty(Rating.Good),
      stability: daysToStability(observedDays),
      reps,
      lapses,
      lastReview,
      nextReview,
      state: State.Review,
      elapsedDays: observedDays,
      scheduledDays: observedDays,
      fsrsVer: FSRS_REVIEW_VERSION,
    },
    graduated: false,
  };
}

export interface NormalizedReviewRows {
  rows: ReviewState[];
  /** 备份里被旧版当成「已牢记」的词 id，恢复侧据此补掌握档案 */
  graduatedIds: number[];
  /** 因为缺 wordId / 结构异常而被丢掉的行数，只给提示文案用 */
  skipped: number;
}

/**
 * 整表归一化：老备份（没有 fsrsVer、甚至没有 elapsedDays）和新备份都走这里。
 * 同一个 wordId 出现多次按「后者覆盖前者」只留一行，和写库时的 put 行为一致。
 */
export function normalizeReviewRows(payload: unknown, now: number): NormalizedReviewRows {
  const byWordId = new Map<number, ReviewState>();
  const graduated = new Set<number>();
  let skipped = 0;
  for (const raw of Array.isArray(payload) ? payload as Partial<ReviewState>[] : []) {
    const migrated = migrateReviewRow(raw, now);
    if (!migrated) {
      skipped++;
      continue;
    }
    byWordId.set(migrated.row.wordId, migrated.row);
    if (migrated.graduated) graduated.add(migrated.row.wordId);
    else graduated.delete(migrated.row.wordId);
  }
  return { rows: [...byWordId.values()], graduatedIds: [...graduated], skipped };
}
