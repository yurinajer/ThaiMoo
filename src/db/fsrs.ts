// FSRS 引擎的唯一出口：参数、卡片换算、重学兜底全在这里，别处不再 new 引擎。
// 版本以 package.json 实际装上的 ts-fsrs 为准（4.7.1，算法内核 FSRS-5.0）。
import { DECAY, FACTOR, Rating, State, createEmptyCard, fsrs } from 'ts-fsrs';
import type { Card, FSRSParameters, Grade } from 'ts-fsrs';

export { Rating, State, createEmptyCard };
export type { Card };

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const DESIRED_RETENTION = 0.9;
export const MAX_INTERVAL_DAYS = 3650;

export const FSRS_OPTIONS: Partial<FSRSParameters> = {
  request_retention: DESIRED_RETENTION,
  // 引擎默认 36500 天（100 年）等于「再也不见」，那是旧版毕业哨兵干的事，现在交给掌握状态表达。
  maximum_interval: MAX_INTERVAL_DAYS,
  // 同一天连评（重学步骤）必须走短期稳定性，否则当天的两次评分并不成一个记忆周期。
  enable_short_term: true,
  // fuzz 给同一张卡的间隔加随机抖动，会让「按钮写着 3 天就真排 3 天」失效。
  enable_fuzz: false,
};

export const engine = fsrs(FSRS_OPTIONS);

// 评分档就是 ts-fsrs 的 Rating（Again/Hard/Good/Easy），不再有自造的第五、第六档。
export type FsrsGrade = Grade;
export const FSRS_GRADES: readonly FsrsGrade[] = [Rating.Again, Rating.Hard, Rating.Good, Rating.Easy];

export function isFsrsGrade(value: unknown): value is FsrsGrade {
  return FSRS_GRADES.includes(value as FsrsGrade);
}

export function ratingOf(grade: FsrsGrade): Grade {
  if (!isFsrsGrade(grade)) throw new Error(`未知的复习评分档：${grade}`);
  return grade;
}

// 请求保留率 r 下的间隔系数：I = modifier(r) × S。r=0.9 时系数正好是 1，
// 也就是「稳定度多少天就多少天后到期」。迁移旧数据要沿这条反推。
export function intervalModifier(retention = engine.parameters.request_retention): number {
  return (Math.pow(retention, 1 / DECAY) - 1) / FACTOR;
}

export function stabilityToDays(stability: number): number {
  return stability * intervalModifier();
}

export function daysToStability(days: number): number {
  return days / intervalModifier();
}

function probe(grade: FsrsGrade): Card {
  return engine.next(createEmptyCard(0), 0, ratingOf(grade)).card;
}

// 新卡评一次的初始难度/稳定度。引擎没公开 D0(G)/S0(G)，这里真跑一次取值，
// 硬编码数字会在换引擎版本时悄悄失真。探卡固定在纪元时刻，结果与当前时间无关。
export function initialDifficulty(grade: FsrsGrade): number {
  return probe(grade).difficulty;
}

export function initialStability(grade: FsrsGrade): number {
  return probe(grade).stability;
}

// 最短重学落地，也是「忘记」这一档的步长：引擎给新卡 Again 排 1 分钟、重学 Again 排 5 分钟，
// 而一轮里一张卡只考一次，那种步长等于同一个词原地转圈。所以任何评分都不早于 10 分钟后到期。
export const MIN_RELEARN_DELAY_MS = 10 * MINUTE;
// 当天可自纠的次数：前 3 次「忘记」各换一次 10 分钟重学，用完就推到次日。
// 难的词允许当天连着啃几口，但不会一整天围着一个词转。
export const SHORT_AGAIN_MAX_PER_DAY = 3;

/** 当天零点的本地时刻，所有「自然日」口径都从这一个原点量起。 */
export function localStartOfDayMs(at: number): number {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 次日零点的本地时刻，即「推到明天」的落点。 */
export function nextLocalDayStartMs(now: number): number {
  const d = new Date(now);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

/**
 * 把到期时刻摊到「本地自然日」上，给文案用；排期本身一个字都不动。
 * 引擎的 due 永远是 now + 固定时长（实测 4.7.1 不做零点对齐），所以在临近午夜的十分钟里，
 * 一个十分钟的短步就会跨到第二天。只看时长会把它念成「10分钟」，而卡片其实是明天才出现。
 * - delayMs：相对评分时刻的真实时长，永远原样给出，用来比较间隔长短；
 * - labelMs：该拿去渲染的时长——不足一天就是真实时长，跨天以上改数自然日；
 * - crossDay：到期时刻是否落在更晚的本地日期上，决定渲染成「明天」还是「N天」。
 */
export interface AlignedDelay {
  delayMs: number;
  labelMs: number;
  crossDay: boolean;
}

export function dayAlignDelay(now: number, dueMs: number): AlignedDelay {
  const delayMs = dueMs - now;
  // 下一个本地零点就是「今天」的尽头，跨过去日期就变了。
  const crossDay = dueMs >= nextLocalDayStartMs(now);
  if (delayMs < DAY) return { delayMs, labelMs: delayMs, crossDay };
  // 一天以上按零点之差数自然日，免得 30.99 天被四舍五入念成 31 天。
  return { delayMs, labelMs: localStartOfDayMs(dueMs) - localStartOfDayMs(now), crossDay };
}

export interface DueResolution {
  dueMs: number;
  /** 这次「忘记」是否用掉了当天的一个短间隔名额（Hard / Good / Easy 恒为 false） */
  shortRelearn: boolean;
}

/**
 * 引擎算完之后唯一的落地口径：只搬到期时刻，卡片状态、stability、difficulty、reps、lapses
 * 一律用引擎自己的结果，不替 FSRS 伪造记忆状态。
 * 「忘记」还有名额就按 10 分钟步长重学，名额用完就等次日。
 */
export function resolveDue(grade: FsrsGrade, card: Card, now: number, relearnsToday = 0): DueResolution {
  const floorMs = now + MIN_RELEARN_DELAY_MS;
  if (grade === Rating.Again && relearnsToday >= SHORT_AGAIN_MAX_PER_DAY) {
    return { dueMs: Math.max(card.due.getTime(), nextLocalDayStartMs(now), floorMs), shortRelearn: false };
  }
  return { dueMs: Math.max(card.due.getTime(), floorMs), shortRelearn: grade === Rating.Again };
}
